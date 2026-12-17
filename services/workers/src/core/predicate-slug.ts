/**
 * Label and slug of a lazily created predicate refined from its atom's name
 * (FR-27). Both are pure functions of the name and the predicate id, so the
 * result never depends on processing order.
 */

/** Longest label written, in characters (code points). */
export const PREDICATE_LABEL_MAX_CHARACTERS = 200;
/** Longest slug base, before the id suffix. */
export const PREDICATE_SLUG_BASE_MAX_LENGTH = 80;
/** Base used when the name has no `[a-z0-9]` character left. */
export const PREDICATE_SLUG_FALLBACK_BASE = 'predicate';

/** The name trimmed and cut to 200 characters. */
export function predicateLabelFromName(name: string): string {
	return [...name.trim()].slice(0, PREDICATE_LABEL_MAX_CHARACTERS).join('');
}

/**
 * `<base>-<suffix>`. `base` is the name after NFKD normalization, removal of
 * combining marks, lowercasing, replacement of every run of characters
 * outside `[a-z0-9]` with `-`, trimming of `-`, a cut to 80 characters and a
 * second trim, or `predicate` when that is empty. `suffix` is the 16 hex
 * characters of the id after `0x`.
 */
export function predicateSlugFromName(name: string, predicateId: string): string {
	const suffix = predicateId.slice(2, 18);
	const base = trimDashes(
		trimDashes(
			name
				.normalize('NFKD')
				.replace(/\p{M}/gu, '')
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, '-')
		).slice(0, PREDICATE_SLUG_BASE_MAX_LENGTH)
	);
	return `${base === '' ? PREDICATE_SLUG_FALLBACK_BASE : base}-${suffix}`;
}

/** The label and slug the predicate step writes for one candidate. */
export function refinedPredicateValues(input: { id: string; name: string }): {
	label: string;
	slug: string;
} {
	return {
		label: predicateLabelFromName(input.name),
		slug: predicateSlugFromName(input.name, input.id),
	};
}

function trimDashes(value: string): string {
	return value.replace(/^-+/, '').replace(/-+$/, '');
}
