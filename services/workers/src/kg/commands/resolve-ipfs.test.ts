/**
 * `kg-resolve-ipfs` on the in-memory model of the cache actions, with an
 * injected clock and a mock gateway transport. The Postgres file beside this
 * one runs the same command against the real actions.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import type { IpfsSliceSnapshot, KgActionDb } from '@0xintuition/database-kg/actions';
import {
	createIpfsGatewayPool,
	type IpfsFetchBytes,
	ManualIpfsResolverClock,
} from '../../core/ipfs-resolver';
import { loadWorkerConfig } from '../../shared/config';
import type { Logger } from '../../shared/logger';
import {
	createInMemoryIpfsResolveKg,
	createMockGatewayTransport,
	type MockGatewayAnswer,
	rawIpfsBlock,
	runClockWhileIdle,
} from '../ipfs-resolve/testing';
import {
	createStderrLogger,
	estimateRemainingIpfsCids,
	parseResolveIpfsOptions,
	projectHoursRemaining,
	type ResolveIpfsActions,
	type ResolveIpfsReport,
	runResolveIpfs,
	runResolveIpfsCommand,
	sliceCoverageMet,
	sliceRefusal,
} from './resolve-ipfs';

const START = 1_800_000_000_000;
const SECOND = 1_000;
const LEASE_MS = 60_000;
const silent: Logger = { info() {}, warn() {}, error() {}, debug() {}, child: () => silent };
const id = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const AFTER = id(0);
const THROUGH = id(1_000);

/** Every field FR-16's report names, in the spec's order. */
const REPORT_FIELDS = [
	'command',
	'fetchEnabled',
	'dueAtStart',
	'expectedDue',
	'attempted',
	'resolved',
	'deferred',
	'counted',
	'unavailable',
	'released',
	'stale',
	'outcomes',
	'gateways',
	'codecs',
	'requeuedNodes',
	'elapsedMs',
	'observedRps',
	'remainingPending',
	'remainingDeferred',
	'estimatedRemainingCids',
	'projectedHoursRemaining',
	'stopReason',
	'slice',
];
const SLICE_FIELDS = [
	'after',
	'through',
	'originalPopulation',
	'unparsed',
	'sliceCids',
	'cidRows',
	'liveClaims',
	'resolvedBefore',
	'candidateCount',
	'candidatesAttempted',
	'resolvedAfter',
	'coverageMet',
	'gatePassed',
	'refusal',
];

const blocks = (count: number, prefix = 'doc') =>
	Array.from({ length: count }, (_, i) =>
		rawIpfsBlock({ '@type': 'Thing', name: `${prefix} ${i}` })
	);

function serve(docs: readonly { cid: string; block: Uint8Array }[], latencyMs = 0) {
	const byCid = new Map(docs.map((doc) => [doc.cid, doc.block]));
	return ({ cid }: { cid: string }): MockGatewayAnswer => {
		const body = byCid.get(cid);
		return body ? { status: 200, body, latencyMs } : { status: 404, latencyMs };
	};
}

type HarnessInput = {
	env?: Record<string, string>;
	answer?: (request: { host: string; cid: string; index: number }) => MockGatewayAnswer;
	/** `kg.nodes` rows whose data starts with `ipfs://`, for the forecast. */
	nodeData?: { id: string; data: string }[];
	/** The slice's CIDs and its unparsed count, for the slice snapshot. */
	slice?: { cids: string[]; unparsed?: number };
};

/**
 * The in-memory cache with the command's extra actions, one pool on a
 * manual clock, and a recording mock gateway. Records every action call.
 */
