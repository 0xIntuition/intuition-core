import { parseAtom } from '@0xintuition/atom-parser/parse';
import type { ParseOptions, ParseResult } from '@0xintuition/atom-parser/types';
import {
	claimNodeProcessingStage,
	completeNodeProcessingStage,
	failNodeProcessingStage,
	getIpfsDocument,
	getNodeForProcessing,
	inKgTransaction,
	insertPendingIpfsDocument,
	type KgActionDb,
	listNodeProcessingCandidates,
	markNodeProcessingStageSkipped,
	markNodeProcessingStagesSkipped,
	reapStuckProcessingNodes,
	releaseClaimedProcessingStageLeases,
	resetCorruptIpfsDocument,
} from '@0xintuition/database-kg/actions';
import { type IidInspectionAdapter, parseAtomWithIidRead } from '../../core/iid-inspection';
import { checkIpfsReference, type IpfsReferenceCheck } from '../../core/ipfs-verify';
import { buildParseCompletion, type IpfsParseStatus } from '../../core/parse';
import { isSchemaOrgTermInput } from '../../core/structured-targets';
import type { CircuitBreaker } from '../../shared/circuit-breaker';
import type { WorkerConfig } from '../../shared/config';
import {
	classifyWorkerError,
	toProcessingError,
	WorkerConfigurationError,
} from '../../shared/errors';
import {
	createBoundedScheduler,
	RECONCILE_BATCH_SIZE_MULTIPLIER,
	waitForInflightDrain,
} from '../../shared/inflight';
import type { Logger } from '../../shared/logger';
import type { WorkerMetrics } from '../../shared/metrics';
import {
	DEFAULT_RECONCILE_FAILURE_RESTART_THRESHOLD,
	runReconciliationLoop,
} from '../../shared/reconciliation';
import type { Heartbeat } from '../../shared/watchdog';
import { getProcessingMetaString } from '../processing';
import {
	createIpfsCacheLookup,
	type IpfsCacheLookup,
	type IpfsCompletionWrite,
	ipfsCacheMetricResult,
	resolveIpfsParseStatus,
} from './ipfs-cache-resolver';

const WORKER = 'kg-parse-worker';

/**
 * The database actions the parse stage calls. Production passes the
 * `@0xintuition/database-kg/actions` functions (`KG_PARSE_ACTIONS`); a test
 * may pass an in-memory implementation with the same signatures.
 */
export type KgParseActions = {
	getNodeForProcessing: typeof getNodeForProcessing;
	claimNodeProcessingStage: typeof claimNodeProcessingStage;
	completeNodeProcessingStage: typeof completeNodeProcessingStage;
	failNodeProcessingStage: typeof failNodeProcessingStage;
	inKgTransaction: typeof inKgTransaction;
	markNodeProcessingStageSkipped: typeof markNodeProcessingStageSkipped;
	markNodeProcessingStagesSkipped: typeof markNodeProcessingStagesSkipped;
	reapStuckProcessingNodes: typeof reapStuckProcessingNodes;
	listNodeProcessingCandidates: typeof listNodeProcessingCandidates;
	releaseClaimedProcessingStageLeases: typeof releaseClaimedProcessingStageLeases;
	getIpfsDocument: typeof getIpfsDocument;
	insertPendingIpfsDocument: typeof insertPendingIpfsDocument;
	resetCorruptIpfsDocument: typeof resetCorruptIpfsDocument;
};

export const KG_PARSE_ACTIONS: KgParseActions = {
	getNodeForProcessing,
	claimNodeProcessingStage,
	completeNodeProcessingStage,
	failNodeProcessingStage,
	inKgTransaction,
	markNodeProcessingStageSkipped,
	markNodeProcessingStagesSkipped,
	reapStuckProcessingNodes,
	listNodeProcessingCandidates,
	releaseClaimedProcessingStageLeases,
	getIpfsDocument,
	insertPendingIpfsDocument,
	resetCorruptIpfsDocument,
};

export type ParseAtomFn = (input: string, options: ParseOptions) => Promise<ParseResult>;

