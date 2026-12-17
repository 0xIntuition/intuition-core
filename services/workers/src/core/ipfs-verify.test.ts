import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parseAtom } from '@0xintuition/atom-parser/parse';
import { IPFS_DOCUMENT_CODECS, type IpfsDocumentCodec } from '@0xintuition/database-kg';
import {
	checkIpfsReference,
	extractIpfsDocument,
	IPFS_CODEC_CODES,
	IPFS_VERIFIABLE_CODECS,
	type IpfsReferenceCheck,
	type IpfsVerifiableCodec,
	verifyIpfsBlock,
} from './ipfs-verify';

const SYNTHETIC = new URL('../../../../tests/fixtures/legacy-mainnet/synthetic/', import.meta.url);

type BlockFixture = {
	description: string;
	cid: string;
	cidV1?: string;
	codec: IpfsVerifiableCodec;
	blockBase64: string;
	documentBase64?: string;
	flippedByteOffset?: number;
};

function readJson<T>(relative: string): T {
	return JSON.parse(readFileSync(new URL(relative, SYNTHETIC), 'utf8')) as T;
}

function block(name: string): BlockFixture & { block: Uint8Array; document?: Uint8Array } {
	const fixture = readJson<BlockFixture>(`blocks/${name}.json`);
	return {
		...fixture,
		block: new Uint8Array(Buffer.from(fixture.blockBase64, 'base64')),
		...(fixture.documentBase64
			? { document: new Uint8Array(Buffer.from(fixture.documentBase64, 'base64')) }
			: {}),
	};
}

// Minimal protobuf writer for hand-built dag-pb nodes.
function varint(value: number): number[] {
	const out: number[] = [];
	let rest = value;
	while (rest >= 0x80) {
		out.push((rest & 0x7f) | 0x80);
		rest = Math.floor(rest / 128);
	}
	out.push(rest);
	return out;
}
const key = (field: number, wire: number) => varint(field * 8 + wire);
const bytesField = (field: number, bytes: ArrayLike<number>) => [
	...key(field, 2),
	...varint(bytes.length),
	...Array.from(bytes),
];
const varintField = (field: number, value: number) => [...key(field, 0), ...varint(value)];
const u8 = (...parts: number[][]) => Uint8Array.from(parts.flat());
const text = (value: string) => Array.from(new TextEncoder().encode(value));

function unixfs(input: { type?: number; data?: number[]; filesize?: number; extra?: number[] }) {
	return [
		...(input.type === undefined ? [] : varintField(1, input.type)),
		...(input.data === undefined ? [] : bytesField(2, input.data)),
		...(input.filesize === undefined ? [] : varintField(3, input.filesize)),
		...(input.extra ?? []),
	];
}
const pbNode = (data: number[], links: number[][] = []) =>
	u8(...links.map((link) => bytesField(2, link)), bytesField(1, data));

