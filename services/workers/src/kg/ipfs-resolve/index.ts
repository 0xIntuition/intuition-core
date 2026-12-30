import type {
	IpfsDocumentCounts,
	PredicateRefinementCursor,
} from '@0xintuition/database-kg/actions';
import { type IpfsGatewayPool, sleepOnClock } from '../../core/ipfs-resolver';
import type { WorkerConfig } from '../../shared/config';
import { runReconciliationLoop } from '../../shared/reconciliation';
import { type IpfsResolveStepDeps, KG_IPFS_RESOLVE_ACTIONS } from './actions';
import {
	createPredicateRefinementCursor,
	type PredicateRefinementStepResult,
	runPredicateRefinementStep,
} from './predicate-step';
import { type IpfsRequeueStepResult, runIpfsRequeueStep } from './requeue-step';
import { type IpfsClaimResolveResult, runIpfsClaimResolveStep } from './resolve-step';

export {
	formatError,
	type IpfsResolveStepDeps,
	isLiveLeaseRefusal,
	KG_IPFS_RESOLVE_ACTIONS,
	type KgIpfsResolveActions,
} from './actions';
export { type PredicateRefinementStepResult, runPredicateRefinementStep } from './predicate-step';
export {
	type IpfsRequeueStepInput,
	type IpfsRequeueStepResult,
	runIpfsRequeueStep,
} from './requeue-step';
export {
	type IpfsCidResult,
	type IpfsClaimResolveInput,
	type IpfsClaimResolveResult,
	type IpfsReleaseReason,
	runIpfsClaimResolveStep,
} from './resolve-step';

export const IPFS_RESOLVE_LOOP_NAME = 'kg-ipfs-resolve';

export type KgIpfsResolveLoopInput = IpfsResolveStepDeps & {
	config: Pick<WorkerConfig, 'leaseMs' | 'reconcileIntervalMs' | 'retryBaseMs' | 'retryMaxMs'>;
	/** One pool per process, shared by every attempt; its clock is the loop's clock. */
	pool: IpfsGatewayPool;
	/** The worker's shutdown signal. */
	signal: AbortSignal;
};

export type IpfsResolveTickResult = {
	/** Whether the claim and resolve step ran (fetching enabled, pool not empty, a gateway usable). */
	claimRan: boolean;
	resolve: IpfsClaimResolveResult | undefined;
	requeue: IpfsRequeueStepResult | undefined;
	predicates: PredicateRefinementStepResult | undefined;
	/** Cache row counts sampled at the end of the tick. */
	documents: IpfsDocumentCounts | undefined;
	/** A full batch: the next tick starts without the interval. */
	skipSleep: boolean;
};

/**
 * One tick of `kg-ipfs-resolve` (FR-14): the claim and resolve step, then
 * the requeue step (FR-15), then the predicate step (FR-27), then the
 * pending gauge. The claim step runs only when fetching is enabled, the pool
 * is not empty and a gateway is usable; the other steps always run. A claim
 * that filled the batch asks for the next tick at once. After shutdown the
 * tick stops where it is, once the claim step has released its rows.
 */
