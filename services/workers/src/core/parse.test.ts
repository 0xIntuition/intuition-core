import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parseAtom } from '@0xintuition/atom-parser/parse';
import type { IpfsParseResult, ParseResult } from '@0xintuition/atom-parser/types';
import type { NodeProcessingPromotedFields } from '@0xintuition/database-kg/actions';
import {
	buildParseCompletion,
	type CompactParseResult,
	hasVerifiedIpfsDocument,
	type IpfsParseStatus,
	PARSE_RESULT_REVISION,
	type ParseCompletionPromotedFields,
	rawTypeForParseKind,
	resolveParseSearchText,
	resolvePromotedDocument,
	toCompactParseResult,
} from './parse';

describe('parse search projection', () => {
	test('restores legacy strings after authoritative parsing but keeps valid IID identities opaque', () => {
		expect(resolveParseSearchText({ kind: 'plain_string', normalizedInput: 'legacy value' })).toBe(
			'legacy value'
		);
		expect(
			resolveParseSearchText({ kind: 'iid', normalizedInput: 'opaque canonical identity' })
		).toBe('');
	});

	test('uses display fields for structured documents without indexing raw JSON', () => {
		const result: CompactParseResult = {
			kind: 'json',
			normalizedInput: '{"opaque":"payload"}',
			structuredDocument: {
				source: 'inline_json',
				format: 'jsonld',
				topLevelType: 'object',
				urlCandidates: [],
				data: { name: 'Display name', description: ['Display description'] },
			},
		};

		expect(resolveParseSearchText(result)).toBe('Display name Display description');
		expect(resolveParseSearchText({ kind: 'json', normalizedInput: '{"opaque":"payload"}' })).toBe(
			''
		);
	});

	test('retains canonical identifiers for understood non-opaque parser kinds', () => {
		expect(
			resolveParseSearchText({
				kind: 'url',
				normalizedInput: 'https://example.com/path',
				canonicalId: 'https://example.com/path',
			})
		).toBe('https://example.com/path');
	});
});

test('legacy compaction preserves typed and colon-bearing identifiers byte-for-byte', () => {
	for (const input of [
		'int:wd:film:Q188035',
		'int:wd:written-work:Q47461344',
		'int:other:value:with:colons',
	]) {
		const compact = toCompactParseResult({
			kind: 'plain_string',
			input,
			normalizedInput: input,
			original: input,
			trimmed: input,
			warnings: [],
			structuredDocument: undefined,
		});
		expect(compact.normalizedInput).toBe(input);
		expect(compact.canonicalId).toBe(input);
		expect(compact.identity).toBeUndefined();
	}
});

const RAW_FIXTURE = JSON.parse(
	readFileSync(
		new URL('../../../../tests/fixtures/legacy-mainnet/synthetic/blocks/raw.json', import.meta.url),
		'utf8'
	)
) as { cid: string; blockBase64: string };
const CID = RAW_FIXTURE.cid;
const SECRET_GATEWAY = 'https://user:s3cr3t-token@gateway.example/key/s3cr3t-token';

function ipfsParserResult(overrides: Partial<IpfsParseResult> = {}): IpfsParseResult {
	return {
		kind: 'ipfs',
		input: `ipfs://${CID}`,
		normalizedInput: `ipfs://${CID}`,
		warnings: [],
		canonicalUri: `ipfs://${CID}`,
		cid: CID,
		path: undefined,
		gatewayUrl: `${SECRET_GATEWAY}/ipfs/${CID}`,
		subtype: undefined,
		remote: undefined,
		structuredDocument: undefined,
		...overrides,
	};
}

function schemaOrgDocument(source: 'resolved_ipfs' | 'resolved_url' | 'inline_json') {
	return {
		source,
		format: 'jsonld' as const,
		topLevelType: 'object' as const,
		context: 'https://schema.org/',
		schemaType: 'Thing',
		urlCandidates: [],
		data: {
			'@context': 'https://schema.org/',
			'@type': 'Thing',
			name: '  Ada  ',
			description: ' Mathematician ',
			image: '',
			url: 'null',
		},
	};
}

