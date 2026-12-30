/**
 * The resolve loop against Postgres, with the real KG actions. Row locks,
 * `SKIP LOCKED`, claim tokens and the requeue lock cannot be proven with a
 * fake. Skips when `DATABASE_KG_URL` is unset.
 *
 * Time: the cache actions and the gateway mock run on one injected clock,
 * which moves only while no tracked database call is in flight. The stage
 * actions (`requeueNodeProcessingStage`, the parse claims) keep their own
 * wall clock (FR-31), so lease cases set lease columns relative to real time.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { parseAtom } from '@0xintuition/atom-parser/parse';
import type { ParseOptions } from '@0xintuition/atom-parser/types';
import type { KgConnection, KgDb } from '@0xintuition/database-kg/client';
import { ipfsDocuments, nodes, predicates } from '@0xintuition/database-kg/schema';
import { eq, sql } from 'drizzle-orm';
import { createIpfsGatewayPool, ManualIpfsResolverClock } from '../../core/ipfs-resolver';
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
import { KG_IPFS_RESOLVE_ACTIONS, type KgIpfsResolveActions } from './actions';
import {
	type IpfsClaimResolveResult,
	runIpfsClaimResolveStep,
	runIpfsRequeueStep,
	runKgIpfsResolveLoop,
	runKgIpfsResolveTick,
} from './index';
import {
	createMockGatewayTransport,
	type MockGatewayAnswer,
	rawIpfsBlock,
	runClockWhileIdle,
	trackActionsInFlight,
} from './testing';

const describeWithKg = kgTestServerUrl() ? describe : describe.skip;

const START = 1_800_000_000_000;
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const LEASE_MS = 60_000;
const silent: Logger = { info() {}, warn() {}, error() {}, debug() {}, child: () => silent };

function capturingLogger() {
	const entries: { level: string; message: string; context: Record<string, unknown> }[] = [];
	const make = (base: Record<string, unknown>): Logger => {
		const emit = (level: string) => (message: string, context?: Record<string, unknown>) =>
			entries.push({ level, message, context: { ...base, ...context } });
		return {
			info: emit('info'),
			warn: emit('warn'),
			error: emit('error'),
			debug: emit('debug'),
			child: (context) => make({ ...base, ...context }),
		};
	};
	return { logger: make({}), entries };
}

const breaker = (name: string) =>
	new CircuitBreaker({ name, failureThreshold: 100, resetAfterMs: 1_000 });

/** One resolve-loop owner: its own connection, pool and tracked actions. */
function owner(
	db: KgDb,
	clock: ManualIpfsResolverClock,
	fetchBytes: ReturnType<typeof createMockGatewayTransport>['fetchBytes'],
	env: Record<string, string>,
	actions: KgIpfsResolveActions = KG_IPFS_RESOLVE_ACTIONS
) {
	const config = loadWorkerConfig({ WORKERS_ID: 'ipfs-resolve-pg', ...env });
	const pool = createIpfsGatewayPool(config, { clock, fetchBytes });
	const tracked = trackActionsInFlight(actions);
	const metrics = new WorkerMetrics();
	return {
		config,
		pool,
		metrics,
		idle: tracked.idle,
		input: {
			db,
			actions: tracked.actions,
			database: breaker('database'),
			logger: silent,
			metrics,
			config,
			pool,
		},
	};
}

async function documentRows(db: KgDb) {
	return db.select().from(ipfsDocuments).orderBy(ipfsDocuments.cid);
}

async function documentRow(db: KgDb, cid: string) {
	const [row] = await db.select().from(ipfsDocuments).where(eq(ipfsDocuments.cid, cid));
	return row;
}

async function nodeRow(db: KgDb, id: string) {
	const [row] = await db.select().from(nodes).where(eq(nodes.id, id));
	return row;
}

async function seedDue(db: KgDb, cids: readonly string[], now = START): Promise<void> {
	for (const cid of cids) {
		await db.execute(sql`
			INSERT INTO kg.ipfs_documents (cid, codec, status, next_attempt_at, created_at, updated_at)
			VALUES (${cid}, 'raw', 'pending', ${new Date(now).toISOString()}::timestamptz,
			        ${new Date(now).toISOString()}::timestamptz, ${new Date(now).toISOString()}::timestamptz)`);
	}
}

