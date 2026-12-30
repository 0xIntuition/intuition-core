import {
	type KgActionDb,
	listStaleParseRows,
	requeueNodeProcessingStage,
	rereadStaleParseRows,
	type StaleParseRow,
	tryNormalizeProtocolTermId,
} from '@0xintuition/database-kg/actions';
import { checkIpfsReference } from '../../core/ipfs-verify';
import { PARSE_RESULT_REVISION } from '../../core/parse';
import { loadWorkerConfig, type WorkerConfig } from '../../shared/config';
import { isLiveLeaseRefusal } from '../ipfs-resolve/actions';

/**
 * `kg-requeue-stale-parse` (FR-17): page through the stale selection and,
 * with `--yes`, requeue each node's parse with cascade, never forcing a live
 * lease. A node refused for a live lease waits and is retried every reconcile
 * interval until it is reset or no longer stale. The page cursor advances
 * only once every selected node is handled.
 *
 * The stale selection is the union of
 * - completed nodes whose parse revision is below `PARSE_RESULT_REVISION`
 *   (a missing revision is 1) and whose parse kind is in `--kinds`, and
 * - the recovery set: `failed` or `skipped` nodes below the revision whose
 *   `data` passes the IPFS reference check with an accepted CID. Their kind
 *   is `ipfs`.
 * Both parts honour `--data-prefix` and `--after`.
 */

export const REQUEUE_STALE_PARSE_COMMAND = 'kg-requeue-stale-parse';
export const STALE_PARSE_REQUEUE_REASON = 'stale_parse_revision';
export const DEFAULT_STALE_PARSE_KINDS = ['ipfs', 'url', 'json'] as const;
export const DEFAULT_STALE_PARSE_LIMIT = 100;
export const MAX_STALE_PARSE_LIMIT = 1_000;

/** Every kind a persisted parse result can carry: the parser's kinds plus Core's `iid`. */
export const STALE_PARSE_KINDS = [
	'ipfs',
	'ethereum_address',
	'ens_name',
	'json',
	'iid',
	'url',
	'isbn',
	'plain_string',
] as const;

export type RequeueStaleParseOptions = {
	kinds: string[];
	dataPrefix: string | null;
	limit: number;
	after: string | null;
	confirmed: boolean;
};

export type RequeueStaleParseActions = {
	listStaleParseRows: typeof listStaleParseRows;
	rereadStaleParseRows: typeof rereadStaleParseRows;
	requeueNodeProcessingStage: typeof requeueNodeProcessingStage;
};

export const REQUEUE_STALE_PARSE_ACTIONS: RequeueStaleParseActions = {
	listStaleParseRows,
	rereadStaleParseRows,
	requeueNodeProcessingStage,
};

export type RequeueStaleParseDryRunReport = {
	command: typeof REQUEUE_STALE_PARSE_COMMAND;
	currentRevision: number;
	kinds: string[];
	dataPrefix: string | null;
	after: string | null;
	selected: number;
	ids: string[];
	nextCursor: string | null;
};

export type RequeueStaleParseReport = {
	command: typeof REQUEUE_STALE_PARSE_COMMAND;
	currentRevision: number;
	kinds: string[];
	dataPrefix: string | null;
	after: string | null;
	selected: number;
	requeued: number;
	noLongerStale: number;
	leaseRetries: number;
	waiting: number;
	nextCursor: string | null;
	resumeCursor: string | null;
};

export type RequeueStaleParseResult = {
	/** 0 on a normal end or a dry run, 1 after a shutdown. */
	exitCode: 0 | 1;
	report: RequeueStaleParseDryRunReport | RequeueStaleParseReport;
};

export type RequeueStaleParseDeps = {
	/** The wait between retry rounds (`WORKERS_RECONCILE_INTERVAL_MS`). */
	reconcileIntervalMs: number;
	/** SIGINT or SIGTERM. Once aborted, no further requeue call is made. */
	signal: AbortSignal;
	/** Defaults to `REQUEUE_STALE_PARSE_ACTIONS`. */
	actions?: RequeueStaleParseActions;
	/**
	 * The retry-round timer. It must settle when `signal` aborts. Defaults to
	 * `waitOrAbort`.
	 */
	wait?: (ms: number, signal: AbortSignal) => Promise<void>;
	/** Receives the one JSON line of the report. Defaults to `console.log`. */
	write?: (line: string) => void;
};

