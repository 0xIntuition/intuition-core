import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';

import type { KgConnection, KgDb } from '../client';
import { type IpfsDocumentRow, ipfsDocuments } from '../schema';
import {
	createKgTestDatabase,
	insertKgTestNodes,
	type KgTestDatabase,
	kgTestNodeId,
	kgTestServerUrl,
} from '../testing/kg-test-db';
import {
	claimDueIpfsDocuments,
	countIpfsDocuments,
	getIpfsDocument,
	insertPendingIpfsDocument,
	listIpfsRequeueCandidates,
	listResolvedIpfsDocumentCids,
	recordCountedIpfsAttempt,
	recordDeferredIpfsAttempt,
	releaseIpfsDocumentClaims,
	renewIpfsDocumentClaims,
	resetCorruptIpfsDocument,
	resetDeferredIpfsDocuments,
	resetUnavailableIpfsDocuments,
	storeResolvedIpfsDocument,
} from './ipfs-documents';

const describeWithKg = kgTestServerUrl() ? describe : describe.skip;

const T0 = new Date('2026-12-04T00:00:00.000Z');
const LEASE_MS = 60_000;
const at = (ms: number) => new Date(T0.getTime() + ms);
const cid = (n: number) => `bafkcid${String(n).padStart(4, '0')}`;
const BLOCK = new Uint8Array([0x7b, 0x7d]);

/** Typed reads: timestamps as `Date`, the block as `Uint8Array`. */
async function rows(db: KgDb): Promise<IpfsDocumentRow[]> {
	return db.select().from(ipfsDocuments).orderBy(ipfsDocuments.cid);
}

async function row(db: KgDb, value: string): Promise<IpfsDocumentRow | undefined> {
	const [found] = await db.select().from(ipfsDocuments).where(eq(ipfsDocuments.cid, value));
	return found;
}

async function seedPending(db: KgDb, count: number, now = T0): Promise<void> {
	for (let n = 0; n < count; n += 1) {
		await insertPendingIpfsDocument(db, { cid: cid(n), codec: 'raw', now });
	}
}

/**
 * Insert a row in any state with raw SQL; the constraints still apply. The
 * timestamps default to T0, not the wall clock, so rows are due at T0.
 */
async function seedRow(db: KgDb, input: Record<string, unknown>): Promise<void> {
	const values: Record<string, unknown> = { next_attempt_at: T0, created_at: T0, updated_at: T0 };
	for (const [key, value] of Object.entries(input)) {
		values[key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)] = value;
	}
	const columns = Object.keys(values);
	await db.execute(
		sql.raw(
			`INSERT INTO kg.ipfs_documents (${columns.join(', ')}) VALUES (${columns
				.map((column) => literal(values[column]))
				.join(', ')})`
		)
	);
}

function literal(value: unknown): string {
	if (value === null) return 'NULL';
	if (value instanceof Date) return `'${value.toISOString()}'::timestamptz`;
	if (value instanceof Uint8Array) return `'\\x${Buffer.from(value).toString('hex')}'::bytea`;
	if (typeof value === 'number') return String(value);
	return `'${String(value).replaceAll("'", "''")}'`;
}

