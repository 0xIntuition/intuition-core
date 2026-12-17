import { describe, expect, test } from 'bun:test';
import { KgActionError } from '@0xintuition/database-kg/actions';
import { CircuitBreaker } from '../../shared/circuit-breaker';
import type { Logger } from '../../shared/logger';
import { WorkerMetrics } from '../../shared/metrics';
import type { KgIpfsResolveActions } from './actions';
import { runPredicateRefinementStep } from './predicate-step';
import { createInMemoryIpfsResolveKg } from './testing';

const HAS_TYPE = `0xa632a94306ab1d56${'1'.repeat(48)}`;
const OTHER = `0xb0b0b0b0b0b0b0b0${'2'.repeat(48)}`;
const database = () =>
	new CircuitBreaker({ name: 'database', failureThreshold: 100, resetAfterMs: 1_000 });

function capture() {
	const entries: { level: string; message: string; context?: Record<string, unknown> }[] = [];
	const logger: Logger = {
		info: (message, context) => entries.push({ level: 'info', message, context }),
		warn: (message, context) => entries.push({ level: 'warn', message, context }),
		error: (message, context) => entries.push({ level: 'error', message, context }),
		debug: (message, context) => entries.push({ level: 'debug', message, context }),
		child: () => logger,
	};
	return { logger, entries };
}

function refinedMetric(metrics: WorkerMetrics, result: string): number {
	const line = metrics
		.renderPrometheus()
		.split('\n')
		.find((entry) =>
			entry.startsWith(`atom_workers_predicate_labels_refined_total{result="${result}"}`)
		);
	return line ? Number(line.split(' ').at(-1)) : 0;
}

describe('predicate step (FR-27)', () => {
	test('refines a lazy row, logs it once with the values written and counts it', async () => {
		const kg = createInMemoryIpfsResolveKg();
		kg.seedPredicate(HAS_TYPE);
		kg.seedIpfsNode(HAS_TYPE, 'cid', { name: '  has type ' });
		const { logger, entries } = capture();
		const metrics = new WorkerMetrics();
		const result = await runPredicateRefinementStep({
			db: kg.db,
			actions: kg.actions,
			database: database(),
			logger,
			metrics,
		});
		expect(result).toEqual({
			candidates: 1,
			refined: 1,
			slugConflicts: 0,
			unchanged: 0,
			refused: 0,
		});
		expect(kg.predicates.get(HAS_TYPE)).toMatchObject({
			label: 'has type',
			slug: 'has-type-a632a94306ab1d56',
		});
		expect(entries).toEqual([
			{
				level: 'info',
				message: 'kg predicate refined',
				context: { predicateId: HAS_TYPE, label: 'has type', slug: 'has-type-a632a94306ab1d56' },
			},
		]);
		expect(refinedMetric(metrics, 'refined')).toBe(1);
		// A second step finds nothing to do and logs nothing.
		expect(
			await runPredicateRefinementStep({
				db: kg.db,
				actions: kg.actions,
				database: database(),
				logger,
			})
		).toMatchObject({ candidates: 0, refined: 0 });
		expect(entries).toHaveLength(1);
	});

	test('asks for at most 200 candidates', async () => {
		const kg = createInMemoryIpfsResolveKg();
		const seen: unknown[] = [];
		const actions: KgIpfsResolveActions = {
			...kg.actions,
			listPredicateRefinementCandidates: async (db, input) => {
				seen.push(input);
				return kg.actions.listPredicateRefinementCandidates(db, input);
			},
		};
		await runPredicateRefinementStep({
			db: kg.db,
			actions,
			database: database(),
			logger: capture().logger,
		});
		expect(seen).toEqual([{ limit: 200 }]);
	});

	test('a slug conflict leaves the row lazy, is counted and not logged as refined', async () => {
		const kg = createInMemoryIpfsResolveKg();
		kg.seedPredicate(HAS_TYPE);
		kg.seedIpfsNode(HAS_TYPE, 'cid', { name: 'has type' });
		kg.seedPredicate(OTHER, { label: 'taken', slug: 'has-type-a632a94306ab1d56' });
		const { logger, entries } = capture();
		const metrics = new WorkerMetrics();
		const result = await runPredicateRefinementStep({
			db: kg.db,
			actions: kg.actions,
			database: database(),
			logger,
			metrics,
		});
		expect(result).toMatchObject({ refined: 0, slugConflicts: 1 });
		expect(kg.predicates.get(HAS_TYPE)).toMatchObject({ label: HAS_TYPE, slug: HAS_TYPE });
		expect(entries.filter((entry) => entry.message === 'kg predicate refined')).toHaveLength(0);
		expect(refinedMetric(metrics, 'slug_conflict')).toBe(1);
	});

	test('a row the action refuses is skipped with a warning; other errors stop the step', async () => {
		const kg = createInMemoryIpfsResolveKg();
		kg.seedPredicate(HAS_TYPE);
		kg.seedIpfsNode(HAS_TYPE, 'cid', { name: 'has type' });
		kg.seedPredicate(OTHER);
		kg.seedIpfsNode(OTHER, 'cid', { name: 'other' });
		const { logger, entries } = capture();
		const refusing: KgIpfsResolveActions = {
			...kg.actions,
			refinePredicateLabel: async (db, input) => {
				if (input.id === HAS_TYPE) {
					throw new KgActionError('INVALID_INPUT', 'A baseline predicate is never refined.');
				}
				return kg.actions.refinePredicateLabel(db, input);
			},
		};
		expect(
			await runPredicateRefinementStep({
				db: kg.db,
				actions: refusing,
				database: database(),
				logger,
			})
		).toMatchObject({ refused: 1, refined: 1 });
		expect(entries.some((entry) => entry.message === 'kg predicate refinement refused')).toBe(true);

		const broken: KgIpfsResolveActions = {
			...kg.actions,
			listPredicateRefinementCandidates: async () => [{ id: HAS_TYPE, name: 'x' }],
			refinePredicateLabel: async () => {
				throw new Error('connection reset');
			},
		};
		await expect(
			runPredicateRefinementStep({ db: kg.db, actions: broken, database: database(), logger })
		).rejects.toThrow('connection reset');
	});
});
