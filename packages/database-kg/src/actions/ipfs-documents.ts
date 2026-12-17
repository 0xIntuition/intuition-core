import { type SQL, sql } from 'drizzle-orm';

import {
	IPFS_DOCUMENT_CODECS,
	type IpfsDocumentCodec,
	type IpfsDocumentRow,
	type IpfsDocumentStatus,
	ipfsDocuments,
} from '../schema';
import { invalidInput } from './errors';
import type { KgActionDb } from './types';

/**
 * Actions over `kg.ipfs_documents`, the content-addressed cache of verified
 * IPFS blocks.
 *
 * Every action takes the caller's `now`, so the resolve loop and its tests
 * own the clock. A claim gives each selected row one ownership token and an
 * expiry. Renewal and every result write (resolved, counted, deferred,
 * released) match on `cid`, `claim_token` and `claim_expires_at > now`, and
 * every result write clears both claim columns. A result write that matches
 * no row changes nothing and reports `stale: true`. No action clears a claim
 * without that guard.
 */

export type { IpfsDocumentCodec, IpfsDocumentRow, IpfsDocumentStatus };

/** CID-specific outcomes that count an attempt. */
export const IPFS_COUNTED_OUTCOMES = [
	'hash_mismatch',
	'oversized',
	'not_found',
	'no_raw_support',
] as const;
export type IpfsCountedOutcome = (typeof IPFS_COUNTED_OUTCOMES)[number];

/** Every value `last_outcome` can hold. */
export type IpfsDocumentOutcome = IpfsCountedOutcome | 'cache_corrupt';

/** The counted attempt that makes a row `unavailable`. */
export const IPFS_MAX_COUNTED_ATTEMPTS = 8;
/** Upper bound of one claim; the resolve loop's batch size never exceeds it. */
export const IPFS_MAX_CLAIM_BATCH = 1000;

export type IpfsClaimedDocument = {
	cid: string;
	codec: IpfsDocumentCodec;
	attempts: number;
	deferrals: number;
	nextAttemptAt: Date;
};

export type IpfsDocumentClaim = {
	/** One UUID per claim call; every later write for these rows must pass it. */
	token: string;
	expiresAt: Date;
	rows: IpfsClaimedDocument[];
};

/** A guarded write either landed or found the claim gone (expired or taken). */
export type IpfsGuardedWrite = { stale: false } | { stale: true };

export type IpfsCountedWrite =
	| { stale: false; status: 'pending' | 'unavailable'; attempts: number }
	| { stale: true };

export type IpfsDeferredWrite = { stale: false; deferrals: number } | { stale: true };

export type IpfsDocumentCounts = {
	pending: number;
	resolved: number;
	unavailable: number;
	/** Pending, `next_attempt_at <= now`, no live claim. */
	due: number;
	/** Pending rows with `deferrals > 0`. */
	deferred: number;
};

// ---------------------------------------------------------------------------
// Reads and the pending insert
// ---------------------------------------------------------------------------

/** Read one cache row by canonical CID, or `null`. `block` is a `Uint8Array`. */
export async function getIpfsDocument(
	db: KgActionDb,
	input: { cid: string }
): Promise<IpfsDocumentRow | null> {
	assertCid(input.cid);
	const [row] = await db
		.select()
		.from(ipfsDocuments)
		.where(sql`${ipfsDocuments.cid} = ${input.cid}`)
		.limit(1);
	return row ?? null;
}

/**
 * Insert a `pending` row for a CID the cache has not seen. A row that already
 * exists, in any state, is left untouched. Pass the parse completion's
 * transaction as `db` so the row commits with the completion.
 */
export async function insertPendingIpfsDocument(
	db: KgActionDb,
	input: { cid: string; codec: IpfsDocumentCodec; now: Date }
): Promise<{ inserted: boolean }> {
	assertCid(input.cid);
	assertCodec(input.codec);
	assertDate(input.now, 'now');
	const rows = await db
		.insert(ipfsDocuments)
		.values({
			cid: input.cid,
			codec: input.codec,
			status: 'pending',
			nextAttemptAt: input.now,
			createdAt: input.now,
			updatedAt: input.now,
		})
		.onConflictDoNothing({ target: ipfsDocuments.cid })
		.returning({ cid: ipfsDocuments.cid });
	return { inserted: rows.length > 0 };
}

// ---------------------------------------------------------------------------
// Claim and renewal
// ---------------------------------------------------------------------------

