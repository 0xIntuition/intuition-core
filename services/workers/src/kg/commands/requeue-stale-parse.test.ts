import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import {
	type KgActionDb,
	KgActionError,
	type StaleParseRow,
	type StaleParseSelection,
} from '@0xintuition/database-kg/actions';
import { PARSE_RESULT_REVISION } from '../../core/parse';
import { rawIpfsBlock } from '../ipfs-resolve/testing';
import {
	parseRequeueStaleParseOptions,
	type RequeueStaleParseActions,
	type RequeueStaleParseReport,
	runRequeueStaleParse,
	runRequeueStaleParseCommand,
	STALE_PARSE_REQUEUE_REASON,
	waitOrAbort,
} from './requeue-stale-parse';

const N = PARSE_RESULT_REVISION;
const id = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const db = {} as KgActionDb;
const cid = (name: string) => rawIpfsBlock({ name }).cid;

type FakeNode = {
	id: string;
	parseStatus: 'pending' | 'processing' | 'completed' | 'failed' | 'skipped';
	/** Parse result revision; undefined = no revision (1) or no parse result. */
	revision?: number;
	kind?: string;
	data: string;
	leased?: boolean;
	failWith?: Error;
};

function liveLeaseRefusal(nodeId: string) {
	return new KgActionError(
		'INVALID_INPUT',
		`Cannot requeue node ${nodeId}: stage parse (or a downstream stage) is currently being processed with a valid lease. Pass force: true to override.`
	);
}

