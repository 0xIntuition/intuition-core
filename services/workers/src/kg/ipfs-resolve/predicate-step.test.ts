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
			cursor: { afterId: null, throughId: null },
			db: kg.db,
			actions: kg.actions,
			database: database(),
			logger,
			metrics,
		});
		expect(result).toEqual({
			selectorTimeouts: 0,
			selectorProbeTimeouts: 0,
			recoveredProbeTimeouts: 0,
			fallbackScanned: 0,
			fallbackComplete: false,
			yielded: false,
			scanned: 1,
			deferred: 0,
			sweepComplete: true,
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
				cursor: { afterId: null, throughId: null },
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
			cursor: { afterId: null, throughId: null },
			db: kg.db,
			actions,
			database: database(),
			logger: capture().logger,
		});
		expect(seen).toEqual([
			{
				limit: 200,
				afterId: null,
				beforeId: null,
				timeoutMs: 800,
				onProbeTimeout: expect.any(Function),
			},
		]);
	});

	test('a slug conflict leaves the row lazy, is counted and not logged as refined', async () => {
		const kg = createInMemoryIpfsResolveKg();
		kg.seedPredicate(HAS_TYPE);
		kg.seedIpfsNode(HAS_TYPE, 'cid', { name: 'has type' });
		kg.seedPredicate(OTHER, { label: 'taken', slug: 'has-type-a632a94306ab1d56' });
		const { logger, entries } = capture();
		const metrics = new WorkerMetrics();
		const result = await runPredicateRefinementStep({
			cursor: { afterId: null, throughId: null },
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
				cursor: { afterId: null, throughId: null },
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
			runPredicateRefinementStep({
				cursor: { afterId: null, throughId: null },
				db: kg.db,
				actions: broken,
				database: database(),
				logger,
			})
		).rejects.toThrow('connection reset');
	});
});

describe('predicate cursor interruption and error semantics', () => {
	function fixture() {
		const kg = createInMemoryIpfsResolveKg();
		kg.seedPredicate(HAS_TYPE);
		kg.seedIpfsNode(HAS_TYPE, 'cid', { name: 'first' });
		kg.seedPredicate(OTHER);
		kg.seedIpfsNode(OTHER, 'cid', { name: 'second' });
		const cursor = { afterId: null as string | null, throughId: null as string | null };
		const input = {
			db: kg.db,
			actions: kg.actions,
			database: database(),
			logger: capture().logger,
			cursor,
		};
		return { kg, cursor, input };
	}

	test('already aborted work makes no database call or cursor change', async () => {
		const { kg, cursor, input } = fixture();
		const stop = new AbortController();
		stop.abort();
		expect(await runPredicateRefinementStep({ ...input, signal: stop.signal })).toMatchObject({
			scanned: 0,
			refined: 0,
		});
		expect(kg.calls).toHaveLength(0);
		expect(cursor).toEqual({ afterId: null, throughId: null });
	});

	test('abort after selection leaves the entire page pending', async () => {
		const { kg, cursor, input } = fixture();
		const stop = new AbortController();
		const actions = {
			...kg.actions,
			listPredicateRefinementCandidates: async (
				...args: Parameters<KgIpfsResolveActions['listPredicateRefinementCandidates']>
			) => {
				const page = await kg.actions.listPredicateRefinementCandidates(...args);
				stop.abort();
				return page;
			},
		};
		expect(
			await runPredicateRefinementStep({ ...input, actions, signal: stop.signal })
		).toMatchObject({ scanned: 0 });
		expect(cursor).toEqual({ afterId: null, throughId: null });
		expect((await runPredicateRefinementStep(input)).refined).toBe(2);
	});

	test('abort during a write finishes that row and resumes its unprocessed suffix', async () => {
		const { kg, cursor, input } = fixture();
		const stop = new AbortController();
		const actions = {
			...kg.actions,
			refinePredicateLabel: async (
				...args: Parameters<KgIpfsResolveActions['refinePredicateLabel']>
			) => {
				const result = await kg.actions.refinePredicateLabel(...args);
				stop.abort();
				return result;
			},
		};
		expect(
			await runPredicateRefinementStep({ ...input, actions, signal: stop.signal })
		).toMatchObject({ scanned: 1, refined: 1, sweepComplete: false });
		expect(cursor.afterId).toBe(HAS_TYPE);
		expect((await runPredicateRefinementStep(input)).refined).toBe(1);
		expect(cursor).toEqual({ afterId: OTHER, throughId: null });
	});

	test('unexpected write and selector errors propagate without advancing past failed work', async () => {
		const { kg, cursor, input } = fixture();
		const broken = {
			...kg.actions,
			refinePredicateLabel: async (
				...args: Parameters<KgIpfsResolveActions['refinePredicateLabel']>
			) => {
				if (args[1].id === OTHER) throw new Error('connection reset');
				return kg.actions.refinePredicateLabel(...args);
			},
		};
		await expect(runPredicateRefinementStep({ ...input, actions: broken })).rejects.toThrow(
			'connection reset'
		);
		expect(cursor.afterId).toBe(HAS_TYPE);
		const before = { ...cursor };
		await expect(
			runPredicateRefinementStep({
				...input,
				actions: {
					...kg.actions,
					listPredicateRefinementCandidates: async () => {
						throw new Error('selector timeout');
					},
				},
			})
		).rejects.toThrow('selector timeout');
		expect(cursor).toEqual(before);
		expect((await runPredicateRefinementStep(input)).refined).toBe(1);
	});

	test('elapsed work budget keeps the unstarted suffix for the next call', async () => {
		const { kg, cursor, input } = fixture();
		let elapsed = 0;
		const actions = {
			...kg.actions,
			refinePredicateLabel: async (
				...args: Parameters<KgIpfsResolveActions['refinePredicateLabel']>
			) => {
				const result = await kg.actions.refinePredicateLabel(...args);
				elapsed = 1000;
				return result;
			},
		};
		expect(
			await runPredicateRefinementStep({ ...input, actions, now: () => elapsed })
		).toMatchObject({ scanned: 1, refined: 1, sweepComplete: false });
		expect(cursor.afterId).toBe(HAS_TYPE);
		expect((await runPredicateRefinementStep(input)).refined).toBe(1);
	});

	test('deadline deferral advances within the sweep and retries after wrap', async () => {
		const { kg, input } = fixture();
		const actions: KgIpfsResolveActions = {
			...kg.actions,
			refinePredicateLabel: async (_db, row) =>
				row.id === HAS_TYPE ? { outcome: 'deferred' } : kg.actions.refinePredicateLabel(_db, row),
		};
		expect(await runPredicateRefinementStep({ ...input, actions })).toMatchObject({
			deferred: 1,
			refined: 1,
			sweepComplete: true,
		});
		expect((await runPredicateRefinementStep(input)).refined).toBe(1);
	});
});

