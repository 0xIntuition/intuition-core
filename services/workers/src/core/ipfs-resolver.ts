/**
 * The IPFS gateway pool resolver (FR-12, FR-13, FR-36, FR-37 items 2 to 4).
 *
 * One attempt on a CID asks the ordered pool, each gateway at most once, and
 * ends as `resolved`, `counted`, `released` or `deferred`. The resolver makes
 * no database call: the caller writes each result through the cache actions
 * of `@0xintuition/database-kg/actions`. It takes the time from an injected
 * clock, so retry schedules and rate limits can be proven without waiting.
 *
 * Nothing a gateway returns leaves this module except a verified block, its
 * status code, a parsed cooldown in seconds and whether `Retry-After` was
 * present. `Content-Type` is only compared, `Retry-After` is only parsed and
 * an unverified body is dropped, because a gateway may echo the request
 * header, the dedicated gateway token included, in any of them (FR-37).
 */

import type {
	FetchRemoteBytesOptions,
	FetchRemoteBytesResult,
	RemoteFetchOptions,
} from '@0xintuition/atom-parser/remote';
import { fetchRemoteBytes } from '@0xintuition/atom-parser/remote';
import type { ResolvedFetchPolicy } from '@0xintuition/atom-parser/types';
import { CircuitBreaker, CircuitOpenError } from '../shared/circuit-breaker';
import type { RedactedSecret, WorkerConfig, WorkerIpfsConfig } from '../shared/config';
import { type IpfsVerifiableCodec, verifyIpfsBlock } from './ipfs-verify';

// ---------------------------------------------------------------------------
// Constants and outcome codes
// ---------------------------------------------------------------------------

/** The `Accept` header of every gateway request (FR-12). */
export const IPFS_RAW_BLOCK_MEDIA_TYPE = 'application/vnd.ipld.raw';
/** How long one dispatch waits for a token and a free slot (FR-12). */
export const IPFS_DISPATCH_WAIT_MS = 30_000;
/** Cooldown after a 429 without a usable `Retry-After` (FR-13). */
export const IPFS_DEFAULT_COOLDOWN_SECONDS = 60;
export const IPFS_MIN_COOLDOWN_SECONDS = 30;
export const IPFS_MAX_COOLDOWN_SECONDS = 3_600;

/** One code per gateway request (FR-13); equal to the metric's outcome label set. */
export const IPFS_GATEWAY_OUTCOMES = [
	'ok',
	'rate_limited',
	'not_found',
	'gateway_error',
	'oversized',
	'no_raw_support',
	'hash_mismatch',
] as const;
export type IpfsGatewayOutcome = (typeof IPFS_GATEWAY_OUTCOMES)[number];

/** CID-specific outcomes, in the order that picks `last_outcome` of a counted attempt. */
export const IPFS_COUNTED_OUTCOME_PRIORITY = [
	'hash_mismatch',
	'oversized',
	'not_found',
	'no_raw_support',
] as const;
export type IpfsCountedGatewayOutcome = (typeof IPFS_COUNTED_OUTCOME_PRIORITY)[number];

const CID_SPECIFIC_OUTCOMES: ReadonlySet<IpfsGatewayOutcome> = new Set(
	IPFS_COUNTED_OUTCOME_PRIORITY
);
/** Outcomes that record a failure on the gateway's circuit (FR-13). */
const CIRCUIT_FAILURE_OUTCOMES: ReadonlySet<IpfsGatewayOutcome> = new Set([
	'gateway_error',
	'hash_mismatch',
]);

// ---------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------

/** The resolver's only source of time. `setTimer` returns a cancel function. */
export interface IpfsResolverClock {
	now(): number;
	setTimer(delayMs: number, callback: () => void): () => void;
}

export const systemIpfsResolverClock: IpfsResolverClock = {
	now: () => Date.now(),
	setTimer: (delayMs, callback) => {
		const timer = setTimeout(callback, Math.max(0, delayMs));
		return () => clearTimeout(timer);
	},
};

/** Resolves after `delayMs` on `clock`, or at once when `signal` aborts. */
export function sleepOnClock(
	clock: IpfsResolverClock,
	delayMs: number,
	signal?: AbortSignal
): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const onAbort = () => {
			cancel();
			resolve();
		};
		const cancel = clock.setTimer(delayMs, () => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		});
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

type ManualTimer = { at: number; sequence: number; callback: () => void };

/**
 * A clock that moves only when a test moves it. Timers due at the same time
 * fire in the order they were set, with pending promise callbacks run
 * between any two timers.
 */
export class ManualIpfsResolverClock implements IpfsResolverClock {
	#now: number;
	#sequence = 0;
	#timers: ManualTimer[] = [];

	constructor(startMs = 0) {
		this.#now = startMs;
	}

	now(): number {
		return this.#now;
	}

