import {
	countIpfsDocuments,
	type IpfsDocumentCounts,
	type IpfsSliceSnapshot,
	type KgActionDb,
	listIpfsNodeDataPage,
	listResolvedIpfsDocumentCids,
	readIpfsSliceSnapshot,
	resetDeferredIpfsDocuments,
	resetUnavailableIpfsDocuments,
	tryNormalizeProtocolTermId,
} from '@0xintuition/database-kg/actions';
import {
	createIpfsGatewayPool,
	IPFS_GATEWAY_OUTCOMES,
	type IpfsGatewayHostStats,
	type IpfsGatewayOutcome,
	type IpfsGatewayPool,
	type IpfsGatewayPoolOptions,
	type IpfsGatewayRequestRecord,
	IpfsGatewayStats,
} from '../../core/ipfs-resolver';
import {
	checkIpfsReference,
	IPFS_VERIFIABLE_CODECS,
	type IpfsVerifiableCodec,
} from '../../core/ipfs-verify';
import { PARSE_RESULT_REVISION } from '../../core/parse';
import { loadWorkerConfig, type WorkerConfig } from '../../shared/config';
import type { LogContext, Logger } from '../../shared/logger';
import {
	KG_IPFS_RESOLVE_ACTIONS,
	type KgIpfsResolveActions,
	runIpfsClaimResolveStep,
	runIpfsRequeueStep,
} from '../ipfs-resolve/index';

/**
 * `kg-resolve-ipfs` (FR-16, FR-35): inspect the IPFS document cache, resolve
 * due documents in the foreground, retry unavailable or deferred rows, and
 * run the slice gate.
 *
 * - Without `--yes` it makes no gateway request and no write, and prints the
 *   row counts, the number due and deferred, the number it would attempt, the
 *   forecast and the pool's hosts (and, in slice mode, the slice snapshot).
 * - With `--yes` it repeats a claim and resolve step and a requeue step,
 *   claiming by FR-31 like the background loop, until `--limit` rows are
 *   attempted, none is due, no gateway is usable or shutdown arrives.
 * - `--retry-unavailable --yes` and `--retry-deferred --yes` reset rows and
 *   fetch nothing.
 * - Slice mode (`--slice-after`, `--slice-through`, `--slice-population`)
 *   snapshots the slice, refuses an unready or contended slice, attempts each
 *   due slice CID at most once and evaluates the gate rule.
 *
 * One JSON report is written on stdout. Logs go to stderr.
 */

export const RESOLVE_IPFS_COMMAND = 'kg-resolve-ipfs';
export const DEFAULT_RESOLVE_IPFS_LIMIT = 100;
export const MAX_RESOLVE_IPFS_LIMIT = 20_000;
/** A slice with more distinct CIDs than this is refused with `too_large`. */
export const MAX_SLICE_CIDS = 20_000;
/** Page size of the forecast's node read and of the resolved-CID read. */
export const FORECAST_PAGE_SIZE = 5_000;

const USAGE = `usage: ${RESOLVE_IPFS_COMMAND} [--limit=<1..${MAX_RESOLVE_IPFS_LIMIT}>] [--expect-due=<1..${MAX_RESOLVE_IPFS_LIMIT}>] [--yes]
       ${RESOLVE_IPFS_COMMAND} --retry-unavailable | --retry-deferred [--yes]
       ${RESOLVE_IPFS_COMMAND} --slice-after=<node id, or empty> --slice-through=<node id> --slice-population=<1..${MAX_RESOLVE_IPFS_LIMIT}> [--yes]`;

export type ResolveIpfsSliceOptions = {
	/** `''` means from the first node. Lowercased otherwise. */
	after: string;
	through: string;
	population: number;
};

export type ResolveIpfsOptions = {
	confirmed: boolean;
	/** `null` in slice mode, which has no limit. */
	limit: number | null;
	expectDue: number | null;
	retryUnavailable: boolean;
	retryDeferred: boolean;
	slice: ResolveIpfsSliceOptions | null;
};