/**
 * Claim up to `batchSize` due rows: `pending`, `next_attempt_at <= now` and
 * no live claim, ordered by `deferrals`, `next_attempt_at`, `cid`, skipping
 * rows another transaction has locked. An expired claim is claimable at
 * once. `candidateCids`, when given, restricts the claim to those CIDs (slice
 * mode); an empty list claims nothing. The claim does not move
 * `next_attempt_at`.
 */
export async function claimDueIpfsDocuments(
	db: KgActionDb,
	input: {
		now: Date;
		leaseMs: number;
		batchSize: number;
		candidateCids?: readonly string[];
	}
): Promise<IpfsDocumentClaim> {
	assertDate(input.now, 'now');
	assertLease(input.leaseMs);
	assertIntegerInRange(input.batchSize, 1, IPFS_MAX_CLAIM_BATCH, 'batchSize');
	const token = crypto.randomUUID();
	const expiresAt = new Date(input.now.getTime() + input.leaseMs);

	if (input.candidateCids && input.candidateCids.length === 0) {
		return { token, expiresAt, rows: [] };
	}
	const candidateFilter = input.candidateCids
		? sql`AND cid = ANY (${textArray(input.candidateCids)})`
		: sql``;

	const rows = await db.execute<{
		cid: string;
		codec: IpfsDocumentCodec;
		attempts: number;
		deferrals: number;
		/** ISO 8601 text: raw statements return timestamps unparsed. */
		next_attempt_at: string;
	}>(sql`
		UPDATE kg.ipfs_documents d
		   SET claim_token = ${token}::uuid,
		       claim_expires_at = ${ts(expiresAt)},
		       updated_at = ${ts(input.now)}
		 WHERE d.cid IN (
		   SELECT cid FROM kg.ipfs_documents
		    WHERE status = 'pending'
		      AND next_attempt_at <= ${ts(input.now)}
		      AND (claim_expires_at IS NULL OR claim_expires_at <= ${ts(input.now)})
		      ${candidateFilter}
		    ORDER BY deferrals, next_attempt_at, cid
		    LIMIT ${input.batchSize}
		    FOR UPDATE SKIP LOCKED)
		RETURNING d.cid, d.codec, d.attempts, d.deferrals,
		          to_json(d.next_attempt_at)#>>'{}' AS next_attempt_at`);

	return {
		token,
		expiresAt,
		rows: [...rows]
			.map((row) => ({
				cid: row.cid,
				codec: row.codec,
				attempts: Number(row.attempts),
				deferrals: Number(row.deferrals),
				nextAttemptAt: new Date(row.next_attempt_at),
			}))
			.sort(compareClaimOrder),
	};
}

/**
 * Extend the live claims this token still holds to `now + leaseMs`. Returns
 * the CIDs renewed; a CID missing from the result is no longer owned, and
 * its owner must stop working on it.
 */
export async function renewIpfsDocumentClaims(
	db: KgActionDb,
	input: { token: string; cids: readonly string[]; now: Date; leaseMs: number }
): Promise<{ renewed: string[]; expiresAt: Date }> {
	assertDate(input.now, 'now');
	assertLease(input.leaseMs);
	const expiresAt = new Date(input.now.getTime() + input.leaseMs);
	if (input.cids.length === 0) {
		return { renewed: [], expiresAt };
	}
	const rows = await db.execute<{ cid: string }>(sql`
		UPDATE kg.ipfs_documents
		   SET claim_expires_at = ${ts(expiresAt)}
		 WHERE claim_token = ${input.token}::uuid
		   AND cid = ANY (${textArray(input.cids)})
		   AND claim_expires_at > ${ts(input.now)}
		RETURNING cid`);
	return { renewed: [...rows].map((row) => row.cid).sort(), expiresAt };
}

// ---------------------------------------------------------------------------
// Guarded result writes
// ---------------------------------------------------------------------------

/**
 * Release live claims with no other change, for rows the owner will not
 * finish (shutdown, or no gateway was asked). A claim that has already
 * expired does not match: it keeps its token until the next claim overwrites
 * it. Returns the CIDs released.
 */
export async function releaseIpfsDocumentClaims(
	db: KgActionDb,
	input: { token: string; cids: readonly string[]; now: Date }
): Promise<{ released: string[] }> {
	assertDate(input.now, 'now');
	if (input.cids.length === 0) {
		return { released: [] };
	}
	const rows = await db.execute<{ cid: string }>(sql`
		UPDATE kg.ipfs_documents
		   SET claim_token = NULL, claim_expires_at = NULL, updated_at = ${ts(input.now)}
		 WHERE cid = ANY (${textArray(input.cids)})
		   AND claim_token = ${input.token}::uuid
		   AND claim_expires_at > ${ts(input.now)}
		RETURNING cid`);
	return { released: [...rows].map((row) => row.cid).sort() };
}

