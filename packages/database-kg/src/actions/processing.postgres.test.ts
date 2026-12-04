import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';

import type { KgConnection, KgDb } from '../client';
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
	requeueNodeProcessingStage,
} from './processing';
import type { KgActionDb } from './types';

const describeWithKg = kgTestServerUrl() ? describe : describe.skip;

const NODE = kgTestNodeId(1);
const LEASE_MS = 60_000;

/** A node whose parse completed and whose classification is waiting to be claimed. */
const parsedNode = {
	id: NODE,
	rawType: 'ipfs_uri',
	data: 'ipfs://bafkreiddr2xcndrxhusfh7ozezlgsnyoekhhveb4uby4vasabh2ywxcv74',
	parseStatus: 'completed',
	parseResult: {
		kind: 'ipfs',
		identifiers: { cid: 'bafkreiddr2xcndrxhusfh7ozezlgsnyoekhhveb4uby4vasabh2ywxcv74' },
	},
} as const;

async function nodeRow(db: KgDb, id = NODE) {
	const [row] = await db.select().from(nodes).where(eq(nodes.id, id));
	return row!;
}

function claimClassification(db: KgDb) {
	return claimNodeProcessingStage(db, {
		stage: 'classification',
		nodeId: NODE,
		workerId: 'classification-worker',
		leaseMs: LEASE_MS,
		prerequisiteStage: { stage: 'parse' },
	});
}

async function waitForLockWaiter(observer: KgDb): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		const [row] = await observer.execute<{ waiting: number }>(sql`
			SELECT count(*)::int AS waiting FROM pg_stat_activity
			 WHERE datname = current_database() AND wait_event_type = 'Lock'`);
		if (Number(row?.waiting) > 0) return;
		await Bun.sleep(10);
	}
	throw new Error('No session ever waited on the row lock.');
}

describeWithKg('requeueNodeProcessingStage row lock on Postgres', () => {
	let kg: KgTestDatabase;
	let a: KgConnection;
	let b: KgConnection;
	let observer: KgConnection;

	beforeAll(async () => {
		kg = await createKgTestDatabase();
		a = kg.connection;
		b = kg.connect();
		observer = kg.connect({ max: 1 });
	});
	afterAll(async () => {
		await kg?.drop();
	});
	beforeEach(async () => {
		await a.db.execute(sql`DELETE FROM kg.nodes`);
		await insertKgTestNodes(a.db, [parsedNode]);
	});

	test('a classification claim that commits before the lock makes the requeue refuse and reset nothing', async () => {
		const claimed = await claimClassification(b.db);
		expect(claimed?.classificationStatus).toBe('processing');
		const before = await nodeRow(a.db);

		await expect(
			requeueNodeProcessingStage(a.db, {
				stage: 'parse',
				nodeId: NODE,
				reason: 'ipfs_document_resolved',
			})
		).rejects.toThrow('valid lease');
		expect(await nodeRow(a.db)).toEqual(before);
	});

	test('a classification claim issued while the requeue holds the lock waits, then finds parse reset', async () => {
		let claim: ReturnType<typeof claimClassification> | undefined;
		const node = await a.db.transaction(async (outer) =>
			requeueNodeProcessingStage(
				{
					transaction: (run: (tx: KgActionDb) => Promise<unknown>) =>
						outer.transaction((tx) =>
							run(
								pauseBeforeReset(tx, async () => {
									// The lease check has passed on the locked row. A claim now
									// has to wait for the lock instead of slipping in.
									claim = claimClassification(b.db);
									await waitForLockWaiter(observer.db);
								})
							)
						),
				} as unknown as KgActionDb,
				{ stage: 'parse', nodeId: NODE, reason: 'ipfs_document_resolved' }
			)
		);
		expect(node.parseStatus).toBe('pending');
		expect(await claim).toBeNull();

		const after = await nodeRow(a.db);
		expect(after).toMatchObject({
			parseStatus: 'pending',
			parseResult: null,
			classificationStatus: 'pending',
			classificationAttempts: 0,
			classificationLeaseExpiresAt: null,
		});
		expect((after.processingMeta as Record<string, unknown>).classificationRunId).toBeUndefined();
	});
});

/** Wrap a transaction so the requeue's reset waits for `pause` first. */
function pauseBeforeReset(tx: KgActionDb, pause: () => Promise<void>): KgActionDb {
	return new Proxy(tx, {
		get(target, property, receiver) {
			const value = Reflect.get(target, property, receiver);
			if (property !== 'update') {
				return typeof value === 'function' ? value.bind(target) : value;
			}
			return (table: typeof nodes) => ({
				set: (patch: Record<string, unknown>) => ({
					where: (
						guard: Parameters<ReturnType<ReturnType<KgDb['update']>['set']>['where']>[0]
					) => ({
						returning: async () => {
							await pause();
							return target.update(table).set(patch).where(guard).returning();
						},
					}),
				}),
			});
		},
	});
}

