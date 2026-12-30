import { describe, expect, test } from 'bun:test';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
	listIpfsNodeDataPage,
	listStaleParseRows,
	readIpfsSliceQuery,
	readIpfsSliceSnapshot,
	rereadStaleParseRows,
} from './ipfs-backfill';
import type { KgActionDb } from './types';

const dialect = new PgDialect();

function executingDb(rows: Record<string, unknown>[] = []) {
	const queries: { sql: string; params: unknown[] }[] = [];
	const db = {
		async execute(query: SQL) {
			const rendered = dialect.sqlToQuery(query);
			queries.push({ sql: rendered.sql.replace(/\s+/g, ' ').trim(), params: rendered.params });
			return rows;
		},
	} as unknown as KgActionDb;
	return { db, queries };
}

describe('stale-parse page reads', () => {
	test('read completed rows of the listed kinds and the IPFS recovery part in one id-ordered page', async () => {
		const { db, queries } = executingDb([
			{ id: '0x01', part: 'completed', kind: 'url', data: 'https://a.example' },
			{ id: '0x02', part: 'recovery', kind: null, data: 'ipfs://bafy' },
		]);
		const page = await listStaleParseRows(db, {
			revision: 4,
			kinds: ['ipfs', 'url', 'json'],
			after: '0x00',
			limit: 100,
		});
		expect(page).toEqual([
			{ id: '0x01', part: 'completed', kind: 'url', data: 'https://a.example' },
			{ id: '0x02', part: 'recovery', kind: null, data: 'ipfs://bafy' },
		]);
		const sql = queries[0]?.sql ?? '';
		expect(sql).toContain("n.parse_status = 'completed'");
		expect(sql).toContain("coalesce((n.parse_result->>'revision')::int, 1) < $1");
		expect(sql).toContain("n.parse_result->>'kind' = ANY ($2::text[])");
		expect(sql).toContain("n.parse_status IN ('failed', 'skipped')");
		expect(sql).toContain('UNION ALL');
		expect(sql).toMatch(/ORDER BY id LIMIT \$\d+$/);
		expect(queries[0]?.params).toContainEqual(['ipfs', 'url', 'json']);
		expect(queries[0]?.params).toContain('ipfs://');
	});

	test('leave the recovery part out unless ipfs is a listed kind', async () => {
		const { db, queries } = executingDb();
		await listStaleParseRows(db, { revision: 4, kinds: ['url', 'json'], limit: 100 });
		expect(queries[0]?.sql).not.toContain('UNION ALL');
		expect(queries[0]?.sql).not.toContain('n.id >');
	});

	test('apply the data prefix as a literal parameter, not a LIKE pattern', async () => {
		const { db, queries } = executingDb();
		await listStaleParseRows(db, {
			revision: 4,
			kinds: ['ipfs', 'plain_string'],
			dataPrefix: 'ipfs://%_',
			limit: 10,
		});
		expect(queries[0]?.sql).toContain('starts_with(n.data, $');
		expect(queries[0]?.sql).not.toMatch(/LIKE \$/);
		expect(queries[0]?.params.filter((param) => param === 'ipfs://%_')).toHaveLength(2);
	});

	test('re-read only the waiting ids, without a cursor or limit', async () => {
		const { db, queries } = executingDb();
		expect(await rereadStaleParseRows(db, { revision: 4, kinds: ['ipfs'], ids: [] })).toEqual([]);
		expect(queries).toHaveLength(0);
		await rereadStaleParseRows(db, { revision: 4, kinds: ['ipfs'], ids: ['0x01', '0x02'] });
		expect(queries[0]?.sql).toContain('AND n.id = ANY (');
		expect(queries[0]?.sql).not.toContain('LIMIT');
	});

	test('reject an empty or malformed kind list and a bad revision or limit', async () => {
		const { db } = executingDb();
		await expect(listStaleParseRows(db, { revision: 4, kinds: [], limit: 1 })).rejects.toThrow();
		await expect(
			listStaleParseRows(db, { revision: 4, kinds: ["ipfs') OR true --"], limit: 1 })
		).rejects.toThrow();
		await expect(
			listStaleParseRows(db, { revision: 0, kinds: ['ipfs'], limit: 1 })
		).rejects.toThrow();
		await expect(
			listStaleParseRows(db, { revision: 4, kinds: ['ipfs'], limit: 0 })
		).rejects.toThrow();
	});
});

describe('forecast page', () => {
	test('pages ipfs:// nodes by id', async () => {
		const { db, queries } = executingDb([{ id: '0x05', data: 'ipfs://bafy' }]);
		expect(await listIpfsNodeDataPage(db, { after: '0x04', limit: 500 })).toEqual([
			{ id: '0x05', data: 'ipfs://bafy' },
		]);
		expect(queries[0]?.sql).toBe(
			"SELECT id, data FROM kg.nodes WHERE data LIKE 'ipfs://%' AND id > $1 ORDER BY id LIMIT $2"
		);
	});
});

describe('slice reads', () => {
	test('the slice query counts nodes in the id range whose data is ipfs://', async () => {
		const { db, queries } = executingDb([
			{ unparsed: 15, failed: 15, stale: 0, distinct_cids: 5, cid_rows: 5, resolved_rows: 0 },
		]);
		expect(await readIpfsSliceQuery(db, { after: '', through: '0x14', revision: 4 })).toEqual({
			unparsed: 15,
			failed: 15,
			stale: 0,
			distinctCids: 5,
			cidRows: 5,
			resolvedRows: 0,
		});
		const sql = queries[0]?.sql ?? '';
		expect(sql).toContain("WHERE n.id > $3 AND n.id <= $4 AND n.data LIKE 'ipfs://%'");
		expect(queries[0]?.params.slice(-2)).toEqual(['', '0x14']);
	});

	test('the snapshot returns its counts, CIDs and due candidates', async () => {
		const { db, queries } = executingDb([
			{
				unparsed: '0',
				slice_cids: '2',
				cid_rows: '2',
				resolved_before: '1',
				live_claims: '0',
				cids: ['a', 'b'],
				candidates: ['b'],
			},
		]);
		expect(
			await readIpfsSliceSnapshot(db, {
				after: '',
				through: '0x14',
				revision: 4,
				now: new Date('2026-12-04T00:00:00.000Z'),
			})
		).toEqual({
			unparsed: 0,
			sliceCids: 2,
			cidRows: 2,
			resolvedBefore: 1,
			liveClaims: 0,
			cids: ['a', 'b'],
			candidates: ['b'],
		});
		const sql = queries[0]?.sql ?? '';
		expect(sql).toContain("WHERE cid IS NOT NULL AND ipfs_status <> 'rejected'");
		expect(sql).toContain("d.status = 'pending' AND d.next_attempt_at <= ");
	});

	test('reject a slice without an upper bound', async () => {
		const { db } = executingDb();
		await expect(readIpfsSliceQuery(db, { after: '', through: '', revision: 4 })).rejects.toThrow();
	});
});