function harness(input: HarnessInput = {}) {
	const clock = new ManualIpfsResolverClock(START);
	const kg = createInMemoryIpfsResolveKg({ now: () => clock.now() });
	const transport = createMockGatewayTransport(clock, input.answer ?? (() => ({ status: 404 })));
	const urls: string[] = [];
	const fetchBytes: IpfsFetchBytes = (url, policy, options) => {
		urls.push(url);
		return transport.fetchBytes(url, policy, options);
	};
	const config = loadWorkerConfig({
		WORKERS_ID: 'resolve-ipfs-test',
		WORKERS_IPFS_GATEWAYS: 'https://g.example',
		...input.env,
	});
	const pool = createIpfsGatewayPool(config, { clock, fetchBytes });
	const extra: string[] = [];
	const nodeData = [...(input.nodeData ?? [])].sort((a, b) => (a.id < b.id ? -1 : 1));
	const due = (
		row: { status: string; nextAttemptAt: number; claimExpiresAt: number | null },
		now: number
	) =>
		row.status === 'pending' &&
		row.nextAttemptAt <= now &&
		(row.claimExpiresAt === null || row.claimExpiresAt <= now);
	const actions: ResolveIpfsActions = {
		...kg.actions,
		async resetUnavailableIpfsDocuments(_db, { now }) {
			extra.push('resetUnavailableIpfsDocuments');
			let reset = 0;
			for (const row of kg.documents.values()) {
				if (row.status !== 'unavailable') continue;
				Object.assign(row, {
					status: 'pending',
					attempts: 0,
					deferrals: 0,
					nextAttemptAt: now.getTime(),
					updatedAt: now.getTime(),
				});
				reset++;
			}
			return { reset };
		},
		async resetDeferredIpfsDocuments(_db, { now }) {
			extra.push('resetDeferredIpfsDocuments');
			let reset = 0;
			for (const row of kg.documents.values()) {
				if (
					row.status !== 'pending' ||
					row.deferrals === 0 ||
					(row.claimExpiresAt !== null && row.claimExpiresAt > now.getTime())
				)
					continue;
				Object.assign(row, {
					deferrals: 0,
					nextAttemptAt: now.getTime(),
					updatedAt: now.getTime(),
				});
				reset++;
			}
			return { reset };
		},
		async listResolvedIpfsDocumentCids(_db, { cids }) {
			extra.push('listResolvedIpfsDocumentCids');
			return cids.filter((cid) => kg.documents.get(cid)?.status === 'resolved').sort();
		},
		async readIpfsSliceSnapshot(_db, bounds): Promise<IpfsSliceSnapshot> {
			extra.push('readIpfsSliceSnapshot');
			expect(bounds.revision).toBeGreaterThan(1);
			const now = bounds.now.getTime();
			const cids = [...(input.slice?.cids ?? [])].sort();
			const rows = cids.map((cid) => kg.documents.get(cid));
			return {
				unparsed: input.slice?.unparsed ?? 0,
				sliceCids: cids.length,
				cidRows: rows.filter(Boolean).length,
				resolvedBefore: rows.filter((row) => row?.status === 'resolved').length,
				liveClaims: rows.filter((row) => row?.claimExpiresAt != null && row.claimExpiresAt > now)
					.length,
				cids,
				candidates: cids.filter((cid) => {
					const row = kg.documents.get(cid);
					return row !== undefined && due(row, now);
				}),
			};
		},
		async listIpfsNodeDataPage(_db, { after, limit }) {
			extra.push('listIpfsNodeDataPage');
			return nodeData.filter((row) => after == null || row.id > after).slice(0, limit);
		},
	};
	const lines: string[] = [];
	return {
		clock,
		kg,
		pool,
		config,
		actions,
		transport,
		urls,
		extra,
		lines,
		snapshotRows: () => structuredClone([...kg.documents.values()]),
		async run(args: string[], options: { signal?: AbortSignal; renewEveryMs?: number } = {}) {
			const before = lines.length;
			const result = await clock.runUntilSettled(
				runResolveIpfs(kg.db, args, {
					pool,
					leaseMs: LEASE_MS,
					signal: options.signal ?? new AbortController().signal,
					actions,
					write: (line) => lines.push(line),
					logger: silent,
					...(options.renewEveryMs !== undefined ? { renewEveryMs: options.renewEveryMs } : {}),
				})
			);
			expect(lines.length - before).toBe(1);
			expect(JSON.parse(lines.at(-1) as string)).toEqual(result.report);
			return result;
		},
	};
}

function seedDue(h: ReturnType<typeof harness>, cids: readonly string[]) {
	for (const cid of cids) h.kg.seedDocument(cid, { nextAttemptAt: START });
}

