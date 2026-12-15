import { readFileSync } from 'node:fs';
import { verifyIpfsBlock } from '../ipfs-verify';

/**
 * The mainnet fixture corpus under `tests/fixtures/legacy-mainnet/corpus/`.
 * Tests read it offline; this loader verifies every block against its CID
 * before it hands a document out, so a fixture edit that breaks a block
 * fails loudly instead of testing the wrong bytes.
 */
export const LEGACY_CORPUS_URL = new URL(
	'../../../../../tests/fixtures/legacy-mainnet/corpus/corpus.json',
	import.meta.url
);

/** The legacy indexer's values for an atom, as its public GraphQL returned them. */
export type LegacyValues = {
	type: string;
	name?: string | null;
	description?: string | null;
	url?: string | null;
	image?: string | null;
};

export type LegacyCorpusEntry = {
	stratum: string;
	atomId: string;
	/** The atom's on-chain data, as text. */
	data: string;
	blockNumber: number;
	legacyStatus: string;
	legacy: LegacyValues;
	collectedAt: string;
	/** The canonical CID, for `ipfs://` atoms whose reference is accepted. */
	cid?: string | null;
	codec?: string;
	/** The raw block, standard base64, for `ipfs://` atoms with a fetched block. */
	blockBase64?: string;
};

export type LegacyCorpus = {
	collectedAt: string;
	chainId: number;
	snapshotBlock: number;
	source: string;
	entries: LegacyCorpusEntry[];
};

export type LoadedCorpusEntry = LegacyCorpusEntry & {
	/** `extracted`, or `unsupported_dag` for a verified block Core does not extract. */
	verification?: 'extracted' | 'unsupported_dag';
	/** The verified, extracted document bytes as text, when the entry has a block. */
	documentText?: string;
	/** The parsed document: the IPFS document or the inline JSON atom data. */
	document?: unknown;
};

export function readLegacyCorpus(): LegacyCorpus {
	return JSON.parse(readFileSync(LEGACY_CORPUS_URL, 'utf8')) as LegacyCorpus;
}

/** Every corpus entry with its verified document, parsed when it is JSON. */
export function loadLegacyCorpus(): LoadedCorpusEntry[] {
	return readLegacyCorpus().entries.map((entry) => {
		if (entry.blockBase64) {
			const bare = /^ipfs:\/\/([A-Za-z0-9]+)$/.exec(entry.data.trim())?.[1];
			if (!bare) {
				throw new Error(`${entry.atomId}: a block without a bare ipfs:// CID`);
			}
			const verification = verifyIpfsBlock(bare, Buffer.from(entry.blockBase64, 'base64'));
			if (!verification.verified) {
				throw new Error(`${entry.atomId}: block does not verify (${verification.status})`);
			}
			if (verification.status !== 'extracted') {
				// A verified dag-pb node Core does not extract, such as a directory root.
				return { ...entry, verification: verification.status };
			}
			const documentText = new TextDecoder().decode(verification.document);
			return {
				...entry,
				verification: verification.status,
				documentText,
				document: parseJson(documentText),
			};
		}
		if (entry.data.trim().startsWith('{')) {
			return { ...entry, document: parseJson(entry.data) };
		}
		return { ...entry };
	});
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}
