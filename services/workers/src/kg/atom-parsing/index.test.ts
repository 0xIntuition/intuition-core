import { afterAll, beforeAll, describe, expect, jest, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseAtom } from '@0xintuition/atom-parser/parse';
import type { ParseOptions } from '@0xintuition/atom-parser/types';
import type { KgActionDb } from '@0xintuition/database-kg/actions';
import { normalizeLegacyDocument } from '../../core/legacy-document';
import { type CompactParseResult, PARSE_RESULT_REVISION } from '../../core/parse';
import { CircuitBreaker } from '../../shared/circuit-breaker';
import { loadWorkerConfig } from '../../shared/config';
import type { Logger } from '../../shared/logger';
import { WorkerMetrics } from '../../shared/metrics';
import { createKgParseNodeHandler, type KgParseActions, selectParseOptions } from './index';

// ---------------------------------------------------------------------------
// In-memory parse-stage database. It implements the actions the parse worker
// calls with the semantics of `@0xintuition/database-kg/actions`: a claim sets
// a run id, a completion or failure must carry it, a completion writes only
// the promoted fields it supplies (FR-34), a transaction is all or nothing,
// and the IPFS cache writes follow L1's actions. Every call is logged with
// whether it ran inside a transaction.
// ---------------------------------------------------------------------------

type FakeNode = {
	id: string;
	data: string | null;
	dataHex: string | null;
	parseStatus: string;
	parseAttempts: number;
	parseError: unknown;
	parseResult: unknown;
	processingMeta: Record<string, unknown>;
	dataResolved: unknown;
	searchText: string | null;
	rawType: string;
	iid: string | null;
};

type FakeIpfsRow = {
	cid: string;
	status: 'pending' | 'resolved' | 'unavailable';
	codec: string;
	block: Uint8Array | null;
	lastOutcome: string | null;
	attempts: number;
	deferrals: number;
	nextAttemptAt: Date;
	updatedAt: Date;
};

type LogEntry = { action: string; inTransaction: boolean; input?: unknown };

const TX = { fake: 'transaction' } as unknown as KgActionDb;
const DB = { fake: 'db' } as unknown as KgActionDb;

