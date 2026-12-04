/**
 * Core-side proof of FR-1 and FR-2 against the installed `@0xintuition/atom-parser`.
 *
 * The upstream package owns its own suite; these tests check, as a consumer,
 * the behavior Core's parse stage relies on. Everything runs offline: the
 * only network peer is a loopback server owned by the test.
 */
import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { decodeIpfsCid } from '@0xintuition/atom-parser/ipfs';
import { parseAtom } from '@0xintuition/atom-parser/parse';
import type {
	IpfsParseResult,
	IpfsResolver,
	IpfsResolverContext,
	IpfsResolverResult,
	ParseOptions,
	ParseResult,
} from '@0xintuition/atom-parser/types';

const BLOCKS = new URL(
	'../../../../tests/fixtures/legacy-mainnet/synthetic/blocks/',
	import.meta.url
);

function fixture(name: string): { cid: string; cidV1?: string; block: Uint8Array } {
	const parsed = JSON.parse(readFileSync(new URL(`${name}.json`, BLOCKS), 'utf8')) as {
		cid: string;
		cidV1?: string;
		blockBase64: string;
	};
	return { ...parsed, block: new Uint8Array(Buffer.from(parsed.blockBase64, 'base64')) };
}

const RAW = fixture('raw');
const DAG_PB = fixture('dag-pb-single-block');
const JSON_LD = new TextEncoder().encode(
	JSON.stringify({ '@context': 'https://schema.org', '@type': 'Thing', name: 'Ada' })
);

function asIpfs(result: ParseResult): IpfsParseResult {
	expect(result.kind).toBe('ipfs');
	return result as IpfsParseResult;
}

/** A loopback "gateway" that fails every request and counts them. */
let gateway: ReturnType<typeof Bun.serve>;
let gatewayRequests: string[] = [];

beforeAll(() => {
	gateway = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request) {
			gatewayRequests.push(new URL(request.url).pathname);
			return new Response('transport refuses every request', { status: 500 });
		},
	});
});

afterAll(() => {
	gateway.stop(true);
});

afterEach(() => {
	gatewayRequests = [];
	jest.useRealTimers();
});

function gatewayOptions(): ParseOptions {
	return {
		ipfsGatewayBaseUrl: `http://127.0.0.1:${gateway.port}`,
		allowHttp: true,
		allowPrivateNetworks: true,
		ipfsRequestTimeoutMs: 2_000,
	};
}

describe('AC-1: a resolver replaces the gateway request', () => {
	test('control: without a resolver the parser does reach the transport', async () => {
		await parseAtom(`ipfs://${RAW.cid}`, gatewayOptions());
		expect(gatewayRequests).toEqual([`/ipfs/${RAW.cid}`]);
	});

	test('a resolved JSON-LD document is analyzed as resolved_ipfs with zero requests', async () => {
		const calls: Array<{ ref: unknown; maxBytes: number }> = [];
		const resolver: IpfsResolver = async (ref, ctx) => {
			calls.push({ ref, maxBytes: ctx.maxBytes });
			return { status: 'resolved', bytes: JSON_LD, contentType: 'application/ld+json' };
		};
		const result = asIpfs(
			await parseAtom(`ipfs://${RAW.cid}`, { ...gatewayOptions(), ipfsResolver: resolver })
		);
		expect(result.structuredDocument?.source).toBe('resolved_ipfs');
		expect(result.structuredDocument?.data).toEqual({
			'@context': 'https://schema.org',
			'@type': 'Thing',
			name: 'Ada',
		});
		expect(result.resolution).toEqual({ status: 'resolved' });
		expect(result.warnings.map((warning) => warning.code)).not.toContain('IPFS_UNRESOLVED');
		expect(calls).toHaveLength(1);
		expect(calls[0]?.ref).toEqual({ cid: RAW.cid, path: undefined });
		expect(gatewayRequests).toEqual([]);
	});

	test('a resolved body without a content type is sniffed as JSON', async () => {
		const result = asIpfs(
			await parseAtom(`ipfs://${RAW.cid}`, {
				...gatewayOptions(),
				ipfsResolver: async () => ({ status: 'resolved', bytes: RAW.block }),
			})
		);
		expect(result.structuredDocument?.source).toBe('resolved_ipfs');
		expect((result.structuredDocument?.data as { name?: unknown }).name).toBe('  Ada  ');
		expect(gatewayRequests).toEqual([]);
	});

	test('the resolver receives the path of a CID with a path', async () => {
		const refs: unknown[] = [];
		await parseAtom(`ipfs://${DAG_PB.cid}/metadata.json`, {
			...gatewayOptions(),
			ipfsResolver: async (ref) => {
				refs.push(ref);
				return { status: 'unresolved', reason: 'path_unsupported' };
			},
		});
		expect(refs).toEqual([{ cid: DAG_PB.cid, path: 'metadata.json' }]);
		expect(gatewayRequests).toEqual([]);
	});

	test('with remoteFetch false the resolver is not called (Core must pass remoteFetch true)', async () => {
		let calls = 0;
		const result = asIpfs(
			await parseAtom(`ipfs://${RAW.cid}`, {
				...gatewayOptions(),
				remoteFetch: false,
				ipfsResolver: async () => {
					calls += 1;
					return { status: 'resolved', bytes: JSON_LD };
				},
			})
		);
		expect(calls).toBe(0);
		expect(result.resolution).toBeUndefined();
		expect(result.structuredDocument).toBeUndefined();
		expect(gatewayRequests).toEqual([]);
	});

	test('without a resolver the result has no resolution field', async () => {
		const result = asIpfs(await parseAtom(`ipfs://${RAW.cid}`, { remoteFetch: false }));
		expect(Object.hasOwn(result, 'resolution')).toBe(false);
	});

	test('a non-IPFS atom never calls the resolver', async () => {
		let calls = 0;
		const result = await parseAtom('has type', {
			ipfsResolver: async () => {
				calls += 1;
				return { status: 'unresolved', reason: 'unused' };
			},
		});
		expect(result.kind).toBe('plain_string');
		expect(calls).toBe(0);
	});
});

