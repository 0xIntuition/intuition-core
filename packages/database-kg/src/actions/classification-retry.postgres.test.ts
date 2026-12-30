import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { nodes } from '../schema';
import {
	createKgTestDatabase,
	insertKgTestNodes,
	type KgTestDatabase,
	kgTestNodeId,
	kgTestServerUrl,
} from '../testing/kg-test-db';
import {
	claimNodeProcessingStage,
	completeNodeProcessingStage,
	failNodeProcessingStage,
	listNodeProcessingCandidates,
	reapStuckProcessingNodes,
	releaseClaimedProcessingStageLeases,
} from './processing';

const describeWithKg = kgTestServerUrl() ? describe : describe.skip;
const id = kgTestNodeId(8100);
describeWithKg('classification lease recovery on Postgres', () => {
	let kg: KgTestDatabase;
	beforeAll(async () => {
		kg = await createKgTestDatabase();
	});
	afterAll(async () => {
		await kg?.drop();
	});
	beforeEach(async () => {
		await kg.connection.db.execute(sql`DELETE FROM kg.nodes`);
		await insertKgTestNodes(kg.connection.db, [
			{
				id,
				parseStatus: 'completed',
				data: 'fixture',
				parseResult: { kind: 'plain_string', normalizedInput: 'fixture' },
			},
		]);
	});
	const claim = (workerId = 'old-worker', maxAttempts = 3) =>
		claimNodeProcessingStage(kg.connection.db, {
			stage: 'classification',
			nodeId: id,
			workerId,
			leaseMs: 60000,
			maxAttempts,
			prerequisiteStage: { stage: 'parse' },
		});
	const read = async () =>
		(await kg.connection.db.select().from(nodes).where(eq(nodes.id, id)))[0]!;
	const runId = (node: Awaited<ReturnType<typeof read>>) =>
		(node.processingMeta as Record<string, string>).classificationRunId!;
	const candidates = () =>
		listNodeProcessingCandidates(kg.connection.db, {
			stage: 'classification',
			maxAttempts: 3,
			limit: 10,
			includeFailed: true,
			prerequisiteStage: { stage: 'parse' },
		});

	test('an expired crashed lease is reclaimed once and rejects stale completion', async () => {
		const first = (await claim())!;
		expect(first.classificationAttempts).toBe(1);
		expect(await claim('new-worker')).toBeNull();
		expect(await candidates()).toHaveLength(0);
		await kg.connection.db
			.update(nodes)
			.set({ classificationLeaseExpiresAt: new Date(0) })
			.where(eq(nodes.id, id));
		expect((await candidates()).map((node) => node.id)).toEqual([id]);
		const second = (await claim('new-worker'))!;
		expect(second.classificationAttempts).toBe(2);
		expect(runId(second)).not.toBe(runId(first));
		await expect(
			completeNodeProcessingStage(kg.connection.db, {
				stage: 'classification',
				nodeId: id,
				runId: runId(first),
				data: { marker: 'stale' },
			})
		).rejects.toThrow('not claimed');
		expect((await read()).classificationStatus).toBe('processing');
		await completeNodeProcessingStage(kg.connection.db, {
			stage: 'classification',
			nodeId: id,
			runId: runId(second),
			data: { marker: 'current' },
		});
		expect(await read()).toMatchObject({
			classificationAttempts: 2,
			classificationStatus: 'completed',
			classificationLeaseExpiresAt: null,
			classificationResult: { marker: 'current' },
		});
	});

	test('graceful shutdown releases only its worker leases and preserves attempts', async () => {
		await claim();
		expect(
			(
				await releaseClaimedProcessingStageLeases(kg.connection.db, {
					stage: 'classification',
					workerId: 'other-worker',
				})
			).released
		).toBe(0);
		expect(await claim('new-worker')).toBeNull();
		expect(
			(
				await releaseClaimedProcessingStageLeases(kg.connection.db, {
					stage: 'classification',
					workerId: 'old-worker',
				})
			).ids
		).toEqual([id]);
		const released = await read();
		expect(released.classificationAttempts).toBe(1);
		expect(released.classificationStatus).toBe('processing');
		expect(released.classificationLeaseExpiresAt!.getTime()).toBeLessThanOrEqual(Date.now());
		// Claims use a strict timestamp comparison; wait for observable reclaimability.
		let reclaimed: Awaited<ReturnType<typeof claim>> = null;
		const deadline = Date.now() + 1000;
		while (!reclaimed && Date.now() < deadline) {
			reclaimed = await claim('new-worker');
			if (!reclaimed) await Bun.sleep(1);
		}
		expect(reclaimed?.classificationAttempts).toBe(2);
	});

	test('retriable failure increments on reclaim and max-attempt expiry becomes terminal', async () => {
		const first = (await claim())!;
		await failNodeProcessingStage(kg.connection.db, {
			stage: 'classification',
			nodeId: id,
			runId: runId(first),
			error: { code: 'SYNTHETIC_TIMEOUT', message: 'fixture', retriable: true },
		});
		expect(await read()).toMatchObject({
			classificationStatus: 'failed',
			classificationAttempts: 1,
			classificationLeaseExpiresAt: null,
		});
		const second = (await claim())!;
		expect(second.classificationAttempts).toBe(2);
		expect(
			(
				await reapStuckProcessingNodes(kg.connection.db, {
					stage: 'classification',
					maxAttempts: 2,
				})
			).reaped
		).toBe(0);
		await kg.connection.db
			.update(nodes)
			.set({ classificationLeaseExpiresAt: new Date(0) })
			.where(eq(nodes.id, id));
		expect(
			(
				await reapStuckProcessingNodes(kg.connection.db, {
					stage: 'classification',
					maxAttempts: 2,
				})
			).ids
		).toEqual([id]);
		expect(await read()).toMatchObject({
			classificationStatus: 'failed',
			classificationAttempts: 2,
			classificationLeaseExpiresAt: null,
			classificationError: { code: 'MAX_ATTEMPTS_EXCEEDED', retriable: false },
		});
		expect(await claim('new-worker', 2)).toBeNull();
	});
});