describe('options', () => {
	test('a bounded dry run by default; every flag in both forms', () => {
		expect(parseResolveIpfsOptions([])).toEqual({
			confirmed: false,
			limit: 100,
			expectDue: null,
			retryUnavailable: false,
			retryDeferred: false,
			slice: null,
		});
		expect(parseResolveIpfsOptions(['--limit', '20000', '--expect-due=5', '-y'])).toMatchObject({
			confirmed: true,
			limit: 20_000,
			expectDue: 5,
		});
		expect(parseResolveIpfsOptions(['--retry-unavailable', '--retry-deferred', '--yes'])).toEqual({
			confirmed: true,
			limit: null,
			expectDue: null,
			retryUnavailable: true,
			retryDeferred: true,
			slice: null,
		});
		const upper = `atom:0x${'AB'.repeat(32)}`;
		expect(
			parseResolveIpfsOptions([
				'--slice-after=',
				`--slice-through=${upper}`,
				'--slice-population',
				'20',
			])
		).toMatchObject({
			limit: null,
			slice: { after: '', through: `0x${'ab'.repeat(32)}`, population: 20 },
		});
		expect(
			parseResolveIpfsOptions([
				'--slice-after',
				'',
				'--slice-through',
				THROUGH,
				'--slice-population=1',
			]).slice
		).toEqual({ after: '', through: THROUGH, population: 1 });
	});

	test.each([
		[['--force'], 'unknown argument'],
		[['0xabc'], 'unknown argument'],
		[['--limit=0'], 'between 1 and 20000'],
		[['--limit=20001'], 'between 1 and 20000'],
		[['--limit=1.5'], 'between 1 and 20000'],
		[['--limit='], 'requires a value'],
		[['--limit'], 'requires a value'],
		[['--limit', '--yes'], 'requires a value'],
		[['--limit=1', '--limit=2'], 'more than once'],
		[['--expect-due=5'], 'only with --yes'],
		[['--expect-due=5', '--yes', '--retry-deferred'], 'only with --yes'],
		[['--limit=5', '--retry-unavailable'], 'does not apply'],
		[[`--slice-through=${THROUGH}`], 'together'],
		[[`--slice-after=${AFTER}`, `--slice-through=${THROUGH}`], 'together'],
		[[`--slice-after=${AFTER}`, '--slice-population=5'], 'together'],
		[
			[`--slice-after=${AFTER}`, `--slice-through=${THROUGH}`, '--slice-population=5', '--limit=5'],
			'slice mode does not take',
		],
		[
			[
				`--slice-after=${AFTER}`,
				`--slice-through=${THROUGH}`,
				'--slice-population=5',
				'--expect-due=5',
				'--yes',
			],
			'slice mode does not take',
		],
		[
			[
				`--slice-after=${AFTER}`,
				`--slice-through=${THROUGH}`,
				'--slice-population=5',
				'--retry-deferred',
			],
			'slice mode does not take',
		],
		[
			[
				`--slice-after=${AFTER}`,
				`--slice-through=${THROUGH}`,
				'--slice-population=5',
				'--retry-unavailable',
				'--yes',
			],
			'slice mode does not take',
		],
		[['--slice-after=x', `--slice-through=${THROUGH}`, '--slice-population=5'], 'node id'],
		[[`--slice-after=${AFTER}`, '--slice-through=', '--slice-population=5'], 'requires a value'],
		[
			[`--slice-after=${THROUGH}`, `--slice-through=${AFTER}`, '--slice-population=5'],
			'after --slice-after',
		],
		[
			[`--slice-after=${AFTER}`, `--slice-through=${THROUGH}`, '--slice-population=0'],
			'between 1 and 20000',
		],
	])('rejects %j', (args, message) => {
		expect(() => parseResolveIpfsOptions(args)).toThrow(message);
		expect(() => parseResolveIpfsOptions(args)).toThrow('usage: kg-resolve-ipfs');
	});

	test('a rejected combination fails before any read, configuration or signal handler', async () => {
		const touched: string[] = [];
		const actions = new Proxy({} as ResolveIpfsActions, {
			get: (_target, name) => () => {
				touched.push(String(name));
				throw new Error('no read expected');
			},
		});
		const signals = {
			once: () => touched.push('signal'),
			off: () => touched.push('signal'),
		} as unknown as Pick<typeof process, 'once' | 'off'>;
		for (const args of [
			[`--slice-after=${AFTER}`, `--slice-through=${THROUGH}`, '--slice-population=5', '--limit=5'],
			[`--slice-through=${THROUGH}`, '--slice-population=5'],
		]) {
			await expect(
				runResolveIpfsCommand({} as KgActionDb, args, { actions, signals })
			).rejects.toThrow('kg-resolve-ipfs:');
		}
		expect(touched).toEqual([]);
	});
});

describe('report arithmetic', () => {
	test('projectHoursRemaining is null without a resolved document and two decimals otherwise', () => {
		expect(projectHoursRemaining({ estimatedRemainingCids: 50, resolved: 0, elapsedMs: 9 })).toBe(
			null
		);
		expect(projectHoursRemaining({ estimatedRemainingCids: null, resolved: 3, elapsedMs: 9 })).toBe(
			null
		);
		expect(
			projectHoursRemaining({ estimatedRemainingCids: 50, resolved: 10, elapsedMs: 12_345_678 })
		).toBe(Math.round(((40 * 12_345_678) / (10 * 3_600_000)) * 100) / 100);
		expect(
			projectHoursRemaining({ estimatedRemainingCids: 5, resolved: 10, elapsedMs: 1_000 })
		).toBe(0);
	});

	test('coverage is the integer 99% rule', () => {
		expect(sliceCoverageMet(4_950, 5_000)).toBe(true);
		expect(sliceCoverageMet(4_949, 5_000)).toBe(false);
		expect(sliceCoverageMet(60, 61)).toBe(false);
		expect(sliceCoverageMet(61, 61)).toBe(true);
		expect(sliceCoverageMet(20, 20)).toBe(true);
	});

	test('the first refusal that applies, in FR-16 order', () => {
		const ready: IpfsSliceSnapshot = {
			unparsed: 0,
			sliceCids: 3,
			cidRows: 3,
			resolvedBefore: 0,
			liveClaims: 0,
			cids: ['a', 'b', 'c'],
			candidates: ['a'],
		};
		expect(sliceRefusal(ready, true)).toBe(null);
		expect(sliceRefusal({ ...ready, unparsed: 1, liveClaims: 1, candidates: [] }, false)).toBe(
			'not_ready'
		);
		expect(sliceRefusal({ ...ready, cidRows: 2 }, true)).toBe('not_ready');
		expect(
			sliceRefusal({ ...ready, sliceCids: 20_001, cidRows: 20_001, liveClaims: 1 }, false)
		).toBe('too_large');
		expect(sliceRefusal({ ...ready, liveClaims: 1 }, false)).toBe('live_claim');
		expect(sliceRefusal({ ...ready, candidates: [] }, false)).toBe('fetch_disabled');
		expect(sliceRefusal({ ...ready, candidates: [] }, true)).toBe('no_candidates');
	});

	test('the forecast counts distinct accepted CIDs from data, minus resolved ones', async () => {
		const [a, b, c, d] = blocks(4, 'forecast');
		const h = harness({
			nodeData: [
				{ id: id(1), data: `ipfs://${a!.cid}` },
				{ id: id(2), data: `ipfs://${a!.cid}` },
				{ id: id(3), data: `ipfs://${b!.cid}` },
				{ id: id(4), data: `ipfs://${c!.cid}` },
				{ id: id(5), data: `ipfs://${d!.cid}/path` },
				{ id: id(6), data: 'ipfs://not-a-cid' },
			],
		});
		h.kg.seedDocument(c!.cid, { status: 'resolved' });
		h.kg.seedDocument(b!.cid, { status: 'unavailable' });
		// Page size 2 makes the read page three times.
		expect(await estimateRemainingIpfsCids(h.kg.db, h.actions, 2)).toBe(2);
		expect(h.extra.filter((name) => name === 'listIpfsNodeDataPage')).toHaveLength(4);
	});
});

