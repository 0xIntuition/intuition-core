/**
 * Throwaway, migrated KG databases for tests that need Postgres.
 *
 * A test reads the server from `DATABASE_KG_URL`, and skips when it is unset:
 *
 *   const describeWithKg = kgTestServerUrl() ? describe : describe.skip;
 *
 * `createKgTestDatabase` creates a fresh database named `kg_test_<hex>` on
 * that server, applies every Drizzle migration, optionally seeds the baseline
 * predicates, and returns connections to it. `drop()` closes every connection
 * it handed out and drops the database. The harness connects to the server's
 * `postgres` maintenance database to create and drop, so it never reads or
 * writes the database named in the URL, and it refuses to drop any database
 * whose name does not start with `kg_test_`.
 */
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

import { createKgConnection, type KgConnection, type KgDb } from '../client';
import { nodes } from '../schema';
import { BASELINE_PREDICATES } from '../seeds/predicates';

const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));
const TEST_DATABASE_PATTERN = /^kg_test_[0-9a-f]{16}$/;

export type KgTestDatabase = {
	/** The generated database name, `kg_test_<16 hex>`. */
	name: string;
	/** Connection string of the throwaway database. */
	url: string;
	/** The first connection, opened at creation. */
	connection: KgConnection;
	/** Open another, independent connection pool, e.g. for a second session. */
	connect(options?: { max?: number }): KgConnection;
	/** Close every connection handed out and drop the database. Idempotent. */
	drop(): Promise<void>;
};

/** The server URL from `DATABASE_KG_URL`, or `undefined` when tests must skip. */
export function kgTestServerUrl(
	source: Record<string, string | undefined> = process.env
): string | undefined {
	const value = source.DATABASE_KG_URL?.trim();
	return value ? value : undefined;
}

export async function createKgTestDatabase(
	options: { serverUrl?: string; seedBaselinePredicates?: boolean } = {}
): Promise<KgTestDatabase> {
	const serverUrl = options.serverUrl ?? kgTestServerUrl();
	if (!serverUrl) {
		throw new Error('DATABASE_KG_URL is not set; KG Postgres tests must skip.');
	}
	const name = `kg_test_${randomBytes(8).toString('hex')}`;
	const url = withDatabase(serverUrl, name);

	await withAdmin(serverUrl, (admin) => admin.unsafe(`CREATE DATABASE "${name}"`));

	const connections: KgConnection[] = [];
	let dropped = false;
	const connect = (connectOptions: { max?: number } = {}) => {
		const connection = createKgConnection({ connectionString: url, max: connectOptions.max });
		connections.push(connection);
		return connection;
	};
	const drop = async () => {
		if (dropped) {
			return;
		}
		dropped = true;
		await Promise.allSettled(connections.map((connection) => connection.close()));
		await dropKgTestDatabase(serverUrl, name);
	};

	try {
		const migrator = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
		try {
			await migrate(drizzle({ client: migrator }), { migrationsFolder: MIGRATIONS_FOLDER });
			if (options.seedBaselinePredicates) {
				for (const p of BASELINE_PREDICATES) {
					await migrator`
						INSERT INTO kg.predicates
							(id, slug, label, description, is_transitive, is_symmetric, is_hierarchical, is_social, is_market)
						VALUES
							(${p.id}, ${p.slug}, ${p.label}, ${p.description ?? null}, ${p.isTransitive}, ${p.isSymmetric}, ${p.isHierarchical}, ${p.isSocial}, ${p.isMarket})
						ON CONFLICT (slug) DO NOTHING`;
				}
			}
		} finally {
			await migrator.end({ timeout: 5 });
		}
		return { name, url, connection: connect(), connect, drop };
	} catch (error) {
		await drop();
		throw error;
	}
}

/** Drop one throwaway database by name. Refuses any name not made by this harness. */
export async function dropKgTestDatabase(serverUrl: string, name: string): Promise<void> {
	if (!TEST_DATABASE_PATTERN.test(name)) {
		throw new Error(`Refusing to drop ${JSON.stringify(name)}: not a kg_test_ database.`);
	}
	await withAdmin(serverUrl, (admin) =>
		admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
	);
}

async function withAdmin<T>(serverUrl: string, run: (admin: postgres.Sql) => Promise<T>) {
	const admin = postgres(withDatabase(serverUrl, 'postgres'), {
		max: 1,
		prepare: false,
		onnotice: () => {},
	});
	try {
		return await run(admin);
	} finally {
		await admin.end({ timeout: 5 });
	}
}

function withDatabase(serverUrl: string, database: string): string {
	const url = new URL(serverUrl);
	url.pathname = `/${database}`;
	return url.toString();
}

/** A 32-byte `0x` node id whose low bytes encode `n`, so ids sort by `n`. */
export function kgTestNodeId(n: number | bigint): string {
	return `0x${BigInt(n).toString(16).padStart(64, '0')}`;
}

export type KgTestNodeInput = Partial<typeof nodes.$inferInsert> & { id: string };

/** Insert node rows with the defaults of a freshly projected atom (`raw_type = 'string'`). */
export async function insertKgTestNodes(db: KgDb, rows: readonly KgTestNodeInput[]): Promise<void> {
	if (rows.length === 0) {
		return;
	}
	await db.insert(nodes).values(rows.map((row) => ({ rawType: 'string', ...row })));
}
