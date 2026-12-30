import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FetchRemoteBytesResult } from '@0xintuition/atom-parser/remote';
import type { IpfsCountedOutcome } from '@0xintuition/database-kg/actions';
import { loadWorkerConfig } from '../shared/config';
import { IPFS_FETCH_OUTCOMES, type IpfsFetchOutcome } from '../shared/metrics';
import {
	classifyIpfsGatewayResponse,
	createIpfsGatewayPool,
	IPFS_COUNTED_OUTCOME_PRIORITY,
	IPFS_GATEWAY_OUTCOMES,
	IPFS_RAW_BLOCK_MEDIA_TYPE,
	type IpfsAttemptResult,
	type IpfsCountedGatewayOutcome,
	type IpfsFetchBytes,
	type IpfsGatewayOutcome,
	type IpfsGatewayPool,
	IpfsGatewayStats,
	IpfsResolverInputError,
	ipfsCooldownSeconds,
	ipfsPoolRatePerSecond,
	ipfsRequeueLimit,
	ipfsResolveBatchSize,
	ManualIpfsResolverClock,
	sleepOnClock,
	systemIpfsResolverClock,
} from './ipfs-resolver';

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------

const SYNTHETIC = new URL('../../../../tests/fixtures/legacy-mainnet/synthetic/', import.meta.url);