describe('verifyIpfsBlock over fixture blocks (AC-14)', () => {
	test('accepts a raw block; the document is the block itself', () => {
		const raw = block('raw');
		const result = verifyIpfsBlock(raw.cid, raw.block);
		expect(result).toMatchObject({
			verified: true,
			status: 'extracted',
			cid: raw.cid,
			codec: 'raw',
		});
		expect(result.status === 'extracted' && Array.from(result.document)).toEqual(
			Array.from(raw.block)
		);
	});

	test('accepts a single-block dag-pb file under CIDv0 and CIDv1; the document equals the file bytes', () => {
		const dagPb = block('dag-pb-single-block');
		expect(dagPb.document).toBeDefined();
		for (const cid of [dagPb.cid, dagPb.cidV1 as string]) {
			const result = verifyIpfsBlock(cid, dagPb.block);
			expect(result).toMatchObject({ verified: true, status: 'extracted', cid, codec: 'dag-pb' });
			expect(result.status === 'extracted' && Array.from(result.document)).toEqual(
				Array.from(dagPb.document as Uint8Array)
			);
		}
		// The file bytes are the raw fixture's document.
		expect(Array.from(dagPb.document as Uint8Array)).toEqual(Array.from(block('raw').block));
	});

	test.each([
		'json',
		'dag-json',
	])('accepts a %s block; the document is the block itself', (name) => {
		const fixture = block(name);
		const result = verifyIpfsBlock(fixture.cid, fixture.block);
		expect(result).toMatchObject({ verified: true, status: 'extracted', codec: fixture.codec });
		expect(result.status === 'extracted' && Array.from(result.document)).toEqual(
			Array.from(fixture.block)
		);
	});

	test('rejects a block with one flipped byte', () => {
		const flipped = block('flipped-byte');
		const original = block('raw');
		expect(flipped.cid).toBe(original.cid);
		const differing = Array.from(flipped.block).flatMap((byte, index) =>
			byte === original.block[index] ? [] : [index]
		);
		expect(differing).toEqual([flipped.flippedByteOffset as number]);
		expect(verifyIpfsBlock(flipped.cid, flipped.block)).toEqual({
			verified: false,
			status: 'hash_mismatch',
			cid: flipped.cid,
			codec: 'raw',
		});
	});

	test('a dag-pb node with links verifies but does not extract (unsupported_dag)', () => {
		const linked = block('dag-pb-with-links');
		expect(verifyIpfsBlock(linked.cid, linked.block)).toEqual({
			verified: true,
			status: 'unsupported_dag',
			cid: linked.cid,
			codec: 'dag-pb',
		});
	});

	test('a dag-pb block under the wrong CID is a mismatch, not an extraction failure', () => {
		const dagPb = block('dag-pb-single-block');
		const linked = block('dag-pb-with-links');
		expect(verifyIpfsBlock(linked.cid, dagPb.block)).toMatchObject({
			verified: false,
			status: 'hash_mismatch',
		});
	});

	test('refuses CIDs it cannot verify without hashing', () => {
		const raw = block('raw');
		const references = readJson<{ cases: Array<{ name: string; expected: IpfsReferenceCheck }> }>(
			'references.json'
		).cases;
		const cidOf = (name: string) =>
			references.find((entry) => entry.name === name)?.expected.cid as string;
		expect(verifyIpfsBlock('not-a-cid', raw.block)).toEqual({
			verified: false,
			status: 'invalid_cid',
		});
		expect(verifyIpfsBlock(`ipfs://${raw.cid}`, raw.block)).toEqual({
			verified: false,
			status: 'invalid_cid',
		});
		expect(verifyIpfsBlock(cidOf('identity multihash'), raw.block)).toMatchObject({
			verified: false,
			status: 'unverifiable_hash',
		});
		expect(verifyIpfsBlock(cidOf('sha2-512 multihash'), raw.block)).toMatchObject({
			verified: false,
			status: 'unverifiable_hash',
		});
		expect(verifyIpfsBlock(cidOf('dag-cbor codec'), raw.block)).toMatchObject({
			verified: false,
			status: 'unsupported_codec',
		});
	});

	test('reports the canonical CID for a non-canonical spelling', () => {
		const raw = block('raw');
		const base58 = 'zb2rhn6v5FDjCkSs8Dh6fjFb5Xks4WtuQcKfuZa7g7ybzCs6A';
		expect(verifyIpfsBlock(base58, raw.block)).toMatchObject({ verified: true, cid: raw.cid });
		// The parser reads base32 and base58btc only, so base32upper is not a CID.
		const upper = `B${raw.cid.slice(1).toUpperCase()}`;
		expect(verifyIpfsBlock(upper, raw.block)).toEqual({ verified: false, status: 'invalid_cid' });
	});
});

describe('extractIpfsDocument for dag-pb', () => {
	const file = text('{"name":"Ada"}');

	test('a File with matching filesize, or none, yields its Data', () => {
		for (const node of [
			pbNode(unixfs({ type: 2, data: file, filesize: file.length })),
			pbNode(unixfs({ type: 2, data: file })),
		]) {
			const result = extractIpfsDocument('dag-pb', node);
			expect(result.ok && Array.from(result.document)).toEqual(file);
		}
	});

	test('an empty File yields an empty document', () => {
		const result = extractIpfsDocument('dag-pb', pbNode(unixfs({ type: 2, filesize: 0 })));
		expect(result.ok && result.document.byteLength).toBe(0);
	});

	test('skips well-formed UnixFS fields it does not need', () => {
		const extra = [...varintField(7, 0o644), ...bytesField(8, varintField(1, 1_700_000_000))];
		const result = extractIpfsDocument('dag-pb', pbNode(unixfs({ type: 2, data: file, extra })));
		expect(result.ok && Array.from(result.document)).toEqual(file);
	});

	test.each([
		['a Directory', pbNode(unixfs({ type: 1 }))],
		['a Raw UnixFS node', pbNode(unixfs({ type: 0, data: file }))],
		['a Symlink', pbNode(unixfs({ type: 4, data: file }))],
		[
			'a filesize larger than Data',
			pbNode(unixfs({ type: 2, data: file, filesize: file.length + 1 })),
		],
		['a filesize smaller than Data', pbNode(unixfs({ type: 2, data: file, filesize: 1 }))],
		['a UnixFS message without Type', pbNode(unixfs({ data: file }))],
		[
			'a link beside a File',
			pbNode(unixfs({ type: 2, data: file, filesize: file.length }), [bytesField(1, [1, 2, 3])]),
		],
		['a PBNode without Data', u8(bytesField(2, bytesField(1, [1])))],
		['an empty block', u8()],
		[
			'a repeated PBNode Data',
			u8(bytesField(1, unixfs({ type: 2 })), bytesField(1, unixfs({ type: 2 }))),
		],
		[
			'an unknown PBNode field',
			u8(bytesField(1, unixfs({ type: 2, data: file })), bytesField(3, [1])),
		],
		['a varint PBNode field', u8(varintField(1, 5))],
		['a repeated UnixFS Type', pbNode([...unixfs({ type: 2, data: file }), ...varintField(1, 2)])],
		[
			'a repeated UnixFS Data',
			pbNode([...unixfs({ type: 2, data: file }), ...bytesField(2, file)]),
		],
		['a UnixFS Type sent as bytes', pbNode(bytesField(1, [2]))],
		['a UnixFS group field', pbNode([...unixfs({ type: 2, data: file }), ...key(9, 3)])],
		['a truncated length', u8([...key(1, 2), 50, 1, 2, 3])],
		['a truncated varint', u8([...key(1, 2), 0x80])],
		['an over-long varint', u8([0x8a, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00])],
		['a field number of zero', u8([0x02, 0x00])],
		['a truncated fixed64 field', pbNode([...unixfs({ type: 2 }), ...key(9, 1), 1, 2])],
		['JSON bytes', u8(text('{"name":"Ada"}'))],
	])('%s fails with unsupported_dag', (_label, node) => {
		expect(extractIpfsDocument('dag-pb', node)).toEqual({ ok: false, reason: 'unsupported_dag' });
	});

	test.each(['raw', 'json', 'dag-json'] as const)('%s returns the block unchanged', (codec) => {
		const bytes = u8([0xff, 0x00, 0x01]);
		const result = extractIpfsDocument(codec, bytes);
		expect(result.ok && result.document).toBe(bytes);
	});
});

