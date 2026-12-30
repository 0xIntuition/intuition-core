/**
 * Pure IPFS reference checks, block verification and document extraction
 * (FR-8, FR-11).
 *
 * Nothing here performs I/O. The reference check decides from an atom's
 * `data` alone whether it is an IPFS atom Core can verify; verification
 * accepts a block only when its sha2-256 equals the CID's digest; extraction
 * turns a verified block into the document bytes the parser analyzes.
 */
import { createHash } from 'node:crypto';
import { detectLocal } from '@0xintuition/atom-parser/detect';
import { decodeIpfsCid } from '@0xintuition/atom-parser/ipfs';
import { DEFAULT_MAX_INPUT_BYTES } from '@0xintuition/atom-parser/types';

/** Codecs whose blocks Core can turn into a document. Matches `kg.ipfs_documents.codec`. */
export const IPFS_VERIFIABLE_CODECS = ['raw', 'dag-pb', 'json', 'dag-json'] as const;
export type IpfsVerifiableCodec = (typeof IPFS_VERIFIABLE_CODECS)[number];

/** Multicodec code of each verifiable codec. */
export const IPFS_CODEC_CODES: Readonly<Record<IpfsVerifiableCodec, number>> = {
	raw: 0x55,
	'dag-pb': 0x70,
	json: 0x0200,
	'dag-json': 0x0129,
};

const SHA2_256 = 0x12;
const SHA2_256_DIGEST_BYTES = 32;
const CODEC_BY_CODE = new Map<number, IpfsVerifiableCodec>(
	IPFS_VERIFIABLE_CODECS.map((codec) => [IPFS_CODEC_CODES[codec], codec])
);

/** Why an IPFS atom is rejected from its `data` alone, in the order FR-8 checks them. */
export type IpfsReferenceRejection = 'path_unsupported' | 'unverifiable_hash' | 'unsupported_codec';

export type IpfsReferenceCheck =
	| { status: 'accepted'; cid: string; codec: IpfsVerifiableCodec }
	| { status: 'rejected'; cid: string; reason: IpfsReferenceRejection };

// The same edge trim `parseAtom` applies before detection.
const ASCII_EDGE_WHITESPACE = /^[\t-\r ]+|[\t-\r ]+$/g;

/**
 * The reference check of FR-8: parser detection with no fetch and no
 * resolver, then `decodeIpfsCid`.
 *
 * Returns `undefined` when the atom is not parse kind `ipfs` (including input
 * `parseAtom` refuses as empty or too large), the canonical CID and codec when
 * Core can verify and extract it, or the canonical CID with the first
 * rejection reason that applies. The parse worker and the backfill forecast
 * must both call this function so they agree on which atoms are IPFS atoms.
 */
export function checkIpfsReference(
	data: string,
	options: { maxInputBytes?: number } = {}
): IpfsReferenceCheck | undefined {
	const normalizedInput = data.replace(ASCII_EDGE_WHITESPACE, '');
	if (normalizedInput.length === 0) {
		return undefined;
	}
	const maxInputBytes = options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES;
	if (new TextEncoder().encode(data).byteLength > maxInputBytes) {
		return undefined;
	}

	const detected = detectLocal(data, normalizedInput, undefined);
	if (detected.kind !== 'ipfs') {
		return undefined;
	}

	const decoded = decodeIpfsCid(detected.cid);
	const cid = decoded?.canonical ?? detected.cid;
	if (detected.path !== undefined) {
		return { status: 'rejected', cid, reason: 'path_unsupported' };
	}
	// Detection already parsed the CID, so `decoded` is defined; a CID that
	// cannot be decoded cannot be verified either.
	if (
		!decoded ||
		decoded.hashCode !== SHA2_256 ||
		decoded.digest.byteLength !== SHA2_256_DIGEST_BYTES
	) {
		return { status: 'rejected', cid, reason: 'unverifiable_hash' };
	}
	const codec = CODEC_BY_CODE.get(decoded.codec);
	if (!codec) {
		return { status: 'rejected', cid, reason: 'unsupported_codec' };
	}
	return { status: 'accepted', cid, codec };
}

