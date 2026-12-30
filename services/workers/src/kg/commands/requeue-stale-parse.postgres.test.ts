/**
 * `kg-requeue-stale-parse` against Postgres with the real KG actions (AC-13).
 * The lease refusal comes from the lease check inside
 * `requeueNodeProcessingStage`, so it cannot be proven with a fake. Skips when
 * `DATABASE_KG_URL` is unset.
 *
 * The command's retry wait is injected, so a retry round starts when the test
 * releases it. The stage actions keep the wall clock (FR-31), so lease cases
 * set lease columns relative to real time.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { parseAtom } from '@0xintuition/atom-parser/parse';
import {
	claimNodeProcessingStage,
	completeNodeProcessingStage,
	requeueNodeProcessingStage,
} from '@0xintuition/database-kg/actions';
import type { KgConnection, KgDb } from '@0xintuition/database-kg/client';
import { ipfsDocuments, nodes } from '@0xintuition/database-kg/schema';
import { eq, sql } from 'drizzle-orm';
import { createIpfsGatewayPool, ManualIpfsResolverClock } from '../../core/ipfs-resolver';
import { PARSE_RESULT_REVISION } from '../../core/parse';
import { CircuitBreaker } from '../../shared/circuit-breaker';
import { loadWorkerConfig } from '../../shared/config';
import {
	createKgTestDatabase,
	insertKgTestNodes,
	type KgTestDatabase,
	kgTestNodeId,
	kgTestServerUrl,
} from '../../shared/kg-test-db';
import type { Logger } from '../../shared/logger';
import { WorkerMetrics } from '../../shared/metrics';
import { Heartbeat } from '../../shared/watchdog';
import { createKgParseNodeHandler, type ParseAtomFn, runKgParsingWorker } from '../atom-parsing';
import { KG_IPFS_RESOLVE_ACTIONS } from '../ipfs-resolve/actions';
import { runKgIpfsResolveTick } from '../ipfs-resolve/index';
import {
	createMockGatewayTransport,
	type MockGatewayAnswer,
	rawIpfsBlock,
	runClockWhileIdle,
	trackActionsInFlight,
} from '../ipfs-resolve/testing';
import {
	REQUEUE_STALE_PARSE_ACTIONS,
	type RequeueStaleParseActions,
	type RequeueStaleParseDryRunReport,
	type RequeueStaleParseReport,
	runRequeueStaleParse,
} from './requeue-stale-parse';

const describeWithKg = kgTestServerUrl() ? describe : describe.skip;

const N = PARSE_RESULT_REVISION;
const START = 1_800_000_000_000;
const MINUTE = 60_000;
const silent: Logger = { info() {}, warn() {}, error() {}, debug() {}, child: () => silent };
const breaker = (name: string) =>
	new CircuitBreaker({ name, failureThreshold: 100, resetAfterMs: 1_000 });

const WORKER_ENV = {
	WORKERS_ID: 'requeue-stale-parse-pg',
	WORKERS_IPFS_GATEWAYS: 'https://g.example',
	WORKERS_PARSE_REMOTE_FETCH: 'false',
	WORKERS_RECONCILE_INTERVAL_MS: '1000',
};

type RequeueInput = Parameters<RequeueStaleParseActions['requeueNodeProcessingStage']>[1];

/** The real actions, with every requeue call and its arguments recorded. */
function recordingActions() {
	const calls: RequeueInput[] = [];
	const actions: RequeueStaleParseActions = {
		...REQUEUE_STALE_PARSE_ACTIONS,
		requeueNodeProcessingStage: (db, input) => {
			calls.push({ ...input });
			return requeueNodeProcessingStage(db, input);
		},
	};
	return { actions, calls };
}

/** A retry wait the test releases by hand. */
function heldWait() {
	const waits: (() => void)[] = [];
	let notify: (() => void) | undefined;
	const wait = (_ms: number, signal: AbortSignal) =>
		new Promise<void>((resolve) => {
			signal.addEventListener('abort', () => resolve(), { once: true });
			waits.push(resolve);
			notify?.();
		});
	const nextWait = async (count: number) => {
		while (waits.length < count) {
			await new Promise<void>((resolve) => {
				notify = resolve;
			});
		}
		return waits[count - 1]!;
	};
	return { wait, nextWait };
}

