/**
 * Offline conformance suite for legacy schema.org atoms (AC-11, AC-25, AC-27
 * to AC-31). It runs the parse, classification and enrichment worker
 * functions of `services/workers` over one in-memory node per case, with
 * every DNS lookup, HTTP(S) request and `fetch` recorded and refused. It
 * asserts on what those mocks recorded and claims nothing about requests
 * outside them.
 *
 * `@0xintuition/database-kg/actions` is replaced, for this file only, by an
 * in-memory implementation of the actions the three workers call; the
 * originals are restored in `afterAll`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as dns from 'node:dns';
import * as dnsPromises from 'node:dns/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import { createMockArtifact, createMockPlugin } from '@0xintuition/atom-enrichment/testing';
import * as realActions from '../../packages/database-kg/src/actions/index';
import * as runtimeModule from '../../services/atom-services/src/service/runtime';
import { deriveClassificationPlan } from '../../services/workers/src/core/classification';
import { deriveEnrichmentPlan } from '../../services/workers/src/core/enrichment';
import { normalizeLegacyDocument } from '../../services/workers/src/core/legacy-document';
import type { CompactParseResult } from '../../services/workers/src/core/parse';
import { CircuitBreaker } from '../../services/workers/src/shared/circuit-breaker';
import { loadWorkerConfig } from '../../services/workers/src/shared/config';
import type { Logger } from '../../services/workers/src/shared/logger';
import { WorkerMetrics } from '../../services/workers/src/shared/metrics';
import { Heartbeat } from '../../services/workers/src/shared/watchdog';

// ---------------------------------------------------------------------------
// Transports: record and refuse every request.
// ---------------------------------------------------------------------------

const originalTransports = {
	dns: { ...dns },
	dnsPromises: { ...dnsPromises },
	http: { ...http },
	https: { ...https },
	fetch: globalThis.fetch,
};
const requests: string[] = [];
const refuse = (label: string): never => {
	requests.push(label);
	throw new Error('offline conformance transport');
};

// ---------------------------------------------------------------------------
// In-memory KG: one map of nodes, the IPFS cache and stored artifacts.
// ---------------------------------------------------------------------------

type Stage = 'parse' | 'classification' | 'enrichment';
type StoredNode = Record<string, unknown> & { id: string; processingMeta: Record<string, unknown> };
type CacheRow = {
	cid: string;
	status: 'pending' | 'resolved' | 'unavailable';
	codec: string;
	block: Uint8Array | null;
	lastOutcome: string | null;
};

const nodes = new Map<string, StoredNode>();
const cache = new Map<string, CacheRow>();
const artifacts: { nodeId: string; artifactKind: string }[] = [];
let settledStage: ((stage: Stage) => void) | undefined;
let runs = 0;

const statusKey = (stage: Stage) => `${stage}Status`;
const attemptsKey = (stage: Stage) => `${stage}Attempts`;
const runIdKey = (stage: Stage) => `${stage}RunId`;

function claimable(
	node: StoredNode,
	stage: Stage,
	prerequisite?: { stage: Stage; status?: string }
) {
	const status = node[statusKey(stage)];
	const ready = status === 'pending' || status === 'failed';
	return (
		ready &&
		(!prerequisite || node[statusKey(prerequisite.stage)] === (prerequisite.status ?? 'completed'))
	);
}

function settle(
	stage: Stage,
	input: { nodeId: string; runId: string },
	patch: Record<string, unknown>
): StoredNode {
	const node = nodes.get(input.nodeId);
	if (
		!node ||
		node[statusKey(stage)] !== 'processing' ||
		node.processingMeta[runIdKey(stage)] !== input.runId
	) {
		throw new Error('Processing stage is not claimed by this run.');
	}
	Object.assign(node, patch);
	queueMicrotask(() => settledStage?.(stage));
	return structuredClone(node);
}

function promoted(fields: Record<string, unknown> | undefined): Record<string, unknown> {
	const patch: Record<string, unknown> = {};
	for (const key of ['dataResolved', 'searchText', 'classificationType', 'rawType', 'iid']) {
		if (fields?.[key] !== undefined) patch[key] = structuredClone(fields[key]);
	}
	return patch;
}

async function completeStage(
	_db: unknown,
	input: {
		stage: Stage;
		nodeId: string;
		runId: string;
		data?: unknown;
		promotedFields?: Record<string, unknown>;
	}
) {
	const resultKey =
		input.stage === 'parse'
			? 'parseResult'
			: input.stage === 'classification'
				? 'classificationResult'
				: undefined;
	return settle(input.stage, input, {
		[statusKey(input.stage)]: 'completed',
		...(resultKey && input.data !== undefined ? { [resultKey]: structuredClone(input.data) } : {}),
		...promoted(input.promotedFields),
	});
}

const fakeActions = {
	async inKgTransaction<T>(db: unknown, run: (tx: unknown) => Promise<T>) {
		return run(db);
	},
	async getNodeForProcessing(_db: unknown, nodeId: string) {
		const node = nodes.get(nodeId);
		return node ? structuredClone(node) : null;
	},
	async listNodeProcessingCandidates(
		_db: unknown,
		input: { stage: Stage; prerequisiteStage?: { stage: Stage; status?: string } }
	) {
		return [...nodes.values()]
			.filter((node) => claimable(node, input.stage, input.prerequisiteStage))
			.map((node) => ({ id: node.id }));
	},
	async claimNodeProcessingStage(
		_db: unknown,
		input: { stage: Stage; nodeId: string; prerequisiteStage?: { stage: Stage; status?: string } }
	) {
		const node = nodes.get(input.nodeId);
		if (!node || !claimable(node, input.stage, input.prerequisiteStage)) {
			return null;
		}
		runs += 1;
		node[statusKey(input.stage)] = 'processing';
		node[attemptsKey(input.stage)] = Number(node[attemptsKey(input.stage)] ?? 0) + 1;
		node.processingMeta = { ...node.processingMeta, [runIdKey(input.stage)]: `run-${runs}` };
		return structuredClone(node);
	},
	completeNodeProcessingStage: completeStage,
	completeNodeClassificationWithIdentity: completeStage,
	async completeNodeEnrichmentStageWithArtifacts(
		_db: unknown,
		input: {
			nodeId: string;
			runId: string;
			artifacts: { artifactKind: string }[];
			promotedFields?: Record<string, unknown>;
		}
	) {
		for (const artifact of input.artifacts) {
			artifacts.push({ nodeId: input.nodeId, artifactKind: artifact.artifactKind });
		}
		const node = settle('enrichment', input, {
			enrichmentStatus: 'completed',
			enrichmentCompletion: structuredClone(input.promotedFields ?? {}),
			...promoted(input.promotedFields),
		});
		return { node, artifactIds: input.artifacts.map((_, index) => `artifact-${index}`) };
	},
	async failNodeProcessingStage(
		_db: unknown,
		input: { stage: Stage; nodeId: string; runId: string; error: unknown }
	) {
		return settle(input.stage, input, {
			[statusKey(input.stage)]: 'failed',
			[`${input.stage}Error`]: input.error,
		});
	},
	async markNodeProcessingStageSkipped(
		_db: unknown,
		input: { stage: Stage; nodeId: string; runId: string; reason: string }
	) {
		return settle(input.stage, input, {
			[statusKey(input.stage)]: 'skipped',
			[`${input.stage}Error`]: { code: 'SKIPPED', message: input.reason },
		});
	},
	async markNodeProcessingStagesSkipped(_db: unknown, input: { nodeId: string; stages: Stage[] }) {
		const node = nodes.get(input.nodeId);
		for (const stage of input.stages) {
			if (node) node[statusKey(stage)] = 'skipped';
		}
	},
	async listNodeIdentifierIids() {
		return [];
	},
	async reapStuckProcessingNodes() {
		return { reaped: 0, ids: [] };
	},
	async releaseClaimedProcessingStageLeases() {
		return { released: 0, ids: [] };
	},
	async getIpfsDocument(_db: unknown, input: { cid: string }) {
		const row = cache.get(input.cid);
		return row ? { ...row } : null;
	},
	async insertPendingIpfsDocument(_db: unknown, input: { cid: string; codec: string }) {
		if (cache.has(input.cid)) return { inserted: false };
		cache.set(input.cid, {
			cid: input.cid,
			status: 'pending',
			codec: input.codec,
			block: null,
			lastOutcome: null,
		});
		return { inserted: true };
	},
	async resetCorruptIpfsDocument(_db: unknown, input: { cid: string }) {
		const row = cache.get(input.cid);
		if (row?.status !== 'resolved') return { reset: false };
		Object.assign(row, { status: 'pending', block: null, lastOutcome: 'cache_corrupt' });
		return { reset: true };
	},
};

const ACTIONS_MODULE = '../../packages/database-kg/src/actions/index.ts';
const originalActions = { ...realActions };
mock.module(ACTIONS_MODULE, () => ({ ...originalActions, ...fakeActions }));

const { runKgParsingWorker, KG_PARSE_ACTIONS } = await import(
	'../../services/workers/src/kg/atom-parsing/index'
);
const { runKgClassificationWorker } = await import(
	'../../services/workers/src/kg/atom-classification/index'
);
const { runKgEnrichmentWorker } = await import(
	'../../services/workers/src/kg/atom-enrichment/index'
);
const parseActions = {
	...KG_PARSE_ACTIONS,
	...fakeActions,
} as unknown as typeof KG_PARSE_ACTIONS;

beforeAll(() => {
	mock.module('node:dns/promises', () => ({
		...originalTransports.dnsPromises,
		lookup: async (host: string) => refuse(`dns:${host}`),
	}));
	mock.module('node:dns', () => ({
		...originalTransports.dns,
		lookup: (host: string) => refuse(`dns:${host}`),
	}));
	mock.module('node:http', () => ({
		...originalTransports.http,
		request: () => refuse('http'),
		get: () => refuse('http'),
	}));
	mock.module('node:https', () => ({
		...originalTransports.https,
		request: () => refuse('https'),
		get: () => refuse('https'),
	}));
	globalThis.fetch = (async (input: unknown) =>
		refuse(`fetch:${String(input)}`)) as unknown as typeof fetch;
});

afterAll(() => {
	mock.module('node:dns/promises', () => originalTransports.dnsPromises);
	mock.module('node:dns', () => originalTransports.dns);
	mock.module('node:http', () => originalTransports.http);
	mock.module('node:https', () => originalTransports.https);
	globalThis.fetch = originalTransports.fetch;
	mock.module(ACTIONS_MODULE, () => originalActions);
});

beforeEach(() => {
	nodes.clear();
	cache.clear();
	artifacts.length = 0;
	requests.length = 0;
});

// ---------------------------------------------------------------------------
// Running the stages
// ---------------------------------------------------------------------------

const logger: Logger = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };
const config = loadWorkerConfig({
	WORKERS_CACHE_PROVIDER: 'none',
	WORKERS_PARSE_REMOTE_FETCH: 'true',
});
const DB = { conformance: 'db' } as never;

function seed(data: string): string {
	const id = `0x${(nodes.size + 1).toString(16).padStart(64, '0')}`;
	nodes.set(id, {
		id,
		data,
		dataHex: null,
		iid: null,
		rawType: 'string',
		dataResolved: null,
		searchText: null,
		classificationType: null,
		parseStatus: 'pending',
		parseAttempts: 0,
		parseResult: null,
		classificationStatus: 'pending',
		classificationAttempts: 0,
		classificationResult: null,
		enrichmentStatus: 'pending',
		enrichmentAttempts: 0,
		processingMeta: {},
	});
	return id;
}

const captured: { input: string; remoteFetch: boolean | undefined; keys: string[] }[] = [];

async function runStage(stage: Stage): Promise<number> {
	const controller = new AbortController();
	const before = requests.length;
	settledStage = (settled) => {
		if (settled === stage) controller.abort();
	};
	const timeout = setTimeout(() => controller.abort(), 5_000);
	const common = {
		db: DB,
		config,
		logger,
		metrics: new WorkerMetrics(),
		signal: controller.signal,
		heartbeat: new Heartbeat(`conformance-${stage}`),
		circuits: {
			database: new CircuitBreaker({ name: 'database', failureThreshold: 100, resetAfterMs: 1 }),
			runtime: new CircuitBreaker({ name: 'runtime', failureThreshold: 100, resetAfterMs: 1 }),
		},
	};
	try {
		if (stage === 'parse') {
			const { parseAtom } = await import('@0xintuition/atom-parser/parse');
			await runKgParsingWorker({
				...common,
				actions: parseActions,
				parseAtom: (input, options) => {
					captured.push({
						input,
						remoteFetch: options.remoteFetch,
						keys: Object.keys(options),
					});
					return parseAtom(input, options);
				},
			});
		} else if (stage === 'classification') {
			await runKgClassificationWorker(common);
		} else {
			await runKgEnrichmentWorker(common);
		}
	} finally {
		clearTimeout(timeout);
		settledStage = undefined;
	}
	return requests.length - before;
}

/** Wraps the enrichment runtime so the configured preset is one successful provider. */
function withSuccessfulProvider() {
	const original = runtimeModule.createEnrichmentRuntime;
	let calls = 0;
	const spy = spyOn(runtimeModule, 'createEnrichmentRuntime').mockImplementation((options) => {
		const runtime = original(options);
		runtime.presetFactories[config.defaultPreset] = () => [
			createMockPlugin({
				id: 'wikipedia',
				artifactTypes: ['wikipedia'],
				enrich: async () => {
					calls += 1;
					return [
						createMockArtifact({
							artifact_type: 'wikipedia',
							data: {
								title: 'Provider title',
								extract: 'Provider extract',
								language: 'en',
								pageUrl: 'https://en.wikipedia.org/wiki/Ada_Lovelace',
							},
						}),
					];
				},
			}),
		];
		return runtime;
	});
	return { calls: () => calls, restore: () => spy.mockRestore() };
}

