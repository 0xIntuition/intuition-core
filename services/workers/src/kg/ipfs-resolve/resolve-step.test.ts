import { describe, expect, test } from 'bun:test';
import { createIpfsGatewayPool, ManualIpfsResolverClock } from '../../core/ipfs-resolver';
import { verifyIpfsBlock } from '../../core/ipfs-verify';
import { CircuitBreaker } from '../../shared/circuit-breaker';
import { loadWorkerConfig } from '../../shared/config';
import type { Logger } from '../../shared/logger';
import { WorkerMetrics } from '../../shared/metrics';
import type { KgIpfsResolveActions } from './actions';
import { runIpfsClaimResolveStep } from './resolve-step';
import {
	createInMemoryIpfsResolveKg,
	createMockGatewayTransport,
	type MockGatewayAnswer,
	rawIpfsBlock,
} from './testing';

const START = 1_800_000_000_000;
const LEASE_MS = 60_000;

function capturingLogger() {
	const entries: { level: string; message: string; context?: Record<string, unknown> }[] = [];
	const make = (base: Record<string, unknown>): Logger => ({
		info: (message, context) =>
			entries.push({ level: 'info', message, context: { ...base, ...context } }),
		warn: (message, context) =>
			entries.push({ level: 'warn', message, context: { ...base, ...context } }),
		error: (message, context) =>
			entries.push({ level: 'error', message, context: { ...base, ...context } }),
		debug: (message, context) =>
			entries.push({ level: 'debug', message, context: { ...base, ...context } }),
		child: (context) => make({ ...base, ...context }),
	});
	return { logger: make({}), entries };
}

function database() {
	return new CircuitBreaker({ name: 'database', failureThreshold: 100, resetAfterMs: 1_000 });
}

function setup(
	handler: (request: { host: string; cid: string; index: number }) => MockGatewayAnswer,
	env: Record<string, string> = {}
) {
	const clock = new ManualIpfsResolverClock(START);
	const transport = createMockGatewayTransport(clock, handler);
	const config = loadWorkerConfig({
		WORKERS_ID: 'resolve-step-test',
		WORKERS_IPFS_GATEWAYS: 'https://a.example,https://b.example',
		...env,
	});
	const pool = createIpfsGatewayPool(config, { clock, fetchBytes: transport.fetchBytes });
	const kg = createInMemoryIpfsResolveKg({ now: () => clock.now() });
	const metrics = new WorkerMetrics();
	const { logger, entries } = capturingLogger();
	return { clock, transport, pool, kg, metrics, logger, entries, config };
}

const blocks = (count: number, prefix = 'doc') =>
	Array.from({ length: count }, (_, i) =>
		rawIpfsBlock({ '@type': 'Thing', name: `${prefix} ${i}` })
	);

function serve(byCid: Map<string, Uint8Array>, extra: Partial<MockGatewayAnswer> = {}) {
	return ({ cid }: { cid: string }): MockGatewayAnswer => {
		const body = byCid.get(cid);
		return body ? { status: 200, body, ...extra } : { status: 404 };
	};
}

function metricValue(metrics: WorkerMetrics, prefix: string): number {
	const line = metrics
		.renderPrometheus()
		.split('\n')
		.find((entry) => entry.startsWith(prefix));
	return line ? Number(line.split(' ').at(-1)) : 0;
}