function createFakeKg() {
	const nodes = new Map<string, FakeNode>();
	const ipfs = new Map<string, FakeIpfsRow>();
	const log: LogEntry[] = [];
	let runs = 0;
	let readRow: (cid: string) => Promise<FakeIpfsRow | null> = async (cid) => {
		const row = ipfs.get(cid);
		return row ? { ...row } : null;
	};

	const record = (action: string, db: KgActionDb, input?: unknown) =>
		log.push({ action, inTransaction: db === TX, input });
	const requireRun = (nodeId: string, runId: string) => {
		const node = nodes.get(nodeId);
		if (!node || node.parseStatus !== 'processing' || node.processingMeta.parseRunId !== runId) {
			throw new Error('Processing stage is not claimed by this run.');
		}
		return node;
	};

	const actions = {
		async getNodeForProcessing(db: KgActionDb, nodeId: string) {
			record('getNodeForProcessing', db);
			const node = nodes.get(nodeId);
			return node ? structuredClone(node) : null;
		},
		async claimNodeProcessingStage(
			db: KgActionDb,
			input: { nodeId: string; maxAttempts?: number }
		) {
			record('claimNodeProcessingStage', db);
			const node = nodes.get(input.nodeId);
			if (!node || !['pending', 'failed'].includes(node.parseStatus)) {
				return null;
			}
			runs += 1;
			node.parseStatus = 'processing';
			node.parseAttempts += 1;
			node.processingMeta = { ...node.processingMeta, parseRunId: `run-${runs}` };
			return structuredClone(node);
		},
		async completeNodeProcessingStage(
			db: KgActionDb,
			input: {
				nodeId: string;
				runId: string;
				data?: unknown;
				promotedFields?: Record<string, unknown>;
			}
		) {
			record('completeNodeProcessingStage', db, input);
			const node = requireRun(input.nodeId, input.runId);
			node.parseStatus = 'completed';
			node.parseError = null;
			if (input.data !== undefined) node.parseResult = structuredClone(input.data);
			const fields = input.promotedFields ?? {};
			if (fields.dataResolved !== undefined)
				node.dataResolved = structuredClone(fields.dataResolved);
			if (fields.searchText !== undefined) node.searchText = fields.searchText as string;
			if (fields.rawType !== undefined) node.rawType = fields.rawType as string;
			if (fields.iid !== undefined) node.iid = fields.iid as string;
			return structuredClone(node);
		},
		async failNodeProcessingStage(
			db: KgActionDb,
			input: { nodeId: string; runId: string; error: unknown }
		) {
			record('failNodeProcessingStage', db, input);
			const node = requireRun(input.nodeId, input.runId);
			node.parseStatus = 'failed';
			node.parseError = input.error;
			return structuredClone(node);
		},
		async inKgTransaction<T>(db: KgActionDb, run: (tx: KgActionDb) => Promise<T>) {
			record('begin', db);
			const savedNodes = structuredClone([...nodes]);
			const savedIpfs = structuredClone([...ipfs]);
			try {
				const result = await run(TX);
				record('commit', db);
				return result;
			} catch (error) {
				nodes.clear();
				for (const [key, value] of savedNodes) nodes.set(key, value);
				ipfs.clear();
				for (const [key, value] of savedIpfs) ipfs.set(key, value);
				record('rollback', db);
				throw error;
			}
		},
		async markNodeProcessingStageSkipped(
			db: KgActionDb,
			input: { nodeId: string; runId: string; reason: string }
		) {
			record('markNodeProcessingStageSkipped', db, input);
			const node = requireRun(input.nodeId, input.runId);
			node.parseStatus = 'skipped';
			return structuredClone(node);
		},
		async markNodeProcessingStagesSkipped(db: KgActionDb, input: unknown) {
			record('markNodeProcessingStagesSkipped', db, input);
		},
		async reapStuckProcessingNodes() {
			return { reaped: 0, ids: [] };
		},
		async listNodeProcessingCandidates() {
			return [...nodes.values()].filter((node) => node.parseStatus === 'pending');
		},
		async releaseClaimedProcessingStageLeases() {
			return { released: 0, ids: [] };
		},
		async getIpfsDocument(db: KgActionDb, input: { cid: string }) {
			record('getIpfsDocument', db, input);
			return readRow(input.cid);
		},
		async insertPendingIpfsDocument(
			db: KgActionDb,
			input: { cid: string; codec: string; now: Date }
		) {
			record('insertPendingIpfsDocument', db, input);
			if (ipfs.has(input.cid)) {
				return { inserted: false };
			}
			ipfs.set(input.cid, {
				cid: input.cid,
				status: 'pending',
				codec: input.codec,
				block: null,
				lastOutcome: null,
				attempts: 0,
				deferrals: 0,
				nextAttemptAt: input.now,
				updatedAt: input.now,
			});
			return { inserted: true };
		},
		async resetCorruptIpfsDocument(db: KgActionDb, input: { cid: string; now: Date }) {
			record('resetCorruptIpfsDocument', db, input);
			const row = ipfs.get(input.cid);
			if (!row || row.status !== 'resolved') {
				return { reset: false };
			}
			Object.assign(row, {
				status: 'pending',
				block: null,
				attempts: 0,
				deferrals: 0,
				nextAttemptAt: input.now,
				lastOutcome: 'cache_corrupt',
				updatedAt: input.now,
			});
			return { reset: true };
		},
	};

	return {
		actions: actions as unknown as KgParseActions,
		nodes,
		ipfs,
		log,
		holdReads(read: (cid: string) => Promise<FakeIpfsRow | null>) {
			readRow = read;
		},
		ipfsWrites: () =>
			log.filter((entry) =>
				['insertPendingIpfsDocument', 'resetCorruptIpfsDocument'].includes(entry.action)
			),
		completions: () => log.filter((entry) => entry.action === 'completeNodeProcessingStage'),
	};
}

let nodeCounter = 0;
function seedNode(kg: ReturnType<typeof createFakeKg>, overrides: Partial<FakeNode>): FakeNode {
	nodeCounter += 1;
	const node: FakeNode = {
		id: `0x${nodeCounter.toString(16).padStart(64, '0')}`,
		data: null,
		dataHex: null,
		parseStatus: 'pending',
		parseAttempts: 0,
		parseError: null,
		parseResult: null,
		processingMeta: {},
		dataResolved: null,
		searchText: null,
		rawType: 'string',
		iid: null,
		...overrides,
	};
	kg.nodes.set(node.id, node);
	return node;
}

function seedRow(
	kg: ReturnType<typeof createFakeKg>,
	row: Partial<FakeIpfsRow> & { cid: string; status: FakeIpfsRow['status'] }
) {
	kg.ipfs.set(row.cid, {
		codec: 'raw',
		block: null,
		lastOutcome: null,
		attempts: 0,
		deferrals: 0,
		nextAttemptAt: new Date('2026-12-01T00:00:00Z'),
		updatedAt: new Date('2026-12-01T00:00:00Z'),
		...row,
	});
}

