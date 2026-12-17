import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test';
import * as dns from 'node:dns';
import * as dnsPromises from 'node:dns/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import * as runtimeModule from '@0xintuition/atom-services/runtime';
import type { KgActionDb } from '@0xintuition/database-kg/actions';
import type { IdentityRungProjection } from '../../core/identity-contract';
import type { IidLadderAdapter } from '../../core/iid-ladder';
import { CircuitBreaker } from '../../shared/circuit-breaker';
import { loadWorkerConfig } from '../../shared/config';
import { WorkerConfigurationError } from '../../shared/errors';
import type { Logger } from '../../shared/logger';
import { WorkerMetrics } from '../../shared/metrics';
import { Heartbeat } from '../../shared/watchdog';
import { runKgClassificationWorker } from './index';

const provenance = { producer: 'fake-ladder', version: '1.2.3' };
const registry = {
	resolve: () => ({
		identityDecision: { status: 'classified' as const, schemaType: 'Book', provenance },
		providerPlan: { status: 'unsupported' as const, targets: [], provenance },
	}),
};
const identity = {
	raw: 'isbn',
	canonical: 'int:isbn:9780684832722',
	scheme: 'isbn',
	value: '9780684832722',
	anchorEligible: true,
	provenance,
};
const projection: IdentityRungProjection = {
	primary: { rung: 'isbn', iid: identity.canonical },
	rungs: [],
	provenance,
};
const ladder: IidLadderAdapter = {
	projectIdentityRungs: () => projection,
	isPlainWdPrimaryAllowed: () => false,
};
const logger: Logger = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };

function harness(
	options: {
		enabled?: boolean;
		iid?: string | null;
		ladder?: IidLadderAdapter;
		structured?: boolean;
		data?: string;
		parseResult?: Record<string, unknown>;
	} = {}
) {
	const controller = new AbortController();
	let completion: Record<string, unknown> | undefined;
	let selections = 0;
	let transactionDepth = 0;
	const events: string[] = [];
	const aliases: unknown[] = [];
	const node = {
		id: `0x${'11'.repeat(32)}`,
		parseStatus: 'completed',
		iid: options.iid ?? null,
		classificationAttempts: 1,
		processingMeta: { classificationRunId: 'fixture-run' },
		data: options.data ?? null,
		dataHex: null,
		parseResult: options.parseResult
			? options.parseResult
			: options.structured
				? {
						kind: 'json',
						normalizedInput: '{}',
						structuredDocument: {
							source: 'inline_json',
							format: 'jsonld',
							topLevelType: 'object',
							schemaType: 'Book',
							data: { '@type': 'Book' },
							urlCandidates: [],
						},
					}
				: { kind: 'iid', normalizedInput: identity.canonical, identity },
	};
	const db = {
		async transaction<T>(run: (tx: KgActionDb) => Promise<T>) {
			const start = events.length;
			transactionDepth++;
			let result: T;
			try {
				result = await run(db as unknown as KgActionDb);
			} finally {
				transactionDepth--;
			}
			if (events.length > start) {
				events.splice(start, 0, 'begin');
				events.push('commit');
				controller.abort();
			}
			return result;
		},
		delete() {
			return {
				async where() {
					events.push('delete');
				},
			};
		},
		insert() {
			return {
				values(rows: unknown[]) {
					aliases.push(...rows);
					return {
						async onConflictDoNothing() {
							events.push('insert');
						},
					};
				},
			};
		},
		select(columns?: Record<string, unknown>) {
			if (columns && Object.keys(columns).join(',') === 'id,iid') {
				return { from: () => ({ where: async () => [] }) };
			}
			const selection = ++selections;
			const query = {
				from: () => query,
				where: () => query,
				orderBy: () => query,
				limit: async () => (selection === 1 ? [] : [node]),
			};
			return query;
		},
		update() {
			return {
				set(patch: Record<string, unknown>) {
					return {
						where() {
							return {
								async returning() {
									if (
										patch.classificationStatus === 'completed' ||
										patch.classificationStatus === 'failed'
									) {
										completion = patch;
										if (patch.classificationStatus === 'completed') events.push('complete');
										if (transactionDepth === 0) controller.abort();
									}
									return [{ ...node, ...(patch.iid ? { iid: patch.iid } : {}) }];
								},
							};
						},
					};
				},
			};
		},
	} as unknown as KgActionDb;
	const config = loadWorkerConfig({
		WORKERS_IID_READ_ENABLED: options.enabled === false ? 'false' : 'true',
		WORKERS_CACHE_PROVIDER: 'none',
	});
	const input = {
		db,
		config,
		logger,
		metrics: new WorkerMetrics(),
		signal: controller.signal,
		heartbeat: new Heartbeat('fixture'),
		circuits: {
			database: new CircuitBreaker({ name: 'database', failureThreshold: 5, resetAfterMs: 1000 }),
			runtime: new CircuitBreaker({ name: 'runtime', failureThreshold: 5, resetAfterMs: 1000 }),
		},
		iidRegistry: registry,
		iidLadder: options.ladder,
	};
	return { input, controller, completion: () => completion, events, aliases };
}