/** Lists the plugin ids of every classification runtime the worker builds. */
function recordClassificationPlugins() {
	const original = runtimeModule.createClassificationRuntime;
	const pluginIds: string[][] = [];
	const spy = spyOn(runtimeModule, 'createClassificationRuntime').mockImplementation((options) => {
		const runtime = original(options);
		pluginIds.push(runtime.engine.listPlugins().map((manifest) => manifest.id));
		return runtime;
	});
	return { pluginIds, restore: () => spy.mockRestore() };
}

function rawBlock(document: object) {
	const block = new TextEncoder().encode(JSON.stringify(document));
	const digest = createHash('sha256').update(block).digest();
	const bytes = Uint8Array.from([0x01, 0x55, 0x12, 0x20, ...digest]);
	const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
	let bits = 0;
	let value = 0;
	let cid = 'b';
	for (const byte of bytes) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			cid += alphabet[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) cid += alphabet[(value << (5 - bits)) & 31];
	return { cid, block, data: `ipfs://${cid}` };
}

function node(id: string): StoredNode {
	return nodes.get(id) as StoredNode;
}

function attested(stored: StoredNode): boolean {
	const result = stored.parseResult as CompactParseResult | null;
	if (result?.ipfs?.status !== 'resolved' || result.structuredDocument === undefined) {
		return false;
	}
	return (
		JSON.stringify(normalizeLegacyDocument(result.structuredDocument.data)) ===
		JSON.stringify(stored.dataResolved)
	);
}

