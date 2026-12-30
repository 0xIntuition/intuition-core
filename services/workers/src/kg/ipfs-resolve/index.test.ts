import { describe, expect, test } from 'bun:test';
import { createIpfsGatewayPool, ManualIpfsResolverClock } from '../../core/ipfs-resolver';
import { CircuitBreaker } from '../../shared/circuit-breaker';
import { loadWorkerConfig } from '../../shared/config';
import type { Logger } from '../../shared/logger';
import { WorkerMetrics } from '../../shared/metrics';
import type { KgIpfsResolveActions } from './actions';
import {
	type IpfsResolveTickResult,
	runAlongsideIpfsResolveLoop,
	runKgIpfsResolveLoop,
	runKgIpfsResolveTick,
} from './index';
import {
	createInMemoryIpfsResolveKg,
	createMockGatewayTransport,
	type MockGatewayAnswer,
	rawIpfsBlock,
} from './testing';

const START = 1_800_000_000_000;
const SECOND = 1_000;
const HOUR = 3_600 * SECOND;
const DEDICATED_ALONE = {
	WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://dedicated.example',
	WORKERS_IPFS_GATEWAYS: '',
};
const TWO_PUBLIC = { WORKERS_IPFS_GATEWAYS: 'https://a.example,https://b.example' };

const silent: Logger = { info() {}, warn() {}, error() {}, debug() {}, child: () => silent };
const nodeId = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

type Ctx = ReturnType<typeof setup>;

function setup(
	env: Record<string, string>,
	handler: (request: { host: string; cid: string; index: number }) => MockGatewayAnswer = () => ({
		status: 404,
	}),
	options: { logger?: Logger } = {}
) {
	const clock = new ManualIpfsResolverClock(START);
	const transport = createMockGatewayTransport(clock, handler);
	const config = loadWorkerConfig({ WORKERS_ID: 'ipfs-resolve-loop-test', ...env });
	const pool = createIpfsGatewayPool(config, { clock, fetchBytes: transport.fetchBytes });
	const kg = createInMemoryIpfsResolveKg({ now: () => clock.now() });
	const metrics = new WorkerMetrics();
	const database = new CircuitBreaker({
		name: 'database',
		failureThreshold: 100,
		resetAfterMs: 1_000,
	});
	const input = {
		db: kg.db,
		actions: kg.actions,
		database,
		logger: options.logger ?? silent,
		metrics,
		config,
		pool,
	};
	return { clock, transport, pool, kg, metrics, config, input };
}

/** Documents served by every gateway, after `latencyMs`. */
function blockStore(count: number, prefix = 'doc') {
	const docs = Array.from({ length: count }, (_, i) =>
		rawIpfsBlock({ '@type': 'Thing', name: `${prefix} ${i}` })
	);
	const byCid = new Map(docs.map((doc) => [doc.cid, doc.block]));
	const serve =
		(latencyMs = 0) =>
		({ cid }: { cid: string }): MockGatewayAnswer => {
			const body = byCid.get(cid);
			return body ? { status: 200, body, latencyMs } : { status: 404, latencyMs };
		};
	return { docs, serve };
}

