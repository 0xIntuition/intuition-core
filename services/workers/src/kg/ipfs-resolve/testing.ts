/**
 * An in-memory model of the database actions the resolve loop calls, for
 * unit tests here and in later lanes (`kg-resolve-ipfs`, the secrecy suite).
 * It follows the SQL rules of `@0xintuition/database-kg/actions` (L1), which
 * the Postgres tests in this directory run for real: guarded writes on token
 * and expiry, the counted and deferred backoff, the eighth counted attempt
 * making a row `unavailable`, the requeue selection and its lease refusal,
 * and the predicate guard. Every timestamp is the caller's `now`.
 */
import { createHash } from 'node:crypto';
import type { FetchRemoteBytesResult } from '@0xintuition/atom-parser/remote';
import {
	type IpfsCountedOutcome,
	type IpfsDocumentCodec,
	type IpfsDocumentCounts,
	type IpfsDocumentStatus,
	type KgActionDb,
	KgActionError,
} from '@0xintuition/database-kg/actions';
import {
	type IpfsFetchBytes,
	type ManualIpfsResolverClock,
	sleepOnClock,
} from '../../core/ipfs-resolver';
import type { KgIpfsResolveActions } from './actions';

/** Pass as `db`; the in-memory actions ignore it. */
export const IN_MEMORY_KG_DB = Symbol('in-memory-kg') as unknown as KgActionDb;

export type InMemoryIpfsDocument = {
	cid: string;
	codec: IpfsDocumentCodec;
	status: IpfsDocumentStatus;
	attempts: number;
	deferrals: number;
	nextAttemptAt: number;
	lastOutcome: IpfsCountedOutcome | 'cache_corrupt' | null;
	block: Uint8Array | null;
	sourceGateway: string | null;
	claimToken: string | null;
	claimExpiresAt: number | null;
	updatedAt: number;
};

export type InMemoryKgNode = {
	id: string;
	rawType: string;
	parseStatus: 'pending' | 'processing' | 'completed' | 'failed' | 'skipped';
	/** `parse_result.identifiers.cid`. */
	cid: string | null;
	/** `parse_result.ipfs.status`. */
	ipfsStatus: string | null;
	/** Stages `processing` under a live lease; the requeue refuses these. */
	leased: Set<'parse' | 'classification' | 'enrichment'>;
	/** Every `requeueNodeProcessingStage` call that reset this node. */
	requeues: { reason: string; cascade: boolean }[];
	/** `data_resolved.name`. */
	name: string | null;
};

export type InMemoryPredicate = { id: string; label: string; slug: string; updatedAt: number };

export type InMemoryCall = { action: keyof KgIpfsResolveActions; at: number; detail?: unknown };

const HOUR = 3_600_000;

