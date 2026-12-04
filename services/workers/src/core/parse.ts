import type { ParseResult } from '@0xintuition/atom-parser/types';
import type { NormalizedAtomIdentity, SemanticContractProvenance } from './identity-contract';
import { normalizeLegacyDocument } from './legacy-document';

/**
 * Revision of the persisted parse result (FR-10). Every parse completion
 * writes it; a stored parse result without `revision` is revision 1. Raise it
 * whenever the persisted shape or the promotion rules change, so the stale
 * parse backfill selects atoms parsed under an older revision.
 */
export const PARSE_RESULT_REVISION = 4;

/**
 * What a parse recorded about an IPFS atom's document (FR-8). `reason` is the
 * rejection reason, or the cache row's `last_outcome` when `unavailable`.
 */
export type IpfsParseStatus = {
	cid: string;
	status: 'resolved' | 'pending' | 'unavailable' | 'rejected';
	reason?: string;
};

export type CompactParseResult = {
	// IID is a Core persistence kind produced only by the public inspection
	// adapter; the legacy atom parser remains limited to ParseResult['kind'].
	kind: ParseResult['kind'] | 'iid';
	normalizedInput: string;
	canonicalId?: string;
	identity?: NormalizedAtomIdentity;
	iidFallback?: {
		reason: 'malformed' | 'unknown-scheme' | 'noncanonical';
		provenance: SemanticContractProvenance;
	};
	remote?: {
		finalUrl?: string;
		contentType?: string;
		subtype?: string;
	};
	structuredDocument?: {
		source: string;
		format: string;
		topLevelType: string;
		context?: unknown;
		schemaType?: string;
		urlCandidates: Array<{ url: string; field?: string }>;
		data: unknown;
	};
	identifiers?: Record<string, unknown>;
	hints?: Record<string, unknown>;
	/** Present on every result written by `buildParseCompletion`; absent means revision 1. */
	revision?: number;
	/** Present on every IPFS result written by `buildParseCompletion`. */
	ipfs?: IpfsParseStatus;
};

export function toCompactParseResult(result: ParseResult): CompactParseResult {
	if (result.kind === 'url') {
		return {
			kind: result.kind,
			normalizedInput: result.normalizedInput,
			canonicalId: result.canonicalUrl,
			remote: result.remote
				? {
						finalUrl: result.remote.finalUrl,
						contentType: result.remote.contentType,
						subtype: result.remote.subtype,
					}
				: undefined,
			structuredDocument: result.structuredDocument
				? {
						source: result.structuredDocument.source,
						format: result.structuredDocument.format,
						topLevelType: result.structuredDocument.topLevelType,
						context: result.structuredDocument.context,
						schemaType: result.structuredDocument.schemaType,
						urlCandidates: result.structuredDocument.urlCandidates,
						data: result.structuredDocument.data,
					}
				: undefined,
			hints: {
				host: result.host,
				path: result.path,
				scheme: result.scheme,
			},
		};
	}

	if (result.kind === 'ipfs') {
		return {
			kind: result.kind,
			normalizedInput: result.normalizedInput,
			canonicalId: result.canonicalUri,
			identifiers: {
				cid: result.cid,
				...(result.path ? { path: result.path } : {}),
			},
			remote: result.remote
				? {
						finalUrl: result.remote.finalUrl,
						contentType: result.remote.contentType,
						subtype: result.remote.subtype,
					}
				: undefined,
			structuredDocument: result.structuredDocument
				? {
						source: result.structuredDocument.source,
						format: result.structuredDocument.format,
						topLevelType: result.structuredDocument.topLevelType,
						context: result.structuredDocument.context,
						schemaType: result.structuredDocument.schemaType,
						urlCandidates: result.structuredDocument.urlCandidates,
						data: result.structuredDocument.data,
					}
				: undefined,
			// No `hints`: the gateway URL is configuration and is never persisted.
		};
	}

	if (result.kind === 'ethereum_address') {
		return {
			kind: result.kind,
			normalizedInput: result.normalizedInput,
			canonicalId: result.checksumAddress,
			identifiers: {
				address: result.address,
				checksumAddress: result.checksumAddress,
			},
		};
	}

	if (result.kind === 'ens_name') {
		return {
			kind: result.kind,
			normalizedInput: result.normalizedInput,
			canonicalId: result.name,
			identifiers: {
				name: result.name,
			},
		};
	}

	if (result.kind === 'isbn') {
		return {
			kind: result.kind,
			normalizedInput: result.normalizedInput,
			canonicalId: result.canonical,
			identifiers: {
				isbn: result.canonical,
				format: result.format,
			},
			hints: {
				checksumValid: result.checksumValid,
			},
		};
	}

	if (result.kind === 'json') {
		return {
			kind: result.kind,
			normalizedInput: result.normalizedInput,
			structuredDocument: result.structuredDocument
				? {
						source: result.structuredDocument.source,
						format: result.structuredDocument.format,
						topLevelType: result.structuredDocument.topLevelType,
						context: result.structuredDocument.context,
						schemaType: result.structuredDocument.schemaType,
						urlCandidates: result.structuredDocument.urlCandidates,
						data: result.structuredDocument.data,
					}
				: undefined,
			hints: {
				topLevelType: result.topLevelType,
				objectKeyCount: result.objectKeyCount,
				arrayLength: result.arrayLength,
			},
		};
	}

	return {
		kind: result.kind,
		normalizedInput: result.normalizedInput,
		canonicalId: result.normalizedInput,
		hints: result.kind === 'plain_string' ? { trimmed: result.trimmed } : undefined,
	};
}

