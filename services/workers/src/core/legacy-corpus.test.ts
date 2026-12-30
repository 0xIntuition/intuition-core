import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { checkIpfsReference } from './ipfs-verify';
import { loadLegacyCorpus, readLegacyCorpus } from './testing/legacy-corpus';

/** Minimum entries per mainnet stratum, from the test plan's corpus table. */
const MAINNET_MINIMUMS: Readonly<Record<string, number>> = {
	'thing-clean-random': 60,
	'thing-dirty': 25,
	'ipfs-image': 5,
	'data-image': 1,
	person: 4,
	organization: 2,
	movie: 1,
	'cidv0-dag-pb': 10,
	'cidv1-dag-pb': 1,
	'padded-or-stray-keys': 2,
	'extra-domain-keys': 2,
	'ipfs-predicate': 6,
	'inline-schema-org': 5,
	'inline-untyped': 2,
	'ipfs-not-json': 1,
	'ipfs-malformed-uri': 2,
	'caip10-eip155': 3,
	'caip10-bip122': 2,
	'schema-org-term': 6,
};

const FIXTURES = new URL('../../../../tests/fixtures/legacy-mainnet/', import.meta.url);
const readFixture = <T>(relative: string): T =>
	JSON.parse(readFileSync(new URL(relative, FIXTURES), 'utf8')) as T;

/** The synthetic strata, which live in their own files beside the corpus. */
function syntheticCount(): number {
	const references = readFixture<{ cases: Array<{ data: string }> }>('synthetic/references.json');
	const cidWithPath = references.cases.filter((entry) => /^ipfs:\/\/[^/]+\/./.test(entry.data));
	const handoff = readFixture<{ targets: unknown[]; handoff: unknown[] }>('handoff/cases.json');
	const nestedJunk = readFixture<{ cases: unknown[] }>('synthetic/normalizer/nested-junk.json');
	expect(cidWithPath.length).toBeGreaterThanOrEqual(1);
	expect(handoff.targets.length).toBeGreaterThanOrEqual(3);
	expect(handoff.handoff.length).toBeGreaterThanOrEqual(4);
	expect(nestedJunk.cases.length).toBeGreaterThanOrEqual(1);
	// Flipped-byte block, dag-pb with links, CID with a path; targets; handoff; nested junk.
	return 3 + 3 + 4 + 1;
}

describe('mainnet fixture corpus', () => {
	const corpus = readLegacyCorpus();

	test('records its collection date, chain, snapshot and source', () => {
		expect(Number.isNaN(Date.parse(corpus.collectedAt))).toBe(false);
		expect(corpus.chainId).toBe(1155);
		expect(Number.isInteger(corpus.snapshotBlock)).toBe(true);
		expect(corpus.source.length).toBeGreaterThan(0);
		// A fixture never names the gateways the blocks were fetched through.
		expect(corpus.source).not.toMatch(/ipfs\.io|filebase|pinata|dweb\.link|https?:\/\/[^ ]*ipfs/i);
	});

	test('every entry holds its atom id, data, legacy values and collection date', () => {
		const ids = new Set<string>();
		for (const entry of corpus.entries) {
			expect(entry.atomId).toMatch(/^0x[0-9a-f]{64}$/);
			expect(ids.has(entry.atomId)).toBe(false);
			ids.add(entry.atomId);
			expect(typeof entry.data).toBe('string');
			expect(typeof entry.legacy.type).toBe('string');
			expect(Number.isNaN(Date.parse(entry.collectedAt))).toBe(false);
			expect(entry.blockNumber).toBeLessThanOrEqual(corpus.snapshotBlock);
		}
	});

	test('every block is the one its CID names, and the CID is the canonical CID of the data', () => {
		const loaded = loadLegacyCorpus();
		let blocks = 0;
		for (const entry of loaded) {
			if (!entry.blockBase64) continue;
			blocks += 1;
			const reference = checkIpfsReference(entry.data);
			expect(reference?.status).toBe('accepted');
			expect(reference && 'cid' in reference ? reference.cid : undefined).toBe(
				entry.cid ?? undefined
			);
			expect(entry.verification === 'extracted' || entry.verification === 'unsupported_dag').toBe(
				true
			);
			expect(entry.documentText !== undefined).toBe(entry.verification === 'extracted');
		}
		expect(blocks).toBeGreaterThanOrEqual(120);
	});

	test('each mainnet stratum meets its minimum, and the corpus holds at least 150 entries', () => {
		const counts: Record<string, number> = {};
		for (const entry of corpus.entries) {
			counts[entry.stratum] = (counts[entry.stratum] ?? 0) + 1;
		}
		const short = Object.entries(MAINNET_MINIMUMS)
			.filter(([stratum, minimum]) => (counts[stratum] ?? 0) < minimum)
			.map(([stratum, minimum]) => `${stratum}: ${counts[stratum] ?? 0} of ${minimum}`);
		expect(short).toEqual([]);
		expect(Object.keys(counts).sort()).toEqual(Object.keys(MAINNET_MINIMUMS).sort());
		expect(corpus.entries.length + syntheticCount()).toBeGreaterThanOrEqual(150);
	});
});