// ---------------------------------------------------------------------------
// Blocks, recording servers and the worker under test
// ---------------------------------------------------------------------------

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
function base32(bytes: Uint8Array): string {
	let bits = 0;
	let value = 0;
	let out = '';
	for (const byte of bytes) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			out += BASE32[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
	return out;
}

/** A raw (0x55) sha2-256 CIDv1 block holding `content`. */
function rawBlock(content: string | object) {
	const block = new TextEncoder().encode(
		typeof content === 'string' ? content : JSON.stringify(content)
	);
	const digest = createHash('sha256').update(block).digest();
	const cid = `b${base32(Uint8Array.from([0x01, 0x55, 0x12, 0x20, ...digest]))}`;
	return { cid, block, data: `ipfs://${cid}` };
}

const BLOCKS = new URL(
	'../../../../../tests/fixtures/legacy-mainnet/synthetic/blocks/',
	import.meta.url
);
function fixtureBlock(name: string) {
	const json = JSON.parse(readFileSync(new URL(`${name}.json`, BLOCKS), 'utf8')) as {
		cid: string;
		blockBase64: string;
	};
	return { cid: json.cid, block: new Uint8Array(Buffer.from(json.blockBase64, 'base64')) };
}

const UNCHECKED_DOCUMENT = {
	'@context': 'https://schema.org',
	'@type': 'Thing',
	name: '  Unchecked  ',
};

type RecordingServer = { url: string; requests: string[]; stop(): void };
function recordingServer(body: object): RecordingServer {
	const requests: string[] = [];
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request) {
			requests.push(new URL(request.url).pathname);
			return new Response(JSON.stringify(body), {
				headers: { 'content-type': 'application/ld+json' },
			});
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}`,
		requests,
		stop: () => server.stop(true),
	};
}

let gateway: RecordingServer;
let other: RecordingServer;
beforeAll(() => {
	gateway = recordingServer(UNCHECKED_DOCUMENT);
	other = recordingServer(UNCHECKED_DOCUMENT);
});
afterAll(() => {
	gateway.stop();
	other.stop();
});

const CREDENTIAL = 'parse-test-credential-5f0c';
const TOKEN = 'parse-test-token-9a41';
const logger: Logger = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };

function worker(
	kg: ReturnType<typeof createFakeKg>,
	env: Record<string, string> = {},
	extra: { now?: () => Date } = {}
) {
	const config = loadWorkerConfig({
		WORKERS_PARSE_ALLOW_HTTP: 'true',
		WORKERS_PARSE_ALLOW_PRIVATE_NETWORKS: 'true',
		WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: `http://operator:${CREDENTIAL}@${gateway.url.slice('http://'.length)}`,
		WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: TOKEN,
		WORKERS_IPFS_GATEWAYS: gateway.url,
		...env,
	});
	const captured: { input: string; options: ParseOptions }[] = [];
	const metrics = new WorkerMetrics();
	const handle = createKgParseNodeHandler({
		db: DB,
		config,
		logger,
		metrics,
		circuits: {
			database: new CircuitBreaker({ name: 'database', failureThreshold: 100, resetAfterMs: 1 }),
			runtime: new CircuitBreaker({ name: 'runtime', failureThreshold: 100, resetAfterMs: 1 }),
		},
		actions: kg.actions,
		parseAtom: (input, options) => {
			captured.push({ input, options });
			return parseAtom(input, options);
		},
		...extra,
	});
	return { handle, captured, metrics, config };
}

function parseResultOf(node: FakeNode | undefined): CompactParseResult {
	return node?.parseResult as CompactParseResult;
}

/** The attestation rule under "Security and privacy" of the spec, as code. */
function attested(node: FakeNode | undefined): boolean {
	const result = parseResultOf(node);
	if (result?.ipfs?.status !== 'resolved' || result.structuredDocument === undefined) {
		return false;
	}
	return (
		JSON.stringify(normalizeLegacyDocument(result.structuredDocument.data)) ===
		JSON.stringify(node?.dataResolved)
	);
}

function cacheCount(metrics: WorkerMetrics, result: string): number {
	const line = metrics
		.renderPrometheus()
		.split('\n')
		.find((entry) => entry.startsWith(`atom_workers_ipfs_cache_total{result="${result}"}`));
	return line ? Number(line.split(' ').at(-1)) : 0;
}

function expectNoGatewayLeak(value: unknown) {
	const text = JSON.stringify(value);
	expect(text).not.toContain(CREDENTIAL);
	expect(text).not.toContain(TOKEN);
	expect(text).not.toContain(gateway.url);
	expect(text).not.toContain(gateway.url.slice('http://'.length));
	expect(text).not.toContain('gatewayUrl');
}

const ADA = rawBlock({
	'@context': 'https://schema.org/',
	'@type': 'Thing',
	name: '  Ada  ',
	description: 'Mathematician',
});

// ---------------------------------------------------------------------------