/**
 * Store a verified block and mark the row `resolved`. The caller has already
 * checked the block's sha2-256 against the CID. `sourceGateway` is the host
 * that served it, never a URL. `attempts`, `deferrals` and `last_outcome`
 * keep their values as a record of how the row got here.
 */
export async function storeResolvedIpfsDocument(
	db: KgActionDb,
	input: {
		cid: string;
		token: string;
		now: Date;
		block: Uint8Array;
		sourceGateway: string;
	}
): Promise<IpfsGuardedWrite> {
	assertDate(input.now, 'now');
	assertGatewayHost(input.sourceGateway);
	if (!(input.block instanceof Uint8Array)) {
		throw invalidInput('block must be a Uint8Array.');
	}
	const block = Buffer.from(input.block.buffer, input.block.byteOffset, input.block.byteLength);
	return guardedWrite(
		db,
		input,
		sql`status = 'resolved',
		    block = ${block},
		    byte_length = ${block.byteLength},
		    source_gateway = ${input.sourceGateway},
		    fetched_at = ${ts(input.now)},`
	);
}

/**
 * Record an attempt on which every gateway gave a CID-specific answer:
 * `attempts + 1`, `deferrals = 0`, `last_outcome = outcome` and
 * `next_attempt_at = now + min(24 h, 5 min × 2^(attempts − 1))` on the new
 * `attempts`. The attempt that reaches {@link IPFS_MAX_COUNTED_ATTEMPTS}
 * also sets the row `unavailable`, in the same statement.
 */
export async function recordCountedIpfsAttempt(
	db: KgActionDb,
	input: { cid: string; token: string; now: Date; outcome: IpfsCountedOutcome }
): Promise<IpfsCountedWrite> {
	assertDate(input.now, 'now');
	if (!(IPFS_COUNTED_OUTCOMES as readonly string[]).includes(input.outcome)) {
		throw invalidInput(`outcome must be one of ${IPFS_COUNTED_OUTCOMES.join(', ')}.`);
	}
	const rows = await guardedUpdate<{ status: 'pending' | 'unavailable'; attempts: number }>(
		db,
		input,
		sql`attempts = attempts + 1,
		    deferrals = 0,
		    last_outcome = ${input.outcome},
		    next_attempt_at = ${ts(input.now)}
		      + least(interval '24 hours', interval '5 minutes' * power(2, least(attempts, 20))),
		    status = CASE WHEN attempts + 1 >= ${IPFS_MAX_COUNTED_ATTEMPTS}
		                  THEN 'unavailable' ELSE 'pending' END,`,
		sql`status, attempts`
	);
	const [row] = rows;
	if (!row) {
		return { stale: true };
	}
	return { stale: false, status: row.status, attempts: Number(row.attempts) };
}

/**
 * Record an attempt that sent at least one request but was not settled by
 * the pool: `deferrals + 1` and
 * `next_attempt_at = now + min(6 h, 30 s × 2^(deferrals − 1))` on the new
 * `deferrals`. `attempts` and `last_outcome` are unchanged.
 */
export async function recordDeferredIpfsAttempt(
	db: KgActionDb,
	input: { cid: string; token: string; now: Date }
): Promise<IpfsDeferredWrite> {
	assertDate(input.now, 'now');
	const rows = await guardedUpdate<{ deferrals: number }>(
		db,
		input,
		sql`deferrals = deferrals + 1,
		    next_attempt_at = ${ts(input.now)}
		      + least(interval '6 hours', interval '30 seconds' * power(2, least(deferrals, 20))),`,
		sql`deferrals`
	);
	const [row] = rows;
	return row ? { stale: false, deferrals: Number(row.deferrals) } : { stale: true };
}

// ---------------------------------------------------------------------------
// Resets
// ---------------------------------------------------------------------------

/**
 * Return a `resolved` row whose block no longer matches its CID to the
 * queue: `pending`, block and fetch provenance cleared, `attempts = 0`,
 * `deferrals = 0`, `next_attempt_at = now`, `last_outcome = 'cache_corrupt'`.
 * Matches only a row that is still `resolved`.
 */
