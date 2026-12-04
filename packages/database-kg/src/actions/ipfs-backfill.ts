import { type SQL, sql } from 'drizzle-orm';

import { invalidInput } from './errors';
import type { KgActionDb } from './types';

/**
 * Node reads for the IPFS backfill: the stale-parse pages of
 * `kg-requeue-stale-parse`, the forecast page of `kg-resolve-ipfs`, and the
 * slice query and slice snapshot of the slice gate.
 *
 * A parse result without a `revision` is revision 1; a null parse result has
 * none, so it is revision 1 too. The IPFS reference check is code, not SQL:
 * these reads narrow by `data` prefix and the caller applies the check.
 */

const IPFS_DATA_PREFIX = 'ipfs://';

// ---------------------------------------------------------------------------
// Stale-parse selection
// ---------------------------------------------------------------------------

export type StaleParseSelection = {
	/** The current parse revision; nodes below it are stale. */
	revision: number;
	/** Parse kinds to select among completed nodes. `ipfs` also selects the recovery part. */
	kinds: readonly string[];
	/** Keep only nodes whose `data` starts with this text. */
	dataPrefix?: string | null;
};

export type StaleParseRow =
	| {
			id: string;
			/** A completed node below the revision, of a listed kind. */
			part: 'completed';
			kind: string;
			data: string | null;
	  }
	| {
			id: string;
			/**
			 * A failed or skipped node below the revision whose `data` starts with
			 * `ipfs://`. The caller keeps it only if the reference check accepts its
			 * CID; its kind is then `ipfs`.
			 */
			part: 'recovery';
			kind: null;
			data: string;
	  };

/**
 * Rows of the stale selection in id order after `after`, at most `limit`.
 * Completed rows are final. Recovery rows are candidates the caller filters
 * with the reference check, reading on from the last returned id until its
 * page is full or a read returns fewer than `limit` rows.
 */
export async function listStaleParseRows(
	db: KgActionDb,
	input: StaleParseSelection & { after?: string | null; limit: number }
): Promise<StaleParseRow[]> {
	assertSelection(input);
	assertIntegerInRange(input.limit, 1, 10_000, 'limit');
	const after = input.after != null ? sql`AND n.id > ${input.after}` : sql``;
	return readStaleParseRows(db, input, after, sql`LIMIT ${input.limit}`);
}

/**
 * Re-read waiting nodes against the stale selection in one statement and
 * return those that still match, in id order. A recovery node is tested by
 * its parse status and revision only, because its `data` does not change.
 */
export async function rereadStaleParseRows(
	db: KgActionDb,
	input: StaleParseSelection & { ids: readonly string[] }
): Promise<StaleParseRow[]> {
	assertSelection(input);
	if (input.ids.length === 0) {
		return [];
	}
	return readStaleParseRows(db, input, sql`AND n.id = ANY (${textArray(input.ids)})`, sql``);
}

async function readStaleParseRows(
	db: KgActionDb,
	input: StaleParseSelection,
	nodeFilter: SQL,
	limit: SQL
): Promise<StaleParseRow[]> {
	const prefix =
		input.dataPrefix != null && input.dataPrefix !== ''
			? sql`AND starts_with(n.data, ${input.dataPrefix})`
			: sql``;
	const revision = sql`coalesce((n.parse_result->>'revision')::int, 1) < ${input.revision}`;
	const recovery = input.kinds.includes('ipfs')
		? sql`
		  UNION ALL
		  SELECT n.id, 'recovery' AS part, NULL AS kind, n.data
		    FROM kg.nodes n
		   WHERE n.parse_status IN ('failed', 'skipped')
		     AND ${revision}
		     AND starts_with(n.data, ${IPFS_DATA_PREFIX})
		     ${prefix}
		     ${nodeFilter}`
		: sql``;
	const rows = await db.execute<{
		id: string;
		part: 'completed' | 'recovery';
		kind: string | null;
		data: string | null;
	}>(sql`
		SELECT id, part, kind, data FROM (
		  SELECT n.id, 'completed' AS part, n.parse_result->>'kind' AS kind, n.data
		    FROM kg.nodes n
		   WHERE n.parse_status = 'completed'
		     AND ${revision}
		     AND n.parse_result->>'kind' = ANY (${textArray(input.kinds)})
		     ${prefix}
		     ${nodeFilter}
		  ${recovery}
		) stale
		ORDER BY id
		${limit}`);
	return [...rows].map((row) =>
		row.part === 'completed'
			? { id: row.id, part: 'completed', kind: row.kind ?? '', data: row.data }
			: { id: row.id, part: 'recovery', kind: null, data: row.data ?? '' }
	);
}