describe('cache hit (AC-9, AC-22)', () => {
	test('a resolved row promotes the verified document with zero gateway requests', async () => {
		const kg = createFakeKg();
		const { handle, captured, metrics } = worker(kg);
		seedRow(kg, { cid: ADA.cid, status: 'resolved', block: ADA.block });
		const node = seedNode(kg, { data: ADA.data });
		const before = gateway.requests.length;

		await handle(node.id);

		const stored = kg.nodes.get(node.id);
		const result = parseResultOf(stored);
		expect(stored?.parseStatus).toBe('completed');
		expect(result.ipfs).toEqual({ cid: ADA.cid, status: 'resolved' });
		expect(result.revision).toBe(PARSE_RESULT_REVISION);
		expect(result.structuredDocument?.source).toBe('resolved_ipfs');
		expect((stored?.dataResolved as { name: string }).name).toBe('Ada');
		expect(stored?.searchText).toBe('Ada Mathematician');
		expect(stored?.rawType).toBe('ipfs_uri');
		expect(gateway.requests.length).toBe(before);
		expect(captured).toHaveLength(1);
		expect(captured[0]?.options.remoteFetch).toBe(true);
		expect(captured[0]?.options.ipfsResolver).toBeFunction();
		expect('ipfsGatewayBaseUrl' in (captured[0]?.options ?? {})).toBe(false);
		expect(result.hints).toBeUndefined();
		expectNoGatewayLeak(stored?.parseResult);
		expectNoGatewayLeak(captured[0]?.options);
		expect(kg.ipfsWrites()).toEqual([]);
		expect(kg.ipfs.get(ADA.cid)?.status).toBe('resolved');
		expect(cacheCount(metrics, 'hit')).toBe(1);
		expect(attested(stored)).toBe(true);
	});

	test('WORKERS_PARSE_REMOTE_FETCH=false: an IPFS atom still gets remoteFetch true and the resolver', async () => {
		for (const env of [
			{ WORKERS_PARSE_REMOTE_FETCH: 'false', WORKERS_IPFS_FETCH_ENABLED: 'true' },
			{ WORKERS_PARSE_REMOTE_FETCH: 'false', WORKERS_IPFS_FETCH_ENABLED: 'false' },
		]) {
			const kg = createFakeKg();
			const { handle, captured } = worker(kg, env);
			seedRow(kg, { cid: ADA.cid, status: 'resolved', block: ADA.block });
			const ipfsNode = seedNode(kg, { data: ADA.data });
			const uncached = rawBlock({ '@context': 'https://schema.org', name: 'Later' });
			const uncachedNode = seedNode(kg, { data: uncached.data });
			const urlNode = seedNode(kg, { data: `${other.url}/page` });
			const gatewayBefore = gateway.requests.length;
			const otherBefore = other.requests.length;

			await handle(ipfsNode.id);
			await handle(uncachedNode.id);
			await handle(urlNode.id);

			expect(captured.map((entry) => entry.options.remoteFetch)).toEqual([true, true, false]);
			expect(captured[0]?.options.ipfsResolver).toBeFunction();
			for (const entry of captured) {
				expect('ipfsGatewayBaseUrl' in entry.options).toBe(false);
			}
			expect(parseResultOf(kg.nodes.get(ipfsNode.id)).ipfs?.status).toBe('resolved');
			expect((kg.nodes.get(ipfsNode.id)?.dataResolved as { name: string }).name).toBe('Ada');
			expect(parseResultOf(kg.nodes.get(uncachedNode.id)).ipfs).toEqual({
				cid: uncached.cid,
				status: 'pending',
			});
			expect(kg.ipfs.get(uncached.cid)?.status).toBe('pending');
			expectNoGatewayLeak(kg.nodes.get(uncachedNode.id)?.parseResult);
			expect(kg.nodes.get(urlNode.id)?.parseStatus).toBe('completed');
			expect(kg.nodes.get(urlNode.id)?.rawType).toBe('http_uri');
			expect(gateway.requests.length).toBe(gatewayBefore);
			expect(other.requests.length).toBe(otherBefore);
		}
	});

	test('positive control: with remote fetch on, the URL atom reaches the recording server', async () => {
		const kg = createFakeKg();
		const { handle, captured } = worker(kg, { WORKERS_PARSE_REMOTE_FETCH: 'true' });
		const urlNode = seedNode(kg, { data: `${other.url}/control` });
		const before = other.requests.length;

		await handle(urlNode.id);

		expect(captured[0]?.options.remoteFetch).toBe(true);
		expect(other.requests.slice(before)).toEqual(['/control']);
	});
});

