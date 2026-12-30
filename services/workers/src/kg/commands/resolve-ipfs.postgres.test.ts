/**
 * `kg-resolve-ipfs` against Postgres with the real KG actions (AC-21, AC-40,
 * and AC-19's foreground clause rerun with the command). Skips when
 * `DATABASE_KG_URL` is unset.
 *
 * Time: the cache actions, the pool and the gateway mock run on one injected
 * clock, which moves only while no tracked database call is in flight
 * (`runClockWhileIdle`). The stage actions keep the wall clock (FR-31).
 * Nodes are parsed by the real parse handler, its cache writes on the clock.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { parseAtom } from '@0xintuition/atom-parser/parse';
import {
	claimDueIpfsDocuments,
	readIpfsSliceQuery,
	requeueNodeProcessingStage,
	storeResolvedIpfsDocument,
} from '@0xintuition/database-kg/actions';
import type { KgConnection, KgDb } from '@0xintuition/database-kg/client';
import { ipfsDocuments, nodes } from '@0xintuition/database-kg/schema';
import { eq, inArray, sql } from 'drizzle-orm';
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
import { createKgParseNodeHandler } from '../atom-parsing';
import { KG_IPFS_RESOLVE_ACTIONS, type KgIpfsResolveActions } from '../ipfs-resolve/actions';
import { runKgIpfsResolveLoop, runKgIpfsResolveTick } from '../ipfs-resolve/index';
import {
	createMockGatewayTransport,
	type MockGatewayAnswer,
	rawIpfsBlock,
	runClockWhileIdle,
	trackActionsInFlight,
} from '../ipfs-resolve/testing';
import {
	RESOLVE_IPFS_ACTIONS,
	type ResolveIpfsActions,
	type ResolveIpfsResult,
	type ResolveIpfsSliceRefusal,
	runResolveIpfs,
	runResolveIpfsCommand,
} from './resolve-ipfs';

const describeWithKg = kgTestServerUrl() ? describe : describe.skip;

const N = PARSE_RESULT_REVISION;
const START = 1_800_000_000_000;
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const LEASE_MS = 60_000;
const silent: Logger = { info() {}, warn() {}, error() {}, debug() {}, child: () => silent };
const breaker = (name: string) =>
	new CircuitBreaker({ name, failureThreshold: 100, resetAfterMs: 1_000 });
const BASE_ENV = {
	WORKERS_ID: 'resolve-ipfs-pg',
	WORKERS_IPFS_GATEWAYS: 'https://g.example',
	WORKERS_CIRCUIT_FAILURE_THRESHOLD: '100',
};

const blocks = (count: number, prefix: string) =>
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

/** One command process: its pool on the clock, a recording gateway and tracked actions. */
function commandProcess(
	clock: ManualIpfsResolverClock,
	answer: (request: { host: string; cid: string; index: number }) => MockGatewayAnswer,
	env: Record<string, string> = {},
	actions: ResolveIpfsActions = RESOLVE_IPFS_ACTIONS
) {
	const config = loadWorkerConfig({ ...BASE_ENV, ...env });
	const transport = createMockGatewayTransport(clock, answer);
	const pool = createIpfsGatewayPool(config, { clock, fetchBytes: transport.fetchBytes });
	const claims: string[] = [];
	const counted: ResolveIpfsActions = {
		...actions,
		claimDueIpfsDocuments: async (db, input) => {
			const claim = await actions.claimDueIpfsDocuments(db, input);
			claims.push(claim.token);
			return claim;
		},
	};
	const tracked = trackActionsInFlight(counted as KgIpfsResolveActions);
	return {
		config,
		pool,
		transport,
		claims,
		idle: tracked.idle,
		actions: tracked.actions as unknown as ResolveIpfsActions,
	};
}

type CommandProcess = ReturnType<typeof commandProcess>;

async function run(
	db: KgDb,
	clock: ManualIpfsResolverClock,
	process: CommandProcess,
	args: string[],
	options: { signal?: AbortSignal; idle?: () => boolean } = {}
): Promise<ResolveIpfsResult> {
	const lines: string[] = [];
	const settled = await runClockWhileIdle(
		clock,
		runResolveIpfs(db, args, {
			pool: process.pool,
			leaseMs: LEASE_MS,
			signal: options.signal ?? new AbortController().signal,
			actions: process.actions,
			write: (line) => lines.push(line),
			logger: silent,
		}),
		{ idle: options.idle ?? process.idle }
	);
	if (!settled.settled) throw new Error('command did not settle');
	expect(lines).toHaveLength(1);
	expect(JSON.parse(lines[0] as string)).toEqual(settled.value.report);
	return settled.value;
}

/** The parse stage with the real actions, its cache writes on `clock`. */
function parser(db: KgDb, clock: ManualIpfsResolverClock) {
	const config = loadWorkerConfig({
		...BASE_ENV,
		WORKERS_ID: 'resolve-ipfs-pg-parse',
		WORKERS_PARSE_REMOTE_FETCH: 'false',
	});
	const handle = createKgParseNodeHandler({
		db,
		config,
		logger: silent,
		metrics: new WorkerMetrics(),
		circuits: { database: breaker('parse-database'), runtime: breaker('parse-runtime') },
		now: () => new Date(clock.now()),
		parseAtom,
	});
	return async (ids: readonly string[]) => {
		for (let i = 0; i < ids.length; i += 8) {
			await Promise.all(ids.slice(i, i + 8).map((id) => handle(id)));
		}
	};
}