export type ResolveIpfsStopReason = 'limit' | 'none_due' | 'no_usable_gateway' | 'shutdown';

export type ResolveIpfsSliceRefusal =
	| 'not_ready'
	| 'too_large'
	| 'live_claim'
	| 'fetch_disabled'
	| 'no_candidates';

export type ResolveIpfsSliceReport = {
	after: string;
	through: string;
	originalPopulation: number;
	unparsed: number;
	sliceCids: number;
	cidRows: number;
	liveClaims: number;
	resolvedBefore: number;
	candidateCount: number;
	candidatesAttempted: number;
	resolvedAfter: number;
	coverageMet: boolean;
	gatePassed: boolean;
	refusal: ResolveIpfsSliceRefusal | null;
};

export type ResolveIpfsReport = {
	command: typeof RESOLVE_IPFS_COMMAND;
	/** `dry-run` without `--yes`, otherwise `apply`. */
	mode: 'dry-run' | 'apply';
	/** Fetching is enabled and the pool has at least one gateway. */
	fetchEnabled: boolean;
	/** The pool's gateway hosts in pool order. */
	hosts: string[];
	/** `--limit`, `null` in slice mode and for a retry flag. */
	limit: number | null;
	/** Cache rows by status, read before any claim or reset. */
	documents: { pending: number; resolved: number; unavailable: number };
	/** Due rows (pending, next attempt passed, no live claim) before any claim. */
	dueAtStart: number;
	/** `--expect-due`, or the slice's candidate count in slice mode, else `null`. */
	expectedDue: number | null;
	/** Dry run only: how many rows a run with `--yes` would attempt. */
	wouldAttempt: number | null;
	attempted: number;
	resolved: number;
	deferred: number;
	counted: number;
	unavailable: number;
	released: number;
	stale: number;
	/** Gateway request outcomes over every request of this invocation. */
	outcomes: Record<IpfsGatewayOutcome, number>;
	/** Per host: requests, status counts, timeouts, p50/p95, `retryAfterSeen`. */
	gateways: Record<string, IpfsGatewayHostStats>;
	/** Documents this invocation stored as resolved, by codec. */
	codecs: Record<IpfsVerifiableCodec, number>;
	requeuedNodes: number;
	/** Time spent claiming and resolving, on the pool clock. */
	elapsedMs: number;
	/** Gateway requests per second over `elapsedMs`; `null` when nothing ran. */
	observedRps: number | null;
	remainingPending: number;
	remainingDeferred: number;
	/** `null` for a retry flag, which reads no forecast. */
	estimatedRemainingCids: number | null;
	projectedHoursRemaining: number | null;
	/** Rows reset by `--retry-unavailable` / `--retry-deferred`; `null` when not run. */
	retried: { unavailable: number | null; deferred: number | null };
	stopReason: ResolveIpfsStopReason | null;
	slice: ResolveIpfsSliceReport | null;
};

export type ResolveIpfsResult = { exitCode: 0 | 1; report: ResolveIpfsReport };

/** Every database action the command calls. */
export type ResolveIpfsActions = KgIpfsResolveActions & {
	countIpfsDocuments: typeof countIpfsDocuments;
	resetUnavailableIpfsDocuments: typeof resetUnavailableIpfsDocuments;
	resetDeferredIpfsDocuments: typeof resetDeferredIpfsDocuments;
	listResolvedIpfsDocumentCids: typeof listResolvedIpfsDocumentCids;
	readIpfsSliceSnapshot: typeof readIpfsSliceSnapshot;
	listIpfsNodeDataPage: typeof listIpfsNodeDataPage;
};

export const RESOLVE_IPFS_ACTIONS: ResolveIpfsActions = {
	...KG_IPFS_RESOLVE_ACTIONS,
	countIpfsDocuments,
	resetUnavailableIpfsDocuments,
	resetDeferredIpfsDocuments,
	listResolvedIpfsDocumentCids,
	readIpfsSliceSnapshot,
	listIpfsNodeDataPage,
};

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

function usageError(problem: string): Error {
	return new Error(`${RESOLVE_IPFS_COMMAND}: ${problem}\n${USAGE}`);
}