describe('parse revision (FR-10)', () => {
	test('the persisted revision is 4', () => {
		expect(PARSE_RESULT_REVISION).toBe(4);
	});
});

describe('toCompactParseResult for IPFS (FR-7)', () => {
	test('writes no hints, so no gateway URL is persisted', () => {
		const compact = toCompactParseResult(ipfsParserResult());
		expect(compact.hints).toBeUndefined();
		expect(Object.hasOwn(compact, 'hints')).toBe(false);
		const serialized = JSON.stringify(compact);
		expect(serialized).not.toContain('s3cr3t-token');
		expect(serialized).not.toContain('gateway.example');
		expect(compact.identifiers).toEqual({ cid: CID });
	});

	test('keeps the CID path in identifiers', () => {
		const compact = toCompactParseResult(ipfsParserResult({ path: 'metadata.json' }));
		expect(compact.identifiers).toEqual({ cid: CID, path: 'metadata.json' });
	});

	test('other kinds keep their hints', async () => {
		const url = toCompactParseResult(
			await parseAtom('https://example.com/a', { remoteFetch: false })
		);
		expect(url.hints).toEqual({ host: 'example.com', path: '/a', scheme: 'https' });
	});
});

describe('raw type from parse kind (FR-9, AC-12)', () => {
	test.each([
		['ipfs', 'ipfs_uri'],
		['url', 'http_uri'],
		['json', 'json'],
		['iid', 'iid'],
		['ethereum_address', 'string'],
		['ens_name', 'string'],
		['isbn', 'string'],
		['plain_string', 'string'],
	] as const)('%s promotes %s', (kind, rawType) => {
		expect(rawTypeForParseKind(kind)).toBe(rawType);
	});

	test.each([
		[`ipfs://${CID}`, 'ipfs', 'ipfs_uri'],
		['https://example.com/item', 'url', 'http_uri'],
		['{"@context":"https://schema.org","name":"Ada"}', 'json', 'json'],
		['0x000000000000000000000000000000000000dEaD', 'ethereum_address', 'string'],
		['vitalik.eth', 'ens_name', 'string'],
		['978-0-306-40615-7', 'isbn', 'string'],
		['has type', 'plain_string', 'string'],
		['ipfs://not-a-cid', 'plain_string', 'string'],
		['ipfs://', 'plain_string', 'string'],
	] as const)('parsing %p gives kind %s and raw type %s', async (input, kind, rawType) => {
		const compact = toCompactParseResult(await parseAtom(input, { remoteFetch: false }));
		expect(compact.kind).toBe(kind);
		const completion = buildParseCompletion({
			result: compact,
			...(kind === 'ipfs' ? { ipfs: { cid: CID, status: 'pending' } } : {}),
		});
		expect(completion.promotedFields.rawType).toBe(rawType);
	});

	test('an IID parse with an identity promotes raw type iid and the canonical IID', () => {
		const completion = buildParseCompletion({
			result: {
				kind: 'iid',
				normalizedInput: 'iid:canonical',
				canonicalId: 'iid:canonical',
				identity: {
					raw: 'iid:raw',
					canonical: 'iid:canonical',
					scheme: 'test',
					value: 'canonical',
					anchorEligible: true,
					provenance: { producer: 'test', version: '0' },
				},
			},
		});
		expect(completion.promotedFields).toEqual({
			searchText: '',
			rawType: 'iid',
			iid: 'iid:canonical',
		});
	});
});

