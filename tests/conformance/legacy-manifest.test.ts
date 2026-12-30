/**
 * Offline integrity test for the reference manifest of legacy-resolved atoms
 * (FR-33, AC-38). It reads only the committed files; the manifest query over a
 * seeded database is tested in
 * `packages/database-kg/src/actions/legacy-manifest-query.postgres.test.ts`.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

const MANIFEST_DIR = new URL('../fixtures/legacy-mainnet/manifest/', import.meta.url);
const RUNBOOK = new URL('../../docs/run-your-own-node.md', import.meta.url);

type Manifest = {
	collectedAt: string;
	chainId: number;
	snapshotBlock: number;
	source: string;
	definition: string;
	count: number;
	sha256: string;
};

async function loadManifest(): Promise<{ manifest: Manifest; text: string; ids: string[] }> {
	const manifest = JSON.parse(
		await readFile(new URL('manifest.json', MANIFEST_DIR), 'utf8')
	) as Manifest;
	const text = gunzipSync(
		await readFile(new URL('resolved-atom-ids.txt.gz', MANIFEST_DIR))
	).toString('utf8');
	const ids = text.split('\n');
	// One id per line; a trailing newline ends the last line.
	if (ids.at(-1) === '') {
		ids.pop();
	}
	return { manifest, text, ids };
}

describe('legacy reference manifest (AC-38)', () => {
	test('records its collection, chain, snapshot, source, definition, count and hash', async () => {
		const { manifest } = await loadManifest();
		expect(Number.isNaN(Date.parse(manifest.collectedAt))).toBe(false);
		expect(manifest.chainId).toBe(1155);
		expect(Number.isInteger(manifest.snapshotBlock)).toBe(true);
		expect(manifest.snapshotBlock).toBeGreaterThan(0);
		expect(manifest.source.length).toBeGreaterThan(0);
		expect(manifest.definition.length).toBeGreaterThan(0);
		expect(Number.isInteger(manifest.count)).toBe(true);
		expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/);
	});

	test('lists count lowercase ids, sorted, without duplicates, matching the recorded sha256', async () => {
		const { manifest, text, ids } = await loadManifest();
		expect(ids).toHaveLength(manifest.count);
		expect(text.endsWith('\n')).toBe(true);
		for (const id of ids) {
			if (!/^0x[0-9a-f]{64}$/.test(id)) {
				throw new Error(`manifest id ${JSON.stringify(id)} is not a lowercase 0x atom id`);
			}
		}
		for (let index = 1; index < ids.length; index += 1) {
			if (!((ids[index - 1] as string) < (ids[index] as string))) {
				throw new Error(`manifest ids are not strictly sorted at line ${index + 1}`);
			}
		}
		expect(createHash('sha256').update(text).digest('hex')).toBe(manifest.sha256);
	});

	test('is the file the runbook manifest query loads', async () => {
		const runbook = await readFile(RUNBOOK, 'utf8');
		expect(runbook).toContain(
			"\\copy legacy_manifest (id) FROM PROGRAM 'gzip -dc tests/fixtures/legacy-mainnet/manifest/resolved-atom-ids.txt.gz'"
		);
	});
});