describe('prompt discovery rotation and bounded fallback', () => {
	const timeout = () =>
		Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });

	test('wraps within the same tick, includes a behind-cursor name, and never writes an id twice', async () => {
		const kg = createInMemoryIpfsResolveKg();
		for (const id of [HAS_TYPE, OTHER]) {
			kg.seedPredicate(id);
			kg.seedIpfsNode(id, 'cid', { name: id === HAS_TYPE ? 'lower' : 'upper' });
		}
		const calls: string[] = [];
		const ranges: unknown[] = [];
		const actions = {
			...kg.actions,
			listPredicateRefinementCandidates: async (
				...args: Parameters<KgIpfsResolveActions['listPredicateRefinementCandidates']>
			) => {
				ranges.push(args[1]);
				return kg.actions.listPredicateRefinementCandidates(...args);
			},
			refinePredicateLabel: async (
				...args: Parameters<KgIpfsResolveActions['refinePredicateLabel']>
			) => {
				calls.push(args[1].id);
				return kg.actions.refinePredicateLabel(...args);
			},
		};
		const cursor = { afterId: `0xa7${'0'.repeat(62)}`, throughId: null };
		const result = await runPredicateRefinementStep({
			db: kg.db,
			actions,
			database: database(),
			logger: capture().logger,
			cursor,
		});
		expect(result).toMatchObject({ refined: 2, scanned: 2, sweepComplete: true });
		expect(calls).toEqual([OTHER, HAS_TYPE]);
		expect(new Set(calls).size).toBe(calls.length);
		expect(ranges).toEqual([
			{
				afterId: `0xa7${'0'.repeat(62)}`,
				beforeId: null,
				limit: 200,
				timeoutMs: 800,
				onProbeTimeout: expect.any(Function),
			},
			{
				afterId: null,
				beforeId: `0xa7${'0'.repeat(62)}`,
				limit: 199,
				timeoutMs: 800,
				onProbeTimeout: expect.any(Function),
			},
		]);
	});

	test('repeated selector deadlines advance an independent fallback without opening the database circuit', async () => {
		const kg = createInMemoryIpfsResolveKg();
		for (let i = 1; i <= 401; i += 1) {
			const id = `0x${i.toString(16).padStart(64, '0')}`;
			kg.seedPredicate(id);
			kg.seedIpfsNode(id, 'cid', { name: i === 401 ? 'target' : '\u00a0' });
		}
		const circuit = new CircuitBreaker({
			name: 'database',
			failureThreshold: 1,
			resetAfterMs: 1000,
		});
		const cursor = {
			afterId: OTHER,
			throughId: null as string | null,
			fallbackAfterId: null as string | null,
		};
		const actions = {
			...kg.actions,
			listPredicateRefinementCandidates: async () => {
				throw timeout();
			},
		};
		const results = [];
		for (let i = 0; i < 3; i += 1)
			results.push(
				await runPredicateRefinementStep({
					db: kg.db,
					actions,
					database: circuit,
					logger: capture().logger,
					cursor,
				})
			);
		expect(results.map((r) => r.fallbackScanned)).toEqual([200, 200, 1]);
		expect(results.map((r) => r.refined)).toEqual([0, 0, 1]);
		expect(results.map((r) => r.selectorTimeouts)).toEqual([1, 1, 1]);
		expect(results.at(-1)?.fallbackComplete).toBe(true);
		expect(cursor).toEqual({ afterId: OTHER, throughId: null, fallbackAfterId: null });
	});

	test('fallback after a wrapped selector timeout deduplicates already handled ids within the shared 200 cap', async () => {
		const kg = createInMemoryIpfsResolveKg();
		kg.seedPredicate(HAS_TYPE);
		kg.seedIpfsNode(HAS_TYPE, 'cid', { name: 'first' });
		kg.seedPredicate(OTHER);
		kg.seedIpfsNode(OTHER, 'cid', { name: 'second' });
		let ranges = 0;
		const writes: string[] = [];
		const actions = {
			...kg.actions,
			listPredicateRefinementCandidates: async (
				...args: Parameters<KgIpfsResolveActions['listPredicateRefinementCandidates']>
			) => {
				if (++ranges === 2) throw timeout();
				return kg.actions.listPredicateRefinementCandidates(...args);
			},
			// Persistent conflicts keep rows eligible for the fallback; duplicate attempts must not occur.
			refinePredicateLabel: async (
				_db: Parameters<KgIpfsResolveActions['refinePredicateLabel']>[0],
				row: Parameters<KgIpfsResolveActions['refinePredicateLabel']>[1]
			) => {
				writes.push(row.id);
				return { outcome: 'slug_conflict' as const };
			},
		};
		const result = await runPredicateRefinementStep({
			db: kg.db,
			actions,
			database: database(),
			logger: capture().logger,
			cursor: { afterId: HAS_TYPE, throughId: null },
		});
		expect(result.selectorTimeouts).toBe(1);
		expect(result.scanned).toBeLessThanOrEqual(200);
		expect(writes).toEqual([OTHER, HAS_TYPE]);
	});

	test('caller-requested cancellation and unknown selector errors propagate without entering fallback', async () => {
		for (const error of [
			Object.assign(new Error('canceling statement due to user request'), { code: '57014' }),
			new Error('connection lost'),
		]) {
			const kg = createInMemoryIpfsResolveKg();
			let fallback = false;
			const actions = {
				...kg.actions,
				listPredicateRefinementCandidates: async () => {
					throw error;
				},
				listPredicateRefinementPage: async () => {
					fallback = true;
					return { rows: [], throughId: null };
				},
			};
			const cursor = { afterId: HAS_TYPE, throughId: null };
			await expect(
				runPredicateRefinementStep({
					db: kg.db,
					actions,
					database: database(),
					logger: capture().logger,
					cursor,
				})
			).rejects.toThrow(error.message);
			expect(fallback).toBe(false);
			expect(cursor).toEqual({ afterId: HAS_TYPE, throughId: null });
		}
	});
});