describe('foreground run', () => {
	test('a dry run makes no request and no write and prints the counts, hosts and forecast', async () => {
		const docs = blocks(12);
		const h = harness({
			answer: serve(docs),
			nodeData: docs.map((doc, i) => ({ id: id(i + 1), data: `ipfs://${doc.cid}` })),
		});
		seedDue(
			h,
			docs.slice(0, 8).map((doc) => doc.cid)
		);
		h.kg.seedDocument(docs[8]!.cid, { deferrals: 2, nextAttemptAt: START + 60 * SECOND });
		h.kg.seedDocument(docs[9]!.cid, { status: 'resolved' });
		h.kg.seedDocument(docs[10]!.cid, { status: 'unavailable', attempts: 8 });
		const before = h.snapshotRows();
		const { exitCode, report } = await h.run(['--limit=5']);
		expect(exitCode).toBe(0);
		expect(h.transport.requests).toHaveLength(0);
		expect(h.snapshotRows()).toEqual(before);
		expect(h.kg.callsOf('claimDueIpfsDocuments')).toHaveLength(0);
		expect(report).toMatchObject({
			mode: 'dry-run',
			fetchEnabled: true,
			hosts: ['g.example'],
			documents: { pending: 9, resolved: 1, unavailable: 1 },
			dueAtStart: 8,
			remainingDeferred: 1,
			wouldAttempt: 5,
			attempted: 0,
			// 12 CIDs on nodes, one resolved.
			estimatedRemainingCids: 11,
			projectedHoursRemaining: null,
			stopReason: null,
			slice: null,
		});
	});

	test('--yes --limit=10 with 30 due rows attempts 10, stops at the limit and prints every field', async () => {
		const docs = blocks(30);
		const h = harness({ answer: serve(docs, 200) });
		seedDue(
			h,
			docs.map((doc) => doc.cid)
		);
		const { exitCode, report } = await h.run(['--yes', '--limit=10']);
		expect(exitCode).toBe(0);
		expect(report.attempted).toBe(10);
		expect(report.stopReason).toBe('limit');
		expect(h.transport.requests).toHaveLength(10);
		for (const field of REPORT_FIELDS) expect(report).toHaveProperty(field);
		expect(Object.keys(report.gateways)).toEqual(['g.example']);
		for (const field of ['requests', 'statuses', 'timeouts', 'p50Ms', 'p95Ms', 'retryAfterSeen'])
			expect(report.gateways['g.example']).toHaveProperty(field);
		expect(report).toMatchObject({
			resolved: 10,
			codecs: { raw: 10 },
			outcomes: { ok: 10, hash_mismatch: 0 },
			remainingPending: 20,
			expectedDue: null,
		});
		// The first claim asked for min(batch size 50, limit 10).
		expect(h.kg.callsOf('claimDueIpfsDocuments')[0]?.detail).toMatchObject({ rows: 10 });
		expect(report.elapsedMs).toBeGreaterThan(0);
		expect(report.observedRps).toBe(Math.round((10 * 1000 * 100) / report.elapsedMs) / 100);
	});

	test('10 due rows that all resolve: none_due, exit 0, their nodes requeued', async () => {
		const docs = blocks(10);
		const h = harness({ answer: serve(docs) });
		docs.forEach((doc, i) => {
			h.kg.seedDocument(doc.cid, { nextAttemptAt: START });
			h.kg.seedIpfsNode(id(i + 1), doc.cid);
		});
		const { exitCode, report } = await h.run(['--yes']);
		expect(exitCode).toBe(0);
		expect(report.stopReason).toBe('none_due');
		expect(report).toMatchObject({ attempted: 10, resolved: 10, requeuedNodes: 10 });
		expect(h.kg.liveClaims(h.clock.now())).toEqual([]);
		// Only the global requeue: no CID filter outside slice mode.
		expect(h.kg.callsOf('listIpfsRequeueCandidates').length).toBeGreaterThan(0);
	});

	test('429 with Retry-After 120 on the only gateway: exit 1 at once, one request, 49 released and still due', async () => {
		const docs = blocks(60);
		const h = harness({
			answer: ({ index, cid }) =>
				index === 0
					? { status: 429, retryAfter: '120' }
					: { status: 200, body: docs.find((doc) => doc.cid === cid)!.block },
		});
		seedDue(
			h,
			docs.map((doc) => doc.cid)
		);
		const before = new Map(h.snapshotRows().map((row) => [row.cid, row]));
		const { exitCode, report } = await h.run(['--yes']);
		expect(exitCode).toBe(1);
		expect(h.transport.requests).toHaveLength(1);
		expect(report).toMatchObject({
			stopReason: 'no_usable_gateway',
			attempted: 1,
			deferred: 1,
			released: 49,
			resolved: 0,
		});
		expect(report.gateways['g.example']).toMatchObject({ requests: 1, retryAfterSeen: 1 });
		// One claim: none while the gateway cools down, and the clock never reached its end.
		expect(h.kg.callsOf('claimDueIpfsDocuments')).toHaveLength(1);
		expect(h.clock.now()).toBeLessThan(START + 120 * SECOND);
		expect(h.kg.liveClaims(h.clock.now())).toEqual([]);
		const deferredCid = h.transport.requests[0]!.cid;
		const still = h.snapshotRows().filter((row) => row.cid !== deferredCid);
		expect(still).toHaveLength(59);
		for (const row of still) {
			const seeded = before.get(row.cid)!;
			expect(row).toMatchObject({
				status: 'pending',
				attempts: seeded.attempts,
				deferrals: seeded.deferrals,
				nextAttemptAt: seeded.nextAttemptAt,
			});
			expect(row.nextAttemptAt).toBeLessThanOrEqual(h.clock.now());
		}
	});

	test('rows due only in the future: none_due, exit 0, no claim', async () => {
		const h = harness();
		h.kg.seedDocument('bafkfuture', { nextAttemptAt: START + 3_600 * SECOND, deferrals: 3 });
		const { exitCode, report } = await h.run(['--yes']);
		expect(exitCode).toBe(0);
		expect(report.stopReason).toBe('none_due');
		expect(h.kg.callsOf('claimDueIpfsDocuments')).toHaveLength(0);
	});

	test('SIGTERM while rows are queued: shutdown, exit 1, nothing left claimed by the run', async () => {
		const docs = blocks(20);
		const clock = new ManualIpfsResolverClock(START);
		const h = harness({ answer: serve(docs, 5 * SECOND) });
		seedDue(
			h,
			docs.map((doc) => doc.cid)
		);
		const listeners = new Map<string, () => void>();
		const signals = {
			once: (event: string, listener: () => void) => listeners.set(event, listener),
			off: (event: string) => listeners.delete(event),
		} as unknown as Pick<typeof process, 'once' | 'off'>;
		const previous = process.exitCode;
		try {
			const lines: string[] = [];
			const run = runResolveIpfsCommand(h.kg.db, ['--yes'], {
				config: h.config,
				poolOptions: {
					clock,
					fetchBytes: createMockGatewayTransport(clock, serve(docs, 5 * SECOND)).fetchBytes,
				},
				signals,
				actions: h.actions,
				write: (line) => lines.push(line),
				logger: silent,
			});
			const early = await runClockWhileIdle(clock, run, { untilMs: START + 2 * SECOND });
			expect(early.settled).toBe(false);
			expect(h.kg.liveClaims(clock.now()).length).toBe(20);
			listeners.get('SIGTERM')?.();
			const done = await runClockWhileIdle(clock, run);
			if (!done.settled) throw new Error('unsettled');
			expect(done.value.exitCode).toBe(1);
			expect(process.exitCode).toBe(1);
			expect(done.value.report.stopReason).toBe('shutdown');
			expect(done.value.report.attempted).toBeLessThan(20);
			expect(h.kg.liveClaims(clock.now())).toEqual([]);
			expect(listeners.size).toBe(0);
			expect(lines).toHaveLength(1);
		} finally {
			process.exitCode = previous ?? 0;
		}
	});

	test.each([
		['fetching disabled', { WORKERS_IPFS_FETCH_ENABLED: 'false' }],
		['an empty pool', { WORKERS_IPFS_GATEWAYS: '' }],
	])('%s: --yes attempts nothing and reports fetchEnabled false', async (_name, env) => {
		const docs = blocks(5);
		const h = harness({ env, answer: serve(docs) });
		seedDue(
			h,
			docs.map((doc) => doc.cid)
		);
		const before = h.snapshotRows();
		const { exitCode, report } = await h.run(['--yes']);
		expect(exitCode).toBe(0);
		expect(report).toMatchObject({ fetchEnabled: false, attempted: 0, stopReason: null });
		expect(h.transport.requests).toHaveLength(0);
		expect(h.snapshotRows()).toEqual(before);
		const dry = await h.run([]);
		expect(dry.report).toMatchObject({ fetchEnabled: false, wouldAttempt: 0 });
		const expected = await h.run(['--yes', '--expect-due=5']);
		expect(expected.exitCode).toBe(1);
		expect(expected.report.stopReason).toBe(null);
	});

	test('--expect-due above the due count: no request, no write, exit 1', async () => {
		const docs = blocks(5);
		const h = harness({ answer: serve(docs) });
		seedDue(
			h,
			docs.map((doc) => doc.cid)
		);
		const before = h.snapshotRows();
		const { exitCode, report } = await h.run(['--yes', '--expect-due=20']);
		expect(exitCode).toBe(1);
		expect(report).toMatchObject({
			dueAtStart: 5,
			expectedDue: 20,
			attempted: 0,
			stopReason: null,
		});
		expect(h.transport.requests).toHaveLength(0);
		expect(h.snapshotRows()).toEqual(before);
	});

	test('--expect-due met but fewer attempted: exit 1 with the stop reason unchanged', async () => {
		const docs = blocks(10);
		const h = harness({ answer: serve(docs) });
		seedDue(
			h,
			docs.map((doc) => doc.cid)
		);
		const { exitCode, report } = await h.run(['--yes', '--limit=5', '--expect-due=10']);
		expect(exitCode).toBe(1);
		expect(report).toMatchObject({ attempted: 5, stopReason: 'limit', expectedDue: 10 });
	});
});

