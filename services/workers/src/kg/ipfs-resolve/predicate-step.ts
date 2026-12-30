import {
	isPredicateRefinementTimeout,
	PREDICATE_REFINEMENT_BATCH,
	type PredicateRefinementCursor,
} from '@0xintuition/database-kg/actions';
import { refinedPredicateValues } from '../../core/predicate-slug';
import {
	formatError,
	type IpfsResolveStepDeps,
	KG_IPFS_RESOLVE_ACTIONS,
	type KgIpfsResolveActions,
} from './actions';

export const PREDICATE_REFINEMENT_STEP_BUDGET_MS = 1000;
export const PREDICATE_REFINEMENT_QUERY_TIMEOUT_MS = 100;
export const PREDICATE_REFINEMENT_FALLBACK_BUDGET_MS = 100;
/** At most two ranges per tick. Pool acquisition is outside PostgreSQL's deadline. */
export const PREDICATE_REFINEMENT_SELECTOR_TIMEOUT_MS = 800;

export type PredicateRefinementStepResult = {
	/** Eligible rows attempted plus raw fallback rows examined; at most 200. */
	scanned: number;
	candidates: number;
	refined: number;
	slugConflicts: number;
	unchanged: number;
	refused: number;
	deferred: number;
	/** Completed the eligible circular range, without handling an id twice. */
	sweepComplete: boolean;
	selectorTimeouts: number;
	selectorProbeTimeouts: number;
	recoveredProbeTimeouts: number;
	fallbackScanned: number;
	fallbackComplete: boolean;
	/** Row budget expired; a pool wait before the first row never consumes it. */
	yielded: boolean;
};

export function createPredicateRefinementCursor(): PredicateRefinementCursor {
	return { afterId: null, throughId: null };
}

/**
 * Prompt eligible discovery first, with fair rotation and same-tick wrap bounded
 * by the starting id. If a range exceeds its server deadline, a separate indexed
 * raw sweep still advances. Both paths share a 200-row attempt cap. Unbounded
 * first-tick guarantees under overload/restarts require an indexed change queue.
 *
 * The loop retains the cursor. Stateless callers retain first-tick discovery;
 * fairness through repeated conflicts/locks requires retaining it across calls.
 * No raced/detached query: observe writes before advancing. Cancellation and
 * unknown errors leave the unhandled suffix pending. Restart safely replays.
 */