	setTimer(delayMs: number, callback: () => void): () => void {
		const timer = {
			at: this.#now + Math.max(0, delayMs),
			sequence: this.#sequence++,
			callback,
		};
		this.#timers.push(timer);
		return () => {
			this.#timers = this.#timers.filter((entry) => entry !== timer);
		};
	}

	/** Time of the earliest pending timer, if any. */
	nextTimerAt(): number | undefined {
		return this.#nextTimer()?.at;
	}

	/** Fires every timer due up to `now + ms`, then sets the time to `now + ms`. */
	async advanceBy(ms: number): Promise<void> {
		await this.advanceTo(this.#now + ms);
	}

	async advanceTo(target: number): Promise<void> {
		await flushPromiseCallbacks();
		for (let timer = this.#nextTimer(); timer && timer.at <= target; timer = this.#nextTimer()) {
			this.#fire(timer);
			await flushPromiseCallbacks();
		}
		if (target > this.#now) {
			this.#now = target;
		}
		await flushPromiseCallbacks();
	}

	/**
	 * Moves the clock from timer to timer until `promise` settles. Throws when
	 * nothing is scheduled and the promise is still pending, or when the clock
	 * would pass `limitMs` from now.
	 */
	async runUntilSettled<T>(promise: Promise<T>, options: { limitMs?: number } = {}): Promise<T> {
		const limit = this.#now + (options.limitMs ?? 7 * 24 * 3_600_000);
		let settled = false;
		const tracked = promise.finally(() => {
			settled = true;
		});
		tracked.catch(() => undefined);
		await flushPromiseCallbacks();
		while (!settled) {
			const timer = this.#nextTimer();
			if (!timer) {
				throw new Error('ManualIpfsResolverClock: promise pending with no timer scheduled');
			}
			if (timer.at > limit) {
				throw new Error('ManualIpfsResolverClock: limit reached before the promise settled');
			}
			this.#fire(timer);
			await flushPromiseCallbacks();
		}
		return tracked;
	}

	#nextTimer() {
		let next: ManualTimer | undefined;
		for (const timer of this.#timers) {
			if (!next || timer.at < next.at || (timer.at === next.at && timer.sequence < next.sequence)) {
				next = timer;
			}
		}
		return next;
	}

	#fire(timer: ManualTimer): void {
		this.#timers = this.#timers.filter((entry) => entry !== timer);
		if (timer.at > this.#now) {
			this.#now = timer.at;
		}
		timer.callback();
	}
}