export async function resetCorruptIpfsDocument(
	db: KgActionDb,
	input: { cid: string; now: Date }
): Promise<{ reset: boolean }> {
	assertCid(input.cid);
	assertDate(input.now, 'now');
	const rows = await db.execute<{ cid: string }>(sql`
		UPDATE kg.ipfs_documents
		   SET status = 'pending',
		       block = NULL,
		       byte_length = NULL,
		       source_gateway = NULL,
		       fetched_at = NULL,
		       attempts = 0,
		       deferrals = 0,
		       next_attempt_at = ${ts(input.now)},
		       last_outcome = 'cache_corrupt',
		       updated_at = ${ts(input.now)}
		 WHERE cid = ${input.cid} AND status = 'resolved'
		RETURNING cid`);
	return { reset: rows.length > 0 };
}

/**
 * Operator retry of every `unavailable` row: `pending`, `attempts = 0`,
 * `deferrals = 0`, `next_attempt_at = now`. `last_outcome` is kept for
 * diagnosis. An unavailable row never has a claim.
 */
export async function resetUnavailableIpfsDocuments(
	db: KgActionDb,
	input: { now: Date }
): Promise<{ reset: number }> {
	assertDate(input.now, 'now');
	const rows = await db.execute<{ cid: string }>(sql`
		UPDATE kg.ipfs_documents
		   SET status = 'pending',
		       attempts = 0,
		       deferrals = 0,
		       next_attempt_at = ${ts(input.now)},
		       updated_at = ${ts(input.now)}
		 WHERE status = 'unavailable'
		RETURNING cid`);
	return { reset: rows.length };
}

/**
 * Operator retry of deferred rows: `deferrals = 0` and `next_attempt_at = now`
 * on every `pending` row with `deferrals > 0` and no live claim. Every other
 * column, including an expired claim, is left as it is.
 */
export async function resetDeferredIpfsDocuments(
	db: KgActionDb,
	input: { now: Date }
): Promise<{ reset: number }> {
	assertDate(input.now, 'now');
	const rows = await db.execute<{ cid: string }>(sql`
		UPDATE kg.ipfs_documents
		   SET deferrals = 0,
		       next_attempt_at = ${ts(input.now)},
		       updated_at = ${ts(input.now)}
		 WHERE status = 'pending'
		   AND deferrals > 0
		   AND (claim_expires_at IS NULL OR claim_expires_at <= ${ts(input.now)})
		RETURNING cid`);
	return { reset: rows.length };
}

// ---------------------------------------------------------------------------
// Counts and reads for the resolve loop and operator commands
// ---------------------------------------------------------------------------

/** Row counts by status, plus the due and deferred counts of the report. */
export async function countIpfsDocuments(
	db: KgActionDb,
	input: { now: Date }
): Promise<IpfsDocumentCounts> {
	assertDate(input.now, 'now');
	const [row] = await db.execute<Record<keyof IpfsDocumentCounts, number | string>>(sql`
		SELECT count(*) FILTER (WHERE status = 'pending')::int     AS pending,
		       count(*) FILTER (WHERE status = 'resolved')::int    AS resolved,
		       count(*) FILTER (WHERE status = 'unavailable')::int AS unavailable,
		       count(*) FILTER (
		         WHERE status = 'pending'
		           AND next_attempt_at <= ${ts(input.now)}
		           AND (claim_expires_at IS NULL OR claim_expires_at <= ${ts(input.now)}))::int AS due,
		       count(*) FILTER (WHERE status = 'pending' AND deferrals > 0)::int AS deferred
		  FROM kg.ipfs_documents`);
	return {
		pending: Number(row?.pending ?? 0),
		resolved: Number(row?.resolved ?? 0),
		unavailable: Number(row?.unavailable ?? 0),
		due: Number(row?.due ?? 0),
		deferred: Number(row?.deferred ?? 0),
	};
}

/** The subset of `cids` whose cache row is `resolved`, sorted. */
export async function listResolvedIpfsDocumentCids(
	db: KgActionDb,
	input: { cids: readonly string[] }
): Promise<string[]> {
	if (input.cids.length === 0) {
		return [];
	}
	const rows = await db.execute<{ cid: string }>(sql`
		SELECT cid FROM kg.ipfs_documents
		 WHERE cid = ANY (${textArray(input.cids)}) AND status = 'resolved'
		 ORDER BY cid`);
	return [...rows].map((row) => row.cid);
}

export type IpfsRequeueCandidate = {
	nodeId: string;
	/** The cache row's status, which differs from the node's recorded `ipfs.status`. */
	documentStatus: 'resolved' | 'unavailable';
};

/**
 * Completed `ipfs_uri` nodes whose parse result records `pending` or
 * `unavailable` while their cache row has settled to `resolved` or
 * `unavailable`, and differs from what the node recorded. `cids`, when
 * given, keeps only nodes whose canonical CID is in it (slice mode).
 */
