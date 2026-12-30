import { sql } from 'drizzle-orm';

import { BASELINE_PREDICATES } from '../seeds/predicates';
import { invalidInput } from './errors';
import { inKgTransaction, type KgActionDb } from './types';

/**
 * Refinement of lazily created predicates.
 *
 * The projection creates a predicate row with `label = slug = id` the first
 * time an atom is used as a predicate. When that atom has a name, the row is
 * given the name as its label and a slug ending in the first 16 hex
 * characters of the id. Only lazy rows qualify, never a baseline predicate,
 * and nothing in Core reverses a refinement.
 */

/** Rows refined per call at most. */
export const PREDICATE_REFINEMENT_BATCH = 200;
/** Longest label written. */
export const PREDICATE_LABEL_MAX_LENGTH = 200;

/** Ids of the seeded baseline predicates, which are never refined. */
export const BASELINE_PREDICATE_IDS: readonly string[] = BASELINE_PREDICATES.map((p) => p.id);

/** A bounded sweep uses constant process-local state; restart safely starts a new sweep. */
export type PredicateRefinementCursor = {
	/** Last handled eligible id; used for same-tick circular discovery. */
	afterId: string | null;
	/** Independent fallback sweep state; never reset by an eligible selector timeout. */
	throughId: string | null;
	fallbackAfterId?: string | null;
};
export type PredicateRefinementCandidate = { id: string; name: string };

// ECMAScript WhiteSpace + LineTerminator code points, exactly String.trim().
// PostgreSQL's default btrim handles only U+0020; POSIX [:space:] is also different.
const PREDICATE_NAME_TRIM_CHARACTERS =
	'\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

/**
 * Prompt eligible discovery, independent of raw position, version and promotion
 * writer. A small lazy lookahead chooses sparse-predicate or sparse-name discovery.
 * The scalar indexed predicate probe prevents an unnamed raw predicate
 * prefix from forcing one node lookup per predicate. This filtered selector can
 * still scan broadly; workers opt into a strict server deadline and fall back.
 * Default array/trimmed-name contract is retained for existing action callers.
 */
export async function listPredicateRefinementCandidates(
	db: KgActionDb,
	input: {
		limit?: number;
		baselineIds?: readonly string[];
		afterId?: string | null;
		beforeId?: string | null;
		timeoutMs?: number;
		signal?: AbortSignal;
		onProbeTimeout?: () => void;
	} = {}
): Promise<PredicateRefinementCandidate[]> {
	const limit = input.limit ?? PREDICATE_REFINEMENT_BATCH;
	if (!Number.isInteger(limit) || limit < 1 || limit > PREDICATE_REFINEMENT_BATCH) {
		throw invalidInput(`limit must be an integer from 1 to ${PREDICATE_REFINEMENT_BATCH}.`);
	}
	assertTimeout(input.timeoutMs);
	const baselineIds = [...(input.baselineIds ?? BASELINE_PREDICATE_IDS)];
	const predicatesFirst = (tx: KgActionDb) =>
		tx.execute<{ id: string; name: string }>(sql`
		SELECT p.id, n.name FROM kg.predicates p
		JOIN LATERAL (
			SELECT n.data_resolved->>'name' AS name FROM kg.nodes n
			WHERE n.id = p.id AND jsonb_typeof(n.data_resolved->'name') = 'string'
			  AND btrim(n.data_resolved->>'name', ${PREDICATE_NAME_TRIM_CHARACTERS}) <> '' OFFSET 0
		) n ON true
		WHERE p.label = p.id AND p.slug = p.id
		  AND p.id > coalesce(${input.afterId ?? null}::text, '')
		  AND (${input.beforeId ?? null}::text IS NULL OR p.id <= ${input.beforeId ?? null}::text)
		  AND p.id <> ALL (${sql.param(baselineIds)}::text[])
		ORDER BY p.id LIMIT ${limit}`);
	const adaptive = (tx: KgActionDb) =>
		tx.execute<{ id: string; name: string }>(sql`
		WITH lazy AS MATERIALIZED (
			SELECT p.id FROM kg.predicates p
			WHERE p.label = p.id AND p.slug = p.id
			  AND p.id > coalesce(${input.afterId ?? null}::text, '')
			  AND (${input.beforeId ?? null}::text IS NULL OR p.id <= ${input.beforeId ?? null}::text)
			  AND p.id <> ALL (${sql.param(baselineIds)}::text[])
			LIMIT ${PREDICATE_REFINEMENT_BATCH + 1}
		), size AS MATERIALIZED (SELECT count(*) AS count FROM lazy),
		small AS MATERIALIZED (
			SELECT l.id, (SELECT CASE WHEN jsonb_typeof(n.data_resolved->'name') = 'string'
				AND btrim(n.data_resolved->>'name', ${PREDICATE_NAME_TRIM_CHARACTERS}) <> ''
				THEN n.data_resolved->>'name' END FROM kg.nodes n WHERE n.id = l.id) AS name
			FROM lazy l WHERE (SELECT count FROM size) <= ${PREDICATE_REFINEMENT_BATCH}
		), eligible AS (
			SELECT id, name FROM small WHERE name IS NOT NULL
			UNION ALL
			(SELECT n.id, n.data_resolved->>'name' AS name FROM kg.nodes n
			 WHERE (SELECT count FROM size) > ${PREDICATE_REFINEMENT_BATCH}
			   AND n.id > coalesce(${input.afterId ?? null}::text, '')
			   AND (${input.beforeId ?? null}::text IS NULL OR n.id <= ${input.beforeId ?? null}::text)
			   AND n.id <> ALL (${sql.param(baselineIds)}::text[])
			   AND jsonb_typeof(n.data_resolved->'name') = 'string'
			   AND btrim(n.data_resolved->>'name', ${PREDICATE_NAME_TRIM_CHARACTERS}) <> ''
			   AND (SELECT p.label = p.id AND p.slug = p.id FROM kg.predicates p WHERE p.id = n.id) IS TRUE
			 ORDER BY n.id LIMIT ${limit})
		)
		SELECT id, name FROM eligible ORDER BY id LIMIT ${limit}`);
	// Do not plan the adaptive/JIT branch for an ordinary small registry.
	// All probes share the caller's SQL allowance, with independent savepoints:
	// 25ms predicate-first, up to 500ms adaptive, then any remainder as retry.
	let rows: { id: string; name: string }[] = [];
	if (input.timeoutMs === undefined) rows = [...(await predicatesFirst(db))];
	else {
		let remaining = input.timeoutMs;
		const short = Math.min(25, remaining);
		remaining -= short;
		const middle = Math.min(500, remaining);
		remaining -= middle;
		const probes = [
			{ budget: short, query: predicatesFirst },
			{ budget: middle, query: adaptive },
			{ budget: remaining, query: predicatesFirst },
		].filter((probe) => probe.budget > 0);
		for (const [index, probe] of probes.entries()) {
			try {
				rows = [
					...(await inKgTransaction(db, (tx) =>
						withPredicateTimeout(tx, probe.budget, probe.query)
					)),
				];
				break;
			} catch (error) {
				if (!isPredicateRefinementTimeout(error)) throw error;
				input.onProbeTimeout?.();
				if (input.signal?.aborted) return [];
				if (index === probes.length - 1) throw error;
			}
		}
	}
	return [...rows].map((row) => ({ id: row.id, name: row.name.trim() }));
}
export type PredicateRefinementPage = {
	/** Every examined predicate, including unnamed, seeded and edited rows. */
	rows: { id: string; name: string | null }[];
	/** Maximum id captured at sweep start, unaffected by later high-id inserts. */
	throughId: string | null;
};
export type PredicateRefinementOutcome = 'refined' | 'unchanged' | 'slug_conflict' | 'deferred';