// ---------------------------------------------------------------------------

describe('the recording transports', () => {
	test('positive control: an ordinary URL atom parsed with remote fetch is recorded and refused', async () => {
		const id = seed('https://example.org/article');
		captured.length = 0;
		const recorded = await runStage('parse');
		expect(captured[0]?.remoteFetch).toBe(true);
		expect(recorded).toBeGreaterThan(0);
		expect(node(id).parseStatus).toBe('completed');
	});
});

describe('AC-28: a schema.org vocabulary term through all three stages', () => {
	test('parse and classification complete, enrichment skips, nothing is requested', async () => {
		const term = 'https://schema.org/keywords';
		const id = seed(term);
		captured.length = 0;
		const plugins = recordClassificationPlugins();
		let requested = 0;
		try {
			requested += await runStage('parse');
			requested += await runStage('classification');
			requested += await runStage('enrichment');
		} finally {
			plugins.restore();
		}

		const stored = node(id);
		expect(stored.parseStatus).toBe('completed');
		expect(stored.classificationStatus).toBe('completed');
		expect(stored.enrichmentStatus).toBe('skipped');
		expect(captured).toEqual([
			expect.objectContaining({ input: term, remoteFetch: false }) as never,
		]);
		expect(stored.classificationType).toBe('DefinedTerm');
		expect(JSON.stringify(stored.dataResolved)).toBe(
			'{"@context":"https://schema.org","@type":"DefinedTerm","name":"keywords","termCode":"keywords","inDefinedTermSet":"https://schema.org","url":"https://schema.org/keywords"}'
		);
		expect((stored.dataResolved as { name: string }).name).toBe('keywords');
		expect(stored.searchText).toBe('keywords https://schema.org/keywords');
		const plan = deriveEnrichmentPlan({
			parseResult: stored.parseResult as CompactParseResult,
			classificationResult: stored.classificationResult as never,
			rawInput: term,
		});
		expect(plan.targetUrl).toBeUndefined();
		expect(artifacts).toEqual([]);
		expect(requested).toBe(0);
		expect(requests).toEqual([]);

		// AC-27: the worker's runtime runs the atom-services plugin list.
		const atomServices = runtimeModule.createCoreProcessingRuntime({
			defaultPreset: config.defaultPreset,
			cacheProvider: 'none',
			memoryCacheMaxEntries: 10,
			classificationMemoryCacheMaxEntries: 10,
			classificationResolverCacheTtlMs: 1000,
			cacheHttpTimeoutMs: 1000,
			env: {},
		}).classification.pluginIds;
		expect(plugins.pluginIds).toHaveLength(1);
		expect(plugins.pluginIds[0]).toEqual(atomServices);
		expect(plugins.pluginIds[0]?.at(-1)).toBe('legacy-vocabulary');
	});
});