// ---------------------------------------------------------------------------
// Forecast
// ---------------------------------------------------------------------------

/**
 * One page of nodes whose `data` starts with `ipfs://`, ordered by id after
 * `after`. The forecast applies the reference check to `data` in code.
 */
export async function listIpfsNodeDataPage(
	db: KgActionDb,
	input: { after?: string | null; limit: number }
): Promise<{ id: string; data: string }[]> {
	assertIntegerInRange(input.limit, 1, 10_000, 'limit');
	const afterFilter = input.after != null ? sql`AND id > ${input.after}` : sql``;
	const rows = await db.execute<{ id: string; data: string }>(sql`
		SELECT id, data FROM kg.nodes
		 WHERE data LIKE 'ipfs://%'
		   ${afterFilter}
		 ORDER BY id
		 LIMIT ${input.limit}`);
	return [...rows].map((row) => ({ id: row.id, data: row.data }));
}

// ---------------------------------------------------------------------------
// Slice gate
// ---------------------------------------------------------------------------

export type IpfsSliceBounds = {
	/** The cursor the first slice page started after; `''` means the first node. */
	after: string;
	/** The last node id the last slice page printed. */
	through: string;
	/** The current parse revision. A parse result without one is revision 1. */
	revision: number;
};

export type IpfsSliceQueryResult = {
	unparsed: number;
	failed: number;
	stale: number;
	distinctCids: number;
	cidRows: number;
	resolvedRows: number;
};

/**
 * The runbook's slice query, over nodes with `after < id <= through` whose
 * `data` starts with `ipfs://`. The slice is ready when `unparsed = 0` and
 * `cidRows = distinctCids`.
 */
export async function readIpfsSliceQuery(
	db: KgActionDb,
	input: IpfsSliceBounds
): Promise<IpfsSliceQueryResult> {
	assertSliceBounds(input);
	const [row] = await db.execute<Record<string, number | string>>(sql`
		SELECT count(*) FILTER (
		         WHERE n.parse_status <> 'completed'
		            OR coalesce((n.parse_result->>'revision')::int, 1) < ${input.revision})::int
		                                                                     AS unparsed,
		       count(*) FILTER (WHERE n.parse_status = 'failed')::int        AS failed,
		       count(*) FILTER (
		         WHERE n.parse_status = 'completed'
		           AND coalesce((n.parse_result->>'revision')::int, 1) < ${input.revision})::int
		                                                                     AS stale,
		       count(DISTINCT n.parse_result->'identifiers'->>'cid')
		         FILTER (WHERE n.parse_result->'ipfs'->>'status' <> 'rejected')::int
		                                                                     AS distinct_cids,
		       count(DISTINCT d.cid)
		         FILTER (WHERE n.parse_result->'ipfs'->>'status' <> 'rejected')::int
		                                                                     AS cid_rows,
		       count(DISTINCT d.cid)
		         FILTER (WHERE n.parse_result->'ipfs'->>'status' <> 'rejected'
		                   AND d.status = 'resolved')::int                   AS resolved_rows
		  FROM kg.nodes n
		  LEFT JOIN kg.ipfs_documents d
		         ON d.cid = n.parse_result->'identifiers'->>'cid'
		 WHERE n.id > ${input.after} AND n.id <= ${input.through}
		   AND n.data LIKE 'ipfs://%'`);
	return {
		unparsed: Number(row?.unparsed ?? 0),
		failed: Number(row?.failed ?? 0),
		stale: Number(row?.stale ?? 0),
		distinctCids: Number(row?.distinct_cids ?? 0),
		cidRows: Number(row?.cid_rows ?? 0),
		resolvedRows: Number(row?.resolved_rows ?? 0),
	};
}

