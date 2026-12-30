import { describe, expect, test } from 'bun:test';
import { predicates } from '@0xintuition/database-kg/schema';
import {
	createKgTestDatabase,
	insertKgTestNodes,
	kgTestNodeId,
	kgTestServerUrl,
} from '../../shared/kg-test-db';
import type { Logger } from '../../shared/logger';
import { runPredicateRefinementStep } from './predicate-step';

const describeWithKg = kgTestServerUrl() ? describe : describe.skip;
const logger: Logger = {
	info() {},
	warn() {},
	error() {},
	debug() {},
	child() {
		return this;
	},
};
const database = { execute: async <T>(run: () => Promise<T>) => run() };

describeWithKg('predicate forward progress on PostgreSQL', () => {
	for (const [prefix, count] of [
		['NBSP', 200],
		['NBSP', 400],
		['conflict', 200],
		['conflict', 400],
		['mixed', 1000],
	] as const) {
		test(`reaches a valid row after ${count} ${prefix} rows across calls`, async () => {
			const kg = await createKgTestDatabase();
			try {
				const rows = Array.from({ length: count + 1 }, (_, index) => ({
					id: kgTestNodeId(index + 1),
					dataResolved: {
						name:
							index === count
								? 'valid predicate'
								: prefix === 'NBSP'
									? '\u00a0'
									: prefix === 'conflict'
										? 'taken'
										: [' ', '\t', '\u00a0', 'taken'][index % 4],
					},
				}));
				await insertKgTestNodes(kg.connection.db, rows);
				await kg.connection.db
					.insert(predicates)
					.values(rows.map(({ id }) => ({ id, label: id, slug: id })));
				if (prefix !== 'NBSP') {
					await kg.connection.db
						.insert(predicates)
						.values({ id: 'manual', label: 'Manual', slug: 'taken-0000000000000000' });
				}
				const cursor = { afterId: null as string | null, throughId: null as string | null };
				let refined = 0;
				for (let call = 0; call < Math.ceil((count + 1) / 200); call += 1) {
					const result = await runPredicateRefinementStep({
						db: kg.connection.db,
						database,
						logger,
						now: () => 0,
						...{ cursor },
					});
					refined += result.refined;
				}
				const row = await kg.connection
					.client`SELECT label, slug FROM kg.predicates WHERE id=${kgTestNodeId(count + 1)}`;
				expect(row[0]).toEqual({
					label: 'valid predicate',
					slug: 'valid-predicate-0000000000000000',
				});
				expect(refined).toBe(1);
			} finally {
				await kg.drop();
			}
		});
	}
});

