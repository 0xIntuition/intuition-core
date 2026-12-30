import {
	claimDueIpfsDocuments,
	countIpfsDocuments,
	type KgActionDb,
	KgActionError,
	listIpfsRequeueCandidates,
	listPredicateRefinementCandidates,
	listPredicateRefinementPage,
	recordCountedIpfsAttempt,
	recordDeferredIpfsAttempt,
	refinePredicateLabel,
	releaseIpfsDocumentClaims,
	renewIpfsDocumentClaims,
	requeueNodeProcessingStage,
	storeResolvedIpfsDocument,
} from '@0xintuition/database-kg/actions';
import type { CircuitBreaker } from '../../shared/circuit-breaker';
import type { Logger } from '../../shared/logger';
import type { WorkerMetrics } from '../../shared/metrics';

/**
 * The database actions the resolve loop calls. Production passes the
 * `@0xintuition/database-kg/actions` functions (`KG_IPFS_RESOLVE_ACTIONS`); a
 * test may pass an in-memory implementation with the same signatures
 * (`createInMemoryIpfsResolveKg` in `./testing`).
 */
export type KgIpfsResolveActions = {
	claimDueIpfsDocuments: typeof claimDueIpfsDocuments;
	renewIpfsDocumentClaims: typeof renewIpfsDocumentClaims;
	releaseIpfsDocumentClaims: typeof releaseIpfsDocumentClaims;
	storeResolvedIpfsDocument: typeof storeResolvedIpfsDocument;
	recordCountedIpfsAttempt: typeof recordCountedIpfsAttempt;
	recordDeferredIpfsAttempt: typeof recordDeferredIpfsAttempt;
	countIpfsDocuments: typeof countIpfsDocuments;
	listIpfsRequeueCandidates: typeof listIpfsRequeueCandidates;
	requeueNodeProcessingStage: typeof requeueNodeProcessingStage;
	listPredicateRefinementPage: typeof listPredicateRefinementPage;
	listPredicateRefinementCandidates: typeof listPredicateRefinementCandidates;
	refinePredicateLabel: typeof refinePredicateLabel;
};

export const KG_IPFS_RESOLVE_ACTIONS: KgIpfsResolveActions = {
	claimDueIpfsDocuments,
	renewIpfsDocumentClaims,
	releaseIpfsDocumentClaims,
	storeResolvedIpfsDocument,
	recordCountedIpfsAttempt,
	recordDeferredIpfsAttempt,
	countIpfsDocuments,
	listIpfsRequeueCandidates,
	requeueNodeProcessingStage,
	listPredicateRefinementPage,
	listPredicateRefinementCandidates,
	refinePredicateLabel,
};

/** What every step of the loop needs: the database, its circuit and the outputs. */
export type IpfsResolveStepDeps = {
	db: KgActionDb;
	/** Defaults to `KG_IPFS_RESOLVE_ACTIONS`. */
	actions?: KgIpfsResolveActions;
	/** Every database call runs inside this circuit (the worker's `database` circuit). */
	database: Pick<CircuitBreaker, 'execute'>;
	logger: Logger;
	metrics?: WorkerMetrics;
};

/**
 * `requeueNodeProcessingStage` refused because the node (or a downstream
 * stage) is `processing` under a live lease. The step skips the node; a later
 * tick selects it again.
 */
export function isLiveLeaseRefusal(error: unknown): boolean {
	return (
		error instanceof KgActionError &&
		error.code === 'INVALID_INPUT' &&
		error.message.includes('with a valid lease')
	);
}

export function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