describe('retry flags', () => {
	test('--retry-unavailable --yes makes every unavailable row pending with zero attempts and fetches nothing', async () => {
		const h = harness({ answer: () => ({ status: 200 }) });
		h.kg.seedDocument('bafkun1', { status: 'unavailable', attempts: 8, lastOutcome: 'not_found' });
		h.kg.seedDocument('bafkun2', { status: 'unavailable', attempts: 8, deferrals: 0 });
		h.kg.seedDocument('bafkok', { status: 'resolved' });
		const dry = await h.run(['--retry-unavailable']);
		expect(dry.report).toMatchObject({ mode: 'dry-run', retried: { unavailable: null } });
		expect(h.extra).not.toContain('resetUnavailableIpfsDocuments');
		const { exitCode, report } = await h.run(['--retry-unavailable', '--yes']);
		expect(exitCode).toBe(0);
		expect(report).toMatchObject({
			retried: { unavailable: 2, deferred: null },
			documents: { unavailable: 2 },
			remainingPending: 2,
			estimatedRemainingCids: null,
			stopReason: null,
		});
		for (const cid of ['bafkun1', 'bafkun2'])
			expect(h.kg.documents.get(cid)).toMatchObject({
				status: 'pending',
				attempts: 0,
				deferrals: 0,
				nextAttemptAt: START,
			});
		expect(h.kg.documents.get('bafkun1')?.lastOutcome).toBe('not_found');
		expect(h.transport.requests).toHaveLength(0);
		expect(h.kg.callsOf('claimDueIpfsDocuments')).toHaveLength(0);
	});

	test('--retry-deferred --yes resets deferred rows without a live claim only', async () => {
		const h = harness();
		h.kg.seedDocument('bafkdeferred', { deferrals: 3, nextAttemptAt: START + 3_600 * SECOND });
		h.kg.seedDocument('bafkclaimed', {
			deferrals: 2,
			nextAttemptAt: START + 600 * SECOND,
			claimToken: 'other',
			claimExpiresAt: START + 30 * SECOND,
		});
		h.kg.seedDocument('bafkcounted', { attempts: 3, nextAttemptAt: START + 7_200 * SECOND });
		const untouched = h.snapshotRows().filter((row) => row.cid !== 'bafkdeferred');
		const { exitCode, report } = await h.run(['--retry-deferred', '--yes']);
		expect(exitCode).toBe(0);
		expect(report.retried).toEqual({ unavailable: null, deferred: 1 });
		expect(h.kg.documents.get('bafkdeferred')).toMatchObject({
			deferrals: 0,
			nextAttemptAt: START,
		});
		expect(h.snapshotRows().filter((row) => row.cid !== 'bafkdeferred')).toEqual(untouched);
		expect(h.transport.requests).toHaveLength(0);
	});
});