export function createInMemoryIpfsResolveKg(
	options: { baselineIds?: readonly string[]; now?: () => number } = {}
) {
	const documents = new Map<string, InMemoryIpfsDocument>();
	const nodes = new Map<string, InMemoryKgNode>();
	const predicates = new Map<string, InMemoryPredicate>();
	const baselineIds = new Set(options.baselineIds ?? []);
	const calls: InMemoryCall[] = [];
	const wallClock = options.now ?? (() => 0);
	let tokens = 0;

	const log = (action: keyof KgIpfsResolveActions, at: number, detail?: unknown) =>
		calls.push({ action, at, ...(detail === undefined ? {} : { detail }) });

	const guarded = (input: { cid: string; token: string; now: Date }) => {
		const row = documents.get(input.cid);
		const now = input.now.getTime();
		if (
			!row ||
			row.claimToken !== input.token ||
			row.claimExpiresAt === null ||
			row.claimExpiresAt <= now
		) {
			return undefined;
		}
		row.claimToken = null;
		row.claimExpiresAt = null;
		row.updatedAt = now;
		return row;
	};

	const actions: KgIpfsResolveActions = {
		async claimDueIpfsDocuments(_db, input) {
			const now = input.now.getTime();
			const token = `00000000-0000-4000-8000-${(++tokens).toString(16).padStart(12, '0')}`;
			const expiresAt = new Date(now + input.leaseMs);
			const allowed = input.candidateCids ? new Set(input.candidateCids) : undefined;
			const rows = [...documents.values()]
				.filter(
					(row) =>
						row.status === 'pending' &&
						row.nextAttemptAt <= now &&
						(row.claimExpiresAt === null || row.claimExpiresAt <= now) &&
						(!allowed || allowed.has(row.cid))
				)
				.sort(
					(a, b) =>
						a.deferrals - b.deferrals ||
						a.nextAttemptAt - b.nextAttemptAt ||
						(a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : 0)
				)
				.slice(0, input.batchSize);
			for (const row of rows) {
				row.claimToken = token;
				row.claimExpiresAt = expiresAt.getTime();
				row.updatedAt = now;
			}
			log('claimDueIpfsDocuments', now, { rows: rows.length, token });
			return {
				token,
				expiresAt,
				rows: rows.map((row) => ({
					cid: row.cid,
					codec: row.codec,
					attempts: row.attempts,
					deferrals: row.deferrals,
					nextAttemptAt: new Date(row.nextAttemptAt),
				})),
			};
		},
		async renewIpfsDocumentClaims(_db, input) {
			const now = input.now.getTime();
			const expiresAt = new Date(now + input.leaseMs);
			const renewed: string[] = [];
			for (const cid of input.cids) {
				const row = documents.get(cid);
				if (row && row.claimToken === input.token && (row.claimExpiresAt ?? 0) > now) {
					row.claimExpiresAt = expiresAt.getTime();
					renewed.push(cid);
				}
			}
			log('renewIpfsDocumentClaims', now, { cids: input.cids.length, renewed: renewed.length });
			return { renewed: renewed.sort(), expiresAt };
		},
		async releaseIpfsDocumentClaims(_db, input) {
			const released = input.cids.filter((cid) => guarded({ ...input, cid }) !== undefined);
			log('releaseIpfsDocumentClaims', input.now.getTime(), { released: released.length });
			return { released: released.sort() };
		},
		async storeResolvedIpfsDocument(_db, input) {
			const row = guarded(input);
			log('storeResolvedIpfsDocument', input.now.getTime(), { cid: input.cid, stale: !row });
			if (!row) {
				return { stale: true };
			}
			row.status = 'resolved';
			row.block = input.block;
			row.sourceGateway = input.sourceGateway;
			return { stale: false };
		},
		async recordCountedIpfsAttempt(_db, input) {
			const row = guarded(input);
			log('recordCountedIpfsAttempt', input.now.getTime(), { cid: input.cid, stale: !row });
			if (!row) {
				return { stale: true };
			}
			const delay = Math.min(24 * HOUR, 5 * 60_000 * 2 ** Math.min(20, row.attempts));
			row.attempts += 1;
			row.deferrals = 0;
			row.lastOutcome = input.outcome;
			row.nextAttemptAt = input.now.getTime() + delay;
			if (row.attempts >= 8) {
				row.status = 'unavailable';
			}
			return {
				stale: false,
				status: row.status === 'unavailable' ? 'unavailable' : 'pending',
				attempts: row.attempts,
			};
		},
		async recordDeferredIpfsAttempt(_db, input) {
			const row = guarded(input);
			log('recordDeferredIpfsAttempt', input.now.getTime(), { cid: input.cid, stale: !row });
			if (!row) {
				return { stale: true };
			}
			const delay = Math.min(6 * HOUR, 30_000 * 2 ** Math.min(20, row.deferrals));
			row.deferrals += 1;
			row.nextAttemptAt = input.now.getTime() + delay;
			return { stale: false, deferrals: row.deferrals };
		},
		async countIpfsDocuments(_db, input): Promise<IpfsDocumentCounts> {
			const now = input.now.getTime();
			const rows = [...documents.values()];
			log('countIpfsDocuments', now);
			return {
				pending: rows.filter((row) => row.status === 'pending').length,
				resolved: rows.filter((row) => row.status === 'resolved').length,
				unavailable: rows.filter((row) => row.status === 'unavailable').length,
				due: rows.filter(
					(row) =>
						row.status === 'pending' &&
						row.nextAttemptAt <= now &&
						(row.claimExpiresAt === null || row.claimExpiresAt <= now)
				).length,
				deferred: rows.filter((row) => row.status === 'pending' && row.deferrals > 0).length,
			};
		},
		async listIpfsRequeueCandidates(_db, input) {
			const allowed = input.cids ? new Set(input.cids) : undefined;
			const selected = [];
			for (const node of nodes.values()) {
				const row = node.cid ? documents.get(node.cid) : undefined;
				if (
					node.parseStatus === 'completed' &&
					node.rawType === 'ipfs_uri' &&
					(node.ipfsStatus === 'pending' || node.ipfsStatus === 'unavailable') &&
					row &&
					(row.status === 'resolved' || row.status === 'unavailable') &&
					row.status !== node.ipfsStatus &&
					(!allowed || allowed.has(node.cid as string))
				) {
					selected.push({ nodeId: node.id, documentStatus: row.status });
				}
				if (selected.length >= input.limit) {
					break;
				}
			}
			log('listIpfsRequeueCandidates', wallClock(), { selected: selected.length });
			return selected;
		},
		// The real action has a wider return type; this model returns the fields tests read.
		requeueNodeProcessingStage: (async (_db, input) => {
			const node = nodes.get(input.nodeId);
			log('requeueNodeProcessingStage', wallClock(), { nodeId: input.nodeId });
			if (!node) {
				throw new KgActionError('NOT_FOUND', 'Node not found.');
			}
			const cascade = input.cascadeDownstream ?? true;
			const stages = cascade ? ['parse', 'classification', 'enrichment'] : ['parse'];
			if (!input.force && stages.some((stage) => node.leased.has(stage as 'parse'))) {
				throw new KgActionError(
					'INVALID_INPUT',
					`Cannot requeue node ${node.id}: stage parse (or a downstream stage) is currently being processed with a valid lease. Pass force: true to override.`
				);
			}
			node.parseStatus = 'pending';
			node.requeues.push({ reason: input.reason, cascade });
			return { id: node.id };
		}) as KgIpfsResolveActions['requeueNodeProcessingStage'],
		async listPredicateRefinementCandidates(_db, input = {}) {
			const baseline = new Set(input.baselineIds ?? baselineIds);
			const rows = [...predicates.values()]
				.filter(
					(p) =>
						p.id > (input.afterId ?? '') &&
						(input.beforeId == null || p.id <= input.beforeId) &&
						p.label === p.id &&
						p.slug === p.id &&
						!baseline.has(p.id) &&
						Boolean(nodes.get(p.id)?.name?.trim())
				)
				.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
				.slice(0, input.limit ?? 200)
				.map((p) => ({ id: p.id, name: nodes.get(p.id)!.name!.trim() }));
			log('listPredicateRefinementCandidates', wallClock(), { selected: rows.length });
			return rows;
		},
		async listPredicateRefinementPage(_db, input = {}) {
			const limit = input.limit ?? 200;
			const baseline = new Set(input.baselineIds ?? baselineIds);
			const sorted = [...predicates.values()].sort((a, b) =>
				a.id < b.id ? -1 : a.id > b.id ? 1 : 0
			);
			const throughId = input.throughId ?? sorted.at(-1)?.id ?? null;
			const rows = sorted
				.filter((p) => p.id > (input.afterId ?? '') && throughId !== null && p.id <= throughId)
				.slice(0, limit)
				.map((p) => ({
					id: p.id,
					name:
						p.label === p.id && p.slug === p.id && !baseline.has(p.id)
							? (nodes.get(p.id)?.name ?? null)
							: null,
				}));
			log('listPredicateRefinementPage', wallClock(), { selected: rows.length });
			return { rows, throughId };
		},
		async refinePredicateLabel(_db, input) {
			const predicate = predicates.get(input.id);
			log('refinePredicateLabel', wallClock(), input);
			if (!predicate || predicate.label !== predicate.id || predicate.slug !== predicate.id) {
				return { outcome: 'unchanged' };
			}
			if ([...predicates.values()].some((other) => other.slug === input.slug)) {
				return { outcome: 'slug_conflict' };
			}
			predicate.label = input.label;
			predicate.slug = input.slug;
			predicate.updatedAt = wallClock();
			return { outcome: 'refined' };
		},
	};

	return {
		actions,
		db: IN_MEMORY_KG_DB,
		documents,
		nodes,
		predicates,
		calls,
		/** A `pending` row due at `nextAttemptAt` (default 0). */
		seedDocument(
			cid: string,
			overrides: Partial<Omit<InMemoryIpfsDocument, 'cid'>> = {}
		): InMemoryIpfsDocument {
			const row: InMemoryIpfsDocument = {
				cid,
				codec: 'raw',
				status: 'pending',
				attempts: 0,
				deferrals: 0,
				nextAttemptAt: 0,
				lastOutcome: null,
				block: null,
				sourceGateway: null,
				claimToken: null,
				claimExpiresAt: null,
				updatedAt: 0,
				...overrides,
			};
			documents.set(cid, row);
			return row;
		},
		/** A completed IPFS atom whose parse recorded `ipfsStatus` for `cid`. */
		seedIpfsNode(
			id: string,
			cid: string,
			overrides: Partial<Omit<InMemoryKgNode, 'id'>> = {}
		): InMemoryKgNode {
			const node: InMemoryKgNode = {
				id,
				rawType: 'ipfs_uri',
				parseStatus: 'completed',
				cid,
				ipfsStatus: 'pending',
				leased: new Set(),
				requeues: [],
				name: null,
				...overrides,
			};
			nodes.set(id, node);
			return node;
		},
		/** A lazily created predicate (`label = slug = id`). */
		seedPredicate(id: string, overrides: Partial<Omit<InMemoryPredicate, 'id'>> = {}) {
			const predicate: InMemoryPredicate = { id, label: id, slug: id, updatedAt: 0, ...overrides };
			predicates.set(id, predicate);
			return predicate;
		},
		/**
		 * Models the parse stage for requeued IPFS nodes: every `pending` node
		 * with a CID completes with its cache row's status (`pending` when the
		 * row is pending). Returns the ids parsed.
		 */
		parsePending(): string[] {
			const parsed: string[] = [];
			for (const node of nodes.values()) {
				if (node.parseStatus !== 'pending' || !node.cid) {
					continue;
				}
				node.parseStatus = 'completed';
				node.ipfsStatus = documents.get(node.cid)?.status ?? 'pending';
				parsed.push(node.id);
			}
			return parsed;
		},
		/** Rows holding a claim that has not expired at `now`. */
		liveClaims(now: number): InMemoryIpfsDocument[] {
			return [...documents.values()].filter(
				(row) => row.claimToken !== null && (row.claimExpiresAt ?? 0) > now
			);
		},
		callsOf(action: keyof KgIpfsResolveActions): InMemoryCall[] {
			return calls.filter((call) => call.action === action);
		},
	};
}