describeWithKg('predicate sweep lifecycle on PostgreSQL', () => {
	test('timed-out eligible discovery retains an independent finite fallback sweep', async () => {
		const kg = await createKgTestDatabase();
		try {
			const rows = Array.from({ length: 201 }, (_, i) => ({
				id: kgTestNodeId(i + 1),
				dataResolved: {},
			}));
			await insertKgTestNodes(kg.connection.db, rows);
			await kg.connection.db
				.insert(predicates)
				.values(rows.map(({ id }) => ({ id, label: id, slug: id })));
			const cursor = {
				afterId: null as string | null,
				throughId: null as string | null,
				fallbackAfterId: null as string | null,
			};
			const { KG_IPFS_RESOLVE_ACTIONS } = await import('./actions');
			const actions = {
				...KG_IPFS_RESOLVE_ACTIONS,
				listPredicateRefinementCandidates: async () => {
					throw Object.assign(new Error('canceling statement due to statement timeout'), {
						code: '57014',
					});
				},
			};
			const step = () =>
				runPredicateRefinementStep({
					actions,
					db: kg.connection.db,
					database,
					logger,
					cursor,
					now: () => 0,
				});
			expect(await step()).toMatchObject({ scanned: 200, candidates: 0, fallbackComplete: false });
			expect(cursor.throughId).toBe(kgTestNodeId(201));
			await kg.connection
				.client`UPDATE kg.nodes SET data_resolved='{"name":"behind"}' WHERE id=${kgTestNodeId(1)}`;
			await insertKgTestNodes(kg.connection.db, [
				{ id: kgTestNodeId(202), dataResolved: { name: 'new tail' } },
			]);
			await kg.connection.db
				.insert(predicates)
				.values({ id: kgTestNodeId(202), label: kgTestNodeId(202), slug: kgTestNodeId(202) });
			expect(await step()).toMatchObject({ scanned: 1, refined: 0, fallbackComplete: true });
			expect(cursor).toEqual({ afterId: null, throughId: null, fallbackAfterId: null });
			expect(await step()).toMatchObject({ scanned: 200, refined: 1, fallbackComplete: false });
			expect(await step()).toMatchObject({ scanned: 2, refined: 1, fallbackComplete: true });
			expect(
				(await kg.connection.client`SELECT label FROM kg.predicates WHERE id=${kgTestNodeId(1)}`)[0]
					?.label
			).toBe('behind');
			expect(
				(
					await kg.connection.client`SELECT label FROM kg.predicates WHERE id=${kgTestNodeId(202)}`
				)[0]?.label
			).toBe('new tail');
		} finally {
			await kg.drop();
		}
	});

	test('restart safely replays an unfinished sweep and does not duplicate writes', async () => {
		const kg = await createKgTestDatabase();
		try {
			const rows = Array.from({ length: 201 }, (_, i) => ({
				id: kgTestNodeId(i + 1),
				dataResolved: { name: `row ${i + 1}` },
			}));
			await insertKgTestNodes(kg.connection.db, rows);
			await kg.connection.db
				.insert(predicates)
				.values(rows.map(({ id }) => ({ id, label: id, slug: id })));
			const input = { db: kg.connection.db, database, logger, now: () => 0 };
			const cursor = { afterId: null as string | null, throughId: null as string | null };
			expect((await runPredicateRefinementStep({ ...input, cursor })).refined).toBe(200);
			const before = await kg.connection
				.client`SELECT * FROM kg.predicates WHERE id=${kgTestNodeId(1)}`;
			const restarted = { afterId: null as string | null, throughId: null as string | null };
			expect((await runPredicateRefinementStep({ ...input, cursor: restarted })).refined).toBe(1);
			expect((await runPredicateRefinementStep({ ...input, cursor: restarted })).refined).toBe(0);
			expect(
				await kg.connection.client`SELECT * FROM kg.predicates WHERE id=${kgTestNodeId(1)}`
			).toEqual(before);
		} finally {
			await kg.drop();
		}
	});

	test('two concurrent sweep owners refine each row once', async () => {
		const kg = await createKgTestDatabase();
		try {
			await insertKgTestNodes(kg.connection.db, [
				{ id: kgTestNodeId(1), dataResolved: { name: 'concurrent' } },
			]);
			await kg.connection.db
				.insert(predicates)
				.values({ id: kgTestNodeId(1), label: kgTestNodeId(1), slug: kgTestNodeId(1) });
			const inputs = [kg.connection.db, kg.connect({ max: 1 }).db].map((db) => ({
				db,
				database,
				logger,
				cursor: { afterId: null, throughId: null },
			}));
			const results = await Promise.all(inputs.map(runPredicateRefinementStep));
			expect(results.reduce((sum, r) => sum + r.refined, 0)).toBe(1);
			expect(
				(
					await kg.connection
						.client`SELECT label,slug FROM kg.predicates WHERE id=${kgTestNodeId(1)}`
				)[0]
			).toEqual({ label: 'concurrent', slug: 'concurrent-0000000000000000' });
		} finally {
			await kg.drop();
		}
	});
});

