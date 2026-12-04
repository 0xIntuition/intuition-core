import type { IpfsCountedOutcome } from '@0xintuition/database-kg/actions';
import {
	type IpfsAttemptResult,
	type IpfsGatewayPool,
	type IpfsGatewayRequestRecord,
	IpfsResolverInputError,
	sleepOnClock,
} from '../../core/ipfs-resolver';
import { IPFS_DOCUMENT_RESULTS, type IpfsDocumentResult } from '../../shared/metrics';
import {
	formatError,
	type IpfsResolveStepDeps,
	KG_IPFS_RESOLVE_ACTIONS,
	type KgIpfsResolveActions,
} from './actions';

/** Why a claimed row was released with no result written. */
export type IpfsReleaseReason =
	/** The pool skipped every gateway: none usable, or fetching disabled. */
	| 'no_usable_gateway'
	/** The shutdown signal aborted the attempt. */
	| 'shutdown'
	/** The CID cannot be verified at all (a caller bug; see `IpfsResolverInputError`). */
	| 'invalid_cid'
	/** A result write (or the attempt itself) failed; the claim is released for a later tick. */
	| 'error';

/** What one claimed CID ended as in this step, after its guarded write. */
export type IpfsCidResult =
	| { cid: string; result: 'resolved'; sourceGateway: string; requests: IpfsGatewayRequestRecord[] }
	| {
			cid: string;
			result: 'counted' | 'unavailable';
			outcome: IpfsCountedOutcome;
			attempts: number;
			requests: IpfsGatewayRequestRecord[];
	  }
	| { cid: string; result: 'deferred'; deferrals: number; requests: IpfsGatewayRequestRecord[] }
	| {
			cid: string;
			result: 'released';
			reason: IpfsReleaseReason;
			requests: IpfsGatewayRequestRecord[];
	  }
	/**
	 * The guarded write matched no row (claim expired or taken), or renewal
	 * lost the claim first and the attempt was abandoned. Nothing was written
	 * and any fetched bytes were discarded (FR-31).
	 */
	| {
			cid: string;
			result: 'stale';
			attempt: IpfsAttemptResult['result'];
			requests: IpfsGatewayRequestRecord[];
	  };

export type IpfsClaimResolveInput = IpfsResolveStepDeps & {
	pool: IpfsGatewayPool;
	/** `WORKERS_LEASE_MS`: claim and renewal expiry. */
	leaseMs: number;
	/** Rows claimed at most: the pool's batch size, or less in a foreground run. */
	batchSize: number;
	/** Slice mode: claim only these CIDs. `[]` claims nothing. */
	candidateCids?: readonly string[];
	/** Shutdown. Aborting stops claiming, aborts requests and releases live claims. */
	signal: AbortSignal;
	/** Renewal period on the pool clock. Defaults to a third of `leaseMs`. */
	renewEveryMs?: number;
};

export type IpfsClaimResolveResult = {
	/** The claim's ownership token, when a claim was issued. */
	token: string | undefined;
	/** CIDs the claim returned, in claim order. */
	claimed: string[];
	/** One entry per claimed CID, in claim order. */
	results: IpfsCidResult[];
	/**
	 * Rows this step wrote a resolved, counted, unavailable or deferred result
	 * for (FR-16's "attempted"). Released and stale rows are not attempted.
	 */
	attempted: number;
	counts: Record<IpfsDocumentResult, number>;
	/** Every gateway request of the step, in completion order. */
	requests: IpfsGatewayRequestRecord[];
	/** The shutdown signal fired before or during the step. */
	shutdown: boolean;
};

/**
 * The claim and resolve step (FR-14, FR-31). Claims up to `batchSize` due
 * rows under one ownership token, resolves each through the pool, renews the
 * claims it still holds every third of the lease, and writes each result
 * with the token guard. It returns once every claimed row has a result.
 *
 * On shutdown it claims nothing more, the pool aborts queued and in-flight
 * attempts, and the step releases every row it still holds with the guarded
 * release, so no live claim of this owner survives. An expired claim does
 * not match the guard and is left as it is.
 *
 * Gateway outcomes never throw. A database error on the claim throws; a
 * failed result write is logged, its row released, and the first such error
 * rethrown after every row has settled and the releases are written.
 */