describe('AC-11: an IPFS atom with no cache row', () => {
	test('parse records pending and queues the CID; classification completes; enrichment skips offline', async () => {
		const atom = rawBlock({ '@context': 'https://schema.org', '@type': 'Thing', name: 'Queued' });
		const id = seed(atom.data);

		const parseRequests = await runStage('parse');
		expect(node(id).parseStatus).toBe('completed');
		expect(node(id).parseAttempts).toBe(1);
		expect((node(id).parseResult as CompactParseResult).ipfs).toEqual({
			cid: atom.cid,
			status: 'pending',
		});
		expect(cache.get(atom.cid)?.status).toBe('pending');

		await runStage('classification');
		expect(node(id).classificationStatus).toBe('completed');
		const enrichmentRequests = await runStage('enrichment');
		expect(node(id).enrichmentStatus).toBe('skipped');
		expect(enrichmentRequests).toBe(0);
		expect(parseRequests).toBe(0);
		expect(artifacts).toEqual([]);
	});
});

describe('AC-25: the verified half, from a resolved cache row through parse and enrichment', () => {
	test('both completions promote the normalized document and the attestation rule holds', async () => {
		const document = {
			'@context': 'https://schema.org/',
			'@type': 'Thing',
			name: '  Ada  ',
			description: 'Mathematician',
			image: '',
			url: 'null',
		};
		const atom = rawBlock(document);
		cache.set(atom.cid, {
			cid: atom.cid,
			status: 'resolved',
			codec: 'raw',
			block: atom.block,
			lastOutcome: null,
		});
		const id = seed(atom.data);
		Object.assign(node(id), { dataResolved: 'marker', searchText: 'marker' });

		await runStage('parse');
		const afterParse = structuredClone(node(id));
		expect((afterParse.parseResult as CompactParseResult).ipfs?.status).toBe('resolved');
		expect(afterParse.dataResolved).toEqual({
			'@context': 'https://schema.org',
			'@type': 'Thing',
			name: 'Ada',
			description: 'Mathematician',
		});
		expect(afterParse.searchText).toBe('Ada Mathematician');
		expect(attested(afterParse)).toBe(true);

		await runStage('classification');
		expect(node(id).classificationStatus).toBe('completed');

		const provider = withSuccessfulProvider();
		try {
			await runStage('enrichment');
		} finally {
			provider.restore();
		}
		const stored = node(id);
		expect(stored.enrichmentStatus).toBe('completed');
		expect(provider.calls()).toBe(1);
		expect(artifacts.length).toBeGreaterThan(0);
		const completion = stored.enrichmentCompletion as Record<string, unknown>;
		expect((completion.dataResolved as { name: string }).name).toBe('Ada');
		expect(stored.dataResolved).not.toHaveProperty('image');
		expect(stored.dataResolved).not.toHaveProperty('url');
		expect(stored.searchText).toBe('Ada Mathematician');
		expect(String(stored.searchText)).not.toContain(atom.cid);
		const data = (stored.parseResult as CompactParseResult).structuredDocument?.data as Record<
			string,
			unknown
		>;
		expect(data.image).toBe('');
		expect(data.url).toBe('null');
		expect(attested(stored)).toBe(true);
	});
});