/**
 * Page raw predicates BEFORE eligibility filtering. Both bounds use predicates_pkey;
 * each eligible page row uses one nodes_pkey probe. A filtered join plus LIMIT can
 * scan the whole database, even on empty ticks. Names are trimmed only in JS.
 */
export async function listPredicateRefinementPage(
	db: KgActionDb,
	input: Partial<PredicateRefinementCursor> & {
		limit?: number;
		baselineIds?: readonly string[];
		timeoutMs?: number;
	} = {}
): Promise<PredicateRefinementPage> {
	const limit = input.limit ?? PREDICATE_REFINEMENT_BATCH;
	if (!Number.isInteger(limit) || limit < 1 || limit > PREDICATE_REFINEMENT_BATCH) {
		throw invalidInput(`limit must be an integer from 1 to ${PREDICATE_REFINEMENT_BATCH}.`);
	}
	assertTimeout(input.timeoutMs);
	const baselineIds = [...(input.baselineIds ?? BASELINE_PREDICATE_IDS)];
	const select = (tx: KgActionDb) =>
		tx.execute<{
			id: string | null;
			name: string | null;
			through_id: string | null;
		}>(sql`
		WITH bounds AS MATERIALIZED (
			SELECT coalesce(${input.throughId ?? null}::text,
				(SELECT id FROM kg.predicates ORDER BY id DESC LIMIT 1)) AS through_id
		), page AS MATERIALIZED (
			SELECT p.id, (p.label = p.id AND p.slug = p.id) AS lazy
			  FROM kg.predicates p
			 WHERE p.id > coalesce(${input.afterId ?? null}::text, '')
			   AND p.id <= (SELECT through_id FROM bounds)
			 ORDER BY p.id LIMIT ${limit}
		)
		SELECT p.id, b.through_id,
			CASE WHEN p.lazy AND p.id <> ALL (${sql.param(baselineIds)}::text[]) THEN
				(SELECT CASE WHEN jsonb_typeof(n.data_resolved->'name') = 'string'
					THEN n.data_resolved->>'name' END
				 FROM kg.nodes n WHERE n.id = p.id)
			END AS name
		FROM bounds b LEFT JOIN page p ON true ORDER BY p.id`);
	const rows =
		input.timeoutMs === undefined
			? await select(db)
			: await inKgTransaction(db, (tx) => withPredicateTimeout(tx, input.timeoutMs, select));
	return {
		rows: rows.flatMap((row) => (row.id === null ? [] : [{ id: row.id, name: row.name }])),
		throughId: rows[0]?.through_id ?? null,
	};
}