test('wrapped selector delay cannot consume the independently reserved fallback progress', async () => {
	const kg = createInMemoryIpfsResolveKg();
	for (const id of [HAS_TYPE, OTHER]) {
		kg.seedPredicate(id);
		kg.seedIpfsNode(id, 'cid', { name: id === HAS_TYPE ? 'lower' : 'upper' });
	}
	let clock = 0,
		queries = 0;
	const actions = {
		...kg.actions,
		listPredicateRefinementCandidates: async (
			...args: Parameters<KgIpfsResolveActions['listPredicateRefinementCandidates']>
		) => {
			if (++queries === 2) {
				clock = 2000;
				throw Object.assign(new Error('canceling statement due to statement timeout'), {
					code: '57014',
				});
			}
			return kg.actions.listPredicateRefinementCandidates(...args);
		},
		refinePredicateLabel: async (
			...args: Parameters<KgIpfsResolveActions['refinePredicateLabel']>
		) => {
			const r = await kg.actions.refinePredicateLabel(...args);
			clock += 20;
			return r;
		},
	};
	const result = await runPredicateRefinementStep({
		db: kg.db,
		actions,
		database: database(),
		logger: capture().logger,
		cursor: { afterId: HAS_TYPE, throughId: null },
		now: () => clock,
	});
	expect(result).toMatchObject({ refined: 2, selectorTimeouts: 1, fallbackScanned: 2 });
	expect(kg.predicates.get(HAS_TYPE)?.label).toBe('lower');
});

