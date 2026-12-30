// Run in a child: transport interception and fatal handlers must not leak to other tests.

import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import * as dns from 'node:dns/promises';
import * as http from 'node:http';

const { eq } = await import(
	Bun.resolveSync('drizzle-orm', new URL('../../../services/workers/', import.meta.url).pathname)
);

import { nodes } from '../../../packages/database-kg/src/schema';
import {
	createKgTestDatabase,
	insertKgTestNodes,
	kgTestNodeId,
} from '../../../packages/database-kg/src/testing/kg-test-db';
import { CircuitBreaker } from '../../../services/workers/src/shared/circuit-breaker';
import { loadWorkerConfig } from '../../../services/workers/src/shared/config';
import { startLifecycleServer } from '../../../services/workers/src/shared/lifecycle';
import { WorkerMetrics } from '../../../services/workers/src/shared/metrics';
import { Heartbeat } from '../../../services/workers/src/shared/watchdog';

const sockets = new Set();
let requestCount = 0;
let stalled;
const sawStall = new Promise((resolve) => {
	stalled = resolve;
});
const server = http.createServer((req, res) => {
	requestCount++;
	res.writeHead(200, { 'content-type': 'text/html' });
	if (req.url === '/body') {
		res.write('<html>');
		stalled();
	} else res.end('<html><head><title>Healthy follow-on</title></head><body>fixture</body></html>');
});
server.on('connection', (socket) => {
	sockets.add(socket);
	socket.on('close', () => sockets.delete(socket));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const originalRequest = http.request;
mock.module('node:dns/promises', () => ({
	...dns,
	lookup: async (host) => {
		assert.equal(host, 'worker-fixture.example');
		return [{ address: '93.184.216.34', family: 4 }];
	},
}));
mock.module('node:http', () => ({
	...http,
	request: (url, options, callback) => {
		assert.equal(url.hostname, 'worker-fixture.example');
		assert.equal(url.port, String(port));
		return originalRequest(
			new URL(`http://127.0.0.1:${port}${url.pathname}`),
			{ ...options, lookup: undefined },
			callback
		);
	},
}));
mock.module('node:https', () => ({
	request: () => {
		throw new Error('Unexpected HTTPS request');
	},
}));
// No providers are allowed to escape the fixture boundary.
const realFetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
	assert.equal(new URL(url).hostname, '127.0.0.1');
	return realFetch(url, options);
};
const { runKgClassificationWorker } = await import(
	'../../../services/workers/src/kg/atom-classification'
);
const kg = await createKgTestDatabase();
const db = kg.connection.db;
const metrics = new WorkerMetrics();
const logger = {
	info() {},
	warn() {},
	error(message, fields) {
		console.log('ERROR', message, JSON.stringify(fields));
	},
	debug() {},
	child() {
		return this;
	},
};
let healthPort;
let unhandled = 0;
process.on('unhandledRejection', () => {
	unhandled++;
});
const lifecycle = startLifecycleServer({
	port: 0,
	service: 'disposable-classifier',
	logger,
	metrics,
	shutdownTimeoutMs: 2000,
	serve: (options) => {
		const s = Bun.serve({ ...options, hostname: '127.0.0.1' });
		healthPort = s.port;
		return s;
	},
});
lifecycle.setReady(true);
const config = loadWorkerConfig({
	WORKERS_CACHE_PROVIDER: 'none',
	WORKERS_CONCURRENCY: '1',
	WORKERS_RECONCILE_INTERVAL_MS: '1000',
	WORKERS_SHUTDOWN_TIMEOUT_MS: '2000',
	WORKERS_IID_READ_ENABLED: 'false',
});
const ids = [kgTestNodeId(8001), kgTestNodeId(8002)];
const urls = [
	`http://worker-fixture.example:${port}/body`,
	`http://worker-fixture.example:${port}/healthy`,
];
await insertKgTestNodes(
	db,
	ids.slice(0, 1).map((id, i) => ({
		id,
		data: urls[i],
		parseStatus: 'completed',
		parseResult: { kind: 'url', normalizedInput: urls[i], canonicalId: urls[i] },
	}))
);
const controller = new AbortController();
const circuits = Object.fromEntries(
	['database', 'runtime'].map((name) => [
		name,
		new CircuitBreaker({ name, failureThreshold: 5, resetAfterMs: 1000 }),
	])
);
let worker;
async function row(id) {
	return (await db.select().from(nodes).where(eq(nodes.id, id)))[0];
}
async function ready() {
	assert.equal((await fetch(`http://127.0.0.1:${healthPort}/readyz`)).status, 200);
	assert.equal(lifecycle.isShuttingDown(), false);
}
try {
	const started = Date.now();
	worker = runKgClassificationWorker({
		db,
		config,
		logger,
		metrics,
		signal: controller.signal,
		heartbeat: new Heartbeat('fixture'),
		circuits,
	});
	await Promise.race([
		sawStall,
		new Promise((_, reject) =>
			setTimeout(() => reject(new Error('No real stalled request')), 8000).unref()
		),
	]);
	const claimed = await row(ids[0]);
	assert.equal(claimed.classificationStatus, 'processing');
	assert.equal(claimed.classificationAttempts, 1);
	assert.ok(claimed.classificationLeaseExpiresAt);
	const runId = claimed.processingMeta.classificationRunId;
	assert.ok(runId);
	await ready();
	const completed = [];
	const deadline = Date.now() + 12000;
	for (let index = 0; index < ids.length; index++) {
		if (index === 1) {
			await ready();
			await insertKgTestNodes(db, [
				{
					id: ids[1],
					data: urls[1],
					parseStatus: 'completed',
					parseResult: { kind: 'url', normalizedInput: urls[1], canonicalId: urls[1] },
				},
			]);
		}
		let current;
		while (Date.now() < deadline) {
			current = await row(ids[index]);
			if (current.classificationStatus === 'completed') break;
			await Bun.sleep(20);
		}
		completed.push(current);
	}
	assert.ok(Date.now() - started < 12000, 'fallback and next job are bounded');
	for (const node of completed) {
		assert.equal(node.classificationStatus, 'completed');
		assert.equal(node.classificationAttempts, 1);
		assert.equal(node.classificationLeaseExpiresAt, null);
		assert.equal(node.classificationError, null);
		assert.equal(node.classificationResult.status, 'recognized');
		assert.equal(node.classificationType, 'WebSite');
		assert.equal(node.classificationResult.provider, 'default-url');
	}
	assert.equal(completed[0].processingMeta.classificationRunId, runId);
	assert.ok(
		new Date(completed[1].classificationStartedAt).getTime() >=
			new Date(completed[0].classifiedAt).getTime()
	);
	assert.ok(requestCount >= 2);
	await ready();
	// Allow any detached rejection to reach the unmodified fatal handler.
	await Bun.sleep(150);
	assert.equal(unhandled, 0);
	await ready();
	console.log(
		'PASS actual worker default plugins, same run, one attempt, cleared leases, fallback, healthy follow-on, readiness, zero unhandled',
		JSON.stringify({ requestCount, durationMs: Date.now() - started })
	);
} finally {
	controller.abort();
	if (worker) await worker;
	for (const socket of sockets) socket.destroy();
	await new Promise((resolve) => server.close(resolve));
	await kg.drop();
	if (lifecycle.isShuttingDown()) await lifecycle.completeShutdown();
	else {
		await lifecycle.stop('workerCompleted');
		lifecycle.dispose();
	}
}
