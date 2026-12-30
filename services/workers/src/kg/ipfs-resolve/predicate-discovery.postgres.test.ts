import { describe, expect, test } from 'bun:test';
import { predicates } from '@0xintuition/database-kg/schema';
import {
	createKgTestDatabase,
	insertKgTestNodes,
	kgTestNodeId,
	kgTestServerUrl,
} from '../../shared/kg-test-db';
import type { Logger } from '../../shared/logger';
import { runPredicateRefinementStep } from './predicate-step';

const describeWithKg = kgTestServerUrl() ? describe : describe.skip;
const logger: Logger = {
	info() {},
	warn() {},
	error() {},
	debug() {},
	child() {
		return this;
	},
};
const database = { execute: async <T>(run: () => Promise<T>) => run() };

describeWithKg('AC-32 prompt predicate discovery', () => {
	for (const mode of ['tail201', 'tail311', 'tailV1', 'behind', 'newname']) {
		test(`${mode}: first tick refines a sparse named predicate regardless of raw position`, async () => {
			const kg = await createKgTestDatabase();
			try {
				const size = mode === 'tail201' ? 201 : 311;
				const target = mode === 'behind' || mode === 'newname' ? 1 : size;
				await insertKgTestNodes(
					kg.connection.db,
					Array.from({ length: size }, (_, i) => ({
						id: kgTestNodeId(i + 1),
						rawType: mode === 'tailV1' ? 'ipfs_uri' : 'json',
						dataResolved: i + 1 === target && mode !== 'newname' ? { name: 'has type' } : {},
					}))
				);
				await kg.connection.db.insert(predicates).values(
					Array.from({ length: size }, (_, i) => i + 1)
						.filter((i) => i !== target || mode === 'newname')
						.map((i) => ({ id: kgTestNodeId(i), label: kgTestNodeId(i), slug: kgTestNodeId(i) }))
				);
				const cursor = { afterId: null as string | null, throughId: null as string | null };
				const tick = () =>
					runPredicateRefinementStep({ db: kg.connection.db, database, logger, cursor });
				if (mode === 'behind' || mode === 'newname') await tick();
				if (mode === 'newname') {
					await kg.connection
						.client`UPDATE kg.nodes SET data_resolved='{"name":"has type"}' WHERE id=${kgTestNodeId(target)}`;
				} else {
					const id = kgTestNodeId(target);
					await kg.connection.db.insert(predicates).values({ id, label: id, slug: id });
				}
				const result = await tick();
				expect(result.refined).toBe(1);
				expect(
					(
						await kg.connection
							.client`SELECT label,slug FROM kg.predicates WHERE id=${kgTestNodeId(target)}`
					)[0]
				).toEqual({ label: 'has type', slug: 'has-type-0000000000000000' });
				const stored = await kg.connection
					.client`SELECT * FROM kg.predicates WHERE id=${kgTestNodeId(target)}`;
				// A fresh process/cursor must discover sparse work and safely replay refined rows.
				expect(
					(
						await runPredicateRefinementStep({
							db: kg.connection.db,
							database,
							logger,
							cursor: { afterId: null, throughId: null },
						})
					).refined
				).toBe(0);
				expect(
					await kg.connection.client`SELECT * FROM kg.predicates WHERE id=${kgTestNodeId(target)}`
				).toEqual(stored);
			} finally {
				await kg.drop();
			}
		});
	}
});

