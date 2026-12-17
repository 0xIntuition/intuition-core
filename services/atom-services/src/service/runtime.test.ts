import { describe, expect, spyOn, test } from 'bun:test';
import { createClassificationPlugins } from '@0xintuition/atom-runtime';
import { createProcessingRuntime } from './processing';
import * as runtimeModule from './runtime';

const options = {
	defaultPreset: 'default' as const,
	cacheProvider: 'none' as const,
	memoryCacheMaxEntries: 10,
	classificationMemoryCacheMaxEntries: 10,
	classificationResolverCacheTtlMs: 1000,
	cacheHttpTimeoutMs: 1000,
	env: {},
};

describe('Core classification plugin list (FR-22)', () => {
	test('is the runtime default list followed by legacy-vocabulary', () => {
		const defaults = createClassificationPlugins({}).map((plugin) => plugin.manifest.id);
		expect(defaults).not.toContain('legacy-vocabulary');
		expect(
			runtimeModule.createCoreClassificationPlugins({}).map((plugin) => plugin.manifest.id)
		).toEqual([...defaults, 'legacy-vocabulary']);
	});

	test('AC-27: the runtime atom-services builds lists the same ids, ending with legacy-vocabulary', () => {
		const built: string[][] = [];
		const original = runtimeModule.createCoreProcessingRuntime;
		const spy = spyOn(runtimeModule, 'createCoreProcessingRuntime').mockImplementation((input) => {
			const runtime = original(input);
			built.push(runtime.classification.pluginIds);
			return runtime;
		});
		const info = spyOn(console, 'info').mockImplementation(() => {});
		try {
			createProcessingRuntime(options);
		} finally {
			spy.mockRestore();
			info.mockRestore();
		}
		expect(built).toHaveLength(1);
		expect(built[0]).toEqual(
			runtimeModule.createCoreClassificationPlugins({}).map((plugin) => plugin.manifest.id)
		);
		expect(built[0]?.at(-1)).toBe('legacy-vocabulary');
		expect(
			runtimeModule
				.createClassificationRuntime(options)
				.engine.listPlugins()
				.map((m) => m.id)
		).toEqual(built[0] as string[]);
	});

	test('a stateless classify that does not restrict the plugin list types a term as DefinedTerm', async () => {
		const info = spyOn(console, 'info').mockImplementation(() => {});
		try {
			const result = await createProcessingRuntime(options).classify({
				input: 'https://schema.org/keywords',
			});
			expect(result.resolved?.atoms[0]).toMatchObject({
				schemaType: 'DefinedTerm',
				canonicalId: 'https://schema.org/keywords',
			});
		} finally {
			info.mockRestore();
		}
	});
});