const VALUE_FLAGS = [
	'--limit',
	'--expect-due',
	'--slice-after',
	'--slice-through',
	'--slice-population',
] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];

function boundedInteger(flag: string, value: string): number {
	const parsed = Number(value);
	if (
		!/^\d+$/u.test(value) ||
		!Number.isSafeInteger(parsed) ||
		parsed < 1 ||
		parsed > MAX_RESOLVE_IPFS_LIMIT
	) {
		throw usageError(`${flag} must be an integer between 1 and ${MAX_RESOLVE_IPFS_LIMIT}.`);
	}
	return parsed;
}

function nodeId(flag: string, value: string): string {
	const normalized = tryNormalizeProtocolTermId(value);
	if (normalized === null) {
		throw usageError(`${flag} must be a node id (0x followed by 64 hex digits).`);
	}
	// Node ids are stored in lowercase hex and compared as text.
	return normalized.toLowerCase();
}

/**
 * Parses and checks the arguments after the verb. Every refused combination
 * throws before the command reads anything.
 */
export function parseResolveIpfsOptions(rest: readonly string[]): ResolveIpfsOptions {
	let confirmed = false;
	let retryUnavailable = false;
	let retryDeferred = false;
	const values = new Map<ValueFlag, string>();

	for (let index = 0; index < rest.length; index++) {
		const arg = rest[index] as string;
		if (arg === '--yes' || arg === '-y') {
			confirmed = true;
			continue;
		}
		if (arg === '--retry-unavailable') {
			retryUnavailable = true;
			continue;
		}
		if (arg === '--retry-deferred') {
			retryDeferred = true;
			continue;
		}
		const separator = arg.indexOf('=');
		const flag = (separator < 0 ? arg : arg.slice(0, separator)) as ValueFlag;
		if (!VALUE_FLAGS.includes(flag)) {
			throw usageError(`unknown argument "${arg}".`);
		}
		if (values.has(flag)) {
			throw usageError(`${flag} given more than once.`);
		}
		const raw = separator < 0 ? rest[++index] : arg.slice(separator + 1);
		if (raw === undefined || raw.startsWith('--')) {
			throw usageError(`${flag} requires a value.`);
		}
		const value = raw.trim();
		// Only --slice-after may be empty: it then means "from the first node".
		if (value === '' && flag !== '--slice-after') {
			throw usageError(`${flag} requires a value.`);
		}
		values.set(flag, value);
	}

	const retry = retryUnavailable || retryDeferred;
	const sliceGiven = (['--slice-after', '--slice-through', '--slice-population'] as const).filter(
		(flag) => values.has(flag)
	);
	let slice: ResolveIpfsSliceOptions | null = null;
	if (sliceGiven.length > 0) {
		if (sliceGiven.length < 3) {
			throw usageError(
				'--slice-after, --slice-through and --slice-population are given together or not at all.'
			);
		}
		if (values.has('--limit') || values.has('--expect-due') || retry) {
			throw usageError(
				'slice mode does not take --limit, --expect-due, --retry-unavailable or --retry-deferred.'
			);
		}
		const afterRaw = values.get('--slice-after') as string;
		const after = afterRaw === '' ? '' : nodeId('--slice-after', afterRaw);
		const through = nodeId('--slice-through', values.get('--slice-through') as string);
		if (through <= after) {
			throw usageError('--slice-through must be a node id after --slice-after.');
		}
		slice = {
			after,
			through,
			population: boundedInteger('--slice-population', values.get('--slice-population') as string),
		};
	}

	const expectDueRaw = values.get('--expect-due');
	if (expectDueRaw !== undefined && (!confirmed || retry)) {
		throw usageError('--expect-due is valid only with --yes and without a retry flag.');
	}
	const limitRaw = values.get('--limit');
	if (limitRaw !== undefined && retry) {
		throw usageError('--limit does not apply to --retry-unavailable or --retry-deferred.');
	}

	return {
		confirmed,
		limit:
			slice || retry
				? null
				: limitRaw === undefined
					? DEFAULT_RESOLVE_IPFS_LIMIT
					: boundedInteger('--limit', limitRaw),
		expectDue: expectDueRaw === undefined ? null : boundedInteger('--expect-due', expectDueRaw),
		retryUnavailable,
		retryDeferred,
		slice,
	};
}