describeWithKg('kg.ipfs_documents on Postgres', () => {
	let kg: KgTestDatabase;
	let a: KgConnection;
	let b: KgConnection;

	beforeAll(async () => {
		kg = await createKgTestDatabase();
		a = kg.connection;
		b = kg.connect();
	});
	afterAll(async () => {
		await kg?.drop();
	});
	beforeEach(async () => {
		await a.db.execute(sql`DELETE FROM kg.ipfs_documents`);
		await a.db.execute(sql`DELETE FROM kg.nodes`);
	});

	describe('constraints', () => {
		test('reject a resolved row without a block', async () => {
			await expect(
				seedRow(a.db, { cid: cid(1), codec: 'raw', status: 'resolved' })
			).rejects.toThrow();
			await expect(
				seedRow(a.db, {
					cid: cid(1),
					codec: 'raw',
					status: 'resolved',
					byteLength: 2,
					sourceGateway: 'gw.example',
					fetched_at: T0,
				})
			).rejects.toThrow();
		});

		test('reject a claim token without an expiry, and an expiry without a token', async () => {
			await expect(
				seedRow(a.db, {
					cid: cid(1),
					codec: 'raw',
					claimToken: '00000000-0000-4000-8000-000000000006',
				})
			).rejects.toThrow();
			await expect(
				seedRow(a.db, { cid: cid(1), codec: 'raw', claim_expires_at: T0 })
			).rejects.toThrow();
		});

		test('reject a claim on a row that is not pending, a wrong length and unknown values', async () => {
			await expect(
				seedRow(a.db, {
					cid: cid(1),
					codec: 'raw',
					status: 'unavailable',
					claimToken: '00000000-0000-4000-8000-000000000006',
					claimExpiresAt: T0,
				})
			).rejects.toThrow();
			await expect(
				seedRow(a.db, {
					cid: cid(1),
					codec: 'raw',
					status: 'resolved',
					block: BLOCK,
					byteLength: 3,
					sourceGateway: 'gw.example',
					fetched_at: T0,
				})
			).rejects.toThrow();
			await expect(seedRow(a.db, { cid: cid(1), codec: 'cbor' })).rejects.toThrow();
			await expect(seedRow(a.db, { cid: cid(1), codec: 'raw', status: 'gone' })).rejects.toThrow();
		});

		test('accept a well-formed resolved row', async () => {
			await seedRow(a.db, {
				cid: cid(1),
				codec: 'raw',
				status: 'resolved',
				block: BLOCK,
				byteLength: 2,
				sourceGateway: 'gw.example',
				fetched_at: T0,
			});
			const stored = await getIpfsDocument(a.db, { cid: cid(1) });
			expect(stored?.status).toBe('resolved');
			expect(stored?.block).toEqual(BLOCK);
		});
	});

	describe('pending insert', () => {
		test('inserts once and never touches an existing row', async () => {
			expect(
				await insertPendingIpfsDocument(a.db, { cid: cid(1), codec: 'dag-pb', now: T0 })
			).toEqual({
				inserted: true,
			});
			expect(
				await insertPendingIpfsDocument(a.db, { cid: cid(1), codec: 'raw', now: at(1000) })
			).toEqual({ inserted: false });
			const stored = await row(a.db, cid(1));
			expect(stored).toMatchObject({
				status: 'pending',
				codec: 'dag-pb',
				attempts: 0,
				deferrals: 0,
			});
			expect(stored!.nextAttemptAt.toISOString()).toBe(T0.toISOString());
		});

		test('commits or rolls back with the caller transaction', async () => {
			await expect(
				a.db.transaction(async (tx) => {
					await insertPendingIpfsDocument(tx, { cid: cid(2), codec: 'raw', now: T0 });
					throw new Error('parse completion failed');
				})
			).rejects.toThrow('parse completion failed');
			expect(await row(a.db, cid(2))).toBeUndefined();
		});
	});

	describe('claims on two connections', () => {
		test('a locked claim is skipped by a concurrent claim, so the two sets are disjoint', async () => {
			await seedPending(a.db, 10);
			let second: Awaited<ReturnType<typeof claimDueIpfsDocuments>> | undefined;
			const first = await a.db.transaction(async (tx) => {
				const claimed = await claimDueIpfsDocuments(tx, {
					now: T0,
					leaseMs: LEASE_MS,
					batchSize: 5,
				});
				second = await claimDueIpfsDocuments(b.db, { now: T0, leaseMs: LEASE_MS, batchSize: 10 });
				return claimed;
			});
			const firstCids = first.rows.map((r) => r.cid);
			const secondCids = second?.rows.map((r) => r.cid) ?? [];
			expect(firstCids).toHaveLength(5);
			expect(secondCids).toHaveLength(5);
			expect(firstCids.filter((c) => secondCids.includes(c))).toEqual([]);
			for (const value of firstCids) {
				expect((await row(a.db, value))?.claimToken).toBe(first.token);
			}
		});

		test('claims in deferrals, next attempt, cid order and never moves next_attempt_at', async () => {
			await seedRow(a.db, { cid: cid(1), codec: 'raw', deferrals: 2, next_attempt_at: at(-5000) });
			await seedRow(a.db, { cid: cid(2), codec: 'raw', deferrals: 0, next_attempt_at: at(-1000) });
			await seedRow(a.db, { cid: cid(3), codec: 'raw', deferrals: 0, next_attempt_at: at(-2000) });
			await seedRow(a.db, { cid: cid(4), codec: 'raw', deferrals: 0, next_attempt_at: at(5000) });
			await seedRow(a.db, {
				cid: cid(5),
				codec: 'raw',
				status: 'unavailable',
				next_attempt_at: at(-9000),
			});
			const claim = await claimDueIpfsDocuments(a.db, { now: T0, leaseMs: LEASE_MS, batchSize: 2 });
			expect(claim.rows.map((r) => r.cid)).toEqual([cid(3), cid(2)]);
			expect((await row(a.db, cid(3)))!.nextAttemptAt.toISOString()).toBe(at(-2000).toISOString());
			const rest = await claimDueIpfsDocuments(a.db, { now: T0, leaseMs: LEASE_MS, batchSize: 10 });
			expect(rest.rows.map((r) => r.cid)).toEqual([cid(1)]);
		});

		test('renewal keeps a live claim; an expired owner loses the rows and its writes are stale', async () => {
			await seedPending(a.db, 10);
			const first = await claimDueIpfsDocuments(a.db, {
				now: T0,
				leaseMs: LEASE_MS,
				batchSize: 50,
			});
			const held = first.rows.map((r) => r.cid);
			expect(held).toHaveLength(10);

			const renewed = await renewIpfsDocumentClaims(a.db, {
				token: first.token,
				cids: held,
				now: at(20_000),
				leaseMs: LEASE_MS,
			});
			expect(renewed.renewed).toEqual(held);
			// Still held at the original expiry, because of the renewal.
			expect(
				(
					await claimDueIpfsDocuments(b.db, {
						now: at(LEASE_MS + 1),
						leaseMs: LEASE_MS,
						batchSize: 50,
					})
				).rows
			).toEqual([]);

			// The first owner stops renewing; after its expiry another owner claims every row.
			const expiry = 20_000 + LEASE_MS;
			const second = await claimDueIpfsDocuments(b.db, {
				now: at(expiry + 1),
				leaseMs: LEASE_MS,
				batchSize: 50,
			});
			expect(second.rows.map((r) => r.cid)).toEqual(held);

			// The first owner can no longer renew or write.
			expect(
				(
					await renewIpfsDocumentClaims(a.db, {
						token: first.token,
						cids: held,
						now: at(expiry + 2),
						leaseMs: LEASE_MS,
					})
				).renewed
			).toEqual([]);
			const target = held[0]!;
			expect(
				await storeResolvedIpfsDocument(b.db, {
					cid: target,
					token: second.token,
					now: at(expiry + 3),
					block: BLOCK,
					sourceGateway: 'second.example',
				})
			).toEqual({ stale: false });
			const afterSecond = await row(a.db, target);
			expect(
				await storeResolvedIpfsDocument(a.db, {
					cid: target,
					token: first.token,
					now: at(expiry + 4),
					block: new Uint8Array([1, 2, 3]),
					sourceGateway: 'first.example',
				})
			).toEqual({ stale: true });
			expect(
				await recordCountedIpfsAttempt(a.db, {
					cid: held[1]!,
					token: first.token,
					now: at(expiry + 4),
					outcome: 'not_found',
				})
			).toEqual({ stale: true });
			expect(
				await recordDeferredIpfsAttempt(a.db, {
					cid: held[1]!,
					token: first.token,
					now: at(expiry + 4),
				})
			).toEqual({ stale: true });
			expect(await row(a.db, target)).toEqual(afterSecond);
			expect(afterSecond).toMatchObject({
				status: 'resolved',
				sourceGateway: 'second.example',
				claimToken: null,
				claimExpiresAt: null,
			});
			expect((await row(a.db, held[1]!))?.claimToken).toBe(second.token);
		});

		test('a write after the owner own expiry is stale even with the right token', async () => {
			await seedPending(a.db, 1);
			const claim = await claimDueIpfsDocuments(a.db, { now: T0, leaseMs: LEASE_MS, batchSize: 1 });
			expect(
				await recordDeferredIpfsAttempt(a.db, {
					cid: cid(0),
					token: claim.token,
					now: at(LEASE_MS),
				})
			).toEqual({ stale: true });
		});
	});

	describe('release', () => {
		test('clears a live claim and changes nothing else', async () => {
			await seedPending(a.db, 2);
			const claim = await claimDueIpfsDocuments(a.db, { now: T0, leaseMs: LEASE_MS, batchSize: 2 });
			const before = (await row(a.db, cid(0)))!;
			const released = await releaseIpfsDocumentClaims(a.db, {
				token: claim.token,
				cids: [cid(0), cid(1)],
				now: at(1000),
			});
			expect(released.released).toEqual([cid(0), cid(1)]);
			const after = await row(a.db, cid(0));
			expect(after).toEqual({
				...before,
				claimToken: null,
				claimExpiresAt: null,
				updatedAt: at(1000),
			});
		});

		test('leaves an expired claim in place, and another owner claims the row at once', async () => {
			await seedPending(a.db, 1);
			const claim = await claimDueIpfsDocuments(a.db, { now: T0, leaseMs: LEASE_MS, batchSize: 1 });
			const before = await row(a.db, cid(0));
			expect(
				(
					await releaseIpfsDocumentClaims(a.db, {
						token: claim.token,
						cids: [cid(0)],
						now: at(LEASE_MS + 1),
					})
				).released
			).toEqual([]);
			expect(await row(a.db, cid(0))).toEqual(before);
			const next = await claimDueIpfsDocuments(b.db, {
				now: at(LEASE_MS + 1),
				leaseMs: LEASE_MS,
				batchSize: 1,
			});
			expect(next.rows.map((r) => r.cid)).toEqual([cid(0)]);
		});
	});

	describe('counted and deferred attempts', () => {
		test('count with doubling backoff and become unavailable at the eighth attempt', async () => {
			await seedPending(a.db, 1);
			let now = T0;
			for (let attempt = 1; attempt <= 8; attempt += 1) {
				const claim = await claimDueIpfsDocuments(a.db, { now, leaseMs: LEASE_MS, batchSize: 1 });
				expect(claim.rows).toHaveLength(1);
				const result = await recordCountedIpfsAttempt(a.db, {
					cid: cid(0),
					token: claim.token,
					now,
					outcome: attempt === 8 ? 'oversized' : 'not_found',
				});
				expect(result).toEqual({
					stale: false,
					status: attempt === 8 ? 'unavailable' : 'pending',
					attempts: attempt,
				});
				const stored = await row(a.db, cid(0));
				const delayMs = Math.min(24 * 3_600_000, 5 * 60_000 * 2 ** (attempt - 1));
				expect(stored!.nextAttemptAt.getTime()).toBe(now.getTime() + delayMs);
				expect(stored).toMatchObject({ deferrals: 0, claimToken: null, claimExpiresAt: null });
				now = new Date(now.getTime() + delayMs);
			}
			expect(await row(a.db, cid(0))).toMatchObject({
				status: 'unavailable',
				attempts: 8,
				lastOutcome: 'oversized',
			});
			expect(
				(await claimDueIpfsDocuments(a.db, { now: at(10 ** 10), leaseMs: LEASE_MS, batchSize: 1 }))
					.rows
			).toEqual([]);
		});

		test('a counted attempt resets deferrals', async () => {
			await seedRow(a.db, {
				cid: cid(1),
				codec: 'raw',
				deferrals: 4,
				attempts: 1,
				last_outcome: 'not_found',
			});
			const claim = await claimDueIpfsDocuments(a.db, { now: T0, leaseMs: LEASE_MS, batchSize: 1 });
			await recordCountedIpfsAttempt(a.db, {
				cid: cid(1),
				token: claim.token,
				now: T0,
				outcome: 'hash_mismatch',
			});
			expect(await row(a.db, cid(1))).toMatchObject({
				attempts: 2,
				deferrals: 0,
				lastOutcome: 'hash_mismatch',
			});
		});

		test('defer with a capped doubling delay and keep attempts and the last outcome', async () => {
			await seedRow(a.db, { cid: cid(1), codec: 'raw', attempts: 3, last_outcome: 'not_found' });
			await seedRow(a.db, { cid: cid(2), codec: 'raw', deferrals: 15 });
			await seedRow(a.db, { cid: cid(3), codec: 'raw', deferrals: 5000 });
			const claim = await claimDueIpfsDocuments(a.db, { now: T0, leaseMs: LEASE_MS, batchSize: 3 });
			for (const value of [cid(1), cid(2), cid(3)]) {
				expect(
					(await recordDeferredIpfsAttempt(a.db, { cid: value, token: claim.token, now: T0 })).stale
				).toBe(false);
			}
			const first = await row(a.db, cid(1));
			expect(first).toMatchObject({
				attempts: 3,
				deferrals: 1,
				lastOutcome: 'not_found',
				status: 'pending',
			});
			expect(first!.nextAttemptAt.getTime()).toBe(T0.getTime() + 30_000);
			expect((await row(a.db, cid(2)))!.nextAttemptAt.getTime()).toBe(T0.getTime() + 6 * 3_600_000);
			expect(await row(a.db, cid(3))).toMatchObject({ deferrals: 5001 });
		});
	});

	describe('resets', () => {
		test('the corruption reset clears a resolved row and matches nothing else', async () => {
			await seedRow(a.db, {
				cid: cid(1),
				codec: 'raw',
				status: 'resolved',
				block: BLOCK,
				byteLength: 2,
				sourceGateway: 'gw.example',
				fetched_at: T0,
				attempts: 3,
				deferrals: 1,
			});
			await seedRow(a.db, { cid: cid(2), codec: 'raw', attempts: 2 });
			const pendingBefore = await row(a.db, cid(2));
			expect(await resetCorruptIpfsDocument(a.db, { cid: cid(1), now: at(5000) })).toEqual({
				reset: true,
			});
			expect(await resetCorruptIpfsDocument(a.db, { cid: cid(1), now: at(6000) })).toEqual({
				reset: false,
			});
			expect(await resetCorruptIpfsDocument(a.db, { cid: cid(2), now: at(6000) })).toEqual({
				reset: false,
			});
			expect(await row(a.db, cid(1))).toMatchObject({
				status: 'pending',
				block: null,
				byteLength: null,
				attempts: 0,
				deferrals: 0,
				lastOutcome: 'cache_corrupt',
				nextAttemptAt: at(5000),
			});
			expect(await row(a.db, cid(2))).toEqual(pendingBefore);
		});

		test('retry-unavailable and retry-deferred change only the rows they name', async () => {
			const liveToken = '00000000-0000-4000-8000-000000000006';
			const expiredToken = '00000000-0000-4000-8000-000000000005';
			await seedRow(a.db, {
				cid: cid(1),
				codec: 'raw',
				status: 'unavailable',
				attempts: 8,
				last_outcome: 'not_found',
				next_attempt_at: at(3_600_000),
			});
			// Pending, zero deferrals, a future counted-attempt deadline: never reset.
			await seedRow(a.db, {
				cid: cid(2),
				codec: 'raw',
				attempts: 2,
				last_outcome: 'not_found',
				next_attempt_at: at(600_000),
			});
			// Deferred, no claim: retry-deferred resets it.
			await seedRow(a.db, {
				cid: cid(3),
				codec: 'raw',
				deferrals: 3,
				next_attempt_at: at(240_000),
			});
			// Deferred under a live claim: unchanged.
			await seedRow(a.db, {
				cid: cid(4),
				codec: 'raw',
				deferrals: 2,
				next_attempt_at: at(60_000),
				claim_token: liveToken,
				claim_expires_at: at(30_000),
			});
			// Deferred under an expired claim: reset, claim columns kept.
			await seedRow(a.db, {
				cid: cid(5),
				codec: 'raw',
				deferrals: 2,
				next_attempt_at: at(60_000),
				claim_token: expiredToken,
				claim_expires_at: at(-1),
			});
			await seedRow(a.db, {
				cid: cid(6),
				codec: 'raw',
				status: 'resolved',
				block: BLOCK,
				byte_length: 2,
				source_gateway: 'gw.example',
				fetched_at: T0,
			});
			const before = await rows(a.db);
			const now = at(1000);

			expect(await resetDeferredIpfsDocuments(a.db, { now })).toEqual({ reset: 2 });
			const afterDeferred = await rows(a.db);
			for (const [index, value] of before.entries()) {
				const changed = afterDeferred[index];
				if (value.cid === cid(3) || value.cid === cid(5)) {
					expect(changed).toEqual({ ...value, deferrals: 0, nextAttemptAt: now, updatedAt: now });
				} else {
					expect(changed).toEqual(value);
				}
			}

			expect(await resetUnavailableIpfsDocuments(a.db, { now })).toEqual({ reset: 1 });
			const afterUnavailable = await rows(a.db);
			for (const [index, value] of afterDeferred.entries()) {
				const changed = afterUnavailable[index];
				if (value.cid === cid(1)) {
					expect(changed).toEqual({
						...value,
						status: 'pending',
						attempts: 0,
						deferrals: 0,
						nextAttemptAt: now,
						updatedAt: now,
					});
				} else {
					expect(changed).toEqual(value);
				}
			}
		});
	});

	describe('reads', () => {
		test('counts rows by status with due and deferred', async () => {
			await seedRow(a.db, { cid: cid(1), codec: 'raw' });
			await seedRow(a.db, { cid: cid(2), codec: 'raw', deferrals: 1, next_attempt_at: at(1000) });
			await seedRow(a.db, {
				cid: cid(3),
				codec: 'raw',
				claim_token: '00000000-0000-4000-8000-000000000006',
				claim_expires_at: at(1000),
			});
			await seedRow(a.db, { cid: cid(4), codec: 'raw', status: 'unavailable', attempts: 8 });
			await seedRow(a.db, {
				cid: cid(5),
				codec: 'raw',
				status: 'resolved',
				block: BLOCK,
				byte_length: 2,
				source_gateway: 'gw.example',
				fetched_at: T0,
			});
			expect(await countIpfsDocuments(a.db, { now: T0 })).toEqual({
				pending: 3,
				resolved: 1,
				unavailable: 1,
				due: 1,
				deferred: 1,
			});
			expect(
				await listResolvedIpfsDocumentCids(a.db, { cids: [cid(5), cid(1), 'bafkabsent'] })
			).toEqual([cid(5)]);
		});

		test('selects requeue candidates whose settled row differs from the node, filtered by CID', async () => {
			const ipfsNode = (
				n: number,
				status: string,
				documentCid: string,
				parseStatus = 'completed'
			) => ({
				id: kgTestNodeId(n),
				rawType: 'ipfs_uri',
				data: `ipfs://${documentCid}`,
				parseStatus,
				parseResult:
					parseStatus === 'completed'
						? {
								kind: 'ipfs',
								identifiers: { cid: documentCid },
								ipfs: { cid: documentCid, status },
							}
						: null,
			});
			await seedRow(a.db, {
				cid: cid(1),
				codec: 'raw',
				status: 'resolved',
				block: BLOCK,
				byte_length: 2,
				source_gateway: 'gw.example',
				fetched_at: T0,
			});
			await seedRow(a.db, { cid: cid(2), codec: 'raw', status: 'unavailable', attempts: 8 });
			await seedRow(a.db, { cid: cid(3), codec: 'raw' });
			await insertKgTestNodes(a.db, [
				ipfsNode(1, 'pending', cid(1)),
				ipfsNode(2, 'pending', cid(2)),
				ipfsNode(3, 'unavailable', cid(2)),
				ipfsNode(4, 'unavailable', cid(1)),
				ipfsNode(5, 'pending', cid(3)),
				ipfsNode(6, 'pending', cid(1), 'pending'),
				ipfsNode(7, 'resolved', cid(1)),
				{ ...ipfsNode(8, 'pending', cid(1)), rawType: 'string' },
			]);
			const global = await listIpfsRequeueCandidates(a.db, { limit: 200 });
			expect(global.sort((x, y) => x.nodeId.localeCompare(y.nodeId))).toEqual([
				{ nodeId: kgTestNodeId(1), documentStatus: 'resolved' },
				{ nodeId: kgTestNodeId(2), documentStatus: 'unavailable' },
				{ nodeId: kgTestNodeId(4), documentStatus: 'resolved' },
			]);
			expect(await listIpfsRequeueCandidates(a.db, { limit: 200, cids: [cid(2)] })).toEqual([
				{ nodeId: kgTestNodeId(2), documentStatus: 'unavailable' },
			]);
			expect(await listIpfsRequeueCandidates(a.db, { limit: 200, cids: [] })).toEqual([]);
			expect(await listIpfsRequeueCandidates(a.db, { limit: 2 })).toHaveLength(2);
		});
	});
});
