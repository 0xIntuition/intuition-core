import { redactProviderDiagnostic } from '@0xintuition/atom-enrichment';
import { createEnrichmentRuntime } from '@0xintuition/atom-services/runtime';
import {
	claimNodeProcessingStage,
	completeNodeEnrichmentStageWithArtifacts,
	failNodeProcessingStage,
	getNodeForProcessing,
	type KgActionDb,
	listNodeIdentifierIids,
	listNodeProcessingCandidates,
	markNodeProcessingStageSkipped,
	reapStuckProcessingNodes,
	releaseClaimedProcessingStageLeases,
} from '@0xintuition/database-kg/actions';
import {
	boundEnrichmentDiagnostics,
	buildClassifiedInputFromPlan,
	buildEnrichmentCompletionPromotedFields,
	buildIidProviderExecutionPlan,
	composeEnrichmentIdentityCapability,
	deriveEnrichmentPlan,
	evaluateEnrichmentCompletion,
	evaluateEnrichmentProcessingScope,
} from '../../core/enrichment';
import type { IidLadderAdapter } from '../../core/iid-ladder';
import type { IidRegistryAdapter } from '../../core/iid-registry';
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
import {
	getProcessingMetaString,
	toClassificationResultMaybe,
	toCompactParseResultMaybe,
} from '../processing';

const WORKER = 'kg-enrichment-worker';

