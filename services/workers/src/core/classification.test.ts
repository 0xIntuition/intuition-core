import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { classificationResultSchema } from '@0xintuition/atom-classification';
import {
	buildDefinedTermPromotedFields,
	deriveClassificationPlan,
	deriveClassificationResultFromRuntime,
	deriveIidClassificationResult,
	resolveClassificationType,
	type WorkerClassificationResult,
} from './classification';
import type { CompactParseResult } from './parse';

describe('KG classification core', () => {
	test('classifies recognized structured JSON-LD without invoking runtime', () => {
		const plan = deriveClassificationPlan({
			rawInput: null,
			parseResult: {
				kind: 'json',
				normalizedInput: '{}',
				structuredDocument: {
					source: 'inline_json',
					format: 'jsonld',
					topLevelType: 'object',
					schemaType: 'WebSite',
					data: {
						'@context': 'https://schema.org',
						'@type': 'WebSite',
						url: 'https://example.com',
					},
					urlCandidates: [{ field: 'url', url: 'https://example.com' }],
				},
			},
		});

		expect(plan.usesStructuredDocument).toBe(true);
		expect(plan.runtimeInput).toBeUndefined();
		expect(plan.classificationResult).toMatchObject({
			status: 'recognized',
			schemaType: 'WebSite',
			targetUrl: 'https://example.com',
			targetSource: 'structured_document',
		});
	});

	test('falls back to remote URL when structured JSON-LD has no URL candidate', () => {
		const plan = deriveClassificationPlan({
			rawInput: 'https://example.com/page',
			parseResult: {
				kind: 'url',
				normalizedInput: 'https://example.com/page',
				canonicalId: 'https://example.com/page',
				remote: {
					finalUrl: 'https://example.com/final',
					contentType: 'application/ld+json',
					subtype: 'json_document',
				},
				structuredDocument: {
					source: 'resolved_url',
					format: 'jsonld',
					topLevelType: 'object',
					schemaType: 'WebSite',
					data: { '@type': 'WebSite', name: 'Example' },
					urlCandidates: [],
				},
			},
		});

		expect(plan.classificationResult).toMatchObject({
			status: 'recognized',
			schemaType: 'WebSite',
			targetUrl: 'https://example.com/final',
			targetSource: 'remote_final_url',
		});
	});

	test('uses sameAs as structured target when URL candidates are unavailable', () => {
		const plan = deriveClassificationPlan({
			rawInput: null,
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

		expect(plan.classificationResult).toMatchObject({
			status: 'recognized',
			schemaType: 'MusicRecording',
			targetUrl: 'https://open.spotify.com/track/1qbmS6ep2hbBRaEZFpn7BX',
			targetSource: 'structured_document_same_as',
		});
	});

	test('promotes stable classification type with Unknown fallback', () => {
		expect(
			resolveClassificationType({ schemaType: 'MusicRecording' } as WorkerClassificationResult)
		).toBe('MusicRecording');
		expect(resolveClassificationType({ category: 'thing' } as WorkerClassificationResult)).toBe(
			'thing'
		);
		expect(resolveClassificationType({ status: 'not_applicable', source: 'raw_input' })).toBe(
			'Unknown'
		);
	});
});

const ladderProjection = {
	primary: { rung: 'handle', iid: 'int:spotify:album:fixture' },
	rungs: [],
	provenance: { producer: 'fake-ladder', version: '1.2.3' },
};
const ladder = {
	projectIdentityRungs: (_input: unknown) => ladderProjection,
	isPlainWdPrimaryAllowed: () => false,
};

test('attaches rung projection to IID classification when semantic context exists', () => {
	const result = deriveIidClassificationResult({
		identity: {
			raw: 'isbn',
			canonical: 'int:isbn:9780684832722',
			scheme: 'isbn',
			value: '9780684832722',
			anchorEligible: true,
			provenance: ladderProjection.provenance,
		},
		resolution: {
			identityDecision: {
				status: 'classified',
				schemaType: 'Book',
				provenance: ladderProjection.provenance,
			},
			providerPlan: { status: 'unsupported', targets: [], provenance: ladderProjection.provenance },
		},
		ladder,
	});
	expect(result.identityRungs).toEqual(ladderProjection);
});

test('passes plugin canonical identity and semantic context at the runtime conversion boundary', () => {
	let received: unknown;
	const result = deriveClassificationResultFromRuntime({
		classification: {
			resolved: {
				atoms: [
					{
						schemaType: 'MusicAlbum',
						category: 'thing',
						canonicalId: 'spotify:album:fixture',
						hints: { identifiers: { gtin: '123' } },
					},
				],
			},
		} as unknown as Parameters<typeof deriveClassificationResultFromRuntime>[0]['classification'],
		targetUrl: 'https://open.spotify.com/album/fixture',
		targetSource: 'raw_input',
		ladder: {
			...ladder,
			projectIdentityRungs: (input) => {
				received = input;
				return ladderProjection;
			},
		},
	});
	expect(received).toMatchObject({
		schemaType: 'MusicAlbum',
		category: 'thing',
		providerCanonicalId: 'spotify:album:fixture',
		identifiers: { gtin: '123' },
	});
	expect(result.identityRungs).toEqual(ladderProjection);
});

function provenanceFixture() {
	return classificationResultSchema.parse({
		ok: true,
		status: 'complete',
		contractVersion: 'cpkg-02',
		runtime: 'server',
		mode: 'server-only',
		classificationSessionId: 'fixture',
		policy: {
			runClientClassification: false,
			runServerEnrichment: true,
			runDedupe: false,
			runAiFallback: false,
			includeProvenance: false,
			requestedServerTiers: [],
		},
		message: 'Fixture',
		receivedAt: '2026-01-01T00:00:00.000Z',
		resolved: {
			resolverId: 'imdb',
			resolverChain: ['imdb'],
			dedupeKey: 'fixture',
			fallbackUsed: true,
			atoms: [
				{
					category: 'thing',
					schemaType: 'Movie',
					title: 'IMDb Title tt1234567',
					source: 'fixture',
					metadata: { provider: 'imdb', fallbackStage: 'generic' },
				},
			],
		},
		debug: {
			inputPreview: 'fixture',
			hasClientHints: false,
			requestedPluginIds: [],
			requestedServerTiers: [],
		},
	});
}

test('runtime compaction carries provider fallback provenance', () => {
	const classification = provenanceFixture();
	expect(
		deriveClassificationResultFromRuntime({
			classification,
			targetUrl: 'https://www.imdb.com/title/tt1234567',
			targetSource: 'raw_input',
		})
	).toMatchObject({ provider: 'imdb', fallbackStage: 'generic' });
});

test('runtime provenance prefers bounded atom metadata over canonical metadata', () => {
	const classification = provenanceFixture();
	classification.resolved!.atoms[0]!.metadata = {
		provider: ' spotify-web-api ',
		fallbackStage: 'resolved',
	};
	classification.resolved!.publishable = [
		{
			type: 'Movie',
			data: {},
			meta: { pluginId: 'spotify', provider: 'spotify', fetchedAt: '2026-01-01T00:00:00.000Z' },
		},
	];
	const compact = deriveClassificationResultFromRuntime({
		classification,
		targetUrl: undefined,
		targetSource: undefined,
	});
	expect(compact).toMatchObject({ provider: 'spotify-web-api', fallbackStage: 'resolved' });
});

test('runtime provenance falls back to resolver and domain metadata and rejects long fields', () => {
	const classification = provenanceFixture();
	classification.resolved!.atoms[0]!.metadata = {
		provider: 'x'.repeat(129),
		fallbackStage: 'x'.repeat(65),
	};
	classification.classification = {
		type: 'url',
		subtype: 'track',
		confidence: 1,
		domain: 'spotify',
		meta: { platformResolver: { domain: ' spotify-web-api ', fallbackStage: 'generic' } },
	};
	const compact = () =>
		deriveClassificationResultFromRuntime({
			classification,
			targetUrl: undefined,
			targetSource: undefined,
		});
	expect(compact()).not.toHaveProperty('provider');
	expect(compact()).not.toHaveProperty('fallbackStage');
	classification.resolved!.atoms[0]!.metadata = {};
	expect(compact()).toMatchObject({ provider: 'spotify-web-api', fallbackStage: 'generic' });
	classification.classification!.meta.platformResolver = [];
	expect(compact().provider).toBe('spotify');
	expect(compact()).not.toHaveProperty('fallbackStage');
	classification.classification!.domain = '';
	expect(compact()).not.toHaveProperty('provider');
});

const HANDOFF = join(import.meta.dir, '../../../../tests/fixtures/legacy-mainnet/handoff');
type FixtureCase = { name: string; rawInput: string | null; parseResult: CompactParseResult };
const fixtures = (await Bun.file(join(HANDOFF, 'cases.json')).json()) as Record<
	'targets' | 'handoff' | 'parity',
	FixtureCase[]
>;
const mainSnapshots = (await Bun.file(join(HANDOFF, 'main-snapshots.json')).json()) as Record<
	'targets' | 'handoff' | 'parity',
	Record<string, { classificationPlan: unknown }>
>;
const asJson = (value: unknown) => JSON.parse(JSON.stringify(value));

function schemaOrgDocument(data: Record<string, unknown>): CompactParseResult {
	return {
		kind: 'json',
		normalizedInput: JSON.stringify(data),
		structuredDocument: {
			source: 'inline_json',
			format: 'jsonld',
			topLevelType: 'object',
			...(typeof data['@type'] === 'string' ? { schemaType: data['@type'] } : {}),
			urlCandidates: [],
			data,
		},
	};
}

describe('AC-26: the classification planner takes a schema.org target from FR-21 alone', () => {
	for (const entry of fixtures.handoff.slice(0, 3)) {
		test(`${entry.name}: no target and no target source`, () => {
			const plan = deriveClassificationPlan({
				parseResult: entry.parseResult,
				rawInput: entry.rawInput,
			});
			expect(plan.targetUrl).toBeUndefined();
			expect(plan.targetSource).toBeUndefined();
			expect(plan.classificationResult).not.toHaveProperty('targetUrl');
			expect(plan.classificationResult).not.toHaveProperty('targetSource');
		});
	}

	test('a URL atom with a schema.org document never falls back to its own address', () => {
		const entry = fixtures.handoff[2] as FixtureCase;
		expect(entry.parseResult.kind).toBe('url');
		for (const candidate of [
			entry.parseResult.remote?.finalUrl,
			entry.parseResult.canonicalId,
			entry.rawInput,
		]) {
			expect(candidate?.startsWith('https://')).toBe(true);
		}
		expect(
			deriveClassificationPlan({ parseResult: entry.parseResult, rawInput: entry.rawInput })
				.targetUrl
		).toBeUndefined();
	});

	test('a vocabulary url and three sameAs entries target the first non-vocabulary entry', () => {
		const entry = fixtures.handoff[3] as FixtureCase;
		const plan = deriveClassificationPlan({
			parseResult: entry.parseResult,
			rawInput: entry.rawInput,
		});
		expect(plan.targetUrl).toBe('https://first.example/a');
		expect(plan.targetSource).toBe('structured_document_same_as');
	});
});

describe('AC-31: other documents and URL atoms plan as on main', () => {
	for (const entry of fixtures.parity.slice(1)) {
		test(entry.name, () => {
			const plan = deriveClassificationPlan({
				parseResult: entry.parseResult,
				rawInput: entry.rawInput,
			});
			expect(asJson(plan)).toEqual(mainSnapshots.parity[entry.name]?.classificationPlan);
		});
	}

	test("a document without a schema.org context keeps main's target", () => {
		const entry = fixtures.targets.find((candidate) =>
			candidate.name.includes('without a schema.org')
		);
		const plan = deriveClassificationPlan({
			parseResult: (entry as FixtureCase).parseResult,
			rawInput: null,
		});
		expect(asJson(plan)).toEqual(
			mainSnapshots.targets[(entry as FixtureCase).name]?.classificationPlan
		);
	});
});

describe('AC-30: a schema.org Thing is refined from its target URL (FR-25)', () => {
	test('a Thing whose url is a GitHub repository becomes SoftwareSourceCode with the refinement', () => {
		const url = 'https://github.com/0xIntuition/intuition-core';
		const plan = deriveClassificationPlan({
			parseResult: schemaOrgDocument({
				'@context': 'https://schema.org',
				'@type': 'Thing',
				name: 'Intuition Core',
				url,
			}),
			rawInput: null,
		});
		expect(plan.usesStructuredDocument).toBe(true);
		expect(plan.runtimeInput).toBeUndefined();
		expect(plan.classificationResult).toEqual({
			status: 'recognized',
			source: 'inline_json',
			format: 'jsonld',
			topLevelType: 'object',
			schemaType: 'SoftwareSourceCode',
			category: 'software',
			knownType: true,
			targetUrl: url,
			targetSource: 'structured_document',
			refinement: { from: 'Thing', by: 'url-pattern', url },
		});
		expect(resolveClassificationType(plan.classificationResult)).toBe('SoftwareSourceCode');
	});

	test('a Thing refined from a sameAs target records that URL', () => {
		const url = 'https://open.spotify.com/track/1qbmS6ep2hbBRaEZFpn7BX';
		const plan = deriveClassificationPlan({
			parseResult: schemaOrgDocument({
				'@context': 'http://schema.org/',
				'@type': 'Thing',
				url: 'https://schema.org/Thing',
				sameAs: [url],
			}),
			rawInput: null,
		});
		expect(plan.classificationResult).toMatchObject({
			schemaType: 'MusicRecording',
			category: 'song',
			refinement: { from: 'Thing', by: 'url-pattern', url },
		});
	});

	test('a Thing whose url is a company home page stays Thing', () => {
		const plan = deriveClassificationPlan({
			parseResult: schemaOrgDocument({
				'@context': 'https://schema.org',
				'@type': 'Thing',
				url: 'https://www.intuition.systems/',
			}),
			rawInput: null,
		});
		expect(plan.classificationResult.schemaType).toBe('Thing');
		expect(plan.classificationResult).not.toHaveProperty('refinement');
		expect(plan.runtimeInput).toBeUndefined();
	});

	test('a Person whose url is a social profile stays Person', () => {
		const plan = deriveClassificationPlan({
			parseResult: schemaOrgDocument({
				'@context': 'https://schema.org',
				'@type': 'Person',
				url: 'https://x.com/intuition',
			}),
			rawInput: null,
		});
		expect(plan.classificationResult.schemaType).toBe('Person');
		expect(plan.classificationResult).not.toHaveProperty('refinement');
		expect(plan.runtimeInput).toBeUndefined();
	});

	test('only a schema.org document whose @type is exactly Thing is refined', () => {
		const url = 'https://github.com/0xIntuition/intuition-core';
		for (const data of [
			{ '@context': 'https://schema.org', '@type': ' Thing', url },
			{ '@context': 'https://schema.org', '@type': 'schema:Thing', url },
			{ '@context': 'https://schema.org', '@type': ['Thing'], url },
			{ '@context': 'https://example.com/vocab', '@type': 'Thing', url },
		]) {
			const plan = deriveClassificationPlan({
				parseResult: schemaOrgDocument(data),
				rawInput: null,
			});
			expect(plan.classificationResult).not.toHaveProperty('refinement');
			expect(plan.classificationResult.schemaType).not.toBe('SoftwareSourceCode');
		}
	});
});

describe('FR-23: schema.org vocabulary term atoms', () => {
	const termParse: CompactParseResult = {
		kind: 'url',
		normalizedInput: 'https://schema.org/keywords',
		canonicalId: 'https://schema.org/keywords',
		remote: { finalUrl: 'https://schema.org/keywords', contentType: 'text/html' },
	};

	test('the plan classifies the term offline and has no target', () => {
		const plan = deriveClassificationPlan({
			parseResult: termParse,
			rawInput: 'https://schema.org/keywords',
		});
		expect(plan.runtimeInput).toBe('https://schema.org/keywords');
		expect(plan.targetUrl).toBeUndefined();
		expect(plan.targetSource).toBeUndefined();
		expect(plan.classificationResult).toEqual({ status: 'not_applicable', source: 'raw_input' });
	});

	test("the DefinedTerm document and search text are exactly FR-23's", () => {
		const promoted = buildDefinedTermPromotedFields({
			rawInput: 'https://schema.org/keywords',
			classificationResult: {
				status: 'recognized',
				source: 'raw_input',
				schemaType: 'DefinedTerm',
			},
		});
		expect(JSON.stringify(promoted?.dataResolved)).toBe(
			'{"@context":"https://schema.org","@type":"DefinedTerm","name":"keywords","termCode":"keywords","inDefinedTermSet":"https://schema.org","url":"https://schema.org/keywords"}'
		);
		expect(promoted?.searchText).toBe('keywords https://schema.org/keywords');
		expect(
			buildDefinedTermPromotedFields({
				rawInput: ' http://www.schema.org/FollowAction ',
				classificationResult: {
					status: 'recognized',
					source: 'raw_input',
					schemaType: 'DefinedTerm',
				},
			})?.dataResolved.url
		).toBe('https://schema.org/FollowAction');
	});

	test('nothing is promoted for another type or another input', () => {
		expect(
			buildDefinedTermPromotedFields({
				rawInput: 'https://schema.org/keywords',
				classificationResult: { status: 'recognized', source: 'raw_input', schemaType: 'WebSite' },
			})
		).toBeUndefined();
		expect(
			buildDefinedTermPromotedFields({
				rawInput: 'https://example.org/keywords',
				classificationResult: {
					status: 'recognized',
					source: 'raw_input',
					schemaType: 'DefinedTerm',
				},
			})
		).toBeUndefined();
		expect(
			buildDefinedTermPromotedFields({
				rawInput: null,
				classificationResult: {
					status: 'recognized',
					source: 'raw_input',
					schemaType: 'DefinedTerm',
				},
			})
		).toBeUndefined();
	});
});
