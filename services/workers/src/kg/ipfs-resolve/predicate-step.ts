import { PREDICATE_REFINEMENT_BATCH } from '@0xintuition/database-kg/actions';
import { refinedPredicateValues } from '../../core/predicate-slug';
import {
	formatError,
	type IpfsResolveStepDeps,
	KG_IPFS_RESOLVE_ACTIONS,
	type KgIpfsResolveActions,
} from './actions';

export type PredicateRefinementStepResult = {
	candidates: number;
	refined: number;
	slugConflicts: number;
	/** The guard matched nothing: the row was refined or edited since it was read. */
	unchanged: number;
	/** Candidates the action refused before any query (an id it does not accept). */
	refused: number;
};

/**
 * The predicate step (FR-27). Refines up to 200 lazily created predicates
 * per tick: label is the node's trimmed name cut to 200 characters, slug is
 * `<base>-<16 hex of the id>`. Each refined row logs `kg predicate refined`
 * with `predicateId`, `label` and `slug` as written; a slug conflict leaves
 * the row lazy and is counted.
 */
export async function runPredicateRefinementStep(
	input: IpfsResolveStepDeps & { signal?: AbortSignal }
): Promise<PredicateRefinementStepResult> {
	const actions: KgIpfsResolveActions = input.actions ?? KG_IPFS_RESOLVE_ACTIONS;
	const { db, database, logger, metrics } = input;
	const candidates = await database.execute(() =>
		actions.listPredicateRefinementCandidates(db, { limit: PREDICATE_REFINEMENT_BATCH })
	);
	const result: PredicateRefinementStepResult = {
		candidates: candidates.length,
		refined: 0,
		slugConflicts: 0,
		unchanged: 0,
		refused: 0,
	};
	for (const candidate of candidates) {
		if (input.signal?.aborted) {
			break;
		}
		const { label, slug } = refinedPredicateValues(candidate);
		let outcome: Awaited<ReturnType<KgIpfsResolveActions['refinePredicateLabel']>>['outcome'];
		try {
			({ outcome } = await database.execute(() =>
				actions.refinePredicateLabel(db, { id: candidate.id, label, slug })
			));
		} catch (error) {
			if ((error as { code?: unknown } | null)?.code !== 'INVALID_INPUT') {
				throw error;
			}
			result.refused += 1;
			logger.warn('kg predicate refinement refused', {
				predicateId: candidate.id,
				error: formatError(error),
			});
			continue;
		}
		if (outcome === 'refined') {
			result.refined += 1;
			metrics?.incrementPredicateLabelsRefined('refined');
			logger.info('kg predicate refined', { predicateId: candidate.id, label, slug });
		} else if (outcome === 'slug_conflict') {
			result.slugConflicts += 1;
			metrics?.incrementPredicateLabelsRefined('slug_conflict');
		} else {
			result.unchanged += 1;
		}
	}
	return result;
}
