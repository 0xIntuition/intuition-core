import {
	formatError,
	type IpfsResolveStepDeps,
	isLiveLeaseRefusal,
	KG_IPFS_RESOLVE_ACTIONS,
	type KgIpfsResolveActions,
} from './actions';

export type IpfsRequeueStepInput = IpfsResolveStepDeps & {
	/** The requeue limit: four times the batch size (FR-15). */
	limit: number;
	/**
	 * Slice mode only: requeue only nodes whose canonical CID is in this list.
	 * The background loop passes none, so its step is global.
	 */
	cids?: readonly string[] | null;
	/** Stop between nodes once this aborts. */
	signal?: AbortSignal;
};

export type IpfsRequeueStepResult = {
	/** Nodes the selection returned. */
	selected: number;
	/** Ids of the nodes whose parse (with cascade) was reset, in call order. */
	requeuedNodeIds: string[];
	/** Nodes refused for a live lease; a later tick selects them again. */
	skippedLeased: number;
	/** Nodes that no longer existed when their requeue ran. */
	skippedMissing: number;
};

/**
 * The requeue step (FR-15). Selects up to `limit` completed `ipfs_uri` nodes
 * whose recorded `ipfs.status` (`pending` or `unavailable`) differs from
 * their cache row's settled status, and resets parse with cascade through
 * `requeueNodeProcessingStage`, reason `ipfs_document_<row status>`, without
 * `force`. A node under a live lease is skipped; any other error throws.
 */
export async function runIpfsRequeueStep(
	input: IpfsRequeueStepInput
): Promise<IpfsRequeueStepResult> {
	const actions: KgIpfsResolveActions = input.actions ?? KG_IPFS_RESOLVE_ACTIONS;
	const { db, database, logger, metrics } = input;
	const candidates = await database.execute(() =>
		actions.listIpfsRequeueCandidates(db, {
			limit: input.limit,
			...(input.cids ? { cids: input.cids } : {}),
		})
	);
	const result: IpfsRequeueStepResult = {
		selected: candidates.length,
		requeuedNodeIds: [],
		skippedLeased: 0,
		skippedMissing: 0,
	};
	try {
		for (const candidate of candidates) {
			if (input.signal?.aborted) {
				break;
			}
			try {
				await database.execute(() =>
					actions.requeueNodeProcessingStage(db, {
						stage: 'parse',
						nodeId: candidate.nodeId,
						reason: `ipfs_document_${candidate.documentStatus}`,
						cascadeDownstream: true,
					})
				);
				result.requeuedNodeIds.push(candidate.nodeId);
			} catch (error) {
				if (isLiveLeaseRefusal(error)) {
					result.skippedLeased += 1;
					continue;
				}
				if (isNodeNotFound(error)) {
					result.skippedMissing += 1;
					continue;
				}
				throw error;
			}
		}
	} finally {
		if (result.requeuedNodeIds.length > 0) {
			metrics?.incrementIpfsRequeuedNodes(result.requeuedNodeIds.length);
		}
	}
	if (result.selected > 0) {
		logger.info('kg ipfs requeue step finished', {
			selected: result.selected,
			requeued: result.requeuedNodeIds.length,
			skippedLeased: result.skippedLeased,
			skippedMissing: result.skippedMissing,
		});
	}
	return result;
}

function isNodeNotFound(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		(error as { code?: unknown }).code === 'NOT_FOUND' &&
		formatError(error).includes('not found')
	);
}