/** The three actions over an in-memory node table, with the SQL's selection rules. */
function fakeKg(seed: FakeNode[]) {
	const nodes = new Map(seed.map((node) => [node.id, { ...node }]));
	const calls: { action: string; input: Record<string, unknown> }[] = [];
	const matches = (node: FakeNode, selection: StaleParseSelection): StaleParseRow | undefined => {
		if ((node.revision ?? 1) >= selection.revision) return undefined;
		if (selection.dataPrefix && !node.data.startsWith(selection.dataPrefix)) return undefined;
		if (node.parseStatus === 'completed' && node.kind && selection.kinds.includes(node.kind)) {
			return { id: node.id, part: 'completed', kind: node.kind, data: node.data };
		}
		if (
			(node.parseStatus === 'failed' || node.parseStatus === 'skipped') &&
			selection.kinds.includes('ipfs') &&
			node.data.startsWith('ipfs://')
		) {
			return { id: node.id, part: 'recovery', kind: null, data: node.data };
		}
		return undefined;
	};
	const sorted = () => [...nodes.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
	const actions: RequeueStaleParseActions = {
		async listStaleParseRows(_db, input) {
			calls.push({ action: 'list', input: { ...input } });
			return sorted()
				.filter((node) => input.after == null || node.id > input.after)
				.map((node) => matches(node, input))
				.filter((row): row is StaleParseRow => row !== undefined)
				.slice(0, input.limit);
		},
		async rereadStaleParseRows(_db, input) {
			calls.push({ action: 'reread', input: { ...input, ids: [...input.ids] } });
			return sorted()
				.filter((node) => input.ids.includes(node.id))
				.map((node) => matches(node, input))
				.filter((row): row is StaleParseRow => row !== undefined);
		},
		async requeueNodeProcessingStage(_db, input) {
			calls.push({ action: 'requeue', input: { ...input } });
			const node = nodes.get(input.nodeId)!;
			if (node.failWith) throw node.failWith;
			if (node.leased && !input.force) throw liveLeaseRefusal(input.nodeId);
			Object.assign(node, {
				parseStatus: 'pending',
				revision: undefined,
				kind: undefined,
				leased: false,
			});
			return {} as Awaited<ReturnType<RequeueStaleParseActions['requeueNodeProcessingStage']>>;
		},
	};
	return {
		actions,
		nodes,
		calls,
		requeueCalls: () => calls.filter((call) => call.action === 'requeue').map((call) => call.input),
	};
}

/** A wait the test releases by hand; records each call. */
function heldWait() {
	const waits: { ms: number; release: () => void }[] = [];
	let notify: (() => void) | undefined;
	const wait = (ms: number, signal: AbortSignal) =>
		new Promise<void>((resolve) => {
			const release = () => resolve();
			signal.addEventListener('abort', release, { once: true });
			waits.push({ ms, release });
			notify?.();
		});
	const nextWait = async (count: number) => {
		while (waits.length < count) {
			await new Promise<void>((resolve) => {
				notify = resolve;
			});
		}
		return waits[count - 1]!;
	};
	return { wait, waits, nextWait };
}

function run(
	kg: ReturnType<typeof fakeKg>,
	args: string[],
	extra: Partial<{ wait: ReturnType<typeof heldWait>['wait']; signal: AbortSignal }> = {}
) {
	const lines: string[] = [];
	const promise = runRequeueStaleParse(db, args, {
		reconcileIntervalMs: 10_000,
		signal: extra.signal ?? new AbortController().signal,
		actions: kg.actions,
		wait: extra.wait ?? (async () => {}),
		write: (line) => lines.push(line),
	});
	return { promise, lines };
}

describe('options', () => {
	test('defaults: kinds ipfs,url,json, limit 100, no prefix, no cursor, dry run', () => {
		expect(parseRequeueStaleParseOptions([])).toEqual({
			kinds: ['ipfs', 'url', 'json'],
			dataPrefix: null,
			limit: 100,
			after: null,
			confirmed: false,
		});
	});

	test('every flag, in both spellings; the cursor is lowercased and the prefix kept literally', () => {
		expect(
			parseRequeueStaleParseOptions([
				'--kinds=ipfs, plain_string,ipfs',
				'--data-prefix=ipfs://',
				'--limit',
				'1000',
				`--after=0x${'AB'.repeat(32)}`,
				'--yes',
			])
		).toEqual({
			kinds: ['ipfs', 'plain_string'],
			dataPrefix: 'ipfs://',
			limit: 1000,
			after: `0x${'ab'.repeat(32)}`,
			confirmed: true,
		});
		expect(parseRequeueStaleParseOptions(['--data-prefix=50%_x']).dataPrefix).toBe('50%_x');
	});

	test.each([
		[['--limit=0'], /--limit must be an integer between 1 and 1000/],
		[['--limit=1001'], /--limit must be an integer between 1 and 1000/],
		[['--limit=1.5'], /--limit must be an integer/],
		[['--limit='], /--limit requires a value/],
		[['--kinds=,'], /--kinds requires at least one kind/],
		[['--kinds=ipfs,urls'], /unknown kind\(s\) urls/],
		[['--after=42'], /--after must be a node id/],
		[['--after'], /--after requires a value/],
		[['--force'], /unknown argument "--force"/],
		[['--statuses=failed'], /unknown argument/],
		[['0x1'], /unknown argument/],
		[['--limit=2', '--limit=3'], /--limit given more than once/],
	])('refuses %p', (args, message) => {
		expect(() => parseRequeueStaleParseOptions(args)).toThrow(message);
	});
});

describe('dry run', () => {
	const ipfsA = cid('a');
	const ipfsB = cid('b');
	const seed: FakeNode[] = [
		{ id: id(1), parseStatus: 'completed', kind: 'ipfs', data: `ipfs://${ipfsA}` },
		{ id: id(2), parseStatus: 'completed', kind: 'url', revision: N, data: 'https://now.example' },
		{
			id: id(3),
			parseStatus: 'completed',
			kind: 'url',
			revision: N - 1,
			data: 'https://a.example',
		},
		{ id: id(4), parseStatus: 'completed', kind: 'plain_string', data: 'caip10:eip155:1:0xabc' },
		{ id: id(5), parseStatus: 'failed', data: `ipfs://${ipfsB}` },
		{ id: id(6), parseStatus: 'failed', data: `ipfs://${ipfsA}/meta.json` },
		{ id: id(7), parseStatus: 'failed', data: 'ipfs://not-a-cid' },
		{ id: id(8), parseStatus: 'skipped', data: `ipfs://${ipfsA}` },
		{ id: id(9), parseStatus: 'failed', data: 'https://failed.example' },
		{ id: id(10), parseStatus: 'completed', kind: 'json', data: '{"a":1}' },
		{ id: id(11), parseStatus: 'pending', data: `ipfs://${ipfsA}` },
	];

	test('lists only stale nodes of the selected kinds and the accepted recovery nodes, and writes nothing', async () => {
		const kg = fakeKg(seed);
		const { promise, lines } = run(kg, []);
		const result = await promise;
		expect(result.exitCode).toBe(0);
		expect(lines).toHaveLength(1);
		const report = JSON.parse(lines[0]!);
		expect(report).toEqual({
			command: 'kg-requeue-stale-parse',
			currentRevision: N,
			kinds: ['ipfs', 'url', 'json'],
			dataPrefix: null,
			after: null,
			selected: 5,
			ids: [id(1), id(3), id(5), id(8), id(10)],
			nextCursor: id(10),
		});
		expect(kg.requeueCalls()).toEqual([]);
		expect(kg.calls.every((call) => call.action === 'list')).toBe(true);
		expect(kg.calls[0]!.input).toMatchObject({ revision: N, kinds: ['ipfs', 'url', 'json'] });
	});

	test('the recovery set follows kinds, prefix and cursor', async () => {
		const ids = async (args: string[]) => {
			const { promise } = run(fakeKg(seed), args);
			return ((await promise).report as { ids: string[] }).ids;
		};
		expect(await ids(['--kinds=url,json'])).toEqual([id(3), id(10)]);
		expect(await ids(['--kinds=plain_string', '--data-prefix=caip10:'])).toEqual([id(4)]);
		expect(await ids(['--kinds=ipfs,plain_string', '--data-prefix=ipfs://'])).toEqual([
			id(1),
			id(5),
			id(8),
		]);
		expect(await ids(['--kinds=ipfs', `--after=${id(5)}`])).toEqual([id(8)]);
	});

	test('a page reads on past refused recovery rows until it holds limit nodes', async () => {
		const kg = fakeKg(seed);
		const { promise } = run(kg, ['--limit=3']);
		const report = (await promise).report as { ids: string[]; nextCursor: string };
		expect(report.ids).toEqual([id(1), id(3), id(5)]);
		expect(report.nextCursor).toBe(id(5));
		// Reads 3 (1, 3, 5) at once; no refused row in it, so one read.
		expect(kg.calls.map((call) => [call.input.after, call.input.limit])).toEqual([[null, 3]]);

		const kg2 = fakeKg(seed);
		const second = await run(kg2, ['--limit=2', `--after=${id(5)}`]).promise;
		// 6 and 7 are refused by the reference check, so the page reads on to 8 and 10.
		expect((second.report as { ids: string[] }).ids).toEqual([id(8), id(10)]);
		expect(kg2.calls.map((call) => [call.input.after, call.input.limit])).toEqual([
			[id(5), 2],
			[id(7), 2],
		]);
	});

	test('an empty page has nextCursor null', async () => {
		const { promise } = run(fakeKg(seed), ['--kinds=isbn']);
		expect((await promise).report).toMatchObject({ selected: 0, ids: [], nextCursor: null });
	});
});

describe('with --yes', () => {
	const stale = (n: number, extra: Partial<FakeNode> = {}): FakeNode => ({
		id: id(n),
		parseStatus: 'completed',
		kind: 'ipfs',
		data: `ipfs://${cid(`n${n}`)}`,
		...extra,
	});

	test('requeues every selected node with cascade and its reason, never with force', async () => {
		const kg = fakeKg([
			stale(1),
			stale(2),
			{ ...stale(3), parseStatus: 'failed', kind: undefined },
		]);
		const { promise, lines } = run(kg, ['--kinds=ipfs', '--yes']);
		const result = await promise;
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(lines[0]!)).toEqual({
			command: 'kg-requeue-stale-parse',
			currentRevision: N,
			kinds: ['ipfs'],
			dataPrefix: null,
			after: null,
			selected: 3,
			requeued: 3,
			noLongerStale: 0,
			leaseRetries: 0,
			waiting: 0,
			nextCursor: id(3),
			resumeCursor: null,
		});
		expect(kg.requeueCalls()).toEqual(
			[1, 2, 3].map((n) => ({
				stage: 'parse',
				nodeId: id(n),
				reason: STALE_PARSE_REQUEUE_REASON,
				cascadeDownstream: true,
			}))
		);
		expect(kg.requeueCalls().every((call) => !('force' in call))).toBe(true);
	});

	test('a leased node waits; each round re-reads it, retries it, and the cursor advances only when it is reset', async () => {
		const kg = fakeKg([stale(1), stale(2, { leased: true }), stale(3)]);
		const held = heldWait();
		const { promise, lines } = run(kg, ['--kinds=ipfs', '--yes'], { wait: held.wait });

		const first = await held.nextWait(1);
		expect(first.ms).toBe(10_000);
		expect(lines).toEqual([]);
		expect(kg.requeueCalls().map((call) => call.nodeId)).toEqual([id(1), id(2), id(3)]);
		expect(kg.nodes.get(id(2))!.parseStatus).toBe('completed');

		first.release(); // still leased: refused again
		const second = await held.nextWait(2);
		kg.nodes.get(id(2))!.leased = false;
		second.release();
		const result = await promise;

		expect(result.exitCode).toBe(0);
		expect(result.report).toMatchObject({
			selected: 3,
			requeued: 3,
			leaseRetries: 2,
			noLongerStale: 0,
			waiting: 0,
			nextCursor: id(3),
			resumeCursor: null,
		});
		expect(
			kg.calls.filter((call) => call.action === 'reread').map((call) => call.input.ids)
		).toEqual([[id(2)], [id(2)]]);
		expect(kg.requeueCalls().map((call) => call.nodeId)).toEqual([
			id(1),
			id(2),
			id(3),
			id(2),
			id(2),
		]);
		expect(kg.requeueCalls().every((call) => !('force' in call))).toBe(true);
	});

	test('a waiting node another process reset is counted noLongerStale and not called again', async () => {
		const kg = fakeKg([stale(1, { leased: true }), stale(2)]);
		const held = heldWait();
		const { promise } = run(kg, ['--kinds=ipfs', '--yes'], { wait: held.wait });
		const first = await held.nextWait(1);
		Object.assign(kg.nodes.get(id(1))!, {
			parseStatus: 'pending',
			revision: undefined,
			leased: false,
		});
		first.release();
		const result = await promise;
		expect(result).toMatchObject({
			exitCode: 0,
			report: {
				selected: 2,
				requeued: 1,
				noLongerStale: 1,
				leaseRetries: 1,
				waiting: 0,
				nextCursor: id(2),
			},
		});
		expect(kg.requeueCalls().map((call) => call.nodeId)).toEqual([id(1), id(2)]);
	});

	test('a waiting node that stays stale but is re-parsed to the current revision is no longer stale', async () => {
		const kg = fakeKg([stale(1, { leased: true })]);
		const held = heldWait();
		const { promise } = run(kg, ['--kinds=ipfs', '--yes'], { wait: held.wait });
		const first = await held.nextWait(1);
		Object.assign(kg.nodes.get(id(1))!, { revision: N, leased: false });
		first.release();
		expect((await promise).report).toMatchObject({ requeued: 0, noLongerStale: 1, waiting: 0 });
	});

	test('shutdown while a node waits: exit 1, no further call, nextCursor null, resumeCursor the --after value', async () => {
		const kg = fakeKg([stale(1), stale(2, { leased: true }), stale(3)]);
		const held = heldWait();
		const controller = new AbortController();
		const after = id(0);
		const { promise, lines } = run(kg, ['--kinds=ipfs', `--after=${after}`, '--yes'], {
			wait: held.wait,
			signal: controller.signal,
		});
		await held.nextWait(1);
		controller.abort();
		const result = await promise;
		expect(result.exitCode).toBe(1);
		expect(JSON.parse(lines[0]!)).toMatchObject({
			after,
			selected: 3,
			requeued: 2,
			noLongerStale: 0,
			leaseRetries: 1,
			waiting: 1,
			nextCursor: null,
			resumeCursor: after,
		});
		expect(kg.requeueCalls()).toHaveLength(3);
		expect(kg.calls.some((call) => call.action === 'reread')).toBe(false);

		// A rerun from that cursor selects the node still stale, and only it.
		const rerun = await run(kg, ['--kinds=ipfs', `--after=${after}`]).promise;
		expect((rerun.report as { ids: string[] }).ids).toEqual([id(2)]);
	});

	test('shutdown before every node is visited: the rest count as waiting and are not called', async () => {
		const kg = fakeKg([stale(1), stale(2), stale(3)]);
		const controller = new AbortController();
		const original = kg.actions.requeueNodeProcessingStage;
		kg.actions.requeueNodeProcessingStage = async (handle, input) => {
			const node = await original(handle, input);
			controller.abort();
			return node;
		};
		const { promise } = run(kg, ['--kinds=ipfs', '--yes'], { signal: controller.signal });
		const result = await promise;
		expect(result).toMatchObject({
			exitCode: 1,
			report: { selected: 3, requeued: 1, waiting: 2, nextCursor: null, resumeCursor: null },
		});
		expect(kg.requeueCalls()).toHaveLength(1);
	});

	test('a shutdown after the last node is handled is a normal end', async () => {
		const kg = fakeKg([stale(1)]);
		const controller = new AbortController();
		const original = kg.actions.requeueNodeProcessingStage;
		kg.actions.requeueNodeProcessingStage = async (handle, input) => {
			const node = await original(handle, input);
			controller.abort();
			return node;
		};
		const result = await run(kg, ['--kinds=ipfs', '--yes'], { signal: controller.signal }).promise;
		expect(result).toMatchObject({ exitCode: 0, report: { requeued: 1, nextCursor: id(1) } });
	});

	test('any error other than a live-lease refusal ends the invocation with that error and no report', async () => {
		const failure = new KgActionError('NOT_FOUND', 'Node not found.');
		const kg = fakeKg([stale(1), stale(2, { failWith: failure }), stale(3)]);
		const { promise, lines } = run(kg, ['--kinds=ipfs', '--yes']);
		await expect(promise).rejects.toBe(failure);
		expect(lines).toEqual([]);
		expect(kg.requeueCalls().map((call) => call.nodeId)).toEqual([id(1), id(2)]);

		const plain = fakeKg([
			stale(1, { failWith: new KgActionError('INVALID_INPUT', 'nodeId must be…') }),
		]);
		await expect(run(plain, ['--kinds=ipfs', '--yes']).promise).rejects.toThrow('nodeId must be');
	});

	test('an empty page ends at once with nextCursor null', async () => {
		const result = await run(fakeKg([]), ['--yes']).promise;
		expect(result).toMatchObject({
			exitCode: 0,
			report: { selected: 0, requeued: 0, waiting: 0, nextCursor: null, resumeCursor: null },
		});
	});
});