export async function runIpfsClaimResolveStep(
	input: IpfsClaimResolveInput
): Promise<IpfsClaimResolveResult> {
	const actions: KgIpfsResolveActions = input.actions ?? KG_IPFS_RESOLVE_ACTIONS;
	const { pool, db, database, logger, metrics, signal } = input;
	const clock = pool.clock;
	const now = () => new Date(clock.now());
	const output: IpfsClaimResolveResult = {
		token: undefined,
		claimed: [],
		results: [],
		attempted: 0,
		counts: zeroCounts(),
		requests: [],
		shutdown: signal.aborted,
	};
	if (signal.aborted) {
		return output;
	}

	const claim = await database.execute(() =>
		actions.claimDueIpfsDocuments(db, {
			now: now(),
			leaseMs: input.leaseMs,
			batchSize: input.batchSize,
			...(input.candidateCids ? { candidateCids: input.candidateCids } : {}),
		})
	);
	output.token = claim.token;
	output.claimed = claim.rows.map((row) => row.cid);
	if (claim.rows.length === 0) {
		return output;
	}
	const token = claim.token;

	// Rows this owner still holds: claimed, not yet written, claim not lost.
	const held = new Set(output.claimed);
	const lost = new Set<string>();
	const controllers = new Map(output.claimed.map((cid) => [cid, new AbortController()]));
	const onShutdown = () => {
		output.shutdown = true;
		for (const controller of controllers.values()) {
			controller.abort();
		}
	};
	if (signal.aborted) {
		// Shutdown arrived while the claim was in flight: release everything.
		onShutdown();
	} else {
		signal.addEventListener('abort', onShutdown, { once: true });
	}

	const stopRenewal = new AbortController();
	const renewEveryMs = input.renewEveryMs ?? Math.max(1, Math.floor(input.leaseMs / 3));
	const renewal = (async () => {
		while (!stopRenewal.signal.aborted) {
			await sleepOnClock(clock, renewEveryMs, stopRenewal.signal);
			const cids = [...held];
			if (stopRenewal.signal.aborted || cids.length === 0) {
				continue;
			}
			try {
				const { renewed } = await database.execute(() =>
					actions.renewIpfsDocumentClaims(db, { token, cids, now: now(), leaseMs: input.leaseMs })
				);
				const kept = new Set(renewed);
				for (const cid of cids) {
					if (!kept.has(cid) && held.has(cid)) {
						// Another owner has the row, or the claim expired: stop and abort.
						held.delete(cid);
						lost.add(cid);
						controllers.get(cid)?.abort();
					}
				}
			} catch (error) {
				logger.warn('kg ipfs claim renewal failed', {
					count: cids.length,
					error: formatError(error),
				});
			}
		}
	})();

	const toRelease: {
		cid: string;
		reason: IpfsReleaseReason;
		requests: IpfsGatewayRequestRecord[];
	}[] = [];
	let firstError: unknown;
	const settled = new Map<string, IpfsCidResult>();
	/** A row with no result to write: release it, unless renewal already lost it. */
	const settle = (cid: string, attempt: IpfsAttemptResult, reason: IpfsReleaseReason) => {
		if (lost.has(cid)) {
			settled.set(cid, {
				cid,
				result: 'stale',
				attempt: attempt.result,
				requests: attempt.requests,
			});
			return;
		}
		held.delete(cid);
		toRelease.push({ cid, reason, requests: attempt.requests });
	};

	const recordRequests = (requests: readonly IpfsGatewayRequestRecord[]) => {
		for (const record of requests) {
			output.requests.push(record);
			metrics?.incrementIpfsFetch({ gateway: record.gateway, outcome: record.outcome });
			if (record.cooldownSeconds !== undefined) {
				logger.warn('kg ipfs gateway cooling down', {
					gateway: record.gateway,
					cooldownSeconds: record.cooldownSeconds,
				});
			}
		}
	};

	try {
		await Promise.all(
			claim.rows.map(async ({ cid }) => {
				const controller = controllers.get(cid) as AbortController;
				let attempt: IpfsAttemptResult;
				try {
					attempt = await input.pool.resolve(cid, { signal: controller.signal });
				} catch (error) {
					if (error instanceof IpfsResolverInputError) {
						logger.error('kg ipfs document cid cannot be verified', { cid, reason: error.reason });
					} else {
						firstError ??= error;
						logger.error('kg ipfs document attempt failed', { cid, error: formatError(error) });
					}
					attempt = { result: 'released', cid, requests: [] };
					settle(cid, attempt, error instanceof IpfsResolverInputError ? 'invalid_cid' : 'error');
					return;
				}
				recordRequests(attempt.requests);
				if (attempt.result === 'released' || attempt.result === 'aborted') {
					settle(cid, attempt, attempt.result === 'aborted' ? 'shutdown' : 'no_usable_gateway');
					return;
				}
				if (lost.has(cid)) {
					settled.set(cid, {
						cid,
						result: 'stale',
						attempt: attempt.result,
						requests: attempt.requests,
					});
					return;
				}
				held.delete(cid);
				try {
					settled.set(cid, await writeAttempt(actions, input, token, attempt, now()));
				} catch (error) {
					firstError ??= error;
					logger.error('kg ipfs document write failed', { cid, error: formatError(error) });
					toRelease.push({ cid, reason: 'error', requests: attempt.requests });
				}
			})
		);
	} finally {
		stopRenewal.abort();
		signal.removeEventListener('abort', onShutdown);
		await renewal;
	}

	if (toRelease.length > 0) {
		const releasedAt = now();
		const { released } = await database.execute(() =>
			actions.releaseIpfsDocumentClaims(db, {
				token,
				cids: toRelease.map((entry) => entry.cid),
				now: releasedAt,
			})
		);
		const landed = new Set(released);
		for (const entry of toRelease) {
			settled.set(
				entry.cid,
				landed.has(entry.cid)
					? { cid: entry.cid, result: 'released', reason: entry.reason, requests: entry.requests }
					: { cid: entry.cid, result: 'stale', attempt: 'released', requests: entry.requests }
			);
		}
	}

	for (const cid of output.claimed) {
		const result = settled.get(cid) as IpfsCidResult;
		output.results.push(result);
		output.counts[result.result] += 1;
		metrics?.incrementIpfsDocuments(result.result);
		if (
			result.result === 'resolved' ||
			result.result === 'counted' ||
			result.result === 'unavailable' ||
			result.result === 'deferred'
		) {
			output.attempted += 1;
		}
	}

	logger.info('kg ipfs resolve step finished', {
		claimed: output.claimed.length,
		requests: output.requests.length,
		shutdown: output.shutdown,
		...output.counts,
	});
	if (firstError !== undefined) {
		throw firstError;
	}
	return output;
}