export async function runPredicateRefinementStep(
	input: IpfsResolveStepDeps & {
		cursor?: PredicateRefinementCursor;
		signal?: AbortSignal;
		now?: () => number;
	}
): Promise<PredicateRefinementStepResult> {
	const actions = input.actions ?? KG_IPFS_RESOLVE_ACTIONS;
	const { db, database, logger, metrics } = input;
	const cursor = input.cursor ?? createPredicateRefinementCursor();
	const now = input.now ?? (() => performance.now());
	let deadline: number | undefined;
	const result: PredicateRefinementStepResult = {
		scanned: 0,
		candidates: 0,
		refined: 0,
		slugConflicts: 0,
		unchanged: 0,
		refused: 0,
		deferred: 0,
		sweepComplete: false,
		selectorTimeouts: 0,
		selectorProbeTimeouts: 0,
		recoveredProbeTimeouts: 0,
		fallbackScanned: 0,
		fallbackComplete: false,
		yielded: false,
	};
	const finish = () => {
		if (!input.signal?.aborted) reportDiscoveryDeadlines(input.logger, result, now());
		return result;
	};
	const seen = new Set<string>();
	const stopped = () => {
		if (input.signal?.aborted) return true;
		if (result.scanned >= PREDICATE_REFINEMENT_BATCH) return true;
		if (deadline !== undefined && now() >= deadline) {
			result.yielded = true;
			return true;
		}
		return false;
	};
	async function handle(row: { id: string; name: string | null }, fallback: boolean) {
		// Selection may wait for the pool. Start the work budget only once rows
		// are available, so an otherwise successful delayed tick makes progress.
		deadline ??= now() + PREDICATE_REFINEMENT_STEP_BUDGET_MS;
		if (stopped()) return false;
		if (!seen.has(row.id) && row.name !== null) {
			result.candidates += 1;
			const { label, slug } = refinedPredicateValues({ id: row.id, name: row.name });
			let outcome:
				| Awaited<ReturnType<KgIpfsResolveActions['refinePredicateLabel']>>['outcome']
				| undefined;
			if (label === '') result.refused += 1;
			else {
				try {
					({ outcome } = await database.execute(() =>
						actions.refinePredicateLabel(db, {
							id: row.id,
							label,
							slug,
							timeoutMs: Math.max(
								1,
								Math.min(PREDICATE_REFINEMENT_QUERY_TIMEOUT_MS, Math.floor(deadline! - now()))
							),
						})
					));
				} catch (error) {
					if ((error as { code?: unknown } | null)?.code !== 'INVALID_INPUT') throw error;
					result.refused += 1;
					logger.warn('kg predicate refinement refused', {
						predicateId: row.id,
						error: formatError(error),
					});
				}
				if (outcome === 'refined') {
					result.refined += 1;
					metrics?.incrementPredicateLabelsRefined('refined');
					logger.info('kg predicate refined', { predicateId: row.id, label, slug });
				} else if (outcome === 'slug_conflict') {
					result.slugConflicts += 1;
					metrics?.incrementPredicateLabelsRefined('slug_conflict');
				} else if (outcome === 'unchanged') result.unchanged += 1;
				else if (outcome === 'deferred') result.deferred += 1;
			}
		}
		seen.add(row.id);
		result.scanned += 1;
		if (fallback) {
			cursor.fallbackAfterId = row.id;
			result.fallbackScanned += 1;
		} else cursor.afterId = row.id;
		return true;
	}
	// Catch only recognized server deadlines INSIDE the circuit, so an expected
	// bounded scan yield does not open the shared database circuit as an outage.
	async function select(afterId: string | null, beforeId: string | null, limit: number) {
		return database.execute(async () => {
			let probeTimeouts = 0;
			try {
				const rows = await actions.listPredicateRefinementCandidates(db, {
					afterId,
					beforeId,
					limit,
					timeoutMs: PREDICATE_REFINEMENT_SELECTOR_TIMEOUT_MS,
					onProbeTimeout: () => {
						probeTimeouts += 1;
						result.selectorProbeTimeouts += 1;
					},
					...(input.signal ? { signal: input.signal } : {}),
				});
				if (!input.signal?.aborted) result.recoveredProbeTimeouts += probeTimeouts;
				return rows;
			} catch (error) {
				if (!isPredicateRefinementTimeout(error)) throw error;
				result.selectorTimeouts += 1;
				return null;
			}
		});
	}
	if (stopped()) return finish();
	const start = cursor.afterId;
	let timedOut = false;
	for (const [afterId, beforeId] of start === null
		? [[null, null]]
		: [
				[start, null],
				[null, start],
			]) {
		if (stopped()) break;
		const limit = PREDICATE_REFINEMENT_BATCH - result.scanned;
		const rows = await select(afterId ?? null, beforeId ?? null, limit);
		if (input.signal?.aborted) return finish();
		if (rows === null) {
			timedOut = true;
			break;
		}
		for (const row of rows) if (!(await handle(row, false))) break;
		if (input.signal?.aborted || result.yielded) break;
		if (beforeId === start && cursor.afterId === start) result.sweepComplete = true;
		if (rows.length >= limit) break;
		if (start === null || beforeId === start) result.sweepComplete = true;
	}
	if (!timedOut || input.signal?.aborted || result.scanned >= PREDICATE_REFINEMENT_BATCH)
		return finish();
	if (deadline !== undefined && now() >= deadline) result.yielded = true;
	const limit = PREDICATE_REFINEMENT_BATCH - result.scanned;
	const page = await database.execute(async () => {
		try {
			return await actions.listPredicateRefinementPage(db, {
				afterId: cursor.fallbackAfterId ?? null,
				throughId: cursor.throughId,
				limit,
				timeoutMs: PREDICATE_REFINEMENT_QUERY_TIMEOUT_MS,
			});
		} catch (error) {
			if (!isPredicateRefinementTimeout(error)) throw error;
			result.selectorTimeouts += 1;
			return null;
		}
	});
	if (!page || input.signal?.aborted) return finish();
	cursor.throughId = page.throughId;
	// Reserve independent fallback work even if a wrapped selector or its pool
	// wait exhausted the primary row budget. Share the total 200-row cap.
	deadline = now() + PREDICATE_REFINEMENT_FALLBACK_BUDGET_MS;
	for (const row of page.rows) if (!(await handle(row, true))) break;
	if (
		result.fallbackScanned === page.rows.length &&
		(page.rows.length < limit || cursor.fallbackAfterId === page.throughId)
	) {
		cursor.fallbackAfterId = null;
		cursor.throughId = null;
		result.fallbackComplete = true;
	}
	return finish();
}

type DeadlineBucket = {
	lastAt?: number;
	calls: number;
	total: number;
	probes: number;
	recovered: number;
	noProgress: number;
	fallback: number;
};
const deadlineWarnings = new WeakMap<
	IpfsResolveStepDeps['logger'],
	Partial<Record<'deferred' | 'recovered', DeadlineBucket>>
>();
/** Two fixed classes, at most one aggregate warning/minute/class/logger. No atom payloads. */
function reportDiscoveryDeadlines(
	logger: IpfsResolveStepDeps['logger'],
	result: PredicateRefinementStepResult,
	at: number
): void {
	if (result.selectorTimeouts === 0 && result.selectorProbeTimeouts === 0) return;
	const outcome = result.selectorTimeouts > 0 ? 'deferred' : 'recovered';
	const state = deadlineWarnings.get(logger) ?? {};
	const bucket = state[outcome] ?? {
		calls: 0,
		total: 0,
		probes: 0,
		recovered: 0,
		noProgress: 0,
		fallback: 0,
	};
	bucket.calls += 1;
	bucket.total += result.selectorTimeouts;
	bucket.probes += result.selectorProbeTimeouts;
	bucket.recovered += result.recoveredProbeTimeouts;
	bucket.noProgress += Number(result.selectorTimeouts > 0 && result.scanned === 0);
	bucket.fallback += result.fallbackScanned;
	state[outcome] = bucket;
	deadlineWarnings.set(logger, state);
	if (bucket.lastAt !== undefined && at - bucket.lastAt < 60_000) return;
	logger.warn('kg predicate discovery deadline summary', {
		outcome,
		calls: bucket.calls,
		selectorTimeouts: bucket.total,
		probeTimeouts: bucket.probes,
		recoveredProbeTimeouts: bucket.recovered,
		noProgressCalls: bucket.noProgress,
		fallbackScanned: bucket.fallback,
	});
	state[outcome] = {
		lastAt: at,
		calls: 0,
		total: 0,
		probes: 0,
		recovered: 0,
		noProgress: 0,
		fallback: 0,
	};
}