describe('AC-2: an unresolved resolver call settles without a document', () => {
	const unresolvedCases: Array<[string, IpfsResolver, string]> = [
		[
			'returns unresolved',
			async () => ({ status: 'unresolved', reason: 'not_cached' }),
			'not_cached',
		],
		[
			'throws synchronously',
			(() => {
				throw new Error('boom');
			}) as unknown as IpfsResolver,
			'resolver_error',
		],
		['rejects', async () => Promise.reject(new Error('database down')), 'resolver_error'],
		[
			'returns a malformed value',
			async () => ({ status: 'resolved' }) as unknown as IpfsResolverResult,
			'resolver_error',
		],
	];

	test.each(unresolvedCases)('a resolver that %s', async (_label, resolver, reason) => {
		const result = asIpfs(
			await parseAtom(`ipfs://${RAW.cid}`, { ...gatewayOptions(), ipfsResolver: resolver })
		);
		expect(result.structuredDocument).toBeUndefined();
		expect(result.resolution).toEqual({ status: 'unresolved', reason });
		expect(result.warnings.map((warning) => warning.code)).toContain('IPFS_UNRESOLVED');
		expect(gatewayRequests).toEqual([]);
	});

	test('more than maxBytes is oversized; exactly maxBytes is analyzed', async () => {
		const maxResponseBytes = JSON_LD.byteLength;
		let seenMaxBytes = 0;
		const over = asIpfs(
			await parseAtom(`ipfs://${RAW.cid}`, {
				...gatewayOptions(),
				maxResponseBytes,
				ipfsResolver: async (_ref, ctx) => {
					seenMaxBytes = ctx.maxBytes;
					return { status: 'resolved', bytes: new Uint8Array([...JSON_LD, 0x20]) };
				},
			})
		);
		expect(seenMaxBytes).toBe(maxResponseBytes);
		expect(over.structuredDocument).toBeUndefined();
		expect(over.resolution).toEqual({ status: 'unresolved', reason: 'oversized' });
		expect(over.warnings.map((warning) => warning.code)).toContain('IPFS_UNRESOLVED');

		const exact = asIpfs(
			await parseAtom(`ipfs://${RAW.cid}`, {
				...gatewayOptions(),
				maxResponseBytes,
				ipfsResolver: async () => ({ status: 'resolved', bytes: JSON_LD }),
			})
		);
		expect(exact.resolution).toEqual({ status: 'resolved' });
		expect(exact.structuredDocument?.source).toBe('resolved_ipfs');
	});

	test('a long resolver reason is bounded', async () => {
		const result = asIpfs(
			await parseAtom(`ipfs://${RAW.cid}`, {
				ipfsResolver: async () => ({ status: 'unresolved', reason: 'x'.repeat(1_000) }),
			})
		);
		expect(result.resolution?.status).toBe('unresolved');
		expect(result.resolution?.reason?.length).toBeLessThanOrEqual(256);
	});
});