describeWithKg('predicate guarded execution on PostgreSQL', () => {
	test('JS whitespace refusals stay separate from conflicts and seeded/manual edits survive', async () => {
		const kg = await createKgTestDatabase({ seedBaselinePredicates: true });
		try {
			const names = [' ', '\t', '\u00a0', ' \u00a0École 東京\t', '😀', 'edited', 42];
			const rows = names.map((name, i) => ({ id: kgTestNodeId(i + 1), dataResolved: { name } }));
			await insertKgTestNodes(kg.connection.db, rows);
			await kg.connection.db
				.insert(predicates)
				.values(rows.map(({ id }) => ({ id, label: id, slug: id })));
			await kg.connection
				.client`UPDATE kg.predicates SET label='Manual edit',metadata='{"owner":"manual"}' WHERE id=${kgTestNodeId(6)}`;
			const before = await kg.connection
				.client`SELECT * FROM kg.predicates WHERE id > ${kgTestNodeId(7)} OR id=${kgTestNodeId(6)} ORDER BY id`;
			const input = {
				db: kg.connection.db,
				database,
				logger,
				cursor: { afterId: null, throughId: null },
			};
			expect(await runPredicateRefinementStep(input)).toMatchObject({
				refused: 0,
				slugConflicts: 0,
				refined: 2,
				sweepComplete: true,
			});
			expect(
				await kg.connection
					.client`SELECT * FROM kg.predicates WHERE id > ${kgTestNodeId(7)} OR id=${kgTestNodeId(6)} ORDER BY id`
			).toEqual(before);
			expect(
				(
					await kg.connection
						.client`SELECT label,slug FROM kg.predicates WHERE id=${kgTestNodeId(4)}`
				)[0]
			).toEqual({ label: 'École 東京', slug: 'ecole-0000000000000000' });
			const after = await kg.connection.client`SELECT * FROM kg.predicates ORDER BY id`;
			expect((await runPredicateRefinementStep(input)).refined).toBe(0);
			expect(await kg.connection.client`SELECT * FROM kg.predicates ORDER BY id`).toEqual(after);
		} finally {
			await kg.drop();
		}
	});

	test('a blocked first row is deferred while a later row refines and the first retries on wrap', async () => {
		const kg = await createKgTestDatabase();
		let unlock = () => {};
		try {
			await insertKgTestNodes(
				kg.connection.db,
				[1, 2].map((i) => ({ id: kgTestNodeId(i), dataResolved: { name: `row ${i}` } }))
			);
			await kg.connection.db.insert(predicates).values(
				[1, 2].map((i) => ({
					id: kgTestNodeId(i),
					label: kgTestNodeId(i),
					slug: kgTestNodeId(i),
				}))
			);
			let ready = () => {};
			const locked = new Promise<void>((resolve) => {
				ready = resolve;
			});
			const gate = new Promise<void>((resolve) => {
				unlock = resolve;
			});
			const holder = kg.connect({ max: 1 }).client.begin(async (tx) => {
				await tx`SELECT 1 FROM kg.predicates WHERE id=${kgTestNodeId(1)} FOR UPDATE`;
				ready();
				await gate;
			});
			await locked;
			const input = {
				db: kg.connection.db,
				database,
				logger,
				cursor: { afterId: null, throughId: null },
			};
			try {
				expect(await runPredicateRefinementStep(input)).toMatchObject({
					scanned: 2,
					deferred: 1,
					refined: 1,
					sweepComplete: true,
				});
			} finally {
				unlock();
				await holder;
			}
			expect(
				(await kg.connection.client`SELECT label FROM kg.predicates WHERE id=${kgTestNodeId(2)}`)[0]
					?.label
			).toBe('row 2');
			expect((await runPredicateRefinementStep(input)).refined).toBe(1);
		} finally {
			unlock();
			await kg.drop();
		}
	});

	test('abort during a real committed write retains and then resumes the unprocessed suffix', async () => {
		const kg = await createKgTestDatabase();
		try {
			await insertKgTestNodes(
				kg.connection.db,
				[1, 2].map((i) => ({ id: kgTestNodeId(i), dataResolved: { name: `row ${i}` } }))
			);
			await kg.connection.db.insert(predicates).values(
				[1, 2].map((i) => ({
					id: kgTestNodeId(i),
					label: kgTestNodeId(i),
					slug: kgTestNodeId(i),
				}))
			);
			const stop = new AbortController();
			const { KG_IPFS_RESOLVE_ACTIONS } = await import('./actions');
			const actions = {
				...KG_IPFS_RESOLVE_ACTIONS,
				refinePredicateLabel: async (
					...args: Parameters<typeof KG_IPFS_RESOLVE_ACTIONS.refinePredicateLabel>
				) => {
					const result = await KG_IPFS_RESOLVE_ACTIONS.refinePredicateLabel(...args);
					stop.abort();
					return result;
				},
			};
			const cursor = { afterId: null as string | null, throughId: null as string | null };
			const input = { db: kg.connection.db, database, logger, cursor };
			expect(
				await runPredicateRefinementStep({ ...input, actions, signal: stop.signal })
			).toMatchObject({ scanned: 1, refined: 1, sweepComplete: false });
			expect(cursor.afterId).toBe(kgTestNodeId(1));
			expect(
				(await kg.connection.client`SELECT label FROM kg.predicates WHERE id=${kgTestNodeId(2)}`)[0]
					?.label
			).toBe(kgTestNodeId(2));
			expect((await runPredicateRefinementStep(input)).refined).toBe(1);
		} finally {
			await kg.drop();
		}
	});
});
