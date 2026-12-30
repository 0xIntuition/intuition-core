import { describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { predicates } from '../schema';
import {
	createKgTestDatabase,
	insertKgTestNodes,
	kgTestNodeId,
	kgTestServerUrl,
} from '../testing/kg-test-db';
import { refinePredicateLabel } from './predicate-labels';

const describeWithKg = kgTestServerUrl() ? describe : describe.skip;
const ID = kgTestNodeId(1);
const value = { id: ID, label: 'valid', slug: 'valid-0000000000000000', timeoutMs: 100 };
async function fixture() {
	const kg = await createKgTestDatabase();
	await insertKgTestNodes(kg.connection.db, [{ id: ID, dataResolved: { name: 'valid' } }]);
	await kg.connection.db.insert(predicates).values({ id: ID, label: ID, slug: ID });
	return kg;
}

describeWithKg('predicate database deadlines and rollback', () => {
	test('row contention defers with a bounded lock wait and preserves caller settings', async () => {
		const kg = await fixture();
		let unlock = () => {};
		try {
			let ready = () => {};
			const locked = new Promise<void>((resolve) => {
				ready = resolve;
			});
			const gate = new Promise<void>((resolve) => {
				unlock = resolve;
			});
			const holder = kg.connect({ max: 1 }).client.begin(async (tx) => {
				await tx`SELECT 1 FROM kg.predicates WHERE id=${ID} FOR UPDATE`;
				ready();
				await gate;
			});
			await locked;
			try {
				await kg.connection.db.transaction(async (tx) => {
					await tx.execute(sql`SET LOCAL lock_timeout='25ms'`);
					await tx.execute(sql`SET LOCAL statement_timeout='5s'`);
					const before = await tx.execute(
						sql`SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement`
					);
					const start = performance.now();
					expect(await refinePredicateLabel(tx, value)).toEqual({ outcome: 'deferred' });
					expect(performance.now() - start).toBeLessThan(2000);
					expect(
						await tx.execute(
							sql`SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement`
						)
					).toEqual(before);
					// The savepoint rollback contains the timeout; the outer transaction is usable.
					await tx.execute(sql`SELECT 1`);
				});
			} finally {
				unlock();
				await holder;
			}
			expect(await refinePredicateLabel(kg.connection.db, value)).toEqual({ outcome: 'refined' });
		} finally {
			unlock();
			await kg.drop();
		}
	});

	test('an uncommitted unique-slug owner defers then becomes a counted conflict', async () => {
		const kg = await fixture();
		let unlock = () => {};
		try {
			let ready = () => {};
			const locked = new Promise<void>((resolve) => {
				ready = resolve;
			});
			const gate = new Promise<void>((resolve) => {
				unlock = resolve;
			});
			const holder = kg.connect({ max: 1 }).client.begin(async (tx) => {
				await tx`INSERT INTO kg.predicates(id,label,slug) VALUES('manual','Manual',${value.slug})`;
				ready();
				await gate;
			});
			await locked;
			try {
				expect(await refinePredicateLabel(kg.connection.db, value)).toEqual({
					outcome: 'deferred',
				});
			} finally {
				unlock();
				await holder;
			}
			expect(await refinePredicateLabel(kg.connection.db, value)).toEqual({
				outcome: 'slug_conflict',
			});
			expect(
				(await kg.connection.client`SELECT label,slug FROM kg.predicates WHERE id=${ID}`)[0]
			).toEqual({ label: ID, slug: ID });
		} finally {
			unlock();
			await kg.drop();
		}
	});

	test('a server statement deadline rolls back the update and permits a later retry', async () => {
		const kg = await fixture();
		try {
			await kg.connection.client.unsafe(
				`CREATE FUNCTION kg.slow_predicate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.2); RETURN NEW; END $$`
			);
			await kg.connection.client.unsafe(
				`CREATE TRIGGER slow_predicate BEFORE UPDATE ON kg.predicates FOR EACH ROW EXECUTE FUNCTION kg.slow_predicate()`
			);
			expect(await refinePredicateLabel(kg.connection.db, { ...value, timeoutMs: 20 })).toEqual({
				outcome: 'deferred',
			});
			expect(
				(await kg.connection.client`SELECT label FROM kg.predicates WHERE id=${ID}`)[0]?.label
			).toBe(ID);
			await kg.connection.client.unsafe(`DROP TRIGGER slow_predicate ON kg.predicates`);
			expect(await refinePredicateLabel(kg.connection.db, value)).toEqual({ outcome: 'refined' });
		} finally {
			await kg.drop();
		}
	});

	test('successful writes restore transaction settings and an outer rollback preserves the lazy row', async () => {
		const kg = await fixture();
		try {
			await expect(
				kg.connection.db.transaction(async (tx) => {
					await tx.execute(sql`SET LOCAL lock_timeout='1s'`);
					await tx.execute(sql`SET LOCAL statement_timeout='3s'`);
					const before = await tx.execute(
						sql`SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement`
					);
					expect(await refinePredicateLabel(tx, value)).toEqual({ outcome: 'refined' });
					expect(
						await tx.execute(
							sql`SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement`
						)
					).toEqual(before);
					throw new Error('intentional outer rollback');
				})
			).rejects.toThrow('intentional outer rollback');
			expect(
				(await kg.connection.client`SELECT label,slug FROM kg.predicates WHERE id=${ID}`)[0]
			).toEqual({ label: ID, slug: ID });
			expect(await refinePredicateLabel(kg.connection.db, value)).toEqual({ outcome: 'refined' });
		} finally {
			await kg.drop();
		}
	});
});

describeWithKg('bounded predicate page locks', () => {
	test('selector lock timeout propagates and a later retry sees the same page', async () => {
		const kg = await fixture();
		let unlock = () => {};
		try {
			let ready = () => {};
			const locked = new Promise<void>((resolve) => {
				ready = resolve;
			});
			const gate = new Promise<void>((resolve) => {
				unlock = resolve;
			});
			const holder = kg.connect({ max: 1 }).client.begin(async (tx) => {
				await tx`LOCK TABLE kg.predicates IN ACCESS EXCLUSIVE MODE`;
				ready();
				await gate;
			});
			await locked;
			const { listPredicateRefinementPage } = await import('./predicate-labels');
			try {
				await expect(
					listPredicateRefinementPage(kg.connection.db, { timeoutMs: 20 })
				).rejects.toThrow();
			} finally {
				unlock();
				await holder;
			}
			expect(await listPredicateRefinementPage(kg.connection.db, { timeoutMs: 100 })).toEqual({
				rows: [{ id: ID, name: 'valid' }],
				throughId: ID,
			});
		} finally {
			unlock();
			await kg.drop();
		}
	});
});

describeWithKg('eligible retry probe timeout isolation', () => {
	test('both eligible probes preserve a caller transaction and its stricter settings after lock deadlines', async () => {
		const kg = await fixture();
		let release = () => {};
		let holder: Promise<unknown> | undefined;
		try {
			let ready = () => {};
			const locked = new Promise<void>((resolve) => {
				ready = resolve;
			});
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			holder = kg.connect({ max: 1 }).client.begin(async (tx) => {
				await tx`LOCK TABLE kg.predicates IN ACCESS EXCLUSIVE MODE`;
				ready();
				await gate;
			});
			await locked;
			const { listPredicateRefinementCandidates } = await import('./predicate-labels');
			await kg.connection.db.transaction(async (tx) => {
				await tx.execute(sql`SET LOCAL lock_timeout='20ms'`);
				await tx.execute(sql`SET LOCAL statement_timeout='5s'`);
				const before = await tx.execute(
					sql`SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement`
				);
				await expect(listPredicateRefinementCandidates(tx, { timeoutMs: 800 })).rejects.toThrow();
				expect(
					await tx.execute(
						sql`SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement`
					)
				).toEqual(before);
				await tx.execute(sql`SELECT 1`);
			});
			release();
			await holder;
			holder = undefined;
			expect(await listPredicateRefinementCandidates(kg.connection.db, { timeoutMs: 800 })).toEqual(
				[{ id: ID, name: 'valid' }]
			);
		} finally {
			release();
			await holder;
			await kg.drop();
		}
	});
});