async function command(
	db: KgDb,
	args: string[],
	options: {
		actions?: RequeueStaleParseActions;
		wait?: (ms: number, signal: AbortSignal) => Promise<void>;
		signal?: AbortSignal;
	} = {}
) {
	const lines: string[] = [];
	const result = await runRequeueStaleParse(db, args, {
		reconcileIntervalMs: 1_000,
		signal: options.signal ?? new AbortController().signal,
		actions: options.actions,
		wait: options.wait,
		write: (line) => lines.push(line),
	});
	expect(lines).toHaveLength(1);
	expect(JSON.parse(lines[0]!)).toEqual(result.report);
	return result;
}

async function dryRunIds(db: KgDb, args: string[]): Promise<string[]> {
	const { report } = await command(db, args);
	expect(report.currentRevision).toBe(N);
	return (report as RequeueStaleParseDryRunReport).ids;
}

/** Pages one scan with `--yes` on its own `nextCursor` until a page selects nothing. */
async function pageScan(db: KgDb, args: string[], actions: RequeueStaleParseActions) {
	const pages: string[][] = [];
	let after: string | null = null;
	for (;;) {
		const before = await dryRunIds(db, [...args, ...(after ? [`--after=${after}`] : [])]);
		const { exitCode, report } = await command(
			db,
			[...args, ...(after ? [`--after=${after}`] : []), '--yes'],
			{ actions }
		);
		const applied = report as RequeueStaleParseReport;
		expect(exitCode).toBe(0);
		expect(applied.selected).toBe(before.length);
		expect(applied.requeued + applied.noLongerStale).toBe(applied.selected);
		pages.push(before);
		if (applied.selected === 0) return pages;
		after = applied.nextCursor;
		expect(after).toBe(before.at(-1)!);
	}
}

async function nodeRow(db: KgDb, id: string) {
	const [row] = await db.select().from(nodes).where(eq(nodes.id, id));
	return row!;
}

async function allNodes(db: KgDb) {
	return db.select().from(nodes).orderBy(nodes.id);
}

async function allDocuments(db: KgDb) {
	return db.select().from(ipfsDocuments).orderBy(ipfsDocuments.cid);
}

function expectReset(row: Awaited<ReturnType<typeof nodeRow>>) {
	expect(row).toMatchObject({
		parseStatus: 'pending',
		parseAttempts: 0,
		parseError: null,
		parseResult: null,
		parseLeaseExpiresAt: null,
		classificationStatus: 'pending',
		classificationAttempts: 0,
		classificationError: null,
		classificationResult: null,
		enrichmentStatus: 'pending',
		enrichmentAttempts: 0,
		enrichmentError: null,
	});
	expect((row.processingMeta as Record<string, unknown>).parseRequeueReason).toBe(
		'stale_parse_revision'
	);
}

/** An IPFS parse result as stored before this change: no revision, the gateway hint. */
function previousIpfsResult(cid: string) {
	return {
		kind: 'ipfs',
		normalized: `ipfs://${cid}`,
		identifiers: { cid },
		hints: { gatewayUrl: `https://gateway.example/ipfs/${cid}` },
	};
}

function staleNode(id: string, data: string, parseResult: Record<string, unknown>) {
	return {
		id,
		data,
		parseStatus: 'completed' as const,
		parseAttempts: 1,
		parseResult,
		searchText: data,
		classificationStatus: 'completed' as const,
		enrichmentStatus: 'completed' as const,
	};
}

/** The parse stage's node handler with the real actions. */
function parseHandler(db: KgDb, env: Record<string, string> = {}, parse: ParseAtomFn = parseAtom) {
	const config = loadWorkerConfig({ ...WORKER_ENV, ...env });
	return createKgParseNodeHandler({
		db,
		config,
		logger: silent,
		metrics: new WorkerMetrics(),
		circuits: { database: breaker('parse-database'), runtime: breaker('parse-runtime') },
		parseAtom: parse,
	});
}

/** The real parse loop (candidate selection, claims, reconcile interval) until stopped. */
function startParseLoop(db: KgDb, env: Record<string, string> = {}) {
	const controller = new AbortController();
	const config = loadWorkerConfig({ ...WORKER_ENV, ...env });
	const done = runKgParsingWorker({
		db,
		config,
		logger: silent,
		metrics: new WorkerMetrics(),
		signal: controller.signal,
		heartbeat: new Heartbeat('requeue-stale-parse-pg'),
		circuits: { database: breaker('loop-database'), runtime: breaker('loop-runtime') },
	});
	return {
		async stop() {
			controller.abort();
			await done;
		},
	};
}