describeWithKg('eligible selector recovery on PostgreSQL', () => {
	test('repeated deadline fallback passes mixed refusal/conflict pages with its own progress', async () => {
		const kg = await createKgTestDatabase();
		try {
			const { KG_IPFS_RESOLVE_ACTIONS } = await import('./actions');
			const names = Array.from({ length: 601 }, (_, i) =>
				i === 600 ? 'valid' : i < 300 ? [' ', '\t', '\u00a0'][i % 3] : 'taken'
			);
			await insertKgTestNodes(
				kg.connection.db,
				names.map((name, i) => ({ id: kgTestNodeId(i + 1), dataResolved: { name } }))
			);
			await kg.connection.db.insert(predicates).values(
				names.map((_, i) => ({
					id: kgTestNodeId(i + 1),
					label: kgTestNodeId(i + 1),
					slug: kgTestNodeId(i + 1),
				}))
			);
			await kg.connection.db
				.insert(predicates)
				.values({ id: 'manual', label: 'Manual', slug: 'taken-0000000000000000' });
			const actions = {
				...KG_IPFS_RESOLVE_ACTIONS,
				listPredicateRefinementCandidates: async () => {
					throw Object.assign(new Error('canceling statement due to statement timeout'), {
						code: '57014',
					});
				},
			};
			const cursor = {
				afterId: '0xffff',
				throughId: null as string | null,
				fallbackAfterId: null as string | null,
			};
			const results = [];
			for (let call = 0; call < 4; call += 1)
				results.push(
					await runPredicateRefinementStep({
						db: kg.connection.db,
						database,
						logger,
						cursor,
						actions,
						now: () => 0,
					})
				);
			expect(results.map((r) => r.fallbackScanned)).toEqual([200, 200, 200, 2]);
			expect(results.reduce((sum, r) => sum + r.refused, 0)).toBe(300);
			expect(results.reduce((sum, r) => sum + r.slugConflicts, 0)).toBe(300);
			expect(results.reduce((sum, r) => sum + r.refined, 0)).toBe(1);
			expect(cursor).toEqual({ afterId: '0xffff', throughId: null, fallbackAfterId: null });
			expect(
				(
					await kg.connection.client`SELECT label FROM kg.predicates WHERE id=${kgTestNodeId(601)}`
				)[0]?.label
			).toBe('valid');
		} finally {
			await kg.drop();
		}
	});

	test('a delayed sole connection still handles available rows, on two successive pool waits', async () => {
		const kg = await createKgTestDatabase();
		try {
			const conn = kg.connect({ max: 1 });
			const cursor = { afterId: null as string | null, throughId: null as string | null };
			let clock = 0;
			for (let run = 1; run <= 2; run += 1) {
				const id = kgTestNodeId(run);
				await insertKgTestNodes(kg.connection.db, [
					{ id, dataResolved: { name: `available ${run}` } },
				]);
				await kg.connection.db.insert(predicates).values({ id, label: id, slug: id });
				let pending: ReturnType<typeof runPredicateRefinementStep> | undefined;
				await conn.client.begin(async (tx) => {
					await tx`SELECT 1`;
					pending = runPredicateRefinementStep({
						db: conn.db,
						database,
						logger,
						cursor,
						now: () => clock,
					});
					await Promise.resolve();
					clock += 2000;
				});
				expect(await pending).toMatchObject({ refined: 1, yielded: false });
				expect(
					(await kg.connection.client`SELECT label FROM kg.predicates WHERE id=${id}`)[0]?.label
				).toBe(`available ${run}`);
			}
		} finally {
			await kg.drop();
		}
	});
});

