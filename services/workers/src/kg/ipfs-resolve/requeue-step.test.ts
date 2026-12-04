import { describe, expect, test } from 'bun:test';
import { KgActionError } from '@0xintuition/database-kg/actions';
import { CircuitBreaker } from '../../shared/circuit-breaker';
import type { Logger } from '../../shared/logger';
import { WorkerMetrics } from '../../shared/metrics';
import type { KgIpfsResolveActions } from './actions';
import { runIpfsRequeueStep } from './requeue-step';
import { createInMemoryIpfsResolveKg } from './testing';

const logger: Logger = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };
const database = () =>
	new CircuitBreaker({ name: 'database', failureThreshold: 100, resetAfterMs: 1_000 });
const nodeId = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

function requeuedCount(metrics: WorkerMetrics): number {
	const line = metrics
		.renderPrometheus()
		.split('\n')
		.find((entry) => entry.startsWith('atom_workers_ipfs_requeued_nodes_total '));
	return line ? Number(line.split(' ').at(-1)) : 0;
}

describe('requeue step (FR-15)', () => {
	test('requeues parse with cascade and the row status as the reason', async () => {
		const kg = createInMemoryIpfsResolveKg();
		kg.seedDocument('cidresolved', { status: 'resolved' });
		kg.seedDocument('cidunavailable', { status: 'unavailable' });
		kg.seedDocument('cidpending');
		kg.seedIpfsNode(nodeId(1), 'cidresolved');
		kg.seedIpfsNode(nodeId(2), 'cidunavailable');
		kg.seedIpfsNode(nodeId(3), 'cidpending');
		// Already recorded `unavailable`: the row agrees, nothing to do.
		kg.seedIpfsNode(nodeId(4), 'cidunavailable', { ipfsStatus: 'unavailable' });
		const metrics = new WorkerMetrics();
		const result = await runIpfsRequeueStep({
			db: kg.db,
			actions: kg.actions,
			database: database(),
			logger,
			metrics,
			limit: 200,
		});
		expect(result).toEqual({
			selected: 2,
			requeuedNodeIds: [nodeId(1), nodeId(2)],
			skippedLeased: 0,
			skippedMissing: 0,
		});
		expect(kg.nodes.get(nodeId(1))?.requeues).toEqual([
			{ reason: 'ipfs_document_resolved', cascade: true },
		]);
		expect(kg.nodes.get(nodeId(2))?.requeues).toEqual([
			{ reason: 'ipfs_document_unavailable', cascade: true },
		]);
		expect(requeuedCount(metrics)).toBe(2);
	});

	test('a node under a live lease is skipped, and selected again later', async () => {
		const kg = createInMemoryIpfsResolveKg();
		kg.seedDocument('cid', { status: 'resolved' });
		const node = kg.seedIpfsNode(nodeId(1), 'cid', { leased: new Set(['classification']) });
		const input = { db: kg.db, actions: kg.actions, database: database(), logger, limit: 200 };
		expect(await runIpfsRequeueStep(input)).toMatchObject({ selected: 1, skippedLeased: 1 });
		expect(node.requeues).toHaveLength(0);
		node.leased.clear();
		expect(await runIpfsRequeueStep(input)).toMatchObject({ requeuedNodeIds: [nodeId(1)] });
	});

	test('passes the limit and the CID list to the selection', async () => {
		const kg = createInMemoryIpfsResolveKg();
		kg.seedDocument('cida', { status: 'resolved' });
		kg.seedDocument('cidb', { status: 'resolved' });
		for (let n = 0; n < 5; n += 1) kg.seedIpfsNode(nodeId(n), n % 2 === 0 ? 'cida' : 'cidb');
		const seen: unknown[] = [];
		const actions: KgIpfsResolveActions = {
			...kg.actions,
			listIpfsRequeueCandidates: async (db, input) => {
				seen.push(input);
				return kg.actions.listIpfsRequeueCandidates(db, input);
			},
		};
		const global = await runIpfsRequeueStep({
			db: kg.db,
			actions,
			database: database(),
			logger,
			limit: 2,
		});
		expect(global.requeuedNodeIds).toHaveLength(2);
		const slice = await runIpfsRequeueStep({
			db: kg.db,
			actions,
			database: database(),
			logger,
			limit: 200,
			cids: ['cidb'],
		});
		// The global step took nodes 0 and 1; node 3 is the only cidb node left.
		expect(global.requeuedNodeIds).toEqual([nodeId(0), nodeId(1)]);
		expect(slice.requeuedNodeIds).toEqual([nodeId(3)]);
		expect(seen).toEqual([{ limit: 2 }, { limit: 200, cids: ['cidb'] }]);
	});

	test('a node deleted meanwhile is skipped; any other error stops the step', async () => {
		const kg = createInMemoryIpfsResolveKg();
		kg.seedDocument('cid', { status: 'resolved' });
		kg.seedIpfsNode(nodeId(1), 'cid');
		kg.seedIpfsNode(nodeId(2), 'cid');
		const missing: KgIpfsResolveActions = {
			...kg.actions,
			requeueNodeProcessingStage: (async () => {
				throw new KgActionError('NOT_FOUND', 'Node not found.');
			}) as KgIpfsResolveActions['requeueNodeProcessingStage'],
		};
		expect(
			await runIpfsRequeueStep({
				db: kg.db,
				actions: missing,
				database: database(),
				logger,
				limit: 9,
			})
		).toMatchObject({ skippedMissing: 2, requeuedNodeIds: [] });

		const broken: KgIpfsResolveActions = {
			...kg.actions,
			requeueNodeProcessingStage: (async () => {
				throw new KgActionError('INVALID_INPUT', 'nodeId must be a term id.');
			}) as KgIpfsResolveActions['requeueNodeProcessingStage'],
		};
		await expect(
			runIpfsRequeueStep({ db: kg.db, actions: broken, database: database(), logger, limit: 9 })
		).rejects.toThrow('nodeId must be a term id.');
	});
});