export async function runKgEnrichmentWorker(input: {
	db: KgActionDb;
	config: WorkerConfig;
	logger: Logger;
	metrics: WorkerMetrics;
	signal: AbortSignal;
	heartbeat: Heartbeat;
	iidLadder?: IidLadderAdapter;
	iidRegistry?: IidRegistryAdapter;
	circuits: {
		database: CircuitBreaker;
		runtime: CircuitBreaker;
	};
}): Promise<void> {
	const iidLadder = input.config.iidReadEnabled ? requireIidLadder(input.iidLadder) : undefined;
	const identity = composeEnrichmentIdentityCapability({
		iidReadEnabled: input.config.iidReadEnabled,
		iidLadder,
		warn: (message) => input.logger.warn(message),
	});
	const enrichmentRuntime = createEnrichmentRuntime({
		defaultPreset: input.config.defaultPreset,
		cacheProvider: input.config.cacheProvider,
		memoryCacheMaxEntries: input.config.memoryCacheMaxEntries,
		classificationMemoryCacheMaxEntries: input.config.classificationMemoryCacheMaxEntries,
		classificationResolverCacheTtlMs: input.config.classificationResolverCacheTtlMs,
		cacheHttpTimeoutMs: input.config.cacheHttpTimeoutMs,
		cacheEnvVarName: 'WORKERS_CACHE_PROVIDER',
		env: input.config.env,
	});

	const processNode = async (nodeId: string) => {
		const node = await input.circuits.database.execute(() =>
			getNodeForProcessing(input.db, nodeId)
		);
		if (!node || node.parseStatus !== 'completed' || node.classificationStatus !== 'completed') {
			return;
		}

		const claimed = await input.circuits.database.execute(() =>
			claimNodeProcessingStage(input.db, {
				stage: 'enrichment',
				nodeId,
				workerId: input.config.workerId,
				leaseMs: input.config.leaseMs,
				maxAttempts: input.config.maxAttempts,
				prerequisiteStage: { stage: 'classification' },
			})
		);
		if (!claimed) {
			return;
		}

		const runId = getProcessingMetaString(claimed.processingMeta, 'enrichmentRunId');
		const startedAt = Date.now();
		const logger = input.logger.child({
			stage: 'kg-enrichment',
			nodeId: claimed.id,
			runId,
			attempt: claimed.enrichmentAttempts,
		});

		try {
			const parseResult = toCompactParseResultMaybe(claimed.parseResult);
			const classificationResult = toClassificationResultMaybe(claimed.classificationResult);
			if (!classificationResult) {
				await input.circuits.database.execute(() =>
					markNodeProcessingStageSkipped(input.db, {
						stage: 'enrichment',
						nodeId: claimed.id,
						runId,
						reason: 'Node has no classification result to enrich.',
					})
				);
				input.metrics.increment('skipped', 'enrichment');
				return;
			}

			const plan = deriveEnrichmentPlan({
				aliasIids: input.config.iidReadEnabled
					? await input.circuits.database.execute(() =>
							listNodeIdentifierIids(input.db, claimed.id)
						)
					: [],
				iidRegistry: input.iidRegistry,
				parseResult,
				classificationResult,
				rawInput: claimed.data ?? claimed.dataHex,
			});
			if (plan.skippedAliasIids || plan.droppedAliasHints?.length) {
				logger.info('kg enrichment alias diagnostics', {
					skippedAliasIids: plan.skippedAliasIids ?? 0,
					droppedAliasHints: plan.droppedAliasHints ?? [],
				});
			}
			if (plan.identity && !input.config.iidResolutionEnabled) {
				await input.circuits.database.execute(() =>
					markNodeProcessingStageSkipped(input.db, {
						stage: 'enrichment',
						nodeId: claimed.id,
						runId,
						reason: 'IID provider resolution is disabled by WORKERS_IID_RESOLUTION_ENABLED.',
					})
				);
				input.metrics.increment('skipped', 'enrichment');
				return;
			}

			const engine = enrichmentRuntime.createEngine(
				input.config.defaultPreset,
				identity ? { identity } : undefined
			);
			const iidProviderExecution = buildIidProviderExecutionPlan({
				plan,
				registeredPluginIds: engine.listPlugins().map((plugin) => plugin.id),
			});
			if (iidProviderExecution?.status === 'blocked') {
				await input.circuits.database.execute(() =>
					failNodeProcessingStage(input.db, {
						stage: 'enrichment',
						nodeId: claimed.id,
						runId,
						error: {
							code: iidProviderExecution.retriable
								? 'IID_PROVIDER_PLAN_UNAVAILABLE'
								: 'IID_PROVIDER_PLAN_UNSUPPORTED',
							message: iidProviderExecution.reason,
							retriable: iidProviderExecution.retriable,
							details: { entries: iidProviderExecution.entries },
						},
					})
				);
				input.metrics.increment(
					iidProviderExecution.retriable ? 'retried' : 'failed',
					'enrichment'
				);
				return;
			}
			const scopeDecision = evaluateEnrichmentProcessingScope({
				plan,
				scope: input.config.processingScope,
			});
			if (!scopeDecision.shouldEnrich) {
				await input.circuits.database.execute(() =>
					markNodeProcessingStageSkipped(input.db, {
						stage: 'enrichment',
						nodeId: claimed.id,
						runId,
						reason: scopeDecision.reason,
					})
				);
				input.metrics.increment('skipped', 'enrichment');
				logger.info('kg enrichment skipped by processing scope', {
					scope: input.config.processingScope,
					reason: scopeDecision.reason,
				});
				return;
			}

			const classifiedInput = buildClassifiedInputFromPlan(plan);
			if (!classifiedInput) {
				await input.circuits.database.execute(() =>
					markNodeProcessingStageSkipped(input.db, {
						stage: 'enrichment',
						nodeId: claimed.id,
						runId,
						reason: 'No classified enrichment input produced.',
					})
				);
				input.metrics.increment('skipped', 'enrichment');
				return;
			}

			const enrichment = await input.circuits.runtime.execute(() =>
				engine.enrich({
					input: classifiedInput,
					runtime: 'server',
					...(iidProviderExecution?.status === 'ready'
						? { plugins: iidProviderExecution.plugins }
						: {}),
					...(scopeDecision.artifactTypes ? { artifactTypes: scopeDecision.artifactTypes } : {}),
					traceId: runId,
				})
			);
			const completion = evaluateEnrichmentCompletion(enrichment);
			if (completion.kind === 'retryable_failure') {
				await input.circuits.database.execute(() =>
					failNodeProcessingStage(input.db, {
						stage: 'enrichment',
						nodeId: claimed.id,
						runId,
						error: {
							code: 'ENRICHMENT_PROVIDERS_RETRYABLE',
							message:
								'Enrichment produced no artifacts and every attempted provider failed retryably.',
							retriable: true,
							details: completion.diagnostics,
						},
					})
				);
				input.metrics.increment('retried', 'enrichment');
				if (claimed.enrichmentAttempts >= input.config.maxAttempts) {
					input.metrics.incrementDeadLetters({ worker: WORKER, stage: 'enrichment' });
				}
				logger.warn('kg enrichment produced only retryable provider failures', {
					durationMs: Date.now() - startedAt,
					errorCodes: completion.diagnostics.errors.map((error) => error.code),
				});
				return;
			}
			if (completion.kind === 'terminal_unresolved') {
				await input.circuits.database.execute(() =>
					failNodeProcessingStage(input.db, {
						stage: 'enrichment',
						nodeId: claimed.id,
						runId,
						error: {
							code: 'ENRICHMENT_PROVIDERS_TERMINAL',
							message:
								completion.diagnostics.totalErrors > 0
									? 'Enrichment produced no artifacts and at least one provider failed terminally.'
									: 'Enrichment produced no artifacts because every provider was skipped.',
							retriable: false,
							details: completion.diagnostics,
						},
					})
				);
				input.metrics.increment('failed', 'enrichment');
				logger.warn('kg enrichment completed without a resolvable artifact', {
					durationMs: Date.now() - startedAt,
					errors: completion.diagnostics.totalErrors,
					skipped: completion.diagnostics.totalSkipped,
				});
				return;
			}
			const diagnostics = boundEnrichmentDiagnostics(enrichment);
			// FR-20: decided from the parse result this claim returned, and nothing else.
			const promotedFields = buildEnrichmentCompletionPromotedFields(
				plan,
				enrichment.artifacts,
				parseResult
			);
			await input.circuits.database.execute(() =>
				completeNodeEnrichmentStageWithArtifacts(input.db, {
					nodeId: claimed.id,
					runId,
					artifactVersion: input.config.enrichmentVersion,
					targetUrl: plan.targetUrl,
					traceId: enrichment.traceId ?? runId,
					timings: enrichment.timings,
					errors: diagnostics.errors,
					skipped: diagnostics.skipped,
					artifacts: enrichment.artifacts.map((artifact) => ({
						artifactKind: artifact.artifact_type,
						data: artifact.data,
						meta: artifact.meta,
						sourceUri: artifact.meta.sourceUrl ?? plan.targetUrl,
					})),
					promotedFields,
				})
			);
			input.metrics.increment('completed', 'enrichment');
			input.metrics.recordDuration('enrichment_duration_ms', Date.now() - startedAt);
			input.metrics.increment('cache_hits', 'enrichment', enrichment.timings.cacheHits);
			input.metrics.increment('cache_misses', 'enrichment', enrichment.timings.cacheMisses);
			logger.info('kg enrichment completed', {
				durationMs: Date.now() - startedAt,
				artifacts: enrichment.artifacts.length,
			});
		} catch (error) {
			const classified = classifyWorkerError(error);
			const processingError = toProcessingError(error, {
				maxAttempts: input.config.maxAttempts,
			});
			processingError.message = redactProviderDiagnostic(processingError.message).slice(0, 1000);
			await input.circuits.database.execute(() =>
				failNodeProcessingStage(input.db, {
					stage: 'enrichment',
					nodeId: claimed.id,
					runId,
					error: processingError,
				})
			);
			input.metrics.increment(processingError.retriable ? 'retried' : 'failed', 'enrichment');
			if (claimed.enrichmentAttempts >= input.config.maxAttempts) {
				input.metrics.incrementDeadLetters({ worker: WORKER, stage: 'enrichment' });
			}
			logger.error('kg enrichment failed', {
				durationMs: Date.now() - startedAt,
				code: processingError.code,
				retriable: processingError.retriable,
			});
			if (classified.class === 'circuitProtected') {
				throw error;
			}
		}
	};

	const maxPending = input.config.concurrency * RECONCILE_BATCH_SIZE_MULTIPLIER;
	const { inflight, pending, schedule, takeWorkerError } = createBoundedScheduler({
		concurrency: input.config.concurrency,
		maxPending,
		logger: input.logger,
		stage: 'enrichment',
		worker: WORKER,
		signal: input.signal,
		run: processNode,
		metrics: input.metrics,
		onProgress: ({ kind }) => input.heartbeat.beat(`${WORKER}:${kind}`),
	});

	const reconcileLogger = input.logger.child({ stage: 'kg-enrichment', source: 'reconcile' });
	try {
		await runReconciliationLoop({
			name: 'kg-enrichment-reconcile',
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
				// See kg-parse-reconcile for the rationale: rows stuck in `processing`
				// past `maxAttempts` would otherwise never reach a terminal state.
				const reaped = await input.circuits.database.execute(() =>
					reapStuckProcessingNodes(input.db, {
						stage: 'enrichment',
						maxAttempts: input.config.maxAttempts,
						limit: maxPending,
					})
				);
				if (reaped.reaped > 0) {
					input.metrics.increment('reaped', 'enrichment', reaped.reaped);
					input.metrics.incrementDeadLetters({
						worker: WORKER,
						stage: 'enrichment',
						value: reaped.reaped,
					});
					reconcileLogger.warn('reaped stuck enrichment rows', {
						count: reaped.reaped,
						ids: reaped.ids.slice(0, 25),
					});
				}

				const limit = input.config.concurrency * RECONCILE_BATCH_SIZE_MULTIPLIER;
				const nodes = await input.circuits.database.execute(() =>
					listNodeProcessingCandidates(input.db, {
						stage: 'enrichment',
						limit,
						maxAttempts: input.config.maxAttempts,
						includeFailed: true,
						prerequisiteStage: { stage: 'classification' },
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
			stage: 'enrichment',
			timeoutMs: input.config.shutdownTimeoutMs,
			signal: input.signal,
		});

		try {
			const released = await input.circuits.database.execute(() =>
				releaseClaimedProcessingStageLeases(input.db, {
					stage: 'enrichment',
					workerId: input.config.workerId,
				})
			);
			if (released.released > 0) {
				input.logger.info('released enrichment leases on shutdown', {
					count: released.released,
					ids: released.ids.slice(0, 25),
				});
			}
		} catch (error) {
			input.logger.warn('failed to release enrichment leases on shutdown', {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}

function requireIidLadder(adapter: IidLadderAdapter | undefined): IidLadderAdapter {
	if (!adapter)
		throw new WorkerConfigurationError(
			'WORKERS_IID_READ_ENABLED requires an @0xintuition/iid-ladder adapter for IID enrichment.'
		);
	return adapter;
}