export type InMemoryIpfsResolveKg = ReturnType<typeof createInMemoryIpfsResolveKg>;

// ---------------------------------------------------------------------------
// Blocks, a mock gateway transport and a clock driver
// ---------------------------------------------------------------------------

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

function base32(bytes: Uint8Array): string {
	let out = '';
	let buffer = 0;
	let bits = 0;
	for (const byte of bytes) {
		buffer = ((buffer << 8) | byte) & 0xffff;
		bits += 8;
		while (bits >= 5) {
			out += BASE32[(buffer >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) {
		out += BASE32[(buffer << (5 - bits)) & 31];
	}
	return out;
}

/** A JSON document as a raw block and its canonical CIDv1 (raw, sha2-256, base32). */
export function rawIpfsBlock(document: unknown): { cid: string; block: Uint8Array } {
	const block = new TextEncoder().encode(JSON.stringify(document));
	const digest = createHash('sha256').update(block).digest();
	return { cid: `b${base32(Uint8Array.from([0x01, 0x55, 0x12, 0x20, ...digest]))}`, block };
}

/** One mock gateway answer. `timeout` waits out the request timeout. */
export type MockGatewayAnswer = {
	status: number;
	body?: Uint8Array;
	contentType?: string;
	retryAfter?: string;
	latencyMs?: number;
	timeout?: boolean;
};

export type MockGatewayRequest = {
	host: string;
	cid: string;
	at: number;
	headers: Record<string, string>;
};

/**
 * A gateway transport with `fetchRemoteBytes`'s result semantics on the
 * injected clock: latency and timeouts are clock timers, an abort ends the
 * request with `reason: 'aborted'`, a body over the byte cap is `oversized`.
 * `handler` answers by host and CID. Records every request and the most
 * requests each host had in flight at once.
 */
export function createMockGatewayTransport(
	clock: ManualIpfsResolverClock,
	handler: (request: { host: string; cid: string; index: number }) => MockGatewayAnswer
) {
	const requests: MockGatewayRequest[] = [];
	const inFlight = new Map<string, number>();
	const maxInFlight = new Map<string, number>();
	const fetchBytes: IpfsFetchBytes = async (url, policy, options) => {
		const parsed = new URL(url);
		const host = parsed.host;
		const cid = parsed.pathname.split('/ipfs/')[1] ?? '';
		const index = requests.filter((request) => request.host === host).length;
		requests.push({ host, cid, at: clock.now(), headers: { ...options.headers } });
		const current = (inFlight.get(host) ?? 0) + 1;
		inFlight.set(host, current);
		maxInFlight.set(host, Math.max(maxInFlight.get(host) ?? 0, current));
		const aborted: FetchRemoteBytesResult = { outcome: 'error', headers: {}, reason: 'aborted' };
		try {
			const answer = handler({ host, cid, index });
			if (answer.timeout) {
				await sleepOnClock(clock, policy.requestTimeoutMs, options.signal);
				return options.signal?.aborted
					? aborted
					: { outcome: 'timeout', headers: {}, reason: 'timeout' };
			}
			await sleepOnClock(clock, answer.latencyMs ?? 0, options.signal);
			if (options.signal?.aborted) {
				return aborted;
			}
			const headers = {
				...(answer.contentType !== undefined ? { contentType: answer.contentType } : {}),
				...(answer.retryAfter !== undefined ? { retryAfter: answer.retryAfter } : {}),
			};
			const body = answer.body ?? new Uint8Array();
			if (body.byteLength > policy.maxResponseBytes) {
				return {
					outcome: 'oversized',
					statusCode: answer.status,
					headers,
					reason: 'response exceeded the configured byte limit',
				};
			}
			return { outcome: 'success', statusCode: answer.status, headers, bytes: body };
		} finally {
			inFlight.set(host, (inFlight.get(host) ?? 1) - 1);
		}
	};
	return { fetchBytes, requests, maxInFlight, inFlight };
}

/**
 * Wraps actions so a test knows when a database call is in flight. With real
 * Postgres the clock must not move while a query runs, or a lease could
 * expire inside it; `runClockWhileIdle` waits for `idle()` before each timer.
 */
export function trackActionsInFlight(actions: KgIpfsResolveActions): {
	actions: KgIpfsResolveActions;
	idle: () => boolean;
} {
	let pending = 0;
	const wrapped = Object.fromEntries(
		Object.entries(actions).map(([name, action]) => [
			name,
			async (...args: unknown[]) => {
				pending += 1;
				try {
					return await (action as (...a: unknown[]) => Promise<unknown>)(...args);
				} finally {
					pending -= 1;
				}
			},
		])
	) as KgIpfsResolveActions;
	return { actions: wrapped, idle: () => pending === 0 };
}

/**
 * Like `ManualIpfsResolverClock.runUntilSettled`, but tolerates real I/O: it
 * fires the next timer only when `idle()` holds after promise callbacks have
 * run, and otherwise waits a real millisecond. Stops at `untilMs` when given
 * (the promise may still be pending then) and throws past `limitMs`.
 */
export async function runClockWhileIdle<T>(
	clock: ManualIpfsResolverClock,
	promise: Promise<T>,
	options: { idle?: () => boolean; untilMs?: number; limitMs?: number } = {}
): Promise<{ settled: true; value: T } | { settled: false }> {
	const idle = options.idle ?? (() => true);
	const limit = clock.now() + (options.limitMs ?? 7 * 24 * 3_600_000);
	let outcome: { settled: true; value: T } | { error: unknown } | undefined;
	promise.then(
		(value) => {
			outcome = { settled: true, value };
		},
		(error: unknown) => {
			outcome = { error };
		}
	);
	let idleRounds = 0;
	let stuckSince: number | undefined;
	for (;;) {
		await new Promise<void>((resolve) => setImmediate(resolve));
		if (outcome) {
			if ('error' in outcome) {
				throw outcome.error;
			}
			return outcome;
		}
		if (!idle()) {
			idleRounds = 0;
			await new Promise<void>((resolve) => setTimeout(resolve, 1));
			continue;
		}
		if (++idleRounds < 4) {
			continue;
		}
		idleRounds = 0;
		const next = clock.nextTimerAt();
		if (options.untilMs !== undefined && (next === undefined || next > options.untilMs)) {
			await clock.advanceTo(Math.max(clock.now(), options.untilMs));
			return { settled: false };
		}
		if (next === undefined) {
			// Real I/O outside the tracked actions (a parse, a stage action).
			stuckSince ??= Date.now();
			if (Date.now() - stuckSince > 30_000) {
				throw new Error('runClockWhileIdle: promise pending with no timer for 30 s');
			}
			await new Promise<void>((resolve) => setTimeout(resolve, 1));
			continue;
		}
		stuckSince = undefined;
		if (next > limit) {
			throw new Error('runClockWhileIdle: limit reached before the promise settled');
		}
		await clock.advanceTo(next);
	}
}
