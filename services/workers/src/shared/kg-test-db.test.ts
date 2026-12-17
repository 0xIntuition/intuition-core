import { afterAll, describe, expect, test } from 'bun:test';
import { claimDueIpfsDocuments, insertPendingIpfsDocument } from '@0xintuition/database-kg/actions';
import { createKgConnection } from '@0xintuition/database-kg/client';
import { sql } from 'drizzle-orm';

import {
	createKgTestDatabase,
	dropKgTestDatabase,
	type KgTestDatabase,
	kgTestNodeId,
	kgTestServerUrl,
} from './kg-test-db';

const describeWithKg = kgTestServerUrl() ? describe : describe.skip;

describe('kgTestServerUrl', () => {
	test('reads DATABASE_KG_URL and treats blank as unset', () => {
		expect(kgTestServerUrl({ DATABASE_KG_URL: ' postgres://h/db ' })).toBe('postgres://h/db');
		expect(kgTestServerUrl({ DATABASE_KG_URL: '  ' })).toBeUndefined();
		expect(kgTestServerUrl({})).toBeUndefined();
	});

	test('builds sortable 32-byte node ids', () => {
		expect(kgTestNodeId(1)).toBe(`0x${'0'.repeat(63)}1`);
		expect(kgTestNodeId(255) > kgTestNodeId(16)).toBe(true);
	});

	test('refuses to drop a database the harness did not create', async () => {
		await expect(dropKgTestDatabase('postgres://h/db', 'intuition_kg')).rejects.toThrow(
			'not a kg_test_ database'
		);
	});
});

describeWithKg('createKgTestDatabase', () => {
	let kg: KgTestDatabase | undefined;
	afterAll(async () => {
		await kg?.drop();
	});

	test('creates a migrated database the worker actions can use, and drops it', async () => {
		kg = await createKgTestDatabase({ seedBaselinePredicates: true });
		expect(kg.name).toMatch(/^kg_test_[0-9a-f]{16}$/);

		const now = new Date('2026-12-04T00:00:00.000Z');
		await insertPendingIpfsDocument(kg.connection.db, { cid: 'bafkharness', codec: 'raw', now });
		const second = kg.connect();
		const claim = await claimDueIpfsDocuments(second.db, { now, leaseMs: 60_000, batchSize: 10 });
		expect(claim.rows.map((row) => row.cid)).toEqual(['bafkharness']);
		const [seeded] = await kg.connection.db.execute<{ count: number }>(
			sql`SELECT count(*)::int AS count FROM kg.predicates`
		);
		expect(Number(seeded?.count)).toBeGreaterThan(0);

		const { name } = kg;
		await kg.drop();
		await kg.drop();
		kg = undefined;

		const admin = createKgConnection({
			connectionString: (() => {
				const url = new URL(kgTestServerUrl()!);
				url.pathname = '/postgres';
				return url.toString();
			})(),
			max: 1,
		});
		try {
			const rows = await admin.client`SELECT 1 FROM pg_database WHERE datname = ${name}`;
			expect(rows).toHaveLength(0);
		} finally {
			await admin.close();
		}
	});
});