describe('slice mode', () => {
	const sliceArgs = (population: number) => [
		`--slice-after=${AFTER}`,
		`--slice-through=${THROUGH}`,
		`--slice-population=${population}`,
	];

	test('claims candidates only, requeues by the candidate list, passes the gate', async () => {
		const slice = blocks(5, 'slice');
		const other = blocks(30, 'other');
		const h = harness({
			answer: serve([...slice, ...other]),
			slice: { cids: slice.map((doc) => doc.cid) },
		});
		seedDue(
			h,
			[...slice, ...other].map((doc) => doc.cid)
		);
		slice.forEach((doc, i) => {
			h.kg.seedIpfsNode(id(i + 1), doc.cid);
		});
		// A node outside the slice whose cache row is already resolved.
		const outside = rawIpfsBlock({ '@type': 'Thing', name: 'outside' });
		h.kg.seedDocument(outside.cid, { status: 'resolved' });
		h.kg.seedIpfsNode(id(5_000), outside.cid);
		const others = h.snapshotRows().filter((row) => other.some((doc) => doc.cid === row.cid));

		const dry = await h.run(sliceArgs(5));
		expect(dry.exitCode).toBe(0);
		expect(dry.report.slice).toMatchObject({ refusal: null, candidateCount: 5, gatePassed: false });
		expect(dry.report.wouldAttempt).toBe(5);
		expect(h.transport.requests).toHaveLength(0);

		const { exitCode, report } = await h.run([...sliceArgs(5), '--yes']);
		expect(exitCode).toBe(0);
		for (const field of SLICE_FIELDS) expect(report.slice).toHaveProperty(field);
		expect(report.slice).toMatchObject({
			originalPopulation: 5,
			sliceCids: 5,
			resolvedBefore: 0,
			candidateCount: 5,
			candidatesAttempted: 5,
			resolvedAfter: 5,
			coverageMet: true,
			gatePassed: true,
			refusal: null,
		});
		expect(report).toMatchObject({ expectedDue: 5, attempted: 5, requeuedNodes: 5, limit: null });
		expect(new Set(h.transport.requests.map((request) => request.cid))).toEqual(
			new Set(slice.map((doc) => doc.cid))
		);
		expect(h.snapshotRows().filter((row) => other.some((doc) => doc.cid === row.cid))).toEqual(
			others
		);
		expect(h.kg.nodes.get(id(5_000))?.requeues).toEqual([]);
	});

	test('each candidate is claimed at most once: a candidate released after the 30 s wait is not tried again', async () => {
		const slice = blocks(5, 'slow');
		const h = harness({
			env: { WORKERS_IPFS_GATEWAY_RPS: '0.1' },
			answer: serve(slice),
			slice: { cids: slice.map((doc) => doc.cid) },
		});
		seedDue(
			h,
			slice.map((doc) => doc.cid)
		);
		const { exitCode, report } = await h.run([...sliceArgs(5), '--yes']);
		expect(report.released).toBeGreaterThan(0);
		expect(report.slice?.candidatesAttempted).toBe(5 - report.released);
		expect(report.stopReason).toBe('none_due');
		expect(exitCode).toBe(1);
		expect(h.transport.requests).toHaveLength(5 - report.released);
		expect(h.kg.callsOf('claimDueIpfsDocuments')).toHaveLength(1);
	});

	test('a hash mismatch on one gateway fails the gate though every CID resolves', async () => {
		const slice = blocks(4, 'mismatch');
		const h = harness({
			env: { WORKERS_IPFS_GATEWAYS: 'https://a.example,https://b.example' },
			// The first gateway tampers with its first answer only.
			answer: ({ host, cid, index }) =>
				host === 'a.example' && index === 0
					? { status: 200, body: new TextEncoder().encode('tampered') }
					: serve(slice)({ cid }),
			slice: { cids: slice.map((doc) => doc.cid) },
		});
		seedDue(
			h,
			slice.map((doc) => doc.cid)
		);
		const { exitCode, report } = await h.run([...sliceArgs(4), '--yes']);
		expect(exitCode).toBe(0);
		expect(report.resolved).toBe(4);
		expect(report.outcomes.hash_mismatch).toBe(1);
		expect(report.slice).toMatchObject({ coverageMet: true, gatePassed: false });
	});

	test('refusals make no request and no write and exit 1; the dry run shows the refusal and exits 0', async () => {
		const slice = blocks(3, 'refused');
		for (const [name, setup, refusal] of [
			['not ready', { unparsed: 1 }, 'not_ready'],
			['live claim', {}, 'live_claim'],
			['no candidates', {}, 'no_candidates'],
		] as const) {
			const h = harness({
				answer: serve(slice),
				slice: { cids: slice.map((doc) => doc.cid), ...setup },
			});
			for (const doc of slice) {
				h.kg.seedDocument(doc.cid, {
					nextAttemptAt: START,
					...(name === 'live claim' && doc === slice[0]
						? { claimToken: 'other', claimExpiresAt: START + LEASE_MS }
						: {}),
					...(name === 'no candidates' ? { status: 'resolved' as const } : {}),
				});
			}
			const before = h.snapshotRows();
			const dry = await h.run(sliceArgs(3));
			expect(dry.exitCode).toBe(0);
			expect(dry.report.slice?.refusal).toBe(refusal);
			const { exitCode, report } = await h.run([...sliceArgs(3), '--yes']);
			expect(exitCode).toBe(1);
			expect(report.slice).toMatchObject({
				refusal,
				candidatesAttempted: 0,
				gatePassed: false,
				resolvedAfter: report.slice?.resolvedBefore,
			});
			expect(report.stopReason).toBe(null);
			expect(h.transport.requests).toHaveLength(0);
			expect(h.snapshotRows()).toEqual(before);
		}
	});

	test('fetching disabled refuses the slice with fetch_disabled', async () => {
		const slice = blocks(2, 'nofetch');
		const h = harness({
			env: { WORKERS_IPFS_FETCH_ENABLED: 'false' },
			slice: { cids: slice.map((doc) => doc.cid) },
		});
		seedDue(
			h,
			slice.map((doc) => doc.cid)
		);
		const { exitCode, report } = await h.run([...sliceArgs(2), '--yes']);
		expect(exitCode).toBe(1);
		expect(report.slice?.refusal).toBe('fetch_disabled');
	});
});

