/**
 * Core-side proof of FR-3 (AC-4) against the installed
 * `@0xintuition/atom-parser/remote` `fetchRemoteBytes`. Requests go to a
 * loopback server through the package's own transport (`allowHttp` and
 * `allowPrivateNetworks` on), except the denial case, which keeps the
 * private-network guard on, and the network-failure case, which injects a
 * failing `fetcher`. No request leaves the machine.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { type FetchRemoteBytesResult, fetchRemoteBytes } from '@0xintuition/atom-parser/remote';
import { DEFAULT_FETCH_POLICY, type ResolvedFetchPolicy } from '@0xintuition/atom-parser/types';
import { verifyIpfsBlock } from './ipfs-verify';

const SENTINEL = 'remote-SENTINEL-9c41';
const CAP = 1_024;
const RAW = 'application/vnd.ipld.raw';

type Seen = { path: string; headers: Record<string, string> };
const seen: Seen[] = [];
let server: ReturnType<typeof Bun.serve>;
let base: string;

function chunked(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			for (let offset = 0; offset < bytes.byteLength; offset += 256) {
				controller.enqueue(bytes.subarray(offset, offset + 256));
			}
			controller.close();
		},
	});
}

const rawBlock = new TextEncoder().encode('{"@context":"https://schema.org","name":"Ada"}');
const over = new Uint8Array(CAP + 10).fill(0x61);

beforeAll(() => {
	server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const headers: Record<string, string> = {};
			request.headers.forEach((value, name) => {
				headers[name] = value;
			});
			seen.push({ path: url.pathname, headers });
			const streamed = url.searchParams.get('mode') === 'stream';
			const body = (bytes: Uint8Array) => (streamed ? chunked(bytes) : bytes);
			switch (url.pathname) {
				case '/ok':
					return new Response('ok', { status: 200 });
				case '/raw':
					return new Response(rawBlock, { status: 200, headers: { 'content-type': RAW } });
				case '/429':
					return new Response('slow down', { status: 429, headers: { 'retry-after': '120' } });
				case '/429-big':
					return new Response(body(over), { status: 429, headers: { 'retry-after': '120' } });
				case '/503-big':
					return new Response(body(over), { status: 503 });
				case '/200-big':
					return new Response(body(over), { status: 200 });
				case '/401':
					return new Response('unauthorized', { status: 401 });
				case '/301':
					return new Response(null, { status: 301, headers: { location: '/target' } });
				case '/target':
					return new Response('followed', { status: 200 });
				case '/hang':
					await Bun.sleep(5_000);
					return new Response('late', { status: 200 });
				case '/echo-type':
					return new Response(rawBlock, { status: 200, headers: { 'content-type': SENTINEL } });
				case '/echo-retry':
					return new Response('slow down', { status: 429, headers: { 'retry-after': SENTINEL } });
				case '/echo-body':
					return new Response(`denied ${SENTINEL}`, { status: 401 });
				default:
					return new Response('missing', { status: 404 });
			}
		},
	});
	base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
	server.stop(true);
});

const logged: string[] = [];
const originals = { ...console };
function captureConsole() {
	for (const level of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) {
		console[level] = (...args: unknown[]) => {
			logged.push(args.map((arg) => (typeof arg === 'string' ? arg : Bun.inspect(arg))).join(' '));
		};
	}
}
afterEach(() => {
	Object.assign(console, originals);
	logged.length = 0;
	seen.length = 0;
});

const policy = (overrides: Partial<ResolvedFetchPolicy> = {}): ResolvedFetchPolicy => ({
	...DEFAULT_FETCH_POLICY,
	allowHttp: true,
	allowPrivateNetworks: true,
	maxRedirects: 0,
	requestTimeoutMs: 3_000,
	maxResponseBytes: CAP,
	...overrides,
});

const diagnostics = (result: FetchRemoteBytesResult) =>
	JSON.stringify({ outcome: result.outcome, statusCode: result.statusCode, reason: result.reason });

describe('fetchRemoteBytes (AC-4)', () => {
	test('a private address is denied without a request', async () => {
		const result = await fetchRemoteBytes(`${base}/ok`, policy({ allowPrivateNetworks: false }));
		expect(result.outcome).toBe('denied');
		expect(result.bytes).toBeUndefined();
		expect(seen).toEqual([]);
	});

	test('a 429 keeps its status and Retry-After', async () => {
		const result = await fetchRemoteBytes(`${base}/429`, policy());
		expect(result).toMatchObject({
			outcome: 'success',
			statusCode: 429,
			headers: { retryAfter: '120' },
		});
	});

	test('a 301 is not followed with zero redirects', async () => {
		const result = await fetchRemoteBytes(`${base}/301`, policy());
		expect(result.outcome).toBe('redirect_limit_exceeded');
		expect(result.statusCode).toBe(301);
		expect(result.bytes).toBeUndefined();
		expect(seen.map((request) => request.path)).toEqual(['/301']);
	});

	for (const mode of ['declared', 'stream'] as const) {
		test(`a body over the cap is oversized with its status and Retry-After kept (${mode})`, async () => {
			const query = mode === 'stream' ? '?mode=stream' : '';
			const ok = await fetchRemoteBytes(`${base}/200-big${query}`, policy());
			expect(ok).toMatchObject({ outcome: 'oversized', statusCode: 200 });
			expect(ok.bytes).toBeUndefined();
			const limited = await fetchRemoteBytes(`${base}/429-big${query}`, policy());
			expect(limited).toMatchObject({
				outcome: 'oversized',
				statusCode: 429,
				headers: { retryAfter: '120' },
			});
			expect(limited.bytes).toBeUndefined();
			const unavailable = await fetchRemoteBytes(`${base}/503-big${query}`, policy());
			expect(unavailable).toMatchObject({ outcome: 'oversized', statusCode: 503 });
			expect(unavailable.bytes).toBeUndefined();
		});
	}

	test('an abort while the response is pending gives reason aborted and no bytes', async () => {
		const controller = new AbortController();
		const pending = fetchRemoteBytes(`${base}/hang`, policy(), { signal: controller.signal });
		while (!seen.some((request) => request.path === '/hang')) {
			await Bun.sleep(5);
		}
		controller.abort();
		const result = await pending;
		expect(result.reason).toBe('aborted');
		expect(result.bytes).toBeUndefined();
	});

	test('the header reaches the request to url only and no diagnostic, error or log', async () => {
		captureConsole();
		const headers = { 'x-test-key': SENTINEL };
		const results: FetchRemoteBytesResult[] = [];
		results.push(await fetchRemoteBytes(`${base}/ok`, policy(), { headers }));
		results.push(await fetchRemoteBytes(`${base}/401`, policy(), { headers }));
		results.push(await fetchRemoteBytes(`${base}/301`, policy(), { headers }));
		results.push(
			await fetchRemoteBytes(`${base}/ok`, policy(), {
				headers,
				fetcher: async () => {
					throw new Error(`connect ECONNREFUSED while sending ${SENTINEL}`);
				},
			})
		);
		const controller = new AbortController();
		const pending = fetchRemoteBytes(`${base}/hang`, policy(), {
			headers,
			signal: controller.signal,
		});
		while (!seen.some((request) => request.path === '/hang')) {
			await Bun.sleep(5);
		}
		controller.abort();
		results.push(await pending);
		Object.assign(console, originals);

		expect(results.map((result) => [result.outcome, result.statusCode])).toEqual([
			['success', 200],
			['success', 401],
			['redirect_limit_exceeded', 301],
			['error', undefined],
			['error', undefined],
		]);
		expect(results[3]?.reason).toBeDefined();
		expect(results[4]?.reason).toBe('aborted');
		for (const result of results) {
			expect(diagnostics(result)).not.toContain(SENTINEL);
		}
		expect(logged.join('\n')).not.toContain(SENTINEL);
		expect(seen.map((request) => request.path)).toEqual(['/ok', '/401', '/301', '/hang']);
		for (const request of seen) {
			expect(request.headers['x-test-key']).toBe(SENTINEL);
		}
	});

	test('a raw block with the raw content type comes back unaltered and hashes to its CID', async () => {
		const result = await fetchRemoteBytes(`${base}/raw`, policy(), {
			headers: { accept: RAW, 'x-test-key': SENTINEL },
		});
		expect(result.headers.contentType).toBe(RAW);
		expect(result.bytes).toEqual(rawBlock);
		const digest = createHash('sha256').update(rawBlock).digest();
		const cid = cidV1Raw(digest);
		expect(verifyIpfsBlock(cid, result.bytes as Uint8Array)).toMatchObject({ verified: true });
		expect(seen[0]?.headers.accept).toBe(RAW);
	});

	test('echoed values come back as received; diagnostics, errors and logs stay clean', async () => {
		captureConsole();
		const headers = { 'x-test-key': SENTINEL };
		const type = await fetchRemoteBytes(`${base}/echo-type`, policy(), { headers });
		const retry = await fetchRemoteBytes(`${base}/echo-retry`, policy(), { headers });
		const body = await fetchRemoteBytes(`${base}/echo-body`, policy(), { headers });
		Object.assign(console, originals);
		expect(type.headers.contentType).toBe(SENTINEL);
		expect(type.bytes).toEqual(rawBlock);
		expect(retry).toMatchObject({ statusCode: 429, headers: { retryAfter: SENTINEL } });
		expect(new TextDecoder().decode(body.bytes)).toBe(`denied ${SENTINEL}`);
		for (const result of [type, retry, body]) {
			expect(diagnostics(result)).not.toContain(SENTINEL);
		}
		expect(logged.join('\n')).not.toContain(SENTINEL);
	});
});

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
function cidV1Raw(digest: Uint8Array): string {
	const bytes = Uint8Array.from([0x01, 0x55, 0x12, 0x20, ...digest]);
	let out = 'b';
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