describe('retained legacy values (AC-9, FR-34)', () => {
	const LEGACY = { '@context': 'https://schema.org', '@type': 'Thing', name: '  Legacy  ' };
	const legacyParseResult = (data: string, cid: string) => ({
		kind: 'ipfs',
		normalizedInput: data,
		canonicalId: data,
		identifiers: { cid },
		structuredDocument: {
			source: 'remote_ipfs',
			format: 'jsonld',
			topLevelType: 'object',
			urlCandidates: [],
			data: LEGACY,
		},
		hints: { gatewayUrl: `https://legacy-gateway.example/ipfs/${cid}` },
	});

	test('no cache row: the unchecked value is kept and the atom records pending', async () => {
		const kg = createFakeKg();
		const { handle } = worker(kg);
		const atom = rawBlock({ name: 'not cached' });
		const node = seedNode(kg, {
			data: atom.data,
			parseStatus: 'pending',
			parseResult: legacyParseResult(atom.data, atom.cid),
			dataResolved: LEGACY,
			searchText: 'Legacy',
		});

		await handle(node.id);

		const stored = kg.nodes.get(node.id);
		expect(stored?.dataResolved).toEqual(LEGACY);
		expect(stored?.searchText).toBe(atom.data);
		expect(parseResultOf(stored).ipfs).toEqual({ cid: atom.cid, status: 'pending' });
		expect(parseResultOf(stored).hints).toBeUndefined();
		expect(parseResultOf(stored).structuredDocument).toBeUndefined();
		expect(attested(stored)).toBe(false);
	});

	test('a verified non-JSON block: resolved, but nothing attests to the kept value', async () => {
		const kg = createFakeKg();
		const { handle } = worker(kg);
		const text = rawBlock('plain bytes, not a document');
		seedRow(kg, { cid: text.cid, status: 'resolved', block: text.block });
		const node = seedNode(kg, {
			data: text.data,
			parseResult: legacyParseResult(text.data, text.cid),
			dataResolved: LEGACY,
			searchText: 'Legacy',
		});

		await handle(node.id);

		const stored = kg.nodes.get(node.id);
		expect(parseResultOf(stored).ipfs).toEqual({ cid: text.cid, status: 'resolved' });
		expect(parseResultOf(stored).structuredDocument).toBeUndefined();
		expect(stored?.dataResolved).toEqual(LEGACY);
		expect(stored?.rawType).toBe('ipfs_uri');
		expect(attested(stored)).toBe(false);
	});
});

describe('corrupt cache rows and the cache-read deadline (AC-10)', () => {
	test('an altered block promotes nothing and resets the row in the completion transaction', async () => {
		const kg = createFakeKg();
		const now = new Date('2026-12-04T10:00:00Z');
		const { handle, metrics } = worker(kg, {}, { now: () => now });
		const flipped = fixtureBlock('flipped-byte');
		seedRow(kg, {
			cid: flipped.cid,
			status: 'resolved',
			block: flipped.block,
			attempts: 3,
			deferrals: 2,
		});
		const node = seedNode(kg, { data: `ipfs://${flipped.cid}`, dataResolved: 'marker' });

		await handle(node.id);

		const stored = kg.nodes.get(node.id);
		expect(stored?.parseStatus).toBe('completed');
		expect(parseResultOf(stored).ipfs).toEqual({ cid: flipped.cid, status: 'pending' });
		expect(parseResultOf(stored).structuredDocument).toBeUndefined();
		expect(stored?.dataResolved).toBe('marker');
		expect(kg.ipfs.get(flipped.cid)).toMatchObject({
			status: 'pending',
			block: null,
			lastOutcome: 'cache_corrupt',
			attempts: 0,
			deferrals: 0,
			nextAttemptAt: now,
		});
		expect(kg.log.map((entry) => entry.action).slice(-4)).toEqual([
			'begin',
			'resetCorruptIpfsDocument',
			'completeNodeProcessingStage',
			'commit',
		]);
		expect(kg.ipfsWrites().every((entry) => entry.inTransaction)).toBe(true);
		expect(cacheCount(metrics, 'corrupt')).toBe(1);
	});

	test('a read that outlives ipfsRequestTimeoutMs fails the claim as a database error and writes nothing', async () => {
		const kg = createFakeKg();
		let settle: (row: FakeIpfsRow | null) => void = () => {};
		let reads = 0;
		kg.holdReads(() => {
			reads += 1;
			return new Promise((resolve) => {
				settle = resolve;
			});
		});
		const { handle, metrics } = worker(kg, { WORKERS_PARSE_IPFS_REQUEST_TIMEOUT_MS: '1000' });
		const flipped = fixtureBlock('flipped-byte');
		const node = seedNode(kg, {
			data: `ipfs://${flipped.cid}`,
			dataResolved: 'marker',
			searchText: 'marker text',
			rawType: 'string',
		});

		jest.useFakeTimers();
		let outcome: { error?: unknown; done: boolean } = { done: false };
		try {
			const run = handle(node.id).then(
				() => {
					outcome = { done: true };
				},
				(error: unknown) => {
					outcome = { done: true, error };
				}
			);
			for (let i = 0; i < 20 && reads === 0; i++) await Promise.resolve();
			expect(reads).toBe(1);

			jest.advanceTimersByTime(999);
			for (let i = 0; i < 20; i++) await Promise.resolve();
			expect(outcome.done).toBe(false);

			jest.advanceTimersByTime(1);
			await run;
		} finally {
			jest.useRealTimers();
		}

		// The claim took the existing error path: failed, retriable, rethrown
		// because a database timeout is circuit-protected.
		expect(outcome.done).toBe(true);
		expect((outcome.error as Error).name).toBe('IpfsCacheReadTimeoutError');
		const stored = kg.nodes.get(node.id);
		expect(stored?.parseStatus).toBe('failed');
		expect(stored?.parseError).toMatchObject({
			code: 'CIRCUIT_PROTECTED_ERROR',
			retriable: true,
			message: 'IPFS cache read timed out after 1000 ms.',
		});
		expect(kg.completions()).toEqual([]);
		expect(kg.ipfsWrites()).toEqual([]);
		expect(kg.ipfs.size).toBe(0);
		expect(stored?.dataResolved).toBe('marker');
		expect(stored?.searchText).toBe('marker text');
		expect(stored?.rawType).toBe('string');
		expect(stored?.parseResult).toBeNull();
		expect(
			cacheCount(metrics, 'hit') + cacheCount(metrics, 'miss') + cacheCount(metrics, 'corrupt')
		).toBe(0);

		// The held read now settles with a resolved row whose block does not match.
		settle({
			cid: flipped.cid,
			status: 'resolved',
			codec: 'raw',
			block: flipped.block,
			lastOutcome: null,
			attempts: 0,
			deferrals: 0,
			nextAttemptAt: new Date(),
			updatedAt: new Date(),
		});
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(kg.ipfsWrites()).toEqual([]);
		expect(kg.completions()).toEqual([]);
	});

	test('a cache read that raises fails the claim and writes nothing', async () => {
		const kg = createFakeKg();
		kg.holdReads(async () => {
			throw Object.assign(new Error('relation "kg.ipfs_documents" does not exist'), {
				code: '42P01',
			});
		});
		const { handle } = worker(kg);
		const node = seedNode(kg, { data: ADA.data });

		await handle(node.id);

		const stored = kg.nodes.get(node.id);
		expect(stored?.parseStatus).toBe('failed');
		expect(stored?.parseError).toMatchObject({ code: 'WORKER_ERROR', retriable: true });
		expect(kg.completions()).toEqual([]);
		expect(kg.ipfsWrites()).toEqual([]);
	});
});

