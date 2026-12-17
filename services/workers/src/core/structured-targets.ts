import { matchSchemaOrgTerm } from '@0xintuition/atom-classification';
import { isAbsoluteHttpUrl, isSchemaOrgDocument, normalizeLegacyDocument } from './legacy-document';
import type { CompactParseResult } from './parse';

export type StructuredTargetSource =
	| 'structured_document'
	| 'structured_document_same_as'
	| 'remote_final_url'
	| 'raw_input';

export type StructuredTarget = {
	url: string | undefined;
	source: StructuredTargetSource | undefined;
};

/**
 * True when the parse result's structured document is a schema.org document
 * (FR-19). For such a document FR-21 is the only source of a target, in both
 * planners: no classification-result, raw-input or remote-final-URL fallback.
 */
export function isSchemaOrgStructuredDocument(
	structuredDocument: CompactParseResult['structuredDocument'] | undefined
): boolean {
	return isSchemaOrgDocument(structuredDocument?.data);
}

/**
 * True when `input` (trimmed) is a schema.org vocabulary term URL such as
 * `https://schema.org/keywords` (FR-23). Such an atom never has a fetch or
 * enrichment target.
 */
export function isSchemaOrgTermInput(input: string | null | undefined): boolean {
	return typeof input === 'string' && matchSchemaOrgTerm(input) !== undefined;
}

/**
 * Selects the structured document's fetch and enrichment target.
 *
 * For a schema.org document (FR-21): the first valid, non-vocabulary
 * `http(s)` URL of the normalized `url`, then of the normalized `sameAs`
 * (a string or an array, in order; entries that are not strings are passed
 * over). "Valid" is an absolute `http(s)` URL after trimming; "non-vocabulary"
 * is a URL `matchSchemaOrgTerm` does not match. No other field supplies a
 * target and `urlCandidates` is not read. Every other document keeps the
 * selection it had before.
 */
export function resolveStructuredDocumentTarget(
	structuredDocument: CompactParseResult['structuredDocument'] | undefined
): StructuredTarget {
	const documentData = structuredDocument?.data;
	if (isSchemaOrgDocument(documentData)) {
		return resolveSchemaOrgDocumentTarget(normalizeLegacyDocument(documentData));
	}

	const candidate = structuredDocument?.urlCandidates.find((entry) => isHttpUrl(entry.url));
	if (candidate) {
		return {
			url: candidate.url,
			source: candidate.field === 'sameAs' ? 'structured_document_same_as' : 'structured_document',
		};
	}

	const data = toRecordMaybe(structuredDocument?.data);
	const sameAsUrl = resolveFirstHttpUrl(data?.sameAs);
	if (sameAsUrl) {
		return {
			url: sameAsUrl,
			source: 'structured_document_same_as',
		};
	}

	const url = resolveFirstHttpUrl(data?.url);
	if (url) {
		return {
			url,
			source: 'structured_document',
		};
	}

	return { url: undefined, source: undefined };
}

function resolveSchemaOrgDocumentTarget(document: Record<string, unknown>): StructuredTarget {
	const url = firstTargetUrl(document.url);
	if (url) {
		return { url, source: 'structured_document' };
	}
	const sameAs = firstTargetUrl(document.sameAs);
	if (sameAs) {
		return { url: sameAs, source: 'structured_document_same_as' };
	}
	return { url: undefined, source: undefined };
}

function firstTargetUrl(value: unknown): string | undefined {
	for (const entry of Array.isArray(value) ? value : [value]) {
		if (typeof entry !== 'string') {
			continue;
		}
		const trimmed = entry.trim();
		if (isAbsoluteHttpUrl(trimmed) && !matchSchemaOrgTerm(trimmed)) {
			return trimmed;
		}
	}
	return undefined;
}

export function resolveFallbackUrl(
	parseResult: CompactParseResult | null,
	rawInput: string | null
): string | undefined {
	if (parseResult?.kind !== 'url') {
		return undefined;
	}
	// A schema.org vocabulary term atom has no fallback target (FR-23).
	if (isSchemaOrgTermInput(rawInput ?? parseResult.normalizedInput)) {
		return undefined;
	}
	if (parseResult.remote?.finalUrl && isHttpUrl(parseResult.remote.finalUrl)) {
		return parseResult.remote.finalUrl;
	}
	if (parseResult.canonicalId && isHttpUrl(parseResult.canonicalId)) {
		return parseResult.canonicalId;
	}
	const trimmed = rawInput?.trim();
	return trimmed && isHttpUrl(trimmed) ? trimmed : undefined;
}

export function isHttpUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === 'http:' || url.protocol === 'https:';
	} catch {
		return false;
	}
}

function resolveFirstHttpUrl(value: unknown): string | undefined {
	if (typeof value === 'string') {
		const trimmed = value.trim();
		return trimmed && isHttpUrl(trimmed) ? trimmed : undefined;
	}

	if (!Array.isArray(value)) {
		return undefined;
	}

	for (const entry of value) {
		const url = resolveFirstHttpUrl(entry);
		if (url) {
			return url;
		}
	}

	return undefined;
}

function toRecordMaybe(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}