describe('AC-2: the resolver deadline', () => {
	type Held = {
		ctx: IpfsResolverContext;
		resolve: (value: IpfsResolverResult) => void;
		reject: (error: unknown) => void;
	};

	async function flushMicrotasks(): Promise<void> {
		for (let index = 0; index < 20; index += 1) {
			await Promise.resolve();
		}
	}

	/** Starts a parse whose resolver never settles on its own and ignores cancellation. */
	function startHeldParse(options: ParseOptions) {
		let held: Held | undefined;
		let settled: IpfsParseResult | undefined;
		let calls = 0;
		const promise = parseAtom(`ipfs://${RAW.cid}`, {
			...options,
			ipfsResolver: (_ref, ctx) => {
				calls += 1;
				return new Promise<IpfsResolverResult>((resolve, reject) => {
					held = { ctx, resolve, reject };
				});
			},
		}).then((result) => {
			settled = result as IpfsParseResult;
			return settled;
		});
		return {
			promise,
			held: () => held as Held,
			settled: () => settled,
			calls: () => calls,
		};
	}

	async function expectDeadline(
		timeoutMs: number,
		options: ParseOptions,
		late: 'resolve' | 'reject'
	) {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on('unhandledRejection', onUnhandled);
		try {
			jest.useFakeTimers();
			const run = startHeldParse(options);
			await flushMicrotasks();
			expect(run.calls()).toBe(1);

			jest.advanceTimersByTime(timeoutMs - 1);
			await flushMicrotasks();
			expect(run.settled()).toBeUndefined();
			expect(run.held().ctx.signal.aborted).toBe(false);

			jest.advanceTimersByTime(1);
			await flushMicrotasks();
			const result = run.settled();
			expect(result).toBeDefined();
			expect(result?.structuredDocument).toBeUndefined();
			expect(result?.resolution).toEqual({ status: 'unresolved', reason: 'resolver_error' });
			expect(result?.warnings.map((warning) => warning.code)).toContain('IPFS_UNRESOLVED');
			expect(run.held().ctx.signal.aborted).toBe(true);

			const before = JSON.stringify(result);
			if (late === 'resolve') {
				run.held().resolve({ status: 'resolved', bytes: JSON_LD });
			} else {
				run.held().reject(new Error('late failure'));
			}
			await flushMicrotasks();
			jest.useRealTimers();
			await new Promise((resolve) => setTimeout(resolve, 10));

			expect(JSON.stringify(result)).toBe(before);
			expect(await run.promise).toBe(result as IpfsParseResult);
			expect(run.calls()).toBe(1);
			expect(unhandled).toEqual([]);
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
	}

	test('ipfsRequestTimeoutMs 1000: pending at 999 ms, settled at 1000 ms; a late document changes nothing', async () => {
		await expectDeadline(1_000, { ipfsRequestTimeoutMs: 1_000 }, 'resolve');
	});

	test('ipfsRequestTimeoutMs 1000: a late rejection changes nothing and is not unhandled', async () => {
		await expectDeadline(1_000, { ipfsRequestTimeoutMs: 1_000 }, 'reject');
	});

	test('option unset: the deadline is 8000 ms', async () => {
		await expectDeadline(8_000, {}, 'resolve');
	});

	test('the deadline Core configures (15000 ms) is the one applied', async () => {
		await expectDeadline(15_000, { ipfsRequestTimeoutMs: 15_000 }, 'reject');
	});
});

describe('AC-3: decodeIpfsCid', () => {
	test.each([
		['bafkrei… (raw)', RAW.cid, 0x55, 1],
		['Qm… (dag-pb)', DAG_PB.cid, 0x70, 0],
		['bafy… (dag-pb)', DAG_PB.cidV1 as string, 0x70, 1],
	])('%s decodes with its codec and the parser’s CID', async (_label, cid, codec, version) => {
		expect(cid.slice(0, 2)).toBe(version === 0 ? 'Qm' : 'ba');
		const decoded = decodeIpfsCid(cid);
		expect(decoded?.codec).toBe(codec);
		expect(decoded?.version).toBe(version as 0 | 1);
		expect(decoded?.hashCode).toBe(0x12);
		expect(decoded?.digest.byteLength).toBe(32);
		const parsed = asIpfs(await parseAtom(`ipfs://${cid}`, { remoteFetch: false }));
		expect(decoded?.canonical).toBe(parsed.cid);
	});

	test('a malformed string decodes to undefined', () => {
		expect(decodeIpfsCid('not-a-cid')).toBeUndefined();
		expect(decodeIpfsCid('')).toBeUndefined();
		expect(decodeIpfsCid(`ipfs://${RAW.cid}`)).toBeUndefined();
	});
});