async function allNodes(db: KgDb) {
	return db.select().from(nodes).orderBy(nodes.id);
}

async function allDocuments(db: KgDb) {
	return db.select().from(ipfsDocuments).orderBy(ipfsDocuments.cid);
}

async function documentRow(db: KgDb, cid: string) {
	const [row] = await db.select().from(ipfsDocuments).where(eq(ipfsDocuments.cid, cid));
	return row;
}

async function nodeRow(db: KgDb, id: string) {
	const [row] = await db.select().from(nodes).where(eq(nodes.id, id));
	return row!;
}

async function seedDue(db: KgDb, cids: readonly string[], now = START): Promise<void> {
	for (const cid of cids) {
		const at = new Date(now).toISOString();
		await db.execute(sql`
			INSERT INTO kg.ipfs_documents (cid, codec, status, next_attempt_at, created_at, updated_at)
			VALUES (${cid}, 'raw', 'pending', ${at}::timestamptz, ${at}::timestamptz, ${at}::timestamptz)`);
	}
}

async function liveClaims(db: KgDb, now: number) {
	return db
		.select()
		.from(ipfsDocuments)
		.where(sql`${ipfsDocuments.claimExpiresAt} > ${new Date(now).toISOString()}::timestamptz`);
}

/** Inserts `ipfs://` atoms with ids `first`, `first + 1`, … and parses them. */
async function seedParsedAtoms(
	db: KgDb,
	clock: ManualIpfsResolverClock,
	docs: readonly { cid: string }[],
	first: number
): Promise<string[]> {
	const ids = docs.map((_, i) => kgTestNodeId(first + i));
	await insertKgTestNodes(
		db,
		docs.map((doc, i) => ({ id: ids[i] as string, data: `ipfs://${doc.cid}` }))
	);
	await parser(db, clock)(ids);
	for (const id of ids) expect((await nodeRow(db, id)).parseStatus).toBe('completed');
	return ids;
}

async function pendingParseIds(db: KgDb): Promise<string[]> {
	return (
		await db.select({ id: nodes.id }).from(nodes).where(eq(nodes.parseStatus, 'pending'))
	).map((row) => row.id);
}