describeWithKg('selector whitespace and cancellation contracts', () => {
	test('eligible SQL agrees with ECMAScript whitespace without stripping other Unicode', async () => {
		const kg = await createKgTestDatabase();
		try {
			const { listPredicateRefinementCandidates } = await import(
				'@0xintuition/database-kg/actions'
			);
			const blanks = [
				'\t',
				'\n',
				'\v',
				'\f',
				'\r',
				' ',
				'\u00a0',
				'\u1680',
				'\u2000',
				'\u2001',
				'\u2002',
				'\u2003',
				'\u2004',
				'\u2005',
				'\u2006',
				'\u2007',
				'\u2008',
				'\u2009',
				'\u200a',
				'\u2028',
				'\u2029',
				'\u202f',
				'\u205f',
				'\u3000',
				'\ufeff',
			];
			const names = [
				...blanks.map((v) => v + v),
				' \tÉcole 東京\u00a0',
				'\u0085',
				'\u180e',
				'\u200b',
			];
			await insertKgTestNodes(
				kg.connection.db,
				names.map((name, i) => ({ id: kgTestNodeId(i + 1), dataResolved: { name } }))
			);
			await kg.connection.db.insert(predicates).values(
				names.map((_, i) => ({
					id: kgTestNodeId(i + 1),
					label: kgTestNodeId(i + 1),
					slug: kgTestNodeId(i + 1),
				}))
			);
			expect(
				(await listPredicateRefinementCandidates(kg.connection.db)).map((row) => row.name)
			).toEqual(['École 東京', '\u0085', '\u180e', '\u200b']);
		} finally {
			await kg.drop();
		}
	});

	test('real caller cancellation escapes the timed selector without advancing either cursor', async () => {
		const kg = await createKgTestDatabase();
		let release = () => {};
		let holder: Promise<unknown> | undefined;
		try {
			const id = kgTestNodeId(1);
			await insertKgTestNodes(kg.connection.db, [{ id, dataResolved: { name: 'valid' } }]);
			await kg.connection.db.insert(predicates).values({ id, label: id, slug: id });
			const conn = kg.connect({ max: 1 });
			const [backend] = await conn.client<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
			if (!backend) throw new Error('Missing owned backend pid.');
			const { pid } = backend;
			let ready = () => {};
			const locked = new Promise<void>((resolve) => {
				ready = resolve;
			});
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			holder = kg.connect({ max: 1 }).client.begin(async (tx) => {
				await tx`LOCK TABLE kg.predicates IN ACCESS EXCLUSIVE MODE`;
				ready();
				await gate;
			});
			await locked;
			const cursor = { afterId: null, throughId: null };
			const { KG_IPFS_RESOLVE_ACTIONS } = await import('./actions');
			const actions = {
				...KG_IPFS_RESOLVE_ACTIONS,
				listPredicateRefinementCandidates: (
					db: Parameters<typeof KG_IPFS_RESOLVE_ACTIONS.listPredicateRefinementCandidates>[0],
					input: Parameters<typeof KG_IPFS_RESOLVE_ACTIONS.listPredicateRefinementCandidates>[1]
				) =>
					KG_IPFS_RESOLVE_ACTIONS.listPredicateRefinementCandidates(db, {
						...input,
						timeoutMs: 1000,
					}),
			};
			const pending = runPredicateRefinementStep({
				db: conn.db,
				database,
				logger,
				cursor,
				actions,
			}).then(
				(result) => ({ result, error: undefined }),
				(error: unknown) => ({ result: undefined, error })
			);
			let waiting = false;
			for (let poll = 0; poll < 100; poll += 1) {
				const state = await kg.connection
					.client`SELECT wait_event_type FROM pg_stat_activity WHERE pid=${pid}`;
				if (state[0]?.wait_event_type === 'Lock') {
					waiting = true;
					break;
				}
			}
			expect(waiting).toBe(true);
			await kg.connection.client`SELECT pg_cancel_backend(${pid})`;
			const outcome = await pending;
			expect(outcome.error).toBeDefined();
			expect(cursor).toEqual({ afterId: null, throughId: null });
			const causes: { code?: string; message?: string; cause?: unknown }[] = [];
			for (let e: unknown = outcome.error; e; e = (e as { cause?: unknown }).cause)
				causes.push(e as { code?: string; message?: string });
			expect(causes.some((e) => e.code === '57014' && e.message?.includes('user request'))).toBe(
				true
			);
		} finally {
			release();
			await holder;
			await kg.drop();
		}
	});
});