describe('dedicated gateway token (AC-41, kg-resolve-ipfs --yes)', () => {
	const DEDICATED = 'https://dedicated.example:8443';
	const env = {
		WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: DEDICATED,
		WORKERS_IPFS_GATEWAYS: 'https://a.example,https://b.example',
	};

	test('the token goes to the dedicated gateway only, once, with the raw Accept and format=raw', async () => {
		const [first, second, third] = blocks(3, 'token');
		const h = harness({
			env: { ...env, WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: 'T' },
			answer: ({ host, cid }) => {
				if (cid === first!.cid) return { status: 200, body: first!.block };
				if (cid === second!.cid)
					return host === 'dedicated.example:8443'
						? { status: 503 }
						: { status: 200, body: second!.block };
				return { status: 404 };
			},
		});
		seedDue(h, [first!.cid, second!.cid, third!.cid]);
		const { report } = await h.run(['--yes']);
		expect(report).toMatchObject({ resolved: 2, counted: 1 });
		const dedicated = h.transport.requests.filter((r) => r.host === 'dedicated.example:8443');
		const publicRequests = h.transport.requests.filter((r) => r.host !== 'dedicated.example:8443');
		expect(dedicated).toHaveLength(3);
		expect(publicRequests.length).toBeGreaterThanOrEqual(3);
		for (const request of dedicated) {
			expect(request.headers).toEqual({
				accept: 'application/vnd.ipld.raw',
				'x-pinata-gateway-token': 'T',
			});
		}
		for (const request of publicRequests) {
			expect(request.headers).toEqual({ accept: 'application/vnd.ipld.raw' });
			expect(JSON.stringify(request)).not.toContain('"T"');
		}
		for (const url of h.urls) {
			const parsed = new URL(url);
			expect(parsed.search).toBe('?format=raw');
			expect(parsed.pathname).toMatch(/^\/ipfs\/b[a-z2-7]+$/);
			if (parsed.host === 'dedicated.example:8443')
				expect(url.startsWith(`${DEDICATED}/ipfs/`)).toBe(true);
		}
		expect(JSON.stringify(report)).not.toContain('"T"');
	});

	test('no token: no request carries the header, whether the header name is set or not', async () => {
		const variants: Record<string, string>[] = [
			{},
			{ WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER: 'authorization' },
		];
		for (const extra of variants) {
			const [doc] = blocks(1, 'notoken');
			const h = harness({ env: { ...env, ...extra }, answer: serve([doc!]) });
			seedDue(h, [doc!.cid]);
			await h.run(['--yes']);
			expect(h.transport.requests.length).toBeGreaterThan(0);
			for (const request of h.transport.requests)
				expect(request.headers).toEqual({ accept: 'application/vnd.ipld.raw' });
		}
	});
});