describe('checkIpfsReference (FR-8)', () => {
	const references = readJson<{
		cases: Array<{ name: string; data: string; expected: IpfsReferenceCheck | null }>;
	}>('references.json').cases;

	test.each(references.map((entry) => [entry.name, entry] as const))('%s', (_name, entry) => {
		expect(checkIpfsReference(entry.data) ?? null).toEqual(entry.expected);
	});

	test('covers each rejection reason and every verifiable codec', () => {
		const expected = references
			.map((entry) => entry.expected)
			.filter(Boolean) as IpfsReferenceCheck[];
		const reasons = new Set(
			expected.flatMap((entry) => (entry.status === 'rejected' ? [entry.reason] : []))
		);
		const codecs = new Set(
			expected.flatMap((entry) => (entry.status === 'accepted' ? [entry.codec] : []))
		);
		expect([...reasons].sort()).toEqual([
			'path_unsupported',
			'unsupported_codec',
			'unverifiable_hash',
		]);
		expect([...codecs].sort()).toEqual([...IPFS_VERIFIABLE_CODECS].sort());
	});

	test('agrees with parseAtom on which atoms are kind ipfs, and on the CID', async () => {
		for (const entry of references) {
			const check = checkIpfsReference(entry.data);
			let parsed: Awaited<ReturnType<typeof parseAtom>> | undefined;
			try {
				parsed = await parseAtom(entry.data, { remoteFetch: false });
			} catch {
				parsed = undefined;
			}
			expect(parsed?.kind === 'ipfs', entry.name).toBe(check !== undefined);
			if (check && parsed?.kind === 'ipfs') {
				expect(check.cid, entry.name).toBe(parsed.cid);
			}
		}
	});

	test('input parseAtom refuses as too large is not an IPFS atom', async () => {
		const raw = block('raw');
		const data = `ipfs://${raw.cid}${' '.repeat(64)}`;
		const maxInputBytes = data.length - 1;
		expect(checkIpfsReference(data, { maxInputBytes })).toBeUndefined();
		expect(checkIpfsReference(data)).toMatchObject({ status: 'accepted' });
		await expect(parseAtom(data, { remoteFetch: false, maxInputBytes })).rejects.toMatchObject({
			code: 'INPUT_TOO_LARGE',
		});
	});
});

describe('codec names', () => {
	test('match the codecs kg.ipfs_documents accepts', () => {
		const sameType: IpfsDocumentCodec extends IpfsVerifiableCodec
			? IpfsVerifiableCodec extends IpfsDocumentCodec
				? true
				: false
			: false = true;
		expect(sameType).toBe(true);
		expect([...IPFS_VERIFIABLE_CODECS]).toEqual([...IPFS_DOCUMENT_CODECS]);
		expect(IPFS_CODEC_CODES).toEqual({
			raw: 0x55,
			'dag-pb': 0x70,
			json: 0x0200,
			'dag-json': 0x0129,
		});
	});
});