describeWithKg('a code rollback keeps promoted values', () => {
	let kg: KgTestDatabase;
	let db: KgDb;
	const IPFS = kgTestNodeId(10);
	const TERM = kgTestNodeId(11);
	const cid = 'bafkreiddr2xcndrxhusfh7ozezlgsnyoekhhveb4uby4vasabh2ywxcv74';
	const resolvedDocument = {
		'@context': 'https://schema.org',
		'@type': 'Thing',
		name: 'has type',
		description: 'The type of the subject.',
	};
	const definedTerm = {
		'@context': 'https://schema.org',
		'@type': 'DefinedTerm',
		name: 'keywords',
		url: 'https://schema.org/keywords',
	};

	beforeAll(async () => {
		kg = await createKgTestDatabase();
		db = kg.connection.db;
		const completed = {
			parseStatus: 'completed',
			classificationStatus: 'completed',
			enrichmentStatus: 'completed',
		} as const;
		// The two rows as this change leaves them.
		await insertKgTestNodes(db, [
			{
				...completed,
				id: IPFS,
				rawType: 'ipfs_uri',
				data: `ipfs://${cid}`,
				dataResolved: resolvedDocument,
				searchText: 'has type The type of the subject.',
				classificationType: 'Thing',
				parseResult: {
					kind: 'ipfs',
					revision: 4,
					normalizedInput: `ipfs://${cid}`,
					canonicalId: `ipfs://${cid}`,
					identifiers: { cid },
					ipfs: { cid, status: 'resolved' },
				},
			},
			{
				...completed,
				id: TERM,
				rawType: 'http_uri',
				data: 'https://schema.org/keywords',
				dataResolved: definedTerm,
				searchText: 'keywords',
				classificationType: 'DefinedTerm',
				parseResult: { kind: 'url', revision: 4, normalizedInput: 'https://schema.org/keywords' },
			},
		]);
	});
	afterAll(async () => {
		await kg?.drop();
	});

	async function reparseWithPreviousVersion(
		id: string,
		previous: { parseResult: unknown; searchText: string }
	) {
		await requeueNodeProcessingStage(db, { stage: 'parse', nodeId: id, reason: 'rollback' });
		const claimed = await claimNodeProcessingStage(db, {
			stage: 'parse',
			nodeId: id,
			workerId: 'previous-parse-worker',
			leaseMs: LEASE_MS,
		});
		const runId = (claimed?.processingMeta as Record<string, string>).parseRunId!;
		// The previous version supplies a parse result and a search text, and
		// neither dataResolved nor rawType.
		await completeNodeProcessingStage(db, {
			stage: 'parse',
			nodeId: id,
			runId,
			data: previous.parseResult,
			promotedFields: { searchText: previous.searchText },
		});
	}

	test('a previous-version parse keeps data_resolved and raw_type and writes its own result', async () => {
		const ipfsBefore = await nodeRow(db, IPFS);
		const termBefore = await nodeRow(db, TERM);
		const previousIpfs = {
			kind: 'ipfs',
			normalizedInput: `ipfs://${cid}`,
			canonicalId: `ipfs://${cid}`,
			identifiers: { cid },
			hints: { gatewayUrl: `https://ipfs.io/ipfs/${cid}` },
		};
		const previousTerm = {
			kind: 'url',
			normalizedInput: 'https://schema.org/keywords',
			canonicalId: 'https://schema.org/keywords',
			hints: { host: 'schema.org', path: '/keywords', scheme: 'https' },
		};
		await reparseWithPreviousVersion(IPFS, { parseResult: previousIpfs, searchText: cid });
		await reparseWithPreviousVersion(TERM, {
			parseResult: previousTerm,
			searchText: 'https://schema.org/keywords',
		});

		for (const [id, before, previous, searchText] of [
			[IPFS, ipfsBefore, previousIpfs, cid],
			[TERM, termBefore, previousTerm, 'https://schema.org/keywords'],
		] as const) {
			const after = await nodeRow(db, id);
			expect(after.dataResolved).toEqual(before.dataResolved);
			expect(after.rawType).toBe(before.rawType);
			expect(after.classificationType).toBe(before.classificationType);
			expect(after.parseResult).toEqual(previous);
			expect(after.searchText).toBe(searchText);
		}
	});

	test('an enrichment completion without promoted fields keeps data_resolved', async () => {
		const before = await nodeRow(db, IPFS);
		const claimed = await claimNodeProcessingStage(db, {
			stage: 'enrichment',
			nodeId: IPFS,
			workerId: 'previous-enrichment-worker',
			leaseMs: LEASE_MS,
		});
		const runId = (claimed?.processingMeta as Record<string, string>).enrichmentRunId!;
		await completeNodeProcessingStage(db, { stage: 'enrichment', nodeId: IPFS, runId });
		const after = await nodeRow(db, IPFS);
		expect(after.enrichmentStatus).toBe('completed');
		expect(after.dataResolved).toEqual(before.dataResolved);
		expect(after.dataResolved).toEqual(resolvedDocument);
	});
});
