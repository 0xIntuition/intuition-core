import { describe, expect, test } from 'bun:test';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import { BASELINE_PREDICATES } from '../seeds/predicates';
import {
	BASELINE_PREDICATE_IDS,
	listPredicateRefinementPage,
	refinePredicateLabel,
} from './predicate-labels';
import type { KgActionDb } from './types';

const dialect = new PgDialect();
const ID = `0xa632a94306ab1d56${'0'.repeat(48)}`;

function executingDb(result: Record<string, unknown>[] | Error = []) {
	const queries: { sql: string; params: unknown[] }[] = [];
	const db = {
		async execute(query: SQL) {
			const rendered = dialect.sqlToQuery(query);
			queries.push({ sql: rendered.sql.replace(/\s+/g, ' ').trim(), params: rendered.params });
			if (result instanceof Error) throw result;
			return result;
		},
	} as unknown as KgActionDb;
	return { db, queries };
}

describe('baseline predicates', () => {
	test('no baseline slug can collide with a refined slug', () => {
		for (const predicate of BASELINE_PREDICATES) {
			expect(predicate.slug).not.toMatch(/-[0-9a-f]{16}$/);
		}
	});

	test('every baseline id is excluded from refinement', () => {
		expect(BASELINE_PREDICATE_IDS).toEqual(BASELINE_PREDICATES.map((p) => p.id));
	});
});

describe('listPredicateRefinementPage', () => {
	test('pages raw predicates before eligibility and probes nodes by primary key', async () => {
		const { db, queries } = executingDb([{ id: ID, name: 'has type', through_id: ID }]);
		expect(await listPredicateRefinementPage(db)).toEqual({
			rows: [{ id: ID, name: 'has type' }],
			throughId: ID,
		});
		const rendered = queries[0]?.sql ?? '';
		expect(rendered).toContain('page AS MATERIALIZED');
		expect(rendered).toContain('ORDER BY p.id LIMIT');
		expect(rendered).toContain('FROM kg.nodes n WHERE n.id = p.id');
		expect(rendered).not.toContain('btrim');
		expect(queries[0]?.params).toContain(200);
		expect(queries[0]?.params).toContainEqual([...BASELINE_PREDICATE_IDS]);
	});

	test('rejects a limit above one tick', async () => {
		const { db } = executingDb();
		await expect(listPredicateRefinementPage(db, { limit: 201 })).rejects.toThrow();
	});
});

describe('refinePredicateLabel', () => {
	test('writes label, slug and updated_at only, guarded by label = id and slug = id', async () => {
		const { db, queries } = executingDb([{ id: ID }]);
		expect(
			await refinePredicateLabel(db, {
				id: ID,
				label: 'has type',
				slug: 'has-type-a632a94306ab1d56',
			})
		).toEqual({ outcome: 'refined' });
		expect(queries[0]?.sql).toBe(
			'UPDATE kg.predicates SET label = $1, slug = $2, updated_at = now() WHERE id = $3 AND label = id AND slug = id RETURNING id'
		);
	});

	test('reports a row the guard no longer matches as unchanged', async () => {
		const { db } = executingDb([]);
		expect(
			await refinePredicateLabel(db, {
				id: ID,
				label: 'has type',
				slug: 'has-type-a632a94306ab1d56',
			})
		).toEqual({ outcome: 'unchanged' });
	});

	test('reports a slug unique violation as a conflict, wrapped or not', async () => {
		const violation = Object.assign(new Error('duplicate key'), {
			code: '23505',
			constraint_name: 'predicates_slug_unique',
		});
		for (const error of [
			violation,
			Object.assign(new Error('Failed query'), { cause: violation }),
		]) {
			const { db } = executingDb(error);
			expect(
				await refinePredicateLabel(db, { id: ID, label: 'x', slug: 'x-a632a94306ab1d56' })
			).toEqual({ outcome: 'slug_conflict' });
		}
		const { db } = executingDb(new Error('connection reset'));
		await expect(
			refinePredicateLabel(db, { id: ID, label: 'x', slug: 'x-a632a94306ab1d56' })
		).rejects.toThrow('connection reset');
	});

	test('refuses a baseline id, a slug without the id suffix and an empty or long label', async () => {
		const { db, queries } = executingDb([{ id: ID }]);
		const baselineId = BASELINE_PREDICATE_IDS.find((value) => value.startsWith('0x'))!;
		const cases = [
			{ id: baselineId, label: 'x', slug: `x-${baselineId.slice(2, 18)}` },
			{ id: ID, label: 'has type', slug: 'has-type' },
			{ id: ID, label: 'has type', slug: 'has-type-0000000000000000' },
			{ id: ID, label: 'has type', slug: 'Has_Type-a632a94306ab1d56' },
			{ id: ID, label: '   ', slug: 'predicate-a632a94306ab1d56' },
			{ id: ID, label: 'x'.repeat(201), slug: 'x-a632a94306ab1d56' },
		];
		for (const input of cases) {
			await expect(refinePredicateLabel(db, input)).rejects.toThrow();
		}
		expect(queries).toHaveLength(0);
		await refinePredicateLabel(db, {
			id: ID,
			label: 'x'.repeat(200),
			slug: 'predicate-a632a94306ab1d56',
		});
		expect(queries).toHaveLength(1);
	});
});