export type KgParseWorkerInput = {
	db: KgActionDb;
	config: WorkerConfig;
	logger: Logger;
	metrics: WorkerMetrics;
	signal: AbortSignal;
	heartbeat: Heartbeat;
	circuits: {
		database: CircuitBreaker;
		runtime: CircuitBreaker;
	};
	iidInspection?: IidInspectionAdapter;
	/** Defaults to `KG_PARSE_ACTIONS`. */
	actions?: KgParseActions;
	/** Defaults to `parseAtom` from `@0xintuition/atom-parser/parse`. */
	parseAtom?: ParseAtomFn;
	/** Clock for the IPFS cache writes. Defaults to the wall clock. */
	now?: () => Date;
};

/**
 * The options one atom is parsed with (FR-7, FR-23).
 *
 * - An IPFS atom (the reference check returned a CID or a rejection) gets the
 *   configured options with `remoteFetch: true` and the cache-only resolver,
 *   whatever `WORKERS_PARSE_REMOTE_FETCH` says. With a resolver set the parser
 *   makes no request for it.
 * - A schema.org vocabulary term (`isSchemaOrgTermInput`) gets
 *   `remoteFetch: false`.
 * - Every other atom keeps the configured `remoteFetch`.
 *
 * Every atom carries the resolver, so a parser that classifies an atom as
 * IPFS when the reference check did not still cannot fetch it. No atom gets
 * `ipfsGatewayBaseUrl`: `WorkerConfig.parseOptions` has no such key.
 */
export function selectParseOptions(input: {
	rawInput: string;
	reference: IpfsReferenceCheck | undefined;
	parseOptions: WorkerConfig['parseOptions'];
	resolver: NonNullable<ParseOptions['ipfsResolver']>;
}): ParseOptions {
	const configured: ParseOptions = input.parseOptions;
	if (input.reference) {
		return { ...configured, remoteFetch: true, ipfsResolver: input.resolver };
	}
	if (isSchemaOrgTermInput(input.rawInput)) {
		return { ...configured, remoteFetch: false, ipfsResolver: input.resolver };
	}
	return { ...configured, ipfsResolver: input.resolver };
}

/**
 * Builds the handler that claims and parses one node. `runKgParsingWorker`
 * schedules it from its reconcile loop; tests call it directly.
 */