test('fails closed at startup when IID reads lack the ladder adapter', async () => {
	const fixture = harness();
	fixture.controller.abort();
	await expect(runKgClassificationWorker(fixture.input)).rejects.toThrow(WorkerConfigurationError);
});

test('persists the projection and promotes a primary when nodes.iid is null', async () => {
	const fixture = harness({ ladder });
	await runKgClassificationWorker(fixture.input);
	expect(fixture.completion()).toMatchObject({
		classificationStatus: 'completed',
		iid: identity.canonical,
		classificationResult: { identityRungs: projection },
	});
});

test('never overwrites an existing node IID', async () => {
	const fixture = harness({ ladder, iid: 'int:isbn:9780140328721' });
	await runKgClassificationWorker(fixture.input);
	expect(fixture.completion()?.classificationStatus).toBe('completed');
	expect(Object.hasOwn(fixture.completion() ?? {}, 'iid')).toBe(false);
});

test('plain wd promotion requires module admission', async () => {
	for (const allowed of [false, true]) {
		const wdProjection = { ...projection, primary: { rung: 'wd', iid: 'int:wd:Q42' } };
		const fixture = harness({
			ladder: {
				projectIdentityRungs: () =>
					allowed ? wdProjection : { ...projection, primary: undefined },
				isPlainWdPrimaryAllowed: () => {
					throw new Error('worker must rely on adapter admission');
				},
			},
		});
		await runKgClassificationWorker(fixture.input);
		expect(fixture.completion()?.classificationStatus).toBe('completed');
		expect(fixture.completion()?.iid).toBe(allowed ? 'int:wd:Q42' : undefined);
	}
});

test('promotes an adapter-admitted typed WD without a second plain-WD policy check', async () => {
	const fixture = harness({
		ladder: {
			projectIdentityRungs: () => ({
				...projection,
				primary: { rung: 'wd', iid: 'int:wd:film:Q83495' },
			}),
			isPlainWdPrimaryAllowed: () => false,
		},
	});
	await runKgClassificationWorker(fixture.input);
	expect(fixture.completion()?.classificationStatus).toBe('completed');
	expect(fixture.completion()?.iid).toBe('int:wd:film:Q83495');
});

test.each([
	{ primary: projection.primary, provenance },
	{ ...projection, rungs: [{ rung: 'isbn', value: '9780684832722', aliasOnly: 'false' }] },
])('finding 4: malformed adapter projection %# is absent and never promoted', async (malformed) => {
	const fixture = harness({
		ladder: { ...ladder, projectIdentityRungs: () => malformed as IdentityRungProjection },
	});
	await runKgClassificationWorker(fixture.input);
	expect(fixture.completion()?.classificationStatus).toBe('completed');
	expect(Object.hasOwn(fixture.completion() ?? {}, 'iid')).toBe(false);
	expect(
		(fixture.completion()?.classificationResult as Record<string, unknown>).identityRungs
	).toBeUndefined();
});

test('flag off keeps the structured legacy path unchanged even with an injected ladder', async () => {
	const fixture = harness({
		enabled: false,
		structured: true,
		ladder: {
			...ladder,
			projectIdentityRungs: () => {
				throw new Error('legacy must not call ladder');
			},
		},
	});
	await runKgClassificationWorker(fixture.input);
	expect(fixture.completion()?.classificationStatus).toBe('completed');
	expect(Object.hasOwn(fixture.completion() ?? {}, 'iid')).toBe(false);
	expect(
		(fixture.completion()?.classificationResult as Record<string, unknown>).identityRungs
	).toBeUndefined();
});

