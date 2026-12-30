import { describe, expect, test } from 'bun:test';
import { predicates } from '@0xintuition/database-kg/schema';
import { createKgTestDatabase, insertKgTestNodes, kgTestNodeId, kgTestServerUrl } from '../../shared/kg-test-db';
import type { Logger } from '../../shared/logger';
import { runPredicateRefinementStep } from './predicate-step';

const describeWithKg = kgTestServerUrl() ? describe : describe.skip;
const logger: Logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const database = { execute: async <T>(run: () => Promise<T>) => run() };

describeWithKg('AC-32 prompt predicate discovery', () => {
	for (const mode of ['tail201', 'tail311', 'tailV1', 'behind', 'newname']) {
		test(`${mode}: first tick refines a sparse named predicate regardless of raw position`, async () => {
			const kg = await createKgTestDatabase();
			try {
				const size = mode === 'tail201' ? 201 : 311;
				const target = mode === 'behind' || mode === 'newname' ? 1 : size;
				await insertKgTestNodes(kg.connection.db, Array.from({ length: size }, (_, i) => ({
					id: kgTestNodeId(i + 1), rawType: mode === 'tailV1' ? 'ipfs_uri' : 'json',
					dataResolved: i + 1 === target && mode !== 'newname' ? { name: 'has type' } : {},
				})));
				await kg.connection.db.insert(predicates).values(Array.from({ length: size }, (_, i) => i + 1)
					.filter((i) => i !== target || mode === 'newname')
					.map((i) => ({ id: kgTestNodeId(i), label: kgTestNodeId(i), slug: kgTestNodeId(i) })));
				const cursor = { afterId: null as string | null, throughId: null as string | null };
				const tick = () => runPredicateRefinementStep({ db: kg.connection.db, database, logger, cursor });
				if (mode === 'behind' || mode === 'newname') await tick();
				if (mode === 'newname') {
					await kg.connection.client`UPDATE kg.nodes SET data_resolved='{"name":"has type"}' WHERE id=${kgTestNodeId(target)}`;
				} else {
					const id = kgTestNodeId(target);
					await kg.connection.db.insert(predicates).values({ id, label: id, slug: id });
				}
				const result = await tick();
				expect(result.refined).toBe(1);
				expect((await kg.connection.client`SELECT label,slug FROM kg.predicates WHERE id=${kgTestNodeId(target)}`)[0])
					.toEqual({ label: 'has type', slug: 'has-type-0000000000000000' });
				const stored = await kg.connection.client`SELECT * FROM kg.predicates WHERE id=${kgTestNodeId(target)}`;
				// A fresh process/cursor must discover sparse work and safely replay refined rows.
				expect((await runPredicateRefinementStep({ db: kg.connection.db, database, logger, cursor: { afterId: null, throughId: null } })).refined).toBe(0);
				expect(await kg.connection.client`SELECT * FROM kg.predicates WHERE id=${kgTestNodeId(target)}`).toEqual(stored);
			} finally { await kg.drop(); }
		});
	}
});
