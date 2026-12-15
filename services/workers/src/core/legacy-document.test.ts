import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import {
	isAbsoluteHttpUrl,
	isSchemaOrgDocument,
	MAX_DATA_IMAGE_LENGTH,
	normalizeLegacyDocument,
	SCHEMA_ORG_CONTEXT,
} from './legacy-document';
import { loadLegacyCorpus } from './testing/legacy-corpus';

const SYNTHETIC = new URL('../../../../tests/fixtures/legacy-mainnet/synthetic/', import.meta.url);

type NormalizerCase = { input: unknown; expected?: unknown };
type NormalizerFixture = { rule?: number; description: string; cases: NormalizerCase[] };

function readJson<T>(relative: string): T {
	return JSON.parse(readFileSync(new URL(relative, SYNTHETIC), 'utf8')) as T;
}

function normalizerFixtures(): Array<[string, NormalizerFixture]> {
	return readdirSync(new URL('normalizer/', SYNTHETIC))
		.filter((name) => name.endsWith('.json'))
		.sort()
		.map((name) => [name, readJson<NormalizerFixture>(`normalizer/${name}`)]);
}

/** The documents of the mainnet corpus: verified IPFS documents and inline JSON atoms. */
function mainnetDocuments(): unknown[] {
	return loadLegacyCorpus()
		.map((entry) => entry.document)
		.filter((document) => document !== undefined);
}

/**
 * Every document in the fixtures: normalizer inputs, the documents of the
 * synthetic blocks and the mainnet corpus documents.
 */
function corpusDocuments(): unknown[] {
	const documents = normalizerFixtures().flatMap(([, fixture]) =>
		fixture.cases.map((entry) => entry.input)
	);
	for (const name of readdirSync(new URL('blocks/', SYNTHETIC))) {
		const block = readJson<{ documentBase64?: string }>(`blocks/${name}`);
		if (block.documentBase64) {
			documents.push(JSON.parse(Buffer.from(block.documentBase64, 'base64').toString('utf8')));
		}
	}
	documents.push(...mainnetDocuments());
	return documents;
}

const RULE_FILES = [
	'rule-1-context.json',
	'rule-2-null.json',
	'rule-3-strings.json',
	'rule-4-url.json',
	'rule-5-image.json',
];

describe('normalizeLegacyDocument fixtures', () => {
	test('one fixture exists for each of the five rules', () => {
		const rules = normalizerFixtures()
			.map(([, fixture]) => fixture.rule)
			.filter((rule): rule is number => rule !== undefined)
			.sort();
		expect(rules).toEqual([1, 2, 3, 4, 5]);
		expect(normalizerFixtures().map(([name]) => name)).toEqual(
			expect.arrayContaining([...RULE_FILES, 'nested-junk.json', 'not-schema-org.json'])
		);
	});

	for (const name of [...RULE_FILES, 'nested-junk.json']) {
		test(`${name} matches its snapshot, key order included`, () => {
			const fixture = readJson<NormalizerFixture>(`normalizer/${name}`);
			expect(fixture.cases.length).toBeGreaterThan(0);
			for (const entry of fixture.cases) {
				const output = normalizeLegacyDocument(entry.input);
				// JSON text compares key order as well as values.
				expect(JSON.stringify(output)).toBe(JSON.stringify(entry.expected));
			}
		});
	}

	test('documents without a schema.org context are returned unchanged', () => {
		const fixture = readJson<NormalizerFixture>('normalizer/not-schema-org.json');
		for (const entry of fixture.cases) {
			const before = JSON.stringify(entry.input);
			expect(normalizeLegacyDocument(entry.input)).toBe(entry.input);
			expect(JSON.stringify(entry.input)).toBe(before);
		}
	});

	test('normalize(normalize(d)) deep-equals normalize(d) for every corpus document', () => {
		const documents = corpusDocuments();
		expect(documents.length).toBeGreaterThan(150);
		for (const document of documents) {
			const once = normalizeLegacyDocument(document);
			const twice = normalizeLegacyDocument(once);
			expect(twice).toEqual(once);
			expect(JSON.stringify(twice)).toBe(JSON.stringify(once));
		}
	});

	test('returns every mainnet corpus document without a schema.org context unchanged', () => {
		const others = mainnetDocuments().filter((document) => !isSchemaOrgDocument(document));
		expect(others.length).toBeGreaterThan(0);
		for (const document of others) {
			expect(normalizeLegacyDocument(document)).toBe(document);
		}
	});

	test('never mutates its input', () => {
		for (const document of corpusDocuments()) {
			const before = JSON.stringify(document);
			normalizeLegacyDocument(document);
			expect(JSON.stringify(document)).toBe(before);
		}
	});
});

