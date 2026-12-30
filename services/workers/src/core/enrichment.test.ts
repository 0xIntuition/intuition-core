import { describe, expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';
import {
	createClassificationEngine,
	createSpotifyPlugin,
	createTypeProfilesPlugin,
	jsonLdTypeCategorySchema,
} from '@0xintuition/atom-classification';
import { classifiedAtomInputSchema, createEnrichmentEngine } from '@0xintuition/atom-enrichment';
import { createMockPlugin } from '@0xintuition/atom-enrichment/testing';
import { WorkerConfigurationError } from '../shared/errors';
import { deriveClassificationPlan, deriveClassificationResultFromRuntime } from './classification';
import {
	buildClassifiedInputFromPlan,
	buildEnrichmentCompletionPromotedFields,
	buildIidProviderExecutionPlan,
	composeEnrichmentIdentityCapability,
	deriveEnrichmentPlan,
	evaluateEnrichmentCompletion,
	evaluateEnrichmentProcessingScope,
	getArtifactTypeAllowListForEnrichmentPlan,
} from './enrichment';
import type { IidLadderAdapter } from './iid-ladder';
import { normalizeLegacyDocument } from './legacy-document';
import { buildParseCompletion, type CompactParseResult } from './parse';
import { ladderFixture, registryFixture } from './testing/iid-fixtures';

test('I-2: a legacy ladder remains absent and logs once per adapter', () => {
	const ladder = {
		projectIdentityRungs: () => {
			throw new Error('unused');
		},
		isPlainWdPrimaryAllowed: () => false,
	} as IidLadderAdapter;
	const warn = spyOn(console, 'warn').mockImplementation(() => {});
	try {
		expect(
			composeEnrichmentIdentityCapability({ iidReadEnabled: false, iidLadder: ladder })
		).toBeUndefined();
		expect(warn).not.toHaveBeenCalled();
		for (let i = 0; i < 2; i++)
			expect(
				composeEnrichmentIdentityCapability({ iidReadEnabled: true, iidLadder: ladder })
			).toBeUndefined();
		expect(warn).toHaveBeenCalledTimes(1);
	} finally {
		warn.mockRestore();
	}
});

for (const provenance of [
	undefined,
	{ producer: '', version: '1' },
	{ producer: 'policy/resolver', version: '' },
	{ producer: ' ', version: '1' },
	{ producer: 'policy/resolver', version: ' ' },
]) {
	test(`I-2: enabled resolver rejects invalid provenance ${JSON.stringify(provenance)}`, () => {
		const ladder = {
			projectIdentityRungs: () => {
				throw new Error('unused');
			},
			isPlainWdPrimaryAllowed: () => false,
			resolveWikidataSchemaType: () => 'Movie',
			wikidataTypeProvenance: provenance,
		} satisfies IidLadderAdapter;
		expect(() =>
			composeEnrichmentIdentityCapability({ iidReadEnabled: true, iidLadder: ladder })
		).toThrow(WorkerConfigurationError);
		expect(
			composeEnrichmentIdentityCapability({ iidReadEnabled: false, iidLadder: ladder })
		).toBeUndefined();
	});
}

test('enrichment identity capability is composed only for enabled reads with a capable ladder', () => {
	const compose = composeEnrichmentIdentityCapability;
	let calls = 0;
	const ladder = ladderFixture(
		{
			IDENTITY_CATEGORY_RUNG_POLICY: {},
			IDENTITY_CATEGORY_ALIAS_ONLY_POLICY: {},
			SCHEMA_TYPE_IDENTITY_CATEGORIES: {},
			identityRungsForCategory: () => [],
			iidForIdentityRung: () => undefined,
			isPlainWdPrimaryAllowed: () => false,
			projectIdentifierLadder: () => ({ iid: null }),
			resolveWikidataP31Identity: () => {
				calls += 1;
				return { schemaType: 'Movie' };
			},
			packageVersion: '1.2.3',
		},
		{ inspect: () => ({ valid: false, reason: 'malformed' }) }
	);
	const identity = compose({ iidReadEnabled: true, iidLadder: ladder });
	expect(identity?.fingerprint).toBe('@0xintuition/iid-ladder@1.2.3/resolveWikidataP31Identity');
	expect(identity?.resolveWikidataSchemaType(['Q11424'])).toBe('Movie');
	expect(calls).toBe(1);
	expect(compose({ iidReadEnabled: false, iidLadder: ladder })).toBeUndefined();
	expect(compose({ iidReadEnabled: true })).toBeUndefined();
	expect(
		compose({
			iidReadEnabled: true,
			iidLadder: {
				projectIdentityRungs: ladder.projectIdentityRungs,
				isPlainWdPrimaryAllowed: ladder.isPlainWdPrimaryAllowed,
			},
		})
	).toBeUndefined();
	expect(calls).toBe(1);
});

describe('KG enrichment core', () => {
	for (const [kind, category, schemaType] of [
		['track', 'song', 'MusicRecording'],
		['album', 'music-album', 'MusicAlbum'],
		['artist', 'artist', 'MusicGroup'],
	] as const) {
		test(`carries Spotify ${kind} URL classification into enrichment with its schema type preserved`, async () => {
			const url = `https://open.spotify.com/${kind}/abc123`;
			const classification = await createClassificationEngine({
				runtime: 'server',
				plugins: [createTypeProfilesPlugin(), createSpotifyPlugin()],
			}).classify({
				input: url,
				mode: 'server-only',
				classificationSessionId: `worker-spotify-${kind}`,
			});
			expect(classification.resolved?.atoms[0]).toMatchObject({
				category,
				schemaType,
				canonicalId: `spotify:${kind}:abc123`,
			});
			const classificationResult = deriveClassificationResultFromRuntime({
				classification,
				targetUrl: url,
				targetSource: 'raw_input',
			});
			const input = buildClassifiedInputFromPlan(
				deriveEnrichmentPlan({ rawInput: url, classificationResult, parseResult: null })
			);
			expect(input).toMatchObject({ atomType: 'song', jsonLd: { '@type': schemaType } });
			expect(classifiedAtomInputSchema.safeParse(input).success).toBe(true);
		});

		test(`structured ${schemaType} uses the published enrichment category for Spotify ${kind}`, async () => {
			const url = `https://open.spotify.com/${kind}/abc123`;
			const engine = createClassificationEngine({
				runtime: 'server',
				plugins: [createTypeProfilesPlugin(), createSpotifyPlugin()],
			});
			const classification = await engine.classify({
				input: url,
				mode: 'server-only',
				classificationSessionId: `structured-spotify-${kind}`,
			});
			const plan = deriveClassificationPlan({
				rawInput: null,
				parseResult: {
					kind: 'json',
					normalizedInput: '{}',
					structuredDocument: {
						source: 'inline_json',
						format: 'jsonld',
						topLevelType: 'object',
						schemaType,
						data: { '@type': schemaType, name: 'Music Fixture', url },
						urlCandidates: [{ field: 'url', url }],
					},
				},
			});
			expect(plan.classificationResult).toMatchObject({
				status: 'recognized',
				schemaType,
				category: 'song',
			});
			expect(plan.classificationResult.schemaType).toBe(
				classification.resolved?.atoms[0]?.schemaType
			);
			const definition = engine.listTypes().find((entry) => entry.type === schemaType);
			expect(definition?.category).toBe('song');
			expect(jsonLdTypeCategorySchema.safeParse(plan.classificationResult.category).success).toBe(
				true
			);
		});
	}

	test('prefers classification target URL over parse fallbacks', () => {
		const plan = deriveEnrichmentPlan({
			rawInput: 'https://raw.example',
			classificationResult: {
				status: 'recognized',
				source: 'inline_json',
				schemaType: 'WebSite',
				category: 'thing',
				targetUrl: 'https://classified.example',
				targetSource: 'structured_document',
			},
			parseResult: {
				kind: 'url',
				normalizedInput: 'https://raw.example',
				canonicalId: 'https://raw.example',
				remote: {
					finalUrl: 'https://remote.example',
					contentType: 'text/html',
					subtype: 'webpage',
				},
			},
		});

		expect(plan.targetUrl).toBe('https://classified.example');
		expect(getArtifactTypeAllowListForEnrichmentPlan(plan)).toEqual([
			'opengraph',
			'favicon',
			'brand',
		]);
	});

	const musicRecordingPlan = (context: string) =>
		deriveEnrichmentPlan({
			rawInput: null,
			classificationResult: {
				status: 'recognized',
				source: 'inline_json',
				schemaType: 'MusicRecording',
				category: 'song',
				targetUrl: 'https://open.spotify.com/track/123',
				targetSource: 'structured_document',
			},
			parseResult: {
				kind: 'json',
				normalizedInput: '{}',
				structuredDocument: {
					source: 'inline_json',
					format: 'jsonld',
					topLevelType: 'object',
					schemaType: 'MusicRecording',
					data: {
						'@context': context,
						'@type': 'MusicRecording',
						name: 'Fixture Track',
						description: 'Track description',
						url: 'https://stale.example/track',
					},
					urlCandidates: [],
				},
			},
		});

	test('a document without a schema.org context keeps the stored classification target first', () => {
		const input = buildClassifiedInputFromPlan(musicRecordingPlan('https://example.com/vocab'));
		expect(input).toMatchObject({
			hints: { url: 'https://open.spotify.com/track/123' },
			jsonLd: { url: 'https://open.spotify.com/track/123' },
		});
	});

	test('builds classified input from structured document data', () => {
		// FR-26: for a schema.org document the stored classification target is
		// not read; the target is the document's own url (FR-21).
		const plan = musicRecordingPlan('https://schema.org');

		const input = buildClassifiedInputFromPlan(plan);
		expect(plan.targetUrl).toBe('https://stale.example/track');
		expect(input).toMatchObject({
			atomType: 'song',
			hints: {
				name: 'Fixture Track',
				description: 'Track description',
				url: 'https://stale.example/track',
			},
			jsonLd: {
				'@type': 'MusicRecording',
				name: 'Fixture Track',
				url: 'https://stale.example/track',
			},
		});
		expect(buildEnrichmentCompletionPromotedFields(plan, [], null)).toMatchObject({
			dataResolved: {
				'@type': 'MusicRecording',
				name: 'Fixture Track',
				description: 'Track description',
			},
			searchText: 'Fixture Track Track description',
		});
	});

	test('normalizes classification category when building enrichment input', () => {
		const input = buildClassifiedInputFromPlan({
			targetUrl: 'https://example.com',
			structuredDocument: undefined,
			classificationResult: {
				status: 'recognized',
				source: 'runtime',
				category: 'Software',
			},
		});

		expect(input?.atomType).toBe('software');
	});

	test('normalizes podcast classification category when building enrichment input', () => {
		const input = buildClassifiedInputFromPlan({
			targetUrl: 'https://open.spotify.com/show/123',
			structuredDocument: undefined,
			classificationResult: {
				status: 'recognized',
				source: 'runtime',
				schemaType: 'PodcastSeries',
				category: 'podcast',
			},
		});

		expect(input?.atomType).toBe('podcast');
	});

	test('uses sameAs as enrichment target when structured data has no url field', () => {
		const plan = deriveEnrichmentPlan({
			rawInput: null,
			classificationResult: {
				status: 'recognized',
				source: 'inline_json',
				schemaType: 'MusicRecording',
				category: 'song',
			},
			parseResult: {
				kind: 'json',
				normalizedInput: '{}',
				structuredDocument: {
					source: 'inline_json',
					format: 'jsonld',
					topLevelType: 'object',
					schemaType: 'MusicRecording',
					data: {
						'@context': 'https://schema.org/',
						'@type': 'MusicRecording',
						byArtist: 'Olivia Dean',
						name: 'Man I Need',
						sameAs: ['https://open.spotify.com/track/1qbmS6ep2hbBRaEZFpn7BX'],
					},
					urlCandidates: [],
				},
			},
		});

		const input = buildClassifiedInputFromPlan(plan);
		expect(plan.targetUrl).toBe('https://open.spotify.com/track/1qbmS6ep2hbBRaEZFpn7BX');
		expect(input).toMatchObject({
			atomType: 'song',
			hints: {
				name: 'Man I Need',
				url: 'https://open.spotify.com/track/1qbmS6ep2hbBRaEZFpn7BX',
			},
			jsonLd: {
				'@type': 'MusicRecording',
				name: 'Man I Need',
				url: 'https://open.spotify.com/track/1qbmS6ep2hbBRaEZFpn7BX',
			},
		});
		// FR-26: providers never receive a schema.org document's own sameAs.
		expect(input?.jsonLd).not.toHaveProperty('sameAs');
		expect(getArtifactTypeAllowListForEnrichmentPlan(plan)).toEqual([
			'opengraph',
			'favicon',
			'brand',
			'spotify',
			'wikipedia',
			'wikidata',
		]);
	});

	test('returns null when there is no object document or URL target', () => {
		const input = buildClassifiedInputFromPlan({
			targetUrl: undefined,
			structuredDocument: undefined,
			classificationResult: {
				status: 'not_applicable',
				source: 'raw_input',
			},
		});

		expect(input).toBeNull();
	});

	test('turns persisted identity handoffs into an explicit identifier enrichment request', () => {
		const identity = {
			raw: 'opaque raw identity',
			canonical: 'opaque canonical identity',
			scheme: 'fixture-scheme',
			value: 'fixture-value',
			profile: 'p0' as const,
			anchorEligible: true,
			provenance: { producer: 'adapter', version: 'test' },
		};
		const providerPlan = {
			status: 'planned' as const,
			targets: [
				{
					provider: 'openlibrary',
					capabilities: ['metadata'],
					identifierHints: [{ kind: 'isbn', value: '9780684832722' }],
				},
			],
			provenance: { producer: 'registry-adapter', version: 'test' },
		};
		const plan = deriveEnrichmentPlan({
			rawInput: null,
			parseResult: { kind: 'iid', normalizedInput: identity.raw, identity },
			classificationResult: {
				status: 'recognized',
				source: 'future-adapter',
				identity,
				providerPlan,
			},
		});

		expect(plan.identity).toEqual(identity);
		expect(plan.providerPlan).toEqual(providerPlan);
		expect(buildClassifiedInputFromPlan(plan)).toMatchObject({
			hints: { identifiers: { isbn: '9780684832722' } },
		});
		expect(buildIidProviderExecutionPlan({ plan, registeredPluginIds: ['openlibrary'] })).toEqual({
			status: 'ready',
			plugins: ['openlibrary'],
			identifiers: { isbn: '9780684832722' },
		});
		expect(buildEnrichmentCompletionPromotedFields(plan, [], null)).toBeUndefined();
		expect(
			buildEnrichmentCompletionPromotedFields(
				plan,
				[
					{
						artifact_type: 'openlibrary',
						data: {
							title: 'The Sovereign Individual',
							authors: ['James Dale Davidson', 'William Rees-Mogg'],
							coverUrl: 'https://covers.example/gatsby.jpg',
						},
						meta: {
							pluginId: 'openlibrary',
							provider: 'openlibrary',
							fetchedAt: '2026-08-12T00:00:00.000Z',
							sourceUrl: 'https://openlibrary.org/books/OL7721520M',
						},
					},
				],
				null
			)
		).toMatchObject({
			dataResolved: {
				name: 'The Sovereign Individual',
				image: 'https://covers.example/gatsby.jpg',
				resolution: { provider: 'openlibrary', identity: identity.canonical },
			},
			searchText: 'The Sovereign Individual James Dale Davidson William Rees-Mogg',
		});
	});

	test('distinguishes retryable plugin drift from terminal unknown provider drift', () => {
		const basePlan = {
			targetUrl: undefined,
			structuredDocument: undefined,
			identity: {
				raw: 'int:isbn:9780684832722',
				canonical: 'int:isbn:9780684832722',
				scheme: 'isbn',
				value: '9780684832722',
				anchorEligible: true,
				provenance: { producer: 'adapter', version: 'test' },
			},
			classificationResult: { status: 'recognized' as const, source: 'iid-registry' },
		};
		const target = {
			capabilities: ['metadata'],
			identifierHints: [{ kind: 'isbn', value: '9780684832722' }],
		};

		expect(
			buildIidProviderExecutionPlan({
				plan: {
					...basePlan,
					providerPlan: {
						status: 'planned',
						targets: [{ ...target, provider: 'openlibrary' }],
						provenance: { producer: 'registry', version: 'test' },
					},
				},
				registeredPluginIds: [],
			})
		).toMatchObject({ status: 'blocked', retriable: true });
		expect(
			buildIidProviderExecutionPlan({
				plan: {
					...basePlan,
					providerPlan: {
						status: 'planned',
						targets: [{ ...target, provider: 'not-a-provider' }],
						provenance: { producer: 'registry', version: 'test' },
					},
				},
				registeredPluginIds: [],
			})
		).toMatchObject({ status: 'blocked', retriable: false });
	});

	test('classifies zero-artifact outcomes without reporting terminal misses as resolved', () => {
		const retryableError = {
			pluginId: 'fixture-provider',
			code: 'rate_limited' as const,
			message: 'retry later',
			retriable: true,
		};
		const skipped = [{ pluginId: 'not-applicable-provider', reason: 'not applicable' }];

		expect(
			evaluateEnrichmentCompletion({ artifacts: [], errors: [retryableError], skipped })
		).toMatchObject({
			kind: 'retryable_failure',
			diagnostics: { errors: [retryableError], skipped },
		});
		expect(
			evaluateEnrichmentCompletion({
				artifacts: [],
				errors: [{ ...retryableError, retriable: false }],
				skipped,
			})
		).toMatchObject({
			kind: 'terminal_unresolved',
			diagnostics: { errors: [{ ...retryableError, retriable: false }], skipped },
		});
		expect(evaluateEnrichmentCompletion({ artifacts: [], errors: [], skipped })).toMatchObject({
			kind: 'terminal_unresolved',
			diagnostics: { errors: [], skipped },
		});
	});

	test('bounds retained diagnostics for zero-artifact outcomes', () => {
		const result = evaluateEnrichmentCompletion({
			artifacts: [],
			errors: Array.from({ length: 30 }, (_, index) => ({
				pluginId: `provider-${index}`,
				code: 'validation_error' as const,
				message: 'x'.repeat(1_500),
				retriable: false,
			})),
			skipped: Array.from({ length: 30 }, (_, index) => ({
				pluginId: `skipped-${index}`,
				reason: 'y'.repeat(500),
			})),
		});

		expect(result.kind).toBe('terminal_unresolved');
		if (result.kind !== 'terminal_unresolved') {
			throw new Error('expected terminal unresolved result');
		}
		expect(result.diagnostics.errors).toHaveLength(25);
		expect(result.diagnostics.skipped).toHaveLength(25);
		expect(result.diagnostics.errors[0]?.message).toHaveLength(1_000);
		expect(result.diagnostics.skipped[0]?.reason).toHaveLength(256);
		expect(result.diagnostics).toMatchObject({
			totalErrors: 30,
			totalSkipped: 30,
			errorsTruncated: true,
			skippedTruncated: true,
		});
	});

	test('completes partial enrichment while retaining explicit errors and skips', () => {
		const result = {
			artifacts: [
				{
					artifact_type: 'opengraph',
					data: { title: 'Partial result' },
					meta: {
						pluginId: 'opengraph',
						provider: 'fixture',
						fetchedAt: '2026-08-10T00:00:00.000Z',
					},
				},
			],
			errors: [
				{
					pluginId: 'fixture-provider',
					code: 'upstream_error' as const,
					message: 'retry later',
					retriable: true,
				},
			],
			skipped: [{ pluginId: 'another-provider', reason: 'not applicable' }],
		};

		expect(evaluateEnrichmentCompletion(result)).toEqual({ kind: 'complete' });
		expect(result.errors).toHaveLength(1);
		expect(result.skipped).toHaveLength(1);
	});

	test('keeps full processing scope behavior unchanged', () => {
		const plan = deriveEnrichmentPlan({
			rawInput: 'https://example.com',
			classificationResult: {
				status: 'recognized',
				source: 'runtime',
				schemaType: 'WebSite',
				category: 'thing',
				targetUrl: 'https://example.com',
			},
			parseResult: null,
		});

		expect(evaluateEnrichmentProcessingScope({ plan, scope: 'full' })).toEqual({
			shouldEnrich: true,
			artifactTypes: ['opengraph', 'favicon', 'brand'],
			matchedDomains: [],
		});
	});

	test('allows music scope rows and narrows artifacts to music providers', () => {
		const plan = deriveEnrichmentPlan({
			rawInput: null,
			classificationResult: {
				status: 'recognized',
				source: 'inline_json',
				schemaType: 'MusicRecording',
				category: 'song',
				targetUrl: 'https://open.spotify.com/track/123',
			},
			parseResult: null,
		});

		expect(evaluateEnrichmentProcessingScope({ plan, scope: 'music' })).toEqual({
			shouldEnrich: true,
			artifactTypes: [
				'opengraph',
				'spotify',
				'musicbrainz',
				'apple-music',
				'wikipedia',
				'wikidata',
			],
			matchedDomains: ['music'],
		});
	});

	test('allows podcast scope rows and narrows artifacts to podcast providers', () => {
		const plan = deriveEnrichmentPlan({
			rawInput: null,
			classificationResult: {
				status: 'recognized',
				source: 'runtime',
				schemaType: 'WebPage',
				category: 'thing',
				targetUrl: 'https://podcasts.apple.com/us/podcast/example/id123',
			},
			parseResult: null,
		});

		expect(evaluateEnrichmentProcessingScope({ plan, scope: 'podcasts' })).toEqual({
			shouldEnrich: true,
			artifactTypes: [
				'opengraph',
				'spotify',
				'apple-music',
				'podcast-index',
				'wikipedia',
				'wikidata',
			],
			matchedDomains: ['podcast'],
		});
	});

	test('allows generic Apple Music URLs in music scope', () => {
		const plan = deriveEnrichmentPlan({
			rawInput: null,
			classificationResult: {
				status: 'recognized',
				source: 'runtime',
				schemaType: 'WebPage',
				category: 'thing',
				targetUrl: 'https://music.apple.com/us/album/example/123',
			},
			parseResult: null,
		});

		expect(evaluateEnrichmentProcessingScope({ plan, scope: 'music' })).toEqual({
			shouldEnrich: true,
			artifactTypes: [
				'opengraph',
				'spotify',
				'musicbrainz',
				'apple-music',
				'wikipedia',
				'wikidata',
			],
			matchedDomains: ['music'],
		});
	});

	test('allows www-prefixed podcast provider URLs in podcast scope', () => {
		const applePlan = deriveEnrichmentPlan({
			rawInput: null,
			classificationResult: {
				status: 'recognized',
				source: 'runtime',
				schemaType: 'WebPage',
				category: 'thing',
				targetUrl: 'https://www.podcasts.apple.com/us/podcast/example/id123',
			},
			parseResult: null,
		});
		const podcastIndexPlan = deriveEnrichmentPlan({
			rawInput: null,
			classificationResult: {
				status: 'recognized',
				source: 'runtime',
				schemaType: 'WebPage',
				category: 'thing',
				targetUrl: 'https://www.podcastindex.org/podcast/12345',
			},
			parseResult: null,
		});

		for (const plan of [applePlan, podcastIndexPlan]) {
			expect(evaluateEnrichmentProcessingScope({ plan, scope: 'podcasts' })).toEqual({
				shouldEnrich: true,
				artifactTypes: [
					'opengraph',
					'spotify',
					'apple-music',
					'podcast-index',
					'wikipedia',
					'wikidata',
				],
				matchedDomains: ['podcast'],
			});
		}
	});

	test('skips non-matching rows with an explainable processing scope reason', () => {
		const plan = deriveEnrichmentPlan({
			rawInput: 'https://github.com/0xIntuition/intuition-core',
			classificationResult: {
				status: 'recognized',
				source: 'runtime',
				schemaType: 'SoftwareSourceCode',
				category: 'software',
				targetUrl: 'https://github.com/0xIntuition/intuition-core',
			},
			parseResult: null,
		});

		expect(evaluateEnrichmentProcessingScope({ plan, scope: 'music-and-podcasts' })).toEqual({
			shouldEnrich: false,
			matchedDomains: [],
			reason:
				'Processing scope "music-and-podcasts" skipped enrichment for classification "SoftwareSourceCode" because it does not match music or podcast domains.',
		});
	});
});

test('worker enrichment source retains compact classification provenance', () => {
	const input = buildClassifiedInputFromPlan({
		targetUrl: 'https://www.imdb.com/title/tt1234567',
		structuredDocument: undefined,
		classificationResult: {
			status: 'recognized',
			source: 'raw_input',
			schemaType: 'Movie',
			...{ provider: 'imdb', fallbackStage: 'generic' },
		},
	});
	expect(input?.source).toMatchObject({ provider: 'imdb', fallbackStage: 'generic' });
});

// Alias resolution uses the injected inspection and registry; fixture strings have no Core grammar.
function aliasRegistry() {
	return registryFixture({
		packageVersion: '0.1.0',
		inspect: (iid) =>
			iid.startsWith('alias:')
				? {
						valid: true,
						iid,
						scheme: 'fixture',
						value: iid,
						class: 'A',
						typing: 'unambiguous',
						anchorEligible: true,
					}
				: { valid: false, reason: 'unknown-scheme' },
		classificationForIid: () => undefined,
		providersForIid: () => ['openlibrary', 'wikidata'],
		identifierHintsForIid: (iid) => ({ isbn: iid, wikidata: 'Q42' }),
	});
}

const aliasPrimary = {
	raw: 'primary',
	canonical: 'primary',
	scheme: 'fixture',
	value: 'primary',
	anchorEligible: true,
	provenance: { producer: 'fixture', version: '1' },
};
const aliasClassification = {
	status: 'recognized' as const,
	source: 'fixture',
	identity: aliasPrimary,
	providerPlan: {
		status: 'planned' as const,
		targets: [
			{
				provider: 'openlibrary',
				capabilities: ['openlibrary'],
				identifierHints: [{ kind: 'isbn', value: 'primary-isbn' }],
			},
		],
		provenance: { producer: 'fixture', version: '1' },
	},
};

for (const document of [false, true]) {
	test(`alias hints reach the plugin for a ${document ? 'document-bearing' : 'bare-IID'} atom`, async () => {
		const plan = deriveEnrichmentPlan({
			rawInput: null,
			classificationResult: aliasClassification,
			parseResult: document
				? {
						kind: 'json',
						normalizedInput: '{}',
						identity: aliasPrimary,
						structuredDocument: {
							source: 'inline_json',
							format: 'jsonld',
							topLevelType: 'object',
							schemaType: 'Book',
							data: { name: 'Fixture' },
							urlCandidates: [],
						},
					}
				: null,
			aliasIids: ['alias:one'],
			iidRegistry: aliasRegistry(),
		});
		const input = buildClassifiedInputFromPlan(plan)!;
		const received: unknown[] = [];
		const engine = createEnrichmentEngine({
			plugins: [
				createMockPlugin({
					id: 'openlibrary',
					enrich: async (request) => {
						received.push(request.input.hints?.identifiers);
						return [];
					},
				}),
			],
		});
		await engine.enrich({ input, runtime: 'server' });
		expect(received).toEqual([{ isbn: 'primary-isbn', wikidata: 'Q42' }]);
		expect(plan.identity).toEqual(aliasPrimary);
		expect(plan.droppedAliasHints).toEqual([
			{ iid: 'alias:one', kind: 'isbn', value: 'alias:one', keptValue: 'primary-isbn' },
		]);
	});
}

test('refused aliases are skipped and counted once per distinct IID', () => {
	const plan = deriveEnrichmentPlan({
		rawInput: null,
		parseResult: null,
		classificationResult: aliasClassification,
		iidRegistry: aliasRegistry(),
		aliasIids: ['int:apple-podcasts:123', 'noncanonical', 'unknown', 'unknown', 'primary'],
	});
	expect(plan.skippedAliasIids).toBe(3);
	expect(plan.providerPlan).toEqual(aliasClassification.providerPlan);
});

test('without aliases ClassifiedAtomInput is byte-identical to the existing projection', () => {
	const now = spyOn(Date.prototype, 'toISOString').mockReturnValue('2026-10-16T00:00:00.000Z');
	try {
		const input = { rawInput: null, parseResult: null, classificationResult: aliasClassification };
		const before = buildClassifiedInputFromPlan(deriveEnrichmentPlan(input));
		const after = buildClassifiedInputFromPlan(
			deriveEnrichmentPlan({ ...input, aliasIids: [], iidRegistry: aliasRegistry() })
		);
		expect(JSON.stringify(after)).toBe(JSON.stringify(before));
		expect(before).toEqual({
			atomType: 'unknown',
			jsonLd: { '@context': 'https://schema.org/', '@type': 'Thing' },
			source: {
				classificationEngine: 'backend/workers:kg-classification-result',
				classifiedAt: '2026-10-16T00:00:00.000Z',
			},
			hints: { identifiers: { isbn: 'primary-isbn' } },
		});
	} finally {
		now.mockRestore();
	}
});

test('conflicts between primary targets still throw when aliases are present', () => {
	const classificationResult = {
		...aliasClassification,
		providerPlan: {
			...aliasClassification.providerPlan,
			targets: [
				...aliasClassification.providerPlan.targets,
				{
					provider: 'wikidata',
					capabilities: ['wikidata'],
					identifierHints: [{ kind: 'isbn', value: 'conflict' }],
				},
			],
		},
	};
	expect(() =>
		buildClassifiedInputFromPlan(
			deriveEnrichmentPlan({
				rawInput: null,
				parseResult: null,
				classificationResult,
				aliasIids: ['alias:one'],
				iidRegistry: aliasRegistry(),
			})
		)
	).toThrow('conflicting values');
});

const HANDOFF = join(import.meta.dir, '../../../../tests/fixtures/legacy-mainnet/handoff');
type FixtureCase = {
	name: string;
	rawInput: string | null;
	parseResult: CompactParseResult;
	storedClassificationTargetUrl?: string | null;
};
const fixtures = (await Bun.file(join(HANDOFF, 'cases.json')).json()) as Record<
	'targets' | 'handoff' | 'parity',
	FixtureCase[]
> & {
	cid: string;
	identityPlan: {
		parseResult: CompactParseResult;
		classificationResult: Parameters<typeof deriveEnrichmentPlan>[0]['classificationResult'];
		artifacts: Parameters<typeof buildEnrichmentCompletionPromotedFields>[1];
	};
};
type Snapshot = { enrichmentPlan: unknown; classifiedInput: unknown };
const mainSnapshots = (await Bun.file(join(HANDOFF, 'main-snapshots.json')).json()) as Record<
	'targets' | 'handoff' | 'parity',
	Record<string, Snapshot>
> & { identityPlan: { plan: unknown; promotedFields: unknown } };
const asJson = (value: unknown) => JSON.parse(JSON.stringify(value));
const withoutClassifiedAt = (input: ReturnType<typeof buildClassifiedInputFromPlan>) =>
	input ? asJson({ ...input, source: { ...input.source, classifiedAt: '<classifiedAt>' } }) : input;

function plansFor(entry: FixtureCase) {
	const classification = deriveClassificationPlan({
		parseResult: entry.parseResult,
		rawInput: entry.rawInput,
	});
	const plan = deriveEnrichmentPlan({
		parseResult: entry.parseResult,
		classificationResult: classification.classificationResult,
		rawInput: entry.rawInput,
	});
	return { classification, plan };
}

describe('AC-26: the enrichment planner and the provider handoff (FR-26)', () => {
	for (const entry of fixtures.handoff.slice(0, 3)) {
		test(`${entry.name}: no target, also from a stored classification target`, () => {
			const { plan } = plansFor(entry);
			expect(plan.targetUrl).toBeUndefined();
			const stored = deriveEnrichmentPlan({
				parseResult: entry.parseResult,
				classificationResult: {
					status: 'recognized',
					source: 'inline_json',
					targetUrl: entry.storedClassificationTargetUrl as string,
					targetSource: 'structured_document',
				},
				rawInput: entry.rawInput,
			});
			expect(stored.targetUrl).toBeUndefined();
			// On main the stored target (the vocabulary URL or the image) was used.
			expect(
				(
					mainSnapshots.handoff[entry.name] as Snapshot & {
						enrichmentPlanWithStoredTarget: { targetUrl: string };
					}
				).enrichmentPlanWithStoredTarget.targetUrl
			).toBe(entry.storedClassificationTargetUrl as string);
			for (const candidate of [plan, stored]) {
				const input = buildClassifiedInputFromPlan(candidate);
				expect(input?.jsonLd).not.toHaveProperty('url');
				expect(input?.jsonLd).not.toHaveProperty('sameAs');
				expect(input?.hints ?? {}).not.toHaveProperty('url');
			}
		});
	}

	test('a vocabulary url and three sameAs entries hand only the selected target to providers', () => {
		const entry = fixtures.handoff[3] as FixtureCase;
		const { plan } = plansFor(entry);
		expect(plan.targetUrl).toBe('https://first.example/a');
		const input = buildClassifiedInputFromPlan(plan);
		expect(input?.jsonLd?.url).toBe('https://first.example/a');
		expect(input?.hints?.url).toBe('https://first.example/a');
		expect(input?.jsonLd).not.toHaveProperty('sameAs');
		expect(input?.jsonLd?.name).toBe('Three sameAs');

		// Persisted values keep the document's own url and all three sameAs.
		const ownLinks = {
			url: 'https://schema.org/Thing',
			sameAs: ['https://schema.org/Person', 'https://first.example/a', 'https://second.example/b'],
		};
		const completion = buildParseCompletion({
			result: entry.parseResult,
			ipfs: { cid: fixtures.cid, status: 'resolved' },
		});
		expect(completion.data.structuredDocument?.data).toMatchObject(ownLinks);
		expect(completion.promotedFields.dataResolved).toMatchObject(ownLinks);
		expect(entry.parseResult.structuredDocument?.data).toMatchObject(ownLinks);
		expect(
			buildEnrichmentCompletionPromotedFields(plan, [], completion.data)?.dataResolved
		).toMatchObject(ownLinks);
	});

	test('a schema.org term atom has no target and no classified input', () => {
		const parseResult: CompactParseResult = {
			kind: 'url',
			normalizedInput: 'https://schema.org/keywords',
			canonicalId: 'https://schema.org/keywords',
			remote: { finalUrl: 'https://schema.org/keywords' },
		};
		const plan = deriveEnrichmentPlan({
			parseResult,
			rawInput: 'https://schema.org/keywords',
			classificationResult: {
				status: 'recognized',
				source: 'raw_input',
				schemaType: 'DefinedTerm',
				targetUrl: 'https://schema.org/keywords',
				targetSource: 'raw_input',
			},
		});
		expect(plan.targetUrl).toBeUndefined();
		expect(buildClassifiedInputFromPlan(plan)).toBeNull();
	});
});

describe('AC-31: planning and the handoff match main outside schema.org targets', () => {
	test("a resolved Thing with a Wikipedia url targets it and hands providers main's input", () => {
		const entry = fixtures.parity[0] as FixtureCase;
		const { plan } = plansFor(entry);
		expect(plan.targetUrl).toBe('https://en.wikipedia.org/wiki/Ada_Lovelace');
		expect(withoutClassifiedAt(buildClassifiedInputFromPlan(plan))).toEqual(
			mainSnapshots.parity[entry.name]?.classifiedInput
		);
	});

	for (const entry of fixtures.parity.slice(1)) {
		test(`${entry.name}: plan and classified input equal main`, () => {
			const { plan } = plansFor(entry);
			expect(asJson(plan)).toEqual(mainSnapshots.parity[entry.name]?.enrichmentPlan);
			expect(withoutClassifiedAt(buildClassifiedInputFromPlan(plan))).toEqual(
				mainSnapshots.parity[entry.name]?.classifiedInput
			);
		});
	}

	test('the non-schema.org document still hands its sameAs and the URL atom its raw-input target', () => {
		const [, otherDocument, urlAtom] = fixtures.parity as FixtureCase[];
		expect(
			buildClassifiedInputFromPlan(plansFor(otherDocument as FixtureCase).plan)?.jsonLd?.sameAs
		).toEqual(['https://example.org/alt', 'https://example.org/alt-2']);
		expect(plansFor(urlAtom as FixtureCase).plan.targetUrl).toBe('https://example.org/article/');
	});
});

describe('AC-25: enrichment completion promotes an IPFS document only from a verified parse (FR-20)', () => {
	const cid = fixtures.cid;
	const dirty = {
		'@context': 'https://schema.org/',
		'@type': 'Person',
		name: '  Ada  ',
		description: ' Mathematician ',
		image: '',
		url: 'null',
	};
	const ipfsResult = (extra: Partial<CompactParseResult>): CompactParseResult => ({
		kind: 'ipfs',
		normalizedInput: `ipfs://${cid}`,
		identifiers: { cid },
		structuredDocument: {
			source: 'resolved_ipfs',
			format: 'jsonld',
			topLevelType: 'object',
			schemaType: 'Person',
			urlCandidates: [],
			data: dirty,
		},
		...extra,
	});
	const artifact = {
		artifact_type: 'wikipedia',
		data: { title: 'Provider title', extract: 'Provider extract' },
		meta: { pluginId: 'wikipedia', provider: 'wikipedia', fetchedAt: '2026-12-04T00:00:00.000Z' },
	};
	const identity = {
		raw: `ipfs://${cid}`,
		canonical: `int:ipfs:${cid}`,
		scheme: 'ipfs',
		value: cid,
		anchorEligible: true,
		provenance: { producer: 'adapter', version: 'test' },
	};
	const planFor = (parseResult: CompactParseResult, withIdentity = false) =>
		deriveEnrichmentPlan({
			parseResult,
			rawInput: `ipfs://${cid}`,
			classificationResult: {
				status: 'recognized',
				source: 'resolved_ipfs',
				schemaType: 'Person',
				...(withIdentity ? { identity } : {}),
			},
		});

	const unverified: [string, CompactParseResult][] = [
		['a previous-shape result with no ipfs field', ipfsResult({})],
		['ipfs.status pending', ipfsResult({ ipfs: { cid, status: 'pending' }, revision: 4 })],
		[
			'ipfs.status unavailable',
			ipfsResult({ ipfs: { cid, status: 'unavailable', reason: 'not_found' }, revision: 4 }),
		],
		[
			'ipfs.status rejected',
			ipfsResult({ ipfs: { cid, status: 'rejected', reason: 'path_unsupported' }, revision: 4 }),
		],
		[
			'a structured document of another source',
			ipfsResult({
				ipfs: { cid, status: 'resolved' },
				revision: 4,
				structuredDocument: {
					source: 'resolved_url',
					format: 'jsonld',
					topLevelType: 'object',
					urlCandidates: [],
					data: dirty,
				},
			}),
		],
		[
			'resolved with no structured document',
			{
				...ipfsResult({ ipfs: { cid, status: 'resolved' }, revision: 4 }),
				structuredDocument: undefined,
			},
		],
	];
	for (const [name, parseResult] of unverified) {
		test(`${name}: neither field is supplied, with or without an identity plan`, () => {
			expect(
				buildEnrichmentCompletionPromotedFields(planFor(parseResult), [artifact], parseResult)
			).toBeUndefined();
			expect(
				buildEnrichmentCompletionPromotedFields(planFor(parseResult, true), [artifact], parseResult)
			).toBeUndefined();
		});
	}

	test('a verified result promotes the normalized document and its name and description', () => {
		const parseResult = ipfsResult({ ipfs: { cid, status: 'resolved' }, revision: 4 });
		for (const withIdentity of [false, true]) {
			const promoted = buildEnrichmentCompletionPromotedFields(
				planFor(parseResult, withIdentity),
				[artifact],
				parseResult
			);
			expect(promoted).toEqual({
				dataResolved: {
					'@context': 'https://schema.org',
					'@type': 'Person',
					name: 'Ada',
					description: 'Mathematician',
				},
				searchText: 'Ada Mathematician',
			});
			expect(promoted?.searchText).not.toContain(cid);
			// The attestation rule: normalizing the stored document yields data_resolved.
			expect(normalizeLegacyDocument(parseResult.structuredDocument?.data)).toEqual(
				promoted?.dataResolved
			);
		}
		expect(parseResult.structuredDocument?.data).toEqual(dirty);
	});

	test('a structured-document promotion of another kind is normalized', () => {
		const parseResult: CompactParseResult = {
			kind: 'json',
			normalizedInput: JSON.stringify(dirty),
			structuredDocument: {
				source: 'inline_json',
				format: 'jsonld',
				topLevelType: 'object',
				urlCandidates: [],
				data: dirty,
			},
		};
		const promoted = buildEnrichmentCompletionPromotedFields(
			deriveEnrichmentPlan({
				parseResult,
				rawInput: null,
				classificationResult: { status: 'recognized', source: 'inline_json' },
			}),
			[],
			parseResult
		);
		expect(promoted?.dataResolved).not.toHaveProperty('image');
		expect(promoted?.dataResolved).not.toHaveProperty('url');
		expect(promoted?.searchText).toBe('Ada Mathematician');
	});

	test('a non-IPFS identity plan with no structured document promotes what main promoted', () => {
		const { parseResult, classificationResult, artifacts } = fixtures.identityPlan;
		const plan = deriveEnrichmentPlan({ parseResult, classificationResult, rawInput: null });
		expect(asJson(plan)).toEqual(mainSnapshots.identityPlan.plan);
		expect(asJson(buildEnrichmentCompletionPromotedFields(plan, artifacts, parseResult))).toEqual(
			mainSnapshots.identityPlan.promotedFields
		);
		expect(buildEnrichmentCompletionPromotedFields(plan, [], parseResult)).toBeUndefined();
	});
});
