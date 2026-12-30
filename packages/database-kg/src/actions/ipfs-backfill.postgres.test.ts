import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';

import type { KgDb } from '../client';
import { ipfsDocuments } from '../schema';
import {
	createKgTestDatabase,
	insertKgTestNodes,
	type KgTestDatabase,
	type KgTestNodeInput,
	kgTestNodeId,
	kgTestServerUrl,
} from '../testing/kg-test-db';
import {
	type IpfsSliceSnapshot,
	listIpfsNodeDataPage,
	listStaleParseRows,
	readIpfsSliceQuery,
	readIpfsSliceSnapshot,
	rereadStaleParseRows,
} from './ipfs-backfill';
import { claimDueIpfsDocuments } from './ipfs-documents';

const describeWithKg = kgTestServerUrl() ? describe : describe.skip;

/** The revision this suite treats as current; the reads take it as input. */
const REVISION = 4;
const T0 = new Date('2026-12-04T00:00:00.000Z');
const cid = (n: number) => `bafkslice${String(n).padStart(4, '0')}`;
const id = kgTestNodeId;

/** A node parsed at the current revision with its IPFS status. */
function parsedIpfsNode(n: number, documentCid = cid(n), status = 'pending'): KgTestNodeInput {
	return {
		id: id(n),
		rawType: 'ipfs_uri',
		data: `ipfs://${documentCid}`,
		parseStatus: 'completed',
		parseResult: {
			kind: 'ipfs',
			revision: REVISION,
			identifiers: { cid: documentCid },
			ipfs: { cid: documentCid, status },
		},
	};
}

/** A requeued node: parse pending, no parse result. */
function requeuedIpfsNode(n: number): KgTestNodeInput {
	return { id: id(n), rawType: 'ipfs_uri', data: `ipfs://${cid(n)}`, parseStatus: 'pending' };
}

/** A node parsed by the previous version: no revision and no ipfs field. */
function previousShapeIpfsNode(n: number): KgTestNodeInput {
	return {
		id: id(n),
		rawType: 'ipfs_uri',
		data: `ipfs://${cid(n)}`,
		parseStatus: 'completed',
		parseResult: {
			kind: 'ipfs',
			normalizedInput: `ipfs://${cid(n)}`,
			canonicalId: `ipfs://${cid(n)}`,
			identifiers: { cid: cid(n) },
			hints: { gatewayUrl: 'https://gateway.example' },
		},
	};
}

async function seedDocuments(
	db: KgDb,
	cids: readonly string[],
	values: Partial<typeof ipfsDocuments.$inferInsert> = {}
): Promise<void> {
	if (cids.length === 0) return;
	await db.insert(ipfsDocuments).values(
		cids.map((value) => ({
			cid: value,
			codec: 'raw' as const,
			nextAttemptAt: T0,
			createdAt: T0,
			updatedAt: T0,
			...values,
		}))
	);
}

const range = (from: number, to: number) =>
	Array.from({ length: to - from + 1 }, (_, i) => from + i);
const SLICE = { after: '', through: id(20), revision: REVISION };