/**
 * Write a refined `label` and `slug` to one lazy row. The write is guarded by
 * `label = id AND slug = id`, so a row already refined or edited by hand is
 * `unchanged`. A slug already taken leaves the row as it was and reports
 * `slug_conflict`. Only `label`, `slug` and `updated_at` change.
 *
 * The slug must end in `-` and the first 16 hex characters of the id, which
 * reduces collisions and keeps it apart from every baseline slug. The unique
 * constraint remains authoritative when prefixes or manual slugs collide.
 */
export async function refinePredicateLabel(
	db: KgActionDb,
	input: { id: string; label: string; slug: string; timeoutMs?: number }
): Promise<{ outcome: PredicateRefinementOutcome }> {
	assertRefinement(input);
	assertTimeout(input.timeoutMs);
	try {
		// A savepoint inside a caller's transaction, so a slug conflict does not
		// abort it; a transaction of its own otherwise.
		const rows = await inKgTransaction(db, (tx) =>
			withPredicateTimeout(tx, input.timeoutMs, (queryDb) =>
				queryDb.execute<{ id: string }>(sql`
				UPDATE kg.predicates
				   SET label = ${input.label}, slug = ${input.slug}, updated_at = now()
				 WHERE id = ${input.id} AND label = id AND slug = id
				RETURNING id`)
			)
		);
		return { outcome: rows.length > 0 ? 'refined' : 'unchanged' };
	} catch (error) {
		if (input.timeoutMs !== undefined && isPredicateRefinementTimeout(error)) {
			return { outcome: 'deferred' };
		}
		if (isSlugUniqueViolation(error)) {
			return { outcome: 'slug_conflict' };
		}
		throw error;
	}
}

function assertRefinement(input: { id: string; label: string; slug: string }): void {
	if (!/^0x[0-9a-f]{16,}$/.test(input.id)) {
		throw invalidInput('id must be a lowercase 0x atom id.');
	}
	if (BASELINE_PREDICATE_IDS.includes(input.id)) {
		throw invalidInput('A baseline predicate is never refined.');
	}
	if (input.label.trim() === '' || [...input.label].length > PREDICATE_LABEL_MAX_LENGTH) {
		throw invalidInput(
			`label must be non-empty and at most ${PREDICATE_LABEL_MAX_LENGTH} characters.`
		);
	}
	const suffix = input.id.slice(2, 18);
	if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(input.slug) || !input.slug.endsWith(`-${suffix}`)) {
		throw invalidInput('slug must be lowercase words joined by "-" ending in the id suffix.');
	}
}

function isSlugUniqueViolation(error: unknown): boolean {
	for (let current: unknown = error, depth = 0; current && depth < 4; depth += 1) {
		const candidate = current as { code?: unknown; constraint_name?: unknown; cause?: unknown };
		if (candidate.code === '23505') {
			const constraint = candidate.constraint_name;
			return typeof constraint !== 'string' || constraint.includes('slug');
		}
		current = candidate.cause;
	}
	return false;
}

/** Only our transaction-local database deadlines are deferrals; other errors escape. */
export function isPredicateRefinementTimeout(error: unknown): boolean {
	for (let current: unknown = error, depth = 0; current && depth < 4; depth += 1) {
		const candidate = current as { code?: unknown; message?: unknown; cause?: unknown };
		if (
			candidate.code === '55P03' ||
			(candidate.code === '57014' &&
				candidate.message === 'canceling statement due to statement timeout')
		)
			return true;
		current = candidate.cause;
	}
	return false;
}

function assertTimeout(timeoutMs: number | undefined): void {
	if (
		timeoutMs !== undefined &&
		(!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 1000)
	) {
		throw invalidInput('timeoutMs must be an integer from 1 to 1000.');
	}
}

/** Called within a transaction/savepoint; rollback restores settings on errors too. */
async function withPredicateTimeout<T>(
	tx: KgActionDb,
	timeoutMs: number | undefined,
	run: (db: KgActionDb) => Promise<T>
): Promise<T> {
	if (timeoutMs === undefined) return run(tx);
	const [previous] = await tx.execute<{
		lock: string;
		statement: string;
		lock_ms: string;
		statement_ms: string;
	}>(sql`
		SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement,
			extract(epoch FROM current_setting('lock_timeout')::interval) * 1000 AS lock_ms,
			extract(epoch FROM current_setting('statement_timeout')::interval) * 1000 AS statement_ms`);
	if (!previous) throw new Error('Missing PostgreSQL timeout settings.');
	const bounded = (existing: string) => `${Math.min(timeoutMs, Number(existing) || timeoutMs)}ms`;
	await tx.execute(sql`SELECT set_config('lock_timeout', ${bounded(previous.lock_ms)}, true),
		set_config('statement_timeout', ${bounded(previous.statement_ms)}, true)`);
	const result = await run(tx);
	await tx.execute(sql`SELECT set_config('lock_timeout', ${previous.lock}, true),
		set_config('statement_timeout', ${previous.statement}, true)`);
	return result;
}