test('projects structured classifications under the IID flag', async () => {
	const fixture = harness({ structured: true, ladder });
	await runKgClassificationWorker(fixture.input);
	expect(fixture.completion()).toMatchObject({
		classificationStatus: 'completed',
		classificationResult: { identityRungs: projection },
	});
});

test('classification aliases share completion transaction and use the returned promoted primary', async () => {
	const projected: IdentityRungProjection = {
		...projection,
		rungs: [
			{ rung: 'isbn', value: 'other', iid: 'int:isbn:other', aliasOnly: false },
			{ rung: 'gtin', value: '123', iid: 'int:gtin:123', aliasOnly: true },
		],
	};
	const fixture = harness({ ladder: { ...ladder, projectIdentityRungs: () => projected } });
	await runKgClassificationWorker(fixture.input);
	expect(fixture.events).toEqual(['begin', 'complete', 'delete', 'insert', 'commit']);
	expect(fixture.aliases).toEqual([
		{
			nodeId: `0x${'11'.repeat(32)}`,
			iid: 'int:gtin:123',
			scheme: 'gtin',
			rung: 'gtin',
			source: 'rung',
		},
	]);
});

test('legacy classification completion does not open an alias transaction', async () => {
	const fixture = harness({ enabled: false, structured: true, ladder });
	await runKgClassificationWorker(fixture.input);
	expect(fixture.events).toEqual(['complete']);
	expect(fixture.aliases).toEqual([]);
});

// --- Legacy vocabulary through the classification stage (FR-22 to FR-25).
// A transport that records and fails every DNS lookup, HTTP(S) request and
// fetch; restored after this file.
const originals = {
	dns: { ...dns },
	dnsPromises: { ...dnsPromises },
	http: { ...http },
	https: { ...https },
	fetch: globalThis.fetch,
};
const requests: string[] = [];
const refuse = (label: string): never => {
	requests.push(label);
	throw new Error('offline test transport');
};
beforeAll(() => {
	mock.module('node:dns/promises', () => ({
		...originals.dnsPromises,
		lookup: async (host: string) => refuse(`dns:${host}`),
	}));
	mock.module('node:dns', () => ({
		...originals.dns,
		lookup: (host: string) => refuse(`dns:${host}`),
	}));
	mock.module('node:http', () => ({
		...originals.http,
		request: () => refuse('http'),
		get: () => refuse('http'),
	}));
	mock.module('node:https', () => ({
		...originals.https,
		request: () => refuse('https'),
		get: () => refuse('https'),
	}));
	globalThis.fetch = (async () => refuse('fetch')) as unknown as typeof fetch;
});
afterAll(() => {
	mock.module('node:dns/promises', () => originals.dnsPromises);
	mock.module('node:dns', () => originals.dns);
	mock.module('node:http', () => originals.http);
	mock.module('node:https', () => originals.https);
	globalThis.fetch = originals.fetch;
});

/** Wraps the worker's classification runtime to count engine calls and list its plugins. */
function spyOnRuntime() {
	const calls: string[] = [];
	const pluginIds: string[][] = [];
	const original = runtimeModule.createClassificationRuntime;
	const spy = spyOn(runtimeModule, 'createClassificationRuntime').mockImplementation((options) => {
		const runtime = original(options);
		pluginIds.push(runtime.engine.listPlugins().map((manifest) => manifest.id));
		const classify = runtime.engine.classify.bind(runtime.engine);
		return {
			...runtime,
			engine: Object.assign(Object.create(runtime.engine), {
				classify: (
					request: Parameters<typeof classify>[0],
					options?: Parameters<typeof classify>[1]
				) => {
					calls.push(request.input);
					return classify(request, options);
				},
			}),
		};
	});
	return { calls, pluginIds, restore: () => spy.mockRestore() };
}

async function classifyNode(options: {
	data: string | null;
	parseResult: Record<string, unknown>;
}) {
	const fixture = harness({
		enabled: false,
		data: options.data ?? undefined,
		parseResult: options.parseResult,
	});
	const runtime = spyOnRuntime();
	requests.length = 0;
	try {
		await runKgClassificationWorker(fixture.input);
	} finally {
		runtime.restore();
		fixture.controller.abort();
	}
	return {
		completion: fixture.completion() ?? {},
		engineCalls: runtime.calls,
		pluginIds: runtime.pluginIds,
	};
}