function serveBlocks(docs: readonly { cid: string; block: Uint8Array }[], latencyMs = 0) {
	const byCid = new Map(docs.map((doc) => [doc.cid, doc.block]));
	return ({ cid }: { cid: string }): MockGatewayAnswer => {
		const body = byCid.get(cid);
		return body ? { status: 200, body, latencyMs } : { status: 404, latencyMs };
	};
}

const blocks = (count: number, prefix: string) =>
	Array.from({ length: count }, (_, i) =>
		rawIpfsBlock({ '@type': 'Thing', name: `${prefix} ${i}` })
	);

/** The parse stage with the real actions on `db`, its cache writes on `clock`. */
function parseWorker(db: KgDb, clock: ManualIpfsResolverClock, env: Record<string, string> = {}) {
	const config = loadWorkerConfig({
		WORKERS_ID: 'ipfs-resolve-pg-parse',
		WORKERS_IPFS_GATEWAYS: 'https://g.example',
		...env,
	});
	const metrics = new WorkerMetrics();
	const circuits = { database: breaker('parse-database'), runtime: breaker('parse-runtime') };
	const captured: { input: string; options: ParseOptions }[] = [];
	const handle = createKgParseNodeHandler({
		db,
		config,
		logger: silent,
		metrics,
		circuits,
		now: () => new Date(clock.now()),
		parseAtom: (input, options) => {
			captured.push({ input, options });
			return parseAtom(input, options);
		},
	});
	return {
		metrics,
		circuits,
		captured,
		async parse(ids: readonly string[], concurrency = 8) {
			for (let i = 0; i < ids.length; i += concurrency) {
				await Promise.all(ids.slice(i, i + concurrency).map((id) => handle(id)));
			}
		},
	};
}