describe('cache misses and rejected references (AC-11, AC-14)', () => {
	test('no row: parse completes with one attempt, records pending and inserts the row in the same transaction', async () => {
		const kg = createFakeKg();
		const now = new Date('2026-12-04T11:00:00Z');
		const { handle, metrics } = worker(kg, {}, { now: () => now });
		const atom = rawBlock({ '@context': 'https://schema.org', name: 'Queued' });
		const node = seedNode(kg, { data: atom.data });

		await handle(node.id);

		const stored = kg.nodes.get(node.id);
		expect(stored?.parseStatus).toBe('completed');
		expect(stored?.parseAttempts).toBe(1);
		expect(parseResultOf(stored).ipfs).toEqual({ cid: atom.cid, status: 'pending' });
		expect(kg.ipfs.get(atom.cid)).toMatchObject({
			status: 'pending',
			codec: 'raw',
			nextAttemptAt: now,
		});
		expect(kg.log.map((entry) => entry.action).slice(-4)).toEqual([
			'begin',
			'insertPendingIpfsDocument',
			'completeNodeProcessingStage',
			'commit',
		]);
		expect(kg.ipfsWrites()[0]?.inTransaction).toBe(true);
		expect(cacheCount(metrics, 'miss')).toBe(1);
	});

	test('a failed completion rolls the pending insert back with it', async () => {
		const kg = createFakeKg();
		const { handle } = worker(kg);
		const atom = rawBlock({ name: 'rolled back' });
		const node = seedNode(kg, { data: atom.data });
		const complete = kg.actions.completeNodeProcessingStage;
		kg.actions.completeNodeProcessingStage = (async () => {
			throw new Error('Processing stage is not claimed by this run.');
		}) as unknown as KgParseActions['completeNodeProcessingStage'];
		try {
			await handle(node.id);
		} finally {
			kg.actions.completeNodeProcessingStage = complete;
		}
		expect(kg.log.map((entry) => entry.action)).toContain('rollback');
		expect(kg.ipfs.has(atom.cid)).toBe(false);
	});

	test('a pending row records pending and inserts nothing', async () => {
		const kg = createFakeKg();
		const { handle } = worker(kg);
		const atom = rawBlock({ name: 'waiting' });
		seedRow(kg, { cid: atom.cid, status: 'pending', attempts: 2 });
		const node = seedNode(kg, { data: atom.data });

		await handle(node.id);

		expect(parseResultOf(kg.nodes.get(node.id)).ipfs).toEqual({ cid: atom.cid, status: 'pending' });
		expect(kg.ipfsWrites()).toEqual([]);
		expect(kg.ipfs.get(atom.cid)?.attempts).toBe(2);
	});

	test('an unavailable row records unavailable with its last outcome', async () => {
		const kg = createFakeKg();
		const { handle } = worker(kg);
		const atom = rawBlock({ name: 'gone' });
		seedRow(kg, { cid: atom.cid, status: 'unavailable', lastOutcome: 'not_found', attempts: 8 });
		const node = seedNode(kg, { data: atom.data });

		await handle(node.id);

		expect(parseResultOf(kg.nodes.get(node.id)).ipfs).toEqual({
			cid: atom.cid,
			status: 'unavailable',
			reason: 'not_found',
		});
		expect(kg.nodes.get(node.id)?.parseStatus).toBe('completed');
		expect(kg.ipfsWrites()).toEqual([]);
	});

	test.each([
		['ipfs://QmNtjqp78QMuYRdMitb2yzfPfopSLEPThzrLPKpMC3MXsD/metadata.json', 'path_unsupported'],
		['ipfs://bafkqablimvwgy3y', 'unverifiable_hash'],
		[
			'ipfs://bafkrgqeh3z4zm4nc5bwl4mp7whljg3ggmpotgrp4d52xbjvpxi55kgroed276hna2qqk5w2fzf736f23fe46n3y4k7xo4qythssfw3o5fkmkg',
			'unverifiable_hash',
		],
		['ipfs://bafyreihfwinsxu54eivvwqnrx4ux37tv5eeqawdxu7gjclla22zyeyo5xm', 'unsupported_codec'],
	])('%s is rejected with %s, completes, and has no row', async (data, reason) => {
		const kg = createFakeKg();
		const { handle, captured } = worker(kg);
		const node = seedNode(kg, { data });

		await handle(node.id);

		const stored = kg.nodes.get(node.id);
		expect(stored?.parseStatus).toBe('completed');
		expect(parseResultOf(stored).ipfs).toMatchObject({ status: 'rejected', reason });
		expect(stored?.rawType).toBe('ipfs_uri');
		expect(kg.log.some((entry) => entry.action === 'getIpfsDocument')).toBe(false);
		expect(kg.ipfsWrites()).toEqual([]);
		expect(kg.ipfs.size).toBe(0);
		expect(captured[0]?.options.remoteFetch).toBe(true);
	});

	test('a verified dag-pb node with links is rejected with unsupported_dag and the row is unchanged', async () => {
		const kg = createFakeKg();
		const { handle } = worker(kg);
		const linked = fixtureBlock('dag-pb-with-links');
		seedRow(kg, { cid: linked.cid, status: 'resolved', codec: 'dag-pb', block: linked.block });
		const node = seedNode(kg, { data: `ipfs://${linked.cid}` });

		await handle(node.id);

		expect(parseResultOf(kg.nodes.get(node.id)).ipfs).toEqual({
			cid: linked.cid,
			status: 'rejected',
			reason: 'unsupported_dag',
		});
		expect(kg.ipfs.get(linked.cid)?.status).toBe('resolved');
		expect(kg.ipfsWrites()).toEqual([]);
	});
});