describe('AC-29: caip10 atoms are typed offline', () => {
	test.each([
		[
			'caip10:eip155:8453:0x52908400098527886E0F7030069857D2E4169EE7',
			'EthereumAccount',
			'eip155:8453:0x52908400098527886e0f7030069857d2e4169ee7',
		],
		[
			'caip10:bip122:000000000019d6689c085ae165831e93:128Lkh3S7CkDTBZ8W7BbpsN3YYizJMp8p6',
			'Thing',
			'bip122:000000000019d6689c085ae165831e93:128Lkh3S7CkDTBZ8W7BbpsN3YYizJMp8p6',
		],
	])('%s classifies as %s with its canonical value', async (data, type, canonical) => {
		const id = seed(data);
		await runStage('parse');
		await runStage('classification');
		expect(node(id).classificationType).toBe(type);
		expect(node(id).classificationResult).toMatchObject({
			schemaType: type,
			canonicalId: canonical,
			provider: 'legacy-vocabulary',
		});
		expect(requests).toEqual([]);
	});
});

describe('AC-30 and AC-31: schema.org documents and their targets', () => {
	const inline = (document: object) => JSON.stringify(document);

	test('AC-30: a Thing whose url is a GitHub repository is refined by URL pattern, offline', async () => {
		const id = seed(
			inline({
				'@context': 'https://schema.org',
				'@type': 'Thing',
				url: 'https://github.com/0xIntuition/intuition-core',
			})
		);
		await runStage('parse');
		await runStage('classification');
		expect(node(id).classificationType).toBe('SoftwareSourceCode');
		expect(node(id).classificationResult).toMatchObject({
			schemaType: 'SoftwareSourceCode',
			refinement: {
				from: 'Thing',
				by: 'url-pattern',
				url: 'https://github.com/0xIntuition/intuition-core',
			},
		});
		expect(requests).toEqual([]);
	});

	test('AC-31: a Thing whose url is a Wikipedia article targets that url in both plans', async () => {
		const url = 'https://en.wikipedia.org/wiki/Ada_Lovelace';
		const sameAs = 'https://www.wikidata.org/wiki/Q7259';
		const id = seed(inline({ '@context': 'https://schema.org', '@type': 'Thing', url, sameAs }));
		await runStage('parse');
		const parseResult = node(id).parseResult as CompactParseResult;
		expect(parseResult.kind).toBe('json');
		const classificationPlan = deriveClassificationPlan({
			parseResult,
			rawInput: node(id).data as string,
		});
		expect(classificationPlan.targetUrl).toBe(url);
		expect(classificationPlan.targetSource).toBe('structured_document');
		const plan = deriveEnrichmentPlan({
			parseResult,
			classificationResult: {
				status: 'recognized',
				schemaType: 'Thing',
				targetUrl: sameAs,
			} as never,
			rawInput: node(id).data as string,
		});
		expect(plan.targetUrl).toBe(url);
		expect(requests).toEqual([]);
	});
});
