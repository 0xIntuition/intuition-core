import { describe, expect, test } from 'bun:test';
import {
	exposeAtomDetailView,
	exposeAtomListView,
	exposeAtomView,
	exposeExpandedAtomTerm,
	presentAtom,
	presentPersistedAtomContext,
} from '../src/atom-view';

type GoldenFixture = {
	identityCases: Array<{
		id: string;
		input: string;
		expectedIntent: {
			minimumProfile?: string;
			schemeTyping?: string;
			scheme?: string;
			value?: string;
			classification: string | null;
		};
	}>;
	legacyJsonAtom: {
		rawType: string;
		data: string;
		expectedIntent: { classification: string };
	};
	contextCases: Array<{
		id: string;
		entries: Array<{
			ordinal: number;
			uri: string | null;
			raw?: string;
			source: string;
			expectedLinkable: boolean;
		}>;
	}>;
	resolutionCases: Array<{
		id: string;
		source: {
			id: string;
			rawType: string;
			data: string;
			dataResolved: unknown;
			parseResult?: unknown;
			classificationType: string;
			classificationStatus: string;
			classificationResult?: unknown;
			enrichmentStatus: string;
			enrichmentError?: unknown;
			enrichedAt?: string;
		};
		expected: {
			resolutionStatus: string;
			displayName: string | null;
			displayImage?: string;
		};
	}>;
};

const golden = (await Bun.file(
	new URL('../../../tests/fixtures/atom-semantic-read-model.v1.json', import.meta.url)
).json()) as GoldenFixture;

function byId<T extends { id: string }>(cases: T[], id: string): T {
	const found = cases.find((entry) => entry.id === id);
	if (!found) {
		throw new Error(`missing golden fixture case: ${id}`);
	}
	return found;
}

