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

export type PredicateRefinementCandidate = {
	id: string;
	/** The node's `data_resolved.name`, trimmed; never empty. */
	name: string;
};

export type PredicateRefinementOutcome = 'refined' | 'unchanged' | 'slug_conflict';

/**
 * Lazy predicate rows (`label = id` and `slug = id`, not a baseline id) whose
 * node of the same id has a non-empty string `data_resolved.name`, ordered by
 * id.
 */
export async function listPredicateRefinementCandidates(
	db: KgActionDb,
	input: { limit?: number; baselineIds?: readonly string[] } = {}
): Promise<PredicateRefinementCandidate[]> {
	const limit = input.limit ?? PREDICATE_REFINEMENT_BATCH;
	if (!Number.isInteger(limit) || limit < 1 || limit > PREDICATE_REFINEMENT_BATCH) {
		throw invalidInput(`limit must be an integer from 1 to ${PREDICATE_REFINEMENT_BATCH}.`);
	}
	const baselineIds = [...(input.baselineIds ?? BASELINE_PREDICATE_IDS)];
	const rows = await db.execute<{ id: string; name: string }>(sql`
		SELECT p.id, btrim(n.data_resolved->>'name') AS name
		  FROM kg.predicates p
		  JOIN kg.nodes n ON n.id = p.id
		 WHERE p.label = p.id AND p.slug = p.id
		   AND p.id <> ALL (${sql.param(baselineIds)}::text[])
		   AND jsonb_typeof(n.data_resolved->'name') = 'string'
		   AND btrim(n.data_resolved->>'name') <> ''
		 ORDER BY p.id
		 LIMIT ${limit}`);
	return [...rows].map((row) => ({ id: row.id, name: row.name }));
}

/**
 * Write a refined `label` and `slug` to one lazy row. The write is guarded by
 * `label = id AND slug = id`, so a row already refined or edited by hand is
 * `unchanged`. A slug already taken leaves the row as it was and reports
 * `slug_conflict`. Only `label`, `slug` and `updated_at` change.
 *
 * The slug must end in `-` and the first 16 hex characters of the id, which
 * keeps it unique by construction and apart from every baseline slug.
 */
export async function refinePredicateLabel(
	db: KgActionDb,
	input: { id: string; label: string; slug: string }
): Promise<{ outcome: PredicateRefinementOutcome }> {
	assertRefinement(input);
	try {
		// A savepoint inside a caller's transaction, so a slug conflict does not
		// abort it; a transaction of its own otherwise.
		const rows = await inKgTransaction(db, (tx) =>
			tx.execute<{ id: string }>(sql`
				UPDATE kg.predicates
				   SET label = ${input.label}, slug = ${input.slug}, updated_at = now()
				 WHERE id = ${input.id} AND label = id AND slug = id
				RETURNING id`)
		);
		return { outcome: rows.length > 0 ? 'refined' : 'unchanged' };
	} catch (error) {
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
