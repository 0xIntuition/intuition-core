/**
 * Throwaway, migrated KG databases for worker tests that need Postgres.
 *
 * This re-exports the harness that lives beside the KG schema, so the worker
 * tests and the package tests create, migrate, seed and drop databases the
 * same way. Skip a suite when no server is configured:
 *
 *   const describeWithKg = kgTestServerUrl() ? describe : describe.skip;
 *
 *   let kg: KgTestDatabase;
 *   beforeAll(async () => { kg = await createKgTestDatabase(); });
 *   afterAll(async () => { await kg?.drop(); });
 *
 * `kg.connection.db` is a `KgDb` for the actions; `kg.connect()` opens a
 * second, independent pool for two-session tests. Databases are named
 * `kg_test_<hex>` and created through the server's `postgres` database, so
 * the database named in `DATABASE_KG_URL` is never read or written.
 */
export {
	createKgTestDatabase,
	dropKgTestDatabase,
	insertKgTestNodes,
	type KgTestDatabase,
	type KgTestNodeInput,
	kgTestNodeId,
	kgTestServerUrl,
} from '../../../../packages/database-kg/src/testing/kg-test-db';