describe('presentAtom', () => {
	test('maps persisted context without decoding or dropping ordering provenance', () => {
		expect(
			presentPersistedAtomContext({
				eventSequence: 42n,
				ordinal: 3,
				uriText: null,
				uriHex: '0xff00',
				registrant: '0xregistrant',
				transactionHash: '0xtx',
				logIndex: 7,
			})
		).toEqual({
			eventSequence: '42',
			ordinal: 3,
			uri: null,
			source: 'onchain',
			raw: '0xff00',
			registrant: '0xregistrant',
			transactionHash: '0xtx',
			logIndex: 7,
		});
	});

	test('keeps semantic list evidence dark and exposes nested identity when enabled', () => {
		const source = {
			id: '0xlist',
			createdAt: '2026-08-10T00:00:00.000Z',
			isOnchain: true,
			rawType: 'iid',
			data: 'int:isrc:USQX91300108',
			iid: 'int:isrc:USQX91300108',
			dataResolved: { name: 'One Last Time' },
			parseResult: {
				kind: 'iid',
				identity: {
					raw: 'int:isrc:USQX91300108',
					canonical: 'int:isrc:preferred-nested',
					scheme: 'isrc',
					value: 'USQX91300108',
					profile: 'p0',
					anchorEligible: true,
				},
			},
			classificationType: 'MusicRecording',
			parseStatus: 'completed',
			classificationStatus: 'completed',
			classificationResult: { source: 'iid-registry' },
			enrichmentStatus: 'completed',
			enrichmentError: null,
			enrichedAt: '2026-08-10T00:01:00.000Z',
		};

		const legacy = exposeAtomListView(source, false);
		expect(legacy).toEqual({
			id: source.id,
			createdAt: source.createdAt,
			isOnchain: source.isOnchain,
			rawType: source.rawType,
			data: source.data,
			dataResolved: source.dataResolved,
			classificationType: source.classificationType,
			parseStatus: source.parseStatus,
			classificationStatus: source.classificationStatus,
			enrichmentStatus: source.enrichmentStatus,
		});
		expect('iid' in legacy).toBe(false);
		expect('parseResult' in legacy).toBe(false);

		const semantic = exposeAtomListView(source, true);
		expect(semantic.identity).toMatchObject({
			canonical: 'int:isrc:preferred-nested',
			scheme: 'isrc',
			value: 'USQX91300108',
		});
		expect(semantic.iid).toBe('int:isrc:USQX91300108');
		expect('parseResult' in semantic).toBe(false);
		expect('classificationResult' in semantic).toBe(false);
		expect('enrichmentError' in semantic).toBe(false);
		expect('enrichedAt' in semantic).toBe(false);
		expect(semantic.classification).toEqual({
			type: 'MusicRecording',
			status: 'completed',
			source: 'iid-registry',
		});
	});

	test('strips only the new persisted IID from legacy detail and uses it when enabled', () => {
		const source = {
			id: '0xdetail',
			rawType: 'iid',
			data: 'int:isrc:raw-input',
			iid: 'int:isrc:persisted-canonical',
			parseResult: {
				kind: 'iid',
				identity: {
					raw: 'int:isrc:raw-input',
					canonical: null,
					scheme: 'isrc',
					value: 'raw-input',
					anchorEligible: true,
				},
			},
			classificationType: 'MusicRecording',
			classificationResult: { source: 'iid-registry' },
			enrichmentStatus: 'pending',
			context: [{ ordinal: 0, uri: null, raw: '0xff00', source: 'onchain' }],
		};

		const legacy = exposeAtomDetailView(source, false);
		expect(legacy).toEqual({
			id: source.id,
			rawType: source.rawType,
			data: source.data,
			parseResult: source.parseResult,
			classificationType: source.classificationType,
			classificationResult: source.classificationResult,
			enrichmentStatus: source.enrichmentStatus,
		});
		expect('iid' in legacy).toBe(false);
		expect('context' in legacy).toBe(false);

		const semantic = exposeAtomDetailView(source, true);
		expect(semantic.identity).toEqual({
			raw: source.data,
			canonical: source.iid,
		});
		expect(semantic.iid).toBe(source.iid);
	});

	test('does not treat a persisted IID as identity evidence for a non-IID atom', () => {
		const view = presentAtom({
			rawType: 'string',
			data: 'int:isrc:lookalike',
			iid: 'int:isrc:must-not-leak-into-identity',
			classificationType: 'Unknown',
		});

		expect(view.identity).toBeUndefined();
	});

	test('leaves the legacy response object unchanged while exposure is disabled', () => {
		const legacy = golden.legacyJsonAtom;
		const source = {
			id: '0xatom',
			rawType: legacy.rawType,
			data: legacy.data,
			dataResolved: { name: 'resolved but dark' },
			classificationType: legacy.expectedIntent.classification,
		};

		expect(exposeAtomView(source, false)).toBe(source);
		expect(exposeAtomView(source, false)).toEqual(source);
		expect('display' in exposeAtomView(source, false)).toBe(false);
	});

	test('does not leak display-only query fields into legacy expanded terms', () => {
		const source = byId(golden.resolutionCases, 'resolved-isrc').source;

		expect(exposeExpandedAtomTerm(source, false)).toEqual({
			id: source.id,
			rawType: 'iid',
			data: 'int:isrc:USQX91300108',
			classificationType: 'MusicRecording',
		});
		expect(exposeExpandedAtomTerm(source, true)).toMatchObject({
			display: { name: 'One Last Time' },
			raw: { type: 'iid', data: 'int:isrc:USQX91300108' },
		});
	});

	test('adds an envelope while preserving legacy fields', () => {
		const fixture = byId(golden.resolutionCases, 'resolved-isrc');
		const view = presentAtom(fixture.source);

		expect(view).toMatchObject({
			...fixture.source,
			raw: { type: fixture.source.rawType, data: fixture.source.data },
			classification: { type: 'MusicRecording', status: 'completed', source: 'iid-registry' },
			resolution: {
				status: fixture.expected.resolutionStatus,
				updatedAt: fixture.source.enrichedAt,
			},
			display: {
				name: fixture.expected.displayName,
				image: fixture.expected.displayImage,
			},
		});
	});

	test('projects IID identity from the parser result without an IID package dependency', () => {
		const identity = byId(golden.identityCases, 'p0-isrc-recording');
		const view = presentAtom({
			rawType: 'iid',
			data: identity.input,
			dataResolved: {},
			parseResult: {
				kind: 'iid',
				normalizedInput: identity.input,
				identity: {
					raw: identity.input,
					canonical: identity.input,
					profile: identity.expectedIntent.minimumProfile,
					scheme: identity.expectedIntent.scheme,
					value: identity.expectedIntent.value,
					anchorEligible: true,
				},
			},
			classificationType: identity.expectedIntent.classification ?? 'Unknown',
			classificationStatus: 'completed',
			enrichmentStatus: 'pending',
		});

		expect(view.identity).toEqual({
			raw: identity.input,
			canonical: identity.input,
			profile: identity.expectedIntent.minimumProfile,
			scheme: identity.expectedIntent.scheme,
			value: identity.expectedIntent.value,
			anchorEligible: true,
		});
		expect(view.resolution).toEqual({ status: 'pending' });
	});

	test('preserves all Core producer identity metadata', () => {
		const source = byId(golden.resolutionCases, 'unresolved-isrc').source;
		const identity = (source.parseResult as { identity: Record<string, unknown> }).identity;

		expect(presentAtom(source).identity).toEqual(identity);
	});

	test('retains compatibility with the legacy flat IID parse result', () => {
		const source = byId(golden.resolutionCases, 'resolved-isrc').source;
		const identity = presentAtom(source).identity;

		expect(identity).toMatchObject({
			raw: source.data,
			scheme: 'isrc',
			value: 'USQX91300108',
			profile: 'p0',
		});
	});

	test('does not fabricate identity, context, resolution, or display evidence', () => {
		const view = presentAtom({
			rawType: 'string',
			data: 'plain atom',
			classificationType: 'Unknown',
		});

		expect(view.raw).toEqual({ type: 'string', data: 'plain atom' });
		expect(view.classification).toEqual({ type: 'Unknown' });
		expect('identity' in view).toBe(false);
		expect('context' in view).toBe(false);
		expect('resolution' in view).toBe(false);
		expect('display' in view).toBe(false);
	});

	test('preserves supplied context order and opaque values', () => {
		const context = byId(golden.contextCases, 'ordered-duplicate-and-unsafe-context').entries.map(
			({ expectedLinkable: _expectedLinkable, ...entry }) => entry
		);
		const view = presentAtom({
			rawType: 'string',
			data: 'atom',
			classificationType: 'Unknown',
			context,
		});

		expect(view.context).toEqual(context);
		expect(view.context).not.toBe(context);
	});

	test('exposes every modeled resolution state from the golden corpus', () => {
		for (const fixture of golden.resolutionCases) {
			const view = presentAtom(fixture.source);
			expect(view.resolution?.status, fixture.id).toBe(fixture.expected.resolutionStatus);
			expect(view.display?.name ?? null, fixture.id).toBe(fixture.expected.displayName);
		}
	});
});

