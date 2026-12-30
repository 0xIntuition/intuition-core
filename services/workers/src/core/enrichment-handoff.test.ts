/**
 * AC-26 provider handoff and AC-31 preset parity: the classified inputs the
 * real planners build are passed to the enrichment runtime the worker creates,
 * with the configured provider preset and a transport that records and fails
 * every DNS lookup, HTTP(S) request and fetch. The assertions are on the
 * hosts that transport saw; nothing here reaches a network.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import * as dns from 'node:dns';
import * as dnsPromises from 'node:dns/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import { join } from 'node:path';
import { createEnrichmentRuntime } from '@0xintuition/atom-services/runtime';
import { loadWorkerConfig } from '../shared/config';
import { deriveClassificationPlan } from './classification';
import { buildClassifiedInputFromPlan, deriveEnrichmentPlan } from './enrichment';
import type { CompactParseResult } from './parse';

const originals = {
	dns: { ...dns },
	dnsPromises: { ...dnsPromises },
	http: { ...http },
	https: { ...https },
	fetch: globalThis.fetch,
};
const requests: string[] = [];
const refuse = (host: string): never => {
	requests.push(host.toLowerCase());
	throw new Error('offline test transport');
};
const hostOf = (value: unknown): string => {
	if (typeof value === 'string' || value instanceof URL) {
		try {
			return new URL(String(value)).hostname;
		} catch {
			return String(value);
		}
	}
	const options = value as { host?: string; hostname?: string } | undefined;
	return options?.hostname ?? options?.host ?? 'unknown';
};
beforeAll(() => {
	mock.module('node:dns/promises', () => ({
		...originals.dnsPromises,
		lookup: async (host: string) => refuse(host),
	}));
	mock.module('node:dns', () => ({ ...originals.dns, lookup: (host: string) => refuse(host) }));
	mock.module('node:http', () => ({
		...originals.http,
		request: (target: unknown) => refuse(hostOf(target)),
		get: (target: unknown) => refuse(hostOf(target)),
	}));
	mock.module('node:https', () => ({
		...originals.https,
		request: (target: unknown) => refuse(hostOf(target)),
		get: (target: unknown) => refuse(hostOf(target)),
	}));
	globalThis.fetch = (async (target: unknown) =>
		refuse(hostOf(target instanceof Request ? target.url : target))) as unknown as typeof fetch;
});
afterAll(() => {
	mock.module('node:dns/promises', () => originals.dnsPromises);
	mock.module('node:dns', () => originals.dns);
	mock.module('node:http', () => originals.http);
	mock.module('node:https', () => originals.https);
	globalThis.fetch = originals.fetch;
});

const HANDOFF = join(import.meta.dir, '../../../../tests/fixtures/legacy-mainnet/handoff');
type FixtureCase = {
	name: string;
	rawInput: string | null;
	parseResult: CompactParseResult;
	storedClassificationTargetUrl: string | null;
};
const fixtures = (await Bun.file(join(HANDOFF, 'cases.json')).json()) as {
	handoff: FixtureCase[];
};
const mainSnapshots = (await Bun.file(join(HANDOFF, 'main-snapshots.json')).json()) as {
	defaultPreset: string;
	enrichmentPresetSummary: Record<string, string[]>;
};

// The worker's configuration and runtime, as `runKgEnrichmentWorker` builds them.
const config = loadWorkerConfig({ WORKERS_CACHE_PROVIDER: 'none' });
const runtimeOptions = {
	defaultPreset: config.defaultPreset,
	cacheProvider: config.cacheProvider,
	memoryCacheMaxEntries: config.memoryCacheMaxEntries,
	classificationMemoryCacheMaxEntries: config.classificationMemoryCacheMaxEntries,
	classificationResolverCacheTtlMs: config.classificationResolverCacheTtlMs,
	cacheHttpTimeoutMs: config.cacheHttpTimeoutMs,
	cacheEnvVarName: 'WORKERS_CACHE_PROVIDER',
	env: config.env,
};

async function runHandoff(entry: FixtureCase) {
	const classification = deriveClassificationPlan({
		parseResult: entry.parseResult,
		rawInput: entry.rawInput,
	});
	const plan = deriveEnrichmentPlan({
		parseResult: entry.parseResult,
		classificationResult: {
			...classification.classificationResult,
			...(entry.storedClassificationTargetUrl
				? { targetUrl: entry.storedClassificationTargetUrl }
				: {}),
		},
		rawInput: entry.rawInput,
	});
	const input = buildClassifiedInputFromPlan(plan);
	if (!input) throw new Error(`${entry.name}: expected a classified input`);
	requests.length = 0;
	const engine = createEnrichmentRuntime(runtimeOptions).createEngine(config.defaultPreset);
	const result = await engine.enrich({ input, runtime: 'server', traceId: 'handoff-test' });
	return { plan, input, result, hosts: [...requests] };
}

const forbiddenHost = (host: string) =>
	host === 'schema.org' ||
	host === 'www.schema.org' ||
	host === 'images.example' ||
	host === 'atom.example';

describe('AC-26: the provider handoff exposes no rejected URL', () => {
	for (const entry of fixtures.handoff.slice(0, 3)) {
		test(`${entry.name}: zero requests to schema.org, the image or the atom's address`, async () => {
			const { plan, input, result, hosts } = await runHandoff(entry);
			expect(plan.targetUrl).toBeUndefined();
			expect(input.jsonLd).not.toHaveProperty('url');
			expect(input.jsonLd).not.toHaveProperty('sameAs');
			expect(input.hints ?? {}).not.toHaveProperty('url');
			expect(result.artifacts).toEqual([]);
			expect(hosts.filter(forbiddenHost)).toEqual([]);
		});
	}

	test('the selected sameAs target is the only document link a provider can reach', async () => {
		const { plan, input, hosts } = await runHandoff(fixtures.handoff[3] as FixtureCase);
		expect(plan.targetUrl).toBe('https://first.example/a');
		expect(input.jsonLd?.url).toBe('https://first.example/a');
		expect(input.hints?.url).toBe('https://first.example/a');
		expect(hosts.filter(forbiddenHost)).toEqual([]);
		expect(hosts).not.toContain('second.example');
	});

	test('positive control: the same transport records a provider request for a target', async () => {
		const entry = fixtures.handoff[3] as FixtureCase;
		const { hosts } = await runHandoff(entry);
		expect(hosts).toContain('first.example');
	});
});

describe('AC-31: the provider preset is unchanged', () => {
	test('the configured preset and every preset’s plugin ids equal main', () => {
		const runtime = createEnrichmentRuntime(runtimeOptions);
		expect(config.defaultPreset).toBe(mainSnapshots.defaultPreset as typeof config.defaultPreset);
		expect(runtime.presetSummary).toEqual(
			mainSnapshots.enrichmentPresetSummary as typeof runtime.presetSummary
		);
	});
});
