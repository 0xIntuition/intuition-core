import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { IpfsResolverContext } from '@0xintuition/atom-parser/types';
import { checkIpfsReference, type IpfsReferenceCheck } from '../../core/ipfs-verify';
import { classifyWorkerError } from '../../shared/errors';
import {
	createIpfsCacheLookup,
	type IpfsCacheOutcome,
	IpfsCacheReadTimeoutError,
	type IpfsCacheRow,
	ipfsCacheMetricResult,
	resolveIpfsParseStatus,
} from './ipfs-cache-resolver';

const BLOCKS = new URL(
	'../../../../../tests/fixtures/legacy-mainnet/synthetic/blocks/',
	import.meta.url
);

type BlockFixture = { cid: string; cidV1?: string; blockBase64: string; documentBase64?: string };

function fixture(name: string) {
	const json = JSON.parse(readFileSync(new URL(`${name}.json`, BLOCKS), 'utf8')) as BlockFixture;
	return {
		cid: json.cid,
		block: new Uint8Array(Buffer.from(json.blockBase64, 'base64')),
		document: json.documentBase64
			? new Uint8Array(Buffer.from(json.documentBase64, 'base64'))
			: undefined,
	};
}

function reference(data: string): IpfsReferenceCheck {
	const checked = checkIpfsReference(data);
	if (!checked) {
		throw new Error(`not an IPFS reference: ${data}`);
	}
	return checked;
}

function context(signal = new AbortController().signal): IpfsResolverContext {
	return { signal, maxBytes: 1_048_576 };
}

function recordingReader(row: IpfsCacheRow | null) {
	const reads: string[] = [];
	return {
		reads,
		readRow: async (cid: string) => {
			reads.push(cid);
			return row;
		},
	};
}

const raw = fixture('raw');
const RAW_DATA = `ipfs://${raw.cid}`;

describe('createIpfsCacheLookup: row states (FR-7, FR-8)', () => {
	test('a resolved row whose block verifies returns the extracted document', async () => {
		const reader = recordingReader({ status: 'resolved', block: raw.block, lastOutcome: null });
		const lookup = createIpfsCacheLookup({
			reference: reference(RAW_DATA),
			...reader,
			timeoutMs: 1_000,
		});

		const result = await lookup.resolver({ cid: raw.cid, path: undefined }, context());

		expect(result).toEqual({ status: 'resolved', bytes: raw.document as Uint8Array });
		expect(lookup.outcome()).toEqual({ state: 'hit' });
		expect(reader.reads).toEqual([raw.cid]);
	});

	test('a single-block dag-pb row returns the file bytes, not the block', async () => {
		const pb = fixture('dag-pb-single-block');
		const lookup = createIpfsCacheLookup({
			reference: reference(`ipfs://${pb.cid}`),
			...recordingReader({ status: 'resolved', block: pb.block, lastOutcome: null }),
			timeoutMs: 1_000,
		});

		const result = await lookup.resolver({ cid: pb.cid, path: undefined }, context());

		expect(result.status).toBe('resolved');
		expect(
			result.status === 'resolved' &&
				Buffer.from(result.bytes).equals(Buffer.from(pb.document as Uint8Array))
		).toBe(true);
		expect(Buffer.from(pb.block).equals(Buffer.from(pb.document as Uint8Array))).toBe(false);
	});

	test('a verified dag-pb node with links is unsupported_dag and a hit (AC-14)', async () => {
		const linked = fixture('dag-pb-with-links');
		const lookup = createIpfsCacheLookup({
			reference: reference(`ipfs://${linked.cid}`),
			...recordingReader({ status: 'resolved', block: linked.block, lastOutcome: null }),
			timeoutMs: 1_000,
		});

		expect(await lookup.resolver({ cid: linked.cid, path: undefined }, context())).toEqual({
			status: 'unresolved',
			reason: 'unsupported_dag',
		});
		expect(lookup.outcome()).toEqual({ state: 'unsupported_dag' });
		expect(ipfsCacheMetricResult(lookup.outcome())).toBe('hit');
	});

	test('a resolved row whose block was altered is corrupt (AC-10)', async () => {
		const flipped = fixture('flipped-byte');
		const lookup = createIpfsCacheLookup({
			reference: reference(`ipfs://${flipped.cid}`),
			...recordingReader({ status: 'resolved', block: flipped.block, lastOutcome: null }),
			timeoutMs: 1_000,
		});

		expect(await lookup.resolver({ cid: flipped.cid, path: undefined }, context())).toEqual({
			status: 'unresolved',
			reason: 'cache_corrupt',
		});
		expect(lookup.outcome()).toEqual({ state: 'corrupt' });
	});

	test('a resolved row without a block is treated as corrupt', async () => {
		const lookup = createIpfsCacheLookup({
			reference: reference(RAW_DATA),
			...recordingReader({ status: 'resolved', block: null, lastOutcome: null }),
			timeoutMs: 1_000,
		});
		await lookup.resolver({ cid: raw.cid, path: undefined }, context());
		expect(lookup.outcome()).toEqual({ state: 'corrupt' });
	});

	test('pending, unavailable and absent rows are unresolved', async () => {
		const cases: [IpfsCacheRow | null, IpfsCacheOutcome][] = [
			[{ status: 'pending', block: null, lastOutcome: null }, { state: 'pending' }],
			[
				{ status: 'unavailable', block: null, lastOutcome: 'not_found' },
				{ state: 'unavailable', reason: 'not_found' },
			],
			[
				{ status: 'unavailable', block: null, lastOutcome: null },
				{ state: 'unavailable', reason: undefined },
			],
			[null, { state: 'absent' }],
		];
		for (const [row, expected] of cases) {
			const lookup = createIpfsCacheLookup({
				reference: reference(RAW_DATA),
				...recordingReader(row),
				timeoutMs: 1_000,
			});
			const result = await lookup.resolver({ cid: raw.cid, path: undefined }, context());
			expect(result.status).toBe('unresolved');
			expect(lookup.outcome()).toEqual(expected);
			expect(ipfsCacheMetricResult(lookup.outcome())).toBe('miss');
		}
	});

	test('the row is read by the canonical CID, not the spelling the parser passes', async () => {
		const reader = recordingReader(null);
		const lookup = createIpfsCacheLookup({
			reference: reference('ipfs://zb2rhn6v5FDjCkSs8Dh6fjFb5Xks4WtuQcKfuZa7g7ybzCs6A'),
			...reader,
			timeoutMs: 1_000,
		});
		await lookup.resolver(
			{ cid: 'zb2rhn6v5FDjCkSs8Dh6fjFb5Xks4WtuQcKfuZa7g7ybzCs6A', path: undefined },
			context()
		);
		expect(reader.reads).toEqual([raw.cid]);
	});
});

