import { describe, expect, test } from 'bun:test';
import { predicates } from '@0xintuition/database-kg/schema';
import {
	createKgTestDatabase,
	insertKgTestNodes,
	kgTestNodeId,
	kgTestServerUrl,
} from '../../../../../packages/database-kg/src/testing/kg-test-db';
import type { Logger } from '../../shared/logger';
import { runPredicateRefinementStep } from './predicate-step';

const describeWithKg = kgTestServerUrl() ? describe : describe.skip;
const logger: Logger = {
	info() {}, warn() {}, error() {}, debug() {}, child() { return this; },
};
const database = { execute: async <T>(run: () => Promise<T>) => run() };

describeWithKg('predicate forward progress on PostgreSQL', () => {
	for (const prefix of ['NBSP', 'conflict', 'mixed']) {
		test(`reaches a valid row beyond multiple ${prefix} pages across calls`, async () => {
			const kg = await createKgTestDatabase();
			try {
				const count = prefix === 'mixed' ? 1000 : 400;
				const rows = Array.from({ length: count + 1 }, (_, index) => ({
					id: kgTestNodeId(index + 1),
					dataResolved: {
						name: index === count ? 'valid predicate' : prefix === 'NBSP' ? '\u00a0' :
							prefix === 'conflict' ? 'taken' : [' ', '\t', '\u00a0', 'taken'][index % 4],
					},
				}));
				await insertKgTestNodes(kg.connection.db, rows);
				await kg.connection.db.insert(predicates).values(rows.map(({ id }) => ({ id, label: id, slug: id })));
				if (prefix !== 'NBSP') {
					await kg.connection.db.insert(predicates).values({ id: 'manual', label: 'Manual', slug: 'taken-0000000000000000' });
				}
				const cursor = { afterId: null as string | null, throughId: null as string | null };
				let refined = 0;
				for (let call = 0; call < Math.ceil((count + 1) / 200); call += 1) {
					const result = await runPredicateRefinementStep({
						db: kg.connection.db, database, logger, ...{ cursor },
					});
					refined += result.refined;
				}
				const row = await kg.connection.client`SELECT label, slug FROM kg.predicates WHERE id=${kgTestNodeId(count + 1)}`;
				expect(row[0]).toEqual({ label: 'valid predicate', slug: 'valid-predicate-0000000000000000' });
				expect(refined).toBe(1);
			} finally {
				await kg.drop();
			}
		});
	}
});