describe('legacy vocabulary in the classification stage', () => {
	test('AC-27: the worker runtime runs the atom-services plugin list, ending with legacy-vocabulary', async () => {
		const { pluginIds } = await classifyNode({
			data: 'https://schema.org/keywords',
			parseResult: { kind: 'url', normalizedInput: 'https://schema.org/keywords' },
		});
		const config = loadWorkerConfig({ WORKERS_CACHE_PROVIDER: 'none' });
		const atomServices = runtimeModule.createCoreProcessingRuntime({
			defaultPreset: config.defaultPreset,
			cacheProvider: 'none',
			memoryCacheMaxEntries: 10,
			classificationMemoryCacheMaxEntries: 10,
			classificationResolverCacheTtlMs: 1000,
			cacheHttpTimeoutMs: 1000,
			env: {},
		}).classification.pluginIds;
		expect(pluginIds).toHaveLength(1);
		expect(pluginIds[0]).toEqual(atomServices);
		expect(pluginIds[0]?.at(-1)).toBe('legacy-vocabulary');
	});

	test('AC-28: a term atom completes as DefinedTerm with its document and no target, offline', async () => {
		const term = 'https://schema.org/keywords';
		const { completion, engineCalls } = await classifyNode({
			data: term,
			parseResult: { kind: 'url', normalizedInput: term, canonicalId: term },
		});
		expect(engineCalls).toEqual([term]);
		expect(completion).toMatchObject({
			classificationStatus: 'completed',
			classificationType: 'DefinedTerm',
			searchText: 'keywords https://schema.org/keywords',
		});
		expect(JSON.stringify(completion.dataResolved)).toBe(
			'{"@context":"https://schema.org","@type":"DefinedTerm","name":"keywords","termCode":"keywords","inDefinedTermSet":"https://schema.org","url":"https://schema.org/keywords"}'
		);
		const result = completion.classificationResult as Record<string, unknown>;
		expect(result).toMatchObject({ schemaType: 'DefinedTerm', provider: 'legacy-vocabulary' });
		expect(result).not.toHaveProperty('targetUrl');
		expect(result).not.toHaveProperty('targetSource');
		expect(requests).toEqual([]);
	});

	test('AC-29: caip10 atoms are EthereumAccount and Thing with the canonical value, offline', async () => {
		const cases = [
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
		] as const;
		for (const [data, type, canonical] of cases) {
			const { completion } = await classifyNode({
				data,
				parseResult: { kind: 'plain_string', normalizedInput: data },
			});
			expect(completion).toMatchObject({
				classificationStatus: 'completed',
				classificationType: type,
				classificationResult: {
					schemaType: type,
					canonicalId: canonical,
					provider: 'legacy-vocabulary',
				},
			});
			expect(completion).not.toHaveProperty('dataResolved');
			expect(completion).not.toHaveProperty('searchText');
		}
		expect(requests).toEqual([]);
	});

	const documentParse = (data: Record<string, unknown>) => ({
		kind: 'json',
		normalizedInput: JSON.stringify(data),
		structuredDocument: {
			source: 'inline_json',
			format: 'jsonld',
			topLevelType: 'object',
			schemaType: data['@type'],
			urlCandidates: [],
			data,
		},
	});

	test('AC-30: a Thing with a GitHub repository url is refined without calling the engine', async () => {
		const url = 'https://github.com/0xIntuition/intuition-core';
		const { completion, engineCalls } = await classifyNode({
			data: null,
			parseResult: documentParse({ '@context': 'https://schema.org', '@type': 'Thing', url }),
		});
		expect(engineCalls).toEqual([]);
		expect(completion).toMatchObject({
			classificationStatus: 'completed',
			classificationType: 'SoftwareSourceCode',
			classificationResult: { refinement: { from: 'Thing', by: 'url-pattern', url } },
		});
	});

	test('AC-30: a company home page stays Thing and a social Person stays Person, engine not called', async () => {
		for (const [data, type] of [
			[
				{
					'@context': 'https://schema.org',
					'@type': 'Thing',
					url: 'https://www.intuition.systems/',
				},
				'Thing',
			],
			[
				{ '@context': 'https://schema.org', '@type': 'Person', url: 'https://x.com/intuition' },
				'Person',
			],
		] as const) {
			const { completion, engineCalls } = await classifyNode({
				data: null,
				parseResult: documentParse(data),
			});
			expect(engineCalls).toEqual([]);
			expect(completion.classificationType).toBe(type);
			expect(completion.classificationResult as Record<string, unknown>).not.toHaveProperty(
				'refinement'
			);
		}
	});
});
