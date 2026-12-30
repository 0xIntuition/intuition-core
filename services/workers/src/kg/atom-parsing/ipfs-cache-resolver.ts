import type { IpfsResolver, IpfsResolverResult } from '@0xintuition/atom-parser/types';
import type { IpfsDocumentRow } from '@0xintuition/database-kg/actions';
import {
	type IpfsReferenceCheck,
	type IpfsVerifiableCodec,
	verifyIpfsBlock,
} from '../../core/ipfs-verify';
import type { IpfsParseStatus } from '../../core/parse';

/** The columns of a `kg.ipfs_documents` row the parse stage reads. */
export type IpfsCacheRow = Pick<IpfsDocumentRow, 'status' | 'block' | 'lastOutcome'>;

/**
 * What one atom's cache lookup learned (FR-7, FR-8).
 *
 * - `not_called`: the parser never called the resolver.
 * - `rejected`: the reference check rejected the atom; the cache was not read.
 * - `hit`: a `resolved` row whose block verified and extracted.
 * - `unsupported_dag`: a `resolved` row whose block verified but did not extract.
 * - `corrupt`: a `resolved` row whose block no longer matches its CID.
 * - `unavailable`: the row is `unavailable`; `reason` is its `last_outcome`.
 * - `pending`: the row is `pending`.
 * - `absent`: no row.
 * - `failed`: the read raised, or did not settle before the parser's deadline.
 *   The worker rethrows `error` after `parseAtom` returns and writes nothing.
 */
export type IpfsCacheOutcome =
	| { state: 'not_called' }
	| { state: 'rejected' }
	| { state: 'hit' }
	| { state: 'unsupported_dag' }
	| { state: 'corrupt' }
	| { state: 'unavailable'; reason: string | undefined }
	| { state: 'pending' }
	| { state: 'absent' }
	| { state: 'failed'; error: unknown };

/**
 * A cache read that did not settle before the parser aborted the resolver.
 * `code` is `ETIMEDOUT`, so `classifyWorkerError` treats it as the database
 * timeout it is (`circuitProtected`), the same class a timed-out query gets.
 */
export class IpfsCacheReadTimeoutError extends Error {
	readonly code = 'ETIMEDOUT';

	constructor(readonly timeoutMs: number) {
		super(`IPFS cache read timed out after ${timeoutMs} ms.`);
		this.name = 'IpfsCacheReadTimeoutError';
	}
}

export type IpfsCacheLookup = {
	/** The resolver to pass to `parseAtom` as `ipfsResolver`. */
	resolver: IpfsResolver;
	/** What the resolver learned so far. Read it after `parseAtom` returns. */
	outcome(): IpfsCacheOutcome;
};

/**
 * Builds the parse stage's cache-only `ipfsResolver` for one atom.
 *
 * It never makes a request. For an accepted reference it reads the cache row
 * by the canonical CID (never the parser's spelling of it), verifies a
 * `resolved` row's block with `verifyIpfsBlock` and returns the extracted
 * document. Every other state returns `unresolved`. The resolver writes
 * nothing; the worker applies the corruption reset and the pending insert
 * from `outcome()` in the completion transaction, so a read that settles
 * after the deadline can change nothing: once `ctx.signal` aborts before the
 * read settles, the outcome is `failed` and a late row is ignored.
 *
 * `reference` is the FR-8 reference check of the atom's data; `undefined`
 * (not an IPFS atom) gives a resolver that refuses without reading, so an
 * unexpected call can never reach a gateway or the cache.
 */
export function createIpfsCacheLookup(input: {
	reference: IpfsReferenceCheck | undefined;
	readRow: (cid: string) => Promise<IpfsCacheRow | null>;
	timeoutMs: number;
}): IpfsCacheLookup {
	let outcome: IpfsCacheOutcome = { state: 'not_called' };
	let called = false;

	const resolver: IpfsResolver = async (_ref, ctx): Promise<IpfsResolverResult> => {
		if (called) {
			return unresolved('resolver_already_called');
		}
		called = true;

		const reference = input.reference;
		if (!reference) {
			return unresolved('not_an_ipfs_reference');
		}
		if (reference.status === 'rejected') {
			outcome = { state: 'rejected' };
			return unresolved(reference.reason);
		}
		if (ctx.signal.aborted) {
			outcome = { state: 'failed', error: new IpfsCacheReadTimeoutError(input.timeoutMs) };
			return unresolved('cache_read_timeout');
		}

		let settled = false;
		const onAbort = () => {
			if (!settled) {
				settled = true;
				outcome = { state: 'failed', error: new IpfsCacheReadTimeoutError(input.timeoutMs) };
			}
		};
		ctx.signal.addEventListener('abort', onAbort, { once: true });

		let row: IpfsCacheRow | null;
		try {
			row = await input.readRow(reference.cid);
		} catch (error) {
			if (settled) {
				return unresolved('cache_read_timeout');
			}
			settled = true;
			outcome = { state: 'failed', error };
			return unresolved('cache_read_failed');
		} finally {
			ctx.signal.removeEventListener('abort', onAbort);
		}
		if (settled) {
			// The deadline passed first: the worker does not learn this row.
			return unresolved('cache_read_timeout');
		}
		settled = true;

		const read = readCacheRow(reference.cid, row);
		outcome = read.outcome;
		return read.result;
	};

	return { resolver, outcome: () => outcome };
}