describe('verified IPFS documents (FR-20)', () => {
	const compact = (overrides: Partial<CompactParseResult> = {}): CompactParseResult => ({
		...toCompactParseResult(
			ipfsParserResult({ structuredDocument: schemaOrgDocument('resolved_ipfs') })
		),
		...overrides,
	});

	test('only a resolved status with a resolved_ipfs document is verified', () => {
		expect(hasVerifiedIpfsDocument(compact({ ipfs: { cid: CID, status: 'resolved' } }))).toBe(true);
		expect(hasVerifiedIpfsDocument(compact())).toBe(false);
		for (const status of ['pending', 'unavailable', 'rejected'] as const) {
			expect(hasVerifiedIpfsDocument(compact({ ipfs: { cid: CID, status } }))).toBe(false);
		}
		expect(
			hasVerifiedIpfsDocument(
				compact({
					ipfs: { cid: CID, status: 'resolved' },
					structuredDocument: schemaOrgDocument('resolved_url'),
				})
			)
		).toBe(false);
		expect(
			hasVerifiedIpfsDocument(
				compact({ ipfs: { cid: CID, status: 'resolved' }, structuredDocument: undefined })
			)
		).toBe(false);
		expect(
			hasVerifiedIpfsDocument({
				kind: 'url',
				normalizedInput: 'https://example.com',
				ipfs: { cid: CID, status: 'resolved' },
				structuredDocument: schemaOrgDocument('resolved_ipfs'),
			})
		).toBe(false);
	});

	test('an unverified IPFS document is never promoted nor used for search text', () => {
		const pending = compact({ ipfs: { cid: CID, status: 'pending' } });
		expect(resolvePromotedDocument(pending)).toBeUndefined();
		expect(resolveParseSearchText(pending)).toBe(`ipfs://${CID}`);
		// A previous-shape result (no ipfs field) holding an unchecked gateway document.
		expect(resolvePromotedDocument(compact())).toBeUndefined();
		expect(resolveParseSearchText(compact())).toBe(`ipfs://${CID}`);
	});

	test('other kinds promote their normalized document as before', () => {
		const json: CompactParseResult = {
			kind: 'json',
			normalizedInput: '{}',
			structuredDocument: schemaOrgDocument('inline_json'),
		};
		expect(resolvePromotedDocument(json)).toEqual({
			'@context': 'https://schema.org',
			'@type': 'Thing',
			name: 'Ada',
			description: 'Mathematician',
		});
		expect(resolveParseSearchText(json)).toBe('Ada Mathematician');
	});
});

