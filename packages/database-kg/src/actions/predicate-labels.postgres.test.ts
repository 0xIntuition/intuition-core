import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';

import type { KgDb } from '../client';
import { predicates } from '../schema';
import { TRUSTED_IN_THE_CONTEXT_OF_STACK_PREDICATE_IPFS_ATOM_ID } from '../seeds/predicates';
import {
	createKgTestDatabase,
	insertKgTestNodes,
	type KgTestDatabase,
	kgTestServerUrl,
} from '../testing/kg-test-db';
import { listPredicateRefinementPage, refinePredicateLabel } from './predicate-labels';

const describeWithKg = kgTestServerUrl() ? describe : describe.skip;

const HAS_TYPE = `0xa632a94306ab1d56${'1'.repeat(48)}`;
const EDITED = `0x${'2'.repeat(64)}`;
const UNNAMED = `0x${'3'.repeat(64)}`;
const BLANK = `0x${'4'.repeat(64)}`;
const NUMERIC = `0x${'5'.repeat(64)}`;
const LATE = `0x${'6'.repeat(64)}`;
const CONFLICT = `0x${'7'.repeat(64)}`;
const BASELINE_LAZY = TRUSTED_IN_THE_CONTEXT_OF_STACK_PREDICATE_IPFS_ATOM_ID;

/** The projection's lazy insert, replayed verbatim. */
async function projectPredicate(db: KgDb, id: string): Promise<void> {
	await db.execute(sql`
		INSERT INTO kg.predicates (id, slug, label)
		VALUES (${id}, ${id}, ${id})
		ON CONFLICT (id) DO NOTHING`);
}

async function table(db: KgDb) {
	return db.select().from(predicates).orderBy(predicates.id);
}

describeWithKg('predicate refinement on Postgres', () => {
	let kg: KgTestDatabase;
	let db: KgDb;

	beforeAll(async () => {
		kg = await createKgTestDatabase({ seedBaselinePredicates: true });
		db = kg.connection.db;
		// The baseline row for this id is replaced by a lazy one, as on a node
		// whose projection ran before the seed.
		await db.delete(predicates).where(eq(predicates.id, BASELINE_LAZY));
		await insertKgTestNodes(db, [
			{ id: HAS_TYPE, data: 'ipfs://bafyhastype', dataResolved: { name: '  has type  ' } },
			{ id: EDITED, dataResolved: { name: 'edited' } },
			{ id: UNNAMED, dataResolved: {} },
			{ id: BLANK, dataResolved: { name: '   ' } },
			{ id: NUMERIC, dataResolved: { name: 42 } },
			{ id: CONFLICT, dataResolved: { name: 'taken' } },
			{ id: BASELINE_LAZY, dataResolved: { name: 'trusted in the context of' } },
		]);
		for (const id of [HAS_TYPE, EDITED, UNNAMED, BLANK, NUMERIC, CONFLICT, BASELINE_LAZY]) {
			await projectPredicate(db, id);
		}
		await db.update(predicates).set({ label: 'Edited by hand' }).where(eq(predicates.id, EDITED));
		// A row that already holds the slug the conflict row would get.
		await db.insert(predicates).values({
			id: 'pred_manual',
			slug: `taken-${CONFLICT.slice(2, 18)}`,
			label: 'Manual',
		});
	});
	afterAll(async () => {
		await kg?.drop();
	});

	test('pages raw rows and exposes only non-baseline lazy string names', async () => {
		const page = await listPredicateRefinementPage(db);
		expect(page.rows.map((row) => row.id)).toEqual((await table(db)).map((row) => row.id));
		expect(page.rows.find((row) => row.id === BASELINE_LAZY)?.name).toBeNull();
		expect(page.rows.find((row) => row.id === EDITED)?.name).toBeNull();
		expect(page.rows.find((row) => row.id === NUMERIC)?.name).toBeNull();
		expect(
			page.rows
				.filter((row) => row.name !== null && row.name.trim() !== '')
				.map((row) => ({ id: row.id, name: row.name?.trim() }))
		).toEqual([
			{ id: CONFLICT, name: 'taken' },
			{ id: HAS_TYPE, name: 'has type' },
		]);
	});

	test('refines the lazy row and changes no other column or row', async () => {
		const before = await table(db);
		const tickStart = new Date();
		expect(
			await refinePredicateLabel(db, {
				id: HAS_TYPE,
				label: 'has type',
				slug: 'has-type-a632a94306ab1d56',
			})
		).toEqual({ outcome: 'refined' });
		const after = await table(db);

		expect(after).toHaveLength(before.length);
		for (const [index, row] of before.entries()) {
			const changed = after[index]!;
			if (row.id !== HAS_TYPE) {
				expect(changed).toEqual(row);
				continue;
			}
			expect(changed).toEqual({
				...row,
				label: 'has type',
				slug: 'has-type-a632a94306ab1d56',
				updatedAt: changed.updatedAt,
			});
			expect(changed.updatedAt.getTime()).toBeGreaterThanOrEqual(tickStart.getTime() - 1000);
			expect(changed.updatedAt.getTime()).toBeGreaterThan(row.updatedAt.getTime());
		}
	});

	test('a refined, edited or baseline row is never written', async () => {
		const before = await table(db);
		expect(
			await refinePredicateLabel(db, {
				id: HAS_TYPE,
				label: 'other',
				slug: 'other-a632a94306ab1d56',
			})
		).toEqual({ outcome: 'unchanged' });
		expect(
			await refinePredicateLabel(db, {
				id: EDITED,
				label: 'edited',
				slug: `edited-${EDITED.slice(2, 18)}`,
			})
		).toEqual({ outcome: 'unchanged' });
		await expect(
			refinePredicateLabel(db, {
				id: BASELINE_LAZY,
				label: 'trusted',
				slug: `trusted-${BASELINE_LAZY.slice(2, 18)}`,
			})
		).rejects.toThrow();
		expect(await table(db)).toEqual(before);
	});

	test('a slug conflict leaves the row lazy and does not abort a caller transaction', async () => {
		const before = await table(db);
		const outcome = await db.transaction(async (tx) => {
			const result = await refinePredicateLabel(tx, {
				id: CONFLICT,
				label: 'taken',
				slug: `taken-${CONFLICT.slice(2, 18)}`,
			});
			// The transaction is still usable after the conflict.
			await tx.execute(sql`SELECT 1`);
			return result;
		});
		expect(outcome).toEqual({ outcome: 'slug_conflict' });
		expect(await table(db)).toEqual(before);
	});

	test('a row that appears after its node was parsed is a candidate at once', async () => {
		await insertKgTestNodes(db, [{ id: LATE, dataResolved: { name: 'same as' } }]);
		expect((await listPredicateRefinementPage(db)).rows.map((c) => c.id)).not.toContain(LATE);
		await projectPredicate(db, LATE);
		expect((await listPredicateRefinementPage(db)).rows).toContainEqual({
			id: LATE,
			name: 'same as',
		});
	});

	test('a projection replay leaves a refined row as it is', async () => {
		const before = await table(db);
		await projectPredicate(db, HAS_TYPE);
		expect(await table(db)).toEqual(before);
	});
});
