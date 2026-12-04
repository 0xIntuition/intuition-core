import { describe, expect, it } from 'bun:test';
import { CircuitBreaker } from './circuit-breaker';
import {
	gatewayMetricLabel,
	IPFS_DOCUMENT_RESULTS,
	IPFS_FETCH_OUTCOMES,
	WorkerMetrics,
} from './metrics';

describe('WorkerMetrics', () => {
	it('renders concrete Prometheus series for runtime visibility', () => {
		const metrics = new WorkerMetrics();
		const circuit = new CircuitBreaker({
			name: 'kg-parse-worker:database-kg',
			failureThreshold: 3,
			resetAfterMs: 60_000,
			now: () => 1_000,
		});

		metrics.increment('completed', 'parse');
		metrics.setSchedulerDepth({
			worker: 'kg-parse-worker',
			stage: 'parse',
			inflight: 2,
			pending: 1,
		});
		metrics.setHeartbeat('kg-parse-worker', {
			service: 'kg-parse-worker',
			status: 'kg-parse-reconcile',
			lastBeatAt: new Date(750).toISOString(),
			lastBeatAtMs: 750,
			ageMs: 250,
		});
		metrics.setCircuitBreaker({
			worker: 'kg-parse-worker',
			dependency: 'database-kg',
			snapshot: circuit.snapshot(),
		});
		metrics.incrementSupervisorRestart({
			worker: 'kg-parse-worker',
			errorClass: 'circuitProtected',
		});
		metrics.incrementWatchdogTimeout('kg-parse-worker');
		metrics.setWatchdogTimedOut('kg-parse-worker', true);
		metrics.incrementDeadLetters({ worker: 'kg-parse-worker', stage: 'parse' });

		const rendered = metrics.renderPrometheus();

		expect(rendered).toContain('atom_workers_stage_total{metric="completed",stage="parse"} 1');
		expect(rendered).toContain('atom_workers_inflight{stage="parse",worker="kg-parse-worker"} 2');
		expect(rendered).toContain('atom_workers_pending{stage="parse",worker="kg-parse-worker"} 1');
		expect(rendered).toContain('atom_workers_heartbeat_age_ms{worker="kg-parse-worker"} 250');
		expect(rendered).toContain(
			'atom_workers_breaker_state{dependency="database-kg",state="closed",worker="kg-parse-worker"} 1'
		);
		expect(rendered).toContain(
			'atom_workers_supervisor_restarts_total{errorClass="circuitProtected",worker="kg-parse-worker"} 1'
		);
		expect(rendered).toContain('atom_workers_watchdog_timeouts_total{worker="kg-parse-worker"} 1');
		expect(rendered).toContain(
			'atom_workers_dead_letter_total{stage="parse",worker="kg-parse-worker"} 1'
		);
		expect(rendered).not.toContain('atom_workers_stage_gauge');
	});

	it('escapes Prometheus label newlines', () => {
		const metrics = new WorkerMetrics();

		metrics.increment('bad\nmetric', 'bad\nstage');

		expect(metrics.renderPrometheus()).toContain(
			'atom_workers_stage_total{metric="bad\\nmetric",stage="bad\\nstage"} 1'
		);
	});

	it('registers the IPFS and predicate metrics with help text and fixed labels', () => {
		const metrics = new WorkerMetrics();

		metrics.incrementIpfsFetch({ gateway: 'https://ipfs.filebase.io', outcome: 'ok' });
		metrics.incrementIpfsFetch({ gateway: 'gateway.pinata.cloud', outcome: 'rate_limited' });
		metrics.incrementIpfsCache('hit');
		metrics.incrementIpfsCache('corrupt');
		metrics.incrementIpfsDocuments('resolved', 3);
		metrics.incrementIpfsDocuments('stale');
		metrics.incrementIpfsRequeuedNodes(2);
		metrics.incrementPredicateLabelsRefined('refined');
		metrics.incrementPredicateLabelsRefined('slug_conflict');
		metrics.setIpfsPendingDocuments({ new: 7, deferred: 4 });

		const rendered = metrics.renderPrometheus();

		for (const [name, type] of [
			['atom_workers_ipfs_fetch_total', 'counter'],
			['atom_workers_ipfs_cache_total', 'counter'],
			['atom_workers_ipfs_documents_total', 'counter'],
			['atom_workers_ipfs_requeued_nodes_total', 'counter'],
			['atom_workers_predicate_labels_refined_total', 'counter'],
			['atom_workers_ipfs_pending_documents', 'gauge'],
		] as const) {
			expect(rendered).toMatch(new RegExp(`^# HELP ${name} (?!Worker metric\\.).+$`, 'm'));
			expect(rendered).toContain(`# TYPE ${name} ${type}`);
		}
		expect(rendered).toContain(
			'atom_workers_ipfs_fetch_total{gateway="ipfs.filebase.io",outcome="ok"} 1'
		);
		expect(rendered).toContain(
			'atom_workers_ipfs_fetch_total{gateway="gateway.pinata.cloud",outcome="rate_limited"} 1'
		);
		expect(rendered).toContain('atom_workers_ipfs_cache_total{result="hit"} 1');
		expect(rendered).toContain('atom_workers_ipfs_cache_total{result="corrupt"} 1');
		expect(rendered).toContain('atom_workers_ipfs_documents_total{outcome="resolved"} 3');
		expect(rendered).toContain('atom_workers_ipfs_documents_total{outcome="stale"} 1');
		expect(rendered).toContain('atom_workers_ipfs_requeued_nodes_total 2');
		expect(rendered).toContain('atom_workers_predicate_labels_refined_total{result="refined"} 1');
		expect(rendered).toContain(
			'atom_workers_predicate_labels_refined_total{result="slug_conflict"} 1'
		);
		expect(rendered).toContain('atom_workers_ipfs_pending_documents{kind="new"} 7');
		expect(rendered).toContain('atom_workers_ipfs_pending_documents{kind="deferred"} 4');
	});

	it('labels a gateway by its bare host, never by a URL or credential', () => {
		const metrics = new WorkerMetrics();

		for (const gateway of [
			'https://user:secret-in-url@keyed.example:8443/ipfs/?pinataGatewayToken=secret-in-query',
			'HTTPS://Upper.Example/',
			'ipfs.example:8080',
			'not a url',
		]) {
			metrics.incrementIpfsFetch({ gateway, outcome: 'gateway_error' });
		}

		const rendered = metrics.renderPrometheus();
		const labels = [...rendered.matchAll(/gateway="([^"]*)"/g)].map((match) => match[1]);

		expect(labels).toEqual(['keyed.example:8443', 'upper.example', 'ipfs.example:8080', 'invalid']);
		for (const label of labels) {
			expect(label).toMatch(/^[a-z0-9.-]+(:\d{1,5})?$/);
		}
		expect(rendered).not.toContain('secret-in-url');
		expect(rendered).not.toContain('secret-in-query');
		expect(gatewayMetricLabel('https://gateway.example/')).toBe('gateway.example');
	});

	it('initializes every IPFS series at zero without resetting counts', () => {
		const metrics = new WorkerMetrics();
		metrics.incrementIpfsCache('miss', 5);
		metrics.setIpfsPendingDocuments({ new: 9, deferred: 1 });

		metrics.initializeIpfsMetrics({ gateways: ['https://gateway.example', 'ipfs.filebase.io'] });
		metrics.initializeIpfsMetrics({ gateways: ['https://gateway.example'] });

		const rendered = metrics.renderPrometheus();
		for (const outcome of IPFS_FETCH_OUTCOMES) {
			expect(rendered).toContain(
				`atom_workers_ipfs_fetch_total{gateway="gateway.example",outcome="${outcome}"} 0`
			);
			expect(rendered).toContain(
				`atom_workers_ipfs_fetch_total{gateway="ipfs.filebase.io",outcome="${outcome}"} 0`
			);
		}
		for (const outcome of IPFS_DOCUMENT_RESULTS) {
			expect(rendered).toContain(`atom_workers_ipfs_documents_total{outcome="${outcome}"} 0`);
		}
		expect(rendered).toContain('atom_workers_ipfs_cache_total{result="hit"} 0');
		expect(rendered).toContain('atom_workers_ipfs_cache_total{result="miss"} 5');
		expect(rendered).toContain('atom_workers_ipfs_requeued_nodes_total 0');
		expect(rendered).toContain('atom_workers_predicate_labels_refined_total{result="refined"} 0');
		expect(rendered).toContain('atom_workers_ipfs_pending_documents{kind="new"} 9');
		expect(rendered).toContain('atom_workers_ipfs_pending_documents{kind="deferred"} 1');
	});
});