test('legacy stateless step callers retain prompt discovery for a sole sparse eligible row', async () => {
	const kg = createInMemoryIpfsResolveKg();
	for (let i = 1; i <= 311; i += 1) {
		const id = `0x${i.toString(16).padStart(64, '0')}`;
		kg.seedPredicate(id);
		if (i === 311) kg.seedIpfsNode(id, 'cid', { name: 'visible' });
	}
	expect(
		(
			await runPredicateRefinementStep({
				db: kg.db,
				actions: kg.actions,
				database: database(),
				logger: capture().logger,
			})
		).refined
	).toBe(1);
});

describe('payload-free deadline observability', () => {
	test('repeated total no-progress timeouts emit a rate-limited aggregate without atom data', async () => {
		const kg = createInMemoryIpfsResolveKg();
		const { logger, entries } = capture();
		let clock = 0;
		const timeout = () =>
			Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
		const actions = {
			...kg.actions,
			listPredicateRefinementCandidates: async (
				_db: Parameters<KgIpfsResolveActions['listPredicateRefinementCandidates']>[0],
				input: Parameters<KgIpfsResolveActions['listPredicateRefinementCandidates']>[1]
			) => {
				input?.onProbeTimeout?.();
				throw timeout();
			},
			listPredicateRefinementPage: async () => {
				throw timeout();
			},
		};
		const input = {
			db: kg.db,
			actions,
			database: database(),
			logger,
			cursor: { afterId: null, throughId: null },
			now: () => clock,
		};
		expect(await runPredicateRefinementStep(input)).toMatchObject({
			scanned: 0,
			selectorTimeouts: 2,
			selectorProbeTimeouts: 1,
			recoveredProbeTimeouts: 0,
		});
		await runPredicateRefinementStep(input);
		expect(entries).toHaveLength(1);
		clock = 60_001;
		await runPredicateRefinementStep(input);
		expect(entries).toHaveLength(2);
		expect(entries[1]?.context).toEqual({
			outcome: 'deferred',
			calls: 2,
			selectorTimeouts: 4,
			probeTimeouts: 2,
			recoveredProbeTimeouts: 0,
			noProgressCalls: 2,
			fallbackScanned: 0,
		});
		expect(
			entries.every(
				(e) => e.level === 'warn' && e.message === 'kg predicate discovery deadline summary'
			)
		).toBe(true);
	});

	test('recovered probes are distinguishable and do not suppress the first total timeout warning', async () => {
		const kg = createInMemoryIpfsResolveKg();
		const { logger, entries } = capture();
		const recovered = {
			...kg.actions,
			listPredicateRefinementCandidates: async (
				_db: Parameters<KgIpfsResolveActions['listPredicateRefinementCandidates']>[0],
				input: Parameters<KgIpfsResolveActions['listPredicateRefinementCandidates']>[1]
			) => {
				input?.onProbeTimeout?.();
				return [];
			},
		};
		const input = {
			db: kg.db,
			database: database(),
			logger,
			cursor: { afterId: null, throughId: null },
			now: () => 0,
		};
		expect(await runPredicateRefinementStep({ ...input, actions: recovered })).toMatchObject({
			selectorTimeouts: 0,
			selectorProbeTimeouts: 1,
			recoveredProbeTimeouts: 1,
		});
		const blocked = {
			...recovered,
			listPredicateRefinementPage: async () => {
				throw Object.assign(new Error('canceling statement due to statement timeout'), {
					code: '57014',
				});
			},
			listPredicateRefinementCandidates: async () => {
				throw Object.assign(new Error('canceling statement due to statement timeout'), {
					code: '57014',
				});
			},
		};
		await runPredicateRefinementStep({ ...input, actions: blocked });
		expect(entries).toHaveLength(2);
		expect(entries[0]?.context).toMatchObject({
			outcome: 'recovered',
			recoveredProbeTimeouts: 1,
			selectorTimeouts: 0,
		});
		expect(entries[1]?.context).toMatchObject({
			outcome: 'deferred',
			selectorTimeouts: 2,
			noProgressCalls: 1,
		});
	});
});
