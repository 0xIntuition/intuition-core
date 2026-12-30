import {
	type ClassificationCanonicalEnvelope,
	type ClassificationResult,
	createJsonLdTypeRegistry,
	createTypeProfilesPlugin,
	type JsonLdTypeDefinition,
	matchSchemaOrgTerm,
	type RefinedSchemaType,
	refineSchemaTypeFromUrl,
} from '@0xintuition/atom-classification';
import type {
	IdentityClassificationDecision,
	IdentityProviderPlan,
	IdentityRungProjection,
	NormalizedAtomIdentity,
} from './identity-contract';
import type { IidLadderAdapter } from './iid-ladder';
import type { IidSemanticResolution } from './iid-registry';
import { SCHEMA_ORG_CONTEXT } from './legacy-document';
import type { CompactParseResult } from './parse';
import {
	isSchemaOrgStructuredDocument,
	isSchemaOrgTermInput,
	resolveFallbackUrl,
	resolveStructuredDocumentTarget,
	type StructuredTargetSource,
} from './structured-targets';

/** Plugin id of the offline vocabulary plugin registered by FR-22. */
export const LEGACY_VOCABULARY_PLUGIN_ID = 'legacy-vocabulary';

const typeDefinitions = buildTypeDefinitions();

export type ClassificationTargetSource = StructuredTargetSource;

export type WorkerClassificationResult = {
	status: 'recognized' | 'unknown_object' | 'not_applicable';
	source: string;
	provider?: string;
	fallbackStage?: string;
	format?: string;
	topLevelType?: string;
	schemaType?: string;
	category?: string;
	knownType?: boolean;
	/**
	 * Canonical value the legacy-vocabulary plugin resolved: the canonical
	 * CAIP-10 account for a `caip10:` atom (FR-24), the term URL for a
	 * schema.org vocabulary term. Absent for every other resolution.
	 */
	canonicalId?: string;
	targetUrl?: string;
	targetSource?: ClassificationTargetSource;
	/** A schema.org `Thing` typed from its target URL's pattern (FR-25). */
	refinement?: ClassificationRefinement;
	identity?: NormalizedAtomIdentity;
	identityDecision?: IdentityClassificationDecision;
	providerPlan?: IdentityProviderPlan;
	identityRungs?: IdentityRungProjection;
};

export type ClassificationRefinement = {
	from: 'Thing';
	by: 'url-pattern';
	url: string;
};

export type ClassificationPlan = {
	classificationResult: WorkerClassificationResult;
	runtimeInput: string | undefined;
	targetUrl: string | undefined;
	targetSource: ClassificationTargetSource | undefined;
	usesStructuredDocument: boolean;
	identity?: NormalizedAtomIdentity;
};

export function deriveClassificationPlan(input: {
	parseResult: CompactParseResult | null;
	rawInput: string | null;
}): ClassificationPlan {
	const parseResult = input.parseResult;
	const structuredDocument = parseResult?.structuredDocument;
	const fallbackTarget = resolveFallbackTarget({ parseResult, rawInput: input.rawInput });
	// A schema.org vocabulary term atom has no target at any stage (FR-23).
	const termAtom = isSchemaOrgTermInput(input.rawInput ?? parseResult?.normalizedInput);

	if (structuredDocument) {
		// For a schema.org document FR-21 is the only target source (FR-26).
		const schemaOrgDocument = isSchemaOrgStructuredDocument(structuredDocument);
		const documentTarget = termAtom
			? { url: undefined, source: undefined }
			: resolveStructuredDocumentTarget(structuredDocument);
		const targetUrl = schemaOrgDocument
			? documentTarget.url
			: (documentTarget.url ?? fallbackTarget.url);
		const targetSource = schemaOrgDocument
			? documentTarget.source
			: (documentTarget.source ?? fallbackTarget.source);
		const refinedType = schemaOrgDocument
			? refineThingFromTarget(structuredDocument.data, targetUrl)
			: undefined;
		const normalizedType = refinedType ?? normalizeSchemaType(structuredDocument.schemaType);
		const definition = normalizedType ? findTypeDefinition(normalizedType) : undefined;
		const classificationStatus =
			structuredDocument.topLevelType === 'object'
				? definition
					? 'recognized'
					: 'unknown_object'
				: 'not_applicable';

		return {
			classificationResult: {
				status: classificationStatus,
				source: structuredDocument.source,
				format: structuredDocument.format,
				topLevelType: structuredDocument.topLevelType,
				...(normalizedType ? { schemaType: normalizedType } : {}),
				...(definition ? { category: definition.category, knownType: true } : { knownType: false }),
				...(targetUrl ? { targetUrl } : {}),
				...(targetSource ? { targetSource } : {}),
				...(refinedType && targetUrl
					? { refinement: { from: 'Thing' as const, by: 'url-pattern' as const, url: targetUrl } }
					: {}),
			},
			runtimeInput: undefined,
			targetUrl,
			targetSource,
			usesStructuredDocument: true,
			...(parseResult?.identity ? { identity: parseResult.identity } : {}),
		};
	}

	return {
		classificationResult: {
			status: 'not_applicable',
			source: 'raw_input',
			...(fallbackTarget.url ? { targetUrl: fallbackTarget.url } : {}),
			...(fallbackTarget.source ? { targetSource: fallbackTarget.source } : {}),
		},
		runtimeInput: fallbackTarget.url ?? parseResult?.normalizedInput ?? input.rawInput ?? undefined,
		targetUrl: fallbackTarget.url,
		targetSource: fallbackTarget.source,
		usesStructuredDocument: false,
		...(parseResult?.identity ? { identity: parseResult.identity } : {}),
	};
}