/**
 * Result of verifying a block against its CID (FR-11).
 *
 * `verified` is true only when the block's sha2-256 equals the CID's digest;
 * only a verified block may be stored as `resolved`. A verified block can
 * still fail extraction (`unsupported_dag`): it is stored, and an atom parsed
 * from it is `rejected` with that reason.
 */
export type IpfsBlockVerification =
	| {
			verified: true;
			status: 'extracted';
			cid: string;
			codec: IpfsVerifiableCodec;
			document: Uint8Array;
	  }
	| { verified: true; status: 'unsupported_dag'; cid: string; codec: 'dag-pb' }
	| { verified: false; status: 'hash_mismatch'; cid: string; codec: IpfsVerifiableCodec }
	| { verified: false; status: 'invalid_cid' }
	| { verified: false; status: Exclude<IpfsReferenceRejection, 'path_unsupported'>; cid: string };

/**
 * Verifies `block` against a bare CID (no `ipfs://`, no path) and extracts
 * its document. Pure: the only work is hashing and decoding the bytes given.
 */
export function verifyIpfsBlock(cid: string, block: Uint8Array): IpfsBlockVerification {
	const decoded = decodeIpfsCid(cid);
	if (!decoded) {
		return { verified: false, status: 'invalid_cid' };
	}
	const canonical = decoded.canonical;
	if (decoded.hashCode !== SHA2_256 || decoded.digest.byteLength !== SHA2_256_DIGEST_BYTES) {
		return { verified: false, status: 'unverifiable_hash', cid: canonical };
	}
	const codec = CODEC_BY_CODE.get(decoded.codec);
	if (!codec) {
		return { verified: false, status: 'unsupported_codec', cid: canonical };
	}
	if (!bytesEqual(sha256(block), decoded.digest)) {
		return { verified: false, status: 'hash_mismatch', cid: canonical, codec };
	}

	const extraction = extractIpfsDocument(codec, block);
	if (!extraction.ok) {
		return { verified: true, status: 'unsupported_dag', cid: canonical, codec: 'dag-pb' };
	}
	return {
		verified: true,
		status: 'extracted',
		cid: canonical,
		codec,
		document: extraction.document,
	};
}

export type IpfsExtraction =
	| { ok: true; document: Uint8Array }
	| { ok: false; reason: 'unsupported_dag' };

/**
 * Extracts the document from a block that has already been verified.
 *
 * For `raw`, `json` and `dag-json` the document is the block itself. For
 * `dag-pb` it is the `Data` field of the UnixFS message inside the `PBNode`,
 * only when the node has no links, the UnixFS type is `File` and `filesize`
 * is absent or equals the length of `Data`. Any other node, or bytes that do
 * not decode, fail with `unsupported_dag`.
 */
export function extractIpfsDocument(codec: IpfsVerifiableCodec, block: Uint8Array): IpfsExtraction {
	if (codec !== 'dag-pb') {
		return { ok: true, document: block };
	}
	const document = extractUnixfsFile(block);
	return document ? { ok: true, document } : { ok: false, reason: 'unsupported_dag' };
}

const UNIXFS_FILE = 2n;

function extractUnixfsFile(block: Uint8Array): Uint8Array | undefined {
	const node = decodePbNode(block);
	if (!node || node.hasLinks || !node.data) {
		return undefined;
	}
	const unixfs = decodeUnixfsData(node.data);
	if (!unixfs || unixfs.type !== UNIXFS_FILE) {
		return undefined;
	}
	const data = unixfs.data ?? new Uint8Array();
	if (unixfs.filesize !== undefined && unixfs.filesize !== BigInt(data.byteLength)) {
		return undefined;
	}
	return data;
}

/**
 * Decodes a `PBNode` (`Data = 1`, `Links = 2`). dag-pb admits no other
 * field, so an unknown field or a repeated `Data` makes the node unreadable.
 */
