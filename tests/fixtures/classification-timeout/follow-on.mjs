import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const tree = process.argv[2];
const root = `${process.cwd()}/node_modules/@0xintuition`;
const load = (p) => import(pathToFileURL(`${root}/${p}`));
const names = [
	'pipeline-runtime',
	'atom-parser',
	'atom-enrichment',
	'atom-classification',
	'atom-runtime',
];
for (const name of names)
	console.log(
		'PACKAGE',
		name,
		JSON.parse(readFileSync(`${root}/${name}/package.json`)).version,
		realpathSync(`${root}/${name}`)
	);
for (const parent of names)
	for (const dep of names) {
		try {
			const resolved = Bun.resolveSync(`@0xintuition/${dep}`, `${root}/${parent}/dist`);
			console.log('EDGE', parent, dep, realpathSync(resolved));
			assert.ok(realpathSync(resolved).startsWith(realpathSync(`${root}/${dep}`) + '/'));
		} catch (e) {
			if (e.code !== 'MODULE_NOT_FOUND') throw e;
		}
	}
const { fetchHtmlDocumentResult } = await load(
	'atom-classification/dist/plugins/shared/domain-html/fetch.js'
);
const { fetchWithPinnedNodeTransport } = await load('atom-parser/dist/ssrf.js');
const { createClassificationEngine } = await load('atom-classification/dist/engine.js');
const { createTypeProfilesPlugin } = await load(
	'atom-classification/dist/plugins/type-profiles/index.js'
);
const { createDefaultUrlPlugin } = await load(
	'atom-classification/dist/plugins/default-url/index.js'
);
const { startLifecycleServer } = await import('../../../services/workers/src/shared/lifecycle.ts');
const { WorkerMetrics } = await import('../../../services/workers/src/shared/metrics.ts');
let unhandled = 0;
process.on('unhandledRejection', (e) => {
	unhandled++;
	console.log('UNHANDLED', e?.stack ?? e);
});
let healthPort;
const logger = {
	info: (m, f) => console.log(m, JSON.stringify(f)),
	error: (m, f) => console.log(m, JSON.stringify(f)),
	warn: (m, f) => console.log(m, JSON.stringify(f)),
	debug: () => {},
};
const lifecycle = startLifecycleServer({
	port: 0,
	service: 'artifact-fixture',
	logger,
	metrics: new WorkerMetrics(),
	shutdownTimeoutMs: 2000,
	serve: (opts) => {
		const s = Bun.serve({ ...opts, hostname: '127.0.0.1' });
		healthPort = s.port;
		return s;
	},
});
lifecycle.setReady(true);
const sockets = new Set();
const server = createServer((req, res) => {
	res.writeHead(200, { 'content-type': 'text/html' });
	if (req.url.includes('body')) res.write('<html>');
	else res.end('<html><head><title>Healthy fixture</title></head><body>hello</body></html>');
});
server.on('connection', (s) => {
	sockets.add(s);
	s.on('close', () => sockets.delete(s));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
let requests = 0;
const transport = (url, init) => {
	assert.equal(new URL(url).hostname, 'fixture.example');
	assert.equal(new URL(url).port, String(port));
	requests++;
	return fetchWithPinnedNodeTransport(url, {
		...init,
		connection: { ...init.connection, address: '127.0.0.1', family: 4 },
	});
};
const resolveHostname = async () => [{ address: '93.184.216.34', family: 4 }];
const engine = createClassificationEngine({
	runtime: 'server',
	plugins: [
		createTypeProfilesPlugin(),
		createDefaultUrlPlugin({ fetch: transport, resolveHostname, ogFetchTimeoutMs: 100 }),
	],
});
let failed = false;
try {
	for (const scenario of ['healthy', 'body', 'healthy-follow-on']) {
		const url = `http://fixture.example:${port}/${scenario}`;
		const started = Date.now();
		const direct = await fetchHtmlDocumentResult(transport, {
			url,
			timeoutMs: 100,
			resolveHostname,
		});
		const ms = Date.now() - started;
		console.log('DIRECT', scenario, ms, JSON.stringify(direct));
		assert.ok(ms < 2000);
		if (scenario === 'body') {
			assert.equal(direct.ok, false);
			assert.match(JSON.stringify(direct), /timeout/i);
		} else assert.equal(direct.ok, true);
		const before = requests;
		const classification = await engine.classify({
			input: url,
			mode: 'progressive',
			classificationSessionId: `fixture-${scenario}`,
		});
		console.log(
			'ENGINE',
			scenario,
			JSON.stringify({
				status: classification.status,
				domain: classification.classification?.domain,
				atoms: classification.resolved?.atoms?.length,
				requests: requests - before,
			})
		);
		assert.equal(classification.status, 'complete');
		assert.equal(classification.classification?.domain, 'web');
		assert.ok(classification.resolved?.atoms?.length > 0);
		assert.ok(requests > before);
		await new Promise((r) => setTimeout(r, 150));
		console.log('LIFECYCLE', scenario, lifecycle.isShuttingDown(), unhandled);
		assert.equal(unhandled, 0);
		assert.equal(lifecycle.isShuttingDown(), false);
		const ready = await fetch(`http://127.0.0.1:${healthPort}/readyz`);
		assert.equal(ready.status, 200);
	}
	console.log(
		'PASS controls, timeout/fallback, follow-on, readiness, zero unhandled and no shutdown'
	);
} catch (e) {
	failed = true;
	console.log('FAIL', e.stack);
}
for (const s of sockets) s.destroy();
await new Promise((r) => server.close(r));
if (lifecycle.isShuttingDown()) await lifecycle.completeShutdown();
else {
	await lifecycle.stop('workerCompleted');
	lifecycle.dispose();
}
process.exitCode = failed ? 2 : 0;