async function writeAttempt(
	actions: KgIpfsResolveActions,
	input: IpfsClaimResolveInput,
	token: string,
	attempt: Extract<IpfsAttemptResult, { result: 'resolved' | 'counted' | 'deferred' }>,
	now: Date
): Promise<IpfsCidResult> {
	const { cid, requests } = attempt;
	switch (attempt.result) {
		case 'resolved': {
			const write = await input.database.execute(() =>
				actions.storeResolvedIpfsDocument(input.db, {
					cid,
					token,
					now,
					block: attempt.block,
					sourceGateway: attempt.sourceGateway,
				})
			);
			return write.stale
				? { cid, result: 'stale', attempt: 'resolved', requests }
				: { cid, result: 'resolved', sourceGateway: attempt.sourceGateway, requests };
		}
		case 'counted': {
			const write = await input.database.execute(() =>
				actions.recordCountedIpfsAttempt(input.db, {
					cid,
					token,
					now,
					outcome: attempt.outcome,
				})
			);
			if (write.stale) {
				return { cid, result: 'stale', attempt: 'counted', requests };
			}
			return {
				cid,
				// The action makes the eighth counted attempt `unavailable` itself.
				result: write.status === 'unavailable' ? 'unavailable' : 'counted',
				outcome: attempt.outcome,
				attempts: write.attempts,
				requests,
			};
		}
		case 'deferred': {
			const write = await input.database.execute(() =>
				actions.recordDeferredIpfsAttempt(input.db, { cid, token, now })
			);
			return write.stale
				? { cid, result: 'stale', attempt: 'deferred', requests }
				: { cid, result: 'deferred', deferrals: write.deferrals, requests };
		}
	}
}

function zeroCounts(): Record<IpfsDocumentResult, number> {
	return Object.fromEntries(IPFS_DOCUMENT_RESULTS.map((result) => [result, 0])) as Record<
		IpfsDocumentResult,
		number
	>;
}