describeWithKg('resolve loop on Postgres', () => {
	let kg: KgTestDatabase;
	let db: KgDb;
	let second: KgConnection;
	let third: KgConnection;

	beforeAll(async () => {
		kg = await createKgTestDatabase();
		db = kg.connection.db;
		second = kg.connect();
		third = kg.connect();
	});
	afterAll(async () => {
		await kg?.drop();
	});
	beforeEach(async () => {
		await db.execute(sql`DELETE FROM kg.ipfs_documents`);
		await db.execute(sql`DELETE FROM kg.predicates`);
		await db.execute(sql`DELETE FROM kg.nodes`);
	});

	describe('claim ownership (AC-19)', () => {
		test('two loops and a foreground run, 100 due rows, one gateway at 0.1 rps each: every CID requested once and resolved', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(100, 'owned');
			await seedDue(
				db,
				docs.map((doc) => doc.cid)
			);
			const transport = createMockGatewayTransport(clock, serveBlocks(docs));
			const env = { WORKERS_IPFS_GATEWAYS: 'https://g.example', WORKERS_IPFS_GATEWAY_RPS: '0.1' };
			// The foreground run claims first, so all three owners hold rows at once.
			let firstForegroundClaim: () => void = () => {};
			const foregroundClaimed = new Promise<void>((resolve) => {
				firstForegroundClaim = resolve;
			});
			const c = owner(third.db, clock, transport.fetchBytes, env, {
				...KG_IPFS_RESOLVE_ACTIONS,
				claimDueIpfsDocuments: async (database, input) => {
					const claim = await KG_IPFS_RESOLVE_ACTIONS.claimDueIpfsDocuments(database, input);
					firstForegroundClaim();
					return claim;
				},
			});
			const a = owner(db, clock, transport.fetchBytes, env);
			const b = owner(second.db, clock, transport.fetchBytes, env);
			expect(a.pool.batchSize).toBe(50);

			const stop = new AbortController();
			const foregroundResults: IpfsClaimResolveResult[] = [];
			const foreground = (async () => {
				// The foreground command's loop: claim and resolve, then requeue,
				// until a claim returns no row (FR-16).
				while (!stop.signal.aborted) {
					const step = await runIpfsClaimResolveStep({
						...c.input,
						leaseMs: LEASE_MS,
						batchSize: c.pool.batchSize,
						signal: stop.signal,
					});
					foregroundResults.push(step);
					await runIpfsRequeueStep({ ...c.input, limit: c.pool.requeueLimit, signal: stop.signal });
					if (step.claimed.length === 0) {
						return;
					}
				}
			})();
			const idle = () => a.idle() && b.idle() && c.idle();
			await runClockWhileIdle(clock, foregroundClaimed, { idle });
			const loops = [
				runKgIpfsResolveLoop({ ...a.input, signal: stop.signal }),
				runKgIpfsResolveLoop({ ...b.input, signal: stop.signal }),
				foreground,
			];
			const all = Promise.all(loops);
			// Past ten minutes. Each pool's gateway sends one request per 10 s, so
			// a batch of 50 dispatches 3 or 4 rows in its 30 s wait and releases
			// the rest. The foreground stops at its first empty claim (FR-16), so
			// two loops at 0.1 rps carry most of the 100 rows: about 500 s of
			// dispatch plus the intervals after short claims. 15 minutes covers it.
			await runClockWhileIdle(clock, all, { idle, untilMs: START + 15 * MINUTE });
			stop.abort();
			await runClockWhileIdle(clock, all, { idle });

			const requested = transport.requests.map((request) => request.cid);
			expect(requested.length).toBe(100);
			expect(new Set(requested).size).toBe(100);
			const rows = await documentRows(db);
			expect(rows.every((row) => row.status === 'resolved')).toBe(true);
			expect(rows.every((row) => row.claimToken === null)).toBe(true);
			// Every owner did some of the work.
			expect(foregroundResults.some((step) => step.counts.resolved > 0)).toBe(true);
			for (const loopOwner of [a, b]) {
				expect(loopOwner.metrics.renderPrometheus()).toMatch(
					/atom_workers_ipfs_documents_total\{outcome="resolved"\} [1-9]/
				);
			}
		}, 120_000);

		test('an owner that stops renewing loses its rows to the next owner after the lease; its late writes are stale', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(10, 'stalled');
			await seedDue(
				db,
				docs.map((doc) => doc.cid)
			);
			const slow = createMockGatewayTransport(clock, serveBlocks(docs, 90 * SECOND));
			const fast = createMockGatewayTransport(clock, serveBlocks(docs));
			const stalled = owner(db, clock, slow.fetchBytes, {
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://slow.example',
				WORKERS_IPFS_GATEWAYS: '',
			});
			const successor = owner(second.db, clock, fast.fetchBytes, {
				WORKERS_IPFS_GATEWAYS: 'https://fast.example',
				WORKERS_IPFS_GATEWAY_RPS: '50',
			});
			const stalledStep = runIpfsClaimResolveStep({
				...stalled.input,
				leaseMs: LEASE_MS,
				batchSize: 50,
				signal: new AbortController().signal,
				// Never renews within the run, as a stalled process.
				renewEveryMs: 24 * 3_600 * SECOND,
			});
			const idle = () => stalled.idle() && successor.idle();
			await runClockWhileIdle(clock, stalledStep, { idle, untilMs: START + LEASE_MS + 1 });
			expect((await documentRows(db)).every((row) => row.claimToken !== null)).toBe(true);

			const tick = await runClockWhileIdle(
				clock,
				runKgIpfsResolveTick({
					predicateCursor: { afterId: null, throughId: null },
					...successor.input,
					signal: new AbortController().signal,
				}),
				{ idle }
			);
			expect(tick.settled && tick.value.resolve?.counts.resolved).toBe(10);
			const afterSuccessor = await documentRows(db);

			const late = await runClockWhileIdle(clock, stalledStep, { idle });
			expect(late.settled && late.value.counts.stale).toBe(10);
			expect(late.settled && late.value.attempted).toBe(0);
			expect(stalled.metrics.renderPrometheus()).toContain(
				'atom_workers_ipfs_documents_total{outcome="stale"} 10'
			);
			// The rows keep what the second owner wrote.
			expect(await documentRows(db)).toEqual(afterSuccessor);
			expect(afterSuccessor.every((row) => row.sourceGateway === 'fast.example')).toBe(true);
		}, 60_000);

		test('shutdown with rows queued and in flight: requests aborted, nothing counted or deferred, no live claim left', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(30, 'shutdown');
			await seedDue(
				db,
				docs.map((doc) => doc.cid)
			);
			const transport = createMockGatewayTransport(clock, serveBlocks(docs, 20 * SECOND));
			const loopOwner = owner(db, clock, transport.fetchBytes, {
				WORKERS_IPFS_GATEWAYS: 'https://a.example,https://b.example',
			});
			const stop = new AbortController();
			const loop = runKgIpfsResolveLoop({ ...loopOwner.input, signal: stop.signal });
			await runClockWhileIdle(clock, loop, { idle: loopOwner.idle, untilMs: START + 5 * SECOND });
			const before = await documentRows(db);
			expect(before.filter((row) => row.claimToken !== null)).toHaveLength(30);
			expect(transport.inFlight.get('a.example')).toBeGreaterThan(0);
			stop.abort();
			await runClockWhileIdle(clock, loop, { idle: loopOwner.idle });

			const after = await documentRows(db);
			for (const row of after) {
				expect(row).toMatchObject({
					status: 'pending',
					attempts: 0,
					deferrals: 0,
					lastOutcome: null,
					claimToken: null,
					claimExpiresAt: null,
				});
			}
			expect(transport.inFlight.get('a.example')).toBe(0);
		}, 60_000);

		test('a claim that expired before shutdown is left as it is, and a second owner claims it at once', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(5, 'expired');
			await seedDue(
				db,
				docs.map((doc) => doc.cid)
			);
			const heldBack = docs[0]?.cid as string;
			const transport = createMockGatewayTransport(clock, serveBlocks(docs, 10 * 60 * SECOND));
			// Renewal skips one row, as a process stalled on it would, while
			// reporting it renewed so the owner keeps waiting on it.
			const skipping: KgIpfsResolveActions = {
				...KG_IPFS_RESOLVE_ACTIONS,
				renewIpfsDocumentClaims: async (database, input) => {
					const result = await KG_IPFS_RESOLVE_ACTIONS.renewIpfsDocumentClaims(database, {
						...input,
						cids: input.cids.filter((cid) => cid !== heldBack),
					});
					return {
						...result,
						renewed: input.cids.includes(heldBack)
							? [...result.renewed, heldBack].sort()
							: result.renewed,
					};
				},
			};
			const first = owner(
				db,
				clock,
				transport.fetchBytes,
				{
					WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://slow.example',
					WORKERS_IPFS_GATEWAYS: '',
				},
				skipping
			);
			const stop = new AbortController();
			const step = runIpfsClaimResolveStep({
				...first.input,
				leaseMs: LEASE_MS,
				batchSize: 50,
				signal: stop.signal,
			});
			await runClockWhileIdle(clock, step, {
				idle: first.idle,
				untilMs: START + LEASE_MS + 5 * SECOND,
			});
			const expired = await documentRow(db, heldBack);
			expect(expired?.claimToken).not.toBeNull();
			expect(expired?.claimExpiresAt?.getTime()).toBe(START + LEASE_MS);

			stop.abort();
			const result = await runClockWhileIdle(clock, step, { idle: first.idle });
			expect(
				result.settled && result.value.results.find((entry) => entry.cid === heldBack)
			).toMatchObject({ result: 'stale' });
			// Byte-identical, expired token included; the other rows were released.
			expect(await documentRow(db, heldBack)).toEqual(expired);
			const others = (await documentRows(db)).filter((row) => row.cid !== heldBack);
			expect(others.every((row) => row.claimToken === null)).toBe(true);

			const claim = await KG_IPFS_RESOLVE_ACTIONS.claimDueIpfsDocuments(second.db, {
				now: new Date(clock.now()),
				leaseMs: LEASE_MS,
				batchSize: 50,
				candidateCids: [heldBack],
			});
			expect(claim.rows.map((row) => row.cid)).toEqual([heldBack]);
		}, 60_000);
	});

	describe('parse, resolve, requeue, parse (AC-20, AC-22)', () => {
		test('AC-22: with remote fetch off, an uncached atom records pending, a tick resolves and requeues it, its next parse is resolved', async () => {
			const recorded: string[] = [];
			const server = Bun.serve({
				port: 0,
				hostname: '127.0.0.1',
				fetch(request) {
					recorded.push(new URL(request.url).pathname);
					return Response.json({ '@context': 'https://schema.org', name: 'Remote' });
				},
			});
			try {
				const clock = new ManualIpfsResolverClock(START);
				const doc = rawIpfsBlock({
					'@context': 'https://schema.org',
					'@type': 'Thing',
					name: ' Ada ',
				});
				const ipfsNode = kgTestNodeId(1);
				const urlNode = kgTestNodeId(2);
				await insertKgTestNodes(db, [
					{ id: ipfsNode, data: `ipfs://${doc.cid}` },
					{ id: urlNode, data: `http://127.0.0.1:${server.port}/atom` },
				]);
				const parseEnv = {
					WORKERS_PARSE_REMOTE_FETCH: 'false',
					WORKERS_PARSE_ALLOW_HTTP: 'true',
					WORKERS_PARSE_ALLOW_PRIVATE_NETWORKS: 'true',
				};
				const parser = parseWorker(db, clock, parseEnv);
				await parser.parse([ipfsNode, urlNode]);

				const parsed = await nodeRow(db, ipfsNode);
				expect(parsed?.parseStatus).toBe('completed');
				expect(parsed?.rawType).toBe('ipfs_uri');
				expect((parsed?.parseResult as { ipfs?: { status: string } }).ipfs?.status).toBe('pending');
				expect(await documentRow(db, doc.cid)).toMatchObject({ status: 'pending', codec: 'raw' });
				expect(
					parser.captured.find((entry) => entry.input.startsWith('http'))?.options.remoteFetch
				).toBe(false);

				const transport = createMockGatewayTransport(clock, serveBlocks([doc]));
				const loopOwner = owner(db, clock, transport.fetchBytes, {
					WORKERS_IPFS_GATEWAYS: 'https://g.example',
				});
				const tick = await runClockWhileIdle(
					clock,
					runKgIpfsResolveTick({
						predicateCursor: { afterId: null, throughId: null },
						...loopOwner.input,
						signal: new AbortController().signal,
					}),
					{ idle: loopOwner.idle }
				);
				expect(tick.settled && tick.value.resolve?.counts.resolved).toBe(1);
				expect(tick.settled && tick.value.requeue?.requeuedNodeIds).toEqual([ipfsNode]);
				const requeued = await nodeRow(db, ipfsNode);
				expect(requeued).toMatchObject({
					parseStatus: 'pending',
					classificationStatus: 'pending',
					enrichmentStatus: 'pending',
				});
				expect((requeued?.processingMeta as Record<string, unknown>).parseRequeueReason).toBe(
					'ipfs_document_resolved'
				);

				await parser.parse([ipfsNode]);
				const reparsed = await nodeRow(db, ipfsNode);
				expect((reparsed?.parseResult as { ipfs?: { status: string } }).ipfs?.status).toBe(
					'resolved'
				);
				expect((reparsed?.dataResolved as { name?: string }).name).toBe('Ada');
				expect(transport.requests).toHaveLength(1);
				expect(recorded).toEqual([]);
			} finally {
				server.stop(true);
			}
		}, 60_000);

		test('AC-22: with both switches off the parse and resolve loops make no request', async () => {
			const recorded: string[] = [];
			const server = Bun.serve({
				port: 0,
				hostname: '127.0.0.1',
				fetch(request) {
					recorded.push(new URL(request.url).pathname);
					return Response.json({});
				},
			});
			try {
				const clock = new ManualIpfsResolverClock(START);
				const cached = rawIpfsBlock({ '@context': 'https://schema.org', name: 'Cached' });
				const uncached = rawIpfsBlock({ '@context': 'https://schema.org', name: 'Uncached' });
				await insertKgTestNodes(db, [
					{ id: kgTestNodeId(1), data: `ipfs://${cached.cid}` },
					{ id: kgTestNodeId(2), data: `ipfs://${uncached.cid}` },
					{ id: kgTestNodeId(3), data: `http://127.0.0.1:${server.port}/atom` },
				]);
				await db.insert(ipfsDocuments).values({
					cid: cached.cid,
					codec: 'raw',
					status: 'resolved',
					block: cached.block,
					byteLength: cached.block.byteLength,
					sourceGateway: 'g.example',
					fetchedAt: new Date(START),
					nextAttemptAt: new Date(START),
				});
				const env = {
					WORKERS_PARSE_REMOTE_FETCH: 'false',
					WORKERS_IPFS_FETCH_ENABLED: 'false',
					WORKERS_PARSE_ALLOW_HTTP: 'true',
					WORKERS_PARSE_ALLOW_PRIVATE_NETWORKS: 'true',
				};
				const parser = parseWorker(db, clock, env);
				await parser.parse([kgTestNodeId(1), kgTestNodeId(2), kgTestNodeId(3)]);
				const transport = createMockGatewayTransport(clock, serveBlocks([cached, uncached]));
				const loopOwner = owner(db, clock, transport.fetchBytes, {
					...env,
					WORKERS_IPFS_GATEWAYS: 'https://g.example',
				});
				const tick = await runClockWhileIdle(
					clock,
					runKgIpfsResolveTick({
						predicateCursor: { afterId: null, throughId: null },
						...loopOwner.input,
						signal: new AbortController().signal,
					}),
					{ idle: loopOwner.idle }
				);
				expect(tick.settled && tick.value.claimRan).toBe(false);
				const hit = await nodeRow(db, kgTestNodeId(1));
				expect((hit?.parseResult as { ipfs?: { status: string } }).ipfs?.status).toBe('resolved');
				expect((hit?.dataResolved as { name?: string }).name).toBe('Cached');
				const miss = await nodeRow(db, kgTestNodeId(2));
				expect((miss?.parseResult as { ipfs?: { status: string } }).ipfs?.status).toBe('pending');
				expect(transport.requests).toHaveLength(0);
				expect(recorded).toEqual([]);
				expect((await nodeRow(db, kgTestNodeId(3)))?.parseStatus).toBe('completed');
			} finally {
				server.stop(true);
			}
		}, 60_000);

		test('AC-20: a live classification lease skips the node on that tick, a later tick requeues it', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const doc = rawIpfsBlock({ '@context': 'https://schema.org', name: 'Leased' });
			const id = kgTestNodeId(1);
			await insertKgTestNodes(db, [{ id, data: `ipfs://${doc.cid}` }]);
			const parser = parseWorker(db, clock);
			await parser.parse([id]);
			await db
				.update(ipfsDocuments)
				.set({
					status: 'resolved',
					block: doc.block,
					byteLength: doc.block.byteLength,
					sourceGateway: 'g.example',
					fetchedAt: new Date(START),
				})
				.where(eq(ipfsDocuments.cid, doc.cid));
			// The classification worker holds a live lease (wall clock: the stage
			// actions keep their own clock).
			await db
				.update(nodes)
				.set({
					classificationStatus: 'processing',
					classificationLeaseExpiresAt: new Date(Date.now() + 10 * MINUTE),
				})
				.where(eq(nodes.id, id));
			const loopOwner = owner(
				db,
				clock,
				createMockGatewayTransport(clock, () => ({ status: 404 })).fetchBytes,
				{
					WORKERS_IPFS_FETCH_ENABLED: 'false',
				}
			);
			const tick = () =>
				runClockWhileIdle(
					clock,
					runKgIpfsResolveTick({
						predicateCursor: { afterId: null, throughId: null },
						...loopOwner.input,
						signal: new AbortController().signal,
					}),
					{
						idle: loopOwner.idle,
					}
				);
			const first = await tick();
			expect(first.settled && first.value.requeue).toMatchObject({
				selected: 1,
				skippedLeased: 1,
				requeuedNodeIds: [],
			});
			expect((await nodeRow(db, id))?.parseStatus).toBe('completed');

			await db
				.update(nodes)
				.set({ classificationLeaseExpiresAt: new Date(Date.now() - MINUTE) })
				.where(eq(nodes.id, id));
			const later = await tick();
			expect(later.settled && later.value.requeue?.requeuedNodeIds).toEqual([id]);
			await parser.parse([id]);
			expect(
				((await nodeRow(db, id))?.parseResult as { ipfs?: { status: string } }).ipfs?.status
			).toBe('resolved');
		}, 60_000);

		test('AC-20: a row turned unavailable gives a next parse that records unavailable with the row outcome', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const doc = rawIpfsBlock({ '@context': 'https://schema.org', name: 'Gone' });
			const id = kgTestNodeId(1);
			await insertKgTestNodes(db, [{ id, data: `ipfs://${doc.cid}` }]);
			const parser = parseWorker(db, clock);
			await parser.parse([id]);
			await db
				.update(ipfsDocuments)
				.set({ status: 'unavailable', attempts: 8, lastOutcome: 'not_found' })
				.where(eq(ipfsDocuments.cid, doc.cid));
			const loopOwner = owner(
				db,
				clock,
				createMockGatewayTransport(clock, () => ({ status: 404 })).fetchBytes,
				{
					WORKERS_IPFS_FETCH_ENABLED: 'false',
				}
			);
			const tick = await runClockWhileIdle(
				clock,
				runKgIpfsResolveTick({
					predicateCursor: { afterId: null, throughId: null },
					...loopOwner.input,
					signal: new AbortController().signal,
				}),
				{ idle: loopOwner.idle }
			);
			expect(tick.settled && tick.value.requeue?.requeuedNodeIds).toEqual([id]);
			expect(
				((await nodeRow(db, id))?.processingMeta as Record<string, unknown>).parseRequeueReason
			).toBe('ipfs_document_unavailable');
			await parser.parse([id]);
			expect(((await nodeRow(db, id))?.parseResult as { ipfs?: unknown }).ipfs).toEqual({
				status: 'unavailable',
				cid: doc.cid,
				reason: 'not_found',
			});
		}, 60_000);
	});

	describe('outage (AC-18)', () => {
		test('1,000 IPFS atoms and 200 plain-text atoms, every gateway answering 429 for ten ticks, then recovering', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const docs = blocks(1_000, 'outage');
			const ipfsIds = docs.map((_, i) => kgTestNodeId(i + 1));
			const textIds = Array.from({ length: 200 }, (_, i) => kgTestNodeId(10_000 + i));
			await insertKgTestNodes(db, [
				...docs.map((doc, i) => ({ id: ipfsIds[i] as string, data: `ipfs://${doc.cid}` })),
				...textIds.map((id, i) => ({ id, data: `plain text atom ${i}` })),
			]);
			const parser = parseWorker(db, clock, {
				WORKERS_IPFS_GATEWAYS: 'https://a.example,https://b.example',
			});
			await parser.parse([...ipfsIds, ...textIds], 16);

			let limited = true;
			const serve = serveBlocks(docs);
			const transport = createMockGatewayTransport(clock, (request) =>
				limited ? { status: 429 } : serve(request)
			);
			const loopOwner = owner(db, clock, transport.fetchBytes, {
				WORKERS_IPFS_GATEWAYS: 'https://a.example,https://b.example',
			});
			const runLoop = async (until: (ticks: number) => Promise<boolean> | boolean) => {
				const stop = new AbortController();
				let ticks = 0;
				const loop = runKgIpfsResolveLoop({
					...loopOwner.input,
					signal: stop.signal,
					onTick: () => {
						ticks += 1;
					},
				});
				const done = (async () => {
					while (!(await until(ticks))) await Bun.sleep(5);
				})();
				await runClockWhileIdle(clock, Promise.race([loop, done]), { idle: loopOwner.idle });
				stop.abort();
				await runClockWhileIdle(clock, loop, { idle: loopOwner.idle });
			};

			// Ten ticks with every gateway answering 429.
			await runLoop((ticks) => ticks >= 10);
			expect(transport.requests.length).toBeGreaterThan(0);
			const during = await db.select().from(nodes);
			expect(during.filter((row) => row.parseStatus === 'failed')).toHaveLength(0);
			expect(
				during.every((row) => row.parseStatus === 'completed' && row.parseAttempts === 1)
			).toBe(true);
			expect(parser.metrics.renderPrometheus()).not.toContain('atom_workers_dead_letter_total{');
			expect(parser.circuits.runtime.snapshot().state).toBe('closed');
			expect(textIds.every((id) => during.some((row) => row.id === id))).toBe(true);
			expect(
				(await documentRows(db)).every((row) => row.status === 'pending' && row.attempts === 0)
			).toBe(true);

			// Recovery: the gateways serve; run until every row is resolved and a
			// last requeue step has run after the final batch.
			limited = false;
			let resolvedAtTick: number | undefined;
			await runLoop(async (ticks) => {
				if (resolvedAtTick === undefined) {
					const [left] = await db.execute<{ n: number }>(sql`
						SELECT count(*)::int AS n FROM kg.ipfs_documents WHERE status <> 'resolved'`);
					if (Number(left?.n) === 0) resolvedAtTick = ticks;
					return false;
				}
				return ticks > resolvedAtTick;
			});
			expect((await documentRows(db)).every((row) => row.attempts === 0)).toBe(true);
			const requeued = await db.select().from(nodes);
			expect(
				requeued
					.filter((row) => ipfsIds.includes(row.id))
					.every((row) => row.parseStatus === 'pending')
			).toBe(true);
			expect(
				requeued
					.filter((row) => textIds.includes(row.id))
					.every((row) => row.parseStatus === 'completed')
			).toBe(true);
			await parser.parse(ipfsIds, 16);
			const reparsed = await db
				.select()
				.from(nodes)
				.where(sql`${nodes.id} = ANY (${sql.param(ipfsIds)}::text[])`);
			expect(reparsed).toHaveLength(1_000);
			expect(
				reparsed.every(
					(row) => (row.parseResult as { ipfs?: { status: string } }).ipfs?.status === 'resolved'
				)
			).toBe(true);
		}, 300_000);
	});

	describe('predicate step (AC-32)', () => {
		const HAS_TYPE = `0xa632a94306ab1d56${'1'.repeat(48)}`;
		const EDITED = `0x${'2'.repeat(64)}`;
		const SEEDED = 'pred_has_tag';
		const LATE = `0x${'6'.repeat(64)}`;

		test('a tick refines the lazy row only, logs it once and leaves every other row identical', async () => {
			const clock = new ManualIpfsResolverClock(START);
			const { TRUSTED_IN_THE_CONTEXT_OF_STACK_PREDICATE_IPFS_ATOM_ID: BASELINE_LAZY } =
				await import('../../../../../packages/database-kg/src/seeds/predicates');
			await insertKgTestNodes(db, [
				{ id: HAS_TYPE, dataResolved: { name: 'has type' } },
				{ id: EDITED, dataResolved: { name: 'edited' } },
				{ id: BASELINE_LAZY, dataResolved: { name: 'trusted in the context of' } },
				// Parsed before its predicate row exists.
				{ id: LATE, dataResolved: { name: 'Late Predicate' } },
			]);
			const project = (id: string) =>
				db.execute(sql`
					INSERT INTO kg.predicates (id, slug, label) VALUES (${id}, ${id}, ${id})
					ON CONFLICT (id) DO NOTHING`);
			for (const id of [HAS_TYPE, EDITED, BASELINE_LAZY]) {
				await project(id);
			}
			await db.update(predicates).set({ label: 'Edited by hand' }).where(eq(predicates.id, EDITED));
			await db.insert(predicates).values({ id: SEEDED, slug: 'has-tag', label: 'has tag' });

			const { logger, entries } = capturingLogger();
			const loopOwner = owner(
				db,
				clock,
				createMockGatewayTransport(clock, () => ({ status: 404 })).fetchBytes,
				{
					WORKERS_IPFS_FETCH_ENABLED: 'false',
				}
			);
			const tick = () =>
				runClockWhileIdle(
					clock,
					runKgIpfsResolveTick({
						predicateCursor: { afterId: null, throughId: null },
						...loopOwner.input,
						logger,
						signal: new AbortController().signal,
					}),
					{ idle: loopOwner.idle }
				);
			const table = () => db.select().from(predicates).orderBy(predicates.id);

			const before = await table();
			const tickStart = new Date();
			await tick();
			const after = await table();
			expect(after).toHaveLength(before.length);
			for (const [index, row] of before.entries()) {
				const changed = after[index];
				if (row.id !== HAS_TYPE) {
					expect(changed).toEqual(row);
					continue;
				}
				expect(changed).toEqual({
					...row,
					label: 'has type',
					slug: 'has-type-a632a94306ab1d56',
					updatedAt: changed?.updatedAt as Date,
				});
				expect(changed?.updatedAt.getTime()).toBeGreaterThanOrEqual(tickStart.getTime() - 1_000);
			}
			const refinedLogs = entries.filter((entry) => entry.message === 'kg predicate refined');
			expect(refinedLogs).toHaveLength(1);
			expect(refinedLogs[0]).toMatchObject({
				level: 'info',
				context: { predicateId: HAS_TYPE, label: 'has type', slug: 'has-type-a632a94306ab1d56' },
			});

			// The predicate row appears after its atom was parsed: refined on the next tick.
			await project(LATE);
			await tick();
			expect((await db.select().from(predicates).where(eq(predicates.id, LATE)))[0]).toMatchObject({
				label: 'Late Predicate',
				slug: `late-predicate-${LATE.slice(2, 18)}`,
			});

			// The projection replays the triple: the refined rows stay as they are.
			const refined = await table();
			await project(HAS_TYPE);
			await project(LATE);
			await tick();
			expect(await table()).toEqual(refined);
			expect(entries.filter((entry) => entry.message === 'kg predicate refined')).toHaveLength(2);
		}, 60_000);
	});
});