describe('createIpfsCacheLookup: no read', () => {
	test.each([
		['ipfs://QmNtjqp78QMuYRdMitb2yzfPfopSLEPThzrLPKpMC3MXsD/metadata.json', 'path_unsupported'],
		['ipfs://bafkqablimvwgy3y', 'unverifiable_hash'],
		['ipfs://bafyreihfwinsxu54eivvwqnrx4ux37tv5eeqawdxu7gjclla22zyeyo5xm', 'unsupported_codec'],
	])('a rejected reference (%s) never reads the cache', async (data, reason) => {
		const reader = recordingReader({ status: 'resolved', block: raw.block, lastOutcome: null });
		const lookup = createIpfsCacheLookup({
			reference: reference(data),
			...reader,
			timeoutMs: 1_000,
		});

		expect(await lookup.resolver({ cid: 'x', path: undefined }, context())).toEqual({
			status: 'unresolved',
			reason,
		});
		expect(reader.reads).toEqual([]);
		expect(lookup.outcome()).toEqual({ state: 'rejected' });
		expect(ipfsCacheMetricResult(lookup.outcome())).toBeUndefined();
	});

	test('without a reference the resolver refuses without reading', async () => {
		const reader = recordingReader(null);
		const lookup = createIpfsCacheLookup({ reference: undefined, ...reader, timeoutMs: 1_000 });
		expect((await lookup.resolver({ cid: raw.cid, path: undefined }, context())).status).toBe(
			'unresolved'
		);
		expect(reader.reads).toEqual([]);
		expect(lookup.outcome()).toEqual({ state: 'not_called' });
	});

	test('a second call reads nothing more', async () => {
		const reader = recordingReader(null);
		const lookup = createIpfsCacheLookup({
			reference: reference(RAW_DATA),
			...reader,
			timeoutMs: 1_000,
		});
		await lookup.resolver({ cid: raw.cid, path: undefined }, context());
		await lookup.resolver({ cid: raw.cid, path: undefined }, context());
		expect(reader.reads).toEqual([raw.cid]);
		expect(lookup.outcome()).toEqual({ state: 'absent' });
	});
});