export function createKgParseNodeHandler(
	input: Omit<KgParseWorkerInput, 'signal' | 'heartbeat'>
): (nodeId: string) => Promise<void> {
	if (input.config.iidReadEnabled && !input.iidInspection) {
		throw new WorkerConfigurationError(
			'WORKERS_IID_READ_ENABLED requires an @0xintuition/iid inspection adapter.'
		);
	}
	const actions = input.actions ?? KG_PARSE_ACTIONS;
	const parse = input.parseAtom ?? parseAtom;
	const now = input.now ?? (() => new Date());

	return async (nodeId: string) => {
		const node = await input.circuits.database.execute(() =>
			actions.getNodeForProcessing(input.db, nodeId)
		);
		if (!node) {
			return;
		}

		const claimed = await input.circuits.database.execute(() =>
			actions.claimNodeProcessingStage(input.db, {
				stage: 'parse',
				nodeId,
				workerId: input.config.workerId,
				leaseMs: input.config.leaseMs,
				maxAttempts: input.config.maxAttempts,
			})
		);
		if (!claimed) {
			return;
		}

		const runId = getProcessingMetaString(claimed.processingMeta, 'parseRunId');
		const startedAt = Date.now();
		const logger = input.logger.child({
			stage: 'kg-parse',
			nodeId: claimed.id,
			runId,
			attempt: claimed.parseAttempts,
		});

		try {
			const rawInput = resolveParseInput(claimed);
			if (!rawInput) {
				// Wrap the parse-skip and the cascade skip of downstream stages in a
				// single transaction. If the worker dies between the two writes the
				// node would otherwise sit with `parse_status = skipped` and
				// `classification_status = pending`, and prerequisite-driven candidate
				// selection would never pick it up again.
				await input.circuits.database.execute(() =>
					actions.inKgTransaction(input.db, async (tx) => {
						await actions.markNodeProcessingStageSkipped(tx, {
							stage: 'parse',
							nodeId: claimed.id,
							runId,
							reason: 'Node has no data or dataHex to parse.',
						});
						await actions.markNodeProcessingStagesSkipped(tx, {
							nodeId: claimed.id,
							stages: ['classification', 'enrichment'],
							reason: 'Parse skipped because node has no data or dataHex.',
						});
					})
				);
				input.metrics.increment('skipped', 'parse');
				return;
			}

			const reference = checkIpfsReference(rawInput);
			const lookup: IpfsCacheLookup = createIpfsCacheLookup({
				reference,
				readRow: (cid) =>
					input.circuits.database.execute(() => actions.getIpfsDocument(input.db, { cid })),
				timeoutMs: input.config.parseOptions.ipfsRequestTimeoutMs,
			});
			const options = selectParseOptions({
				rawInput,
				reference,
				parseOptions: input.config.parseOptions,
				resolver: lookup.resolver,
			});

			let parseOutcome: Awaited<ReturnType<typeof parseAtomWithIidRead>> | undefined;
			let parseError: unknown;
			try {
				parseOutcome = await parseAtomWithIidRead({
					rawInput,
					iidReadEnabled: input.config.iidReadEnabled,
					...(input.iidInspection ? { adapter: input.iidInspection } : {}),
					parseLegacy: () => input.circuits.runtime.execute(() => parse(rawInput, options)),
				});
			} catch (error) {
				parseError = error;
			}

			// A cache read that failed or outlived the parser's deadline is a
			// database error for this claim: nothing below runs, so no completion,
			// pending row or reset is written from a row the worker did not learn.
			const cache = lookup.outcome();
			if (cache.state === 'failed') {
				throw cache.error;
			}
			if (!parseOutcome) {
				throw parseError;
			}

			const compact = parseOutcome.result;
			let ipfs: IpfsParseStatus | undefined;
			let cacheWrite: IpfsCompletionWrite = { kind: 'none' };
			if (compact.kind === 'ipfs') {
				if (!reference) {
					throw new Error('Parser returned an IPFS result the reference check did not accept.');
				}
				({ ipfs, write: cacheWrite } = resolveIpfsParseStatus(reference, cache));
			}
			const cacheResult = ipfsCacheMetricResult(cache);
			if (cacheResult) {
				input.metrics.incrementIpfsCache(cacheResult);
			}

			const completion = buildParseCompletion({ result: compact, ...(ipfs ? { ipfs } : {}) });
			await input.circuits.database.execute(() =>
				actions.inKgTransaction(input.db, async (tx) => {
					if (cacheWrite.kind === 'reset_corrupt') {
						await actions.resetCorruptIpfsDocument(tx, { cid: cacheWrite.cid, now: now() });
					} else if (cacheWrite.kind === 'insert_pending') {
						await actions.insertPendingIpfsDocument(tx, {
							cid: cacheWrite.cid,
							codec: cacheWrite.codec,
							now: now(),
						});
					}
					await actions.completeNodeProcessingStage(tx, {
						stage: 'parse',
						nodeId: claimed.id,
						runId,
						data: completion.data,
						promotedFields: completion.promotedFields,
					});
				})
			);
			input.metrics.increment('completed', 'parse');
			input.metrics.recordDuration('parse_duration_ms', Date.now() - startedAt);
			logger.info('kg parse completed', {
				durationMs: Date.now() - startedAt,
				kind: compact.kind,
				...(ipfs ? { ipfsStatus: ipfs.status } : {}),
				...(parseOutcome.fallbackReason ? { iidFallbackReason: parseOutcome.fallbackReason } : {}),
			});
		} catch (error) {
			const classified = classifyWorkerError(error);
			const processingError = toProcessingError(error, {
				maxAttempts: input.config.maxAttempts,
			});
			await input.circuits.database.execute(() =>
				actions.failNodeProcessingStage(input.db, {
					stage: 'parse',
					nodeId: claimed.id,
					runId,
					error: processingError,
				})
			);
			input.metrics.increment(processingError.retriable ? 'retried' : 'failed', 'parse');
			if (claimed.parseAttempts >= input.config.maxAttempts) {
				input.metrics.incrementDeadLetters({ worker: WORKER, stage: 'parse' });
			}
			logger.error('kg parse failed', {
				durationMs: Date.now() - startedAt,
				code: processingError.code,
				retriable: processingError.retriable,
			});
			if (classified.class === 'circuitProtected') {
				throw error;
			}
		}
	};
}