describeWithKg('IPFS backfill reads on Postgres', () => {
	let kg: KgTestDatabase;
	let db: KgDb;

	beforeAll(async () => {
		kg = await createKgTestDatabase();
		db = kg.connection.db;
	});
	afterAll(async () => {
		await kg?.drop();
	});
	beforeEach(async () => {
		await db.execute(sql`DELETE FROM kg.ipfs_documents`);
		await db.execute(sql`DELETE FROM kg.nodes`);
	});

	describe('slice query and snapshot', () => {
		test('delayed parsing: 15 of 20 requeued atoms unparsed, not ready', async () => {
			await insertKgTestNodes(db, [
				...range(1, 5).map((n) => parsedIpfsNode(n)),
				...range(6, 20).map(requeuedIpfsNode),
			]);
			await seedDocuments(db, range(1, 5).map(cid));
			expect(await readIpfsSliceQuery(db, SLICE)).toEqual({
				unparsed: 15,
				failed: 0,
				stale: 0,
				distinctCids: 5,
				cidRows: 5,
				resolvedRows: 0,
			});
			const snapshot = await readIpfsSliceSnapshot(db, { ...SLICE, now: T0 });
			expect(snapshot).toMatchObject({
				unparsed: 15,
				sliceCids: 5,
				cidRows: 5,
				candidates: range(1, 5).map(cid),
			});
		});

		test('failed parses count as unparsed and failed while cid_rows = distinct_cids = 5', async () => {
			await insertKgTestNodes(db, [
				...range(1, 5).map((n) => parsedIpfsNode(n)),
				...range(6, 20).map((n) => ({
					id: id(n),
					rawType: 'ipfs_uri',
					data: `ipfs://${cid(n)}`,
					parseStatus: 'failed',
					parseError: { code: 'PARSE_FAILED', message: 'failed', retriable: false },
				})),
			]);
			await seedDocuments(db, range(1, 5).map(cid));
			expect(await readIpfsSliceQuery(db, SLICE)).toEqual({
				unparsed: 15,
				failed: 15,
				stale: 0,
				distinctCids: 5,
				cidRows: 5,
				resolvedRows: 0,
			});
			expect(await readIpfsSliceSnapshot(db, { ...SLICE, now: T0 })).toMatchObject({
				unparsed: 15,
				sliceCids: 5,
				cidRows: 5,
			});
		});

		test('a completed node below the current revision is unparsed and stale until re-parsed', async () => {
			await insertKgTestNodes(db, [
				...range(1, 19).map((n) => parsedIpfsNode(n)),
				previousShapeIpfsNode(20),
			]);
			await seedDocuments(db, range(1, 19).map(cid));
			const expected = {
				unparsed: 1,
				failed: 0,
				stale: 1,
				distinctCids: 19,
				cidRows: 19,
				resolvedRows: 0,
			};
			expect(await readIpfsSliceQuery(db, SLICE)).toEqual(expected);
			expect(await readIpfsSliceSnapshot(db, { ...SLICE, now: T0 })).toMatchObject({
				unparsed: 1,
				sliceCids: 19,
				cidRows: 19,
			});

			// One revision below the current value counts the same way.
			await db.execute(sql`
				UPDATE kg.nodes SET parse_result = ${JSON.stringify(parsedIpfsNode(20).parseResult)}::jsonb
				  || jsonb_build_object('revision', ${REVISION - 1}::int)
				 WHERE id = ${id(20)}`);
			await seedDocuments(db, [cid(20)]);
			expect(await readIpfsSliceQuery(db, SLICE)).toMatchObject({ unparsed: 1, stale: 1 });

			// Re-parsed at the current revision.
			await db.execute(sql`
				UPDATE kg.nodes SET parse_result = ${JSON.stringify(parsedIpfsNode(20).parseResult)}::jsonb
				 WHERE id = ${id(20)}`);
			expect(await readIpfsSliceQuery(db, SLICE)).toMatchObject({
				unparsed: 0,
				stale: 0,
				distinctCids: 20,
				cidRows: 20,
			});
		});

		test('live claims on slice rows are counted', async () => {
			await insertKgTestNodes(
				db,
				range(1, 20).map((n) => parsedIpfsNode(n))
			);
			await seedDocuments(db, range(1, 20).map(cid));
			const claim = await claimDueIpfsDocuments(db, {
				now: T0,
				leaseMs: 60_000,
				batchSize: 8,
				candidateCids: range(1, 8).map(cid),
			});
			expect(claim.rows).toHaveLength(8);
			const snapshot = await readIpfsSliceSnapshot(db, { ...SLICE, now: T0 });
			expect(snapshot.liveClaims).toBe(8);
			expect(snapshot.candidates).toEqual(range(9, 20).map(cid));
			// After expiry the claims are no longer live and the rows are candidates again.
			const later = await readIpfsSliceSnapshot(db, {
				...SLICE,
				now: new Date(T0.getTime() + 60_001),
			});
			expect(later.liveClaims).toBe(0);
			expect(later.candidates).toEqual(range(1, 20).map(cid));
		});

		test('candidates are the due unresolved slice CIDs; unrelated due rows change nothing', async () => {
			const seedSlice = async () => {
				await insertKgTestNodes(
					db,
					range(1, 20).map((n) => parsedIpfsNode(n, cid(n), n <= 15 ? 'resolved' : 'pending'))
				);
				await seedDocuments(db, range(1, 15).map(cid), {
					status: 'resolved',
					block: new Uint8Array([1]),
					byteLength: 1,
					sourceGateway: 'gw.example',
					fetchedAt: T0,
				});
				await seedDocuments(db, range(16, 20).map(cid));
			};
			await seedSlice();
			const withoutUnrelated = await readIpfsSliceSnapshot(db, { ...SLICE, now: T0 });
			const queryWithout = await readIpfsSliceQuery(db, SLICE);

			await seedDocuments(db, range(100, 129).map(cid));
			const withUnrelated = await readIpfsSliceSnapshot(db, { ...SLICE, now: T0 });
			expect(withUnrelated).toEqual(withoutUnrelated);
			expect(await readIpfsSliceQuery(db, SLICE)).toEqual(queryWithout);
			expect(withUnrelated).toEqual({
				unparsed: 0,
				sliceCids: 20,
				cidRows: 20,
				resolvedBefore: 15,
				liveClaims: 0,
				cids: range(1, 20).map(cid),
				candidates: range(16, 20).map(cid),
			} satisfies IpfsSliceSnapshot);
			expect(queryWithout).toEqual({
				unparsed: 0,
				failed: 0,
				stale: 0,
				distinctCids: 20,
				cidRows: 20,
				resolvedRows: 15,
			});
		});

		test('nodes outside the range, non-ipfs data, rejected references and shared CIDs', async () => {
			await insertKgTestNodes(
				db,
				range(1, 4).map((n) => parsedIpfsNode(n))
			);
			await seedDocuments(db, range(1, 4).map(cid));
			const baseline = await readIpfsSliceSnapshot(db, { ...SLICE, now: T0 });
			const baselineQuery = await readIpfsSliceQuery(db, SLICE);

			await insertKgTestNodes(db, [
				// Outside the id range, unparsed and with a due row.
				requeuedIpfsNode(21),
				{ ...parsedIpfsNode(22, cid(22)) },
				// Inside the range but not ipfs:// data.
				{ id: id(5), data: 'https://example.com', parseStatus: 'pending' },
				{ id: id(6), data: 'plain text', parseStatus: 'failed' },
			]);
			await seedDocuments(db, [cid(22)]);
			expect(await readIpfsSliceSnapshot(db, { ...SLICE, now: T0 })).toEqual(baseline);
			expect(await readIpfsSliceQuery(db, SLICE)).toEqual(baselineQuery);

			// A rejected reference parses and counts as parsed, but adds no CID; a
			// second node on an existing CID adds no CID either.
			await insertKgTestNodes(db, [
				{
					id: id(7),
					rawType: 'ipfs_uri',
					data: `ipfs://${cid(7)}/index.json`,
					parseStatus: 'completed',
					parseResult: {
						kind: 'ipfs',
						revision: REVISION,
						identifiers: { cid: cid(7), path: '/index.json' },
						ipfs: { cid: cid(7), status: 'rejected', reason: 'path_unsupported' },
					},
				},
				parsedIpfsNode(8, cid(1)),
			]);
			expect(await readIpfsSliceSnapshot(db, { ...SLICE, now: T0 })).toEqual(baseline);
			expect(await readIpfsSliceQuery(db, SLICE)).toEqual(baselineQuery);
		});
	});

	describe('stale-parse selection', () => {
		test('pages completed nodes of the listed kinds below the revision and the IPFS recovery set', async () => {
			await insertKgTestNodes(db, [
				// Completed, previous shape (revision 1): stale.
				previousShapeIpfsNode(1),
				// Completed at the current revision: not stale.
				parsedIpfsNode(2),
				// Completed URL atom below the revision.
				{
					id: id(3),
					rawType: 'http_uri',
					data: 'https://a.example',
					parseStatus: 'completed',
					parseResult: { kind: 'url', revision: 2 },
				},
				// Completed plain string: kind not listed by default.
				{
					id: id(4),
					data: 'ipfs://not a cid',
					parseStatus: 'completed',
					parseResult: { kind: 'plain_string' },
				},
				// Failed and skipped ipfs:// nodes without a parse result: recovery candidates.
				{ id: id(5), rawType: 'ipfs_uri', data: `ipfs://${cid(5)}`, parseStatus: 'failed' },
				{ id: id(6), rawType: 'ipfs_uri', data: `ipfs://${cid(6)}`, parseStatus: 'skipped' },
				// Failed but not ipfs:// data: never in the recovery set.
				{ id: id(7), data: 'https://b.example', parseStatus: 'failed' },
				// Pending (already requeued): not selected.
				requeuedIpfsNode(8),
			]);
			const kinds = ['ipfs', 'url', 'json'];
			const all = await listStaleParseRows(db, { revision: REVISION, kinds, limit: 100 });
			expect(all.map((row) => [row.id, row.part])).toEqual([
				[id(1), 'completed'],
				[id(3), 'completed'],
				[id(5), 'recovery'],
				[id(6), 'recovery'],
			]);
			expect(all[2]).toEqual({ id: id(5), part: 'recovery', kind: null, data: `ipfs://${cid(5)}` });

			const page = await listStaleParseRows(db, {
				revision: REVISION,
				kinds,
				after: id(1),
				limit: 2,
			});
			expect(page.map((row) => row.id)).toEqual([id(3), id(5)]);

			const withoutIpfs = await listStaleParseRows(db, {
				revision: REVISION,
				kinds: ['url'],
				limit: 100,
			});
			expect(withoutIpfs.map((row) => row.id)).toEqual([id(3)]);

			const prefixed = await listStaleParseRows(db, {
				revision: REVISION,
				kinds: ['ipfs', 'plain_string'],
				dataPrefix: 'ipfs://',
				limit: 100,
			});
			expect(prefixed.map((row) => row.id)).toEqual([id(1), id(4), id(5), id(6)]);

			// The prefix is literal text: LIKE wildcards match nothing extra.
			expect(
				await listStaleParseRows(db, {
					revision: REVISION,
					kinds,
					dataPrefix: 'ipfs://%',
					limit: 100,
				})
			).toEqual([]);
		});

		test('re-reads waiting nodes and drops those that no longer match', async () => {
			await insertKgTestNodes(db, [
				previousShapeIpfsNode(1),
				previousShapeIpfsNode(2),
				{ id: id(3), rawType: 'ipfs_uri', data: `ipfs://${cid(3)}`, parseStatus: 'failed' },
				{ id: id(4), rawType: 'ipfs_uri', data: `ipfs://${cid(4)}`, parseStatus: 'skipped' },
			]);
			await db.execute(sql`
				UPDATE kg.nodes SET parse_result = ${JSON.stringify(parsedIpfsNode(2).parseResult)}::jsonb
				 WHERE id = ${id(2)}`);
			await db.execute(sql`UPDATE kg.nodes SET parse_status = 'pending' WHERE id = ${id(4)}`);
			const still = await rereadStaleParseRows(db, {
				revision: REVISION,
				kinds: ['ipfs'],
				ids: [id(1), id(2), id(3), id(4)],
			});
			expect(still.map((row) => [row.id, row.part])).toEqual([
				[id(1), 'completed'],
				[id(3), 'recovery'],
			]);
		});
	});

	describe('forecast page', () => {
		test('pages every ipfs:// node by id, whatever its parse state', async () => {
			await insertKgTestNodes(db, [
				previousShapeIpfsNode(1),
				requeuedIpfsNode(2),
				{ id: id(3), data: 'https://a.example' },
				{ id: id(4), data: 'ipfs://malformed uri' },
				parsedIpfsNode(5),
			]);
			const first = await listIpfsNodeDataPage(db, { limit: 2 });
			expect(first.map((row) => row.id)).toEqual([id(1), id(2)]);
			const second = await listIpfsNodeDataPage(db, { after: id(2), limit: 10 });
			expect(second).toEqual([
				{ id: id(4), data: 'ipfs://malformed uri' },
				{ id: id(5), data: `ipfs://${cid(5)}` },
			]);
		});
	});
});
