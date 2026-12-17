import { sql } from 'drizzle-orm';
import { check, customType, index, integer, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { kgSchema } from './schema';

/**
 * Postgres `bytea`, read and written as a `Uint8Array`.
 *
 * drizzle-orm 0.45 has no `bytea` builder. postgres-js returns `bytea` as a
 * Node `Buffer`, which is a `Uint8Array`; the mapping below normalizes it so
 * callers never depend on the driver's subclass.
 */
export const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
	dataType() {
		return 'bytea';
	},
	toDriver(value) {
		return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
	},
	fromDriver(value) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	},
});

export const IPFS_DOCUMENT_STATUSES = ['pending', 'resolved', 'unavailable'] as const;
export type IpfsDocumentStatus = (typeof IPFS_DOCUMENT_STATUSES)[number];

export const IPFS_DOCUMENT_CODECS = ['raw', 'dag-pb', 'json', 'dag-json'] as const;
export type IpfsDocumentCodec = (typeof IPFS_DOCUMENT_CODECS)[number];

/**
 * Content-addressed cache of verified IPFS blocks.
 *
 * `cid` is the parser's canonical CID string. `block` is the verified raw
 * block, not the extracted file, so any reader can recheck its sha2-256
 * against the CID. `source_gateway` is a bare host, never a URL. The retry
 * columns (`attempts`, `deferrals`, `last_outcome`, `next_attempt_at`) are
 * scheduling only; ownership is `claim_token` with `claim_expires_at`.
 */
export const ipfsDocuments = kgSchema.table(
	'ipfs_documents',
	{
		cid: text('cid').primaryKey(),
		status: text('status').$type<IpfsDocumentStatus>().notNull().default('pending'),
		codec: text('codec').$type<IpfsDocumentCodec>().notNull(),
		block: bytea('block'),
		byteLength: integer('byte_length'),
		sourceGateway: text('source_gateway'),
		fetchedAt: timestamp('fetched_at', { withTimezone: true }),
		attempts: integer('attempts').notNull().default(0),
		deferrals: integer('deferrals').notNull().default(0),
		lastOutcome: text('last_outcome'),
		nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
		claimToken: uuid('claim_token'),
		claimExpiresAt: timestamp('claim_expires_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index('idx_ipfs_documents_due')
			.on(t.deferrals, t.nextAttemptAt, t.cid)
			.where(sql`${t.status} = 'pending'`),
		check('chk_ipfs_documents_status', sql`${t.status} IN ('pending', 'resolved', 'unavailable')`),
		check('chk_ipfs_documents_codec', sql`${t.codec} IN ('raw', 'dag-pb', 'json', 'dag-json')`),
		check(
			'chk_ipfs_documents_resolved',
			sql`(${t.status} = 'resolved') = (${t.block} IS NOT NULL AND ${t.byteLength} IS NOT NULL AND ${t.sourceGateway} IS NOT NULL AND ${t.fetchedAt} IS NOT NULL)`
		),
		check(
			'chk_ipfs_documents_byte_length',
			sql`${t.block} IS NULL OR ${t.byteLength} = octet_length(${t.block})`
		),
		check(
			'chk_ipfs_documents_claim',
			sql`(${t.claimToken} IS NULL) = (${t.claimExpiresAt} IS NULL)`
		),
		check(
			'chk_ipfs_documents_claim_pending',
			sql`${t.claimToken} IS NULL OR ${t.status} = 'pending'`
		),
	]
);

export type IpfsDocumentRow = typeof ipfsDocuments.$inferSelect;