describe('claim and resolve step', () => {
	test('the helper blocks verify against their CIDs', () => {
		const [doc] = blocks(1);
		expect(verifyIpfsBlock(doc?.cid as string, doc?.block as Uint8Array).verified).toBe(true);
	});

	test('writes each FR-13 result with the claim token and clears the claim', async () => {
		const docs = blocks(4);
		const [good, missing, deferredDoc, unavailableDoc] = docs as [
			(typeof docs)[0],
			(typeof docs)[0],
			(typeof docs)[0],
			(typeof docs)[0],
		];
		const ctx = setup(({ host, cid }) => {
			if (cid === good.cid) return { status: 200, body: good.block };
			if (cid === deferredDoc.cid) return host === 'a.example' ? { status: 503 } : { status: 404 };
			return { status: 404 };
		});
		for (const doc of docs) ctx.kg.seedDocument(doc.cid);
		ctx.kg.seedDocument(unavailableDoc.cid, { attempts: 7 });

		const result = await ctx.clock.runUntilSettled(
			runIpfsClaimResolveStep({
				db: ctx.kg.db,
				actions: ctx.kg.actions,
				database: database(),
				logger: ctx.logger,
				metrics: ctx.metrics,
				pool: ctx.pool,
				leaseMs: LEASE_MS,
				batchSize: 50,
				signal: new AbortController().signal,
			})
		);

		const byCid = new Map(result.results.map((entry) => [entry.cid, entry]));
		expect(byCid.get(good.cid)).toMatchObject({ result: 'resolved' });
		const source = (byCid.get(good.cid) as { sourceGateway: string }).sourceGateway;
		expect(['a.example', 'b.example']).toContain(source);
		expect(byCid.get(missing.cid)).toMatchObject({
			result: 'counted',
			outcome: 'not_found',
			attempts: 1,
		});
		expect(byCid.get(deferredDoc.cid)).toMatchObject({ result: 'deferred', deferrals: 1 });
		expect(byCid.get(unavailableDoc.cid)).toMatchObject({
			result: 'unavailable',
			outcome: 'not_found',
			attempts: 8,
		});
		expect(result.attempted).toBe(4);
		expect(result.counts).toMatchObject({ resolved: 1, counted: 1, deferred: 1, unavailable: 1 });
		expect(ctx.kg.documents.get(good.cid)).toMatchObject({
			status: 'resolved',
			sourceGateway: source,
			claimToken: null,
		});
		expect(ctx.kg.documents.get(unavailableDoc.cid)?.status).toBe('unavailable');
		expect(ctx.kg.liveClaims(ctx.clock.now())).toHaveLength(0);
		// One document metric per CID attempt; `unavailable` alone for the eighth.
		expect(
			metricValue(ctx.metrics, 'atom_workers_ipfs_documents_total{outcome="unavailable"}')
		).toBe(1);
		expect(metricValue(ctx.metrics, 'atom_workers_ipfs_documents_total{outcome="counted"}')).toBe(
			1
		);
		expect(
			metricValue(ctx.metrics, `atom_workers_ipfs_fetch_total{gateway="${source}",outcome="ok"}`)
		).toBe(1);
		expect(
			metricValue(
				ctx.metrics,
				'atom_workers_ipfs_fetch_total{gateway="a.example",outcome="gateway_error"}'
			)
		).toBe(1);
		expect(result.requests.length).toBe(ctx.transport.requests.length);
	});

	test('claims nothing once shutdown has fired', async () => {
		const ctx = setup(() => ({ status: 404 }));
		ctx.kg.seedDocument(blocks(1)[0]?.cid as string);
		const stop = new AbortController();
		stop.abort();
		const result = await runIpfsClaimResolveStep({
			db: ctx.kg.db,
			actions: ctx.kg.actions,
			database: database(),
			logger: ctx.logger,
			pool: ctx.pool,
			leaseMs: LEASE_MS,
			batchSize: 50,
			signal: stop.signal,
		});
		expect(result).toMatchObject({ claimed: [], shutdown: true, token: undefined });
		expect(ctx.kg.callsOf('claimDueIpfsDocuments')).toHaveLength(0);
	});

	test('AC-19 shutdown: aborts in-flight requests, counts and defers nothing, releases every live claim', async () => {
		const docs = blocks(20);
		const ctx = setup(() => ({ status: 404, latencyMs: 5_000 }));
		for (const doc of docs) ctx.kg.seedDocument(doc.cid);
		const stop = new AbortController();
		const step = runIpfsClaimResolveStep({
			db: ctx.kg.db,
			actions: ctx.kg.actions,
			database: database(),
			logger: ctx.logger,
			metrics: ctx.metrics,
			pool: ctx.pool,
			leaseMs: LEASE_MS,
			batchSize: 50,
			signal: stop.signal,
		});
		// One request per public gateway leaves at once; the other rows wait in the queue.
		await ctx.clock.advanceBy(500);
		expect(ctx.transport.inFlight.get('a.example')).toBe(1);
		expect(ctx.transport.inFlight.get('b.example')).toBe(1);
		expect(ctx.kg.liveClaims(ctx.clock.now())).toHaveLength(20);
		stop.abort();
		const result = await ctx.clock.runUntilSettled(step);

		expect(result.shutdown).toBe(true);
		expect(result.counts.released).toBe(20);
		expect(result.attempted).toBe(0);
		expect(ctx.transport.requests.length).toBeLessThanOrEqual(4);
		for (const doc of docs) {
			expect(ctx.kg.documents.get(doc.cid)).toMatchObject({
				attempts: 0,
				deferrals: 0,
				status: 'pending',
				claimToken: null,
				claimExpiresAt: null,
			});
		}
		expect(ctx.kg.callsOf('recordCountedIpfsAttempt')).toHaveLength(0);
		expect(ctx.kg.callsOf('recordDeferredIpfsAttempt')).toHaveLength(0);
		expect(ctx.kg.liveClaims(ctx.clock.now())).toHaveLength(0);
	});

	test('shutdown during the claim query releases every claimed row with no request', async () => {
		const docs = blocks(5);
		const ctx = setup(() => ({ status: 404 }));
		for (const doc of docs) ctx.kg.seedDocument(doc.cid);
		const stop = new AbortController();
		const actions: KgIpfsResolveActions = {
			...ctx.kg.actions,
			claimDueIpfsDocuments: async (db, input) => {
				const claim = await ctx.kg.actions.claimDueIpfsDocuments(db, input);
				stop.abort();
				return claim;
			},
		};
		const result = await ctx.clock.runUntilSettled(
			runIpfsClaimResolveStep({
				db: ctx.kg.db,
				actions,
				database: database(),
				logger: ctx.logger,
				pool: ctx.pool,
				leaseMs: LEASE_MS,
				batchSize: 50,
				signal: stop.signal,
			})
		);
		expect(result.shutdown).toBe(true);
		expect(result.counts.released).toBe(5);
		expect(ctx.transport.requests).toHaveLength(0);
		expect(ctx.kg.liveClaims(ctx.clock.now())).toHaveLength(0);
	});

	test('renews the claims it still holds every third of the lease, while queued and in flight', async () => {
		const docs = blocks(3);
		const byCid = new Map(docs.map((doc) => [doc.cid, doc.block]));
		// A slow gateway: each answer takes 50 s, longer than a third of the lease.
		const ctx = setup(serve(byCid, { latencyMs: 50_000 }), {
			WORKERS_IPFS_GATEWAYS: 'https://a.example',
		});
		for (const doc of docs) ctx.kg.seedDocument(doc.cid);
		const result = await ctx.clock.runUntilSettled(
			runIpfsClaimResolveStep({
				db: ctx.kg.db,
				actions: ctx.kg.actions,
				database: database(),
				logger: ctx.logger,
				pool: ctx.pool,
				leaseMs: LEASE_MS,
				batchSize: 50,
				signal: new AbortController().signal,
			})
		);
		// 1 rps: requests at 0, 1 s, 2 s; answers at 50, 51, 52 s. A 60 s lease
		// would hold without renewal, so stretch it: the third row's claim is
		// renewed at 20 s and 40 s.
		expect(result.counts.resolved).toBe(3);
		const renewals = ctx.kg.callsOf('renewIpfsDocumentClaims');
		expect(renewals.map((call) => call.at - START)).toEqual([20_000, 40_000]);
		expect(renewals.every((call) => (call.detail as { renewed: number }).renewed === 3)).toBe(true);
	});

	test('a lost renewal aborts the request; the late result is stale and writes nothing', async () => {
		const [doc] = blocks(1) as [ReturnType<typeof rawIpfsBlock>];
		const ctx = setup(() => ({ status: 200, body: doc.block, latencyMs: 30_000 }), {
			WORKERS_IPFS_GATEWAYS: 'https://a.example',
		});
		ctx.kg.seedDocument(doc.cid);
		const step = runIpfsClaimResolveStep({
			db: ctx.kg.db,
			actions: ctx.kg.actions,
			database: database(),
			logger: ctx.logger,
			metrics: ctx.metrics,
			pool: ctx.pool,
			leaseMs: LEASE_MS,
			batchSize: 50,
			signal: new AbortController().signal,
		});
		await ctx.clock.advanceBy(1);
		// Another owner takes the row (its claim expired in their view).
		const row = ctx.kg.documents.get(doc.cid);
		if (row) row.claimToken = '00000000-0000-4000-8000-0000000000ff';
		const result = await ctx.clock.runUntilSettled(step);
		expect(result.results).toEqual([
			{ cid: doc.cid, result: 'stale', attempt: 'aborted', requests: [] },
		]);
		expect(ctx.kg.documents.get(doc.cid)).toMatchObject({
			status: 'pending',
			claimToken: '00000000-0000-4000-8000-0000000000ff',
		});
		expect(ctx.kg.callsOf('storeResolvedIpfsDocument')).toHaveLength(0);
		expect(ctx.kg.callsOf('releaseIpfsDocumentClaims')).toHaveLength(0);
		// The request was aborted at the renewal, 20 s in, not answered at 30 s.
		expect(ctx.clock.now() - START).toBe(20_000);
		expect(metricValue(ctx.metrics, 'atom_workers_ipfs_documents_total{outcome="stale"}')).toBe(1);
	});

	test('a write that finds the claim expired is stale; the bytes are discarded', async () => {
		const [doc] = blocks(1) as [ReturnType<typeof rawIpfsBlock>];
		const ctx = setup(() => ({ status: 200, body: doc.block, latencyMs: 10_000 }), {
			WORKERS_IPFS_GATEWAYS: 'https://a.example',
		});
		ctx.kg.seedDocument(doc.cid);
		const step = runIpfsClaimResolveStep({
			db: ctx.kg.db,
			actions: ctx.kg.actions,
			database: database(),
			logger: ctx.logger,
			pool: ctx.pool,
			leaseMs: LEASE_MS,
			batchSize: 50,
			signal: new AbortController().signal,
			// Renewal would come too late to notice.
			renewEveryMs: 3_600_000,
		});
		await ctx.clock.advanceBy(1);
		const row = ctx.kg.documents.get(doc.cid);
		if (row) row.claimExpiresAt = START + 5_000;
		const result = await ctx.clock.runUntilSettled(step);
		expect(result.results[0]).toMatchObject({ result: 'stale', attempt: 'resolved' });
		expect(ctx.kg.documents.get(doc.cid)).toMatchObject({ status: 'pending', block: null });
		expect(result.attempted).toBe(0);
	});

	test('rows the pool cannot send anywhere are released with no other change', async () => {
		const docs = blocks(3);
		const ctx = setup(() => ({ status: 404 }), {
			WORKERS_IPFS_GATEWAYS: 'https://a.example',
			WORKERS_CIRCUIT_FAILURE_THRESHOLD: '1',
		});
		for (const doc of docs) ctx.kg.seedDocument(doc.cid, { attempts: 2, nextAttemptAt: START - 1 });
		ctx.pool.gateways[0]?.circuit
			.execute(async () => {
				throw new Error('open the circuit');
			})
			.catch(() => undefined);
		await Promise.resolve();
		const result = await ctx.clock.runUntilSettled(
			runIpfsClaimResolveStep({
				db: ctx.kg.db,
				actions: ctx.kg.actions,
				database: database(),
				logger: ctx.logger,
				pool: ctx.pool,
				leaseMs: LEASE_MS,
				batchSize: 50,
				signal: new AbortController().signal,
			})
		);
		expect(result.results.map((entry) => entry.result)).toEqual([
			'released',
			'released',
			'released',
		]);
		expect(result.results[0]).toMatchObject({ reason: 'no_usable_gateway' });
		expect(ctx.transport.requests).toHaveLength(0);
		for (const doc of docs) {
			expect(ctx.kg.documents.get(doc.cid)).toMatchObject({
				attempts: 2,
				deferrals: 0,
				nextAttemptAt: START - 1,
				claimToken: null,
			});
		}
	});

	test('a CID the verifier cannot hash is released and logged, not thrown', async () => {
		const ctx = setup(() => ({ status: 404 }));
		ctx.kg.seedDocument('QmNotARealCid');
		const result = await ctx.clock.runUntilSettled(
			runIpfsClaimResolveStep({
				db: ctx.kg.db,
				actions: ctx.kg.actions,
				database: database(),
				logger: ctx.logger,
				pool: ctx.pool,
				leaseMs: LEASE_MS,
				batchSize: 50,
				signal: new AbortController().signal,
			})
		);
		expect(result.results[0]).toMatchObject({ result: 'released', reason: 'invalid_cid' });
		expect(ctx.transport.requests).toHaveLength(0);
		expect(
			ctx.entries.some((entry) => entry.message === 'kg ipfs document cid cannot be verified')
		).toBe(true);
	});

	test('a failed result write releases the row and rethrows after every row settles', async () => {
		const docs = blocks(2);
		const byCid = new Map(docs.map((doc) => [doc.cid, doc.block]));
		const ctx = setup(serve(byCid));
		for (const doc of docs) ctx.kg.seedDocument(doc.cid);
		const failing: KgIpfsResolveActions = {
			...ctx.kg.actions,
			storeResolvedIpfsDocument: async (db, input) => {
				if (input.cid === docs[0]?.cid) {
					throw new Error('connection reset');
				}
				return ctx.kg.actions.storeResolvedIpfsDocument(db, input);
			},
		};
		await expect(
			ctx.clock.runUntilSettled(
				runIpfsClaimResolveStep({
					db: ctx.kg.db,
					actions: failing,
					database: database(),
					logger: ctx.logger,
					pool: ctx.pool,
					leaseMs: LEASE_MS,
					batchSize: 50,
					signal: new AbortController().signal,
				})
			)
		).rejects.toThrow('connection reset');
		expect(ctx.kg.documents.get(docs[1]?.cid as string)?.status).toBe('resolved');
		expect(ctx.kg.documents.get(docs[0]?.cid as string)).toMatchObject({
			status: 'pending',
			claimToken: null,
		});
	});

	test('slice mode claims only the candidate CIDs', async () => {
		const docs = blocks(3);
		const byCid = new Map(docs.map((doc) => [doc.cid, doc.block]));
		const ctx = setup(serve(byCid));
		for (const doc of docs) ctx.kg.seedDocument(doc.cid);
		const result = await ctx.clock.runUntilSettled(
			runIpfsClaimResolveStep({
				db: ctx.kg.db,
				actions: ctx.kg.actions,
				database: database(),
				logger: ctx.logger,
				pool: ctx.pool,
				leaseMs: LEASE_MS,
				batchSize: 50,
				candidateCids: [docs[1]?.cid as string],
				signal: new AbortController().signal,
			})
		);
		expect(result.claimed).toEqual([docs[1]?.cid as string]);
		expect(ctx.transport.requests.map((request) => request.cid)).toEqual([docs[1]?.cid as string]);
	});

	test('cooldowns are logged by host and parsed seconds only', async () => {
		const [doc] = blocks(1) as [ReturnType<typeof rawIpfsBlock>];
		const ctx = setup(({ host }) =>
			host === 'a.example' ? { status: 429, retryAfter: '120' } : { status: 200, body: doc.block }
		);
		ctx.kg.seedDocument(doc.cid);
		await ctx.clock.runUntilSettled(
			runIpfsClaimResolveStep({
				db: ctx.kg.db,
				actions: ctx.kg.actions,
				database: database(),
				logger: ctx.logger,
				pool: ctx.pool,
				leaseMs: LEASE_MS,
				batchSize: 50,
				signal: new AbortController().signal,
			})
		);
		const cooldown = ctx.entries.find((entry) => entry.message === 'kg ipfs gateway cooling down');
		expect(cooldown?.context).toEqual({ gateway: 'a.example', cooldownSeconds: 120 });
		expect(ctx.kg.documents.get(doc.cid)?.status).toBe('resolved');
	});
});