test.if(kgTestServerUrl() !== undefined)(
	'warm eligible cursor discovers both a lower insertion and a lower late promotion in the very next tick',
	async () => {
		const kg = await createKgTestDatabase();
		try {
			await insertKgTestNodes(kg.connection.db, [
				{ id: kgTestNodeId(0), dataResolved: {} },
				{ id: kgTestNodeId(1), dataResolved: { name: 'parsed before insertion' } },
				{ id: kgTestNodeId(2), dataResolved: { name: 'warm cursor' } },
			]);
			await kg.connection.db.insert(predicates).values(
				[0, 2].map((n) => ({
					id: kgTestNodeId(n),
					label: kgTestNodeId(n),
					slug: kgTestNodeId(n),
				}))
			);
			const cursor = { afterId: null as string | null, throughId: null as string | null };
			const input = { db: kg.connection.db, database, logger, cursor };
			expect((await runPredicateRefinementStep(input)).refined).toBe(1);
			expect(cursor.afterId).toBe(kgTestNodeId(2));
			await kg.connection.db
				.insert(predicates)
				.values({ id: kgTestNodeId(1), label: kgTestNodeId(1), slug: kgTestNodeId(1) });
			await kg.connection
				.client`UPDATE kg.nodes SET data_resolved='{"name":"promoted behind cursor"}' WHERE id=${kgTestNodeId(0)}`;
			expect((await runPredicateRefinementStep(input)).refined).toBe(2);
			expect(
				(await kg.connection.client`SELECT label FROM kg.predicates WHERE id=${kgTestNodeId(0)}`)[0]
					?.label
			).toBe('promoted behind cursor');
			expect(
				(await kg.connection.client`SELECT label FROM kg.predicates WHERE id=${kgTestNodeId(1)}`)[0]
					?.label
			).toBe('parsed before insertion');
		} finally {
			await kg.drop();
		}
	}
);

test.if(kgTestServerUrl() !== undefined)(
	'persistent INVALID_INPUT pages rotate past refused ids to a valid predicate',
	async () => {
		const kg = await createKgTestDatabase();
		try {
			const invalid = Array.from({ length: 400 }, (_, i) => `0w${i.toString().padStart(6, '0')}`);
			const valid = kgTestNodeId(1);
			await insertKgTestNodes(
				kg.connection.db,
				[...invalid, valid].map((id) => ({ id, dataResolved: { name: 'valid' } }))
			);
			await kg.connection.db
				.insert(predicates)
				.values([...invalid, valid].map((id) => ({ id, label: id, slug: id })));
			const cursor = { afterId: null as string | null, throughId: null as string | null };
			const results = [];
			for (let i = 0; i < 3; i += 1)
				results.push(
					await runPredicateRefinementStep({
						db: kg.connection.db,
						database,
						logger,
						cursor,
						now: () => 0,
					})
				);
			expect(results.slice(0, 2).map((r) => r.refused)).toEqual([200, 200]);
			expect(results[2]?.refined).toBe(1);
			expect(results.every((r) => r.scanned <= 200)).toBe(true);
			expect(
				(await kg.connection.client`SELECT label FROM kg.predicates WHERE id=${valid}`)[0]?.label
			).toBe('valid');
		} finally {
			await kg.drop();
		}
	}
);

test.if(kgTestServerUrl() !== undefined)(
	'a small empty registry ignores unrelated named nodes and refines a delayed tail name',
	async () => {
		const kg = await createKgTestDatabase();
		try {
			await kg.connection
				.client`INSERT INTO kg.nodes(id,raw_type,data_resolved) SELECT '0x'||lpad(to_hex(i),64,'0'),'json',CASE WHEN i<=60000 THEN '{"name":"unrelated"}'::jsonb ELSE '{}'::jsonb END FROM generate_series(1,60311) i`;
			await kg.connection
				.client`INSERT INTO kg.predicates(id,label,slug) SELECT id,id,id FROM kg.nodes WHERE id>${kgTestNodeId(60000)}`;
			await kg.connection.client`ANALYZE kg.nodes`;
			await kg.connection.client`ANALYZE kg.predicates`;
			const input = {
				db: kg.connection.db,
				database,
				logger,
				cursor: { afterId: null, throughId: null },
			};
			for (let i = 0; i < 3; i += 1)
				expect((await runPredicateRefinementStep(input)).refined).toBe(0);
			await kg.connection
				.client`UPDATE kg.nodes SET data_resolved='{"name":"delayed tail"}' WHERE id=${kgTestNodeId(60311)}`;
			expect((await runPredicateRefinementStep(input)).refined).toBe(1);
			expect(
				(
					await kg.connection
						.client`SELECT label FROM kg.predicates WHERE id=${kgTestNodeId(60311)}`
				)[0]?.label
			).toBe('delayed tail');
		} finally {
			await kg.drop();
		}
	}
);