// ---------------------------------------------------------------------------
// Forecast and report arithmetic
// ---------------------------------------------------------------------------

/**
 * `estimatedRemainingCids`: the distinct canonical CIDs of every node whose
 * `data` starts with `ipfs://` and passes the FR-8 reference check, minus
 * those whose cache row is `resolved`. Read from `data`, so a node counts
 * whether or not it was requeued or re-parsed.
 */
export async function estimateRemainingIpfsCids(
	db: KgActionDb,
	actions: Pick<ResolveIpfsActions, 'listIpfsNodeDataPage' | 'listResolvedIpfsDocumentCids'>,
	pageSize = FORECAST_PAGE_SIZE
): Promise<number> {
	const cids = new Set<string>();
	let after: string | null = null;
	for (;;) {
		const page = await actions.listIpfsNodeDataPage(db, { after, limit: pageSize });
		for (const row of page) {
			const check = checkIpfsReference(row.data);
			if (check?.status === 'accepted') {
				cids.add(check.cid);
			}
		}
		if (page.length < pageSize) {
			break;
		}
		after = (page.at(-1) as { id: string }).id;
	}
	const all = [...cids];
	let resolved = 0;
	for (let index = 0; index < all.length; index += pageSize) {
		resolved += (
			await actions.listResolvedIpfsDocumentCids(db, { cids: all.slice(index, index + pageSize) })
		).length;
	}
	return all.length - resolved;
}

const round2 = (value: number) => Math.round(value * 100) / 100;

/**
 * `max(0, estimatedRemainingCids − resolved) × elapsedMs / (resolved × 3,600,000)`,
 * two decimals; `null` when nothing resolved or there is no estimate.
 */
export function projectHoursRemaining(input: {
	estimatedRemainingCids: number | null;
	resolved: number;
	elapsedMs: number;
}): number | null {
	if (input.estimatedRemainingCids === null || input.resolved === 0) {
		return null;
	}
	return round2(
		(Math.max(0, input.estimatedRemainingCids - input.resolved) * input.elapsedMs) /
			(input.resolved * 3_600_000)
	);
}

/** The first refusal of FR-16 that applies to a slice snapshot, or `null`. */
export function sliceRefusal(
	snapshot: IpfsSliceSnapshot,
	fetchEnabled: boolean
): ResolveIpfsSliceRefusal | null {
	if (snapshot.unparsed > 0 || snapshot.cidRows < snapshot.sliceCids) return 'not_ready';
	if (snapshot.sliceCids > MAX_SLICE_CIDS) return 'too_large';
	if (snapshot.liveClaims > 0) return 'live_claim';
	if (!fetchEnabled) return 'fetch_disabled';
	if (snapshot.candidates.length === 0) return 'no_candidates';
	return null;
}

/** Coverage: `resolvedAfter × 100 >= population × 99`, in integers. */
export function sliceCoverageMet(resolvedAfter: number, population: number): boolean {
	return resolvedAfter * 100 >= population * 99;
}

function zeroOutcomes(): Record<IpfsGatewayOutcome, number> {
	return Object.fromEntries(IPFS_GATEWAY_OUTCOMES.map((outcome) => [outcome, 0])) as Record<
		IpfsGatewayOutcome,
		number
	>;
}