async function flushPromiseCallbacks(): Promise<void> {
	for (let round = 0; round < 3; round += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

// ---------------------------------------------------------------------------
// Batch size and requeue limit (FR-14, FR-15)
// ---------------------------------------------------------------------------

export type IpfsPoolRates = Pick<
	WorkerIpfsConfig,
	'dedicatedGatewayUrl' | 'dedicatedGatewayRps' | 'publicGatewayUrls' | 'publicGatewayRps'
>;

/** `R`: the configured requests per second of every gateway in the pool. */
export function ipfsPoolRatePerSecond(ipfs: IpfsPoolRates): number {
	const dedicated = ipfs.dedicatedGatewayUrl ? ipfs.dedicatedGatewayRps : 0;
	return dedicated + ipfs.publicGatewayUrls.length * ipfs.publicGatewayRps;
}

/**
 * `min(1000, max(50, ceil(25 × R − 10⁻⁹)))`. Computed once at process start;
 * cooldowns and open circuits do not change it.
 */
export function ipfsResolveBatchSize(ipfs: IpfsPoolRates): number {
	const rows = Math.ceil(25 * ipfsPoolRatePerSecond(ipfs) - 1e-9);
	return Math.min(1_000, Math.max(50, rows));
}

/** Four times the batch size. */
export function ipfsRequeueLimit(ipfs: IpfsPoolRates): number {
	return 4 * ipfsResolveBatchSize(ipfs);
}

// ---------------------------------------------------------------------------
// Response classification (FR-13)
// ---------------------------------------------------------------------------

export type IpfsGatewayResponseClass =
	| { outcome: 'ok'; block: Uint8Array; codec: IpfsVerifiableCodec }
	| { outcome: 'rate_limited'; cooldownSeconds: number }
	| { outcome: Exclude<IpfsGatewayOutcome, 'ok' | 'rate_limited'> };

/**
 * Seconds of cooldown for a 429: `Retry-After` as delta-seconds or an
 * IMF-fixdate, clamped to 30 to 3,600, or 60 when absent or unparseable.
 * The raw value is never returned.
 */
export function ipfsCooldownSeconds(retryAfter: string | undefined, nowMs: number): number {
	const parsed = parseRetryAfterSeconds(retryAfter, nowMs);
	if (parsed === undefined) {
		return IPFS_DEFAULT_COOLDOWN_SECONDS;
	}
	return Math.min(IPFS_MAX_COOLDOWN_SECONDS, Math.max(IPFS_MIN_COOLDOWN_SECONDS, parsed));
}

const IMF_FIXDATE =
	/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/u;

function parseRetryAfterSeconds(value: string | undefined, nowMs: number): number | undefined {
	if (value === undefined) {
		return undefined;
	}
	const trimmed = value.trim();
	if (/^\d{1,12}$/u.test(trimmed)) {
		return Number(trimmed);
	}
	if (IMF_FIXDATE.test(trimmed)) {
		const at = Date.parse(trimmed);
		return Number.isFinite(at) ? Math.ceil((at - nowMs) / 1_000) : undefined;
	}
	return undefined;
}

function isRawBlockContentType(contentType: string | undefined): boolean {
	if (contentType === undefined) {
		return false;
	}
	const [mediaType = ''] = contentType.split(';');
	return mediaType.trim().toLowerCase() === IPFS_RAW_BLOCK_MEDIA_TYPE;
}

/**
 * Classifies one gateway response by status first, then size, then hash.
 * Pure; the caller has already handled a request aborted by shutdown.
 */
export function classifyIpfsGatewayResponse(input: {
	cid: string;
	response: FetchRemoteBytesResult;
	maxDocumentBytes: number;
	nowMs: number;
}): IpfsGatewayResponseClass {
	const { response } = input;
	const status = response.statusCode;
	if (status === 429) {
		return {
			outcome: 'rate_limited',
			cooldownSeconds: ipfsCooldownSeconds(response.headers.retryAfter, input.nowMs),
		};
	}
	if (status === 404 || status === 410) {
		return { outcome: 'not_found' };
	}
	if (status !== 200) {
		// Any other status, a redirect, a timeout, a network error or a denial.
		return { outcome: 'gateway_error' };
	}
	if (response.outcome === 'oversized') {
		return { outcome: 'oversized' };
	}
	if (response.outcome !== 'success' || response.bytes === undefined) {
		return { outcome: 'gateway_error' };
	}
	if (response.bytes.byteLength > input.maxDocumentBytes) {
		return { outcome: 'oversized' };
	}
	const verification = verifyIpfsBlock(input.cid, response.bytes);
	if (verification.verified) {
		return { outcome: 'ok', block: response.bytes, codec: verification.codec };
	}
	if (verification.status !== 'hash_mismatch') {
		throw new IpfsResolverInputError(verification.status);
	}
	if (verification.codec !== 'raw' && !isRawBlockContentType(response.headers.contentType)) {
		return { outcome: 'no_raw_support' };
	}
	return { outcome: 'hash_mismatch' };
}

/**
 * The CID cannot be verified at all (`invalid_cid`, `unverifiable_hash`,
 * `unsupported_codec`). Rows are inserted only for references that pass
 * L3's check, so this is a programming error in the caller.
 */
export class IpfsResolverInputError extends Error {
	constructor(readonly reason: 'invalid_cid' | 'unverifiable_hash' | 'unsupported_codec') {
		super(`IPFS resolver cannot verify this CID: ${reason}.`);
		this.name = 'IpfsResolverInputError';
	}
}

// ---------------------------------------------------------------------------
// Pool
// ---------------------------------------------------------------------------

export type IpfsGatewayKind = 'dedicated' | 'public';

/** One request as a report or a metric needs it. No response value is kept. */
export type IpfsGatewayRequestRecord = {
	/** Host with port, lowercased; the only gateway provenance (FR-37 item 3). */
	gateway: string;
	kind: IpfsGatewayKind;
	outcome: IpfsGatewayOutcome;
	statusCode?: number;
	timedOut: boolean;
	retryAfterSeen: boolean;
	/** Parsed cooldown, 429 only. */
	cooldownSeconds?: number;
	startedAt: number;
	durationMs: number;
};

export type IpfsAttemptResult =
	| {
			result: 'resolved';
			cid: string;
			/** The block exactly as received; verified against the CID. */
			block: Uint8Array;
			codec: IpfsVerifiableCodec;
			/** Host of the gateway that served it, for `source_gateway`. */
			sourceGateway: string;
			requests: IpfsGatewayRequestRecord[];
	  }
	| {
			result: 'counted';
			cid: string;
			outcome: IpfsCountedGatewayOutcome;
			requests: IpfsGatewayRequestRecord[];
	  }
	| { result: 'released'; cid: string; requests: [] }
	| { result: 'deferred'; cid: string; skipped: number; requests: IpfsGatewayRequestRecord[] }
	/** The signal aborted: no outcome, no gateway effect. Release the claim. */
	| { result: 'aborted'; cid: string; requests: IpfsGatewayRequestRecord[] };

export type IpfsFetchBytes = (
	url: string,
	policy: ResolvedFetchPolicy,
	options: FetchRemoteBytesOptions
) => Promise<FetchRemoteBytesResult>;

export type IpfsGatewayPoolConfig = Pick<
	WorkerConfig,
	'ipfs' | 'circuitFailureThreshold' | 'circuitResetMs'
> & {
	parseOptions: Pick<
		WorkerConfig['parseOptions'],
		| 'allowHttp'
		| 'allowPrivateNetworks'
		| 'connectTimeoutMs'
		| 'ipfsRequestTimeoutMs'
		| 'inspectBytes'
	>;
};

export type IpfsGatewayPoolOptions = {
	clock?: IpfsResolverClock;
	/** Defaults to `fetchRemoteBytes`. Tests inject a mock transport here. */
	fetchBytes?: IpfsFetchBytes;
	/** Passed through to `fetchRemoteBytes` (`fetcher`, `resolve`). */
	transport?: RemoteFetchOptions;
};

/**
 * One gateway of the pool as the resolver holds it. Its JSON form names the
 * host and limits only; the token serializes as `[redacted]` (FR-37 item 2).
 */
export class IpfsPoolGateway {
	readonly kind: IpfsGatewayKind;
	/** Host with port; the metric label, the log field and `source_gateway`. */
	readonly host: string;
	/** Circuit name for `atom_workers_breaker_*`; unique within the pool. */
	readonly circuitName: string;
	readonly rps: number;
	readonly capacity: number;
	readonly maxConcurrent: number;
	readonly circuit: CircuitBreaker;
	readonly #baseUrl: string;
	readonly #token: RedactedSecret | undefined;
	readonly #tokenHeader: string;
	#tokens: number;
	#refilledAt: number;
	#inFlight = 0;
	#probing = false;
	/** When the circuit last opened, on the pool's clock (see `noteCircuitFailure`). */
	#circuitOpenedAt: number | undefined;
	#cooldownUntil = Number.NEGATIVE_INFINITY;

	constructor(input: {
		kind: IpfsGatewayKind;
		baseUrl: string;
		circuitName: string;
		rps: number;
		maxConcurrent: number;
		token?: RedactedSecret;
		tokenHeader: string;
		circuit: { failureThreshold: number; resetAfterMs: number };
		clock: IpfsResolverClock;
	}) {
		this.kind = input.kind;
		this.#baseUrl = input.baseUrl;
		this.host = new URL(input.baseUrl).host.toLowerCase();
		this.circuitName = input.circuitName;
		this.rps = input.rps;
		this.capacity = Math.max(1, Math.ceil(input.rps));
		this.maxConcurrent = input.maxConcurrent;
		this.#token = input.kind === 'dedicated' ? input.token : undefined;
		this.#tokenHeader = input.tokenHeader;
		this.#tokens = this.capacity;
		this.#refilledAt = input.clock.now();
		this.circuit = new CircuitBreaker({
			name: input.circuitName,
			failureThreshold: input.circuit.failureThreshold,
			resetAfterMs: input.circuit.resetAfterMs,
			now: () => input.clock.now(),
		});
	}

	/** `GET <base>/ipfs/<cid>?format=raw`; no other query parameter (FR-36). */
	requestUrl(cid: string): string {
		return `${this.#baseUrl}/ipfs/${cid}?format=raw`;
	}

	/** `Accept`, plus the token header on the dedicated entry when a token is set. */
	requestHeaders(): Record<string, string> {
		const headers: Record<string, string> = { accept: IPFS_RAW_BLOCK_MEDIA_TYPE };
		if (this.kind === 'dedicated' && this.#token) {
			headers[this.#tokenHeader] = this.#token.reveal();
		}
		return headers;
	}

	get inFlight(): number {
		return this.#inFlight;
	}

	get cooldownUntil(): number | undefined {
		return Number.isFinite(this.#cooldownUntil) ? this.#cooldownUntil : undefined;
	}

	/** Not cooling down and the circuit admits a call. */
	isUsable(now: number): boolean {
		if (now < this.#cooldownUntil || this.#probing) {
			return false;
		}
		const state = this.circuit.snapshot().state;
		if (state === 'closed') {
			return true;
		}
		if (state === 'open') {
			return now >= this.#circuitReopensAt();
		}
		// Half open: only this pool calls the circuit, so its probe is in flight.
		return false;
	}

	/**
	 * Called after a failure was recorded on the circuit. Every failure that
	 * leaves the circuit open restarts its reset period, as `CircuitBreaker`
	 * does; the time is kept here because the breaker's snapshot reports no
	 * open duration for a circuit opened at time 0.
	 */
	noteCircuitFailure(now: number): void {
		if (this.circuit.snapshot().state === 'open') {
			this.#circuitOpenedAt = now;
		}
	}

	#circuitReopensAt(): number {
		const circuit = this.circuit.snapshot();
		return (this.#circuitOpenedAt ?? Number.NEGATIVE_INFINITY) + circuit.resetAfterMs;
	}

	/** When the gateway next becomes usable, given no further response. */
	usableAt(now: number): number {
		let at = Math.max(now, this.#cooldownUntil);
		if (this.circuit.snapshot().state === 'open') {
			at = Math.max(at, this.#circuitReopensAt());
		}
		return at;
	}

	hasCapacity(now: number): boolean {
		this.#refill(now);
		return this.#tokens >= 1 - 1e-9 && this.#inFlight < this.maxConcurrent;
	}

	/** Milliseconds until a token is available (0 when one is). */
	msUntilToken(now: number): number {
		this.#refill(now);
		if (this.#tokens >= 1 - 1e-9) {
			return 0;
		}
		return Math.max(1, Math.ceil(((1 - this.#tokens) / this.rps) * 1_000));
	}

	/**
	 * Takes a token and a slot; the caller checked `hasCapacity`. Returns
	 * whether this request is the circuit's probe (the circuit was not
	 * closed), in which case the gateway admits nothing else until
	 * `release(true)`.
	 */
	take(now: number): boolean {
		this.#refill(now);
		this.#tokens = Math.max(0, this.#tokens - 1);
		this.#inFlight += 1;
		const probe = this.circuit.snapshot().state !== 'closed';
		if (probe) {
			this.#probing = true;
		}
		return probe;
	}

	release(probe: boolean): void {
		this.#inFlight = Math.max(0, this.#inFlight - 1);
		if (probe) {
			this.#probing = false;
		}
	}

	coolDown(now: number, seconds: number): void {
		this.#cooldownUntil = Math.max(this.#cooldownUntil, now + seconds * 1_000);
	}

	toJSON() {
		return {
			kind: this.kind,
			host: this.host,
			rps: this.rps,
			capacity: this.capacity,
			maxConcurrent: this.maxConcurrent,
			...(this.#token ? { token: this.#token.toJSON() } : {}),
		};
	}

	[Symbol.for('nodejs.util.inspect.custom')]() {
		return this.toJSON();
	}

	#refill(now: number): void {
		if (now > this.#refilledAt) {
			this.#tokens = Math.min(
				this.capacity,
				this.#tokens + ((now - this.#refilledAt) / 1_000) * this.rps
			);
			this.#refilledAt = now;
		}
	}
}

type Waiter = {
	sequence: number;
	candidates: IpfsPoolGateway[];
	skipped: IpfsPoolGateway[];
	deadline: number;
	signal: AbortSignal | undefined;
	settle: (value: WaitResult) => void;
};

type WaitResult =
	| { kind: 'dispatch'; gateway: IpfsPoolGateway; probe: boolean; skipped: IpfsPoolGateway[] }
	| { kind: 'exhausted'; skipped: IpfsPoolGateway[] }
	| { kind: 'aborted'; skipped: IpfsPoolGateway[] };

class RecordedCircuitFailure extends Error {}

/**
 * The ordered gateway pool: the dedicated gateway (if set), then
 * `WORKERS_IPFS_GATEWAYS` in order. Token buckets, in-flight caps, cooldowns
 * and circuits are per entry and per process. One pool serves every
 * concurrent attempt of a process; attempts started earlier are served
 * first.
 */
export class IpfsGatewayPool {
	readonly gateways: readonly IpfsPoolGateway[];
	readonly fetchEnabled: boolean;
	readonly maxDocumentBytes: number;
	readonly batchSize: number;
	readonly requeueLimit: number;
	readonly clock: IpfsResolverClock;
	readonly #policy: ResolvedFetchPolicy;
	readonly #fetchBytes: IpfsFetchBytes;
	readonly #transport: RemoteFetchOptions;
	#waiters: Waiter[] = [];
	#sequence = 0;
	#wake: { at: number; cancel: () => void } | undefined;

	constructor(config: IpfsGatewayPoolConfig, options: IpfsGatewayPoolOptions = {}) {
		const { ipfs } = config;
		this.clock = options.clock ?? systemIpfsResolverClock;
		this.fetchEnabled = ipfs.fetchEnabled;
		this.maxDocumentBytes = ipfs.maxDocumentBytes;
		this.batchSize = ipfsResolveBatchSize(ipfs);
		this.requeueLimit = ipfsRequeueLimit(ipfs);
		this.#fetchBytes = options.fetchBytes ?? fetchRemoteBytes;
		this.#transport = options.transport ?? {};
		this.#policy = {
			allowHttp: config.parseOptions.allowHttp,
			allowPrivateNetworks: config.parseOptions.allowPrivateNetworks,
			maxRedirects: 0,
			connectTimeoutMs: config.parseOptions.connectTimeoutMs,
			requestTimeoutMs: config.parseOptions.ipfsRequestTimeoutMs,
			ipfsRequestTimeoutMs: config.parseOptions.ipfsRequestTimeoutMs,
			// One byte over the maximum is the overflow sentinel (FR-13).
			maxResponseBytes: ipfs.maxDocumentBytes + 1,
			inspectBytes: config.parseOptions.inspectBytes,
		};
		const circuit = {
			failureThreshold: config.circuitFailureThreshold,
			resetAfterMs: config.circuitResetMs,
		};
		const entries: {
			kind: IpfsGatewayKind;
			baseUrl: string;
			rps: number;
			maxConcurrent: number;
		}[] = [];
		if (ipfs.dedicatedGatewayUrl) {
			entries.push({
				kind: 'dedicated',
				baseUrl: ipfs.dedicatedGatewayUrl,
				rps: ipfs.dedicatedGatewayRps,
				maxConcurrent: ipfs.dedicatedGatewayMaxConcurrent,
			});
		}
		for (const baseUrl of ipfs.publicGatewayUrls) {
			entries.push({
				kind: 'public',
				baseUrl,
				rps: ipfs.publicGatewayRps,
				maxConcurrent: ipfs.publicGatewayMaxConcurrent,
			});
		}
		const names = new Map<string, number>();
		this.gateways = entries.map((entry) => {
			const base = `kg-ipfs-gateway:${entry.kind}:${new URL(entry.baseUrl).host.toLowerCase()}`;
			const seen = names.get(base) ?? 0;
			names.set(base, seen + 1);
			return new IpfsPoolGateway({
				...entry,
				circuitName: seen === 0 ? base : `${base}#${seen + 1}`,
				token: entry.kind === 'dedicated' ? (ipfs.dedicatedGatewayToken ?? undefined) : undefined,
				tokenHeader: ipfs.dedicatedGatewayTokenHeader,
				circuit,
				clock: this.clock,
			});
		});
	}

	/** Hosts in pool order, for `initializeIpfsMetrics`. */
	get hosts(): string[] {
		return this.gateways.map((gateway) => gateway.host);
	}

	/** At least one gateway is usable now. */
	anyUsable(): boolean {
		const now = this.clock.now();
		return this.gateways.some((gateway) => gateway.isUsable(now));
	}

	/**
	 * FR-14's precondition for the claim step: fetching enabled, a non-empty
	 * pool and a usable gateway.
	 */
	canResolve(): boolean {
		return this.fetchEnabled && this.gateways.length > 0 && this.anyUsable();
	}

	/** Earliest time a gateway becomes usable, absent new responses; undefined for an empty pool. */
	nextUsableAt(): number | undefined {
		const now = this.clock.now();
		let at: number | undefined;
		for (const gateway of this.gateways) {
			const usableAt = gateway.usableAt(now);
			at = at === undefined ? usableAt : Math.min(at, usableAt);
		}
		return at;
	}

	toJSON() {
		return {
			fetchEnabled: this.fetchEnabled,
			maxDocumentBytes: this.maxDocumentBytes,
			batchSize: this.batchSize,
			requeueLimit: this.requeueLimit,
			gateways: this.gateways.map((gateway) => gateway.toJSON()),
		};
	}

	[Symbol.for('nodejs.util.inspect.custom')]() {
		return this.toJSON();
	}

	/**
	 * One attempt on `cid` (bare, canonical, no path) against the pool. Never
	 * throws for a gateway failure; throws `IpfsResolverInputError` for a CID
	 * that cannot be verified at all. When `signal` aborts, waiting stops,
	 * in-flight requests are cancelled and the result is `aborted`.
	 */
	async resolve(cid: string, options: { signal?: AbortSignal } = {}): Promise<IpfsAttemptResult> {
		const probe = verifyIpfsBlock(cid, new Uint8Array());
		if (!probe.verified && probe.status !== 'hash_mismatch') {
			throw new IpfsResolverInputError(probe.status);
		}
		const { signal } = options;
		if (signal?.aborted) {
			return { result: 'aborted', cid, requests: [] };
		}
		if (!this.fetchEnabled || this.gateways.length === 0) {
			return { result: 'released', cid, requests: [] };
		}

		const sequence = this.#sequence++;
		const requests: IpfsGatewayRequestRecord[] = [];
		let candidates = [...this.gateways];
		let skipped = 0;
		while (candidates.length > 0) {
			const wait = await this.#acquire(candidates, sequence, signal);
			skipped += wait.skipped.length;
			candidates = candidates.filter((gateway) => !wait.skipped.includes(gateway));
			if (wait.kind === 'aborted') {
				return { result: 'aborted', cid, requests };
			}
			if (wait.kind === 'exhausted') {
				break;
			}
			const { gateway } = wait;
			candidates = candidates.filter((entry) => entry !== gateway);
			const sent = await this.#send(gateway, wait.probe, cid, signal);
			if (sent === 'aborted') {
				return { result: 'aborted', cid, requests };
			}
			if (sent === 'not_admitted') {
				skipped += 1;
				continue;
			}
			requests.push(sent.record);
			if (sent.response.outcome === 'ok') {
				return {
					result: 'resolved',
					cid,
					block: sent.response.block,
					codec: sent.response.codec,
					sourceGateway: gateway.host,
					requests,
				};
			}
		}

		if (requests.length === 0) {
			return { result: 'released', cid, requests: [] };
		}
		// Each gateway is asked at most once, so this also means none was skipped.
		const everyGatewayAnsweredForTheCid =
			requests.length === this.gateways.length &&
			requests.every((request) => CID_SPECIFIC_OUTCOMES.has(request.outcome));
		if (everyGatewayAnsweredForTheCid) {
			const outcome = IPFS_COUNTED_OUTCOME_PRIORITY.find((code) =>
				requests.some((request) => request.outcome === code)
			) as IpfsCountedGatewayOutcome;
			return { result: 'counted', cid, outcome, requests };
		}
		return { result: 'deferred', cid, skipped, requests };
	}

	/**
	 * Starts one attempt per CID in the given order, calls `onResult` as each
	 * ends, and returns every result in input order.
	 */
	async resolveAll(
		cids: readonly string[],
		options: {
			signal?: AbortSignal;
			onResult?: (result: IpfsAttemptResult) => void | Promise<void>;
		} = {}
	): Promise<IpfsAttemptResult[]> {
		return Promise.all(
			cids.map(async (cid) => {
				const result = await this.resolve(cid, { signal: options.signal });
				await options.onResult?.(result);
				return result;
			})
		);
	}

	// -- dispatch -------------------------------------------------------------

	#acquire(
		candidates: IpfsPoolGateway[],
		sequence: number,
		signal: AbortSignal | undefined
	): Promise<WaitResult> {
		return new Promise((resolve) => {
			const waiter: Waiter = {
				sequence,
				candidates: [...candidates],
				skipped: [],
				deadline: this.clock.now() + IPFS_DISPATCH_WAIT_MS,
				signal,
				settle: (value) => {
					this.#waiters = this.#waiters.filter((entry) => entry !== waiter);
					signal?.removeEventListener('abort', onAbort);
					resolve(value);
				},
			};
			const onAbort = () => this.#pump();
			signal?.addEventListener('abort', onAbort, { once: true });
			this.#waiters.push(waiter);
			this.#waiters.sort((left, right) => left.sequence - right.sequence);
			this.#pump();
		});
	}

	/** Serves waiters in attempt order; schedules the next wake for the rest. */
	#pump(): void {
		const now = this.clock.now();
		for (const waiter of [...this.#waiters]) {
			if (waiter.signal?.aborted) {
				waiter.settle({ kind: 'aborted', skipped: waiter.skipped });
				continue;
			}
			const usable: IpfsPoolGateway[] = [];
			for (const gateway of waiter.candidates) {
				if (gateway.isUsable(now)) {
					usable.push(gateway);
				} else {
					waiter.skipped.push(gateway);
				}
			}
			waiter.candidates = usable;
			if (usable.length === 0) {
				waiter.settle({ kind: 'exhausted', skipped: waiter.skipped });
				continue;
			}
			const ready = usable.find((gateway) => gateway.hasCapacity(now));
			if (ready) {
				const probe = ready.take(now);
				waiter.settle({ kind: 'dispatch', gateway: ready, probe, skipped: waiter.skipped });
				continue;
			}
			if (now >= waiter.deadline) {
				waiter.skipped.push(...usable);
				waiter.settle({ kind: 'exhausted', skipped: waiter.skipped });
			}
		}
		this.#scheduleWake(now);
	}

	#scheduleWake(now: number): void {
		let at: number | undefined;
		for (const waiter of this.#waiters) {
			at = at === undefined ? waiter.deadline : Math.min(at, waiter.deadline);
			for (const gateway of waiter.candidates) {
				const tokenIn = gateway.msUntilToken(now);
				if (tokenIn > 0) {
					at = Math.min(at, now + tokenIn);
				}
			}
		}
		if (at === undefined) {
			this.#wake?.cancel();
			this.#wake = undefined;
			return;
		}
		if (this.#wake && this.#wake.at <= at && this.#wake.at >= now) {
			return;
		}
		this.#wake?.cancel();
		const wakeAt = at;
		const cancel = this.clock.setTimer(wakeAt - now, () => {
			if (this.#wake?.at === wakeAt) {
				this.#wake = undefined;
			}
			this.#pump();
		});
		this.#wake = { at: wakeAt, cancel };
	}

	async #send(
		gateway: IpfsPoolGateway,
		probe: boolean,
		cid: string,
		signal: AbortSignal | undefined
	): Promise<
		| { record: IpfsGatewayRequestRecord; response: IpfsGatewayResponseClass }
		| 'aborted'
		| 'not_admitted'
	> {
		const controller = new AbortController();
		const onAbort = () => controller.abort();
		signal?.addEventListener('abort', onAbort, { once: true });
		const startedAt = this.clock.now();
		let fetched: FetchRemoteBytesResult | undefined;
		let classified: IpfsGatewayResponseClass | undefined;
		let aborted = false;
		try {
			await gateway.circuit.execute(async () => {
				fetched = await this.#fetchBytes(gateway.requestUrl(cid), this.#policy, {
					...this.#transport,
					headers: gateway.requestHeaders(),
					signal: controller.signal,
				});
				if (signal?.aborted) {
					// Shutdown: no outcome and no failure on the circuit.
					aborted = true;
					return;
				}
				const now = this.clock.now();
				classified = classifyIpfsGatewayResponse({
					cid,
					response: fetched,
					maxDocumentBytes: this.maxDocumentBytes,
					nowMs: now,
				});
				if (classified.outcome === 'rate_limited') {
					// Before the slot is released, so no waiter is sent here meanwhile.
					gateway.coolDown(now, classified.cooldownSeconds);
				}
				if (CIRCUIT_FAILURE_OUTCOMES.has(classified.outcome)) {
					throw new RecordedCircuitFailure();
				}
			});
		} catch (error) {
			if (error instanceof CircuitOpenError) {
				return 'not_admitted';
			}
			gateway.noteCircuitFailure(this.clock.now());
			if (error instanceof IpfsResolverInputError) {
				throw error;
			}
			if (!(error instanceof RecordedCircuitFailure) && !aborted) {
				// The transport threw, which it should never do: a gateway error.
				classified = { outcome: 'gateway_error' };
			}
		} finally {
			signal?.removeEventListener('abort', onAbort);
			gateway.release(probe);
			// A slot, a cooldown or a circuit change may serve or skip a waiter.
			this.#pump();
		}
		if (aborted || signal?.aborted || !classified) {
			return 'aborted';
		}
		const now = this.clock.now();
		const record: IpfsGatewayRequestRecord = {
			gateway: gateway.host,
			kind: gateway.kind,
			outcome: classified.outcome,
			...(fetched?.statusCode !== undefined ? { statusCode: fetched.statusCode } : {}),
			timedOut: fetched?.outcome === 'timeout',
			retryAfterSeen: fetched?.headers.retryAfter !== undefined,
			...(classified.outcome === 'rate_limited'
				? { cooldownSeconds: classified.cooldownSeconds }
				: {}),
			startedAt,
			durationMs: now - startedAt,
		};
		return { record, response: classified };
	}
}

export function createIpfsGatewayPool(
	config: IpfsGatewayPoolConfig,
	options: IpfsGatewayPoolOptions = {}
): IpfsGatewayPool {
	return new IpfsGatewayPool(config, options);
}

// ---------------------------------------------------------------------------
// Per-host request statistics for a report
// ---------------------------------------------------------------------------

export type IpfsGatewayHostStats = {
	requests: number;
	/** Counts by HTTP status code; requests with no status are not here. */
	statuses: Record<string, number>;
	timeouts: number;
	p50Ms: number | null;
	p95Ms: number | null;
	/** Responses that carried `Retry-After`, parseable or not. */
	retryAfterSeen: number;
	hashMismatches: number;
	outcomes: Partial<Record<IpfsGatewayOutcome, number>>;
};

/** Accumulates request records per host (`kg-resolve-ipfs`'s `gateways`). */
export class IpfsGatewayStats {
	#hosts = new Map<string, { durations: number[]; stats: IpfsGatewayHostStats }>();

	record(request: IpfsGatewayRequestRecord): void {
		let entry = this.#hosts.get(request.gateway);
		if (!entry) {
			entry = {
				durations: [],
				stats: {
					requests: 0,
					statuses: {},
					timeouts: 0,
					p50Ms: null,
					p95Ms: null,
					retryAfterSeen: 0,
					hashMismatches: 0,
					outcomes: {},
				},
			};
			this.#hosts.set(request.gateway, entry);
		}
		const { stats } = entry;
		stats.requests += 1;
		if (request.statusCode !== undefined) {
			const key = String(request.statusCode);
			stats.statuses[key] = (stats.statuses[key] ?? 0) + 1;
		}
		if (request.timedOut) {
			stats.timeouts += 1;
		}
		if (request.retryAfterSeen) {
			stats.retryAfterSeen += 1;
		}
		if (request.outcome === 'hash_mismatch') {
			stats.hashMismatches += 1;
		}
		stats.outcomes[request.outcome] = (stats.outcomes[request.outcome] ?? 0) + 1;
		entry.durations.push(request.durationMs);
	}

	recordAll(requests: readonly IpfsGatewayRequestRecord[]): void {
		for (const request of requests) {
			this.record(request);
		}
	}

	toJSON(): Record<string, IpfsGatewayHostStats> {
		const out: Record<string, IpfsGatewayHostStats> = {};
		for (const [host, { durations, stats }] of [...this.#hosts].sort(([a], [b]) =>
			a.localeCompare(b)
		)) {
			const sorted = [...durations].sort((a, b) => a - b);
			out[host] = {
				...stats,
				statuses: { ...stats.statuses },
				outcomes: { ...stats.outcomes },
				p50Ms: nearestRank(sorted, 0.5),
				p95Ms: nearestRank(sorted, 0.95),
			};
		}
		return out;
	}
}

function nearestRank(sorted: readonly number[], quantile: number): number | null {
	if (sorted.length === 0) {
		return null;
	}
	const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(quantile * sorted.length) - 1));
	return sorted[index] ?? null;
}