export function parseRequeueStaleParseOptions(rest: readonly string[]): RequeueStaleParseOptions {
	const command = REQUEUE_STALE_PARSE_COMMAND;
	let kinds: string[] = [...DEFAULT_STALE_PARSE_KINDS];
	let dataPrefix: string | null = null;
	let limit = DEFAULT_STALE_PARSE_LIMIT;
	let after: string | null = null;
	let confirmed = false;
	const seen = new Set<string>();

	for (let index = 0; index < rest.length; index++) {
		const arg = rest[index]!;
		if (arg === '--yes' || arg === '-y') {
			confirmed = true;
			continue;
		}
		const separator = arg.indexOf('=');
		const flag = separator < 0 ? arg : arg.slice(0, separator);
		if (!['--kinds', '--data-prefix', '--limit', '--after'].includes(flag)) {
			throw new Error(`${command}: unknown argument "${arg}".`);
		}
		if (seen.has(flag)) {
			throw new Error(`${command}: ${flag} given more than once.`);
		}
		seen.add(flag);
		const raw = separator < 0 ? rest[++index] : arg.slice(separator + 1);
		if (raw === undefined || raw.startsWith('--') || raw.trim() === '') {
			throw new Error(`${command}: ${flag} requires a value.`);
		}
		const value = raw.trim();
		if (flag === '--kinds') {
			kinds = parseKinds(value);
		} else if (flag === '--data-prefix') {
			// The prefix is matched literally; keep it exactly as given.
			dataPrefix = raw;
		} else if (flag === '--limit') {
			const parsed = Number(value);
			if (
				!/^\d+$/u.test(value) ||
				!Number.isSafeInteger(parsed) ||
				parsed < 1 ||
				parsed > MAX_STALE_PARSE_LIMIT
			) {
				throw new Error(
					`${command}: --limit must be an integer between 1 and ${MAX_STALE_PARSE_LIMIT}.`
				);
			}
			limit = parsed;
		} else {
			const normalized = tryNormalizeProtocolTermId(value);
			if (normalized === null) {
				throw new Error(`${command}: --after must be a node id (0x followed by 64 hex digits).`);
			}
			// Node ids are stored in lowercase hex and compared as text.
			after = normalized.toLowerCase();
		}
	}

	return { kinds, dataPrefix, limit, after, confirmed };
}

function parseKinds(value: string): string[] {
	const kinds = [
		...new Set(
			value
				.split(',')
				.map((kind) => kind.trim())
				.filter(Boolean)
		),
	];
	if (kinds.length === 0) {
		throw new Error(`${REQUEUE_STALE_PARSE_COMMAND}: --kinds requires at least one kind.`);
	}
	const unknown = kinds.filter((kind) => !(STALE_PARSE_KINDS as readonly string[]).includes(kind));
	if (unknown.length > 0) {
		throw new Error(
			`${REQUEUE_STALE_PARSE_COMMAND}: unknown kind(s) ${unknown.join(', ')}; use ${STALE_PARSE_KINDS.join(', ')}.`
		);
	}
	return kinds;
}

/** A recovery row is kept only when the reference check accepts its CID. */
function isSelected(row: StaleParseRow): boolean {
	return row.part === 'completed' || checkIpfsReference(row.data)?.status === 'accepted';
}

/**
 * The page: the first `limit` nodes of the stale selection after `after`.
 * Recovery rows the reference check refuses are dropped, and the read goes on
 * from the last row read until the page is full or no row is left.
 */
export async function readStaleParsePage(
	db: KgActionDb,
	actions: RequeueStaleParseActions,
	options: Pick<RequeueStaleParseOptions, 'kinds' | 'dataPrefix' | 'limit' | 'after'>
): Promise<string[]> {
	const selection = {
		revision: PARSE_RESULT_REVISION,
		kinds: options.kinds,
		dataPrefix: options.dataPrefix,
	};
	const ids: string[] = [];
	let cursor = options.after;
	while (ids.length < options.limit) {
		const want = options.limit - ids.length;
		const rows = await actions.listStaleParseRows(db, { ...selection, after: cursor, limit: want });
		for (const row of rows) {
			if (isSelected(row)) ids.push(row.id);
		}
		if (rows.length < want) break;
		cursor = rows.at(-1)!.id;
	}
	return ids;
}

/** Resolves after `ms`, or at once when `signal` aborts. Never rejects. */
export function waitOrAbort(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) {
			resolve();
			return;
		}
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener('abort', done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener('abort', done, { once: true });
	});
}

/**
 * One invocation: a dry run without `--yes`, otherwise the first pass and the
 * retry rounds of FR-17. Prints one JSON report through `write` and returns it
 * with the exit status. Any error other than a live-lease refusal is thrown.
 */
