import { describe, expect, test } from 'bun:test';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
	claimDueIpfsDocuments,
	listIpfsRequeueCandidates,
	recordCountedIpfsAttempt,
	recordDeferredIpfsAttempt,
	releaseIpfsDocumentClaims,
	renewIpfsDocumentClaims,
	resetCorruptIpfsDocument,
	resetDeferredIpfsDocuments,
	resetUnavailableIpfsDocuments,
	storeResolvedIpfsDocument,
} from './ipfs-documents';
import type { KgActionDb } from './types';

const dialect = new PgDialect();
const NOW = new Date('2026-12-04T00:00:00.000Z');
const TOKEN = '00000000-0000-4000-8000-000000000001';
const CID = 'bafkreiddr2xcndrxhusfh7ozezlgsnyoekhhveb4uby4vasabh2ywxcv74';

type Captured = { sql: string; params: unknown[] };

/** A fake `db` whose `execute` records the rendered statement and returns `rows`. */
function executingDb(rows: Record<string, unknown>[] = []) {
	const queries: Captured[] = [];
	const db = {
		async execute(query: SQL) {
			const rendered = dialect.sqlToQuery(query);
			queries.push({ sql: rendered.sql.replace(/\s+/g, ' ').trim(), params: rendered.params });
			return rows;
		},
	} as unknown as KgActionDb;
	return { db, queries };
}

const GUARD =
	/WHERE cid = \$\d+ AND claim_token = \$\d+::uuid AND claim_expires_at > \$\d+::timestamptz/;
const CLEARS_CLAIM = /claim_token = NULL, claim_expires_at = NULL, updated_at = \$\d+::timestamptz/;

describe('claimDueIpfsDocuments', () => {
	test('claims due, unclaimed pending rows in claim order with SKIP LOCKED', async () => {
		const { db, queries } = executingDb([
			{ cid: 'b', codec: 'raw', attempts: 0, deferrals: 1, next_attempt_at: NOW.toISOString() },
			{ cid: 'a', codec: 'dag-pb', attempts: 2, deferrals: 0, next_attempt_at: NOW.toISOString() },
		]);
		const claim = await claimDueIpfsDocuments(db, { now: NOW, leaseMs: 60_000, batchSize: 50 });

		const [query] = queries;
		expect(query?.sql).toContain(
			"WHERE status = 'pending' AND next_attempt_at <= $4::timestamptz AND (claim_expires_at IS NULL OR claim_expires_at <= $5::timestamptz)"
		);
		expect(query?.sql).toContain(
			'ORDER BY deferrals, next_attempt_at, cid LIMIT $6 FOR UPDATE SKIP LOCKED'
		);
		expect(query?.sql).not.toContain('next_attempt_at =');
		expect(query?.params).toEqual([
			claim.token,
			'2026-12-04T00:01:00.000Z',
			NOW.toISOString(),
			NOW.toISOString(),
			NOW.toISOString(),
			50,
		]);
		expect(claim.expiresAt.toISOString()).toBe('2026-12-04T00:01:00.000Z');
		expect(claim.rows.map((row) => row.cid)).toEqual(['a', 'b']);
	});

	test('gives every call its own token', async () => {
		const { db } = executingDb();
		const first = await claimDueIpfsDocuments(db, { now: NOW, leaseMs: 60_000, batchSize: 1 });
		const second = await claimDueIpfsDocuments(db, { now: NOW, leaseMs: 60_000, batchSize: 1 });
		expect(first.token).not.toBe(second.token);
	});

	test('restricts a slice claim to its candidates as one array parameter', async () => {
		const { db, queries } = executingDb();
		await claimDueIpfsDocuments(db, {
			now: NOW,
			leaseMs: 60_000,
			batchSize: 50,
			candidateCids: ['c1', 'c2'],
		});
		expect(queries[0]?.sql).toContain('AND cid = ANY ($6::text[])');
		expect(queries[0]?.params).toContainEqual(['c1', 'c2']);
	});

	test('claims nothing for an empty candidate list without a query', async () => {
		const { db, queries } = executingDb();
		const claim = await claimDueIpfsDocuments(db, {
			now: NOW,
			leaseMs: 60_000,
			batchSize: 50,
			candidateCids: [],
		});
		expect(claim.rows).toEqual([]);
		expect(queries).toHaveLength(0);
	});

	test('rejects a batch outside 1 to 1000 and a lease under a second', async () => {
		const { db } = executingDb();
		await expect(
			claimDueIpfsDocuments(db, { now: NOW, leaseMs: 60_000, batchSize: 0 })
		).rejects.toThrow();
		await expect(
			claimDueIpfsDocuments(db, { now: NOW, leaseMs: 60_000, batchSize: 1001 })
		).rejects.toThrow();
		await expect(
			claimDueIpfsDocuments(db, { now: NOW, leaseMs: 999, batchSize: 1 })
		).rejects.toThrow();
	});
});