function zeroCodecs(): Record<IpfsVerifiableCodec, number> {
	return Object.fromEntries(IPFS_VERIFIABLE_CODECS.map((codec) => [codec, 0])) as Record<
		IpfsVerifiableCodec,
		number
	>;
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/** Writes every log entry to stderr, so stdout carries the report alone. */
export function createStderrLogger(base: LogContext = {}): Logger {
	const emit = (level: string) => (message: string, context?: LogContext) =>
		console.error(
			JSON.stringify({
				level,
				message,
				timestamp: new Date().toISOString(),
				...base,
				...(context ?? {}),
			})
		);
	return {
		info: emit('info'),
		warn: emit('warn'),
		error: emit('error'),
		debug: emit('debug'),
		child: (context) => createStderrLogger({ ...base, ...context }),
	};
}

/** Operator commands call the actions directly, as the other `kg-*` commands do. */
const DIRECT = { execute: <T>(run: () => Promise<T>) => run() };

export type ResolveIpfsDeps = {
	/** The gateway pool; its clock times every cache action and `elapsedMs`. */
	pool: IpfsGatewayPool;
	/** `WORKERS_LEASE_MS`: claim and renewal expiry. */
	leaseMs: number;
	/** SIGINT or SIGTERM. Stops claiming, aborts requests, releases live claims. */
	signal: AbortSignal;
	/** Defaults to `RESOLVE_IPFS_ACTIONS`. */
	actions?: ResolveIpfsActions;
	/** Receives the one JSON line of the report. Defaults to `console.log`. */
	write?: (line: string) => void;
	/** Defaults to a stderr logger. */
	logger?: Logger;
	/** Renewal period override for tests; defaults to a third of `leaseMs`. */
	renewEveryMs?: number;
};

/**
 * One invocation. Prints one JSON report through `write` and returns it with
 * the exit status. A database error is thrown with no report, after the claim
 * step has released what it holds.
 */
export async function runResolveIpfs(
	db: KgActionDb,
	rest: readonly string[],
	deps: ResolveIpfsDeps
): Promise<ResolveIpfsResult> {
	const options = parseResolveIpfsOptions(rest);
	const actions = deps.actions ?? RESOLVE_IPFS_ACTIONS;
	const write = deps.write ?? ((line: string) => console.log(line));
	const logger = (deps.logger ?? createStderrLogger()).child({ command: RESOLVE_IPFS_COMMAND });
	const { pool, signal } = deps;
	const clock = pool.clock;
	const now = () => new Date(clock.now());
	const fetchEnabled = pool.fetchEnabled && pool.gateways.length > 0;
	const retry = options.retryUnavailable || options.retryDeferred;

	const start = await actions.countIpfsDocuments(db, { now: now() });
	const report: ResolveIpfsReport = {
		command: RESOLVE_IPFS_COMMAND,
		mode: options.confirmed ? 'apply' : 'dry-run',
		fetchEnabled,
		hosts: [...pool.hosts],
		limit: options.limit,
		documents: { pending: start.pending, resolved: start.resolved, unavailable: start.unavailable },
		dueAtStart: start.due,
		expectedDue: options.expectDue,
		wouldAttempt: null,
		attempted: 0,
		resolved: 0,
		deferred: 0,
		counted: 0,
		unavailable: 0,
		released: 0,
		stale: 0,
		outcomes: zeroOutcomes(),
		gateways: {},
		codecs: zeroCodecs(),
		requeuedNodes: 0,
		elapsedMs: 0,
		observedRps: null,
		remainingPending: start.pending,
		remainingDeferred: start.deferred,
		estimatedRemainingCids: null,
		projectedHoursRemaining: null,
		retried: { unavailable: null, deferred: null },
		stopReason: null,
		slice: null,
	};
	const finish = (exitCode: 0 | 1): ResolveIpfsResult => {
		write(JSON.stringify(report));
		return { exitCode, report };
	};
	const sampleRemaining = async () => {
		const end: IpfsDocumentCounts = await actions.countIpfsDocuments(db, { now: now() });
		report.remainingPending = end.pending;
		report.remainingDeferred = end.deferred;
	};

	// Retry flags reset rows and fetch nothing.
	if (retry) {
		if (!options.confirmed) {
			report.wouldAttempt = 0;
			return finish(0);
		}
		if (options.retryUnavailable) {
			report.retried.unavailable = (
				await actions.resetUnavailableIpfsDocuments(db, { now: now() })
			).reset;
		}
		if (options.retryDeferred) {
			report.retried.deferred = (
				await actions.resetDeferredIpfsDocuments(db, { now: now() })
			).reset;
		}
		await sampleRemaining();
		return finish(0);
	}

	// Slice snapshot, in one statement, before any claim.
	let snapshot: IpfsSliceSnapshot | undefined;
	let refusal: ResolveIpfsSliceRefusal | null = null;
	if (options.slice) {
		snapshot = await actions.readIpfsSliceSnapshot(db, {
			after: options.slice.after,
			through: options.slice.through,
			revision: PARSE_RESULT_REVISION,
			now: now(),
		});
		refusal = sliceRefusal(snapshot, fetchEnabled);
		report.expectedDue = snapshot.candidates.length;
		report.slice = {
			after: options.slice.after,
			through: options.slice.through,
			originalPopulation: options.slice.population,
			unparsed: snapshot.unparsed,
			sliceCids: snapshot.sliceCids,
			cidRows: snapshot.cidRows,
			liveClaims: snapshot.liveClaims,
			resolvedBefore: snapshot.resolvedBefore,
			candidateCount: snapshot.candidates.length,
			candidatesAttempted: 0,
			resolvedAfter: snapshot.resolvedBefore,
			coverageMet: sliceCoverageMet(snapshot.resolvedBefore, options.slice.population),
			gatePassed: false,
			refusal,
		};
	}

	report.estimatedRemainingCids = await estimateRemainingIpfsCids(db, actions);

	if (!options.confirmed) {
		report.wouldAttempt = snapshot
			? refusal === null
				? snapshot.candidates.length
				: 0
			: fetchEnabled
				? Math.min(options.limit as number, start.due)
				: 0;
		return finish(0);
	}
	if (refusal !== null) {
		return finish(1);
	}
	if (options.expectDue !== null && start.due < options.expectDue) {
		return finish(1);
	}
	if (!fetchEnabled) {
		return finish(options.expectDue !== null ? 1 : 0);
	}

	// The foreground loop.
	const stats = new IpfsGatewayStats();
	const requests: IpfsGatewayRequestRecord[] = [];
	const unclaimed = snapshot ? new Set(snapshot.candidates) : undefined;
	const startedAt = clock.now();
	let stopReason: ResolveIpfsStopReason;
	try {
		for (;;) {
			if (signal.aborted) {
				stopReason = 'shutdown';
				break;
			}
			if (unclaimed) {
				if (unclaimed.size === 0) {
					stopReason = 'none_due';
					break;
				}
			} else {
				if (report.attempted >= (options.limit as number)) {
					stopReason = 'limit';
					break;
				}
				if ((await actions.countIpfsDocuments(db, { now: now() })).due === 0) {
					stopReason = 'none_due';
					break;
				}
			}
			if (!pool.canResolve()) {
				stopReason = 'no_usable_gateway';
				break;
			}

			const step = await runIpfsClaimResolveStep({
				db,
				actions,
				database: DIRECT,
				logger,
				pool,
				leaseMs: deps.leaseMs,
				batchSize: unclaimed
					? pool.batchSize
					: Math.min(pool.batchSize, (options.limit as number) - report.attempted),
				...(unclaimed ? { candidateCids: [...unclaimed] } : {}),
				signal,
				...(deps.renewEveryMs !== undefined ? { renewEveryMs: deps.renewEveryMs } : {}),
			});
			for (const cid of step.claimed) {
				unclaimed?.delete(cid);
			}
			report.attempted += step.attempted;
			report.resolved += step.counts.resolved;
			report.deferred += step.counts.deferred;
			report.counted += step.counts.counted;
			report.unavailable += step.counts.unavailable;
			report.released += step.counts.released;
			report.stale += step.counts.stale;
			for (const result of step.results) {
				if (result.result === 'resolved') {
					const codec = checkIpfsReference(`ipfs://${result.cid}`);
					if (codec?.status === 'accepted') report.codecs[codec.codec] += 1;
				}
			}
			stats.recordAll(step.requests);
			requests.push(...step.requests);

			if (step.shutdown) {
				stopReason = 'shutdown';
				break;
			}
			if (step.claimed.length === 0) {
				stopReason = 'none_due';
				break;
			}
			// In slice mode the requeue step is filtered by the whole candidate list.
			const requeue = await runIpfsRequeueStep({
				db,
				actions,
				database: DIRECT,
				logger,
				limit: pool.requeueLimit,
				cids: snapshot ? snapshot.candidates : null,
				signal,
			});
			report.requeuedNodes += requeue.requeuedNodeIds.length;
		}
	} finally {
		report.elapsedMs = Math.max(0, clock.now() - startedAt);
		report.gateways = stats.toJSON();
		for (const request of requests) {
			report.outcomes[request.outcome] += 1;
		}
	}
	report.stopReason = stopReason;
	report.observedRps =
		report.elapsedMs > 0 ? round2((requests.length * 1000) / report.elapsedMs) : null;
	report.projectedHoursRemaining = projectHoursRemaining({
		estimatedRemainingCids: report.estimatedRemainingCids,
		resolved: report.resolved,
		elapsedMs: report.elapsedMs,
	});
	await sampleRemaining();

	const stopExit: 0 | 1 = stopReason === 'no_usable_gateway' || stopReason === 'shutdown' ? 1 : 0;
	if (snapshot && report.slice && options.slice) {
		const resolvedAfter = (await actions.listResolvedIpfsDocumentCids(db, { cids: snapshot.cids }))
			.length;
		const slice = report.slice;
		slice.candidatesAttempted = report.attempted;
		slice.resolvedAfter = resolvedAfter;
		slice.coverageMet = sliceCoverageMet(resolvedAfter, options.slice.population);
		slice.gatePassed =
			slice.candidatesAttempted === slice.candidateCount &&
			slice.coverageMet &&
			report.outcomes.hash_mismatch === 0;
		const complete = slice.candidatesAttempted === slice.candidateCount;
		return finish(stopReason === 'shutdown' || !complete ? 1 : 0);
	}
	if (options.expectDue !== null && report.attempted < options.expectDue) {
		return finish(1);
	}
	return finish(stopExit);
}

// ---------------------------------------------------------------------------
// Process entry
// ---------------------------------------------------------------------------

export type ResolveIpfsCommandInput = {
	/** Defaults to `loadWorkerConfig()`. */
	config?: WorkerConfig;
	/** Passed to `createIpfsGatewayPool` (clock, fetch transport). */
	poolOptions?: IpfsGatewayPoolOptions;
	/** Where SIGINT and SIGTERM are heard. Defaults to `process`. */
	signals?: Pick<typeof process, 'once' | 'off'>;
	actions?: ResolveIpfsActions;
	write?: (line: string) => void;
	logger?: Logger;
};

/**
 * The process entry for `bun run command kg-resolve-ipfs`. Commands get only
 * a database and their arguments, so this loads the worker configuration,
 * builds its own gateway pool from it, turns SIGINT and SIGTERM into the
 * shutdown signal for the duration of the run, and sets `process.exitCode`
 * to 1 when the run exits 1. Errors propagate to the caller.
 */
export async function runResolveIpfsCommand(
	db: KgActionDb,
	rest: readonly string[],
	input: ResolveIpfsCommandInput = {}
): Promise<ResolveIpfsResult> {
	// Parse first, so a bad flag fails before any configuration is read.
	parseResolveIpfsOptions(rest);
	const config = input.config ?? loadWorkerConfig();
	const pool = createIpfsGatewayPool(config, input.poolOptions);
	const signals = input.signals ?? process;
	const controller = new AbortController();
	const stop = () => controller.abort();
	signals.once('SIGINT', stop);
	signals.once('SIGTERM', stop);
	try {
		const result = await runResolveIpfs(db, rest, {
			pool,
			leaseMs: config.leaseMs,
			signal: controller.signal,
			actions: input.actions,
			write: input.write,
			logger: input.logger,
		});
		if (result.exitCode !== 0) process.exitCode = result.exitCode;
		return result;
	} finally {
		signals.off('SIGINT', stop);
		signals.off('SIGTERM', stop);
	}
}