describe('raw type of every parse kind (AC-12)', () => {
	test.each([
		['hello world', 'plain_string', 'string'],
		['https://example.com/page', 'url', 'http_uri'],
		['{"a":1}', 'json', 'json'],
		['0x52908400098527886E0F7030069857D2E4169EE7', 'ethereum_address', 'string'],
		['vitalik.eth', 'ens_name', 'string'],
		['978-0-306-40615-7', 'isbn', 'string'],
		['int:isbn:9780306406157', 'iid', 'iid'],
		['ipfs://not-a-cid', 'plain_string', 'string'],
		['ipfs://', 'plain_string', 'string'],
		[ADA.data, 'ipfs', 'ipfs_uri'],
	])('%s parses as %s and promotes raw_type %s', async (data, kind, rawType) => {
		const kg = createFakeKg();
		const { handle } = worker(kg, { WORKERS_PARSE_REMOTE_FETCH: 'false' });
		const node = seedNode(kg, { data, rawType: 'string' });

		await handle(node.id);

		const stored = kg.nodes.get(node.id);
		expect(stored?.parseStatus).toBe('completed');
		expect(parseResultOf(stored).kind).toBe(kind as CompactParseResult['kind']);
		expect(stored?.rawType).toBe(rawType);
		expect(parseResultOf(stored).revision).toBe(PARSE_RESULT_REVISION);
		expect('ipfs' in parseResultOf(stored)).toBe(kind === 'ipfs');
	});
});

