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
export type PredicateRefinementCursor = { afterId: string | null; throughId: string | null };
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
function isPredicateRefinementTimeout(error: unknown): boolean {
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
