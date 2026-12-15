/**
 * Hygiene for legacy schema.org documents (FR-19).
 *
 * Legacy atoms store schema.org JSON-LD whose top-level values are often
 * padded, empty or literally the string "null". `normalizeLegacyDocument`
 * removes that junk before a document is promoted into `data_resolved`; the
 * persisted parse result keeps the raw document. The function is pure: no I/O,
 * no clock, and applying it twice equals applying it once.
 */

/** The `@context` every normalized schema.org document carries. */
export const SCHEMA_ORG_CONTEXT = 'https://schema.org';

/** Longest `data:image/` value kept in `image`, in characters. */
export const MAX_DATA_IMAGE_LENGTH = 65_536;

const SCHEMA_ORG_CONTEXTS = new Set(['https://schema.org', 'http://schema.org']);
const JUNK_STRINGS = new Set(['', 'null', 'undefined']);
const HTTP_URL_PREFIX = /^https?:\/\//i;

export type JsonObject = Record<string, unknown>;

/**
 * A structured document whose top level is an object and whose `@context` is
 * a string equal, after trimming and removing one trailing slash, to
 * `https://schema.org` or `http://schema.org`.
 */
export function isSchemaOrgDocument(document: unknown): document is JsonObject {
	if (!isJsonObject(document)) {
		return false;
	}
	const context = document['@context'];
	if (typeof context !== 'string') {
		return false;
	}
	const trimmed = context.trim();
	const withoutSlash = trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
	return SCHEMA_ORG_CONTEXTS.has(withoutSlash);
}

/**
 * True when `value` is an absolute `http` or `https` URL. The caller trims;
 * a value with surrounding whitespace is not accepted here.
 */
export function isAbsoluteHttpUrl(value: string): boolean {
	if (!HTTP_URL_PREFIX.test(value) || !URL.canParse(value)) {
		return false;
	}
	const url = new URL(value);
	return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.length > 0;
}

/**
 * Returns a normalized copy of a schema.org document, with key order
 * preserved, and returns any other value unchanged (the same reference).
 *
 * Changes, all at the top level only:
 * 1. `@context` becomes `https://schema.org`.
 * 2. A key whose value is JSON `null` is removed.
 * 3. A string value is trimmed; `""`, `"null"` and `"undefined"` (exact,
 *    after trimming) remove the key.
 * 4. `url` is removed unless it is an absolute http(s) URL.
 * 5. `image` is removed unless it is an absolute http(s) URL, starts with
 *    `ipfs://`, or starts with `data:image/` and is at most 65,536 characters.
 *
 * `@type`, key names, nested values and every other key are left as they are.
 */
export function normalizeLegacyDocument<T>(document: T): T;
export function normalizeLegacyDocument(document: unknown): unknown {
	if (!isSchemaOrgDocument(document)) {
		return document;
	}

	// Built with Object.fromEntries so a `__proto__` key parsed from JSON stays
	// an own data property instead of reaching the prototype setter.
	const entries: Array<[string, unknown]> = [];
	for (const [key, value] of Object.entries(document)) {
		if (key === '@context') {
			entries.push([key, SCHEMA_ORG_CONTEXT]);
			continue;
		}
		if (key === '@type') {
			entries.push([key, value]);
			continue;
		}
		if (value === null) {
			continue;
		}

		const next = typeof value === 'string' ? value.trim() : value;
		if (typeof next === 'string' && JUNK_STRINGS.has(next)) {
			continue;
		}
		if (key === 'url' && !(typeof next === 'string' && isAbsoluteHttpUrl(next))) {
			continue;
		}
		if (key === 'image' && !(typeof next === 'string' && isAcceptedImage(next))) {
			continue;
		}
		entries.push([key, next]);
	}
	return Object.fromEntries(entries);
}

/**
 * Rule 5: an `image` the normalizer keeps. The value is already trimmed by
 * rule 3. Exported so the parity suite maps a legacy image the same way.
 */
export function isAcceptedImage(value: string): boolean {
	if (value.startsWith('ipfs://')) {
		return true;
	}
	if (value.startsWith('data:image/')) {
		return value.length <= MAX_DATA_IMAGE_LENGTH;
	}
	return isAbsoluteHttpUrl(value);
}

function isJsonObject(value: unknown): value is JsonObject {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}