/** One tick of the resolve loop on a manual clock against a mock gateway. */
async function resolveTick(db: KgDb, answer: (input: { cid: string }) => MockGatewayAnswer) {
	const clock = new ManualIpfsResolverClock(START);
	const config = loadWorkerConfig({ ...WORKER_ENV });
	const transport = createMockGatewayTransport(clock, answer);
	const pool = createIpfsGatewayPool(config, { clock, fetchBytes: transport.fetchBytes });
	const tracked = trackActionsInFlight(KG_IPFS_RESOLVE_ACTIONS);
	const tick = await runClockWhileIdle(
		clock,
		runKgIpfsResolveTick({
			predicateCursor: { afterId: null, throughId: null },
			db,
			actions: tracked.actions,
			database: breaker('resolve-database'),
			logger: silent,
			metrics: new WorkerMetrics(),
			config,
			pool,
			signal: new AbortController().signal,
		}),
		{ idle: tracked.idle }
	);
	expect(tick.settled).toBe(true);
	return { tick: tick.settled ? tick.value : undefined, requests: transport.requests };
}

async function until(check: () => Promise<boolean>, timeoutMs = 20_000) {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error('condition not reached in time');
		await Bun.sleep(50);
	}
}

describeWithKg('kg-requeue-stale-parse on Postgres', () => {
	let kg: KgTestDatabase;
	let db: KgDb;
	let second: KgConnection;

	beforeAll(async () => {
		kg = await createKgTestDatabase();
		db = kg.connection.db;
		second = kg.connect();
	});
	afterAll(async () => {
		await kg?.drop();
	});
	beforeEach(async () => {
		await db.execute(sql`DELETE FROM kg.ipfs_documents`);
		await db.execute(sql`DELETE FROM kg.nodes`);
	});

	test('AC-13: a dry run lists only stale nodes of the selected kinds and writes nothing; --yes resets them; after a re-parse none is listed', async () => {
		const fresh = rawIpfsBlock({ name: 'fresh' });
		const old = rawIpfsBlock({ name: 'old' });
		const ids = Array.from({ length: 8 }, (_, i) => kgTestNodeId(i + 1));
		// Parsed after this change: the real parse handler writes revision N.
		await insertKgTestNodes(db, [
			{ id: ids[0]!, data: `ipfs://${fresh.cid}` },
			{ id: ids[1]!, data: 'https://after.example/a' },
			{ id: ids[2]!, data: '{"name":"after"}' },
		]);
		await parseHandler(db)(ids[0]!);
		await parseHandler(db)(ids[1]!);
		await parseHandler(db)(ids[2]!);
		for (const id of ids.slice(0, 3)) {
			const row = await nodeRow(db, id);
			expect(row.parseStatus).toBe('completed');
			expect((row.parseResult as { revision?: number }).revision).toBe(N);
		}
		// Parsed before: literal results with no revision or an older one.
		await insertKgTestNodes(db, [
			staleNode(ids[3]!, `ipfs://${old.cid}`, previousIpfsResult(old.cid)),
			staleNode(ids[4]!, 'https://before.example/b', {
				kind: 'url',
				normalized: 'https://before.example/b',
			}),
			staleNode(ids[5]!, '{"name":"before"}', { kind: 'json', revision: N - 1 }),
			staleNode(ids[6]!, 'plain words', { kind: 'plain_string', normalized: 'plain words' }),
			staleNode(ids[7]!, '0x0000000000000000000000000000000000000001', {
				kind: 'ethereum_address',
				revision: N - 1,
			}),
		]);

		const nodesBefore = await allNodes(db);
		const documentsBefore = await allDocuments(db);
		const dry = await command(db, []);
		expect(dry).toEqual({
			exitCode: 0,
			report: {
				command: 'kg-requeue-stale-parse',
				currentRevision: N,
				kinds: ['ipfs', 'url', 'json'],
				dataPrefix: null,
				after: null,
				selected: 3,
				ids: [ids[3]!, ids[4]!, ids[5]!],
				nextCursor: ids[5]!,
			},
		});
		expect(await allNodes(db)).toEqual(nodesBefore);
		expect(await allDocuments(db)).toEqual(documentsBefore);

		const recorded = recordingActions();
		const applied = await command(db, ['--yes'], { actions: recorded.actions });
		expect(applied.exitCode).toBe(0);
		expect(applied.report).toMatchObject({ selected: 3, requeued: 3, waiting: 0 });
		for (const id of [ids[3]!, ids[4]!, ids[5]!]) expectReset(await nodeRow(db, id));
		expect(recorded.calls.every((call) => call.force === undefined)).toBe(true);
		// Not selected: current revision, or a kind outside the list.
		for (const id of [ids[0]!, ids[1]!, ids[2]!, ids[6]!, ids[7]!]) {
			expect(await nodeRow(db, id)).toEqual(nodesBefore.find((row) => row.id === id)!);
		}

		const handle = parseHandler(db);
		for (const id of [ids[3]!, ids[4]!, ids[5]!]) await handle(id);
		expect(await dryRunIds(db, [])).toEqual([]);
		const reparsed = await nodeRow(db, ids[3]!);
		expect(reparsed.parseResult).toMatchObject({ revision: N, ipfs: { status: 'pending' } });
		expect(reparsed.parseResult).not.toHaveProperty('hints');
	}, 60_000);

	describe('a node refused for a live lease (AC-13 lease clause)', () => {
		const after = kgTestNodeId(0);
		const leased = kgTestNodeId(2);
		const others = [kgTestNodeId(1), kgTestNodeId(3)];

		/**
		 * Three stale IPFS nodes; the middle one holds a previous-shape result,
		 * CID search text and a live classification claim. Starts the command and
		 * returns once its first pass is done and it waits.
		 */
		async function startWaiting() {
			const docs = [1, 2, 3].map((n) => rawIpfsBlock({ name: `lease ${n}` }));
			await insertKgTestNodes(db, [
				staleNode(others[0]!, `ipfs://${docs[0]!.cid}`, {
					...previousIpfsResult(docs[0]!.cid),
					revision: N - 1,
				}),
				{
					...staleNode(leased, `ipfs://${docs[1]!.cid}`, previousIpfsResult(docs[1]!.cid)),
					classificationStatus: 'pending',
				},
				staleNode(others[1]!, `ipfs://${docs[2]!.cid}`, previousIpfsResult(docs[2]!.cid)),
			]);
			const claim = await claimNodeProcessingStage(db, {
				stage: 'classification',
				nodeId: leased,
				workerId: 'classification-pg',
				leaseMs: 10 * MINUTE,
			});
			expect(claim?.classificationStatus).toBe('processing');
			const runId = (claim!.processingMeta as Record<string, string>).classificationRunId!;
			const leasedBefore = await nodeRow(db, leased);
			expect(leasedBefore.searchText).toBe(`ipfs://${docs[1]!.cid}`);

			const recorded = recordingActions();
			const held = heldWait();
			const controller = new AbortController();
			const run = command(db, ['--kinds=ipfs', `--after=${after}`, '--yes'], {
				actions: recorded.actions,
				wait: held.wait,
				signal: controller.signal,
			});
			const release = await held.nextWait(1);

			// After the first pass: the other two are reset, the leased one is unchanged.
			for (const id of others) expectReset(await nodeRow(db, id));
			expect(await nodeRow(db, leased)).toEqual(leasedBefore);
			expect(recorded.calls.map((call) => call.nodeId)).toEqual([others[0]!, leased, others[1]!]);
			return { run, release, held, recorded, controller, runId, leasedBefore };
		}

		test('the lease expires: a later round resets it, requeued 3, exit 0', async () => {
			const { run, release, recorded } = await startWaiting();
			await db
				.update(nodes)
				.set({ classificationLeaseExpiresAt: new Date(Date.now() - 1_000) })
				.where(eq(nodes.id, leased));
			release();
			const result = await run;
			expect(result.exitCode).toBe(0);
			expect(result.report).toMatchObject({
				selected: 3,
				requeued: 3,
				noLongerStale: 0,
				waiting: 0,
				nextCursor: others[1],
				resumeCursor: null,
			});
			expect((result.report as RequeueStaleParseReport).leaseRetries).toBeGreaterThanOrEqual(1);
			expectReset(await nodeRow(db, leased));
			expect(recorded.calls.every((call) => call.force === undefined)).toBe(true);
		}, 30_000);

		test('a round while the lease is still live refuses again; then the claim completes and the node, still stale, is reset', async () => {
			const { run, release, held, recorded, runId } = await startWaiting();
			release();
			const secondRound = await held.nextWait(2);
			expect(recorded.calls.filter((call) => call.nodeId === leased)).toHaveLength(2);
			await completeNodeProcessingStage(second.db, {
				stage: 'classification',
				nodeId: leased,
				runId,
				data: { type: 'Thing' },
			});
			secondRound();
			const result = await run;
			expect(result).toMatchObject({
				exitCode: 0,
				report: {
					requeued: 3,
					leaseRetries: 2,
					noLongerStale: 0,
					waiting: 0,
					nextCursor: others[1],
				},
			});
			expectReset(await nodeRow(db, leased));
			expect(recorded.calls.every((call) => call.force === undefined)).toBe(true);
		}, 30_000);

		test('another process requeues the waiting node first: counted noLongerStale, not called again, exit 0', async () => {
			const { run, release, recorded } = await startWaiting();
			// An operator's forced requeue from a second connection.
			await requeueNodeProcessingStage(second.db, {
				stage: 'parse',
				nodeId: leased,
				reason: 'manual_kg_requeue_parse',
				cascadeDownstream: true,
				force: true,
			});
			release();
			const result = await run;
			expect(result).toMatchObject({
				exitCode: 0,
				report: { selected: 3, requeued: 2, noLongerStale: 1, leaseRetries: 1, waiting: 0 },
			});
			expect(recorded.calls.filter((call) => call.nodeId === leased)).toHaveLength(1);
			expect(
				((await nodeRow(db, leased)).processingMeta as Record<string, unknown>).parseRequeueReason
			).toBe('manual_kg_requeue_parse');
		}, 30_000);

		test('SIGTERM while the node is leased: exit 1, waiting 1, resume cursor, node unchanged, a rerun selects it', async () => {
			const { run, controller, leasedBefore, recorded } = await startWaiting();
			controller.abort();
			const result = await run;
			expect(result.exitCode).toBe(1);
			expect(result.report).toMatchObject({
				after,
				selected: 3,
				requeued: 2,
				waiting: 1,
				nextCursor: null,
				resumeCursor: after,
			});
			expect(await nodeRow(db, leased)).toEqual(leasedBefore);
			expect(recorded.calls).toHaveLength(3);
			expect(
				await dryRunIds(db, [
					'--kinds=ipfs',
					`--after=${(result.report as RequeueStaleParseReport).resumeCursor}`,
				])
			).toEqual([leased]);
		}, 30_000);
	});

	test('AC-13 scans: a new scan starts with no cursor, so it reaches the URL and JSON nodes the slice passed', async () => {
		const ids = Array.from({ length: 12 }, (_, i) => kgTestNodeId(i + 1));
		const at = (n: number) => ids[n - 1]!;
		const seeds = ids.map((id, i) => {
			const n = i + 1;
			if (n === 2 || n === 11) {
				const url = `https://site${n}.example/`;
				return staleNode(id, url, { kind: 'url', normalized: url });
			}
			if (n === 3) return staleNode(id, '{"name":"json"}', { kind: 'json' });
			if (n === 4) {
				const caip = 'caip10:eip155:1:0x0000000000000000000000000000000000000004';
				return staleNode(id, caip, { kind: 'plain_string', normalized: caip });
			}
			const doc = rawIpfsBlock({ name: `scan ${n}` });
			return staleNode(id, `ipfs://${doc.cid}`, previousIpfsResult(doc.cid));
		});
		await insertKgTestNodes(db, seeds);
		const recorded = recordingActions();

		// The slice pages: the first 6 ipfs:// atoms, ending at the 9th node.
		const slice = await command(
			db,
			['--kinds=ipfs,plain_string', '--data-prefix=ipfs://', '--limit=6', '--yes'],
			{ actions: recorded.actions }
		);
		expect(slice.report).toMatchObject({ selected: 6, requeued: 6, nextCursor: at(9) });
		const parse = parseHandler(db);
		for (const n of [1, 5, 6, 7, 8, 9]) await parse(at(n));
		for (const n of [1, 5, 6, 7, 8, 9]) {
			expect(((await nodeRow(db, at(n))).parseResult as { revision?: number }).revision).toBe(N);
		}

		// The contrast: the full scan started from the slice cursor misses the 2nd and 3rd.
		const contrastBefore = await allNodes(db);
		const contrast = await dryRunIds(db, ['--kinds=ipfs,url,json', `--after=${at(9)}`]);
		expect(contrast).toContain(at(11));
		expect(contrast).not.toContain(at(2));
		expect(contrast).not.toContain(at(3));
		expect(await allNodes(db)).toEqual(contrastBefore);

		const scan = await pageScan(db, ['--kinds=ipfs,url,json', '--limit=2'], recorded.actions);
		expect(scan).toEqual([[at(2), at(3)], [at(10), at(11)], [at(12)], []]);
		for (const n of [2, 3, 10, 11, 12]) expectReset(await nodeRow(db, at(n)));
		expect(await dryRunIds(db, ['--kinds=ipfs,url,json'])).toEqual([]);
		expect((await nodeRow(db, at(4))).parseStatus).toBe('completed');

		const caipScan = await pageScan(
			db,
			['--kinds=plain_string', '--data-prefix=caip10:', '--limit=2'],
			recorded.actions
		);
		expect(caipScan).toEqual([[at(4)], []]);
		expectReset(await nodeRow(db, at(4)));
		expect(recorded.calls.every((call) => call.force === undefined)).toBe(true);
	}, 60_000);

	describe('failed and skipped IPFS nodes (AC-13 recovery clause)', () => {
		const MAX = 3;
		const docA = rawIpfsBlock({
			'@context': 'https://schema.org',
			'@type': 'Thing',
			name: 'Recovered A',
		});
		const docB = rawIpfsBlock({
			'@context': 'https://schema.org',
			'@type': 'Thing',
			name: 'Recovered B',
		});
		const failedNode = kgTestNodeId(10);
		const skippedNode = kgTestNodeId(20);
		const malformed = kgTestNodeId(11);
		const withPath = kgTestNodeId(12);
		const failedUrl = kgTestNodeId(13);
		const error = {
			code: 'PARSE_FAILED',
			message: 'gave up',
			retriable: false,
			observedAt: '2026-12-01T00:00:00.000Z',
		};
		const spent = (id: string, data: string, status: 'failed' | 'skipped' = 'failed') => ({
			id,
			data,
			parseStatus: status,
			parseAttempts: MAX,
			parseError: error,
			parseResult: null,
		});
		const env = { WORKERS_MAX_ATTEMPTS: String(MAX) };
		const serve = ({ cid }: { cid: string }): MockGatewayAnswer => {
			const doc = [docA, docB].find((entry) => entry.cid === cid);
			return doc ? { status: 200, body: doc.block } : { status: 404 };
		};

		async function seed() {
			await insertKgTestNodes(db, [
				spent(failedNode, `ipfs://${docA.cid}`),
				spent(skippedNode, `ipfs://${docB.cid}`, 'skipped'),
				spent(malformed, 'ipfs://not-a-cid'),
				spent(withPath, `ipfs://${docA.cid}/meta.json`),
				spent(failedUrl, 'https://failed.example/'),
			]);
		}

		test('no worker recovers them; the full scan selects and resets them; the workers then resolve their documents', async () => {
			await seed();
			const before = await allNodes(db);

			// Phase 1: the workers alone, for longer than a reconcile interval.
			const loop = startParseLoop(db, env);
			await resolveTick(db, serve);
			await Bun.sleep(1_500);
			await resolveTick(db, serve);
			await loop.stop();
			expect(await allNodes(db)).toEqual(before);
			expect(await allDocuments(db)).toEqual([]);

			// Phase 2: the command. Dry runs first, including the scans that must not select.
			expect(await dryRunIds(db, ['--kinds=ipfs,url,json'])).toEqual([failedNode, skippedNode]);
			expect(await dryRunIds(db, ['--kinds=url,json'])).toEqual([]);
			expect(await dryRunIds(db, ['--kinds=ipfs,url,json', '--data-prefix=caip10:'])).toEqual([]);
			expect(
				await dryRunIds(db, [
					'--kinds=ipfs,plain_string',
					'--data-prefix=ipfs://',
					`--after=${kgTestNodeId(9)}`,
					`--limit=1`,
				])
			).toEqual([failedNode]);
			expect(await allNodes(db)).toEqual(before);

			const recorded = recordingActions();
			const pages = await pageScan(db, ['--kinds=ipfs,url,json', '--limit=1'], recorded.actions);
			expect(pages).toEqual([[failedNode], [skippedNode], []]);
			for (const id of [failedNode, skippedNode]) expectReset(await nodeRow(db, id));
			expect(recorded.calls.map((call) => call.nodeId)).toEqual([failedNode, skippedNode]);
			expect(recorded.calls.every((call) => call.force === undefined)).toBe(true);
			for (const id of [malformed, withPath, failedUrl]) {
				expect(await nodeRow(db, id)).toEqual(before.find((row) => row.id === id)!);
			}

			// Phase 3: the workers again, with no other command, until the queue is empty.
			const again = startParseLoop(db, env);
			try {
				const parsedWith = async (status: string) => {
					const rows = await Promise.all([failedNode, skippedNode].map((id) => nodeRow(db, id)));
					return rows.every(
						(row) =>
							row.parseStatus === 'completed' &&
							(row.parseResult as { ipfs?: { status?: string } } | null)?.ipfs?.status === status
					);
				};
				await until(() => parsedWith('pending'));
				expect((await allDocuments(db)).map((row) => [row.cid, row.status])).toEqual(
					[docA.cid, docB.cid].sort().map((cid) => [cid, 'pending'])
				);
				const { tick, requests } = await resolveTick(db, serve);
				expect(tick?.resolve?.counts.resolved).toBe(2);
				expect([...(tick?.requeue?.requeuedNodeIds ?? [])].sort()).toEqual([
					failedNode,
					skippedNode,
				]);
				expect(requests).toHaveLength(2);
				await until(() => parsedWith('resolved'));
			} finally {
				await again.stop();
			}

			for (const [id, doc, name] of [
				[failedNode, docA, 'Recovered A'],
				[skippedNode, docB, 'Recovered B'],
			] as const) {
				expect(await allDocuments(db)).toContainEqual(
					expect.objectContaining({ cid: doc.cid, status: 'resolved' })
				);
				const row = await nodeRow(db, id);
				expect(row.parseResult).toMatchObject({
					revision: N,
					ipfs: { status: 'resolved', cid: doc.cid },
				});
				expect((row.dataResolved as { name?: string }).name).toBe(name);
				expect(row.searchText).not.toContain(doc.cid);
			}
			expect(await dryRunIds(db, ['--kinds=ipfs,url,json'])).toEqual([]);
		}, 90_000);

		test('a reset node whose parse fails again is not selected twice by the same scan; a later dry run lists it', async () => {
			await seed();
			const recorded = recordingActions();
			const first = await command(db, ['--kinds=ipfs,url,json', '--limit=1', '--yes'], {
				actions: recorded.actions,
			});
			expect(first.report).toMatchObject({ selected: 1, requeued: 1, nextCursor: failedNode });

			// Its parse fails until it reaches the configured maximum again.
			const failing = parseHandler(db, env, async () => {
				throw new Error('synthetic parse failure');
			});
			for (let attempt = 0; attempt < MAX; attempt++) await failing(failedNode);
			const failedAgain = await nodeRow(db, failedNode);
			expect(failedAgain).toMatchObject({
				parseStatus: 'failed',
				parseAttempts: MAX,
				parseResult: null,
			});

			const next = await command(
				db,
				['--kinds=ipfs,url,json', '--limit=1', `--after=${failedNode}`, '--yes'],
				{ actions: recorded.actions }
			);
			expect(next.report).toMatchObject({ selected: 1, requeued: 1, nextCursor: skippedNode });
			const last = await command(
				db,
				['--kinds=ipfs,url,json', '--limit=1', `--after=${skippedNode}`, '--yes'],
				{ actions: recorded.actions }
			);
			expect(last.report).toMatchObject({ selected: 0, nextCursor: null });
			expect(recorded.calls.map((call) => call.nodeId)).toEqual([failedNode, skippedNode]);

			expect(await dryRunIds(db, ['--kinds=ipfs,url,json'])).toEqual([failedNode]);
		}, 60_000);
	});
});