describe('guarded result writes', () => {
	test('renewal matches token, CIDs and a live claim and moves only the expiry', async () => {
		const { db, queries } = executingDb([{ cid: CID }]);
		const result = await renewIpfsDocumentClaims(db, {
			token: TOKEN,
			cids: [CID],
			now: NOW,
			leaseMs: 30_000,
		});
		expect(queries[0]?.sql).toBe(
			'UPDATE kg.ipfs_documents SET claim_expires_at = $1::timestamptz WHERE claim_token = $2::uuid AND cid = ANY ($3::text[]) AND claim_expires_at > $4::timestamptz RETURNING cid'
		);
		expect(result).toEqual({ renewed: [CID], expiresAt: new Date('2026-12-04T00:00:30.000Z') });
	});

	test('every result write carries the guard and clears the claim', async () => {
		const writes: [string, (db: KgActionDb) => Promise<unknown>][] = [
			[
				'resolved',
				(db) =>
					storeResolvedIpfsDocument(db, {
						cid: CID,
						token: TOKEN,
						now: NOW,
						block: new Uint8Array([1, 2, 3]),
						sourceGateway: 'gateway.example',
					}),
			],
			[
				'counted',
				(db) =>
					recordCountedIpfsAttempt(db, { cid: CID, token: TOKEN, now: NOW, outcome: 'not_found' }),
			],
			['deferred', (db) => recordDeferredIpfsAttempt(db, { cid: CID, token: TOKEN, now: NOW })],
		];
		for (const [, write] of writes) {
			const { db, queries } = executingDb();
			await write(db);
			expect(queries[0]?.sql).toMatch(GUARD);
			expect(queries[0]?.sql).toMatch(CLEARS_CLAIM);
		}

		const { db, queries } = executingDb();
		await releaseIpfsDocumentClaims(db, { token: TOKEN, cids: [CID], now: NOW });
		expect(queries[0]?.sql).toBe(
			'UPDATE kg.ipfs_documents SET claim_token = NULL, claim_expires_at = NULL, updated_at = $1::timestamptz WHERE cid = ANY ($2::text[]) AND claim_token = $3::uuid AND claim_expires_at > $4::timestamptz RETURNING cid'
		);
	});

	test('a write that matches no row reports stale', async () => {
		const { db } = executingDb([]);
		expect(
			await storeResolvedIpfsDocument(db, {
				cid: CID,
				token: TOKEN,
				now: NOW,
				block: new Uint8Array([1]),
				sourceGateway: 'gateway.example',
			})
		).toEqual({ stale: true });
		expect(
			await recordCountedIpfsAttempt(db, { cid: CID, token: TOKEN, now: NOW, outcome: 'oversized' })
		).toEqual({ stale: true });
		expect(await recordDeferredIpfsAttempt(db, { cid: CID, token: TOKEN, now: NOW })).toEqual({
			stale: true,
		});
		expect(await releaseIpfsDocumentClaims(db, { token: TOKEN, cids: [CID], now: NOW })).toEqual({
			released: [],
		});
	});

	test('stores the block with its length and a bare host', async () => {
		const { db, queries } = executingDb([{ cid: CID }]);
		await storeResolvedIpfsDocument(db, {
			cid: CID,
			token: TOKEN,
			now: NOW,
			block: new Uint8Array([7, 8, 9, 10]),
			sourceGateway: 'gateway.example:8443',
		});
		expect(queries[0]?.sql).toContain(
			"status = 'resolved', block = $1, byte_length = $2, source_gateway = $3, fetched_at = $4::timestamptz,"
		);
		expect(queries[0]?.params.slice(1, 3)).toEqual([4, 'gateway.example:8443']);
		expect(Buffer.isBuffer(queries[0]?.params[0])).toBe(true);
	});

	test('refuses a gateway URL, credentials or a path as the source', async () => {
		const { db, queries } = executingDb([{ cid: CID }]);
		for (const sourceGateway of [
			'https://gateway.example',
			'user:secret@gateway.example',
			'gateway.example/key/secret',
			'gateway.example?token=secret',
		]) {
			await expect(
				storeResolvedIpfsDocument(db, {
					cid: CID,
					token: TOKEN,
					now: NOW,
					block: new Uint8Array([1]),
					sourceGateway,
				})
			).rejects.toThrow('sourceGateway must be a host');
		}
		expect(queries).toHaveLength(0);
	});

	test('counts an attempt with the backoff and the unavailable threshold in one statement', async () => {
		const { db, queries } = executingDb([{ status: 'unavailable', attempts: 8 }]);
		const result = await recordCountedIpfsAttempt(db, {
			cid: CID,
			token: TOKEN,
			now: NOW,
			outcome: 'hash_mismatch',
		});
		expect(result).toEqual({ stale: false, status: 'unavailable', attempts: 8 });
		const sql = queries[0]?.sql ?? '';
		expect(sql).toContain('attempts = attempts + 1, deferrals = 0, last_outcome = $1');
		expect(sql).toContain(
			"least(interval '24 hours', interval '5 minutes' * power(2, least(attempts, 20)))"
		);
		expect(sql).toContain(
			"status = CASE WHEN attempts + 1 >= $3 THEN 'unavailable' ELSE 'pending' END"
		);
		expect(queries[0]?.params.slice(0, 3)).toEqual(['hash_mismatch', NOW.toISOString(), 8]);
	});

	test('rejects an outcome that does not count an attempt', async () => {
		const { db } = executingDb();
		await expect(
			recordCountedIpfsAttempt(db, {
				cid: CID,
				token: TOKEN,
				now: NOW,
				outcome: 'cache_corrupt' as never,
			})
		).rejects.toThrow();
		await expect(
			recordCountedIpfsAttempt(db, {
				cid: CID,
				token: 'not-a-token',
				now: NOW,
				outcome: 'not_found',
			})
		).rejects.toThrow('token');
	});

	test('defers with the capped exponential delay and leaves attempts alone', async () => {
		const { db, queries } = executingDb([{ deferrals: 3 }]);
		expect(await recordDeferredIpfsAttempt(db, { cid: CID, token: TOKEN, now: NOW })).toEqual({
			stale: false,
			deferrals: 3,
		});
		const sql = queries[0]?.sql ?? '';
		expect(sql).toContain(
			"deferrals = deferrals + 1, next_attempt_at = $1::timestamptz + least(interval '6 hours', interval '30 seconds' * power(2, least(deferrals, 20)))"
		);
		expect(sql).not.toContain('attempts =');
		expect(sql).not.toContain('last_outcome');
	});
});

