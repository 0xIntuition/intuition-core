import type { CircuitBreaker } from './circuit-breaker';
import type { HeartbeatSnapshot } from './watchdog';

type MetricLabels = Record<string, string>;
type MetricSample = {
	name: string;
	labels: MetricLabels;
	value: number;
};

const COUNTER_HELP: Record<string, string> = {
	atom_workers_stage_total: 'Worker stage counters.',
	atom_workers_supervisor_restarts_total: 'Worker supervisor restart count.',
	atom_workers_watchdog_timeouts_total: 'Worker heartbeat watchdog timeout count.',
	atom_workers_dead_letter_total: 'Worker dead-lettered row count observed by this worker.',
	atom_workers_ipfs_fetch_total: 'IPFS gateway requests by gateway host and outcome code.',
	atom_workers_ipfs_cache_total: 'IPFS document cache reads during parse by result.',
	atom_workers_ipfs_documents_total: 'IPFS document attempts by result.',
	atom_workers_ipfs_requeued_nodes_total:
		'Nodes requeued for parse after their IPFS document settled.',
	atom_workers_predicate_labels_refined_total:
		'Lazily created predicates handled by label refinement.',
};

const GAUGE_HELP: Record<string, string> = {
	atom_workers_inflight: 'Current number of in-flight worker tasks.',
	atom_workers_pending: 'Current number of queued worker tasks.',
	atom_workers_heartbeat_age_ms: 'Current worker heartbeat age in milliseconds.',
	atom_workers_last_heartbeat_ms: 'Unix timestamp of the last worker heartbeat in milliseconds.',
	atom_workers_watchdog_timed_out: 'Whether the worker heartbeat watchdog is currently timed out.',
	atom_workers_breaker_state:
		'Circuit breaker state set; active state is 1, inactive states are 0.',
	atom_workers_breaker_failures: 'Current circuit breaker failure count.',
	atom_workers_breaker_open_for_ms: 'Current circuit breaker open duration in milliseconds.',
	atom_workers_uptime_ms: 'Worker uptime in milliseconds.',
	atom_workers_ipfs_pending_documents:
		'Pending IPFS documents, new (never deferred) or deferred, sampled each tick.',
};

/** FR-13 outcome code of one gateway response. */
export const IPFS_FETCH_OUTCOMES = [
	'ok',
	'rate_limited',
	'not_found',
	'gateway_error',
	'oversized',
	'no_raw_support',
	'hash_mismatch',
] as const;
export type IpfsFetchOutcome = (typeof IPFS_FETCH_OUTCOMES)[number];

export const IPFS_CACHE_RESULTS = ['hit', 'miss', 'corrupt'] as const;
export type IpfsCacheResult = (typeof IPFS_CACHE_RESULTS)[number];

/** FR-13 result of one CID attempt; `stale` is a refused write (FR-31). */
export const IPFS_DOCUMENT_RESULTS = [
	'resolved',
	'counted',
	'deferred',
	'released',
	'unavailable',
	'stale',
] as const;
export type IpfsDocumentResult = (typeof IPFS_DOCUMENT_RESULTS)[number];

export const PREDICATE_REFINEMENT_RESULTS = ['refined', 'slug_conflict'] as const;
export type PredicateRefinementResult = (typeof PREDICATE_REFINEMENT_RESULTS)[number];

const BARE_HOST = /^[A-Za-z0-9.-]+(:\d{1,5})?$/;

/**
 * The `gateway` label value: the host (with port) only, never a URL, path,
 * query or credential (FR-29, FR-37). A value that is neither a bare host nor
 * a parseable URL is labeled `invalid`.
 */
export function gatewayMetricLabel(gateway: string): string {
	const trimmed = gateway.trim();
	if (BARE_HOST.test(trimmed)) {
		return trimmed.toLowerCase();
	}
	if (URL.canParse(trimmed)) {
		const host = new URL(trimmed).host;
		if (BARE_HOST.test(host)) {
			return host;
		}
	}
	return 'invalid';
}

