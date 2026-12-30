/**
 * Parity suite (FR-19, AC-24). For every corpus document that has a legacy
 * value, the normalized `name`, `description`, `url` and `image` are compared
 * with what the legacy indexer returned. The legacy indexer stores a missing
 * field as `""` and does not trim, so a legacy value is compared after
 * trimming and after mapping `""`, `"null"` and `"undefined"` to absent. A
 * legacy `image` that normalizer rule 5 removes (not an absolute http(s) URL,
 * an `ipfs://` URI or a `data:image/` value of at most 65,536 characters) is
 * also mapped to absent: Core drops it on purpose. A Core value is the
 * normalized document's field, or absent.
 *
 * Each field must match on at least 99% of documents, and every mismatch must
 * be listed in `deviations.json` with a reason. The list is compared exactly,
 * so a fixed mismatch must also be removed from it.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
	isAcceptedImage,
	normalizeLegacyDocument,
} from '../../services/workers/src/core/legacy-document';
import {
	type LoadedCorpusEntry,
	loadLegacyCorpus,
} from '../../services/workers/src/core/testing/legacy-corpus';

const FIELDS = ['name', 'description', 'url', 'image'] as const;
type Field = (typeof FIELDS)[number];
const LEGACY_TYPES_WITH_VALUES = new Set(['Thing', 'Person', 'Organization']);
const LEGACY_ABSENT = new Set(['', 'null', 'undefined']);

type Deviation = {
	atomId: string;
	field: Field;
	legacy: string | null;
	core: unknown;
	reason: string;
};

const DEVIATIONS = new URL('../fixtures/legacy-mainnet/corpus/deviations.json', import.meta.url);

/** A value as deviations.json records it: long values by length and sha2-256. */
function recorded(value: unknown): unknown {
	return typeof value === 'string' && value.length > 256
		? `sha256:${createHash('sha256').update(value).digest('hex')} (${value.length} chars)`
		: value;
}

function legacyValue(field: Field, value: string | null | undefined): string | undefined {
	if (typeof value !== 'string') return undefined;
	const trimmed = value.trim();
	if (LEGACY_ABSENT.has(trimmed)) return undefined;
	if (field === 'image' && !isAcceptedImage(trimmed)) return undefined;
	return trimmed;
}

/**
 * Corpus atoms the legacy indexer gave a value for, whose document Core reads:
 * an IPFS atom with a verified block, or an inline JSON atom. A verified block
 * Core does not extract (a directory root) stays in, with every Core field
 * absent, so a legacy value Core cannot reproduce is a listed deviation.
 */
function comparable(entries: LoadedCorpusEntry[]): LoadedCorpusEntry[] {
	return entries.filter(
		(entry) =>
			LEGACY_TYPES_WITH_VALUES.has(entry.legacy.type) &&
			(entry.verification !== undefined || entry.document !== undefined) &&
			FIELDS.some((field) => entry.legacy[field] !== undefined)
	);
}

function compare(entries: LoadedCorpusEntry[]) {
	const mismatches: Array<Omit<Deviation, 'reason'>> = [];
	const matched: Record<Field, number> = { name: 0, description: 0, url: 0, image: 0 };
	for (const entry of entries) {
		const document = entry.document;
		const normalized = (
			document && typeof document === 'object' && !Array.isArray(document)
				? normalizeLegacyDocument(document)
				: {}
		) as Record<string, unknown>;
		for (const field of FIELDS) {
			const legacy = legacyValue(field, entry.legacy[field]);
			const core = normalized[field];
			if (core === legacy) {
				matched[field] += 1;
			} else {
				mismatches.push({
					atomId: entry.atomId,
					field,
					legacy: recorded(entry.legacy[field] ?? null) as string | null,
					core: recorded(core === undefined ? null : core),
				});
			}
		}
	}
	return { mismatches, matched };
}

describe('legacy schema.org parity (AC-24)', () => {
	const entries = comparable(loadLegacyCorpus());
	const { mismatches, matched } = compare(entries);
	const deviations = JSON.parse(readFileSync(DEVIATIONS, 'utf8')) as Deviation[];

	test('the corpus has documents with legacy values to compare', () => {
		expect(entries.length).toBeGreaterThanOrEqual(100);
	});

	for (const field of FIELDS) {
		test(`${field} matches the legacy value on at least 99% of documents`, () => {
			expect(matched[field] * 100).toBeGreaterThanOrEqual(entries.length * 99);
		});
	}

	test('every mismatch is listed in deviations.json with a reason, and nothing else is', () => {
		for (const deviation of deviations) {
			expect(typeof deviation.reason === 'string' && deviation.reason.trim().length > 0).toBe(true);
		}
		const key = (row: Omit<Deviation, 'reason'>) =>
			JSON.stringify([row.atomId, row.field, row.legacy, row.core]);
		expect(deviations.map(key).sort()).toEqual(mismatches.map(key).sort());
	});
});