describe('output', () => {
	test('the stderr logger never writes to stdout', () => {
		const out = spyOn(console, 'log').mockImplementation(() => {});
		const err = spyOn(console, 'error').mockImplementation(() => {});
		try {
			const logger = createStderrLogger({ a: 1 }).child({ b: 2 });
			logger.info('x', { c: 3 });
			logger.warn('y');
			logger.error('z');
			expect(out).not.toHaveBeenCalled();
			expect(err).toHaveBeenCalledTimes(3);
			expect(JSON.parse(err.mock.calls[0]![0] as string)).toMatchObject({
				level: 'info',
				message: 'x',
				a: 1,
				b: 2,
				c: 3,
			});
		} finally {
			out.mockRestore();
			err.mockRestore();
		}
	});

	test('the report is the only line written; step logs go to the logger', async () => {
		const docs = blocks(3);
		const h = harness({ answer: serve(docs) });
		seedDue(
			h,
			docs.map((doc) => doc.cid)
		);
		const out = spyOn(console, 'log').mockImplementation(() => {});
		try {
			await h.run(['--yes']);
			expect(out).not.toHaveBeenCalled();
		} finally {
			out.mockRestore();
		}
		const report = JSON.parse(h.lines.at(-1)!) as ResolveIpfsReport;
		expect(report.command).toBe('kg-resolve-ipfs');
	});
});