function fixtureBlock(name: string): { cid: string; block: Uint8Array } {
	const fixture = JSON.parse(readFileSync(new URL(`blocks/${name}.json`, SYNTHETIC), 'utf8')) as {
		cid: string;
		blockBase64: string;
	};
	return { cid: fixture.cid, block: new Uint8Array(Buffer.from(fixture.blockBase64, 'base64')) };
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
function base32(bytes: Uint8Array): string {
	let out = '';
	let buffer = 0;
	let bits = 0;
	for (const byte of bytes) {
		buffer = (buffer << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			out += BASE32[(buffer >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) {
		out += BASE32[(buffer << (5 - bits)) & 31];
	}
	return out;
}

/** CIDv1, codec raw, sha2-256, base32: the canonical form of a raw block. */
function rawCid(block: Uint8Array): string {
	const digest = createHash('sha256').update(block).digest();
	return `b${base32(Uint8Array.from([0x01, 0x55, 0x12, 0x20, ...digest]))}`;
}

function rawBlock(seed: string, length?: number): { cid: string; block: Uint8Array } {
	const text = JSON.stringify({ '@context': 'https://schema.org', name: seed });
	const block =
		length === undefined
			? new TextEncoder().encode(text)
			: new TextEncoder().encode(text.padEnd(length, ' ')).subarray(0, length);
	return { cid: rawCid(block), block };
}

function workerConfig(env: Record<string, string> = {}) {
	return loadWorkerConfig({ WORKERS_ID: 'ipfs-resolver-test', ...env });
}

const TWO_PUBLIC = { WORKERS_IPFS_GATEWAYS: 'https://a.example,https://b.example' };

type Answer = {
	status: number;
	body?: Uint8Array;
	contentType?: string;
	retryAfter?: string;
	latencyMs?: number;
	timeout?: boolean;
};

type Handler = (cid: string, requestIndex: number) => Answer;

type RecordedRequest = {
	host: string;
	url: string;
	cid: string;
	headers: Record<string, string>;
	at: number;
};

/**
 * A mock gateway transport with `fetchRemoteBytes`'s result semantics, on
 * the injected clock: a body over the byte cap is `oversized` with its status
 * and headers kept, a timeout is `timeout` after the IPFS request timeout,
 * an abort is `reason: 'aborted'`. The real transport is proven by
 * `upstream-remote-contract.test.ts`.
 */
function mockGateways(clock: ManualIpfsResolverClock, handlers: Record<string, Handler>) {
	const requests: RecordedRequest[] = [];
	const inFlight = new Map<string, number>();
	const maxInFlight = new Map<string, number>();
	const counts = new Map<string, number>();
	const fetchBytes: IpfsFetchBytes = async (url, policy, options) => {
		const parsed = new URL(url);
		const host = parsed.host;
		const cid = parsed.pathname.split('/ipfs/')[1] ?? '';
		const handler = handlers[host];
		if (!handler) {
			throw new Error(`no mock for ${host}`);
		}
		const index = counts.get(host) ?? 0;
		counts.set(host, index + 1);
		requests.push({ host, url, cid, headers: { ...options.headers }, at: clock.now() });
		const current = (inFlight.get(host) ?? 0) + 1;
		inFlight.set(host, current);
		maxInFlight.set(host, Math.max(maxInFlight.get(host) ?? 0, current));
		try {
			const answer = handler(cid, index);
			const aborted: FetchRemoteBytesResult = { outcome: 'error', headers: {}, reason: 'aborted' };
			if (answer.timeout) {
				await sleepOnClock(clock, policy.requestTimeoutMs, options.signal);
				return options.signal?.aborted
					? aborted
					: { outcome: 'timeout', headers: {}, reason: 'timeout' };
			}
			await sleepOnClock(clock, answer.latencyMs ?? 0, options.signal);
			if (options.signal?.aborted) {
				return aborted;
			}
			const headers = {
				...(answer.contentType !== undefined ? { contentType: answer.contentType } : {}),
				...(answer.retryAfter !== undefined ? { retryAfter: answer.retryAfter } : {}),
			};
			const body = answer.body ?? new Uint8Array();
			if (body.byteLength > policy.maxResponseBytes) {
				return {
					outcome: 'oversized',
					statusCode: answer.status,
					headers,
					reason: 'response exceeded the configured byte limit',
				};
			}
			return { outcome: 'success', statusCode: answer.status, headers, bytes: body };
		} finally {
			inFlight.set(host, (inFlight.get(host) ?? 1) - 1);
		}
	};
	return { fetchBytes, requests, maxInFlight };
}

function maxInWindow(times: readonly number[], windowMs: number): number {
	const sorted = [...times].sort((a, b) => a - b);
	let max = 0;
	let start = 0;
	for (let end = 0; end < sorted.length; end += 1) {
		while ((sorted[end] as number) - (sorted[start] as number) >= windowMs) {
			start += 1;
		}
		max = Math.max(max, end - start + 1);
	}
	return max;
}

// -- A model of the FR-13 row writes -----------------------------------------
// The cache actions of `@0xintuition/database-kg/actions` compute these in SQL
// (L1 proves them against Postgres). This model applies the same rules so the
// resolver's results can be followed over a simulated day.

type ModelRow = {
	cid: string;
	status: 'pending' | 'resolved' | 'unavailable';
	attempts: number;
	deferrals: number;
	lastOutcome: IpfsCountedOutcome | null;
	nextAttemptAt: number;
	block?: Uint8Array;
	attemptStarts: number[];
	results: IpfsAttemptResult['result'][];
	outcomes: IpfsGatewayOutcome[];
	everUnavailable: boolean;
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function modelRow(cid: string, nextAttemptAt = 0): ModelRow {
	return {
		cid,
		status: 'pending',
		attempts: 0,
		deferrals: 0,
		lastOutcome: null,
		nextAttemptAt,
		attemptStarts: [],
		results: [],
		outcomes: [],
		everUnavailable: false,
	};
}

function applyResult(row: ModelRow, result: IpfsAttemptResult, now: number): void {
	row.results.push(result.result);
	row.outcomes.push(...result.requests.map((request) => request.outcome));
	switch (result.result) {
		case 'resolved':
			row.status = 'resolved';
			row.block = result.block;
			return;
		case 'counted':
			row.attempts += 1;
			row.deferrals = 0;
			row.lastOutcome = result.outcome;
			row.nextAttemptAt = now + Math.min(24 * HOUR, 5 * MINUTE * 2 ** (row.attempts - 1));
			if (row.attempts >= 8) {
				row.status = 'unavailable';
				row.everUnavailable = true;
			}
			return;
		case 'deferred':
			row.deferrals += 1;
			row.nextAttemptAt = now + Math.min(6 * HOUR, 30_000 * 2 ** (row.deferrals - 1));
			return;
		case 'released':
		case 'aborted':
			return;
	}
}

/**
 * Claims due rows the moment they are due (or the moment a gateway becomes
 * usable), resolves them through the pool, and applies each result when it
 * arrives. Stops at `untilMs` or when no row is pending.
 */
async function runModelLoop(input: {
	clock: ManualIpfsResolverClock;
	pool: IpfsGatewayPool;
	rows: ModelRow[];
	untilMs: number;
	beforeTick?: (now: number) => void;
}): Promise<void> {
	const { clock, pool, rows } = input;
	const byCid = new Map(rows.map((row) => [row.cid, row]));
	for (;;) {
		const now = clock.now();
		if (now >= input.untilMs) {
			return;
		}
		input.beforeTick?.(now);
		const pending = rows.filter((row) => row.status === 'pending');
		if (pending.length === 0) {
			return;
		}
		const due = pending
			.filter((row) => row.nextAttemptAt <= now)
			.sort(
				(a, b) =>
					a.deferrals - b.deferrals ||
					a.nextAttemptAt - b.nextAttemptAt ||
					a.cid.localeCompare(b.cid)
			)
			.slice(0, pool.batchSize);
		if (due.length > 0 && pool.canResolve()) {
			for (const row of due) {
				row.attemptStarts.push(now);
			}
			await clock.runUntilSettled(
				pool.resolveAll(
					due.map((row) => row.cid),
					{
						onResult: (result) =>
							applyResult(byCid.get(result.cid) as ModelRow, result, clock.now()),
					}
				)
			);
			if (due.length === pool.batchSize) {
				continue;
			}
		}
		const after = clock.now();
		const nextDue = Math.min(
			...rows.filter((row) => row.status === 'pending').map((row) => row.nextAttemptAt)
		);
		const usableAt = pool.canResolve() ? after : (pool.nextUsableAt() ?? input.untilMs);
		const next = Math.min(
			input.untilMs,
			Math.max(nextDue, usableAt, after === now ? now + 1 : after)
		);
		await clock.advanceTo(next);
	}
}

// ---------------------------------------------------------------------------
// Type agreement with the metric labels and the cache actions
// ---------------------------------------------------------------------------

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const outcomeTypesAgree: Equal<IpfsGatewayOutcome, IpfsFetchOutcome> = true;
const countedTypesAgree: Equal<IpfsCountedGatewayOutcome, IpfsCountedOutcome> = true;

describe('outcome codes', () => {
	test('match the metric label set and the counted outcomes of the cache actions', () => {
		expect(outcomeTypesAgree && countedTypesAgree).toBe(true);
		expect([...IPFS_GATEWAY_OUTCOMES]).toEqual([...IPFS_FETCH_OUTCOMES]);
		expect([...IPFS_COUNTED_OUTCOME_PRIORITY]).toEqual([
			'hash_mismatch',
			'oversized',
			'not_found',
			'no_raw_support',
		]);
	});
});

// ---------------------------------------------------------------------------
// Batch size and requeue limit (AC-44 table)
// ---------------------------------------------------------------------------

describe('batch size and requeue limit', () => {
	const cases: [string, Record<string, string>, number, number][] = [
		['the default pool', {}, 50, 200],
		[
			'one public gateway at 0.1',
			{ WORKERS_IPFS_GATEWAYS: 'https://a.example', WORKERS_IPFS_GATEWAY_RPS: '0.1' },
			50,
			200,
		],
		['an empty pool', { WORKERS_IPFS_GATEWAYS: '' }, 50, 200],
		['two public gateways at 1.1', { ...TWO_PUBLIC, WORKERS_IPFS_GATEWAY_RPS: '1.1' }, 55, 220],
		[
			'the dedicated gateway alone at 20',
			{ WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://d.example', WORKERS_IPFS_GATEWAYS: '' },
			500,
			2_000,
		],
		[
			'the dedicated gateway ahead of the default public pool',
			{ WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://d.example' },
			550,
			2_200,
		],
		[
			'a dedicated gateway at 200 with two public gateways at 50',
			{
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://d.example',
				WORKERS_IPFS_DEDICATED_GATEWAY_RPS: '200',
				...TWO_PUBLIC,
				WORKERS_IPFS_GATEWAY_RPS: '50',
			},
			1_000,
			4_000,
		],
	];
	for (const [name, env, batch, requeue] of cases) {
		test(`${name}: ${batch} and ${requeue}`, () => {
			const config = workerConfig(env);
			expect(ipfsResolveBatchSize(config.ipfs)).toBe(batch);
			expect(ipfsRequeueLimit(config.ipfs)).toBe(requeue);
			const pool = createIpfsGatewayPool(config);
			expect(pool.batchSize).toBe(batch);
			expect(pool.requeueLimit).toBe(requeue);
		});
	}

	test('the binary form of a decimal rate adds no row; fetch disabled does not change it', () => {
		const config = workerConfig({ ...TWO_PUBLIC, WORKERS_IPFS_GATEWAY_RPS: '1.1' });
		expect(25 * ipfsPoolRatePerSecond(config.ipfs)).toBeGreaterThan(55);
		expect(ipfsResolveBatchSize(config.ipfs)).toBe(55);
		const disabled = workerConfig({
			WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://d.example',
			WORKERS_IPFS_FETCH_ENABLED: 'false',
		});
		expect(ipfsResolveBatchSize(disabled.ipfs)).toBe(550);
	});
});

// ---------------------------------------------------------------------------
// Classification (FR-13)
// ---------------------------------------------------------------------------

describe('classifyIpfsGatewayResponse', () => {
	const N = 1_024;
	const exact = rawBlock('exact', N);
	const dagPb = fixtureBlock('dag-pb-single-block');
	const classify = (cid: string, response: FetchRemoteBytesResult) =>
		classifyIpfsGatewayResponse({ cid, response, maxDocumentBytes: N, nowMs: 0 });
	const big = new Uint8Array(N + 1);

	test('status decides before size: 429, 404/410 and other statuses with any body', () => {
		for (const outcome of ['success', 'oversized'] as const) {
			const body = outcome === 'success' ? { bytes: big } : {};
			expect(
				classify(exact.cid, { outcome, statusCode: 429, headers: { retryAfter: '120' }, ...body })
			).toEqual({ outcome: 'rate_limited', cooldownSeconds: 120 });
			expect(classify(exact.cid, { outcome, statusCode: 404, headers: {}, ...body })).toEqual({
				outcome: 'not_found',
			});
			expect(classify(exact.cid, { outcome, statusCode: 410, headers: {}, ...body })).toEqual({
				outcome: 'not_found',
			});
			for (const statusCode of [201, 204, 401, 403, 500, 503]) {
				expect(classify(exact.cid, { outcome, statusCode, headers: {}, ...body })).toEqual({
					outcome: 'gateway_error',
				});
			}
		}
	});

	test('redirects, timeouts, network errors and denials are gateway errors', () => {
		const results: FetchRemoteBytesResult[] = [
			{ outcome: 'redirect_limit_exceeded', statusCode: 301, headers: {} },
			{ outcome: 'timeout', headers: {}, reason: 'timeout' },
			{ outcome: 'error', headers: {}, reason: 'connect ECONNREFUSED' },
			{ outcome: 'denied', headers: {}, reason: 'denied' },
			{ outcome: 'success', statusCode: 200, headers: {} },
		];
		for (const response of results) {
			expect(classify(exact.cid, response)).toEqual({ outcome: 'gateway_error' });
		}
	});

	test('a 200 over the maximum is oversized before any hash check, even when it matches', () => {
		const plusOne = rawBlock('plus-one', N + 1);
		expect(
			classify(plusOne.cid, {
				outcome: 'success',
				statusCode: 200,
				headers: {},
				bytes: plusOne.block,
			})
		).toEqual({ outcome: 'oversized' });
		expect(classify(plusOne.cid, { outcome: 'oversized', statusCode: 200, headers: {} })).toEqual({
			outcome: 'oversized',
		});
		const ok = classify(exact.cid, {
			outcome: 'success',
			statusCode: 200,
			headers: {},
			bytes: exact.block,
		});
		expect(ok).toEqual({ outcome: 'ok', block: exact.block, codec: 'raw' });
	});

	test('a mismatch is no_raw_support only for a non-raw codec without the raw content type', () => {
		const wrong = new TextEncoder().encode('{"not":"the block"}');
		const response = (contentType?: string): FetchRemoteBytesResult => ({
			outcome: 'success',
			statusCode: 200,
			headers: contentType ? { contentType } : {},
			bytes: wrong,
		});
		expect(classify(dagPb.cid, response('application/json'))).toEqual({
			outcome: 'no_raw_support',
		});
		expect(classify(dagPb.cid, response())).toEqual({ outcome: 'no_raw_support' });
		expect(classify(dagPb.cid, response(IPFS_RAW_BLOCK_MEDIA_TYPE))).toEqual({
			outcome: 'hash_mismatch',
		});
		expect(classify(dagPb.cid, response('Application/VND.IPLD.RAW; charset=binary'))).toEqual({
			outcome: 'hash_mismatch',
		});
		expect(classify(exact.cid, response('application/json'))).toEqual({ outcome: 'hash_mismatch' });
	});

	test('Retry-After is parsed, clamped to 30..3600 s, and 60 s when absent or unparseable', () => {
		const now = Date.parse('2026-12-04T00:00:00Z');
		expect(ipfsCooldownSeconds('120', now)).toBe(120);
		expect(ipfsCooldownSeconds(' 45 ', now)).toBe(45);
		expect(ipfsCooldownSeconds('5', now)).toBe(30);
		expect(ipfsCooldownSeconds('99999', now)).toBe(3_600);
		expect(ipfsCooldownSeconds(undefined, now)).toBe(60);
		for (const junk of ['', 'soon', '-5', '1.5', 'synthetic-gateway-token', '12e3']) {
			expect(ipfsCooldownSeconds(junk, now)).toBe(60);
		}
		expect(ipfsCooldownSeconds('Fri, 04 Dec 2026 00:02:00 GMT', now)).toBe(120);
		expect(ipfsCooldownSeconds('Thu, 03 Dec 2026 00:00:00 GMT', now)).toBe(30);
	});

	test('a CID that cannot be verified at all is a programming error', () => {
		expect(() =>
			classify('not-a-cid', {
				outcome: 'success',
				statusCode: 200,
				headers: {},
				bytes: exact.block,
			})
		).toThrow(IpfsResolverInputError);
	});
});

// ---------------------------------------------------------------------------
// The pool as built from WorkerConfig.ipfs
// ---------------------------------------------------------------------------

const TOKEN = 'synthetic-gateway-token';

describe('pool construction', () => {
	test('dedicated gateway first, then WORKERS_IPFS_GATEWAYS in order, each with its limits', () => {
		const pool = createIpfsGatewayPool(
			workerConfig({
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://Dedicated.Example:8443/base',
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: TOKEN,
				...TWO_PUBLIC,
			})
		);
		expect(pool.hosts).toEqual(['dedicated.example:8443', 'a.example', 'b.example']);
		expect(
			pool.gateways.map((gateway) => [
				gateway.kind,
				gateway.rps,
				gateway.capacity,
				gateway.maxConcurrent,
			])
		).toEqual([
			['dedicated', 20, 20, 32],
			['public', 1, 1, 8],
			['public', 1, 1, 8],
		]);
		// The base is used as configured; only the host label is lowercased.
		expect(pool.gateways[0]?.requestUrl('bafyx')).toBe(
			'https://Dedicated.Example:8443/base/ipfs/bafyx?format=raw'
		);
		expect(pool.gateways[1]?.requestUrl('bafyx')).toBe('https://a.example/ipfs/bafyx?format=raw');
	});

	test('capacity is max(1, ceil(rate))', () => {
		const pool = createIpfsGatewayPool(
			workerConfig({ WORKERS_IPFS_GATEWAYS: 'https://a.example', WORKERS_IPFS_GATEWAY_RPS: '2.5' })
		);
		expect(pool.gateways[0]?.capacity).toBe(3);
		const slow = createIpfsGatewayPool(
			workerConfig({ WORKERS_IPFS_GATEWAYS: 'https://a.example', WORKERS_IPFS_GATEWAY_RPS: '0.1' })
		);
		expect(slow.gateways[0]?.capacity).toBe(1);
	});

	test('the token header belongs to the dedicated entry only; JSON and inspect show [redacted] and hosts', () => {
		const pool = createIpfsGatewayPool(
			workerConfig({
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://user:pw-secret@d.example/key/path-secret',
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: TOKEN,
				WORKERS_IPFS_GATEWAYS: 'https://user:pw-secret@d.example/key/path-secret,https://a.example',
			})
		);
		const [dedicated, sameUrl, other] = pool.gateways;
		expect(dedicated?.requestHeaders()).toEqual({
			accept: IPFS_RAW_BLOCK_MEDIA_TYPE,
			'x-pinata-gateway-token': TOKEN,
		});
		expect(sameUrl?.requestHeaders()).toEqual({ accept: IPFS_RAW_BLOCK_MEDIA_TYPE });
		expect(other?.requestHeaders()).toEqual({ accept: IPFS_RAW_BLOCK_MEDIA_TYPE });
		expect(new Set(pool.gateways.map((gateway) => gateway.circuitName)).size).toBe(3);
		for (const text of [
			JSON.stringify(pool),
			Bun.inspect(pool),
			JSON.stringify(dedicated),
			Bun.inspect(dedicated),
		]) {
			expect(text).not.toContain(TOKEN);
			expect(text).not.toContain('secret');
			expect(text).toContain('d.example');
		}
		expect(JSON.stringify(dedicated)).toContain('[redacted]');
	});

	test('fetch disabled or an empty pool: released with no request', async () => {
		const clock = new ManualIpfsResolverClock();
		const mock = mockGateways(clock, { 'd.example': () => ({ status: 200 }) });
		const { cid } = rawBlock('disabled');
		const disabled = createIpfsGatewayPool(
			workerConfig({
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://d.example',
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: TOKEN,
				WORKERS_IPFS_FETCH_ENABLED: 'false',
			}),
			{ clock, fetchBytes: mock.fetchBytes }
		);
		expect(disabled.canResolve()).toBe(false);
		expect(await disabled.resolve(cid)).toEqual({ result: 'released', cid, requests: [] });
		const empty = createIpfsGatewayPool(workerConfig({ WORKERS_IPFS_GATEWAYS: '' }), {
			clock,
			fetchBytes: mock.fetchBytes,
		});
		expect(empty.canResolve()).toBe(false);
		expect(empty.nextUsableAt()).toBeUndefined();
		expect(await empty.resolve(cid)).toEqual({ result: 'released', cid, requests: [] });
		expect(mock.requests).toEqual([]);
	});

	test('FR-12 request policy: zero redirects, the IPFS timeout, a cap of maximum + 1, the parse guards', async () => {
		const clock = new ManualIpfsResolverClock();
		const policies: unknown[] = [];
		const signals: (AbortSignal | undefined)[] = [];
		const pool = createIpfsGatewayPool(
			workerConfig({
				WORKERS_IPFS_GATEWAYS: 'https://a.example',
				WORKERS_IPFS_MAX_DOCUMENT_BYTES: '2048',
				WORKERS_PARSE_IPFS_REQUEST_TIMEOUT_MS: '9000',
				WORKERS_PARSE_ALLOW_HTTP: 'true',
				WORKERS_PARSE_MAX_REDIRECTS: '5',
				WORKERS_PARSE_MAX_RESPONSE_BYTES: '4096',
			}),
			{
				clock,
				fetchBytes: async (_url, policy, options) => {
					policies.push(policy);
					signals.push(options.signal);
					return { outcome: 'success', statusCode: 404, headers: {} };
				},
			}
		);
		await clock.runUntilSettled(pool.resolve(rawBlock('policy').cid));
		expect(policies).toEqual([
			expect.objectContaining({
				allowHttp: true,
				allowPrivateNetworks: false,
				maxRedirects: 0,
				requestTimeoutMs: 9_000,
				maxResponseBytes: 2_049,
			}),
		]);
		expect(signals[0]).toBeInstanceOf(AbortSignal);
	});

	test('refuses a CID it cannot verify before any request', async () => {
		const clock = new ManualIpfsResolverClock();
		const mock = mockGateways(clock, { 'a.example': () => ({ status: 200 }) });
		const pool = createIpfsGatewayPool(workerConfig(TWO_PUBLIC), {
			clock,
			fetchBytes: mock.fetchBytes,
		});
		await expect(pool.resolve('ipfs://bafy')).rejects.toThrow(IpfsResolverInputError);
		expect(mock.requests).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Request shape and header placement through the real fetchRemoteBytes
// (AC-15, AC-41)
// ---------------------------------------------------------------------------

type SeenRequest = {
	url: string;
	host: string;
	headers: Record<string, string>;
	redirect?: string;
};

function recordingTransport(
	answers: Record<string, (url: string) => Response>,
	addresses: Record<string, string> = {}
) {
	const seen: SeenRequest[] = [];
	return {
		seen,
		transport: {
			fetcher: async (input: string, init?: RequestInit) => {
				const url = new URL(input);
				const headers: Record<string, string> = {};
				new Headers(init?.headers).forEach((value, name) => {
					headers[name] = value;
				});
				seen.push({ url: input, host: url.host, headers, redirect: init?.redirect });
				const answer = answers[url.host];
				if (!answer) {
					throw new Error('connect ECONNREFUSED');
				}
				return answer(input);
			},
			resolve: async (hostname: string) => [
				{ address: addresses[hostname] ?? '93.184.216.34', family: 4 },
			],
		},
	};
}

const rawResponse = (block: Uint8Array, status = 200) =>
	new Response(block, { status, headers: { 'content-type': IPFS_RAW_BLOCK_MEDIA_TYPE } });

describe('requests through fetchRemoteBytes', () => {
	const one = rawBlock('one');
	const two = rawBlock('two');
	const three = rawBlock('three');
	const blocks = new Map([one, two, three].map((entry) => [entry.cid, entry.block]));
	const cidOf = (url: string) => new URL(url).pathname.split('/ipfs/')[1] as string;

	function pool(
		env: Record<string, string>,
		transport: ReturnType<typeof recordingTransport>['transport']
	) {
		return createIpfsGatewayPool(
			workerConfig({
				WORKERS_IPFS_DEDICATED_GATEWAY_RPS: '200',
				WORKERS_IPFS_GATEWAY_RPS: '50',
				...env,
			}),
			{ clock: systemIpfsResolverClock, transport }
		);
	}

	test('AC-41: the token goes to the dedicated gateway only, beside Accept, on the bare raw URL', async () => {
		const recorder = recordingTransport({
			'dedicated.example': (url) =>
				cidOf(url) === one.cid
					? rawResponse(one.block)
					: new Response('busy', { status: cidOf(url) === two.cid ? 503 : 404 }),
			'a.example': (url) =>
				cidOf(url) === two.cid ? rawResponse(two.block) : new Response('missing', { status: 404 }),
			'b.example': () => new Response('missing', { status: 404 }),
		});
		const resolver = pool(
			{
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://dedicated.example/base',
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: 'T',
				...TWO_PUBLIC,
			},
			recorder.transport
		);
		const first = await resolver.resolve(one.cid);
		const second = await resolver.resolve(two.cid);
		const third = await resolver.resolve(three.cid);
		expect(first).toMatchObject({ result: 'resolved', sourceGateway: 'dedicated.example' });
		expect(second).toMatchObject({ result: 'resolved', sourceGateway: 'a.example' });
		expect(second.requests.map((request) => [request.gateway, request.outcome])).toEqual([
			['dedicated.example', 'gateway_error'],
			['a.example', 'ok'],
		]);
		expect(third).toMatchObject({ result: 'counted', outcome: 'not_found' });
		expect(third.requests).toHaveLength(3);

		const dedicated = recorder.seen.filter((request) => request.host === 'dedicated.example');
		const publics = recorder.seen.filter((request) => request.host !== 'dedicated.example');
		expect(dedicated).toHaveLength(3);
		for (const request of dedicated) {
			expect(request.headers).toEqual({
				accept: IPFS_RAW_BLOCK_MEDIA_TYPE,
				'x-pinata-gateway-token': 'T',
			});
			const url = new URL(request.url);
			expect(url.pathname).toMatch(/^\/base\/ipfs\/b[a-z2-7]+$/);
			expect([...url.searchParams.entries()]).toEqual([['format', 'raw']]);
			expect(request.redirect).toBe('manual');
		}
		expect(publics.length).toBe(3);
		for (const request of publics) {
			expect(request.headers).toEqual({ accept: IPFS_RAW_BLOCK_MEDIA_TYPE });
			expect(JSON.stringify(request)).not.toContain('"T"');
			expect(request.url).toBe(`https://${request.host}/ipfs/${cidOf(request.url)}?format=raw`);
		}
		expect(blocks.get(one.cid)).toEqual((first as { block: Uint8Array }).block);
	});

	test('AC-41: a custom header name carries the token as given', async () => {
		const recorder = recordingTransport({ 'dedicated.example': () => rawResponse(one.block) });
		const resolver = pool(
			{
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://dedicated.example',
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: 'Bearer T',
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER: 'authorization',
				WORKERS_IPFS_GATEWAYS: '',
			},
			recorder.transport
		);
		expect(await resolver.resolve(one.cid)).toMatchObject({ result: 'resolved' });
		expect(recorder.seen.map((request) => request.headers)).toEqual([
			{ accept: IPFS_RAW_BLOCK_MEDIA_TYPE, authorization: 'Bearer T' },
		]);
	});

	test('AC-15, AC-41: a 301 from the dedicated gateway is not followed and the token reaches no second host', async () => {
		const recorder = recordingTransport({
			'dedicated.example': () =>
				new Response(null, {
					status: 301,
					headers: { location: `https://a.example/elsewhere/${one.cid}` },
				}),
			'a.example': (url) =>
				new URL(url).pathname.startsWith('/elsewhere')
					? new Response('followed', { status: 500 })
					: rawResponse(one.block),
		});
		const resolver = pool(
			{
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://dedicated.example',
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: 'T',
				WORKERS_IPFS_GATEWAYS: 'https://a.example',
			},
			recorder.transport
		);
		const result = await resolver.resolve(one.cid);
		expect(result).toMatchObject({ result: 'resolved', sourceGateway: 'a.example' });
		expect(result.requests[0]).toMatchObject({
			gateway: 'dedicated.example',
			outcome: 'gateway_error',
			statusCode: 301,
		});
		expect(recorder.seen.map((request) => new URL(request.url).pathname)).toEqual([
			`/ipfs/${one.cid}`,
			`/ipfs/${one.cid}`,
		]);
		expect(recorder.seen[1]?.headers).toEqual({ accept: IPFS_RAW_BLOCK_MEDIA_TYPE });
	});

	test('AC-41: a public entry with the dedicated URL sends no token; no token means no header', async () => {
		const recorder = recordingTransport({
			'd.example': (() => {
				let calls = 0;
				return () =>
					calls++ === 0 ? new Response('busy', { status: 503 }) : rawResponse(one.block);
			})(),
		});
		const resolver = pool(
			{
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://d.example',
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: 'T',
				WORKERS_IPFS_GATEWAYS: 'https://d.example',
			},
			recorder.transport
		);
		expect(await resolver.resolve(one.cid)).toMatchObject({ result: 'resolved' });
		expect(recorder.seen.map((request) => request.headers)).toEqual([
			{ accept: IPFS_RAW_BLOCK_MEDIA_TYPE, 'x-pinata-gateway-token': 'T' },
			{ accept: IPFS_RAW_BLOCK_MEDIA_TYPE },
		]);

		for (const env of [
			{ WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://d.example', ...TWO_PUBLIC },
			{
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://d.example',
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER: 'x-custom-key',
				...TWO_PUBLIC,
			},
			{},
		]) {
			const keyless = recordingTransport({
				'd.example': () => new Response('missing', { status: 404 }),
				'a.example': () => new Response('missing', { status: 404 }),
				'b.example': () => new Response('missing', { status: 404 }),
				'ipfs.filebase.io': () => new Response('missing', { status: 404 }),
				'gateway.pinata.cloud': () => new Response('missing', { status: 404 }),
			});
			const result = await pool(env, keyless.transport).resolve(two.cid);
			expect(result).toMatchObject({ result: 'counted', outcome: 'not_found' });
			expect(keyless.seen.length).toBeGreaterThan(0);
			for (const request of keyless.seen) {
				expect(request.headers).toEqual({ accept: IPFS_RAW_BLOCK_MEDIA_TYPE });
			}
		}
	});

	test('AC-15: a gateway host on a private address is denied unless private networks are allowed', async () => {
		const answers = {
			'dedicated.example': () => rawResponse(one.block),
			'a.example': () => rawResponse(one.block),
		};
		const denied = recordingTransport(answers, { 'dedicated.example': '10.0.0.5' });
		const env = {
			WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://dedicated.example',
			WORKERS_IPFS_GATEWAYS: 'https://a.example',
		};
		const result = await pool(env, denied.transport).resolve(one.cid);
		expect(result).toMatchObject({ result: 'resolved', sourceGateway: 'a.example' });
		expect(result.requests[0]).toMatchObject({
			gateway: 'dedicated.example',
			outcome: 'gateway_error',
		});
		expect(result.requests[0]?.statusCode).toBeUndefined();
		expect(denied.seen.map((request) => request.host)).toEqual(['a.example']);

		const allowed = recordingTransport(answers, { 'dedicated.example': '10.0.0.5' });
		const relaxed = await pool(
			{ ...env, WORKERS_PARSE_ALLOW_PRIVATE_NETWORKS: 'true' },
			allowed.transport
		).resolve(one.cid);
		expect(relaxed).toMatchObject({ result: 'resolved', sourceGateway: 'dedicated.example' });
	});

	test('AC-14: N bytes resolve; matching N+1 and N+2 byte blocks are oversized, declared or streamed', async () => {
		const N = 1_024;
		const sized = [N, N + 1, N + 2].map((length) => rawBlock(`size-${length}`, length));
		for (const streamed of [false, true]) {
			const answer = (url: string) => {
				const entry = sized.find((candidate) => candidate.cid === cidOf(url)) as {
					block: Uint8Array;
				};
				if (!streamed) {
					return rawResponse(entry.block);
				}
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(entry.block.subarray(0, 512));
						controller.enqueue(entry.block.subarray(512));
						controller.close();
					},
				});
				return new Response(stream, {
					status: 200,
					headers: { 'content-type': IPFS_RAW_BLOCK_MEDIA_TYPE },
				});
			};
			const recorder = recordingTransport({ 'a.example': answer, 'b.example': answer });
			const resolver = pool(
				{ ...TWO_PUBLIC, WORKERS_IPFS_MAX_DOCUMENT_BYTES: String(N) },
				recorder.transport
			);
			const [exact, plusOne, plusTwo] = await resolver.resolveAll(sized.map((entry) => entry.cid));
			expect(exact).toMatchObject({ result: 'resolved' });
			expect((exact as { block: Uint8Array }).block.byteLength).toBe(N);
			for (const result of [plusOne, plusTwo]) {
				expect(result).toEqual({
					result: 'counted',
					cid: result?.cid as string,
					outcome: 'oversized',
					requests: expect.any(Array),
				});
				expect(result?.requests.map((request) => request.outcome)).toEqual([
					'oversized',
					'oversized',
				]);
				expect(result).not.toHaveProperty('block');
			}
		}
	});

	test('AC-14: a flipped byte never resolves; a verified dag-pb node with links does', async () => {
		const flipped = fixtureBlock('flipped-byte');
		const linked = fixtureBlock('dag-pb-with-links');
		const answer = (url: string) =>
			rawResponse(cidOf(url) === flipped.cid ? flipped.block : linked.block);
		const recorder = recordingTransport({ 'a.example': answer, 'b.example': answer });
		const resolver = pool(TWO_PUBLIC, recorder.transport);
		const bad = await resolver.resolve(flipped.cid);
		expect(bad).toMatchObject({ result: 'counted', outcome: 'hash_mismatch' });
		expect(bad).not.toHaveProperty('block');
		const good = await resolver.resolve(linked.cid);
		expect(good).toMatchObject({ result: 'resolved', codec: 'dag-pb', block: linked.block });
	});
});

// ---------------------------------------------------------------------------
// Rate, in-flight cap, cooldown and circuit under an injected clock (AC-16)
// ---------------------------------------------------------------------------

const ok = (block: Uint8Array, latencyMs = 0): Answer => ({
	status: 200,
	body: block,
	contentType: IPFS_RAW_BLOCK_MEDIA_TYPE,
	latencyMs,
});

function blockServer(
	entries: readonly { cid: string; block: Uint8Array }[],
	latencyMs = 0
): Handler {
	const byCid = new Map(entries.map((entry) => [entry.cid, entry.block]));
	return (cid) => {
		const block = byCid.get(cid);
		return block ? ok(block, latencyMs) : { status: 404 };
	};
}

const manyBlocks = (count: number, prefix: string) =>
	Array.from({ length: count }, (_, index) => rawBlock(`${prefix}-${index}`));

describe('dispatch under an injected clock', () => {
	test('AC-16: a 429 with Retry-After 120 cools the gateway for 120 s and the next gateway is used', async () => {
		const clock = new ManualIpfsResolverClock();
		const entries = manyBlocks(30, 'cool');
		const serve = blockServer(entries);
		const mock = mockGateways(clock, {
			'a.example': (cid, index) =>
				index === 0 ? { status: 429, retryAfter: '120' } : serve(cid, index),
			'b.example': serve,
		});
		const pool = createIpfsGatewayPool(workerConfig(TWO_PUBLIC), {
			clock,
			fetchBytes: mock.fetchBytes,
		});
		const results: IpfsAttemptResult[] = [];
		for (const entry of entries) {
			results.push(await clock.runUntilSettled(pool.resolve(entry.cid)));
			await clock.advanceBy(5_000);
		}
		const aTimes = mock.requests
			.filter((request) => request.host === 'a.example')
			.map((request) => request.at);
		expect(aTimes[0]).toBe(0);
		expect(aTimes.slice(1).every((at) => at >= 120_000)).toBe(true);
		expect(aTimes.length).toBeGreaterThan(1);
		expect(results[0]).toMatchObject({ result: 'resolved', sourceGateway: 'b.example' });
		expect(results[0]?.requests[0]).toMatchObject({
			outcome: 'rate_limited',
			cooldownSeconds: 120,
			retryAfterSeen: true,
		});
		for (const result of results.slice(1, 24)) {
			expect(result).toMatchObject({ result: 'resolved', sourceGateway: 'b.example' });
			expect(result.requests).toHaveLength(1);
		}
		expect(results.every((result) => result.result === 'resolved')).toBe(true);
	});

	test('AC-16: over any 10 s window a gateway gets at most rate × 10 + capacity requests, never over its cap', async () => {
		const clock = new ManualIpfsResolverClock();
		const entries = manyBlocks(120, 'window');
		const mock = mockGateways(clock, {
			'a.example': blockServer(entries, 1_300),
			'b.example': blockServer(entries, 400),
		});
		const pool = createIpfsGatewayPool(
			workerConfig({
				...TWO_PUBLIC,
				WORKERS_IPFS_GATEWAY_RPS: '2.5',
				WORKERS_IPFS_GATEWAY_MAX_CONCURRENT: '2',
			}),
			{ clock, fetchBytes: mock.fetchBytes }
		);
		const results = await clock.runUntilSettled(pool.resolveAll(entries.map((entry) => entry.cid)));
		for (const host of ['a.example', 'b.example']) {
			const times = mock.requests
				.filter((request) => request.host === host)
				.map((request) => request.at);
			expect(times.length).toBeGreaterThan(10);
			expect(maxInWindow(times, 10_000)).toBeLessThanOrEqual(2.5 * 10 + 3);
			expect(mock.maxInFlight.get(host)).toBeLessThanOrEqual(2);
		}
		// The cap binds gateway a (2 in flight for 1.3 s each); a CID left without a slot for 30 s is released.
		expect(
			results.every((result) => result.result === 'resolved' || result.result === 'released')
		).toBe(true);
	});

	test('AC-16: two gateways at 1 rps resolve 50 CIDs within 26 s, both used', async () => {
		const clock = new ManualIpfsResolverClock();
		const entries = manyBlocks(50, 'fifty');
		const mock = mockGateways(clock, {
			'a.example': blockServer(entries),
			'b.example': blockServer(entries),
		});
		const pool = createIpfsGatewayPool(workerConfig(TWO_PUBLIC), {
			clock,
			fetchBytes: mock.fetchBytes,
		});
		expect(pool.batchSize).toBe(50);
		const results = await clock.runUntilSettled(pool.resolveAll(entries.map((entry) => entry.cid)));
		expect(results.every((result) => result.result === 'resolved')).toBe(true);
		expect(clock.now()).toBeLessThanOrEqual(26_000);
		const hosts = new Set(mock.requests.map((request) => request.host));
		expect(hosts).toEqual(new Set(['a.example', 'b.example']));
		expect(mock.requests).toHaveLength(50);
	});

	test('a CID never waits on an earlier gateway while a later usable one has capacity', async () => {
		const clock = new ManualIpfsResolverClock();
		const entries = manyBlocks(3, 'order');
		const mock = mockGateways(clock, {
			'a.example': blockServer(entries, 5_000),
			'b.example': blockServer(entries, 5_000),
		});
		const pool = createIpfsGatewayPool(workerConfig(TWO_PUBLIC), {
			clock,
			fetchBytes: mock.fetchBytes,
		});
		const run = pool.resolveAll(entries.map((entry) => entry.cid));
		await clock.advanceBy(0);
		expect(mock.requests.map((request) => [request.host, request.at])).toEqual([
			['a.example', 0],
			['b.example', 0],
		]);
		await clock.runUntilSettled(run);
		// The third CID went to whichever gateway gained a token first: a, at 1 s.
		expect(mock.requests[2]).toMatchObject({ host: 'a.example', at: 1_000 });
	});

	test('a CID that gets no token or slot within 30 s is released, with nothing sent', async () => {
		const clock = new ManualIpfsResolverClock();
		const entries = manyBlocks(40, 'starve');
		const mock = mockGateways(clock, { 'a.example': blockServer(entries) });
		const pool = createIpfsGatewayPool(
			workerConfig({ WORKERS_IPFS_GATEWAYS: 'https://a.example' }),
			{
				clock,
				fetchBytes: mock.fetchBytes,
			}
		);
		const results = await clock.runUntilSettled(pool.resolveAll(entries.map((entry) => entry.cid)));
		const resolved = results.filter((result) => result.result === 'resolved');
		const released = results.filter((result) => result.result === 'released');
		expect(resolved).toHaveLength(31); // 1 at once, then 1 per second through 30 s
		expect(released).toHaveLength(9);
		expect(released.every((result) => result.requests.length === 0)).toBe(true);
		expect(clock.now()).toBe(30_000);
	});

	test('a gateway that stops being usable during the wait is skipped at once', async () => {
		const clock = new ManualIpfsResolverClock();
		const [x, y] = manyBlocks(2, 'leave');
		const mock = mockGateways(clock, {
			// a: one slot; its first answer arrives at 2 s as a 429.
			'a.example': () => ({ status: 429, latencyMs: 2_000 }),
			'b.example': () => ({ status: 404 }),
		});
		const pool = createIpfsGatewayPool(
			workerConfig({ ...TWO_PUBLIC, WORKERS_IPFS_GATEWAY_MAX_CONCURRENT: '1' }),
			{ clock, fetchBytes: mock.fetchBytes }
		);
		const settledAt = new Map<string, number>();
		const [first, second] = await clock.runUntilSettled(
			pool.resolveAll([x?.cid as string, y?.cid as string], {
				onResult: (result) => {
					settledAt.set(result.cid, clock.now());
				},
			})
		);
		// y was sent to b at once, then waited for a's slot; the 429 at 2 s ended that wait.
		expect(second).toMatchObject({ result: 'deferred', skipped: 1 });
		expect(second?.requests.map((request) => request.outcome)).toEqual(['not_found']);
		expect(settledAt.get(y?.cid as string)).toBe(2_000);
		expect(first?.requests.map((request) => request.outcome)).toEqual([
			'rate_limited',
			'not_found',
		]);
		expect(mock.requests.filter((request) => request.host === 'a.example')).toHaveLength(1);
	});
});

// ---------------------------------------------------------------------------
// Attempt results and the retry schedule (AC-17)
// ---------------------------------------------------------------------------

function twoGatewayPool(
	clock: ManualIpfsResolverClock,
	handlers: { a: Handler; b: Handler },
	env: Record<string, string> = {}
) {
	const mock = mockGateways(clock, { 'a.example': handlers.a, 'b.example': handlers.b });
	const pool = createIpfsGatewayPool(workerConfig({ ...TWO_PUBLIC, ...env }), {
		clock,
		fetchBytes: mock.fetchBytes,
	});
	return { pool, mock };
}

describe('attempt results', () => {
	const entry = rawBlock('attempt');
	const answers: Record<string, Handler> = {
		'429': () => ({ status: 429, retryAfter: '120' }),
		timeout: () => ({ status: 0, timeout: true }),
		'503': () => ({ status: 503 }),
		'404': () => ({ status: 404 }),
	};

	for (const [name, a, b] of [
		['both answer 429', '429', '429'],
		['both time out', 'timeout', 'timeout'],
		['both answer 503', '503', '503'],
		['one answers 404 while the other times out', '404', 'timeout'],
	] as const) {
		test(`AC-17: ${name}: deferred, attempts 0, deferrals 1, retry 30 s after the write`, async () => {
			const clock = new ManualIpfsResolverClock();
			const { pool, mock } = twoGatewayPool(clock, {
				a: answers[a] as Handler,
				b: answers[b] as Handler,
			});
			const row = modelRow(entry.cid);
			const result = await clock.runUntilSettled(pool.resolve(entry.cid));
			applyResult(row, result, clock.now());
			expect(result.result).toBe('deferred');
			expect(mock.requests).toHaveLength(2);
			expect(row).toMatchObject({
				status: 'pending',
				attempts: 0,
				deferrals: 1,
				lastOutcome: null,
			});
			expect(row.nextAttemptAt - clock.now()).toBe(30_000);
		});
	}

	test('AC-17: both circuits open: released, no request, only the claim would change', async () => {
		const clock = new ManualIpfsResolverClock();
		const { pool, mock } = twoGatewayPool(
			clock,
			{ a: answers['503'] as Handler, b: answers['503'] as Handler },
			{
				WORKERS_CIRCUIT_FAILURE_THRESHOLD: '1',
			}
		);
		await clock.runUntilSettled(pool.resolve(rawBlock('trip').cid));
		expect(pool.gateways.map((gateway) => gateway.circuit.snapshot().state)).toEqual([
			'open',
			'open',
		]);
		expect(pool.canResolve()).toBe(false);
		expect(pool.nextUsableAt()).toBe(60_000);
		const before = mock.requests.length;
		const row = modelRow(entry.cid);
		const snapshot = structuredClone(row);
		const result = await clock.runUntilSettled(pool.resolve(entry.cid));
		expect(result).toEqual({ result: 'released', cid: entry.cid, requests: [] });
		applyResult(row, result, clock.now());
		expect({ ...row, results: [], outcomes: [] }).toEqual({
			...snapshot,
			results: [],
			outcomes: [],
		});
		expect(mock.requests).toHaveLength(before);
	});

	test('AC-17: both answer 404: counted; the eighth attempt makes the row unavailable with not_found', async () => {
		const clock = new ManualIpfsResolverClock();
		const { pool } = twoGatewayPool(clock, {
			a: answers['404'] as Handler,
			b: answers['404'] as Handler,
		});
		const row = modelRow(entry.cid);
		const first = await clock.runUntilSettled(pool.resolve(entry.cid));
		applyResult(row, first, clock.now());
		expect(first).toMatchObject({ result: 'counted', outcome: 'not_found' });
		expect(row).toMatchObject({ attempts: 1, deferrals: 0, nextAttemptAt: 5 * MINUTE });
		await runModelLoop({ clock, pool, rows: [row], untilMs: 48 * HOUR });
		expect(row).toMatchObject({ status: 'unavailable', attempts: 8, lastOutcome: 'not_found' });
		expect(row.results).toEqual(Array(8).fill('counted'));
	});

	test('AC-17: no gateway serves the raw block: counted, unavailable with no_raw_support, nothing resolved', async () => {
		const dagPb = fixtureBlock('dag-pb-single-block');
		const clock = new ManualIpfsResolverClock();
		const json: Handler = () => ({
			status: 200,
			body: new TextEncoder().encode('{"name":"Ada"}'),
			contentType: 'application/json',
		});
		const { pool } = twoGatewayPool(clock, { a: json, b: json });
		const row = modelRow(dagPb.cid);
		await runModelLoop({ clock, pool, rows: [row], untilMs: 48 * HOUR });
		expect(row).toMatchObject({
			status: 'unavailable',
			attempts: 8,
			lastOutcome: 'no_raw_support',
		});
		expect(row.block).toBeUndefined();
		expect(row.results).toEqual(Array(8).fill('counted'));
	});

	test('counted last_outcome picks hash_mismatch, then oversized, then not_found, then no_raw_support', async () => {
		const dagPb = fixtureBlock('dag-pb-single-block');
		const clock = new ManualIpfsResolverClock();
		const wrong = new TextEncoder().encode('{"x":1}');
		const pairs: [Answer, Answer, IpfsCountedOutcome][] = [
			[
				{ status: 404 },
				{ status: 200, body: wrong, contentType: IPFS_RAW_BLOCK_MEDIA_TYPE },
				'hash_mismatch',
			],
			[{ status: 404 }, { status: 200, body: new Uint8Array(300_000) }, 'oversized'],
			[{ status: 410 }, { status: 200, body: wrong, contentType: 'application/json' }, 'not_found'],
			[{ status: 200, body: wrong }, { status: 200, body: wrong }, 'no_raw_support'],
		];
		for (const [a, b, outcome] of pairs) {
			const { pool } = twoGatewayPool(clock, { a: () => a, b: () => b });
			expect(await clock.runUntilSettled(pool.resolve(dagPb.cid))).toMatchObject({
				result: 'counted',
				outcome,
			});
		}
	});

	test('AC-17: repeated 503s open the circuit after the threshold; the gateway is skipped until reset', async () => {
		const clock = new ManualIpfsResolverClock();
		const entries = manyBlocks(8, 'circuit');
		const { pool, mock } = twoGatewayPool(
			clock,
			{ a: answers['503'] as Handler, b: blockServer(entries) },
			{ WORKERS_CIRCUIT_FAILURE_THRESHOLD: '3', WORKERS_CIRCUIT_RESET_MS: '60000' }
		);
		for (const entry of entries.slice(0, 6)) {
			expect(await clock.runUntilSettled(pool.resolve(entry.cid))).toMatchObject({
				result: 'resolved',
			});
			await clock.advanceBy(2_000);
		}
		expect(mock.requests.filter((request) => request.host === 'a.example')).toHaveLength(3);
		expect(pool.gateways[0]?.circuit.snapshot().state).toBe('open');
		await clock.advanceTo(2_000 * 2 + 60_000);
		expect(await clock.runUntilSettled(pool.resolve(entries[6]?.cid as string))).toMatchObject({
			result: 'resolved',
		});
		const aRequests = mock.requests.filter((request) => request.host === 'a.example');
		expect(aRequests).toHaveLength(4);
		expect(aRequests[3]?.at).toBeGreaterThanOrEqual(64_000);
		expect(pool.gateways[0]?.circuit.snapshot().state).toBe('open');
	});

	test('AC-17: a half-open circuit admits one probe; other CIDs skip that gateway meanwhile', async () => {
		const clock = new ManualIpfsResolverClock();
		const entries = manyBlocks(3, 'probe');
		let failing = true;
		const { pool, mock } = twoGatewayPool(
			clock,
			{
				a: (cid) =>
					failing
						? { status: 503 }
						: ok(entries.find((e) => e.cid === cid)?.block as Uint8Array, 3_000),
				b: blockServer(entries),
			},
			{ WORKERS_CIRCUIT_FAILURE_THRESHOLD: '1', WORKERS_IPFS_GATEWAY_RPS: '10' }
		);
		await clock.runUntilSettled(pool.resolve(entries[0]?.cid as string));
		expect(pool.gateways[0]?.circuit.snapshot().state).toBe('open');
		await clock.advanceTo(60_000);
		failing = false;
		const results = await clock.runUntilSettled(
			pool.resolveAll(entries.slice(1).map((entry) => entry.cid))
		);
		const probes = mock.requests.filter(
			(request) => request.host === 'a.example' && request.at >= 60_000
		);
		expect(probes).toHaveLength(1);
		expect(results.map((result) => (result as { sourceGateway?: string }).sourceGateway)).toEqual([
			'a.example',
			'b.example',
		]);
		expect(pool.gateways[0]?.circuit.snapshot().state).toBe('closed');
	});

	test('AC-17: thirteen attempts in 24 h at 0, 30, 90, … 73,890 s; the fourteenth due at 95,490 s', async () => {
		const clock = new ManualIpfsResolverClock();
		const { pool, mock } = twoGatewayPool(
			clock,
			{ a: answers['503'] as Handler, b: answers['503'] as Handler },
			{ WORKERS_CIRCUIT_FAILURE_THRESHOLD: '20' }
		);
		const row = modelRow(entry.cid);
		await runModelLoop({ clock, pool, rows: [row], untilMs: 24 * HOUR });
		const expected = [
			0, 30, 90, 210, 450, 930, 1_890, 3_810, 7_650, 15_330, 30_690, 52_290, 73_890,
		];
		expect(row.attemptStarts.map((at) => at / 1_000)).toEqual(expected);
		expect(row.nextAttemptAt / 1_000).toBe(95_490);
		expect(row).toMatchObject({ status: 'pending', attempts: 0, deferrals: 13 });
		const starts = row.attemptStarts;
		for (let index = 11; index < starts.length; index += 1) {
			expect((starts[index] as number) - (starts[index - 1] as number)).toBe(6 * HOUR);
		}
		for (const host of ['a.example', 'b.example']) {
			expect(mock.requests.filter((request) => request.host === host)).toHaveLength(13);
		}
	});

	for (const [name, handler, env] of [
		['429 with Retry-After 120', () => ({ status: 429, retryAfter: '120' }), {}],
		['the default circuit threshold', () => ({ status: 503 }), {}],
	] as const) {
		test(`AC-17: with ${name}, attempt n never starts before the n-th listed time; at most 13 in 24 h`, async () => {
			const clock = new ManualIpfsResolverClock();
			const { pool } = twoGatewayPool(clock, { a: handler, b: handler }, env);
			const row = modelRow(entry.cid);
			await runModelLoop({ clock, pool, rows: [row], untilMs: 24 * HOUR });
			const expected = [
				0, 30, 90, 210, 450, 930, 1_890, 3_810, 7_650, 15_330, 30_690, 52_290, 73_890,
			];
			const sent = row.attemptStarts.filter((_, index) => row.results[index] !== 'released');
			expect(sent.length).toBeLessThanOrEqual(13);
			sent.forEach((at, index) => {
				expect(at / 1_000).toBeGreaterThanOrEqual(expected[index] as number);
			});
			expect(row).toMatchObject({ status: 'pending', attempts: 0 });
		});
	}

	test('AC-17: a 48 h outage then recovery: nothing unavailable, every row due within 6 h, all resolve', async () => {
		const clock = new ManualIpfsResolverClock();
		const entries = manyBlocks(20, 'outage');
		const serve = blockServer(entries);
		let down = true;
		const { pool } = twoGatewayPool(clock, {
			a: (cid, index) => (down ? { status: 503 } : serve(cid, index)),
			b: (cid, index) => (down ? { status: 0, timeout: true } : serve(cid, index)),
		});
		const rows = entries.map((entry) => modelRow(entry.cid));
		const recovery = 48 * HOUR;
		await runModelLoop({ clock, pool, rows, untilMs: recovery });
		await clock.advanceTo(recovery);
		down = false;
		for (const row of rows) {
			expect(row.status).toBe('pending');
			expect(row.attempts).toBe(0);
			expect(row.everUnavailable).toBe(false);
			expect(row.nextAttemptAt).toBeLessThanOrEqual(recovery + 6 * HOUR);
			expect(row.deferrals).toBeGreaterThan(0);
		}
		await runModelLoop({ clock, pool, rows, untilMs: recovery + 7 * HOUR });
		expect(rows.every((row) => row.status === 'resolved')).toBe(true);
		expect(rows.some((row) => row.everUnavailable)).toBe(false);
		expect(rows.every((row) => row.results.every((result) => result !== 'counted'))).toBe(true);
	});

	test('AC-17: 503 and 429 with N+2-byte bodies are deferred on nine attempts; 404 with one is counted', async () => {
		const N = 1_024;
		const body = new Uint8Array(N + 2);
		for (const [status, code] of [
			[503, 'gateway_error'],
			[429, 'rate_limited'],
		] as const) {
			const clock = new ManualIpfsResolverClock();
			const answer: Handler = () => ({
				status,
				body,
				...(status === 429 ? { retryAfter: '120' } : {}),
			});
			const { pool, mock } = twoGatewayPool(
				clock,
				{ a: answer, b: answer },
				{
					WORKERS_IPFS_MAX_DOCUMENT_BYTES: String(N),
				}
			);
			const row = modelRow(entry.cid);
			const attemptsWithRequests = () =>
				row.results.filter((result) => result !== 'released').length;
			await runModelLoop({
				clock,
				pool,
				rows: [row],
				untilMs: 7 * 24 * HOUR,
				beforeTick: () => {
					if (attemptsWithRequests() >= 9) {
						row.status = 'resolved'; // stop the loop: nine attempts observed
					}
				},
			});
			row.status = 'pending';
			expect(attemptsWithRequests()).toBe(9);
			expect(
				row.results
					.filter((result) => result !== 'released')
					.every((result) => result === 'deferred')
			).toBe(true);
			expect(row).toMatchObject({ attempts: 0, lastOutcome: null, deferrals: 9 });
			expect(row.everUnavailable).toBe(false);
			expect(row.outcomes.length).toBeGreaterThanOrEqual(9);
			expect(row.outcomes.every((outcome) => outcome === code)).toBe(true);
			const sentRequests = mock.requests;
			expect(sentRequests).toHaveLength(row.outcomes.length);
			if (status === 429) {
				for (const host of ['a.example', 'b.example']) {
					const times = sentRequests
						.filter((request) => request.host === host)
						.map((request) => request.at);
					for (let index = 1; index < times.length; index += 1) {
						expect((times[index] as number) - (times[index - 1] as number)).toBeGreaterThanOrEqual(
							120_000
						);
					}
				}
			}
		}
		const clock = new ManualIpfsResolverClock();
		const notFound: Handler = () => ({ status: 404, body });
		const { pool } = twoGatewayPool(
			clock,
			{ a: notFound, b: notFound },
			{ WORKERS_IPFS_MAX_DOCUMENT_BYTES: String(N) }
		);
		const result = await clock.runUntilSettled(pool.resolve(entry.cid));
		expect(result).toMatchObject({ result: 'counted', outcome: 'not_found' });
		expect(result.requests.map((request) => request.outcome)).toEqual(['not_found', 'not_found']);
	});

	test('AC-17: per-request outcome codes for N+2-byte error bodies', async () => {
		const N = 1_024;
		const body = new Uint8Array(N + 2);
		const clock = new ManualIpfsResolverClock();
		const { pool } = twoGatewayPool(
			clock,
			{ a: () => ({ status: 503, body }), b: () => ({ status: 429, body, retryAfter: '120' }) },
			{ WORKERS_IPFS_MAX_DOCUMENT_BYTES: String(N) }
		);
		const result = await clock.runUntilSettled(pool.resolve(entry.cid));
		expect(result.result).toBe('deferred');
		expect(result.requests.map((request) => [request.outcome, request.statusCode])).toEqual([
			['gateway_error', 503],
			['rate_limited', 429],
		]);
		expect(pool.gateways[1]?.cooldownUntil).toBe(120_000);
	});

	test('a 404 from one gateway while the other is skipped is deferred, not counted', async () => {
		const clock = new ManualIpfsResolverClock();
		const { pool } = twoGatewayPool(clock, {
			a: answers['404'] as Handler,
			b: answers['429'] as Handler,
		});
		await clock.runUntilSettled(pool.resolve(rawBlock('cool-b').cid));
		const result = await clock.runUntilSettled(pool.resolve(entry.cid));
		expect(result).toMatchObject({ result: 'deferred', skipped: 1 });
		expect(result.requests.map((request) => request.outcome)).toEqual(['not_found']);
	});
});

// ---------------------------------------------------------------------------
// Shutdown
// ---------------------------------------------------------------------------

describe('abort signal', () => {
	test('aborts waiting and in-flight requests: aborted, no cooldown, no circuit failure', async () => {
		const clock = new ManualIpfsResolverClock();
		const entries = manyBlocks(5, 'abort');
		const mock = mockGateways(clock, { 'a.example': () => ({ status: 0, timeout: true }) });
		const pool = createIpfsGatewayPool(
			workerConfig({
				WORKERS_IPFS_GATEWAYS: 'https://a.example',
				WORKERS_CIRCUIT_FAILURE_THRESHOLD: '1',
			}),
			{ clock, fetchBytes: mock.fetchBytes }
		);
		const controller = new AbortController();
		const run = pool.resolveAll(
			entries.map((entry) => entry.cid),
			{ signal: controller.signal }
		);
		await clock.advanceBy(1_500);
		expect(mock.requests).toHaveLength(2);
		controller.abort();
		const results = await clock.runUntilSettled(run);
		expect(results.map((result) => result.result)).toEqual(Array(5).fill('aborted'));
		expect(results.flatMap((result) => result.requests)).toEqual([]);
		expect(pool.gateways[0]?.circuit.snapshot()).toMatchObject({ state: 'closed', failures: 0 });
		expect(pool.gateways[0]?.cooldownUntil).toBeUndefined();
		expect(pool.gateways[0]?.inFlight).toBe(0);
		expect(clock.now()).toBe(1_500);
		expect(
			await pool.resolve(entries[0]?.cid as string, { signal: controller.signal })
		).toMatchObject({
			result: 'aborted',
		});
	});
});

// ---------------------------------------------------------------------------
// A gateway that echoes the token (FR-37 item 4, resolver side of AC-42)
// ---------------------------------------------------------------------------

describe('echoing gateway', () => {
	test('verification still works and no record, result, stats or pool form carries the token', async () => {
		const clock = new ManualIpfsResolverClock();
		const raw = fixtureBlock('raw');
		const dagPb = fixtureBlock('dag-pb-single-block');
		const plain = rawBlock('plain');
		const echo = new TextEncoder().encode(`denied ${TOKEN}`);
		const plays: Answer[] = [
			{ status: 200, body: raw.block, contentType: TOKEN },
			{ status: 200, body: new TextEncoder().encode('{"x":1}'), contentType: TOKEN },
			{ status: 429, retryAfter: TOKEN },
			{ status: 401, body: echo, contentType: TOKEN },
			ok(plain.block),
		];
		const cids = [raw.cid, dagPb.cid, rawBlock('cooldown').cid, rawBlock('denied').cid, plain.cid];
		const mock = mockGateways(clock, {
			'd.example': (_cid, index) => plays[index] as Answer,
		});
		const pool = createIpfsGatewayPool(
			workerConfig({
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://d.example',
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: TOKEN,
				WORKERS_IPFS_GATEWAYS: '',
			}),
			{ clock, fetchBytes: mock.fetchBytes }
		);
		const results: IpfsAttemptResult[] = [];
		for (const cid of cids) {
			results.push(await clock.runUntilSettled(pool.resolve(cid)));
			if (results.length === 3) {
				await clock.advanceBy(60_000);
			}
		}
		expect(results.map((result) => result.result)).toEqual([
			'resolved',
			'counted',
			'deferred',
			'deferred',
			'resolved',
		]);
		expect(results[0]).toMatchObject({ block: raw.block });
		expect(results[1]).toMatchObject({ outcome: 'no_raw_support' });
		expect(results[2]?.requests[0]).toMatchObject({
			outcome: 'rate_limited',
			cooldownSeconds: 60,
			retryAfterSeen: true,
		});
		expect(results[3]?.requests[0]).toMatchObject({ outcome: 'gateway_error', statusCode: 401 });
		expect(
			mock.requests.every((request) => request.headers['x-pinata-gateway-token'] === TOKEN)
		).toBe(true);

		const stats = new IpfsGatewayStats();
		for (const result of results) {
			stats.recordAll(result.requests);
		}
		const withoutBlocks = results.map((result) => ({ ...result, block: undefined }));
		for (const text of [
			JSON.stringify(withoutBlocks),
			JSON.stringify(stats),
			JSON.stringify(pool),
			Bun.inspect(pool),
		]) {
			expect(text).not.toContain(TOKEN);
		}
		expect(stats.toJSON()['d.example']).toMatchObject({
			requests: 5,
			retryAfterSeen: 1,
			statuses: { '200': 3, '401': 1, '429': 1 },
		});
	});
});

// ---------------------------------------------------------------------------
// Per-host statistics
// ---------------------------------------------------------------------------

describe('IpfsGatewayStats', () => {
	test('counts statuses, timeouts, Retry-After presence and hash mismatches, with nearest-rank latency', () => {
		const stats = new IpfsGatewayStats();
		const base = { kind: 'public' as const, retryAfterSeen: false, timedOut: false, startedAt: 0 };
		stats.recordAll([
			{ ...base, gateway: 'a.example', outcome: 'ok', statusCode: 200, durationMs: 100 },
			{ ...base, gateway: 'a.example', outcome: 'hash_mismatch', statusCode: 200, durationMs: 300 },
			{
				...base,
				gateway: 'a.example',
				outcome: 'rate_limited',
				statusCode: 429,
				durationMs: 200,
				retryAfterSeen: true,
				cooldownSeconds: 60,
			},
			{
				...base,
				gateway: 'a.example',
				outcome: 'gateway_error',
				durationMs: 15_000,
				timedOut: true,
			},
			{ ...base, gateway: 'b.example', outcome: 'not_found', statusCode: 404, durationMs: 50 },
		]);
		expect(stats.toJSON()).toEqual({
			'a.example': {
				requests: 4,
				statuses: { '200': 2, '429': 1 },
				timeouts: 1,
				p50Ms: 200,
				p95Ms: 15_000,
				retryAfterSeen: 1,
				hashMismatches: 1,
				outcomes: { ok: 1, hash_mismatch: 1, rate_limited: 1, gateway_error: 1 },
			},
			'b.example': {
				requests: 1,
				statuses: { '404': 1 },
				timeouts: 0,
				p50Ms: 50,
				p95Ms: 50,
				retryAfterSeen: 0,
				hashMismatches: 0,
				outcomes: { not_found: 1 },
			},
		});
	});
});

// ---------------------------------------------------------------------------
// Dedicated throughput (resolver side of AC-44)
// ---------------------------------------------------------------------------

describe('dedicated gateway throughput', () => {
	const entries = manyBlocks(500, 'throughput');
	const cids = entries.map((entry) => entry.cid);

	async function run(env: Record<string, string>, publicLatency = 650) {
		const clock = new ManualIpfsResolverClock();
		const mock = mockGateways(clock, {
			'd.example': blockServer(entries, 650),
			'ipfs.filebase.io': blockServer(entries, publicLatency),
			'gateway.pinata.cloud': blockServer(entries, publicLatency),
		});
		const pool = createIpfsGatewayPool(
			workerConfig({ WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://d.example', ...env }),
			{ clock, fetchBytes: mock.fetchBytes }
		);
		const resolvedAt: number[] = [];
		const results = await clock.runUntilSettled(
			pool.resolveAll(cids, {
				onResult: (result) => {
					if (result.result === 'resolved') {
						resolvedAt.push(clock.now());
					}
				},
			})
		);
		return { clock, mock, pool, results, resolvedAt };
	}

	test('alone at 20 rps and 32 in flight: 500 resolve within 27.7 s, at most 32 in flight and 220 per 10 s', async () => {
		const { clock, mock, pool, results } = await run({ WORKERS_IPFS_GATEWAYS: '' });
		expect(pool.batchSize).toBe(500);
		expect(results.every((result) => result.result === 'resolved')).toBe(true);
		expect(clock.now()).toBeLessThanOrEqual(27_700);
		expect(clock.now()).toBe(24_650);
		expect(mock.maxInFlight.get('d.example')).toBeLessThanOrEqual(32);
		expect(
			maxInWindow(
				mock.requests.map((request) => request.at),
				10_000
			)
		).toBeLessThanOrEqual(220);
	});

	test('with 8 in flight: never more than 8, fewer than 400 resolved by 27.7 s', async () => {
		const { mock, resolvedAt } = await run({
			WORKERS_IPFS_GATEWAYS: '',
			WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT: '8',
		});
		expect(mock.maxInFlight.get('d.example')).toBe(8);
		expect(resolvedAt.filter((at) => at <= 27_700).length).toBeLessThan(400);
	});

	test('ahead of the default public pool: 500 resolve within 27.7 s, the dedicated gateway at 18 rps or more', async () => {
		const { clock, mock, results } = await run({});
		expect(results.every((result) => result.result === 'resolved')).toBe(true);
		expect(clock.now()).toBeLessThanOrEqual(27_700);
		const dedicated = mock.requests.filter((request) => request.host === 'd.example').length;
		expect(dedicated / (clock.now() / 1_000)).toBeGreaterThanOrEqual(18);
		expect(mock.requests.some((request) => request.host !== 'd.example')).toBe(true);
	});
});