export type ParseRawType = 'string' | 'json' | 'http_uri' | 'ipfs_uri' | 'iid';

/** The `raw_type` a parse completion promotes for each parse kind (FR-9). */
export function rawTypeForParseKind(kind: CompactParseResult['kind']): ParseRawType {
	switch (kind) {
		case 'ipfs':
			return 'ipfs_uri';
		case 'url':
			return 'http_uri';
		case 'json':
			return 'json';
		case 'iid':
			return 'iid';
		default:
			return 'string';
	}
}

/**
 * True when an IPFS parse result records a document read from a verified
 * block: `ipfs.status` is `resolved` and the structured document came from
 * the resolver (source `resolved_ipfs`). Reads the result and nothing else,
 * so a result written before `ipfs` existed fails it (FR-20).
 */
export function hasVerifiedIpfsDocument(result: CompactParseResult): boolean {
	return (
		result.kind === 'ipfs' &&
		result.ipfs?.status === 'resolved' &&
		result.structuredDocument?.source === 'resolved_ipfs' &&
		result.structuredDocument.data !== undefined
	);
}

/**
 * The document a parse result may promote into `data_resolved`: the
 * normalized structured document, or `undefined` when there is none. An IPFS
 * result promotes only a verified document (`hasVerifiedIpfsDocument`). The
 * persisted `structuredDocument.data` itself stays raw.
 */
export function resolvePromotedDocument(result: CompactParseResult): unknown {
	const data = result.structuredDocument?.data;
	if (data === undefined) {
		return undefined;
	}
	if (result.kind === 'ipfs' && !hasVerifiedIpfsDocument(result)) {
		return undefined;
	}
	return normalizeLegacyDocument(data);
}

/**
 * Builds the parse-stage search projection from understood parser output.
 *
 * A `plain_string` result is authoritative parser output, so retaining its
 * normalized value preserves legacy search behavior. IID payloads require
 * resolved presentation data and are never promoted verbatim. This helper does
 * not inspect prefixes or attempt to recognize IID grammar.
 *
 * Display fields come from the promoted (normalized) document only. For an
 * IPFS atom whose document has a name or description, the search text is
 * those two values and never the CID.
 */
export function resolveParseSearchText(result: CompactParseResult): string {
	if (result.kind === 'iid') {
		return '';
	}

	const structuredData = toRecordMaybe(resolvePromotedDocument(result));
	const name = resolveDisplayString(structuredData?.name);
	const description = resolveDisplayString(structuredData?.description);
	const hasDisplayText = name !== undefined || description !== undefined;
	const identityCandidates =
		result.kind === 'json' || (result.kind === 'ipfs' && hasDisplayText)
			? []
			: [result.canonicalId, result.normalizedInput];

	return Array.from(
		new Set(
			[name, description, ...identityCandidates].filter(
				(value): value is string => typeof value === 'string' && value.trim().length > 0
			)
		)
	)
		.join(' ')
		.slice(0, 20_000);
}

/** Fields a parse completion promotes onto `kg.nodes`. */
export type ParseCompletionPromotedFields = {
	searchText: string;
	rawType: ParseRawType;
	iid?: string;
	dataResolved?: unknown;
};

export type ParseCompletion = {
	/** The parse result to persist: the input plus `revision` and, for IPFS, `ipfs`. */
	data: CompactParseResult;
	promotedFields: ParseCompletionPromotedFields;
};

/**
 * Builds what a parse completion writes (FR-8, FR-9, FR-10, FR-20): the
 * persisted result stamped with `PARSE_RESULT_REVISION` and the IPFS status,
 * `raw_type` from the parse kind, `iid` for a valid IID, the normalized
 * document, and search text from the normalized display fields.
 *
 * `ipfs` is required for parse kind `ipfs` and refused for every other kind.
 */
export function buildParseCompletion(input: {
	result: CompactParseResult;
	ipfs?: IpfsParseStatus;
}): ParseCompletion {
	const { result, ipfs } = input;
	if (result.kind === 'ipfs' && !ipfs) {
		throw new Error('An IPFS parse completion requires its ipfs status.');
	}
	if (result.kind !== 'ipfs' && ipfs) {
		throw new Error(`A ${result.kind} parse completion cannot carry an ipfs status.`);
	}

	const data: CompactParseResult = {
		...result,
		...(ipfs ? { ipfs: { ...ipfs } } : {}),
		revision: PARSE_RESULT_REVISION,
	};
	const dataResolved = resolvePromotedDocument(data);
	return {
		data,
		promotedFields: {
			searchText: resolveParseSearchText(data),
			rawType: rawTypeForParseKind(data.kind),
			...(data.identity ? { iid: data.identity.canonical } : {}),
			...(dataResolved !== undefined ? { dataResolved } : {}),
		},
	};
}

function resolveDisplayString(value: unknown): string | undefined {
	if (typeof value === 'string' && value.trim().length > 0) {
		return value.trim();
	}

	if (Array.isArray(value)) {
		const first = value.find(
			(entry): entry is string => typeof entry === 'string' && entry.trim().length > 0
		);
		return first?.trim();
	}

	return undefined;
}

function toRecordMaybe(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}