describe('process entry', () => {
	test('SIGTERM while a node waits: exit status 1, listeners removed', async () => {
		const kg = fakeKg([
			{ id: id(1), parseStatus: 'completed', kind: 'url', data: 'https://a.example', leased: true },
		]);
		const signals = new EventEmitter();
		const held = heldWait();
		const lines: string[] = [];
		const previous = process.exitCode;
		try {
			const promise = runRequeueStaleParseCommand(db, ['--yes'], {
				config: { reconcileIntervalMs: 2_000 },
				signals: signals as unknown as Pick<typeof process, 'once' | 'off'>,
				actions: kg.actions,
				wait: held.wait,
				write: (line) => lines.push(line),
			});
			const first = await held.nextWait(1);
			expect(first.ms).toBe(2_000);
			expect(signals.listenerCount('SIGTERM')).toBe(1);
			expect(signals.listenerCount('SIGINT')).toBe(1);
			signals.emit('SIGTERM');
			const result = await promise;
			expect(result.exitCode).toBe(1);
			expect(process.exitCode).toBe(1);
			expect((JSON.parse(lines[0]!) as RequeueStaleParseReport).waiting).toBe(1);
			expect(signals.listenerCount('SIGTERM')).toBe(0);
			expect(signals.listenerCount('SIGINT')).toBe(0);
		} finally {
			process.exitCode = previous ?? 0;
		}
	});

	test('a normal end leaves the exit status alone; a bad flag fails before any read', async () => {
		const kg = fakeKg([]);
		const signals = new EventEmitter();
		const previous = process.exitCode;
		try {
			process.exitCode = 0;
			const result = await runRequeueStaleParseCommand(db, ['--yes'], {
				config: { reconcileIntervalMs: 1_000 },
				signals: signals as unknown as Pick<typeof process, 'once' | 'off'>,
				actions: kg.actions,
				write: () => {},
			});
			expect(result.exitCode).toBe(0);
			expect(process.exitCode).toBe(0);
			expect(signals.listenerCount('SIGTERM')).toBe(0);
			const readsBefore = kg.calls.length;
			await expect(
				runRequeueStaleParseCommand(db, ['--limit=0'], {
					config: { reconcileIntervalMs: 1_000 },
					signals: signals as unknown as Pick<typeof process, 'once' | 'off'>,
					actions: kg.actions,
				})
			).rejects.toThrow('--limit');
			expect(kg.calls).toHaveLength(readsBefore);
		} finally {
			process.exitCode = previous ?? 0;
		}
	});
});

describe('waitOrAbort', () => {
	test('settles at once when the signal aborts, and immediately when already aborted', async () => {
		const controller = new AbortController();
		const started = Date.now();
		const pending = waitOrAbort(60_000, controller.signal);
		controller.abort();
		await pending;
		await waitOrAbort(60_000, controller.signal);
		expect(Date.now() - started).toBeLessThan(1_000);
	});

	test('settles after the interval otherwise', async () => {
		const started = Date.now();
		await waitOrAbort(20, new AbortController().signal);
		expect(Date.now() - started).toBeGreaterThanOrEqual(15);
	});
});