export function deriveClassificationResultFromRuntime(input: {
	classification: ClassificationResult;
	ladder?: IidLadderAdapter;
	targetUrl: string | undefined;
	targetSource: ClassificationTargetSource | undefined;
}): WorkerClassificationResult {
	const resolved =
		input.classification.resolved?.atoms[0] ??
		toResolvedAtomFromCanonical(input.classification.resolved?.classifications[0]);

	if (!resolved) {
		return {
			status: 'not_applicable',
			source: 'raw_input',
			...(input.targetUrl ? { targetUrl: input.targetUrl } : {}),
			...(input.targetSource ? { targetSource: input.targetSource } : {}),
		};
	}

	const normalizedType = normalizeSchemaType(resolved.schemaType);
	const definition = normalizedType ? findTypeDefinition(normalizedType) : undefined;

	// Single plugin-to-worker conversion boundary: preserve provider identity
	// and identifier hints before compacting the runtime result for persistence.
	const identifiers =
		'hints' in resolved ? stringIdentifiers(resolved.hints.identifiers) : undefined;
	const identityRungs =
		input.ladder && (normalizedType || resolved.category)
			? input.ladder.projectIdentityRungs({
					schemaType: normalizedType,
					category: resolved.category,
					providerCanonicalId: 'canonicalId' in resolved ? resolved.canonicalId : undefined,
					canonicalUrl: input.targetUrl,
					identifiers,
				})
			: undefined;

	const provenance = classificationProvenance(input.classification);
	const canonicalId =
		provenance?.provider === LEGACY_VOCABULARY_PLUGIN_ID &&
		'canonicalId' in resolved &&
		typeof resolved.canonicalId === 'string'
			? resolved.canonicalId
			: undefined;

	return {
		...(identityRungs ? { identityRungs } : {}),
		status: 'recognized',
		source: 'raw_input',
		...(provenance?.provider ? { provider: provenance.provider } : {}),
		...(provenance?.fallbackStage ? { fallbackStage: provenance.fallbackStage } : {}),
		...(normalizedType ? { schemaType: normalizedType } : {}),
		...(resolved.category ? { category: resolved.category } : {}),
		knownType: !!definition,
		...(canonicalId ? { canonicalId } : {}),
		...(input.targetUrl ? { targetUrl: input.targetUrl } : {}),
		...(input.targetSource ? { targetSource: input.targetSource } : {}),
	};
}

export function deriveIidClassificationResult(input: {
	identity: NormalizedAtomIdentity;
	resolution: IidSemanticResolution;
	ladder?: IidLadderAdapter;
}): WorkerClassificationResult {
	const decision = input.resolution.identityDecision;
	const identityRungs =
		input.ladder && (decision.category || decision.schemaType)
			? input.ladder.projectIdentityRungs({
					identity: input.identity,
					category: decision.category,
					schemaType: decision.schemaType,
				})
			: undefined;

	return {
		...(identityRungs ? { identityRungs } : {}),
		status: decision.status === 'classified' ? 'recognized' : 'not_applicable',
		source: 'iid-registry',
		...(decision.schemaType ? { schemaType: decision.schemaType } : {}),
		...(decision.category ? { category: decision.category } : {}),
		knownType: decision.status === 'classified',
		identity: input.identity,
		identityDecision: decision,
		providerPlan: input.resolution.providerPlan,
	};
}

export function resolveClassificationType(result: WorkerClassificationResult): string {
	return result.schemaType ?? result.category ?? 'Unknown';
}

/** Fields the classification completion promotes onto `kg.nodes` for a term atom. */
export type DefinedTermPromotedFields = {
	dataResolved: {
		'@context': typeof SCHEMA_ORG_CONTEXT;
		'@type': 'DefinedTerm';
		name: string;
		termCode: string;
		inDefinedTermSet: 'https://schema.org';
		url: string;
	};
	searchText: string;
};