/** Runs the loop until `ticks` ticks have finished, then signals shutdown. */
async function runTicks(
	ctx: Ctx,
	ticks: number,
	input: Partial<Parameters<typeof runKgIpfsResolveLoop>[0]> = {}
) {
	const stop = new AbortController();
	const results: { at: number; tick: IpfsResolveTickResult }[] = [];
	const loop = runKgIpfsResolveLoop({
		...ctx.input,
		...input,
		signal: stop.signal,
		onTick: (tick) => {
			results.push({ at: ctx.clock.now(), tick });
			if (results.length >= ticks) {
				stop.abort();
			}
		},
	});
	await ctx.clock.runUntilSettled(loop, { limitMs: 30 * 24 * HOUR });
	return results;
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

function actionOrder(ctx: Ctx): string[] {
	return ctx.kg.calls
		.map((call) => call.action)
		.filter(
			(action) =>
				action === 'claimDueIpfsDocuments' ||
				action === 'listIpfsRequeueCandidates' ||
				action === 'listPredicateRefinementCandidates' ||
				action === 'countIpfsDocuments'
		);
}

describe('kg-ipfs-resolve tick (FR-14)', () => {
	test('runs claim and resolve, then requeue, then predicates, then samples the pending gauge', async () => {
		const { docs, serve } = blockStore(2);
		const ctx = setup(TWO_PUBLIC, serve());
		ctx.kg.seedDocument(docs[0]?.cid as string);
		ctx.kg.seedDocument(docs[1]?.cid as string, { deferrals: 2, nextAttemptAt: START + HOUR });
		ctx.kg.seedIpfsNode(nodeId(1), docs[0]?.cid as string);
		const tick = await ctx.clock.runUntilSettled(
			runKgIpfsResolveTick({
				predicateCursor: { afterId: null, throughId: null },
				...ctx.input,
				signal: new AbortController().signal,
			})
		);
		expect(actionOrder(ctx)).toEqual([
			'claimDueIpfsDocuments',
			'listIpfsRequeueCandidates',
			'listPredicateRefinementCandidates',
			'countIpfsDocuments',
		]);
		// The requeue step of the same tick sees the document the batch verified.
		expect(tick.resolve?.counts.resolved).toBe(1);
		expect(tick.requeue?.requeuedNodeIds).toEqual([nodeId(1)]);
		expect(tick.documents).toMatchObject({ pending: 1, resolved: 1, deferred: 1 });
		expect(ctx.metrics.renderPrometheus()).toContain(
			'atom_workers_ipfs_pending_documents{kind="deferred"} 1'
		);
		expect(ctx.metrics.renderPrometheus()).toContain(
			'atom_workers_ipfs_pending_documents{kind="new"} 0'
		);
		expect(tick.skipSleep).toBe(false);
	});

	for (const [name, env] of [
		[
			'AC-43: a token, a dedicated gateway and fetching disabled',
			{
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://dedicated.example',
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: 'tok-loop-test-1',
				WORKERS_IPFS_FETCH_ENABLED: 'false',
			},
		],
		['AC-22: an empty pool with no dedicated gateway', { WORKERS_IPFS_GATEWAYS: '' }],
	] as const) {
		test(`${name}: no claim and no gateway request, requeue and predicate steps still run`, async () => {
			const { docs, serve } = blockStore(1);
			const ctx = setup(env, serve());
			ctx.kg.seedDocument(docs[0]?.cid as string);
			ctx.kg.seedDocument('bafkreisettled', { status: 'resolved' });
			ctx.kg.seedIpfsNode(nodeId(1), 'bafkreisettled');
			const predicateId = `0xa632a94306ab1d56${'3'.repeat(48)}`;
			ctx.kg.seedPredicate(predicateId);
			ctx.kg.seedIpfsNode(predicateId, 'unrelated', { name: 'has type', parseStatus: 'pending' });

			const ticks = await runTicks(ctx, 2);
			expect(ticks.every(({ tick }) => !tick.claimRan && !tick.skipSleep)).toBe(true);
			expect(ctx.kg.callsOf('claimDueIpfsDocuments')).toHaveLength(0);
			expect(ctx.transport.requests).toHaveLength(0);
			expect(ctx.kg.nodes.get(nodeId(1))?.requeues).toHaveLength(1);
			expect(ctx.kg.predicates.get(predicateId)?.slug).toBe('has-type-a632a94306ab1d56');
			// The normal interval separates the ticks.
			expect((ticks[1]?.at ?? 0) - (ticks[0]?.at ?? 0)).toBe(ctx.config.reconcileIntervalMs);
		});
	}

	test('makes no claim while no gateway is usable, and claims again once one is', async () => {
		const { docs } = blockStore(3);
		const ctx = setup({ ...TWO_PUBLIC }, () => ({ status: 429, retryAfter: '120' }));
		for (const doc of docs) ctx.kg.seedDocument(doc.cid);
		const ticks = await runTicks(ctx, 16);
		const claims = ctx.kg.callsOf('claimDueIpfsDocuments').map((call) => call.at - START);
		// Both gateways cool down for 120 s after the first claim; ticks every 10 s.
		expect(claims[0]).toBe(0);
		expect(claims[1]).toBe(120 * SECOND);
		expect(ticks.filter(({ tick }) => tick.claimRan)).toHaveLength(2);
	});
});

describe('batch size, throughput and the requeue limit (AC-44)', () => {
	test('a dedicated gateway alone at 20 rps, cap 32 and 650 ms resolves 500 in one claim within 27.7 s', async () => {
		const { docs, serve } = blockStore(500);
		const ctx = setup(DEDICATED_ALONE, serve(650));
		for (const doc of docs) ctx.kg.seedDocument(doc.cid);
		expect(ctx.pool.batchSize).toBe(500);
		const tick = await ctx.clock.runUntilSettled(
			runKgIpfsResolveTick({
				predicateCursor: { afterId: null, throughId: null },
				...ctx.input,
				signal: new AbortController().signal,
			})
		);
		expect(ctx.kg.callsOf('claimDueIpfsDocuments')).toHaveLength(1);
		expect(tick.resolve?.claimed).toHaveLength(500);
		expect(tick.resolve?.counts.resolved).toBe(500);
		const firstClaim = ctx.kg.callsOf('claimDueIpfsDocuments')[0]?.at as number;
		const lastWrite = Math.max(
			...ctx.kg.callsOf('storeResolvedIpfsDocument').map((call) => call.at)
		);
		expect(lastWrite - firstClaim).toBeLessThanOrEqual(27_700);
		expect(500 / ((lastWrite - firstClaim) / SECOND)).toBeGreaterThanOrEqual(18);
		expect(ctx.transport.maxInFlight.get('dedicated.example')).toBeLessThanOrEqual(32);
		expect(
			maxInWindow(
				ctx.transport.requests.map((request) => request.at),
				10 * SECOND
			)
		).toBeLessThanOrEqual(220);
		expect(tick.skipSleep).toBe(true);
	});

	test('with a cap of 8 in flight, never more than 8 and fewer than 400 resolved by 27.7 s', async () => {
		const { docs, serve } = blockStore(500);
		const ctx = setup(
			{ ...DEDICATED_ALONE, WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT: '8' },
			serve(650)
		);
		for (const doc of docs) ctx.kg.seedDocument(doc.cid);
		const tick = runKgIpfsResolveTick({
			predicateCursor: { afterId: null, throughId: null },
			...ctx.input,
			signal: new AbortController().signal,
		});
		await ctx.clock.advanceTo(START + 27_700);
		const resolvedByThen = [...ctx.kg.documents.values()].filter(
			(row) => row.status === 'resolved'
		).length;
		expect(resolvedByThen).toBeLessThan(400);
		await ctx.clock.runUntilSettled(tick);
		expect(ctx.transport.maxInFlight.get('dedicated.example')).toBe(8);
	});

	test('1,500 due rows: three claims of 500, a requeue step after each, within 83.3 s', async () => {
		const { docs, serve } = blockStore(1_500);
		const ctx = setup(DEDICATED_ALONE, serve(650));
		for (const doc of docs) ctx.kg.seedDocument(doc.cid);
		const ticks = await runTicks(ctx, 3);
		const claims = ctx.kg.callsOf('claimDueIpfsDocuments');
		expect(claims.map((call) => (call.detail as { rows: number }).rows)).toEqual([500, 500, 500]);
		expect(actionOrder(ctx).filter((action) => action !== 'countIpfsDocuments')).toEqual([
			'claimDueIpfsDocuments',
			'listIpfsRequeueCandidates',
			'listPredicateRefinementCandidates',
			'claimDueIpfsDocuments',
			'listIpfsRequeueCandidates',
			'listPredicateRefinementCandidates',
			'claimDueIpfsDocuments',
			'listIpfsRequeueCandidates',
			'listPredicateRefinementCandidates',
		]);
		const lastWrite = Math.max(
			...ctx.kg.callsOf('storeResolvedIpfsDocument').map((call) => call.at)
		);
		expect(lastWrite - (claims[0]?.at as number)).toBeLessThanOrEqual(83_300);
		expect(ticks.every(({ tick }) => tick.skipSleep)).toBe(true);
	});

	test('the default public pool behind the dedicated gateway resolves 500 within 27.7 s, ≥ 18 rps at the dedicated gateway', async () => {
		const { docs, serve } = blockStore(500);
		const ctx = setup(
			{ WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://dedicated.example' },
			serve(650)
		);
		for (const doc of docs) ctx.kg.seedDocument(doc.cid);
		expect(ctx.pool.batchSize).toBe(550);
		const tick = await ctx.clock.runUntilSettled(
			runKgIpfsResolveTick({
				predicateCursor: { afterId: null, throughId: null },
				...ctx.input,
				signal: new AbortController().signal,
			})
		);
		expect(tick.resolve?.counts.resolved).toBe(500);
		const firstClaim = ctx.kg.callsOf('claimDueIpfsDocuments')[0]?.at as number;
		const lastWrite = Math.max(
			...ctx.kg.callsOf('storeResolvedIpfsDocument').map((call) => call.at)
		);
		expect(lastWrite - firstClaim).toBeLessThanOrEqual(27_700);
		const dedicated = ctx.transport.requests.filter(
			(request) => request.host === 'dedicated.example'
		);
		expect(dedicated.length / ((lastWrite - firstClaim) / SECOND)).toBeGreaterThanOrEqual(18);
	});

	test('600 due rows at a batch size of 500: claims of 500 then 100, then the normal interval', async () => {
		const { docs, serve } = blockStore(600);
		const ctx = setup(DEDICATED_ALONE, serve());
		for (const doc of docs) ctx.kg.seedDocument(doc.cid);
		const ticks = await runTicks(ctx, 3);
		const claims = ctx.kg.callsOf('claimDueIpfsDocuments');
		expect(claims.map((call) => (call.detail as { rows: number }).rows)).toEqual([500, 100, 0]);
		expect(ticks.map(({ tick }) => tick.skipSleep)).toEqual([true, false, false]);
		// No sleep after the full batch; the interval after the partial one.
		expect((claims[1]?.at as number) - (ticks[0]?.at as number)).toBe(0);
		expect((claims[2]?.at as number) - (ticks[1]?.at as number)).toBe(
			ctx.config.reconcileIntervalMs
		);
	});

	test('2,001 eligible nodes at a requeue limit of 2,000: one step resets 2,000, the next 1', async () => {
		const ctx = setup(DEDICATED_ALONE);
		expect(ctx.pool.requeueLimit).toBe(2_000);
		ctx.kg.seedDocument('bafkreishared', { status: 'resolved' });
		for (let n = 0; n < 2_001; n += 1) ctx.kg.seedIpfsNode(nodeId(n), 'bafkreishared');
		const ticks = await runTicks(ctx, 2);
		expect(ticks.map(({ tick }) => tick.requeue?.requeuedNodeIds.length)).toEqual([2_000, 1]);
	});

	test('no claim returns more rows than the batch size on the default pool', async () => {
		const ctx = setup({});
		expect([ctx.pool.batchSize, ctx.pool.requeueLimit]).toEqual([50, 200]);
	});
});

describe('requeue pacing between batches (AC-20)', () => {
	test('a node resolved in the first batch is requeued before the second batch finishes, with no sleep between', async () => {
		const { docs, serve } = blockStore(200);
		const ctx = setup(TWO_PUBLIC, serve());
		docs.forEach((doc, i) => {
			ctx.kg.seedDocument(doc.cid, { nextAttemptAt: START - 1_000 + i });
		});
		const first = docs[0]?.cid as string;
		ctx.kg.seedIpfsNode(nodeId(1), first);
		const predicateId = `0xa632a94306ab1d56${'4'.repeat(48)}`;
		ctx.kg.seedPredicate(predicateId);
		ctx.kg.seedIpfsNode(predicateId, 'unrelated', { name: 'has type', parseStatus: 'pending' });

		const ticks = await runTicks(ctx, 2);
		const claims = ctx.kg.callsOf('claimDueIpfsDocuments');
		expect(claims.map((call) => (call.detail as { rows: number }).rows)).toEqual([50, 50]);
		const requeueAt = ctx.kg.calls.findIndex(
			(call) =>
				call.action === 'requeueNodeProcessingStage' &&
				(call.detail as { nodeId: string }).nodeId === nodeId(1)
		);
		const secondClaimAt = ctx.kg.calls.indexOf(claims[1] as (typeof ctx.kg.calls)[number]);
		const refinedAt = ctx.kg.calls.findIndex((call) => call.action === 'refinePredicateLabel');
		expect(requeueAt).toBeGreaterThan(-1);
		expect(requeueAt).toBeLessThan(secondClaimAt);
		expect(refinedAt).toBeLessThan(secondClaimAt);
		expect(ticks[0]?.tick.skipSleep).toBe(true);
		expect((claims[1]?.at as number) - (ticks[0]?.at as number)).toBe(0);
	});

	test('401 nodes sharing one resolved CID are reset by the end of the third tick, at most 200 per step', async () => {
		const { docs, serve } = blockStore(500);
		const ctx = setup(TWO_PUBLIC, serve());
		for (const doc of docs) ctx.kg.seedDocument(doc.cid);
		ctx.kg.seedDocument('bafkreishared', { status: 'resolved' });
		for (let n = 0; n < 401; n += 1) ctx.kg.seedIpfsNode(nodeId(n), 'bafkreishared');
		const ticks = await runTicks(ctx, 3);
		expect(ticks.map(({ tick }) => tick.requeue?.requeuedNodeIds.length)).toEqual([200, 200, 1]);
		expect(ticks.map(({ tick }) => tick.resolve?.claimed.length)).toEqual([50, 50, 50]);
		expect([...ctx.kg.nodes.values()].every((node) => node.requeues.length === 1)).toBe(true);
	});
});

describe('outages (AC-18, resolve side)', () => {
	test('1,000 IPFS rows and every gateway answering 429 for ten ticks: nothing counted, nothing unavailable', async () => {
		const { docs } = blockStore(1_000);
		const ctx = setup(TWO_PUBLIC, () => ({ status: 429 }));
		for (const doc of docs) ctx.kg.seedDocument(doc.cid);
		await runTicks(ctx, 10);
		const rows = [...ctx.kg.documents.values()];
		expect(rows.every((row) => row.status === 'pending' && row.attempts === 0)).toBe(true);
		expect(ctx.kg.callsOf('recordCountedIpfsAttempt')).toHaveLength(0);
		expect(ctx.kg.liveClaims(ctx.clock.now())).toHaveLength(0);
	});

	test('every gateway timing out past the eight-attempt schedule, then recovering: no claim while none is usable, every atom resolved after', async () => {
		const { docs, serve } = blockStore(1_000);
		let down = true;
		const ok = serve();
		const ctx = setup({ ...TWO_PUBLIC, WORKERS_RECONCILE_INTERVAL_MS: '60000' }, (request) =>
			down ? { status: 0, timeout: true } : ok(request)
		);
		for (const [i, doc] of docs.entries()) {
			ctx.kg.seedDocument(doc.cid);
			ctx.kg.seedIpfsNode(nodeId(i), doc.cid);
		}
		const claimsWhileUnusable: number[] = [];
		const actions: KgIpfsResolveActions = {
			...ctx.kg.actions,
			claimDueIpfsDocuments: async (db, input) => {
				if (!ctx.pool.anyUsable()) {
					claimsWhileUnusable.push(ctx.clock.now());
				}
				return ctx.kg.actions.claimDueIpfsDocuments(db, input);
			},
		};
		// Eight counted attempts take 5 + 10 + … + 320 min, about 10.6 h; stay down for 12 h.
		const stop = new AbortController();
		const loop = runKgIpfsResolveLoop({ ...ctx.input, actions, signal: stop.signal });
		await ctx.clock.advanceTo(START + 12 * HOUR);
		const atRecovery = ctx.clock.now();
		const pendingAtRecovery = [...ctx.kg.documents.values()];
		expect(pendingAtRecovery.every((row) => row.status === 'pending' && row.attempts === 0)).toBe(
			true
		);
		expect(pendingAtRecovery.every((row) => row.nextAttemptAt <= atRecovery + 6 * HOUR)).toBe(true);
		down = false;
		while ([...ctx.kg.nodes.values()].some((node) => node.requeues.length === 0)) {
			await ctx.clock.advanceBy(10 * 60 * SECOND);
			expect(ctx.clock.now() - atRecovery).toBeLessThan(24 * HOUR);
		}
		stop.abort();
		await ctx.clock.runUntilSettled(loop);

		expect(claimsWhileUnusable).toEqual([]);
		expect([...ctx.kg.documents.values()].every((row) => row.status === 'resolved')).toBe(true);
		expect(ctx.kg.callsOf('recordCountedIpfsAttempt')).toHaveLength(0);
		expect(ctx.kg.parsePending()).toHaveLength(1_000);
		expect([...ctx.kg.nodes.values()].every((node) => node.ipfsStatus === 'resolved')).toBe(true);
	});
});

describe('metrics (AC-34)', () => {
	test('after one tick with a mock gateway every metric has help text and every gateway label is a bare host', async () => {
		const { docs, serve } = blockStore(2);
		const ctx = setup(
			{
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL:
					'https://operator:pw-9c1e@Dedicated.Example:8443/key/k-9c1e',
				WORKERS_IPFS_GATEWAYS: 'https://a.example/ipfs-prefix',
			},
			serve()
		);
		for (const doc of docs) ctx.kg.seedDocument(doc.cid);
		await runTicks(ctx, 1);
		const text = ctx.metrics.renderPrometheus();
		for (const [name, type] of [
			['atom_workers_ipfs_fetch_total', 'counter'],
			['atom_workers_ipfs_cache_total', 'counter'],
			['atom_workers_ipfs_documents_total', 'counter'],
			['atom_workers_ipfs_requeued_nodes_total', 'counter'],
			['atom_workers_predicate_labels_refined_total', 'counter'],
			['atom_workers_ipfs_pending_documents', 'gauge'],
		] as const) {
			expect(text).toMatch(new RegExp(`^# HELP ${name} \\S`, 'm'));
			expect(text).toContain(`# TYPE ${name} ${type}`);
			expect(text).toMatch(new RegExp(`^${name}(\\{[^}]*\\})? \\d`, 'm'));
		}
		const gateways = [...text.matchAll(/gateway="([^"]*)"/g)].map((match) => match[1]);
		expect(new Set(gateways)).toEqual(new Set(['dedicated.example:8443', 'a.example']));
		expect(text).toContain(
			'atom_workers_ipfs_fetch_total{gateway="dedicated.example:8443",outcome="ok"} 2'
		);
		for (const secret of ['pw-9c1e', 'k-9c1e', 'operator', '/key', 'ipfs-prefix', 'https://']) {
			expect(text).not.toContain(secret);
		}
	});
});

describe('shutdown and failures', () => {
	test('AC-19: shutdown during a tick releases every claim and stops before the requeue step', async () => {
		const { docs, serve } = blockStore(40);
		const ctx = setup(TWO_PUBLIC, serve(4_000));
		for (const doc of docs) ctx.kg.seedDocument(doc.cid);
		const stop = new AbortController();
		const loop = runKgIpfsResolveLoop({ ...ctx.input, signal: stop.signal });
		await ctx.clock.advanceBy(6 * SECOND);
		expect(ctx.kg.liveClaims(ctx.clock.now()).length).toBeGreaterThan(30);
		stop.abort();
		await ctx.clock.runUntilSettled(loop);
		expect(ctx.kg.liveClaims(ctx.clock.now())).toHaveLength(0);
		expect(ctx.kg.callsOf('recordDeferredIpfsAttempt')).toHaveLength(0);
		expect(ctx.kg.callsOf('recordCountedIpfsAttempt')).toHaveLength(0);
		expect(ctx.kg.callsOf('listIpfsRequeueCandidates')).toHaveLength(0);
	});

	test('a failed tick backs off and the loop carries on', async () => {
		const ctx = setup(TWO_PUBLIC);
		let failures = 1;
		const actions: KgIpfsResolveActions = {
			...ctx.kg.actions,
			listIpfsRequeueCandidates: async (db, input) => {
				if (failures-- > 0) {
					throw new Error('connection reset');
				}
				return ctx.kg.actions.listIpfsRequeueCandidates(db, input);
			},
		};
		const ticks = await runTicks(ctx, 1, { actions });
		expect(ticks[0]?.at).toBe(START + ctx.config.retryBaseMs);
	});
});

describe('runAlongsideIpfsResolveLoop', () => {
	test('shutdown stops both loops', async () => {
		const shutdown = new AbortController();
		const stopped: string[] = [];
		const until = (name: string) => (signal: AbortSignal) =>
			new Promise<void>((resolve) => {
				const stop = () => {
					stopped.push(name);
					resolve();
				};
				if (signal.aborted) {
					stop();
				} else {
					signal.addEventListener('abort', stop);
				}
			});
		const run = runAlongsideIpfsResolveLoop({
			signal: shutdown.signal,
			main: until('main'),
			resolveLoop: until('resolve'),
		});
		shutdown.abort();
		await run;
		expect(stopped.sort()).toEqual(['main', 'resolve']);
	});

	test('when the parse loop throws, the resolve loop is stopped and awaited before the error propagates', async () => {
		let resolveLoopFinished = false;
		const run = runAlongsideIpfsResolveLoop({
			signal: new AbortController().signal,
			main: async () => {
				throw new Error('parse loop failed');
			},
			resolveLoop: (signal) =>
				new Promise<void>((resolve) =>
					signal.addEventListener('abort', () =>
						setTimeout(() => {
							resolveLoopFinished = true;
							resolve();
						}, 5)
					)
				),
		});
		await expect(run).rejects.toThrow('parse loop failed');
		expect(resolveLoopFinished).toBe(true);
	});

	test('a resolve loop that ends stops the parse loop and its error is rethrown', async () => {
		let mainStopped = false;
		await expect(
			runAlongsideIpfsResolveLoop({
				signal: new AbortController().signal,
				main: (signal) =>
					new Promise<void>((resolve) =>
						signal.addEventListener('abort', () => {
							mainStopped = true;
							resolve();
						})
					),
				resolveLoop: async () => {
					throw new Error('resolve loop failed');
				},
			})
		).rejects.toThrow('resolve loop failed');
		expect(mainStopped).toBe(true);
	});
});

test('eligible cursor survives tick boundaries past persistent conflicts', async () => {
	const ctx = setup({ WORKERS_IPFS_FETCH_ENABLED: 'false' });
	for (let n = 1; n <= 401; n += 1) {
		ctx.kg.seedPredicate(nodeId(n));
		ctx.kg.seedIpfsNode(nodeId(n), 'cid', { name: n === 401 ? 'later' : 'taken' });
	}
	ctx.kg.seedPredicate('manual', { label: 'Manual', slug: 'taken-0000000000000000' });
	const ticks = await runTicks(ctx, 4);
	expect(ticks.map((entry) => entry.tick.predicates?.scanned)).toEqual([200, 200, 200, 200]);
	expect(ticks.map((entry) => entry.tick.predicates?.refined)).toEqual([0, 0, 1, 0]);
	expect(ticks[2]?.tick.predicates?.scanned).toBeLessThanOrEqual(200);
	expect(ctx.kg.predicates.get(nodeId(401))?.label).toBe('later');
	expect(ctx.transport.requests).toHaveLength(0);
});