export class WorkerMetrics {
	private readonly startedAt = Date.now();
	private readonly counters = new Map<string, MetricSample>();
	private readonly gauges = new Map<string, MetricSample>();
	private readonly durations = new Map<string, { count: number; sumMs: number }>();

	increment(metric: string, stage: string, value = 1): void {
		this.incrementCounter('atom_workers_stage_total', { metric, stage }, value);
	}

	incrementSupervisorRestart(input: { worker: string; errorClass: string; value?: number }): void {
		this.incrementCounter(
			'atom_workers_supervisor_restarts_total',
			{ worker: input.worker, errorClass: input.errorClass },
			input.value ?? 1
		);
	}

	incrementWatchdogTimeout(worker: string, value = 1): void {
		this.incrementCounter('atom_workers_watchdog_timeouts_total', { worker }, value);
	}

	incrementDeadLetters(input: { worker: string; stage: string; value?: number }): void {
		this.incrementCounter(
			'atom_workers_dead_letter_total',
			{ worker: input.worker, stage: input.stage },
			input.value ?? 1
		);
	}

	/** One gateway request. `gateway` may be a host or a base URL; only the host is kept. */
	incrementIpfsFetch(input: { gateway: string; outcome: IpfsFetchOutcome; value?: number }): void {
		this.incrementCounter(
			'atom_workers_ipfs_fetch_total',
			{ gateway: gatewayMetricLabel(input.gateway), outcome: input.outcome },
			input.value ?? 1
		);
	}

	incrementIpfsCache(result: IpfsCacheResult, value = 1): void {
		this.incrementCounter('atom_workers_ipfs_cache_total', { result }, value);
	}

	incrementIpfsDocuments(outcome: IpfsDocumentResult, value = 1): void {
		this.incrementCounter('atom_workers_ipfs_documents_total', { outcome }, value);
	}

	incrementIpfsRequeuedNodes(value = 1): void {
		this.incrementCounter('atom_workers_ipfs_requeued_nodes_total', {}, value);
	}

	incrementPredicateLabelsRefined(result: PredicateRefinementResult, value = 1): void {
		this.incrementCounter('atom_workers_predicate_labels_refined_total', { result }, value);
	}

	/** Sampled each tick from the `pending` row counts. */
	setIpfsPendingDocuments(input: { new: number; deferred: number }): void {
		this.setGauge('atom_workers_ipfs_pending_documents', { kind: 'new' }, input.new);
		this.setGauge('atom_workers_ipfs_pending_documents', { kind: 'deferred' }, input.deferred);
	}

	/**
	 * Registers every IPFS and predicate series at zero, so each metric appears
	 * with its help text from the first scrape. Existing values are kept.
	 */
	initializeIpfsMetrics(input: { gateways: readonly string[] }): void {
		for (const gateway of input.gateways) {
			for (const outcome of IPFS_FETCH_OUTCOMES) {
				this.incrementIpfsFetch({ gateway, outcome, value: 0 });
			}
		}
		for (const result of IPFS_CACHE_RESULTS) {
			this.incrementIpfsCache(result, 0);
		}
		for (const outcome of IPFS_DOCUMENT_RESULTS) {
			this.incrementIpfsDocuments(outcome, 0);
		}
		this.incrementIpfsRequeuedNodes(0);
		for (const result of PREDICATE_REFINEMENT_RESULTS) {
			this.incrementPredicateLabelsRefined(result, 0);
		}
		for (const kind of ['new', 'deferred'] as const) {
			const key = sampleKey('atom_workers_ipfs_pending_documents', { kind });
			if (!this.gauges.has(key)) {
				this.setGauge('atom_workers_ipfs_pending_documents', { kind }, 0);
			}
		}
	}

	recordDuration(metric: string, durationMs: number): void {
		const entry = this.durations.get(metric) ?? { count: 0, sumMs: 0 };
		entry.count += 1;
		entry.sumMs += Math.max(0, durationMs);
		this.durations.set(metric, entry);
	}

	setSchedulerDepth(input: {
		worker: string;
		stage: string;
		inflight: number;
		pending: number;
	}): void {
		const labels = { worker: input.worker, stage: input.stage };
		this.setGauge('atom_workers_inflight', labels, input.inflight);
		this.setGauge('atom_workers_pending', labels, input.pending);
	}