export async function listIpfsRequeueCandidates(
	db: KgActionDb,
	input: { limit: number; cids?: readonly string[] | null }
): Promise<IpfsRequeueCandidate[]> {
	assertIntegerInRange(input.limit, 1, 4 * IPFS_MAX_CLAIM_BATCH, 'limit');
	const cidFilter = input.cids
		? sql`AND n.parse_result->'identifiers'->>'cid' = ANY (${textArray(input.cids)})`
		: sql``;
	const rows = await db.execute<{ id: string; status: 'resolved' | 'unavailable' }>(sql`
		SELECT n.id, d.status
		  FROM kg.nodes n
		  JOIN kg.ipfs_documents d
		    ON d.cid = n.parse_result->'identifiers'->>'cid'
		 WHERE n.parse_status = 'completed'
		   AND n.raw_type = 'ipfs_uri'
		   AND n.parse_result->'ipfs'->>'status' IN ('pending', 'unavailable')
		   AND d.status IN ('resolved', 'unavailable')
		   AND d.status <> n.parse_result->'ipfs'->>'status'
		   ${cidFilter}
		 LIMIT ${input.limit}`);
	return [...rows].map((row) => ({ nodeId: row.id, documentStatus: row.status }));
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

async function guardedWrite(
	db: KgActionDb,
	input: { cid: string; token: string; now: Date },
	set: SQL
): Promise<IpfsGuardedWrite> {
	const rows = await guardedUpdate<{ cid: string }>(db, input, set, sql`cid`);
	return rows.length > 0 ? { stale: false } : { stale: true };
}

/**
 * The guard every result write carries: match `cid`, the claim's token
 * and an unexpired claim, clear both claim columns and stamp `updated_at`.
 * `set` ends with a comma; the guard appends the claim columns.
 */
async function guardedUpdate<T extends Record<string, unknown>>(
	db: KgActionDb,
	input: { cid: string; token: string; now: Date },
	set: SQL,
	returning: SQL
): Promise<T[]> {
	assertCid(input.cid);
	assertToken(input.token);
	const rows = await db.execute<T>(sql`
		UPDATE kg.ipfs_documents
		   SET ${set}
		       claim_token = NULL,
		       claim_expires_at = NULL,
		       updated_at = ${ts(input.now)}
		 WHERE cid = ${input.cid}
		   AND claim_token = ${input.token}::uuid
		   AND claim_expires_at > ${ts(input.now)}
		RETURNING ${returning}`);
	return [...rows] as T[];
}

/**
 * A timestamp parameter. postgres-js cannot bind a raw `Date` without a
 * prepared statement, so it is sent as ISO text and cast.
 */
function ts(value: Date): SQL {
	return sql`${value.toISOString()}::timestamptz`;
}

/** One bound `text[]` parameter, not a parenthesized list of parameters. */
function textArray(values: readonly string[]): SQL {
	return sql`${sql.param([...values])}::text[]`;
}

function compareClaimOrder(a: IpfsClaimedDocument, b: IpfsClaimedDocument): number {
	return (
		a.deferrals - b.deferrals ||
		a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime() ||
		(a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : 0)
	);
}

function assertCid(cid: string): void {
	if (typeof cid !== 'string' || !/^[A-Za-z0-9]+$/.test(cid)) {
		throw invalidInput('cid must be a canonical CID string.');
	}
}

function assertCodec(codec: string): void {
	if (!(IPFS_DOCUMENT_CODECS as readonly string[]).includes(codec)) {
		throw invalidInput(`codec must be one of ${IPFS_DOCUMENT_CODECS.join(', ')}.`);
	}
}

function assertToken(token: string): void {
	if (
		typeof token !== 'string' ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token)
	) {
		throw invalidInput('token must be a claim token.');
	}
}

/** A bare host with an optional port: no scheme, path, query or userinfo. */
function assertGatewayHost(host: string): void {
	if (typeof host !== 'string' || !/^[A-Za-z0-9.-]+(:[0-9]{1,5})?$/.test(host)) {
		throw invalidInput('sourceGateway must be a host, not a URL.');
	}
}

function assertDate(value: Date, label: string): void {
	if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
		throw invalidInput(`${label} must be a valid Date.`);
	}
}

function assertLease(leaseMs: number): void {
	assertIntegerInRange(leaseMs, 1000, Number.MAX_SAFE_INTEGER, 'leaseMs');
}

function assertIntegerInRange(value: number, min: number, max: number, label: string): void {
	if (!Number.isInteger(value) || value < min || value > max) {
		throw invalidInput(`${label} must be an integer from ${min} to ${max}.`);
	}
}