export type IpfsSliceSnapshot = {
	unparsed: number;
	sliceCids: number;
	cidRows: number;
	resolvedBefore: number;
	liveClaims: number;
	/** Every slice CID, sorted. */
	cids: string[];
	/** Slice CIDs whose row is due at `now`, sorted. */
	candidates: string[];
};

/**
 * The slice snapshot of `kg-resolve-ipfs`, taken in one statement. Same node
 * range, `unparsed` rule and CID rule as {@link readIpfsSliceQuery}.
 */
export async function readIpfsSliceSnapshot(
	db: KgActionDb,
	input: IpfsSliceBounds & { now: Date }
): Promise<IpfsSliceSnapshot> {
	assertSliceBounds(input);
	assertDate(input.now, 'now');
	const [row] = await db.execute<{
		unparsed: number | string;
		slice_cids: number | string;
		cid_rows: number | string;
		resolved_before: number | string;
		live_claims: number | string;
		cids: string[] | null;
		candidates: string[] | null;
	}>(sql`
		WITH slice_nodes AS (
		  SELECT n.parse_status,
		         coalesce((n.parse_result->>'revision')::int, 1) AS revision,
		         n.parse_result->'ipfs'->>'status'     AS ipfs_status,
		         n.parse_result->'identifiers'->>'cid' AS cid
		    FROM kg.nodes n
		   WHERE n.id > ${input.after} AND n.id <= ${input.through}
		     AND n.data LIKE 'ipfs://%'),
		slice_cids AS (
		  SELECT DISTINCT cid FROM slice_nodes
		   WHERE cid IS NOT NULL AND ipfs_status <> 'rejected')
		SELECT (SELECT count(*) FROM slice_nodes
		         WHERE parse_status <> 'completed'
		            OR revision < ${input.revision})::int                 AS unparsed,
		       count(s.cid)::int                                          AS slice_cids,
		       count(d.cid)::int                                          AS cid_rows,
		       count(*) FILTER (WHERE d.status = 'resolved')::int         AS resolved_before,
		       count(*) FILTER (WHERE d.claim_expires_at > ${ts(input.now)})::int AS live_claims,
		       coalesce(array_agg(s.cid ORDER BY s.cid), '{}')            AS cids,
		       coalesce(array_agg(s.cid ORDER BY s.cid) FILTER (
		         WHERE d.status = 'pending'
		           AND d.next_attempt_at <= ${ts(input.now)}
		           AND (d.claim_expires_at IS NULL OR d.claim_expires_at <= ${ts(input.now)})),
		         '{}')                                                    AS candidates
		  FROM slice_cids s
		  LEFT JOIN kg.ipfs_documents d ON d.cid = s.cid`);
	return {
		unparsed: Number(row?.unparsed ?? 0),
		sliceCids: Number(row?.slice_cids ?? 0),
		cidRows: Number(row?.cid_rows ?? 0),
		resolvedBefore: Number(row?.resolved_before ?? 0),
		liveClaims: Number(row?.live_claims ?? 0),
		cids: [...(row?.cids ?? [])],
		candidates: [...(row?.candidates ?? [])],
	};
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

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

function assertSelection(input: StaleParseSelection): void {
	assertIntegerInRange(input.revision, 1, Number.MAX_SAFE_INTEGER, 'revision');
	if (input.kinds.length === 0 || input.kinds.some((kind) => !/^[a-z_]+$/.test(kind))) {
		throw invalidInput('kinds must be a non-empty list of parse kinds.');
	}
}

function assertSliceBounds(input: IpfsSliceBounds): void {
	if (typeof input.after !== 'string' || typeof input.through !== 'string' || !input.through) {
		throw invalidInput('Slice bounds need an after cursor (or empty) and a through id.');
	}
	assertIntegerInRange(input.revision, 1, Number.MAX_SAFE_INTEGER, 'revision');
}

function assertDate(value: Date, label: string): void {
	if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
		throw invalidInput(`${label} must be a valid Date.`);
	}
}

function assertIntegerInRange(value: number, min: number, max: number, label: string): void {
	if (!Number.isInteger(value) || value < min || value > max) {
		throw invalidInput(`${label} must be an integer from ${min} to ${max}.`);
	}
}