	setHeartbeat(worker: string, snapshot: HeartbeatSnapshot): void {
		this.setGauge('atom_workers_heartbeat_age_ms', { worker }, snapshot.ageMs);
		this.setGauge('atom_workers_last_heartbeat_ms', { worker }, snapshot.lastBeatAtMs);
	}

	setWatchdogTimedOut(worker: string, timedOut: boolean): void {
		this.setGauge('atom_workers_watchdog_timed_out', { worker }, timedOut ? 1 : 0);
	}

	setCircuitBreaker(input: {
		worker: string;
		dependency: string;
		snapshot: ReturnType<CircuitBreaker['snapshot']>;
	}): void {
		const labels = { worker: input.worker, dependency: input.dependency };
		for (const state of ['closed', 'open', 'half_open'] as const) {
			this.setGauge(
				'atom_workers_breaker_state',
				{ ...labels, state },
				input.snapshot.state === state ? 1 : 0
			);
		}
		this.setGauge('atom_workers_breaker_failures', labels, input.snapshot.failures);
		this.setGauge('atom_workers_breaker_open_for_ms', labels, input.snapshot.openForMs);
	}

	renderPrometheus(): string {
		this.setGauge('atom_workers_uptime_ms', {}, Date.now() - this.startedAt);

		const lines: string[] = [];
		this.renderSamples(lines, this.counters, 'counter', COUNTER_HELP);
		this.renderDurationSamples(lines);
		this.renderSamples(lines, this.gauges, 'gauge', GAUGE_HELP);

		return `${lines.join('\n')}\n`;
	}

	private incrementCounter(name: string, labels: MetricLabels, value: number): void {
		const key = sampleKey(name, labels);
		const current = this.counters.get(key);
		this.counters.set(key, {
			name,
			labels,
			value: (current?.value ?? 0) + value,
		});
	}

	private setGauge(name: string, labels: MetricLabels, value: number): void {
		this.gauges.set(sampleKey(name, labels), { name, labels, value });
	}

	private renderSamples(
		lines: string[],
		samples: Map<string, MetricSample>,
		type: 'counter' | 'gauge',
		help: Record<string, string>
	): void {
		const rendered = new Set<string>();
		for (const sample of samples.values()) {
			if (!rendered.has(sample.name)) {
				lines.push(
					`# HELP ${sample.name} ${help[sample.name] ?? 'Worker metric.'}`,
					`# TYPE ${sample.name} ${type}`
				);
				rendered.add(sample.name);
			}
			lines.push(`${sample.name}${formatLabels(sample.labels)} ${sample.value}`);
		}
	}

	private renderDurationSamples(lines: string[]): void {
		lines.push(
			'# HELP atom_workers_duration_ms_count Worker duration sample count.',
			'# TYPE atom_workers_duration_ms_count counter'
		);
		for (const [metric, value] of this.durations.entries()) {
			lines.push(`atom_workers_duration_ms_count{metric="${escapeLabel(metric)}"} ${value.count}`);
		}

		lines.push(
			'# HELP atom_workers_duration_ms_sum Worker duration sum in milliseconds.',
			'# TYPE atom_workers_duration_ms_sum counter'
		);
		for (const [metric, value] of this.durations.entries()) {
			lines.push(`atom_workers_duration_ms_sum{metric="${escapeLabel(metric)}"} ${value.sumMs}`);
		}
	}
}

function sampleKey(name: string, labels: MetricLabels): string {
	return `${name}|${Object.entries(labels)
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([key, value]) => `${key}=${value}`)
		.join('|')}`;
}

function formatLabels(labels: MetricLabels): string {
	const entries = Object.entries(labels).sort(([left], [right]) => left.localeCompare(right));
	if (entries.length === 0) {
		return '';
	}
	return `{${entries.map(([key, value]) => `${key}="${escapeLabel(value)}"`).join(',')}}`;
}

function escapeLabel(value: string): string {
	return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');
}
