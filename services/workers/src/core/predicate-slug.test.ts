import { describe, expect, test } from 'bun:test';
import {
	PREDICATE_LABEL_MAX_CHARACTERS,
	predicateLabelFromName,
	predicateSlugFromName,
	refinedPredicateValues,
} from './predicate-slug';

const ID = `0xa632a94306ab1d56${'0'.repeat(48)}`;

describe('predicate slug (FR-27)', () => {
	test('AC-32: has type', () => {
		expect(refinedPredicateValues({ id: ID, name: 'has type' })).toEqual({
			label: 'has type',
			slug: 'has-type-a632a94306ab1d56',
		});
	});

	test('folds accents and compatibility forms, lowercases, joins runs with one dash', () => {
		expect(predicateSlugFromName('Café  Société', ID)).toBe('cafe-societe-a632a94306ab1d56');
		expect(predicateSlugFromName('ﬁle №1', ID)).toBe('file-no1-a632a94306ab1d56');
		expect(predicateSlugFromName('İstanbul', ID)).toBe('istanbul-a632a94306ab1d56');
		expect(predicateSlugFromName('  --Has__Trust  Provider!!  ', ID)).toBe(
			'has-trust-provider-a632a94306ab1d56'
		);
	});

	test('a name with nothing in [a-z0-9] gets the fallback base', () => {
		expect(predicateSlugFromName('日本語', ID)).toBe('predicate-a632a94306ab1d56');
		expect(predicateSlugFromName('🙂 — 🙂', ID)).toBe('predicate-a632a94306ab1d56');
	});

	test('the base is cut to 80 characters and trimmed again', () => {
		const name = `${'a'.repeat(79)} bcd`;
		const slug = predicateSlugFromName(name, ID);
		expect(slug).toBe(`${'a'.repeat(79)}-a632a94306ab1d56`);
		const long = predicateSlugFromName('x'.repeat(300), ID);
		expect(long).toBe(`${'x'.repeat(80)}-a632a94306ab1d56`);
	});

	test('the label is the trimmed name cut to 200 code points', () => {
		expect(predicateLabelFromName('  has type  ')).toBe('has type');
		const emoji = '🙂'.repeat(250);
		const label = predicateLabelFromName(emoji);
		expect([...label]).toHaveLength(PREDICATE_LABEL_MAX_CHARACTERS);
		expect(label).toBe('🙂'.repeat(200));
	});

	test('every slug matches the shape the action accepts', () => {
		for (const name of ['has type', '日本語', `${'z'.repeat(90)}`, 'a-b', '-']) {
			const slug = predicateSlugFromName(name, ID);
			expect(slug).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
			expect(slug.endsWith('-a632a94306ab1d56')).toBe(true);
		}
	});
});