describe('buildParseCompletion', () => {
	test('stamps the revision and the IPFS status on the persisted result', () => {
		const result = toCompactParseResult(ipfsParserResult());
		const ipfs: IpfsParseStatus = { cid: CID, status: 'unavailable', reason: 'not_found' };
		const completion = buildParseCompletion({ result, ipfs });
		expect(completion.data).toEqual({ ...result, revision: 4, ipfs });
		expect(completion.data.ipfs).not.toBe(ipfs);
		expect(result.revision).toBeUndefined();
		expect(result.ipfs).toBeUndefined();
	});

	test('stamps the revision on every other kind without an ipfs field', async () => {
		const result = toCompactParseResult(await parseAtom('has type', { remoteFetch: false }));
		const completion = buildParseCompletion({ result });
		expect(completion.data.revision).toBe(PARSE_RESULT_REVISION);
		expect(Object.hasOwn(completion.data, 'ipfs')).toBe(false);
		expect(completion.promotedFields).toEqual({ searchText: 'has type', rawType: 'string' });
	});

	test('requires the IPFS status for kind ipfs and refuses it for other kinds', () => {
		expect(() =>
			buildParseCompletion({ result: toCompactParseResult(ipfsParserResult()) })
		).toThrow('requires its ipfs status');
		expect(() =>
			buildParseCompletion({
				result: { kind: 'plain_string', normalizedInput: 'x' },
				ipfs: { cid: CID, status: 'pending' },
			})
		).toThrow('cannot carry an ipfs status');
	});

	test('a verified IPFS document is promoted normalized while the persisted document stays raw (AC-25)', () => {
		const result = toCompactParseResult(
			ipfsParserResult({ structuredDocument: schemaOrgDocument('resolved_ipfs') })
		);
		const completion = buildParseCompletion({ result, ipfs: { cid: CID, status: 'resolved' } });
		expect(completion.promotedFields).toEqual({
			searchText: 'Ada Mathematician',
			rawType: 'ipfs_uri',
			dataResolved: {
				'@context': 'https://schema.org',
				'@type': 'Thing',
				name: 'Ada',
				description: 'Mathematician',
			},
		});
		expect(completion.promotedFields.searchText).not.toContain(CID);
		const stored = completion.data.structuredDocument?.data as Record<string, unknown>;
		expect(stored.image).toBe('');
		expect(stored.url).toBe('null');
		expect(stored.name).toBe('  Ada  ');
	});

	test('a verified IPFS document with neither name nor description keeps the CID search text', () => {
		const document = schemaOrgDocument('resolved_ipfs');
		document.data = { ...document.data, name: ' null ', description: '' };
		const result = toCompactParseResult(ipfsParserResult({ structuredDocument: document }));
		const completion = buildParseCompletion({ result, ipfs: { cid: CID, status: 'resolved' } });
		expect(completion.promotedFields.searchText).toBe(`ipfs://${CID}`);
		expect(completion.promotedFields.dataResolved).toEqual({
			'@context': 'https://schema.org',
			'@type': 'Thing',
		});
	});

	test.each([
		['pending', { cid: CID, status: 'pending' }],
		['unavailable', { cid: CID, status: 'unavailable', reason: 'hash_mismatch' }],
		['rejected', { cid: CID, status: 'rejected', reason: 'unsupported_dag' }],
	] as const)('an IPFS completion that is %s promotes no document', (_status, ipfs) => {
		const result = toCompactParseResult(
			ipfsParserResult({ structuredDocument: schemaOrgDocument('resolved_ipfs') })
		);
		const { promotedFields } = buildParseCompletion({ result, ipfs });
		expect(promotedFields).toEqual({ searchText: `ipfs://${CID}`, rawType: 'ipfs_uri' });
	});

	test('a URL document is normalized and keeps the canonical URL in search text', () => {
		const result: CompactParseResult = {
			kind: 'url',
			normalizedInput: 'https://example.com/ada',
			canonicalId: 'https://example.com/ada',
			structuredDocument: schemaOrgDocument('resolved_url'),
		};
		const { promotedFields } = buildParseCompletion({ result });
		expect(promotedFields.searchText).toBe('Ada Mathematician https://example.com/ada');
		expect(promotedFields.dataResolved).toEqual({
			'@context': 'https://schema.org',
			'@type': 'Thing',
			name: 'Ada',
			description: 'Mathematician',
		});
		expect(promotedFields.rawType).toBe('http_uri');
	});

	test('a document that is not schema.org is promoted as it is', () => {
		const data = { name: '  Ada  ', url: 'null' };
		const result: CompactParseResult = {
			kind: 'json',
			normalizedInput: JSON.stringify(data),
			structuredDocument: { ...schemaOrgDocument('inline_json'), data },
		};
		const { promotedFields } = buildParseCompletion({ result });
		expect(promotedFields.dataResolved).toBe(data);
		expect(promotedFields.searchText).toBe('Ada');
	});

	test('promoted fields fit the database action input', () => {
		const fields: ParseCompletionPromotedFields = buildParseCompletion({
			result: { kind: 'plain_string', normalizedInput: 'x' },
		}).promotedFields;
		const accepted: NodeProcessingPromotedFields = fields;
		expect(accepted.rawType).toBe('string');
	});

	test('end to end: a resolver-supplied block becomes a normalized promotion', async () => {
		const block = new Uint8Array(Buffer.from(RAW_FIXTURE.blockBase64, 'base64'));
		const parsed: ParseResult = await parseAtom(`ipfs://${CID}`, {
			ipfsResolver: async () => ({ status: 'resolved', bytes: block }),
		});
		const result = toCompactParseResult(parsed);
		expect(result.structuredDocument?.source).toBe('resolved_ipfs');
		const completion = buildParseCompletion({ result, ipfs: { cid: CID, status: 'resolved' } });
		expect(completion.promotedFields.dataResolved).toEqual({
			'@context': 'https://schema.org',
			'@type': 'Thing',
			name: 'Ada',
			url: 'https://example.com/ada',
		});
		expect(completion.promotedFields.searchText).toBe('Ada');
		expect(completion.data.revision).toBe(4);
		expect(JSON.parse(JSON.stringify(completion.data))).toEqual(completion.data);
	});
});