describe('resets', () => {
	test('the corruption reset matches only a resolved row', async () => {
		const { db, queries } = executingDb([{ cid: CID }]);
		expect(await resetCorruptIpfsDocument(db, { cid: CID, now: NOW })).toEqual({ reset: true });
		expect(queries[0]?.sql).toContain("last_outcome = 'cache_corrupt'");
		expect(queries[0]?.sql).toContain("WHERE cid = $3 AND status = 'resolved'");
		expect(queries[0]?.sql).toContain('block = NULL');
	});

	test('retry-unavailable resets only unavailable rows', async () => {
		const { db, queries } = executingDb([{ cid: 'a' }, { cid: 'b' }]);
		expect(await resetUnavailableIpfsDocuments(db, { now: NOW })).toEqual({ reset: 2 });
		expect(queries[0]?.sql).toContain(
			"SET status = 'pending', attempts = 0, deferrals = 0, next_attempt_at = $1::timestamptz"
		);
		expect(queries[0]?.sql).toContain("WHERE status = 'unavailable'");
	});

	test('retry-deferred skips rows under a live claim and keeps the claim columns', async () => {
		const { db, queries } = executingDb([{ cid: 'a' }]);
		expect(await resetDeferredIpfsDocuments(db, { now: NOW })).toEqual({ reset: 1 });
		const sql = queries[0]?.sql ?? '';
		expect(sql).toContain(
			"WHERE status = 'pending' AND deferrals > 0 AND (claim_expires_at IS NULL OR claim_expires_at <= $3::timestamptz)"
		);
		expect(sql).not.toContain('claim_token');
		expect(sql).not.toContain('attempts');
	});
});

describe('listIpfsRequeueCandidates', () => {
	test('selects settled rows that differ from the node and filters by CID only when given', async () => {
		const global = executingDb([{ id: '0x01', status: 'resolved' }]);
		expect(await listIpfsRequeueCandidates(global.db, { limit: 200 })).toEqual([
			{ nodeId: '0x01', documentStatus: 'resolved' },
		]);
		const sql = global.queries[0]?.sql ?? '';
		expect(sql).toContain("n.parse_status = 'completed' AND n.raw_type = 'ipfs_uri'");
		expect(sql).toContain("n.parse_result->'ipfs'->>'status' IN ('pending', 'unavailable')");
		expect(sql).toContain("d.status IN ('resolved', 'unavailable')");
		expect(sql).toContain("d.status <> n.parse_result->'ipfs'->>'status'");
		expect(sql).not.toContain('ANY');
		expect(sql).toContain('LIMIT $1');

		const slice = executingDb();
		await listIpfsRequeueCandidates(slice.db, { limit: 200, cids: ['c1'] });
		expect(slice.queries[0]?.sql).toContain(
			"AND n.parse_result->'identifiers'->>'cid' = ANY ($1::text[])"
		);
	});
});
