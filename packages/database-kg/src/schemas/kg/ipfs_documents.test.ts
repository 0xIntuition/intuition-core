import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';

import { ipfsDocuments } from './ipfs_documents';

const drizzleFolder = fileURLToPath(new URL('../../../drizzle/', import.meta.url));
const dialect = new PgDialect();

function checkSql(name: string): string {
	const constraint = getTableConfig(ipfsDocuments).checks.find((c) => c.name === name);
	return constraint ? dialect.sqlToQuery(constraint.value).sql : '';
}

function migration0006(): string {
	const file = readdirSync(drizzleFolder).find((name) => /^0006_.*\.sql$/.test(name));
	if (!file) {
		throw new Error('No 0006 migration was generated.');
	}
	return readFileSync(`${drizzleFolder}${file}`, 'utf8').replace(/\s+/g, ' ');
}

describe('kg.ipfs_documents schema', () => {
	test('declares the columns, types and defaults of the cache table', () => {
		const config = getTableConfig(ipfsDocuments);
		expect(config.schema).toBe('kg');
		expect(config.name).toBe('ipfs_documents');
		const columns = Object.fromEntries(config.columns.map((c) => [c.name, c]));
		expect(Object.keys(columns).sort()).toEqual(
			[
				'attempts',
				'block',
				'byte_length',
				'cid',
				'claim_expires_at',
				'claim_token',
				'codec',
				'created_at',
				'deferrals',
				'fetched_at',
				'last_outcome',
				'next_attempt_at',
				'source_gateway',
				'status',
				'updated_at',
			].sort()
		);
		expect(columns.cid?.primary).toBe(true);
		expect(columns.block?.getSQLType()).toBe('bytea');
		expect(columns.claim_token?.getSQLType()).toBe('uuid');
		expect(columns.status?.default).toBe('pending');
		expect(columns.attempts?.default).toBe(0);
		expect(columns.deferrals?.default).toBe(0);
		expect(columns.next_attempt_at?.notNull).toBe(true);
		expect(columns.block?.notNull).toBe(false);
		expect(columns.claim_expires_at?.notNull).toBe(false);
	});

	test('constrains status, codec, resolved payload, byte length and claim pairs', () => {
		expect(checkSql('chk_ipfs_documents_status')).toContain(
			"IN ('pending', 'resolved', 'unavailable')"
		);
		expect(checkSql('chk_ipfs_documents_codec')).toContain(
			"IN ('raw', 'dag-pb', 'json', 'dag-json')"
		);
		const resolved = checkSql('chk_ipfs_documents_resolved');
		for (const column of ['block', 'byte_length', 'source_gateway', 'fetched_at']) {
			expect(resolved).toContain(`"${column}" IS NOT NULL`);
		}
		expect(checkSql('chk_ipfs_documents_byte_length')).toContain('octet_length(');
		expect(checkSql('chk_ipfs_documents_claim')).toMatch(
			/\(\S*"claim_token" IS NULL\) = \(\S*"claim_expires_at" IS NULL\)/
		);
		expect(checkSql('chk_ipfs_documents_claim_pending')).toContain("= 'pending'");
	});

	test('indexes pending rows in claim order', () => {
		const index = getTableConfig(ipfsDocuments).indexes.find(
			(candidate) => candidate.config.name === 'idx_ipfs_documents_due'
		);
		expect(
			index?.config.columns.map((column) => ('name' in column ? column.name : undefined))
		).toEqual(['deferrals', 'next_attempt_at', 'cid']);
		expect(index?.config.where ? dialect.sqlToQuery(index.config.where).sql : '').toContain(
			"= 'pending'"
		);
	});
});

describe('migration 0006', () => {
	test('creates the table, its six constraints and both indexes', () => {
		const sql = migration0006();
		expect(sql).toContain('CREATE TABLE "kg"."ipfs_documents"');
		for (const name of [
			'chk_ipfs_documents_status',
			'chk_ipfs_documents_codec',
			'chk_ipfs_documents_resolved',
			'chk_ipfs_documents_byte_length',
			'chk_ipfs_documents_claim',
			'chk_ipfs_documents_claim_pending',
		]) {
			expect(sql).toContain(`CONSTRAINT "${name}" CHECK`);
		}
		expect(sql).toContain(
			'CREATE INDEX "idx_ipfs_documents_due" ON "kg"."ipfs_documents" USING btree ("deferrals","next_attempt_at","cid") WHERE "kg"."ipfs_documents"."status" = \'pending\''
		);
		expect(sql).toContain(
			'CREATE INDEX "idx_nodes_ipfs_unresolved_cid" ON "kg"."nodes" USING btree (("parse_result"->\'identifiers\'->>\'cid\')) WHERE "kg"."nodes"."raw_type" = \'ipfs_uri\' AND "kg"."nodes"."parse_result"->\'ipfs\'->>\'status\' IN (\'pending\', \'unavailable\')'
		);
		// The migration adds; it alters and drops nothing that exists.
		expect(sql).not.toMatch(/\b(ALTER TABLE|DROP)\b/);
	});

	test('is the seventh journal entry', () => {
		const journal = JSON.parse(readFileSync(`${drizzleFolder}meta/_journal.json`, 'utf8')) as {
			entries: { idx: number; tag: string }[];
		};
		expect(journal.entries.map((entry) => entry.idx)).toEqual([0, 1, 2, 3, 4, 5, 6]);
		expect(journal.entries[6]?.tag).toMatch(/^0006_/);
	});
});