export async function runKgParsingWorker(input: KgParseWorkerInput): Promise<void> {
	const actions = input.actions ?? KG_PARSE_ACTIONS;
	const processNode = createKgParseNodeHandler(input);
	const maxPending = input.config.concurrency * RECONCILE_BATCH_SIZE_MULTIPLIER;
	const { inflight, pending, schedule, takeWorkerError } = createBoundedScheduler({
		concurrency: input.config.concurrency,
		maxPending,
		logger: input.logger,
		stage: 'parse',
		worker: WORKER,
		signal: input.signal,
		run: processNode,
		metrics: input.metrics,
		onProgress: ({ kind }) => input.heartbeat.beat(`${WORKER}:${kind}`),
	});

	const reconcileLogger = input.logger.child({ stage: 'kg-parse', source: 'reconcile' });
	try {
		await runReconciliationLoop({
			name: 'kg-parse-reconcile',
			intervalMs: input.config.reconcileIntervalMs,
			signal: input.signal,
			logger: reconcileLogger,
			heartbeat: input.heartbeat,
			shouldBeatHeartbeat: () => inflight.size === 0 && pending.size === 0,
			failureBackoffBaseMs: input.config.retryBaseMs,
			failureBackoffMaxMs: input.config.retryMaxMs,
			maxConsecutiveFailures: DEFAULT_RECONCILE_FAILURE_RESTART_THRESHOLD,
			shouldEscalateFailure: (error) => classifyWorkerError(error).class === 'circuitProtected',
			run: async () => {
				const workerError = takeWorkerError();
				if (workerError) {
					throw workerError;
				}
				// Reap rows stuck in `processing` past `maxAttempts` with an expired
				// lease before listing candidates. Without this sweep such rows are
				// never re-claimed (the claim filter requires `attempts < maxAttempts`)
				// and never appear as terminal failures in operator dashboards.
				const reaped = await input.circuits.database.execute(() =>
					actions.reapStuckProcessingNodes(input.db, {
						stage: 'parse',
						maxAttempts: input.config.maxAttempts,
						limit: maxPending,
					})
				);
				if (reaped.reaped > 0) {
					input.metrics.increment('reaped', 'parse', reaped.reaped);
					input.metrics.incrementDeadLetters({
						worker: WORKER,
						stage: 'parse',
						value: reaped.reaped,
					});
					reconcileLogger.warn('reaped stuck parse rows', {
						count: reaped.reaped,
						ids: reaped.ids.slice(0, 25),
					});
				}

				const limit = input.config.concurrency * RECONCILE_BATCH_SIZE_MULTIPLIER;
				const nodes = await input.circuits.database.execute(() =>
					actions.listNodeProcessingCandidates(input.db, {
						stage: 'parse',
						limit,
						maxAttempts: input.config.maxAttempts,
						includeFailed: true,
					})
				);
				let accepted = 0;
				for (const node of nodes) {
					if (await schedule(node.id)) {
						accepted += 1;
					}
				}
				return {
					skipSleep: nodes.length >= limit && accepted > 0 && pending.size < maxPending,
				};
			},
		});
	} finally {
		await waitForInflightDrain({
			inflight,
			pending,
			logger: input.logger,
			stage: 'parse',
			timeoutMs: input.config.shutdownTimeoutMs,
			signal: input.signal,
		});

		// Best-effort lease release: rows that did not finish in time during the
		// drain window are still in `processing` with a live lease. Expire those
		// leases now so the next worker's reconcile can re-claim immediately
		// instead of waiting up to `WORKERS_LEASE_MS` for natural expiry.
		try {
			const released = await input.circuits.database.execute(() =>
				actions.releaseClaimedProcessingStageLeases(input.db, {
					stage: 'parse',
					workerId: input.config.workerId,
				})
			);
			if (released.released > 0) {
				input.logger.info('released parse leases on shutdown', {
					count: released.released,
					ids: released.ids.slice(0, 25),
				});
			}
		} catch (error) {
			input.logger.warn('failed to release parse leases on shutdown', {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}

function resolveParseInput(node: { data: string | null; dataHex: string | null }): string | null {
	return node.data ?? node.dataHex ?? null;
}