/**
 * The `DefinedTerm` document and search text a classification completion
 * promotes for a schema.org vocabulary term atom (FR-23), or `undefined` when
 * the atom is not a term or was not classified `DefinedTerm`.
 */
export function buildDefinedTermPromotedFields(input: {
	rawInput: string | null;
	classificationResult: WorkerClassificationResult;
}): DefinedTermPromotedFields | undefined {
	if (input.classificationResult.schemaType !== 'DefinedTerm' || input.rawInput === null) {
		return undefined;
	}
	const match = matchSchemaOrgTerm(input.rawInput);
	if (!match) {
		return undefined;
	}
	return {
		dataResolved: {
			'@context': SCHEMA_ORG_CONTEXT,
			'@type': 'DefinedTerm',
			name: match.term,
			termCode: match.term,
			inDefinedTermSet: 'https://schema.org',
			url: match.url,
		},
		searchText: `${match.term} ${match.url}`,
	};
}

/**
 * FR-25: a schema.org document whose `@type` is exactly `Thing` and whose
 * FR-21 target matches a known URL pattern takes the pattern's type. Pure:
 * the engine is not called and no request is made.
 */
function refineThingFromTarget(
	documentData: unknown,
	targetUrl: string | undefined
): RefinedSchemaType | undefined {
	if (!targetUrl || toRecordMaybe(documentData)?.['@type'] !== 'Thing') {
		return undefined;
	}
	return refineSchemaTypeFromUrl(targetUrl);
}

function toRecordMaybe(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function buildTypeDefinitions(): JsonLdTypeDefinition[] {
	const registry = createJsonLdTypeRegistry();
	createTypeProfilesPlugin().registerTypes?.(registry);
	return registry.list();
}

function findTypeDefinition(type: string): JsonLdTypeDefinition | undefined {
	const lookup = normalizeLookupKey(type);
	return typeDefinitions.find((definition) => {
		if (normalizeLookupKey(definition.type) === lookup) {
			return true;
		}
		return definition.aliases?.some((alias) => normalizeLookupKey(alias) === lookup) ?? false;
	});
}

function resolveFallbackTarget(input: {
	parseResult: CompactParseResult | null;
	rawInput: string | null;
}): {
	url: string | undefined;
	source: ClassificationTargetSource | undefined;
} {
	const url = resolveFallbackUrl(input.parseResult, input.rawInput);
	if (!url) {
		return { url: undefined, source: undefined };
	}
	if (url === input.parseResult?.remote?.finalUrl) {
		return {
			url,
			source: 'remote_final_url',
		};
	}

	return { url, source: 'raw_input' };
}

function toResolvedAtomFromCanonical(value: ClassificationCanonicalEnvelope | undefined) {
	if (!value) {
		return undefined;
	}

	return {
		schemaType: value.type,
		category: undefined,
	};
}

function normalizeLookupKey(value: string): string {
	return normalizeSchemaType(value)?.toLowerCase() ?? '';
}

function normalizeSchemaType(value: string | undefined): string | undefined {
	if (!value) {
		return undefined;
	}

	const trimmed = value.trim();
	if (!trimmed) {
		return undefined;
	}

	const withoutFragment = trimmed.split('#').pop() ?? trimmed;
	const withoutPath = withoutFragment.split('/').pop() ?? withoutFragment;
	const withoutNamespace = withoutPath.includes(':')
		? (withoutPath.split(':').pop() ?? withoutPath)
		: withoutPath;

	return withoutNamespace.trim() || undefined;
}

function stringIdentifiers(value: unknown): Record<string, string> | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
	return Object.fromEntries(
		Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
	);
}

/** Core's persisted provenance keeps specific provider attribution and bounded fields. */
function classificationProvenance(result: ClassificationResult) {
	const metadata = result.resolved?.atoms?.[0]?.metadata;
	const value = result.classification?.meta?.platformResolver;
	const resolver =
		value && typeof value === 'object' && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	const canonical = result.resolved?.publishable?.[0] ?? result.resolved?.classifications?.[0];
	const provider = firstProvenanceString(
		128,
		metadata?.provider,
		resolver?.domain,
		canonical?.meta.provider,
		result.classification?.domain
	);
	const fallbackStage = firstProvenanceString(64, metadata?.fallbackStage, resolver?.fallbackStage);
	return { provider, fallbackStage };
}

function firstProvenanceString(limit: number, ...values: unknown[]): string | undefined {
	for (const value of values) {
		if (typeof value !== 'string') continue;
		const trimmed = value.trim();
		if (trimmed) return trimmed.length <= limit ? trimmed : undefined;
	}
	return undefined;
}