describe('compatible eligible selector probes', () => {
	test('returns trimmed candidates through the original array API', async () => {
		const { listPredicateRefinementCandidates } = await import('./predicate-labels');
		const { db } = executingDb([{ id: ID, name: '  has type\t' }]);
		expect(await listPredicateRefinementCandidates(db)).toEqual([{ id: ID, name: 'has type' }]);
	});

	test('a short predicate-probe deadline precedes an isolated adaptive recovery', async () => {
		const { listPredicateRefinementCandidates } = await import('./predicate-labels');
		const phases: string[] = [],
			limits: unknown[] = [];
		const db = {
			execute: async (query: SQL) => {
				const rendered = dialect.sqlToQuery(query),
					text = rendered.sql.trim();
				if (text.includes("current_setting('lock_timeout') AS lock"))
					return [{ lock: '0', statement: '0', lock_ms: '0', statement_ms: '0' }];
				if (text.startsWith('SELECT set_config')) {
					limits.push(...rendered.params);
					return [];
				}
				if (text.startsWith('SELECT p.id, n.name')) {
					phases.push('predicate');
					throw Object.assign(new Error('canceling statement due to statement timeout'), {
						code: '57014',
					});
				}
				phases.push('adaptive');
				return [{ id: ID, name: 'has type' }];
			},
		} as unknown as KgActionDb;
		expect(await listPredicateRefinementCandidates(db, { timeoutMs: 800 })).toEqual([
			{ id: ID, name: 'has type' },
		]);
		expect(phases).toEqual(['predicate', 'adaptive']);
		expect(limits).toContain('25ms');
		expect(limits).toContain('500ms');
	});
});

test('timed discovery plans only the short predicate-leading query when the small registry is empty', async () => {
	const { listPredicateRefinementCandidates } = await import('./predicate-labels');
	const discovered: string[] = [],
		configured: unknown[] = [];
	const db = {
		execute: async (query: SQL) => {
			const rendered = dialect.sqlToQuery(query),
				text = rendered.sql.trim();
			if (text.includes("current_setting('lock_timeout') AS lock"))
				return [{ lock: '0', statement: '0', lock_ms: '0', statement_ms: '0' }];
			if (text.startsWith('SELECT set_config')) {
				configured.push(...rendered.params);
				return [];
			}
			discovered.push(text);
			return [];
		},
	} as unknown as KgActionDb;
	expect(await listPredicateRefinementCandidates(db, { timeoutMs: 800 })).toEqual([]);
	expect(discovered).toHaveLength(1);
	expect(discovered[0]?.startsWith('SELECT p.id, n.name')).toBe(true);
	expect(discovered.some((text) => text.includes('WITH lazy'))).toBe(false);
	expect(configured).toContain('25ms');
});

test('each timed probe finishes its savepoint before the next plan and shares the total allowance', async () => {
	const { listPredicateRefinementCandidates } = await import('./predicate-labels');
	const events: string[] = [],
		limits: string[] = [];
	let predicateCalls = 0,
		probeTimeouts = 0;
	const db: any = {
		transaction: async (run: (tx: KgActionDb) => Promise<unknown>) => {
			events.push('begin');
			try {
				const result = await run(db);
				events.push('commit');
				return result;
			} catch (e) {
				events.push('rollback');
				throw e;
			}
		},
		execute: async (query: SQL) => {
			const rendered = dialect.sqlToQuery(query),
				text = rendered.sql.trim();
			if (text.includes("current_setting('lock_timeout') AS lock"))
				return [{ lock: '0', statement: '0', lock_ms: '0', statement_ms: '0' }];
			if (text.startsWith('SELECT set_config')) {
				const limit = rendered.params[0];
				if (limit !== '0') limits.push(String(limit));
				return [];
			}
			if (text.startsWith('SELECT p.id, n.name') && ++predicateCalls === 2) {
				events.push('retry');
				return [{ id: ID, name: 'has type' }];
			}
			events.push(text.startsWith('WITH lazy') ? 'adaptive' : 'short');
			throw Object.assign(new Error('canceling statement due to statement timeout'), {
				code: '57014',
			});
		},
	};
	expect(
		await listPredicateRefinementCandidates(db, {
			timeoutMs: 800,
			onProbeTimeout: () => {
				probeTimeouts += 1;
			},
		})
	).toEqual([{ id: ID, name: 'has type' }]);
	expect(events).toEqual([
		'begin',
		'short',
		'rollback',
		'begin',
		'adaptive',
		'rollback',
		'begin',
		'retry',
		'commit',
	]);
	expect(limits).toEqual(['25ms', '500ms', '275ms']);
	expect(probeTimeouts).toBe(2);
});