export async function runRequeueStaleParse(
	db: KgActionDb,
	rest: readonly string[],
	deps: RequeueStaleParseDeps
): Promise<RequeueStaleParseResult> {
	const options = parseRequeueStaleParseOptions(rest);
	const actions = deps.actions ?? REQUEUE_STALE_PARSE_ACTIONS;
	const wait = deps.wait ?? waitOrAbort;
	const write = deps.write ?? ((line: string) => console.log(line));
	const base = {
		command: REQUEUE_STALE_PARSE_COMMAND,
		currentRevision: PARSE_RESULT_REVISION,
		kinds: options.kinds,
		dataPrefix: options.dataPrefix,
		after: options.after,
	} as const;

	const ids = await readStaleParsePage(db, actions, options);

	if (!options.confirmed) {
		const report: RequeueStaleParseDryRunReport = {
			...base,
			selected: ids.length,
			ids,
			nextCursor: ids.at(-1) ?? null,
		};
		write(JSON.stringify(report));
		return { exitCode: 0, report };
	}

	const counts = { requeued: 0, noLongerStale: 0, leaseRetries: 0 };
	const finish = (shutdown: boolean): RequeueStaleParseResult => {
		const report: RequeueStaleParseReport = {
			...base,
			selected: ids.length,
			...counts,
			waiting: ids.length - counts.requeued - counts.noLongerStale,
			nextCursor: shutdown ? null : (ids.at(-1) ?? null),
			resumeCursor: shutdown ? options.after : null,
		};
		write(JSON.stringify(report));
		return { exitCode: shutdown ? 1 : 0, report };
	};

	/** Calls the action once per id in order; returns the ids refused for a live lease. */
	const pass = async (batch: readonly string[]): Promise<string[] | 'shutdown'> => {
		const refused: string[] = [];
		for (const nodeId of batch) {
			if (deps.signal.aborted) return 'shutdown';
			try {
				await actions.requeueNodeProcessingStage(db, {
					stage: 'parse',
					nodeId,
					reason: STALE_PARSE_REQUEUE_REASON,
					cascadeDownstream: true,
				});
				counts.requeued++;
			} catch (error) {
				if (!isLiveLeaseRefusal(error)) throw error;
				counts.leaseRetries++;
				refused.push(nodeId);
			}
		}
		return refused;
	};

	let waiting = await pass(ids);
	while (waiting !== 'shutdown' && waiting.length > 0) {
		await wait(deps.reconcileIntervalMs, deps.signal);
		if (deps.signal.aborted) return finish(true);
		const still = new Set(
			(
				await actions.rereadStaleParseRows(db, {
					revision: PARSE_RESULT_REVISION,
					kinds: options.kinds,
					dataPrefix: options.dataPrefix,
					ids: waiting,
				})
			).map((row) => row.id)
		);
		counts.noLongerStale += waiting.filter((id) => !still.has(id)).length;
		waiting = await pass(waiting.filter((id) => still.has(id)));
	}
	return finish(waiting === 'shutdown');
}

export type RequeueStaleParseCommandInput = {
	/** Defaults to `loadWorkerConfig()`; only `reconcileIntervalMs` is read. */
	config?: Pick<WorkerConfig, 'reconcileIntervalMs'>;
	/** Where SIGINT and SIGTERM are heard. Defaults to `process`. */
	signals?: Pick<typeof process, 'once' | 'off'>;
	actions?: RequeueStaleParseActions;
	wait?: RequeueStaleParseDeps['wait'];
	write?: RequeueStaleParseDeps['write'];
};

/**
 * The process entry for `bun run command kg-requeue-stale-parse`. The worker
 * process hands commands only a database and their arguments, so this loads
 * the reconcile interval itself, turns SIGINT and SIGTERM into the shutdown
 * signal for the duration of the run, and sets `process.exitCode` to 1 after
 * a shutdown. Errors propagate to the caller.
 */
export async function runRequeueStaleParseCommand(
	db: KgActionDb,
	rest: readonly string[],
	input: RequeueStaleParseCommandInput = {}
): Promise<RequeueStaleParseResult> {
	// Parse first, so a bad flag fails before any configuration is read.
	parseRequeueStaleParseOptions(rest);
	const config = input.config ?? loadWorkerConfig();
	const signals = input.signals ?? process;
	const controller = new AbortController();
	const stop = () => controller.abort();
	signals.once('SIGINT', stop);
	signals.once('SIGTERM', stop);
	try {
		const result = await runRequeueStaleParse(db, rest, {
			reconcileIntervalMs: config.reconcileIntervalMs,
			signal: controller.signal,
			actions: input.actions,
			wait: input.wait,
			write: input.write,
		});
		if (result.exitCode !== 0) process.exitCode = result.exitCode;
		return result;
	} finally {
		signals.off('SIGINT', stop);
		signals.off('SIGTERM', stop);
	}
}