describeWithKg('kg-resolve-ipfs on Postgres', () => {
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

	describe('AC-21', () => {
		test('dry run: zero requests, no change; --yes --limit=10 with 30 due: limit, every field, exit 0', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(30, 'limit');
			await seedDue(
				db,
				docs.map((doc) => doc.cid)
			);
			const cmd = commandProcess(clock, serve(docs));
			const before = await allDocuments(db);
			const dry = await run(db, clock, cmd, []);
			expect(dry.exitCode).toBe(0);
			expect(cmd.transport.requests).toHaveLength(0);
			expect(await allDocuments(db)).toEqual(before);
			expect(dry.report).toMatchObject({
				dueAtStart: 30,
				wouldAttempt: 30,
				documents: { pending: 30, resolved: 0, unavailable: 0 },
				hosts: ['g.example'],
			});

			const { exitCode, report } = await run(db, clock, cmd, ['--yes', '--limit=10']);
			expect(exitCode).toBe(0);
			expect(report).toMatchObject({ attempted: 10, resolved: 10, stopReason: 'limit' });
			expect(cmd.transport.requests).toHaveLength(10);
			for (const field of [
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
			])
				expect(report).toHaveProperty(field);
			expect((await allDocuments(db)).filter((row) => row.status === 'resolved')).toHaveLength(10);
			expect(await liveClaims(db, clock.now())).toEqual([]);
		}, 30_000);

		test('--retry-unavailable --yes: every unavailable row pending with zero attempts, zero requests', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(3, 'unavailable');
			await seedDue(
				db,
				docs.map((doc) => doc.cid)
			);
			await db.execute(sql`
				UPDATE kg.ipfs_documents
				   SET status = 'unavailable', attempts = 8, deferrals = 2, last_outcome = 'not_found',
				       next_attempt_at = ${new Date(START + 86_400_000).toISOString()}::timestamptz
				 WHERE cid <> ${docs[2]!.cid}`);
			const cmd = commandProcess(clock, serve(docs));
			const { exitCode, report } = await run(db, clock, cmd, ['--retry-unavailable', '--yes']);
			expect(exitCode).toBe(0);
			expect(report.retried.unavailable).toBe(2);
			for (const doc of docs.slice(0, 2)) {
				expect(await documentRow(db, doc.cid)).toMatchObject({
					status: 'pending',
					attempts: 0,
					deferrals: 0,
					nextAttemptAt: new Date(START),
					lastOutcome: 'not_found',
				});
			}
			expect(cmd.transport.requests).toHaveLength(0);
			expect(cmd.claims).toHaveLength(0);
		});

		test('--retry-deferred --yes: deferred rows without a live claim reset; every other column of every row unchanged', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const [deferred, claimed, counted, resolved, unavailable] = blocks(5, 'retry');
			await seedDue(db, [deferred!.cid, claimed!.cid, counted!.cid, unavailable!.cid]);
			const later = (ms: number) => new Date(START + ms).toISOString();
			await db.execute(sql`
				UPDATE kg.ipfs_documents SET deferrals = 3, next_attempt_at = ${later(3_600_000)}::timestamptz
				 WHERE cid = ${deferred!.cid}`);
			await db.execute(sql`
				UPDATE kg.ipfs_documents
				   SET deferrals = 2, next_attempt_at = ${later(600_000)}::timestamptz,
				       claim_token = gen_random_uuid(), claim_expires_at = ${later(LEASE_MS)}::timestamptz
				 WHERE cid = ${claimed!.cid}`);
			await db.execute(sql`
				UPDATE kg.ipfs_documents
				   SET attempts = 3, last_outcome = 'not_found', next_attempt_at = ${later(7_200_000)}::timestamptz
				 WHERE cid = ${counted!.cid}`);
			await db.execute(sql`
				UPDATE kg.ipfs_documents SET status = 'unavailable', attempts = 8, deferrals = 1
				 WHERE cid = ${unavailable!.cid}`);
			await seedDue(db, [resolved!.cid]);
			const claim = await claimDueIpfsDocuments(db, {
				now: new Date(START),
				leaseMs: LEASE_MS,
				batchSize: 1,
				candidateCids: [resolved!.cid],
			});
			await storeResolvedIpfsDocument(db, {
				cid: resolved!.cid,
				token: claim.token,
				now: new Date(START),
				block: resolved!.block,
				sourceGateway: 'g.example',
			});
			await db.execute(
				sql`UPDATE kg.ipfs_documents SET deferrals = 4 WHERE cid = ${resolved!.cid}`
			);

			const before = await allDocuments(db);
			await clock.advanceTo(START + 5 * SECOND);
			const cmd = commandProcess(clock, serve([]));
			const { exitCode, report } = await run(db, clock, cmd, ['--retry-deferred', '--yes']);
			expect(exitCode).toBe(0);
			expect(report.retried).toEqual({ unavailable: null, deferred: 1 });
			const after = await allDocuments(db);
			const at = new Date(START + 5 * SECOND);
			for (const row of after) {
				const seeded = before.find((entry) => entry.cid === row.cid)!;
				expect(row).toEqual(
					row.cid === deferred!.cid
						? { ...seeded, deferrals: 0, nextAttemptAt: at, updatedAt: at }
						: seeded
				);
			}
			expect(cmd.transport.requests).toHaveLength(0);
		});

		test('fetching disabled: --yes makes zero requests and reports fetchEnabled false', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(5, 'disabled');
			await seedDue(
				db,
				docs.map((doc) => doc.cid)
			);
			const cmd = commandProcess(clock, serve(docs), { WORKERS_IPFS_FETCH_ENABLED: 'false' });
			const before = await allDocuments(db);
			const { exitCode, report } = await run(db, clock, cmd, ['--yes']);
			expect(exitCode).toBe(0);
			expect(report).toMatchObject({ fetchEnabled: false, attempted: 0, stopReason: null });
			expect(cmd.transport.requests).toHaveLength(0);
			expect(cmd.claims).toHaveLength(0);
			expect(await allDocuments(db)).toEqual(before);
		});

		test('60 due rows, one gateway answers 429 with Retry-After 120: exit 1, one request, one claim, 59 rows still due', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(60, 'cooldown');
			await seedDue(
				db,
				docs.map((doc) => doc.cid)
			);
			const cmd = commandProcess(clock, ({ index, cid }) =>
				index === 0 ? { status: 429, retryAfter: '120' } : serve(docs)({ cid })
			);
			const before = await allDocuments(db);
			const { exitCode, report } = await run(db, clock, cmd, ['--yes']);
			expect(exitCode).toBe(1);
			expect(cmd.transport.requests).toHaveLength(1);
			expect(cmd.claims).toHaveLength(1);
			expect(report).toMatchObject({
				stopReason: 'no_usable_gateway',
				attempted: 1,
				deferred: 1,
				released: 49,
			});
			expect(clock.now()).toBeLessThan(START + 120 * SECOND);
			expect(await liveClaims(db, clock.now())).toEqual([]);
			const deferredCid = cmd.transport.requests[0]!.cid;
			const after = await allDocuments(db);
			const others = after.filter((row) => row.cid !== deferredCid);
			expect(others).toHaveLength(59);
			for (const row of others) {
				const seeded = before.find((entry) => entry.cid === row.cid)!;
				expect(row.status).toBe('pending');
				expect(row.attempts).toBe(seeded.attempts);
				expect(row.deferrals).toBe(seeded.deferrals);
				expect(row.nextAttemptAt).toEqual(seeded.nextAttemptAt);
				expect(row.nextAttemptAt.getTime()).toBeLessThanOrEqual(clock.now());
			}
			expect(after.find((row) => row.cid === deferredCid)).toMatchObject({ deferrals: 1 });
		}, 30_000);

		test('10 due rows that all resolve: none_due, exit 0', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(10, 'all');
			await seedDue(
				db,
				docs.map((doc) => doc.cid)
			);
			const cmd = commandProcess(clock, serve(docs));
			const { exitCode, report } = await run(db, clock, cmd, ['--yes']);
			expect(exitCode).toBe(0);
			expect(report).toMatchObject({ stopReason: 'none_due', attempted: 10, resolved: 10 });
		});

		test('SIGTERM while rows are queued: shutdown, exit 1, no live claim owned by the run', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(20, 'sigterm');
			await seedDue(
				db,
				docs.map((doc) => doc.cid)
			);
			const transport = createMockGatewayTransport(clock, serve(docs, 5 * SECOND));
			const tracked = trackActionsInFlight(RESOLVE_IPFS_ACTIONS as KgIpfsResolveActions);
			const listeners = new Map<string, () => void>();
			const signals = {
				once: (event: string, listener: () => void) => listeners.set(event, listener),
				off: (event: string) => listeners.delete(event),
			} as unknown as Pick<typeof process, 'once' | 'off'>;
			const previous = process.exitCode;
			try {
				const lines: string[] = [];
				const running = runResolveIpfsCommand(db, ['--yes'], {
					config: loadWorkerConfig({ ...BASE_ENV, WORKERS_IPFS_GATEWAY_RPS: '2' }),
					poolOptions: { clock, fetchBytes: transport.fetchBytes },
					signals,
					actions: tracked.actions as unknown as ResolveIpfsActions,
					write: (line) => lines.push(line),
					logger: silent,
				});
				const early = await runClockWhileIdle(clock, running, {
					idle: tracked.idle,
					untilMs: START + 2 * SECOND,
				});
				expect(early.settled).toBe(false);
				expect((await liveClaims(db, clock.now())).length).toBe(20);
				listeners.get('SIGTERM')?.();
				const done = await runClockWhileIdle(clock, running, { idle: tracked.idle });
				if (!done.settled) throw new Error('unsettled');
				expect(done.value.exitCode).toBe(1);
				expect(done.value.report.stopReason).toBe('shutdown');
				expect(done.value.report.attempted).toBe(0);
				expect(done.value.report.released).toBe(20);
				expect(lines).toHaveLength(1);
				expect(await liveClaims(db, clock.now())).toEqual([]);
				expect(
					(await allDocuments(db)).every((row) => row.attempts === 0 && row.deferrals === 0)
				).toBe(true);
			} finally {
				process.exitCode = previous ?? 0;
			}
		}, 30_000);

		test('forecast: unresolved nodes outside the slice count; the projection follows the formula; null when nothing resolves', async () => {
			for (const resolves of [true, false]) {
				await db.execute(sql`DELETE FROM kg.ipfs_documents`);
				await db.execute(sql`DELETE FROM kg.nodes`);
				const clock = new ManualIpfsResolverClock(START);
				const slice = blocks(10, `forecast-slice-${resolves}`);
				const outside = blocks(40, 'forecast-outside');
				const [resolvedDoc, pathDoc] = blocks(2, 'forecast-extra');
				await seedParsedAtoms(db, clock, slice, 1);
				// 40 never-requeued atoms with an old-shape parse result and no cache row.
				await insertKgTestNodes(db, [
					...outside.map((doc, i) => ({
						id: kgTestNodeId(100 + i),
						data: `ipfs://${doc.cid}`,
						rawType: 'ipfs_uri',
						parseStatus: 'completed' as const,
						parseResult: {
							kind: 'ipfs',
							normalized: `ipfs://${doc.cid}`,
							identifiers: { cid: doc.cid },
						},
					})),
					// Two more nodes on one of the 40 CIDs.
					{ id: kgTestNodeId(200), data: `ipfs://${outside[0]!.cid}` },
					{ id: kgTestNodeId(201), data: `ipfs://${outside[0]!.cid}` },
					{ id: kgTestNodeId(202), data: `ipfs://${pathDoc!.cid}/metadata.json` },
					{ id: kgTestNodeId(203), data: 'ipfs://not-a-cid' },
				]);
				// One node whose CID has a resolved row.
				await seedParsedAtoms(db, clock, [resolvedDoc!], 300);
				const claim = await claimDueIpfsDocuments(db, {
					now: new Date(clock.now()),
					leaseMs: LEASE_MS,
					batchSize: 1,
					candidateCids: [resolvedDoc!.cid],
				});
				await storeResolvedIpfsDocument(db, {
					cid: resolvedDoc!.cid,
					token: claim.token,
					now: new Date(clock.now()),
					block: resolvedDoc!.block,
					sourceGateway: 'g.example',
				});

				const cmd = commandProcess(
					clock,
					resolves ? serve(slice, 700) : () => ({ status: 404, latencyMs: 700 })
				);
				const args = [
					`--slice-after=${kgTestNodeId(0)}`,
					`--slice-through=${kgTestNodeId(10)}`,
					'--slice-population=10',
				];
				const dry = await run(db, clock, cmd, args);
				expect(dry.report.estimatedRemainingCids).toBe(50);
				const { report } = await run(db, clock, cmd, [...args, '--yes']);
				expect(report.estimatedRemainingCids).toBe(50);
				expect(report.elapsedMs).toBeGreaterThan(0);
				if (resolves) {
					expect(report.resolved).toBe(10);
					expect(report.remainingPending).toBe(0);
					const expected = Math.round(((40 * report.elapsedMs) / (10 * 3_600_000)) * 100) / 100;
					expect(report.projectedHoursRemaining).toBe(expected);
					expect(report.projectedHoursRemaining).toBeGreaterThan(0);
				} else {
					expect(report.resolved).toBe(0);
					expect(report.projectedHoursRemaining).toBe(null);
				}
			}
		}, 60_000);
	});

	describe('AC-40 slice gate', () => {
		const sliceArgs = (population: number, through = 20) => [
			`--slice-after=${kgTestNodeId(0)}`,
			`--slice-through=${kgTestNodeId(through)}`,
			`--slice-population=${population}`,
		];
		const sliceQuery = (through = 20) =>
			readIpfsSliceQuery(db, {
				after: kgTestNodeId(0),
				through: kgTestNodeId(through),
				revision: N,
			});

		async function expectRefusedWithoutChange(
			clock: ManualIpfsResolverClock,
			populations: number[],
			refusal: ResolveIpfsSliceRefusal
		) {
			for (const population of populations) {
				const cmd = commandProcess(clock, () => ({ status: 200 }));
				const nodesBefore = await allNodes(db);
				const docsBefore = await allDocuments(db);
				const dry = await run(db, clock, cmd, sliceArgs(population));
				expect(dry.exitCode).toBe(0);
				expect(dry.report.slice?.refusal).toBe(refusal);
				const { exitCode, report } = await run(db, clock, cmd, [...sliceArgs(population), '--yes']);
				expect(exitCode).toBe(1);
				expect(report.slice).toMatchObject({ refusal, gatePassed: false, candidatesAttempted: 0 });
				expect(report.stopReason).toBe(null);
				expect(cmd.transport.requests).toHaveLength(0);
				expect(cmd.claims).toHaveLength(0);
				expect(await allNodes(db)).toEqual(nodesBefore);
				expect(await allDocuments(db)).toEqual(docsBefore);
			}
		}

		test('parsing delayed on 15 of 20: --expect-due=20 and the slice run both refuse with no request', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(20, 'delayed');
			const ids = docs.map((_, i) => kgTestNodeId(i + 1));
			await insertKgTestNodes(
				db,
				docs.map((doc, i) => ({ id: ids[i] as string, data: `ipfs://${doc.cid}` }))
			);
			await parser(db, clock)(ids.slice(0, 5));
			// The other 15 are held in parse under a live lease.
			await db
				.update(nodes)
				.set({
					parseStatus: 'processing',
					parseLeaseExpiresAt: new Date(Date.now() + 10 * MINUTE),
				})
				.where(inArray(nodes.id, ids.slice(5)));
			expect(await sliceQuery()).toMatchObject({ unparsed: 15 });

			const cmd = commandProcess(clock, serve(docs));
			const nodesBefore = await allNodes(db);
			const docsBefore = await allDocuments(db);
			const expectDue = await run(db, clock, cmd, ['--yes', '--expect-due=20']);
			expect(expectDue.exitCode).toBe(1);
			expect(expectDue.report).toMatchObject({ dueAtStart: 5, expectedDue: 20, attempted: 0 });
			expect(cmd.transport.requests).toHaveLength(0);
			expect(await allNodes(db)).toEqual(nodesBefore);
			expect(await allDocuments(db)).toEqual(docsBefore);
			await expectRefusedWithoutChange(clock, [20], 'not_ready');
		}, 30_000);

		test('15 failed and 5 completed with rows: unparsed 15, failed 15; refused under both populations', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(20, 'failed');
			await seedParsedAtoms(db, clock, docs.slice(15), 16);
			await insertKgTestNodes(
				db,
				docs.slice(0, 15).map((doc, i) => ({
					id: kgTestNodeId(i + 1),
					data: `ipfs://${doc.cid}`,
					parseStatus: 'failed' as const,
					parseAttempts: 3,
					parseError: { message: 'parser fault' },
				}))
			);
			expect(await sliceQuery()).toMatchObject({
				unparsed: 15,
				failed: 15,
				distinctCids: 5,
				cidRows: 5,
			});
			await expectRefusedWithoutChange(clock, [5, 20], 'not_ready');
		}, 30_000);

		for (const variant of ['previous shape', 'revision N-1'] as const) {
			test(`19 current and one ${variant}: unparsed 1, stale 1; refused; ready after requeue and re-parse`, async () => {
				const clock = new ManualIpfsResolverClock(START);
				const docs = blocks(20, `old-${variant}`);
				const ids = await seedParsedAtoms(db, clock, docs, 1);
				const old = ids[7] as string;
				const cid = docs[7]!.cid;
				if (variant === 'previous shape') {
					await db.execute(sql`DELETE FROM kg.ipfs_documents WHERE cid = ${cid}`);
					await db
						.update(nodes)
						.set({
							parseResult: {
								kind: 'ipfs',
								normalized: `ipfs://${cid}`,
								identifiers: { cid },
								hints: { gatewayUrl: `https://gateway.example/ipfs/${cid}` },
							},
						})
						.where(eq(nodes.id, old));
				} else {
					await db.execute(
						sql`UPDATE kg.nodes SET parse_result = jsonb_set(parse_result, '{revision}', ${String(N - 1)}::jsonb) WHERE id = ${old}`
					);
				}
				const expected = variant === 'previous shape' ? 19 : 20;
				expect(await sliceQuery()).toMatchObject({
					unparsed: 1,
					stale: 1,
					distinctCids: expected,
					cidRows: expected,
				});
				await expectRefusedWithoutChange(clock, [19, 20], 'not_ready');

				await requeueNodeProcessingStage(db, {
					stage: 'parse',
					nodeId: old,
					reason: 'stale_parse_revision',
					cascadeDownstream: true,
				});
				await parser(db, clock)([old]);
				expect(await sliceQuery()).toMatchObject({ unparsed: 0, distinctCids: 20, cidRows: 20 });
			}, 30_000);
		}

		test('another process holds live claims on 8 slice rows: refused with live_claim, nothing attempted', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(20, 'claimed');
			await seedParsedAtoms(db, clock, docs, 1);
			// A second loop instance's claim, on its own connection.
			const held = await claimDueIpfsDocuments(second.db, {
				now: new Date(clock.now()),
				leaseMs: LEASE_MS,
				batchSize: 8,
				candidateCids: docs.slice(0, 8).map((doc) => doc.cid),
			});
			expect(held.rows).toHaveLength(8);
			await expectRefusedWithoutChange(clock, [20], 'live_claim');
		}, 30_000);

		/**
		 * The two-run retry: 15 of 20 resolve, then the other 5 after
		 * `--retry-deferred`; a third run has no candidate. Returns both slice
		 * reports and the CIDs the gateway was asked for.
		 */
		async function retryScenario(withUnrelated: boolean) {
			await db.execute(sql`DELETE FROM kg.ipfs_documents`);
			await db.execute(sql`DELETE FROM kg.nodes`);
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(20, 'retry-slice');
			const unrelated = blocks(30, 'retry-unrelated');
			await seedParsedAtoms(db, clock, docs, 1);
			if (withUnrelated)
				await seedDue(
					db,
					unrelated.map((doc) => doc.cid),
					clock.now()
				);
			const unrelatedBefore = withUnrelated
				? (await allDocuments(db)).filter((row) => unrelated.some((doc) => doc.cid === row.cid))
				: [];
			const timesOut = new Set(docs.slice(3, 8).map((doc) => doc.cid));
			let phase: 'first' | 'second' = 'first';
			const env = {
				WORKERS_IPFS_GATEWAY_RPS: '2',
				WORKERS_PARSE_IPFS_REQUEST_TIMEOUT_MS: '2000',
			};
			const cmd = commandProcess(
				clock,
				({ cid }) =>
					phase === 'first' && timesOut.has(cid)
						? { status: 200, timeout: true }
						: serve(docs, 300)({ cid }),
				env
			);
			expect(cmd.pool.batchSize).toBe(50);
			expect(await sliceQuery()).toMatchObject({ unparsed: 0, distinctCids: 20, cidRows: 20 });

			const first = await run(db, clock, cmd, [...sliceArgs(20), '--yes']);
			expect(first.exitCode).toBe(0);
			expect(first.report.expectedDue).toBe(20);
			expect(first.report.slice).toMatchObject({
				resolvedBefore: 0,
				candidateCount: 20,
				candidatesAttempted: 20,
				resolvedAfter: 15,
				coverageMet: false,
				gatePassed: false,
			});
			const firstRequests = cmd.transport.requests.map((request) => request.cid);

			const retry = await run(db, clock, cmd, ['--retry-deferred', '--yes']);
			expect(retry.report.retried.deferred).toBe(5);
			const requeued = await pendingParseIds(db);
			expect(requeued).toHaveLength(15);
			await parser(db, clock)(requeued);
			phase = 'second';
			const before = cmd.transport.requests.length;
			const secondRun = await run(db, clock, cmd, [...sliceArgs(20), '--yes']);
			expect(secondRun.exitCode).toBe(0);
			expect(secondRun.report.expectedDue).toBe(5);
			expect(secondRun.report.slice).toMatchObject({
				resolvedBefore: 15,
				candidateCount: 5,
				candidatesAttempted: 5,
				resolvedAfter: 20,
				coverageMet: true,
				gatePassed: true,
			});
			const secondRequests = cmd.transport.requests.slice(before).map((request) => request.cid);
			expect(new Set(secondRequests)).toEqual(timesOut);
			await parser(db, clock)(await pendingParseIds(db));
			expect(await sliceQuery()).toMatchObject({ resolvedRows: 20, unparsed: 0 });

			const third = await run(db, clock, cmd, [...sliceArgs(20), '--yes']);
			expect(third.exitCode).toBe(1);
			expect(third.report.slice).toMatchObject({
				candidateCount: 0,
				refusal: 'no_candidates',
				gatePassed: false,
				resolvedAfter: 20,
			});
			expect(cmd.transport.requests.length).toBe(before + secondRequests.length);

			const requested = new Set([...firstRequests, ...secondRequests]);
			for (const doc of unrelated) expect(requested.has(doc.cid)).toBe(false);
			if (withUnrelated) {
				const unrelatedAfter = (await allDocuments(db)).filter((row) =>
					unrelated.some((doc) => doc.cid === row.cid)
				);
				expect(unrelatedAfter).toEqual(unrelatedBefore);
			}
			return [first.report.slice, secondRun.report.slice, third.report.slice];
		}

		test('retry after partial resolution passes against the original population; unrelated due rows change nothing', async () => {
			const withRows = await retryScenario(true);
			const withoutRows = await retryScenario(false);
			expect(withRows).toEqual(withoutRows);
		}, 120_000);

		test('a hash mismatch on the first gateway: every CID resolved, exit 0, gate failed', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(20, 'mismatch');
			await seedParsedAtoms(db, clock, docs, 1);
			const cmd = commandProcess(
				clock,
				({ host, cid, index }) =>
					host === 'a.example' && index === 0
						? { status: 200, body: new TextEncoder().encode('tampered') }
						: serve(docs)({ cid }),
				{ WORKERS_IPFS_GATEWAYS: 'https://a.example,https://b.example' }
			);
			const { exitCode, report } = await run(db, clock, cmd, [...sliceArgs(20), '--yes']);
			expect(exitCode).toBe(0);
			expect(report.resolved).toBe(20);
			expect(report.outcomes.hash_mismatch).toBe(1);
			expect(report.slice).toMatchObject({
				resolvedAfter: 20,
				coverageMet: true,
				gatePassed: false,
			});
			expect((await allDocuments(db)).every((row) => row.status === 'resolved')).toBe(true);
		}, 30_000);

		test('shutdown while candidates are queued: released candidates are not attempted, exit 1', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(20, 'slice-stop');
			await seedParsedAtoms(db, clock, docs, 1);
			const cmd = commandProcess(clock, serve(docs, 3 * SECOND), { WORKERS_IPFS_GATEWAY_RPS: '2' });
			const stop = new AbortController();
			const lines: string[] = [];
			const running = runResolveIpfs(db, [...sliceArgs(20), '--yes'], {
				pool: cmd.pool,
				leaseMs: LEASE_MS,
				signal: stop.signal,
				actions: cmd.actions,
				write: (line) => lines.push(line),
				logger: silent,
			});
			const early = await runClockWhileIdle(clock, running, {
				idle: cmd.idle,
				untilMs: START + 5 * SECOND,
			});
			expect(early.settled).toBe(false);
			stop.abort();
			const done = await runClockWhileIdle(clock, running, { idle: cmd.idle });
			if (!done.settled) throw new Error('unsettled');
			const { exitCode, report } = done.value;
			expect(exitCode).toBe(1);
			expect(report.stopReason).toBe('shutdown');
			expect(report.released).toBeGreaterThan(0);
			expect(report.slice?.candidatesAttempted).toBe(20 - report.released - report.stale);
			expect(report.slice?.candidatesAttempted).toBeLessThan(20);
			expect(report.slice?.gatePassed).toBe(false);
			expect(await liveClaims(db, clock.now())).toEqual([]);
		}, 30_000);

		test('the three flags without --yes on a ready slice print the snapshot with no request and no write', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(20, 'snapshot');
			await seedParsedAtoms(db, clock, docs, 1);
			const cmd = commandProcess(clock, serve(docs));
			const nodesBefore = await allNodes(db);
			const docsBefore = await allDocuments(db);
			const { exitCode, report } = await run(db, clock, cmd, sliceArgs(20));
			expect(exitCode).toBe(0);
			expect(report.slice).toEqual({
				after: kgTestNodeId(0),
				through: kgTestNodeId(20),
				originalPopulation: 20,
				unparsed: 0,
				sliceCids: 20,
				cidRows: 20,
				liveClaims: 0,
				resolvedBefore: 0,
				candidateCount: 20,
				candidatesAttempted: 0,
				resolvedAfter: 0,
				coverageMet: false,
				gatePassed: false,
				refusal: null,
			});
			expect(report.wouldAttempt).toBe(20);
			expect(cmd.transport.requests).toHaveLength(0);
			expect(await allNodes(db)).toEqual(nodesBefore);
			expect(await allDocuments(db)).toEqual(docsBefore);
		}, 30_000);

		test('nodes outside the range and non-ipfs nodes inside it change no number of the query or the snapshot', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(10, 'range');
			await seedParsedAtoms(db, clock, docs, 1);
			const cmd = commandProcess(clock, serve(docs));
			const query = await sliceQuery(15);
			const snapshot = (await run(db, clock, cmd, sliceArgs(10, 15))).report.slice;
			await seedParsedAtoms(db, clock, blocks(3, 'range-outside'), 16);
			await insertKgTestNodes(db, [
				{ id: kgTestNodeId(12), data: 'https://example.com/thing', parseStatus: 'failed' as const },
				{ id: kgTestNodeId(13), data: 'plain text atom' },
				{ id: kgTestNodeId(14), data: ' ipfs://leading-space' },
			]);
			expect(await sliceQuery(15)).toEqual(query);
			expect((await run(db, clock, cmd, sliceArgs(10, 15))).report.slice).toEqual(snapshot);
		}, 30_000);

		test('an unrelated completed node with pending IPFS and a resolved row is left alone by the slice and requeued by a background tick', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(5, 'filtered');
			const sliceIds = await seedParsedAtoms(db, clock, docs, 1);
			const [unrelatedDoc] = blocks(1, 'filtered-unrelated');
			const [unrelated] = await seedParsedAtoms(db, clock, [unrelatedDoc!], 500);
			await db
				.update(nodes)
				.set({ classificationStatus: 'completed', enrichmentStatus: 'completed' })
				.where(eq(nodes.id, unrelated!));
			const claim = await claimDueIpfsDocuments(db, {
				now: new Date(clock.now()),
				leaseMs: LEASE_MS,
				batchSize: 1,
				candidateCids: [unrelatedDoc!.cid],
			});
			await storeResolvedIpfsDocument(db, {
				cid: unrelatedDoc!.cid,
				token: claim.token,
				now: new Date(clock.now()),
				block: unrelatedDoc!.block,
				sourceGateway: 'g.example',
			});
			const stageColumns = (row: Awaited<ReturnType<typeof nodeRow>>) => ({
				parseStatus: row.parseStatus,
				parseAttempts: row.parseAttempts,
				parseLeaseExpiresAt: row.parseLeaseExpiresAt,
				parseResult: row.parseResult,
				classificationStatus: row.classificationStatus,
				classificationAttempts: row.classificationAttempts,
				classificationLeaseExpiresAt: row.classificationLeaseExpiresAt,
				classificationResult: row.classificationResult,
				enrichmentStatus: row.enrichmentStatus,
				enrichmentAttempts: row.enrichmentAttempts,
				enrichmentLeaseExpiresAt: row.enrichmentLeaseExpiresAt,
				enrichmentError: row.enrichmentError,
				parseError: row.parseError,
				classificationError: row.classificationError,
				dataResolved: row.dataResolved,
				processingMeta: row.processingMeta,
			});
			const seeded = stageColumns(await nodeRow(db, unrelated!));
			expect(seeded.parseStatus).toBe('completed');
			expect((seeded.parseResult as { ipfs: { status: string } }).ipfs.status).toBe('pending');

			const cmd = commandProcess(clock, serve(docs));
			const { exitCode, report } = await run(db, clock, cmd, [...sliceArgs(5, 5), '--yes']);
			expect(exitCode).toBe(0);
			expect(report.resolved).toBe(5);
			expect(report.requeuedNodes).toBe(5);
			expect(stageColumns(await nodeRow(db, unrelated!))).toEqual(seeded);
			for (const id of sliceIds) expect((await nodeRow(db, id)).parseStatus).toBe('pending');

			const background = commandProcess(clock, serve([]), { WORKERS_IPFS_FETCH_ENABLED: 'false' });
			const tick = await runClockWhileIdle(
				clock,
				runKgIpfsResolveTick({
					predicateCursor: { afterId: null, throughId: null },
					db,
					actions: background.actions,
					database: breaker('tick-database'),
					logger: silent,
					config: background.config,
					pool: background.pool,
					signal: new AbortController().signal,
				}),
				{ idle: background.idle }
			);
			expect(tick.settled && tick.value.claimRan).toBe(false);
			expect(tick.settled && tick.value.requeue?.requeuedNodeIds).toEqual([unrelated as string]);
			const requeued = await nodeRow(db, unrelated!);
			expect(requeued).toMatchObject({
				parseStatus: 'pending',
				classificationStatus: 'pending',
				enrichmentStatus: 'pending',
			});
		}, 30_000);
	});

	test('AC-19 foreground clause with the real command: two loops and kg-resolve-ipfs --yes, every CID requested once', async () => {
		const clock = new ManualIpfsResolverClock(START);
		const docs = blocks(100, 'owned');
		await seedDue(
			db,
			docs.map((doc) => doc.cid)
		);
		const transport = createMockGatewayTransport(clock, serve(docs));
		const env = { ...BASE_ENV, WORKERS_IPFS_GATEWAY_RPS: '0.1' };
		let firstForegroundClaim: () => void = () => {};
		const foregroundClaimed = new Promise<void>((resolve) => {
			firstForegroundClaim = resolve;
		});
		const third = kg.connect();
		const foreground = commandProcess(clock, serve(docs), env, {
			...RESOLVE_IPFS_ACTIONS,
			claimDueIpfsDocuments: async (database, input) => {
				const claim = await RESOLVE_IPFS_ACTIONS.claimDueIpfsDocuments(database, input);
				firstForegroundClaim();
				return claim;
			},
		});
		// The foreground shares the one recording transport with the loops.
		const foregroundPool = createIpfsGatewayPool(foreground.config, {
			clock,
			fetchBytes: transport.fetchBytes,
		});
		const loop = (database: KgDb) => {
			const config = loadWorkerConfig(env);
			const tracked = trackActionsInFlight(KG_IPFS_RESOLVE_ACTIONS);
			return {
				idle: tracked.idle,
				input: {
					db: database,
					actions: tracked.actions,
					database: breaker('loop-database'),
					logger: silent,
					config,
					pool: createIpfsGatewayPool(config, { clock, fetchBytes: transport.fetchBytes }),
				},
			};
		};
		const a = loop(db);
		const b = loop(second.db);
		const stop = new AbortController();
		const lines: string[] = [];
		const command = runResolveIpfs(third.db, ['--yes', '--limit=20000'], {
			pool: foregroundPool,
			leaseMs: LEASE_MS,
			signal: new AbortController().signal,
			actions: foreground.actions,
			write: (line) => lines.push(line),
			logger: silent,
		});
		const idle = () => a.idle() && b.idle() && foreground.idle();
		await runClockWhileIdle(clock, foregroundClaimed, { idle });
		const all = Promise.all([
			runKgIpfsResolveLoop({ ...a.input, signal: stop.signal }),
			runKgIpfsResolveLoop({ ...b.input, signal: stop.signal }),
			command,
		]);
		await runClockWhileIdle(clock, all, { idle, untilMs: START + 15 * MINUTE });
		stop.abort();
		const settled = await runClockWhileIdle(clock, all, { idle });
		if (!settled.settled) throw new Error('unsettled');
		const result = settled.value[2];
		expect(result.report.stopReason).toBe('none_due');
		expect(result.report.resolved).toBeGreaterThan(0);
		const requested = transport.requests.map((request) => request.cid);
		expect(requested).toHaveLength(100);
		expect(new Set(requested).size).toBe(100);
		const rows = await allDocuments(db);
		expect(rows.every((row) => row.status === 'resolved')).toBe(true);
		expect(rows.every((row) => row.claimToken === null)).toBe(true);
	}, 120_000);
});