describe('normalizeLegacyDocument nested junk (AC-23)', () => {
	test('removes the three top-level keys and keeps the nested object and array as they were', () => {
		const [entry] = readJson<NormalizerFixture>('normalizer/nested-junk.json').cases;
		const input = entry?.input as Record<string, unknown>;
		expect(input.description).toBe('');
		expect(input.image).toBe(' null ');
		expect(input.alternateName).toBeNull();

		const output = normalizeLegacyDocument(input);
		expect(Object.hasOwn(output, 'description')).toBe(false);
		expect(Object.hasOwn(output, 'image')).toBe(false);
		expect(Object.hasOwn(output, 'alternateName')).toBe(false);
		expect(output.author).toEqual(input.author);
		expect(output.keywords).toEqual(input.keywords);
		expect(output.author).toEqual({ name: 'null', email: '', url: null, jobTitle: 'undefined' });
		expect(output.keywords).toEqual(['', 'null', 'undefined', null]);
	});
});

describe('normalizeLegacyDocument rules', () => {
	const doc = (fields: Record<string, unknown>) => ({
		'@context': 'https://schema.org',
		...fields,
	});

	test('keeps a data:image/ value of exactly 65,536 characters and removes a longer one', () => {
		const prefix = 'data:image/png;base64,';
		const atLimit = prefix + 'A'.repeat(MAX_DATA_IMAGE_LENGTH - prefix.length);
		const overLimit = `${atLimit}A`;
		expect(atLimit.length).toBe(65_536);
		expect(normalizeLegacyDocument(doc({ image: atLimit }))).toEqual(doc({ image: atLimit }));
		expect(normalizeLegacyDocument(doc({ image: overLimit }))).toEqual(doc({}));
		// The limit applies after trimming.
		expect(normalizeLegacyDocument(doc({ image: ` ${atLimit} ` }))).toEqual(
			doc({ image: atLimit })
		);
	});

	test('the length limit does not apply to http(s) or ipfs:// images', () => {
		const long = `https://example.com/${'a'.repeat(MAX_DATA_IMAGE_LENGTH)}`;
		expect(normalizeLegacyDocument(doc({ image: long }))).toEqual(doc({ image: long }));
	});

	test('a junk url or image is removed by rule 3 before rules 4 and 5 apply', () => {
		expect(normalizeLegacyDocument(doc({ url: 'null', image: '' }))).toEqual(doc({}));
	});

	test('the output always carries the canonical context', () => {
		for (const context of ['http://schema.org', 'https://schema.org/', '  http://schema.org/  ']) {
			expect(normalizeLegacyDocument({ '@context': context })).toEqual({
				'@context': SCHEMA_ORG_CONTEXT,
			});
		}
	});

	test('a __proto__ key stays an own property and never changes the prototype', () => {
		const input = JSON.parse(
			'{"@context":"https://schema.org","__proto__":{"polluted":true},"name":"Ada"}'
		);
		const output = normalizeLegacyDocument(input) as Record<string, unknown>;
		expect(Object.getPrototypeOf(output)).toBe(Object.prototype);
		expect(Object.hasOwn(output, '__proto__')).toBe(true);
		expect((output as { polluted?: unknown }).polluted).toBeUndefined();
		expect(Object.keys(output)).toEqual(['@context', '__proto__', 'name']);
	});
});

describe('isSchemaOrgDocument', () => {
	test.each([
		['https://schema.org', true],
		['http://schema.org', true],
		['https://schema.org/', true],
		[' http://schema.org/ ', true],
		['https://schema.org//', false],
		['https://www.schema.org', false],
		['schema.org', false],
		['HTTPS://SCHEMA.ORG', false],
	])('@context %p is %p', (context, expected) => {
		expect(isSchemaOrgDocument({ '@context': context })).toBe(expected);
	});

	test('needs an object with a string @context', () => {
		expect(isSchemaOrgDocument(null)).toBe(false);
		expect(isSchemaOrgDocument([{ '@context': 'https://schema.org' }])).toBe(false);
		expect(isSchemaOrgDocument({ '@context': ['https://schema.org'] })).toBe(false);
		expect(isSchemaOrgDocument({ name: 'Ada' })).toBe(false);
	});
});

describe('isAbsoluteHttpUrl', () => {
	test.each([
		['https://example.com', true],
		['http://example.com/a?b#c', true],
		['HTTP://EXAMPLE.COM', true],
		['https://', false],
		['http:/example.com', false],
		['http:example.com', false],
		['//example.com', false],
		['ftp://example.com', false],
		['ipfs://bafkreihfwinsxu54eivvwqnrx4ux37tv5eeqawdxu7gjclla22zyeyo5xm', false],
		[' https://example.com', false],
		['example.com', false],
	])('%p is %p', (value, expected) => {
		expect(isAbsoluteHttpUrl(value)).toBe(expected);
	});
});