// ---------------------------------------------------------------------------
// FR-28 and AC-33: rows written by the IPFS parse change, with the flag off
// and on.
// ---------------------------------------------------------------------------

/** `display` of a mapper result; the flag argument is a boolean, so the return type is a union. */
function displayOf(view: object): unknown {
	return (view as { display?: unknown }).display;
}

const IPFS_CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';

/** A detail-query row as the parse worker now writes it for an IPFS atom. */
function ipfsAtomRow(dataResolved: unknown) {
	return {
		id: '0xipfs',
		createdAt: '2026-12-04T00:00:00.000Z',
		updatedAt: '2026-12-04T00:01:00.000Z',
		isOnchain: true,
		status: 'active',
		visibility: 'public',
		createdBy: null,
		rawType: 'ipfs_uri',
		data: `ipfs://${IPFS_CID}`,
		dataHex: null,
		iid: null,
		dataResolved,
		searchText: 'Ada Mathematician',
		parseStatus: 'completed',
		parseError: null,
		parseResult: {
			kind: 'ipfs',
			revision: 4,
			ipfs: { cid: IPFS_CID, status: 'resolved' },
			identifiers: { cid: IPFS_CID },
		},
		classificationType: 'Thing',
		classificationStatus: 'completed',
		classificationResult: {
			source: 'legacy-vocabulary',
			refinement: { from: 'Thing', to: 'SoftwareSourceCode' },
		},
		classificationError: null,
		enrichmentStatus: 'skipped',
		enrichmentError: null,
		enrichedAt: null,
		processingMeta: { parseRunId: 'run-1' },
		context: [{ ordinal: 0, uri: `ipfs://${IPFS_CID}`, source: 'onchain' }],
	};
}

const NORMALIZED = {
	'@context': 'https://schema.org',
	'@type': 'Thing',
	name: 'Ada',
	description: 'Mathematician',
	image: `ipfs://${IPFS_CID}/a.png`,
};