describe('normalized promotion and the deployment unit (AC-25)', () => {
	test('a verified document with image "" and url "null" promotes neither key', async () => {
		const kg = createFakeKg();
		const { handle } = worker(kg);
		const dirty = rawBlock({
			'@context': 'https://schema.org',
			'@type': 'Thing',
			name: 'Ada',
			description: 'Mathematician',
			image: '',
			url: 'null',
		});
		seedRow(kg, { cid: dirty.cid, status: 'resolved', block: dirty.block });
		const node = seedNode(kg, { data: dirty.data });

		await handle(node.id);

		const stored = kg.nodes.get(node.id);
		expect(stored?.dataResolved).toEqual({
			'@context': 'https://schema.org',
			'@type': 'Thing',
			name: 'Ada',
			description: 'Mathematician',
		});
		expect(stored?.searchText).toBe('Ada Mathematician');
		expect(stored?.searchText).not.toContain(dirty.cid);
		const data = parseResultOf(stored).structuredDocument?.data as Record<string, unknown>;
		expect(data.image).toBe('');
		expect(data.url).toBe('null');
		expect(attested(stored)).toBe(true);
	});

	test('with a dedicated gateway configured, a cache miss promotes nothing the gateway would serve', async () => {
		const kg = createFakeKg();
		const { handle, captured } = worker(kg, {
			WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: gateway.url,
			WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: '',
		});
		const node = seedNode(kg, {
			data: ADA.data,
			dataResolved: 'marker-data-resolved',
			searchText: 'marker-search-text',
		});
		const before = gateway.requests.length;

		await handle(node.id);

		const stored = kg.nodes.get(node.id);
		expect(gateway.requests.length).toBe(before);
		expect('ipfsGatewayBaseUrl' in (captured[0]?.options ?? {})).toBe(false);
		const completion = kg.completions()[0]?.input as { promotedFields: Record<string, unknown> };
		expect('dataResolved' in completion.promotedFields).toBe(false);
		expect(parseResultOf(stored).ipfs?.status).toBe('pending');
		expect(stored?.dataResolved).toBe('marker-data-resolved');
		expect(JSON.stringify(stored)).not.toContain('Unchecked');

		// The resolve loop has since stored the verified block: the next parse promotes it.
		seedRow(kg, { cid: ADA.cid, status: 'resolved', block: ADA.block });
		if (stored) {
			stored.parseStatus = 'pending';
		}
		await handle(node.id);
		expect((kg.nodes.get(node.id)?.dataResolved as { name: string }).name).toBe('Ada');
		expect(gateway.requests.length).toBe(before);
	});
});

describe('schema.org vocabulary terms (AC-28, FR-23)', () => {
	test('a term atom is parsed with remoteFetch false even when remote fetch is on', async () => {
		const kg = createFakeKg();
		const { handle, captured } = worker(kg, { WORKERS_PARSE_REMOTE_FETCH: 'true' });
		const node = seedNode(kg, { data: 'https://schema.org/keywords' });

		await handle(node.id);

		expect(captured[0]?.options.remoteFetch).toBe(false);
		expect(kg.nodes.get(node.id)?.parseStatus).toBe('completed');
		expect(parseResultOf(kg.nodes.get(node.id)).kind).toBe('url');
		expect(parseResultOf(kg.nodes.get(node.id)).structuredDocument).toBeUndefined();
	});
});

describe('selectParseOptions (FR-7, FR-23)', () => {
	const config = loadWorkerConfig({ WORKERS_PARSE_REMOTE_FETCH: 'false' });
	const resolver = async () => ({ status: 'unresolved' as const, reason: 'test' });

	test('IPFS, rejected IPFS, vocabulary term and any other atom', () => {
		const ipfs = selectParseOptions({
			rawInput: ADA.data,
			reference: { status: 'accepted', cid: ADA.cid, codec: 'raw' },
			parseOptions: config.parseOptions,
			resolver,
		});
		expect(ipfs).toEqual({ ...config.parseOptions, remoteFetch: true, ipfsResolver: resolver });

		const rejected = selectParseOptions({
			rawInput: 'ipfs://bafkqablimvwgy3y',
			reference: { status: 'rejected', cid: 'bafkqablimvwgy3y', reason: 'unverifiable_hash' },
			parseOptions: config.parseOptions,
			resolver,
		});
		expect(rejected.remoteFetch).toBe(true);

		const on = loadWorkerConfig({ WORKERS_PARSE_REMOTE_FETCH: 'true' }).parseOptions;
		expect(
			selectParseOptions({
				rawInput: 'https://schema.org/Person',
				reference: undefined,
				parseOptions: on,
				resolver,
			}).remoteFetch
		).toBe(false);
		expect(
			selectParseOptions({
				rawInput: 'https://example.com',
				reference: undefined,
				parseOptions: on,
				resolver,
			})
		).toEqual({ ...on, ipfsResolver: resolver });
	});
});

describe('nodes without input', () => {
	test('a node with no data is skipped with its downstream stages, as before', async () => {
		const kg = createFakeKg();
		const { handle, captured } = worker(kg);
		const node = seedNode(kg, {});

		await handle(node.id);

		expect(kg.nodes.get(node.id)?.parseStatus).toBe('skipped');
		expect(captured).toEqual([]);
		expect(kg.log.map((entry) => entry.action)).toContain('markNodeProcessingStagesSkipped');
	});
});