function decodePbNode(bytes: Uint8Array): { data?: Uint8Array; hasLinks: boolean } | undefined {
	const reader = new ProtoReader(bytes);
	let data: Uint8Array | undefined;
	let hasLinks = false;
	while (!reader.done) {
		const key = reader.key();
		if (!key || key.wire !== WIRE_BYTES) {
			return undefined;
		}
		const value = reader.bytes();
		if (!value) {
			return undefined;
		}
		if (key.field === 1) {
			if (data) {
				return undefined;
			}
			data = value;
		} else if (key.field === 2) {
			hasLinks = true;
		} else {
			return undefined;
		}
	}
	return { data, hasLinks };
}

/**
 * Decodes the fields of a UnixFS `Data` message that extraction needs:
 * `Type = 1`, `Data = 2`, `filesize = 3`. Other well-formed fields are
 * skipped; a repeated singular field makes the message unreadable.
 */
function decodeUnixfsData(
	bytes: Uint8Array
): { type: bigint; data?: Uint8Array; filesize?: bigint } | undefined {
	const reader = new ProtoReader(bytes);
	let type: bigint | undefined;
	let data: Uint8Array | undefined;
	let filesize: bigint | undefined;
	while (!reader.done) {
		const key = reader.key();
		if (!key) {
			return undefined;
		}
		if (key.field === 1 || key.field === 3) {
			if (key.wire !== WIRE_VARINT) {
				return undefined;
			}
			const value = reader.varint();
			if (value === undefined) {
				return undefined;
			}
			if (key.field === 1) {
				if (type !== undefined) {
					return undefined;
				}
				type = value;
			} else {
				if (filesize !== undefined) {
					return undefined;
				}
				filesize = value;
			}
		} else if (key.field === 2) {
			if (key.wire !== WIRE_BYTES || data) {
				return undefined;
			}
			data = reader.bytes();
			if (!data) {
				return undefined;
			}
		} else if (!reader.skip(key.wire)) {
			return undefined;
		}
	}
	return type === undefined ? undefined : { type, data, filesize };
}

const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_BYTES = 2;
const WIRE_FIXED32 = 5;
const MAX_VARINT_BYTES = 10;

/** A bounds-checked protobuf reader; every read returns `undefined` on malformed input. */
class ProtoReader {
	private offset = 0;

	constructor(private readonly buffer: Uint8Array) {}

	get done(): boolean {
		return this.offset >= this.buffer.byteLength;
	}

	key(): { field: number; wire: number } | undefined {
		const key = this.varint();
		if (key === undefined) {
			return undefined;
		}
		const field = Number(key >> 3n);
		if (field < 1 || !Number.isSafeInteger(field)) {
			return undefined;
		}
		return { field, wire: Number(key & 7n) };
	}

	varint(): bigint | undefined {
		let value = 0n;
		for (let index = 0; index < MAX_VARINT_BYTES; index += 1) {
			if (this.offset >= this.buffer.byteLength) {
				return undefined;
			}
			const byte = this.buffer[this.offset] as number;
			this.offset += 1;
			value |= BigInt(byte & 0x7f) << BigInt(index * 7);
			if ((byte & 0x80) === 0) {
				return value;
			}
		}
		return undefined;
	}

	bytes(): Uint8Array | undefined {
		const length = this.varint();
		if (length === undefined || length > BigInt(this.buffer.byteLength - this.offset)) {
			return undefined;
		}
		const end = this.offset + Number(length);
		const value = this.buffer.subarray(this.offset, end);
		this.offset = end;
		return value;
	}

	skip(wire: number): boolean {
		switch (wire) {
			case WIRE_VARINT:
				return this.varint() !== undefined;
			case WIRE_BYTES:
				return this.bytes() !== undefined;
			case WIRE_FIXED64:
				return this.advance(8);
			case WIRE_FIXED32:
				return this.advance(4);
			default:
				return false;
		}
	}

	private advance(count: number): boolean {
		if (this.offset + count > this.buffer.byteLength) {
			return false;
		}
		this.offset += count;
		return true;
	}
}

function sha256(bytes: Uint8Array): Uint8Array {
	return new Uint8Array(createHash('sha256').update(bytes).digest());
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
	if (left.byteLength !== right.byteLength) {
		return false;
	}
	for (let index = 0; index < left.byteLength; index += 1) {
		if (left[index] !== right[index]) {
			return false;
		}
	}
	return true;
}