describe('display view (FR-28)', () => {
	test('AC-33: with the flag off, every mapper returns the stored row under the existing mapping', () => {
		const row = ipfsAtomRow(NORMALIZED);
		const snapshot = structuredClone(row);
		const { iid: _iid, context: _context, ...detail } = row;
		const {
			iid: _listIid,
			parseResult: _parseResult,
			classificationResult: _classificationResult,
			enrichmentError: _enrichmentError,
			enrichedAt: _enrichedAt,
			...list
		} = row;

		for (const options of [undefined, { ipfsGatewayBaseUrl: 'https://gateway.example' }]) {
			const detailView = exposeAtomDetailView(row, false, options);
			const listView = exposeAtomListView(row, false, options);
			const expanded = exposeExpandedAtomTerm(row, false, options);
			const legacy = exposeAtomView(row, false, options);

			expect(detailView).toEqual(detail);
			expect(listView).toEqual(list);
			expect(expanded).toEqual({
				id: row.id,
				data: row.data,
				classificationType: 'Thing',
				rawType: 'ipfs_uri',
			});
			expect(legacy).toBe(row);
			for (const view of [detailView, listView, expanded, legacy]) {
				expect('display' in view).toBe(false);
				expect(JSON.stringify(view)).not.toContain('ipfs.io');
				expect(JSON.stringify(view)).not.toContain('gateway.example');
			}
			// The new stored values reach the existing fields unchanged.
			expect(detailView.rawType).toBe('ipfs_uri');
			expect(detailView.dataResolved).toEqual(NORMALIZED);
			expect(detailView.parseResult).toEqual(snapshot.parseResult);
			expect(detailView.classificationResult).toEqual(snapshot.classificationResult);
		}
		expect(row).toEqual(snapshot);
	});

	test('AC-33: an ipfs:// image becomes a gateway URL and keeps the original as imageUri', () => {
		const row = ipfsAtomRow(NORMALIZED);
		const expected = {
			name: 'Ada',
			description: 'Mathematician',
			image: `https://ipfs.io/ipfs/${IPFS_CID}/a.png`,
			imageUri: `ipfs://${IPFS_CID}/a.png`,
		};

		expect(displayOf(exposeAtomDetailView(row, true))).toEqual(expected);
		expect(displayOf(exposeAtomListView(row, true))).toEqual(expected);
		expect(displayOf(exposeExpandedAtomTerm(row, true))).toEqual(expected);
		expect(exposeAtomView(row, true).display).toEqual(expected);
		expect(presentAtom(row).display).toEqual(expected);
	});

	test('the configured gateway base is used, with or without a path prefix', () => {
		const row = ipfsAtomRow({ image: `ipfs://${IPFS_CID}` });
		expect(
			displayOf(exposeAtomDetailView(row, true, { ipfsGatewayBaseUrl: 'https://gateway.example' }))
		).toEqual({
			image: `https://gateway.example/ipfs/${IPFS_CID}`,
			imageUri: `ipfs://${IPFS_CID}`,
		});
		expect(
			displayOf(
				exposeExpandedAtomTerm(row, true, { ipfsGatewayBaseUrl: 'http://127.0.0.1:8080/gw' })
			)
		).toEqual({
			image: `http://127.0.0.1:8080/gw/ipfs/${IPFS_CID}`,
			imageUri: `ipfs://${IPFS_CID}`,
		});
	});

	test('ipfs://ipfs/ drops the duplicated prefix; a path is kept as written', () => {
		expect(presentAtom(ipfsAtomRow({ image: `ipfs://ipfs/${IPFS_CID}/x/y.png` })).display).toEqual({
			image: `https://ipfs.io/ipfs/${IPFS_CID}/x/y.png`,
			imageUri: `ipfs://ipfs/${IPFS_CID}/x/y.png`,
		});
		expect(presentAtom(ipfsAtomRow({ image: `  ipfs://${IPFS_CID}  ` })).display).toEqual({
			image: `https://ipfs.io/ipfs/${IPFS_CID}`,
			imageUri: `ipfs://${IPFS_CID}`,
		});
	});

	test('AC-33: an http, https or data:image/ value is returned with no imageUri', () => {
		for (const image of [
			'https://images.example/a.png',
			'http://images.example/a.png',
			'HTTPS://images.example/a.png',
			'data:image/png;base64,iVBORw0KGgo=',
		]) {
			const display = presentAtom(ipfsAtomRow({ name: 'Ada', image })).display;
			expect(display, image).toEqual({ name: 'Ada', image });
			expect('imageUri' in (display ?? {}), image).toBe(false);
		}
	});

	test('AC-33: a name of "null" or an image of javascript: is absent', () => {
		expect(presentAtom(ipfsAtomRow({ name: 'null', image: 'javascript:alert(1)' })).display).toBe(
			undefined
		);
		expect(
			presentAtom(ipfsAtomRow({ name: 'null', description: 'Kept', image: 'javascript:alert(1)' }))
				.display
		).toEqual({ description: 'Kept' });
	});

	test('strings that trim to "", "null" or "undefined" are absent in every display field', () => {
		const junk = ['', '   ', 'null', ' null ', 'undefined', '\tundefined\n'];
		for (const value of junk) {
			expect(
				presentAtom(ipfsAtomRow({ name: value, description: value, image: value })).display,
				JSON.stringify(value)
			).toBe(undefined);
		}
		// A junk value does not hide the next candidate field.
		expect(
			presentAtom(
				ipfsAtomRow({
					name: 'null',
					title: 'Fallback title',
					description: 'undefined',
					summary: 'Fallback summary',
					image: 'undefined',
					thumbnailUrl: 'https://images.example/t.png',
				})
			).display
		).toEqual({
			name: 'Fallback title',
			description: 'Fallback summary',
			image: 'https://images.example/t.png',
		});
		expect(presentAtom(ipfsAtomRow({ name: ['null', ' Ada '] })).display).toEqual({ name: 'Ada' });
		// "Null" and "none" are real values, not the junk strings.
		expect(presentAtom(ipfsAtomRow({ name: 'Null' })).display).toEqual({ name: 'Null' });
	});

	test('any other image value is omitted and the next candidate is tried', () => {
		const rejected = [
			'javascript:alert(1)',
			'JavaScript:alert(1)',
			'data:text/html,<script>alert(1)</script>',
			'ftp://files.example/a.png',
			'file:///etc/passwd',
			'/relative/a.png',
			'a.png',
			'ipfs://',
			'ipfs://bafk-not-a-cid/a.png',
			'ipfs://bafk"><script>',
			'IPFS://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku',
			'ipfs://bafk\nhttps://evil.example',
			'ipns://example.eth',
			'ar://abc',
		];
		for (const image of rejected) {
			expect(presentAtom(ipfsAtomRow({ image })).display, image).toBe(undefined);
			expect(
				presentAtom(ipfsAtomRow({ image, logo: `ipfs://${IPFS_CID}` })).display,
				image
			).toEqual({
				image: `https://ipfs.io/ipfs/${IPFS_CID}`,
				imageUri: `ipfs://${IPFS_CID}`,
			});
		}
	});

	test('nested image objects and arrays follow the same rules', () => {
		expect(presentAtom(ipfsAtomRow({ image: { url: `ipfs://${IPFS_CID}` } })).display).toEqual({
			image: `https://ipfs.io/ipfs/${IPFS_CID}`,
			imageUri: `ipfs://${IPFS_CID}`,
		});
		expect(
			presentAtom(
				ipfsAtomRow({
					image: { url: 'javascript:alert(1)', contentUrl: 'https://images.example/c.png' },
				})
			).display
		).toEqual({ image: 'https://images.example/c.png' });
		expect(
			presentAtom(ipfsAtomRow({ image: ['null', 'javascript:x', `ipfs://${IPFS_CID}`] })).display
		).toEqual({
			image: `https://ipfs.io/ipfs/${IPFS_CID}`,
			imageUri: `ipfs://${IPFS_CID}`,
		});
		expect(
			presentAtom(ipfsAtomRow({ data: { image: { contentUrl: `ipfs://ipfs/${IPFS_CID}` } } }))
				.display
		).toEqual({
			image: `https://ipfs.io/ipfs/${IPFS_CID}`,
			imageUri: `ipfs://ipfs/${IPFS_CID}`,
		});
	});

	test('the semantic envelope still carries every stored field beside display', () => {
		const row = ipfsAtomRow(NORMALIZED);
		const view = exposeAtomDetailView(row, true);
		expect(view).toMatchObject({
			rawType: 'ipfs_uri',
			dataResolved: NORMALIZED,
			parseResult: row.parseResult,
			classificationResult: row.classificationResult,
			raw: { type: 'ipfs_uri', data: row.data },
			classification: { type: 'Thing', status: 'completed', source: 'legacy-vocabulary' },
		});
	});
});
