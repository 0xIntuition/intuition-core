import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { normalizeLegacyDocument } from './legacy-document';
import type { CompactParseResult } from './parse';
import {
	isSchemaOrgStructuredDocument,
	isSchemaOrgTermInput,
	resolveFallbackUrl,
	resolveStructuredDocumentTarget,
} from './structured-targets';
import { loadLegacyCorpus } from './testing/legacy-corpus';

const HANDOFF = join(import.meta.dir, '../../../../tests/fixtures/legacy-mainnet/handoff');

type Case = {
	name: string;
	rawInput: string | null;
	parseResult: CompactParseResult;
	expected?: { url: string; source: string } | null | 'main';
};
const cases = (await Bun.file(join(HANDOFF, 'cases.json')).json()) as {
	targets: Case[];
	handoff: Case[];
	parity: Case[];
};
const main = (await Bun.file(join(HANDOFF, 'main-snapshots.json')).json()) as Record<
	'targets' | 'handoff' | 'parity',
	Record<string, { selector: { url?: string; source?: string } }>
>;

function documentOf(
	data: Record<string, unknown>
): NonNullable<CompactParseResult['structuredDocument']> {
	return {
		source: 'inline_json',
		format: 'jsonld',
		topLevelType: 'object',
		urlCandidates: [],
		data,
	};
}

describe('AC-26: resolveStructuredDocumentTarget (FR-21)', () => {
	for (const entry of cases.targets) {
		test(entry.name, () => {
			const target = resolveStructuredDocumentTarget(entry.parseResult.structuredDocument);
			if (entry.expected === 'main') {
				expect(isSchemaOrgStructuredDocument(entry.parseResult.structuredDocument)).toBe(false);
				expect(JSON.parse(JSON.stringify(target))).toEqual(
					main.targets[entry.name]?.selector ?? {}
				);
			} else if (entry.expected === null) {
				expect(target).toEqual({ url: undefined, source: undefined });
			} else {
				expect(target).toEqual(entry.expected as { url: string; source: 'structured_document' });
			}
		});
	}

	test('every schema.org target is the normalized url or one of the sameAs entries', () => {
		for (const entry of [...cases.targets, ...cases.handoff, ...cases.parity]) {
			const structured = entry.parseResult.structuredDocument;
			if (!isSchemaOrgStructuredDocument(structured)) continue;
			const target = resolveStructuredDocumentTarget(structured).url;
			if (target === undefined) continue;
			const normalized = normalizeLegacyDocument(structured?.data) as Record<string, unknown>;
			const sameAs = ([] as unknown[])
				.concat(normalized.sameAs ?? [])
				.filter((value): value is string => typeof value === 'string')
				.map((value) => value.trim());
			expect([normalized.url, ...sameAs]).toContain(target);
		}
	});

	test('across the mainnet corpus, every schema.org target is the normalized url or a sameAs entry', () => {
		let checked = 0;
		for (const entry of loadLegacyCorpus()) {
			if (!entry.document || typeof entry.document !== 'object' || Array.isArray(entry.document)) {
				continue;
			}
			const structured = documentOf(entry.document as Record<string, unknown>);
			if (!isSchemaOrgStructuredDocument(structured)) continue;
			checked += 1;
			const target = resolveStructuredDocumentTarget(structured).url;
			if (target === undefined) continue;
			const normalized = normalizeLegacyDocument(structured.data) as Record<string, unknown>;
			const sameAs = ([] as unknown[])
				.concat(normalized.sameAs ?? [])
				.filter((value): value is string => typeof value === 'string')
				.map((value) => value.trim());
			expect({ atomId: entry.atomId, target, candidates: [normalized.url, ...sameAs] }).toEqual({
				atomId: entry.atomId,
				target,
				candidates: expect.arrayContaining([target]),
			});
		}
		expect(checked).toBeGreaterThan(100);
	});

	test('a document without a schema.org context selects what main selects', () => {
		for (const group of ['targets', 'handoff', 'parity'] as const) {
			for (const entry of cases[group]) {
				if (isSchemaOrgStructuredDocument(entry.parseResult.structuredDocument)) continue;
				const target = resolveStructuredDocumentTarget(entry.parseResult.structuredDocument);
				expect(JSON.parse(JSON.stringify(target))).toEqual(main[group][entry.name]?.selector);
			}
		}
	});

	test('urlCandidates are not read for a schema.org document', () => {
		const structured = {
			...documentOf({ '@context': 'https://schema.org', '@type': 'Thing', name: 'x' }),
			urlCandidates: [{ field: 'homepage', url: 'https://home.example/' }],
		};
		expect(resolveStructuredDocumentTarget(structured)).toEqual({
			url: undefined,
			source: undefined,
		});
	});

	test('sameAs entries that are not strings or not valid URLs are passed over, in order', () => {
		const structured = documentOf({
			'@context': 'https://schema.org',
			sameAs: [
				null,
				7,
				{ url: 'https://object.example/' },
				'http:missing-slashes',
				' https://ok.example/1 ',
			],
		});
		expect(resolveStructuredDocumentTarget(structured)).toEqual({
			url: 'https://ok.example/1',
			source: 'structured_document_same_as',
		});
	});

	test('vocabulary URLs on either host and scheme are never a target', () => {
		const structured = documentOf({
			'@context': 'https://schema.org',
			url: 'http://www.schema.org/Person',
			sameAs: 'https://schema.org/Organization',
		});
		expect(resolveStructuredDocumentTarget(structured).url).toBeUndefined();
		const docsPage = documentOf({
			'@context': 'https://schema.org',
			url: 'https://schema.org/docs/gs.html',
		});
		expect(resolveStructuredDocumentTarget(docsPage)).toEqual({
			url: 'https://schema.org/docs/gs.html',
			source: 'structured_document',
		});
	});

	test('no structured document or a non-object document keeps the previous result', () => {
		expect(resolveStructuredDocumentTarget(undefined)).toEqual({
			url: undefined,
			source: undefined,
		});
		expect(
			resolveStructuredDocumentTarget({
				...documentOf({}),
				topLevelType: 'array',
				data: ['https://a.example/'],
				urlCandidates: [{ url: 'https://a.example/' }],
			})
		).toEqual({ url: 'https://a.example/', source: 'structured_document' });
	});
});

describe('FR-23: schema.org term atoms have no fallback target', () => {
	const termParse: CompactParseResult = {
		kind: 'url',
		normalizedInput: 'https://schema.org/keywords',
		canonicalId: 'https://schema.org/keywords',
		remote: { finalUrl: 'https://schema.org/keywords' },
	};

	test('isSchemaOrgTermInput matches trimmed term URLs only', () => {
		expect(isSchemaOrgTermInput(' https://schema.org/keywords ')).toBe(true);
		expect(isSchemaOrgTermInput('https://schema.org/')).toBe(false);
		expect(isSchemaOrgTermInput(null)).toBe(false);
		expect(isSchemaOrgTermInput(undefined)).toBe(false);
	});

	test('the remote final URL, canonical id and raw input are not used', () => {
		expect(resolveFallbackUrl(termParse, 'https://schema.org/keywords')).toBeUndefined();
		expect(resolveFallbackUrl(termParse, null)).toBeUndefined();
	});

	test('any other URL atom keeps its fallback order', () => {
		expect(
			resolveFallbackUrl(
				{
					...termParse,
					normalizedInput: 'https://example.org/a',
					remote: { finalUrl: 'https://example.org/b' },
				},
				'https://example.org/a'
			)
		).toBe('https://example.org/b');
	});
});