describe('createIpfsCacheLookup: database errors and the deadline (FR-7)', () => {
	test('a read that raises is failed with that error', async () => {
		const failure = new Error('connection terminated');
		const lookup = createIpfsCacheLookup({
			reference: reference(RAW_DATA),
			readRow: async () => {
				throw failure;
			},
			timeoutMs: 1_000,
		});
		expect((await lookup.resolver({ cid: raw.cid, path: undefined }, context())).status).toBe(
			'unresolved'
		);
		expect(lookup.outcome()).toEqual({ state: 'failed', error: failure });
		expect(() => resolveIpfsParseStatus(reference(RAW_DATA), lookup.outcome())).toThrow(failure);
	});

	test('an abort before the read settles is a database timeout, and the late row is ignored', async () => {
		let settle: (row: IpfsCacheRow | null) => void = () => {};
		const held = new Promise<IpfsCacheRow | null>((resolve) => {
			settle = resolve;
		});
		const controller = new AbortController();
		const lookup = createIpfsCacheLookup({
			reference: reference(RAW_DATA),
			readRow: () => held,
			timeoutMs: 250,
		});

		const pending = lookup.resolver({ cid: raw.cid, path: undefined }, context(controller.signal));
		expect(lookup.outcome()).toEqual({ state: 'not_called' });
		controller.abort();

		// Recorded synchronously by the abort, before the parser returns.
		const outcome = lookup.outcome();
		expect(outcome.state).toBe('failed');
		const error = outcome.state === 'failed' ? outcome.error : undefined;
		expect(error).toBeInstanceOf(IpfsCacheReadTimeoutError);
		expect((error as IpfsCacheReadTimeoutError).message).toBe(
			'IPFS cache read timed out after 250 ms.'
		);
		expect(classifyWorkerError(error).class).toBe('circuitProtected');

		const flipped = fixture('flipped-byte');
		settle({ status: 'resolved', block: flipped.block, lastOutcome: null });
		expect(await pending).toEqual({ status: 'unresolved', reason: 'cache_read_timeout' });
		expect(lookup.outcome()).toBe(outcome);
	});

	test('a late rejection after the abort leaves the timeout in place', async () => {
		let fail: (error: Error) => void = () => {};
		const held = new Promise<IpfsCacheRow | null>((_resolve, reject) => {
			fail = reject;
		});
		const controller = new AbortController();
		const lookup = createIpfsCacheLookup({
			reference: reference(RAW_DATA),
			readRow: () => held,
			timeoutMs: 250,
		});
		const pending = lookup.resolver({ cid: raw.cid, path: undefined }, context(controller.signal));
		controller.abort();
		fail(new Error('late'));
		await pending;
		const outcome = lookup.outcome();
		expect(outcome.state === 'failed' && outcome.error).toBeInstanceOf(IpfsCacheReadTimeoutError);
	});

	test('an already aborted signal reads nothing', async () => {
		const reader = recordingReader(null);
		const controller = new AbortController();
		controller.abort();
		const lookup = createIpfsCacheLookup({
			reference: reference(RAW_DATA),
			...reader,
			timeoutMs: 5,
		});
		await lookup.resolver({ cid: raw.cid, path: undefined }, context(controller.signal));
		expect(reader.reads).toEqual([]);
		expect(lookup.outcome().state).toBe('failed');
	});
});

describe('resolveIpfsParseStatus (the FR-8 table)', () => {
	const accepted = reference(RAW_DATA);

	test('maps each outcome to its status and cache write', () => {
		expect(resolveIpfsParseStatus(accepted, { state: 'hit' })).toEqual({
			ipfs: { cid: raw.cid, status: 'resolved' },
			write: { kind: 'none' },
		});
		expect(resolveIpfsParseStatus(accepted, { state: 'unsupported_dag' })).toEqual({
			ipfs: { cid: raw.cid, status: 'rejected', reason: 'unsupported_dag' },
			write: { kind: 'none' },
		});
		expect(resolveIpfsParseStatus(accepted, { state: 'corrupt' })).toEqual({
			ipfs: { cid: raw.cid, status: 'pending' },
			write: { kind: 'reset_corrupt', cid: raw.cid },
		});
		expect(
			resolveIpfsParseStatus(accepted, { state: 'unavailable', reason: 'hash_mismatch' })
		).toEqual({
			ipfs: { cid: raw.cid, status: 'unavailable', reason: 'hash_mismatch' },
			write: { kind: 'none' },
		});
		expect(resolveIpfsParseStatus(accepted, { state: 'unavailable', reason: undefined })).toEqual({
			ipfs: { cid: raw.cid, status: 'unavailable' },
			write: { kind: 'none' },
		});
		expect(resolveIpfsParseStatus(accepted, { state: 'pending' })).toEqual({
			ipfs: { cid: raw.cid, status: 'pending' },
			write: { kind: 'none' },
		});
		expect(resolveIpfsParseStatus(accepted, { state: 'absent' })).toEqual({
			ipfs: { cid: raw.cid, status: 'pending' },
			write: { kind: 'insert_pending', cid: raw.cid, codec: 'raw' },
		});
	});

	test('a rejected reference is rejected whatever the outcome, with no write', () => {
		const rejected = reference('ipfs://bafkqablimvwgy3y');
		expect(resolveIpfsParseStatus(rejected, { state: 'rejected' })).toEqual({
			ipfs: { cid: 'bafkqablimvwgy3y', status: 'rejected', reason: 'unverifiable_hash' },
			write: { kind: 'none' },
		});
	});

	test('an accepted reference the parser never resolved is an error', () => {
		expect(() => resolveIpfsParseStatus(accepted, { state: 'not_called' })).toThrow(
			'The IPFS cache was not read'
		);
	});

	test('the metric result for each outcome', () => {
		expect(ipfsCacheMetricResult({ state: 'corrupt' })).toBe('corrupt');
		expect(ipfsCacheMetricResult({ state: 'failed', error: new Error('x') })).toBeUndefined();
		expect(ipfsCacheMetricResult({ state: 'not_called' })).toBeUndefined();
	});
});
