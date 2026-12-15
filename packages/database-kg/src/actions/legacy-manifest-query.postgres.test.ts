/**
 * The runbook's manifest query (FR-33, AC-38) against a seeded database. The
 * SQL is read from `docs/run-your-own-node.md`, so the test runs exactly what
 * an operator runs; only the `\copy` line that loads the committed manifest is
 * replaced by an insert of the seeded member ids. Skips without
 * `DATABASE_KG_URL`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';

import {
	createKgTestDatabase,
	insertKgTestNodes,
	type KgTestDatabase,
	type KgTestNodeInput,
	kgTestNodeId,
	kgTestServerUrl,
} from '../testing/kg-test-db';

const describeWithKg = kgTestServerUrl() ? describe : describe.skip;

const RUNBOOK = new URL('../../../../docs/run-your-own-node.md', import.meta.url);
const COPY_LINE =
	"\\copy legacy_manifest (id) FROM PROGRAM 'gzip -dc tests/fixtures/legacy-mainnet/manifest/resolved-atom-ids.txt.gz'";

/** The statements of the runbook's manifest query, in order. */
async function runbookManifestStatements(): Promise<string[]> {
	const runbook = await readFile(RUNBOOK, 'utf8');
	const block = [...runbook.matchAll(/```sql\n([\s\S]*?)```/g)]
		.map((match) => match[1] as string)
		.find((text) => text.includes('CREATE TEMP TABLE legacy_manifest'));
	if (!block) {
		throw new Error('the runbook has no manifest query block');
	}
	if (!block.includes(COPY_LINE)) {
		throw new Error('the runbook manifest query does not load the committed manifest');
	}
	// A psql meta-command (`\copy`) is one line with no semicolon; SQL
	// statements end with a semicolon at the end of a line.
	const statements: string[] = [];
	let current: string[] = [];
	for (const line of block.split('\n')) {
		if (line.startsWith('\\')) {
			statements.push(line.trim());
			continue;
		}
		current.push(line);
		if (line.trimEnd().endsWith(';')) {
			statements.push(current.join('\n').trim().replace(/;$/, ''));
			current = [];
		}
	}
	return statements.filter((statement) => statement.replace(/--.*$/gm, '').trim().length > 0);
}

type Coverage = {
	members: string;
	named: string;
	named_without_cid: string;
	absent: string;
	unnamed: string;
	named_pct: string;
	named_without_cid_pct: string;
	meets_goal: boolean;
};
type Miss = { id: string; named: boolean; without_cid: boolean };

/** Runs the runbook query in one fresh session with `memberIds` as the manifest. */
async function runManifestQuery(
	url: string,
	memberIds: readonly string[]
): Promise<{ coverage: Coverage; misses: Miss[] }> {
	const statements = await runbookManifestStatements();
	const session = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
	try {
		const results: unknown[][] = [];
		for (const statement of statements) {
			if (statement.startsWith('\\copy')) {
				expect(statement).toBe(COPY_LINE);
				if (memberIds.length > 0) {
					await session`INSERT INTO legacy_manifest ${session(memberIds.map((id) => ({ id })))}`;
				}
				continue;
			}
			results.push(await session.unsafe(statement));
		}
		// The last two statements are the coverage and the members that miss.
		const coverage = results.at(-2)?.[0] as Coverage;
		const misses = [...(results.at(-1) ?? [])] as Miss[];
		return { coverage, misses };
	} finally {
		await session.end({ timeout: 5 });
	}
}

const id = kgTestNodeId;
/** A fake but well-formed CIDv1 per n, and a CIDv0-looking on-chain form. */
const cid = (n: number) => `bafkreimanifest${String(n).padStart(6, '0')}`;

function member(
	n: number,
	options: { name?: string | null; searchText?: string; onChain?: string; canonical?: string } = {}
): KgTestNodeInput {
	const onChain = options.onChain ?? cid(n);
	const canonical = options.canonical ?? onChain;
	return {
		id: id(n),
		rawType: 'ipfs_uri',
		data: `ipfs://${onChain}`,
		dataResolved:
			options.name === null ? { description: 'no name' } : { name: options.name ?? `Atom ${n}` },
		searchText: options.searchText ?? `Atom ${n}`,
		parseStatus: 'completed',
		parseResult: {
			kind: 'ipfs',
			identifiers: { cid: canonical },
			ipfs: { cid: canonical, status: 'resolved' },
		},
	};
}

describeWithKg('runbook manifest query (AC-38)', () => {
	let database: KgTestDatabase;

	beforeAll(async () => {
		database = await createKgTestDatabase();
	});

	afterAll(async () => {
		await database?.drop();
	});

	beforeEach(async () => {
		await database.connection.db.execute(sql`DELETE FROM kg.ipfs_documents`);
		await database.connection.db.execute(sql`DELETE FROM kg.nodes`);
	});

	test('counts members only, and a member whose search text holds its CID is named but not CID-free', async () => {
		const members = [1, 2, 3, 4, 5, 6].map(id);
		await insertKgTestNodes(database.connection.db, [
			member(1),
			member(2),
			member(3, { name: null }),
			// 4 is a member with no node.
			member(5, { searchText: `Atom 5 ${cid(5)}` }),
			// On chain as a CIDv0-looking string; the canonical CID is in the search text.
			member(6, {
				onChain: 'QmManifestSix',
				canonical: cid(6),
				searchText: `Atom 6 ${cid(6)}`,
			}),
		]);

		const before = await runManifestQuery(database.url, members);
		expect(before.coverage).toEqual({
			members: '6',
			named: '4',
			named_without_cid: '2',
			absent: '1',
			unnamed: '1',
			named_pct: '66.67',
			named_without_cid_pct: '33.33',
			meets_goal: false,
		});
		expect(before.misses.map((row) => [row.id, row.named, row.without_cid])).toEqual([
			[id(3), false, true],
			[id(4), false, false],
			[id(5), true, false],
			[id(6), true, false],
		]);

		// Named atoms outside the manifest change no number.
		await insertKgTestNodes(database.connection.db, [member(100), member(101), member(102)]);
		const after = await runManifestQuery(database.url, members);
		expect(after.coverage).toEqual(before.coverage);
		expect(after.misses).toEqual(before.misses);
	});

	test('99 of 100 named with 98 CID-free reports 99.00 and does not meet the goal', async () => {
		const members = Array.from({ length: 100 }, (_, index) => id(index + 1));
		await insertKgTestNodes(database.connection.db, [
			...Array.from({ length: 98 }, (_, index) => member(index + 1)),
			member(99, { searchText: `Atom 99 ${cid(99)}` }),
			member(100, { name: null }),
		]);

		const { coverage } = await runManifestQuery(database.url, members);
		expect(coverage.members).toBe('100');
		expect(coverage.named).toBe('99');
		expect(coverage.named_without_cid).toBe('98');
		expect(coverage.named_pct).toBe('99.00');
		expect(coverage.named_without_cid_pct).toBe('98.00');
		expect(coverage.meets_goal).toBe(false);
	});

	test('99 of 100 named and CID-free meets the goal exactly', async () => {
		const members = Array.from({ length: 100 }, (_, index) => id(index + 1));
		await insertKgTestNodes(database.connection.db, [
			...Array.from({ length: 99 }, (_, index) => member(index + 1)),
			member(100, { name: null }),
		]);

		const { coverage } = await runManifestQuery(database.url, members);
		expect(coverage.named_without_cid).toBe('99');
		expect(coverage.meets_goal).toBe(true);
	});
});
