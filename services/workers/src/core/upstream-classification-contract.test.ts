/**
 * Consumer contract for the installed `@0xintuition/atom-classification`
 * legacy-vocabulary exports (FR-4): AC-5, AC-6 and AC-29, run against the
 * engine Core builds (`createClassificationRuntime`) with a transport that
 * records and fails every request. The package's own suite runs upstream.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import * as dns from 'node:dns';
import * as dnsPromises from 'node:dns/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import { dirname, join } from 'node:path';
import {
	type ClassificationRequest,
	createClassificationEngine,
	createLegacyVocabularyPlugin,
	matchCaip10Atom,
	matchSchemaOrgTerm,
	refineSchemaTypeFromUrl,
} from '@0xintuition/atom-classification';
import {
	createClassificationRuntime,
	createCoreClassificationPlugins,
} from '@0xintuition/atom-services/runtime';
import { getScheme } from '@0xintuition/iid';
import { deriveClassificationResultFromRuntime } from './classification';
import { loadLegacyCorpus } from './testing/legacy-corpus';

// --- recording transport: every DNS lookup, HTTP(S) request and fetch is
// recorded and fails. Restored after this file so other files are unaffected.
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
const hostOf = (value: unknown): string => {
	if (typeof value === 'string' || value instanceof URL) {
		try {
			return new URL(String(value)).host;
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
		lookup: async (host: string) => refuse(`dns:${host}`),
	}));
	mock.module('node:dns', () => ({
		...originals.dns,
		lookup: (host: string) => refuse(`dns:${host}`),
	}));
	mock.module('node:http', () => ({
		...originals.http,
		request: (target: unknown) => refuse(`http:${hostOf(target)}`),
		get: (target: unknown) => refuse(`http:${hostOf(target)}`),
	}));
	mock.module('node:https', () => ({
		...originals.https,
		request: (target: unknown) => refuse(`https:${hostOf(target)}`),
		get: (target: unknown) => refuse(`https:${hostOf(target)}`),
	}));
	globalThis.fetch = (async (target: unknown) =>
		refuse(
			`fetch:${hostOf(target instanceof Request ? target.url : target)}`
		)) as unknown as typeof fetch;
});
afterEach(() => {
	requests.length = 0;
});
afterAll(() => {
	mock.module('node:dns/promises', () => originals.dnsPromises);
	mock.module('node:dns', () => originals.dns);
	mock.module('node:http', () => originals.http);
	mock.module('node:https', () => originals.https);
	globalThis.fetch = originals.fetch;
});

const runtimeOptions = {
	defaultPreset: 'default' as const,
	cacheProvider: 'none' as const,
	memoryCacheMaxEntries: 10,
	classificationMemoryCacheMaxEntries: 10,
	classificationResolverCacheTtlMs: 1000,
	cacheHttpTimeoutMs: 1000,
	env: {},
};

const EIP155_MIXED = 'caip10:eip155:1:0xAbCdEf0123456789aBcDeF0123456789AbCdEf01';
const EIP155_BASE = 'caip10:eip155:8453:0x52908400098527886E0F7030069857D2E4169EE7';
const BIP122 = 'caip10:bip122:000000000019d6689c085ae165831e93:128Lkh3S7CkDTBZ8W7BbpsN3YYizJMp8p6';
const BARE_ADDRESS = '0x52908400098527886E0F7030069857D2E4169EE7';

function classifierRequest(input: string): Readonly<ClassificationRequest> {
	return { input, mode: 'client-only', inputIntent: 'generic' } as ClassificationRequest;
}

describe('AC-5: the legacy-vocabulary plugin in Core’s classification engine', () => {
	test('the default preset plus the plugin types terms and CAIP-10 atoms with zero requests', async () => {
		const engine = createClassificationRuntime(runtimeOptions).engine;
		const cases = [
			['https://schema.org/keywords', 'DefinedTerm'],
			[EIP155_MIXED, 'EthereumAccount'],
			[BIP122, 'Thing'],
		] as const;
		for (const [input, schemaType] of cases) {
			const result = await engine.classify({ input, mode: 'progressive' });
			const atom = result.resolved?.atoms[0];
			expect(atom?.schemaType).toBe(schemaType);
			expect(atom?.metadata?.provider).toBe('legacy-vocabulary');
			expect(result.classification?.domain).toBe('legacy-vocabulary');
		}
		expect(requests).toEqual([]);
	});

	test('the plugin does not claim a non-term schema.org URL, the bare host or a bare address', async () => {
		const [classifier] = createLegacyVocabularyPlugin().classifiers ?? [];
		for (const input of ['https://schema.org/docs/gs.html', 'https://schema.org/', BARE_ADDRESS]) {
			expect(matchSchemaOrgTerm(input)).toBeUndefined();
			expect(matchCaip10Atom(input)).toBeUndefined();
			expect(await classifier?.classify(input, classifierRequest(input))).toBeNull();
		}
		const engine = createClassificationRuntime(runtimeOptions).engine;
		for (const input of ['https://schema.org/docs/gs.html', 'https://schema.org/', BARE_ADDRESS]) {
			const result = await engine.classify({ input, mode: 'progressive' });
			expect(result.classification?.domain).not.toBe('legacy-vocabulary');
			expect(result.resolved?.atoms[0]?.metadata?.provider).not.toBe('legacy-vocabulary');
		}
	});

	test('matchCaip10Atom returns the iid caip10 canonical value with the address lower-cased', () => {
		const remainder = EIP155_MIXED.slice('caip10:'.length);
		const canonical = getScheme('caip10')?.canonicalize(remainder);
		expect(typeof canonical).toBe('string');
		expect(matchCaip10Atom(EIP155_MIXED)).toEqual({
			namespace: 'eip155',
			canonical: canonical as string,
		});
		expect(canonical).toBe('eip155:1:0xabcdef0123456789abcdef0123456789abcdef01');
		expect(matchCaip10Atom(`  ${EIP155_MIXED}  `)?.canonical).toBe(canonical as string);
		expect(matchCaip10Atom('caip10:garbage')).toBeUndefined();
		expect(matchCaip10Atom('eip155:1:0xabc')).toBeUndefined();
	});

	test('matchSchemaOrgTerm accepts only bare term paths on schema.org', () => {
		expect(matchSchemaOrgTerm(' https://schema.org/keywords ')).toEqual({
			term: 'keywords',
			url: 'https://schema.org/keywords',
		});
		expect(matchSchemaOrgTerm('http://www.schema.org/FollowAction')).toEqual({
			term: 'FollowAction',
			url: 'https://schema.org/FollowAction',
		});
		for (const input of [
			'https://user:pw@schema.org/Thing',
			'https://schema.org:8443/Thing',
			'https://schema.org/Thing?x=1',
			'https://schema.org/Thing#top',
			'https://schema.org/1Thing',
			'https://schema.org/Thing/sub',
			'https://example.schema.org/Thing',
			'ftp://schema.org/Thing',
		]) {
			expect(matchSchemaOrgTerm(input)).toBeUndefined();
		}
	});

	test('a term gets the identifier hints the default URL resolver emits for it', async () => {
		const withPlugin = await createClassificationRuntime(runtimeOptions).engine.classify({
			input: 'https://schema.org/keywords',
			mode: 'progressive',
		});
		const withoutPlugin = await createClassificationEngine({
			runtime: 'server',
			plugins: createCoreClassificationPlugins({}).filter(
				(plugin) => plugin.manifest.id !== 'legacy-vocabulary'
			),
		}).classify({ input: 'https://schema.org/keywords', mode: 'progressive' });
		const hints = (result: typeof withPlugin) => {
			const atom = result.resolved?.atoms[0];
			return atom && 'hints' in atom ? atom.hints.identifierSet : undefined;
		};
		expect(withoutPlugin.classification?.domain).not.toBe('legacy-vocabulary');
		expect(hints(withPlugin)).toEqual(hints(withoutPlugin));
		expect(hints(withPlugin)).toEqual(['int:url:https://schema.org/keywords']);
	});

	test('the plugin imports @0xintuition/iid from its root only', async () => {
		const entry = Bun.resolveSync('@0xintuition/atom-classification', import.meta.dir);
		const directory = join(dirname(entry), 'plugins', 'legacy-vocabulary');
		const specifiers: string[] = [];
		for (const file of ['index.js', 'matchers.js', 'refine-schema-type.js']) {
			const source = await Bun.file(join(directory, file)).text();
			for (const match of source.matchAll(/from\s+["'](@0xintuition\/iid[^"']*)["']/g)) {
				specifiers.push(match[1] as string);
			}
		}
		expect(specifiers.length).toBeGreaterThan(0);
		expect(new Set(specifiers)).toEqual(new Set(['@0xintuition/iid']));
	});
});

describe('AC-29: caip10 atoms are typed offline and keep their canonical value', () => {
	test('eip155 is EthereumAccount, bip122 is Thing, each result stores the canonical value', async () => {
		const engine = createClassificationRuntime(runtimeOptions).engine;
		const expected = [
			[EIP155_BASE, 'EthereumAccount', 'eip155:8453:0x52908400098527886e0f7030069857d2e4169ee7'],
			[BIP122, 'Thing', BIP122.slice('caip10:'.length)],
		] as const;
		for (const [input, schemaType, canonical] of expected) {
			const classification = await engine.classify({ input, mode: 'progressive' });
			const stored = deriveClassificationResultFromRuntime({
				classification,
				targetUrl: undefined,
				targetSource: undefined,
			});
			expect(stored).toMatchObject({
				status: 'recognized',
				provider: 'legacy-vocabulary',
				schemaType,
				category: 'thing',
				canonicalId: canonical,
			});
			expect(matchCaip10Atom(input)?.canonical).toBe(canonical);
		}
		expect(requests).toEqual([]);
	});

	test('a result from any other provider carries no canonicalId', async () => {
		const classification = await createClassificationRuntime(runtimeOptions).engine.classify({
			input: BARE_ADDRESS,
			mode: 'progressive',
		});
		const stored = deriveClassificationResultFromRuntime({
			classification,
			targetUrl: undefined,
			targetSource: undefined,
		});
		expect(stored.provider).not.toBe('legacy-vocabulary');
		expect(stored).not.toHaveProperty('canonicalId');
	});
});

describe('AC-6: refineSchemaTypeFromUrl', () => {
	const REFINED = new Set([
		'SocialMediaAccount',
		'SoftwareSourceCode',
		'MusicRecording',
		'MusicAlbum',
		'MusicGroup',
		'Movie',
		'TVSeries',
		'Book',
		'PodcastSeries',
	]);

	test('each row of the pattern table returns its type, with or without www', () => {
		const rows = [
			['https://x.com/intuition', 'SocialMediaAccount'],
			['https://twitter.com/intuition', 'SocialMediaAccount'],
			['https://instagram.com/intuition', 'SocialMediaAccount'],
			['https://www.tiktok.com/@intuition', 'SocialMediaAccount'],
			['https://github.com/0xIntuition', 'SocialMediaAccount'],
			['https://github.com/0xIntuition/intuition-core', 'SoftwareSourceCode'],
			['https://www.npmjs.com/package/zod', 'SoftwareSourceCode'],
			['https://www.npmjs.com/package/@0xintuition/iid', 'SoftwareSourceCode'],
			['https://open.spotify.com/track/1qbmS6ep2hbBRaEZFpn7BX', 'MusicRecording'],
			['https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy', 'MusicAlbum'],
			['https://open.spotify.com/artist/0TnOYISbd1XYRBk9myaseg', 'MusicGroup'],
			['https://open.spotify.com/show/2MAi0BvDc6GTFvKFPXnkCL', 'PodcastSeries'],
			['https://www.themoviedb.org/movie/603', 'Movie'],
			['https://www.themoviedb.org/tv/1399', 'TVSeries'],
			['https://www.goodreads.com/book/show/2767052', 'Book'],
			['https://openlibrary.org/works/OL45804W', 'Book'],
			['https://www.github.com/0xIntuition/intuition-core', 'SoftwareSourceCode'],
		] as const;
		for (const [url, type] of rows) {
			expect({ url, type: refineSchemaTypeFromUrl(url) }).toEqual({ url, type });
		}
	});

	test('other URLs, reserved paths and other shapes return undefined', () => {
		for (const url of [
			'https://www.example.com/',
			'https://en.wikipedia.org/wiki/Ada_Lovelace',
			'https://github.com/settings',
			'https://x.com/home',
			'https://github.com/a/b/c',
			'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
			'https://www.themoviedb.org/person/287',
			'https://schema.org/Thing',
			'not a url',
			'ftp://github.com/a/b',
		]) {
			expect({ url, type: refineSchemaTypeFromUrl(url) }).toEqual({ url, type: undefined });
		}
	});

	test('every URL in the committed fixtures returns undefined or one of the nine types', async () => {
		const root = join(import.meta.dir, '../../../../tests/fixtures/legacy-mainnet');
		const urls = new Set<string>();
		const collect = (value: unknown): void => {
			if (typeof value === 'string') {
				const trimmed = value.trim();
				if (/^https?:\/\//i.test(trimmed)) urls.add(trimmed);
			} else if (Array.isArray(value)) {
				for (const entry of value) collect(entry);
			} else if (value && typeof value === 'object') {
				for (const entry of Object.values(value)) collect(entry);
			}
		};
		for (const path of new Bun.Glob('**/*.json').scanSync({ cwd: root })) {
			collect(await Bun.file(join(root, path)).json());
		}
		// The mainnet corpus keeps its documents inside verified blocks.
		for (const entry of loadLegacyCorpus()) collect(entry.document);
		expect(urls.size).toBeGreaterThan(150);
		for (const url of urls) {
			const type = refineSchemaTypeFromUrl(url);
			expect(type === undefined || REFINED.has(type)).toBe(true);
		}
	});
});
