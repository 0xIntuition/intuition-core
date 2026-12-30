import {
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

/** Stop starting work after one second; each database statement also has a deadline. */
export const PREDICATE_REFINEMENT_STEP_BUDGET_MS = 1000;
export const PREDICATE_REFINEMENT_QUERY_TIMEOUT_MS = 100;

export type PredicateRefinementStepResult = {
	/** Raw predicates examined, including rows without an eligible name. */
	scanned: number;
	candidates: number;
	refined: number;
	slugConflicts: number;
	unchanged: number;
	refused: number;
	/** A row/unique-index lock or statement deadline; retried on the next sweep. */
	deferred: number;
	sweepComplete: boolean;
};

export function createPredicateRefinementCursor(): PredicateRefinementCursor {
	return { afterId: null, throughId: null };
}

/**
 * A finite keyset sweep, at most 200 examined rows per call. The loop owns the
 * cursor across ticks. New/changed rows behind it wait until wrap. Restart
 * resets the cursor: replay is safe because writes remain guarded/idempotent,
 * but liveness requires enough uninterrupted calls to complete a sweep.
 *
 * Advance only after a row was handled, including refusal/conflict/deadline
 * deferral. On unexpected errors or interruption, retry the unhandled suffix.
 * A deadline is not a client/network cancellation: awaited database work is
 * observed to completion, bounded server-side by transaction-local timeouts.
 */
export async function runPredicateRefinementStep(
	input: IpfsResolveStepDeps & {
		cursor: PredicateRefinementCursor;
		signal?: AbortSignal;
		now?: () => number;
	}
): Promise<PredicateRefinementStepResult> {
	const actions: KgIpfsResolveActions = input.actions ?? KG_IPFS_RESOLVE_ACTIONS;
	const { db, database, logger, metrics, cursor } = input;
	const now = input.now ?? (() => performance.now());
	const deadline = now() + PREDICATE_REFINEMENT_STEP_BUDGET_MS;
	const result: PredicateRefinementStepResult = {
		scanned: 0,
		candidates: 0,
		refined: 0,
		slugConflicts: 0,
		unchanged: 0,
		refused: 0,
		deferred: 0,
		sweepComplete: false,
	};
	if (input.signal?.aborted) return result;
	const page = await database.execute(() =>
		actions.listPredicateRefinementPage(db, {
			...cursor,
			limit: PREDICATE_REFINEMENT_BATCH,
			timeoutMs: PREDICATE_REFINEMENT_QUERY_TIMEOUT_MS,
		})
	);
	if (input.signal?.aborted) return result;
	cursor.throughId = page.throughId;
	for (const row of page.rows) {
		if (input.signal?.aborted || now() >= deadline) break;
		if (row.name !== null) {
			result.candidates += 1;
			const { label, slug } = refinedPredicateValues({ id: row.id, name: row.name });
			let outcome:
				| Awaited<ReturnType<KgIpfsResolveActions['refinePredicateLabel']>>['outcome']
				| undefined;
			if (label === '') {
				result.refused += 1;
			} else {
				try {
					({ outcome } = await database.execute(() =>
						actions.refinePredicateLabel(db, {
							id: row.id,
							label,
							slug,
							timeoutMs: Math.max(
								1,
								Math.min(PREDICATE_REFINEMENT_QUERY_TIMEOUT_MS, Math.floor(deadline - now()))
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
					outcome = undefined;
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
		cursor.afterId = row.id;
		result.scanned += 1;
	}
	if (
		result.scanned === page.rows.length &&
		(page.rows.length < PREDICATE_REFINEMENT_BATCH || cursor.afterId === page.throughId)
	) {
		cursor.afterId = null;
		cursor.throughId = null;
		result.sweepComplete = true;
	}
	return result;
}