function readCacheRow(
	cid: string,
	row: IpfsCacheRow | null
): { outcome: IpfsCacheOutcome; result: IpfsResolverResult } {
	if (!row) {
		return { outcome: { state: 'absent' }, result: unresolved('not_cached') };
	}
	if (row.status === 'pending') {
		return { outcome: { state: 'pending' }, result: unresolved('pending') };
	}
	if (row.status === 'unavailable') {
		return {
			outcome: { state: 'unavailable', reason: row.lastOutcome ?? undefined },
			result: unresolved('unavailable'),
		};
	}

	// `resolved`: the block is rechecked against the CID on every read.
	const verification = row.block ? verifyIpfsBlock(cid, row.block) : undefined;
	if (!verification?.verified) {
		return { outcome: { state: 'corrupt' }, result: unresolved('cache_corrupt') };
	}
	if (verification.status === 'unsupported_dag') {
		return { outcome: { state: 'unsupported_dag' }, result: unresolved('unsupported_dag') };
	}
	return {
		outcome: { state: 'hit' },
		result: { status: 'resolved', bytes: verification.document },
	};
}

function unresolved(reason: string): IpfsResolverResult {
	return { status: 'unresolved', reason };
}

/** The `atom_workers_ipfs_cache_total` result of a completed cache read, if any. */
export function ipfsCacheMetricResult(
	outcome: IpfsCacheOutcome
): 'hit' | 'miss' | 'corrupt' | undefined {
	switch (outcome.state) {
		case 'hit':
		case 'unsupported_dag':
			return 'hit';
		case 'corrupt':
			return 'corrupt';
		case 'unavailable':
		case 'pending':
		case 'absent':
			return 'miss';
		default:
			return undefined;
	}
}

/**
 * The cache work a parse completion carries out in its transaction: reset a
 * corrupt `resolved` row, or insert a `pending` row for a CID with none.
 */
export type IpfsCompletionWrite =
	| { kind: 'none' }
	| { kind: 'reset_corrupt'; cid: string }
	| { kind: 'insert_pending'; cid: string; codec: IpfsVerifiableCodec };

/**
 * Maps the reference check and the cache outcome to the persisted
 * `ipfs` status (the FR-8 table) and the completion's cache write.
 *
 * Throws for `failed` (the caller rethrows that error before reaching here)
 * and for an accepted reference the parser never resolved, which would leave
 * the row's state unknown.
 */
export function resolveIpfsParseStatus(
	reference: IpfsReferenceCheck,
	outcome: IpfsCacheOutcome
): { ipfs: IpfsParseStatus; write: IpfsCompletionWrite } {
	const cid = reference.cid;
	if (reference.status === 'rejected') {
		return {
			ipfs: { cid, status: 'rejected', reason: reference.reason },
			write: { kind: 'none' },
		};
	}

	switch (outcome.state) {
		case 'hit':
			return { ipfs: { cid, status: 'resolved' }, write: { kind: 'none' } };
		case 'unsupported_dag':
			return {
				ipfs: { cid, status: 'rejected', reason: 'unsupported_dag' },
				write: { kind: 'none' },
			};
		case 'corrupt':
			return { ipfs: { cid, status: 'pending' }, write: { kind: 'reset_corrupt', cid } };
		case 'unavailable':
			return {
				ipfs: {
					cid,
					status: 'unavailable',
					...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
				},
				write: { kind: 'none' },
			};
		case 'pending':
			return { ipfs: { cid, status: 'pending' }, write: { kind: 'none' } };
		case 'absent':
			return {
				ipfs: { cid, status: 'pending' },
				write: { kind: 'insert_pending', cid, codec: reference.codec },
			};
		case 'failed':
			throw outcome.error;
		case 'rejected':
		case 'not_called':
			throw new Error('The IPFS cache was not read for an accepted IPFS reference.');
		default:
			return assertNever(outcome);
	}
}

function assertNever(value: never): never {
	throw new Error(`Unhandled IPFS cache outcome: ${JSON.stringify(value)}`);
}
