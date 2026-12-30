import { describe, expect, test } from 'bun:test';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClientEngine } from '@0xintuition/atom-classification/client';
import { createPlainTextPlugin } from '@0xintuition/atom-classification/plugins/plain-text';
import { createTypeProfilesPlugin } from '@0xintuition/atom-classification/plugins/type-profiles';
import { createEnrichmentEngine } from '@0xintuition/atom-enrichment';
import {
	createMockArtifact,
	createMockPlugin,
	createMockRequest,
} from '@0xintuition/atom-enrichment/testing';
import { parseAtom } from '@0xintuition/atom-parser/parse';
import rootManifest from '../package.json';
import { toCompactParseResult } from '../services/workers/src/core/parse';
import { toCompactParseResultMaybe } from '../services/workers/src/kg/processing';

// FR-5 is independent of the manifests and lockfile being checked.
const runtimePins = {
	'@0xintuition/atom-classification': '0.1.2-alpha.1',
	'@0xintuition/atom-enrichment': '0.1.2-alpha.0',
	'@0xintuition/atom-parser': '0.1.2-alpha.1',
	'@0xintuition/atom-runtime': '0.1.2-alpha.1',
	'@0xintuition/pipeline-runtime': '0.1.2-alpha.0',
	'@0xintuition/iid': '0.1.1',
};

type Consumer = { dependencies?: Record<string, string> };
const root = dirname(import.meta.dir);
const lockText = await readFile(join(root, 'bun.lock'), 'utf8');
const lock = Bun.JSONC.parse(lockText) as {
	workspaces: Record<string, Consumer>;
	packages: Record<string, [string, string, Consumer]>;
};

// Use the exported manifest as the package identity across entry points and symlinks.
function resolveManifest(name: string, directory: string) {
	return realpath(Bun.resolveSync(`${name}/package.json`, directory));
}

describe('published atom runtime consumer contract', () => {
	test.each(
		Object.entries(rootManifest.dependencies)
	)('%s resolves the exact registry pin %s', async (name, version) => {
		expect(version).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
		const manifest = JSON.parse(
			await readFile(fileURLToPath(import.meta.resolve(`${name}/package.json`)), 'utf8')
		);
		expect(manifest.name).toBe(name);
		expect(manifest.version).toBe(version);
	});

	test('lockfile contains registry artifacts without local package overrides', () => {
		expect(lockText).not.toMatch(/\.tarballs|\.train-packages|file:/);
		expect(rootManifest).not.toHaveProperty('overrides');
		for (const [name, version] of Object.entries(rootManifest.dependencies)) {
			expect(lock.packages[name].slice(0, 2)).toEqual([`${name}@${version}`, '']);
		}
	});

	test('FR-5 consumers share one physical installation of each pinned package', async () => {
		expect(rootManifest.dependencies).toMatchObject(runtimePins);
		for (const [name, version] of Object.entries(runtimePins)) {
			const records = Object.values(lock.packages).filter(([id]) => id.startsWith(`${name}@`));
			expect(records.map(([id]) => id)).toEqual([`${name}@${version}`]);
		}

		// Follow published first-party dependencies from real consumer directories.
		const workspaces = new Map<string, Consumer>();
		for (const path of [
			'',
			'services/workers',
			'services/atom-services',
			'packages/atom-rules-engine',
			'packages/types',
		]) {
			workspaces.set(join(root, path), lock.workspaces[path]);
		}
		const consumers = new Map(workspaces);
		for (const [directory, locked] of consumers) {
			const manifest: Consumer = await Bun.file(join(directory, 'package.json')).json();
			for (const [name, version] of Object.entries(runtimePins)) {
				const spec = manifest.dependencies?.[name];
				if (spec === undefined && locked.dependencies?.[name] === undefined) continue;
				const edge = `${directory} → ${name}`;
				expect(spec, edge).toBe(locked.dependencies?.[name]);
				// Only the published packages use a compatible range for IID.
				const range = name === '@0xintuition/iid' && !workspaces.has(directory);
				expect(spec, edge).toBe(range ? `^${version}` : version);
				expect(await resolveManifest(name, directory), edge).toBe(
					await resolveManifest(name, root)
				);
			}
			for (const [name, spec] of Object.entries(manifest.dependencies ?? {})) {
				if (!name.startsWith('@0xintuition/') || spec.startsWith('workspace:')) continue;
				const file = await resolveManifest(name, directory);
				consumers.set(dirname(file), lock.packages[name][2]);
			}
		}
	});

	test.each([
		'atom-parser',
		'atom-classification',
		'atom-enrichment',
		'atom-runtime',
	])('%s resolves compiled public exports at the pinned version', async (name) => {
		const specifier = `@0xintuition/${name}`;
		const manifest = JSON.parse(
			await readFile(fileURLToPath(import.meta.resolve(`${specifier}/package.json`)), 'utf8')
		);
		expect(manifest.version).toBe(
			rootManifest.dependencies[specifier as keyof typeof rootManifest.dependencies]
		);
		expect(manifest.private).toBe(false);
		const entry = await realpath(fileURLToPath(import.meta.resolve(specifier)));
		expect(entry).toEndWith(join(sep, 'dist', 'index.js'));
	});

	test('compiled parser output survives the worker persistence boundary', async () => {
		const parsed = await parseAtom('https://example.com/item', { remoteFetch: false });
		const compact = toCompactParseResultMaybe(
			JSON.parse(JSON.stringify(toCompactParseResult(parsed)))
		);
		expect(compact).not.toBeNull();
		expect(compact?.kind).toBe('url');
		expect(compact?.normalizedInput).toBe('https://example.com/item');
		expect(compact?.canonicalId).toBe('https://example.com/item');
	});

	test('compiled classification and enrichment engines execute injected plugins', async () => {
		const classified = await createClientEngine({
			plugins: [createTypeProfilesPlugin(), createPlainTextPlugin()],
		}).classify({
			input: 'a shared runtime',
			mode: 'client-only',
			classificationSessionId: 'core-consumer',
		});
		expect(classified.resolved?.classifications[0]?.type).toBe('Thing');
		const result = await createEnrichmentEngine({
			plugins: [createMockPlugin({ mockArtifacts: [createMockArtifact()] })],
		}).enrich(createMockRequest());
		expect(result.status).toBe('success');
		expect(result.artifacts.map((artifact) => artifact.artifact_type)).toEqual(['opengraph']);
	});
});