export async function runKgIpfsResolveTick(
	input: KgIpfsResolveLoopInput & { predicateCursor?: PredicateRefinementCursor }
): Promise<IpfsResolveTickResult> {
	const actions = input.actions ?? KG_IPFS_RESOLVE_ACTIONS;
	const deps: IpfsResolveStepDeps = { ...input, actions };
	const { pool, signal } = input;
	const tick: IpfsResolveTickResult = {
		claimRan: false,
		resolve: undefined,
		requeue: undefined,
		predicates: undefined,
		documents: undefined,
		skipSleep: false,
	};
	if (signal.aborted) {
		return tick;
	}

	if (pool.canResolve()) {
		tick.claimRan = true;
		tick.resolve = await runIpfsClaimResolveStep({
			...deps,
			pool,
			leaseMs: input.config.leaseMs,
			batchSize: pool.batchSize,
			signal,
		});
	}
	if (signal.aborted) {
		return tick;
	}

	tick.requeue = await runIpfsRequeueStep({ ...deps, limit: pool.requeueLimit, signal });
	if (signal.aborted) {
		return tick;
	}
	tick.predicates = await runPredicateRefinementStep({
		...deps,
		signal,
		cursor: input.predicateCursor,
	});
	if (signal.aborted) {
		return tick;
	}

	tick.documents = await input.database.execute(() =>
		actions.countIpfsDocuments(input.db, { now: new Date(pool.clock.now()) })
	);
	input.metrics?.setIpfsPendingDocuments({
		new: tick.documents.pending - tick.documents.deferred,
		deferred: tick.documents.deferred,
	});

	tick.skipSleep =
		tick.claimRan && tick.resolve !== undefined && tick.resolve.claimed.length >= pool.batchSize;
	return tick;
}

/**
 * The `kg-ipfs-resolve` loop of the parse-worker process (FR-14). Runs one
 * tick at the reconcile interval, measured on the pool's clock, and the next
 * tick at once after a full batch. A failed tick backs off and retries; it
 * never stops the parse loop. Returns after shutdown, once the last tick has
 * released its claims.
 */
export async function runKgIpfsResolveLoop(
	input: KgIpfsResolveLoopInput & { onTick?: (tick: IpfsResolveTickResult) => void }
): Promise<void> {
	const { pool } = input;
	const predicateCursor = createPredicateRefinementCursor();
	const logger = input.logger.child({ loop: IPFS_RESOLVE_LOOP_NAME });
	input.metrics?.initializeIpfsMetrics({ gateways: pool.hosts });
	logger.info('kg ipfs resolve loop started', {
		fetchEnabled: pool.fetchEnabled,
		gateways: pool.hosts,
		batchSize: pool.batchSize,
		requeueLimit: pool.requeueLimit,
	});
	await runReconciliationLoop({
		name: IPFS_RESOLVE_LOOP_NAME,
		intervalMs: input.config.reconcileIntervalMs,
		signal: input.signal,
		logger,
		sleep: (ms, signal) => sleepOnClock(pool.clock, ms, signal),
		failureBackoffBaseMs: input.config.retryBaseMs,
		failureBackoffMaxMs: input.config.retryMaxMs,
		run: async () => {
			const tick = await runKgIpfsResolveTick({ ...input, logger, predicateCursor });
			input.onTick?.(tick);
			return { skipSleep: tick.skipSleep };
		},
	});
	logger.info('kg ipfs resolve loop stopped');
}

/**
 * Runs the parse loop and the resolve loop of the parse-worker process side
 * by side under one stop signal. Shutdown stops both. When either returns or
 * throws, the other is stopped too and awaited, so the resolve loop has
 * released its claims before the caller closes the database connection. The
 * first error is rethrown; a resolve-loop error is never fed to the parse
 * loop's circuits.
 */
export async function runAlongsideIpfsResolveLoop(input: {
	signal: AbortSignal;
	main: (signal: AbortSignal) => Promise<void>;
	resolveLoop: (signal: AbortSignal) => Promise<void>;
}): Promise<void> {
	const stop = new AbortController();
	const forward = () => stop.abort();
	if (input.signal.aborted) {
		stop.abort();
	} else {
		input.signal.addEventListener('abort', forward, { once: true });
	}
	const run = (task: (signal: AbortSignal) => Promise<void>) =>
		Promise.resolve()
			.then(() => task(stop.signal))
			.finally(() => stop.abort());
	try {
		const [main, resolveLoop] = await Promise.allSettled([run(input.main), run(input.resolveLoop)]);
		if (main.status === 'rejected') {
			throw main.reason;
		}
		if (resolveLoop.status === 'rejected') {
			throw resolveLoop.reason;
		}
	} finally {
		input.signal.removeEventListener('abort', forward);
	}
}
