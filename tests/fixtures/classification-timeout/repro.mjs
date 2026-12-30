import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const [tree = 'baseline', scenario = 'body', behavior = 'observe'] = process.argv.slice(2);
const root = process.cwd();
const { fetchHtmlDocumentResult, resolveDomainHtmlFetch } = await import(
	pathToFileURL(
		`${root}/node_modules/@0xintuition/atom-classification/dist/plugins/shared/domain-html/fetch.js`
	)
);
const { fetchWithPinnedNodeTransport } = await import(
	pathToFileURL(`${root}/node_modules/@0xintuition/atom-parser/dist/ssrf.js`)
);
const errors = [];
const cancelPromises = new WeakSet();
if (process.env.TRACE_CANCEL === '1') {
	const prototype = ReadableStreamDefaultReader.prototype;
	const original = prototype.cancel;
	prototype.cancel = function (...args) {
		const p = original.apply(this, args);
		cancelPromises.add(p);
		console.log('CANCEL_CALLED', new Error().stack);
		return p;
	};
}

if (behavior === 'observe')
	process.on('unhandledRejection', (e, p) => {
		if (process.env.TRACE_CANCEL === '1') console.log('IS_CANCEL_PROMISE', cancelPromises.has(p));
		errors.push(e);
		console.log('UNHANDLED', e?.stack ?? e);
	});
let lifecycle;
if (behavior === 'lifecycle') {
	const { startLifecycleServer } = await import(
		'../../../services/workers/src/shared/lifecycle.ts'
	);
	const { WorkerMetrics } = await import('../../../services/workers/src/shared/metrics.ts');
	const logger = {
		info: (m, f) => console.log(m, JSON.stringify(f)),
		error: (m, f) => console.log(m, JSON.stringify(f)),
		warn: (m, f) => console.log(m, JSON.stringify(f)),
		debug: () => {},
	};
	lifecycle = startLifecycleServer({
		port: 0,
		service: 'synthetic-classification',
		logger,
		metrics: new WorkerMetrics(),
		shutdownTimeoutMs: 1000,
	});
	lifecycle.setReady(true);
}
const sockets = new Set();
const server = createServer((req, res) => {
	if (scenario === 'headers') return;
	res.writeHead(200, { 'content-type': 'text/html' });
	if (scenario === 'healthy') res.end('<html><title>Fixture</title></html>');
	else {
		res.write('<html>');
		if (scenario === 'close') setTimeout(() => res.destroy(), 20);
	}
});
server.on('connection', (s) => {
	sockets.add(s);
	s.on('close', () => sockets.delete(s));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
// Controlled transport double: only dial this fixture's loopback port. The
// production SSRF validator is unchanged and validates a synthetic public IP.
const transport = (url, init) =>
	fetchWithPinnedNodeTransport(url, {
		...init,
		connection: { ...init.connection, address: '127.0.0.1', family: 4 },
	});
const resolveHostname = async () => [{ address: '93.184.216.34', family: 4 }];
let result;
if (process.env.ENGINE === '1') {
	const { createClassificationEngine } = await import(
		pathToFileURL(`${root}/node_modules/@0xintuition/atom-classification/dist/engine.js`)
	);
	const { createTypeProfilesPlugin } = await import(
		pathToFileURL(
			`${root}/node_modules/@0xintuition/atom-classification/dist/plugins/type-profiles/index.js`
		)
	);
	const { createDefaultUrlPlugin } = await import(
		pathToFileURL(
			`${root}/node_modules/@0xintuition/atom-classification/dist/plugins/default-url/index.js`
		)
	);
	const engine = createClassificationEngine({
		runtime: 'server',
		plugins: [
			createTypeProfilesPlugin(),
			createDefaultUrlPlugin({ fetch: transport, resolveHostname, ogFetchTimeoutMs: 100 }),
		],
	});
	const classification = await engine.classify({
		input: `http://fixture.example:${port}/`,
		mode: 'progressive',
		classificationSessionId: 'synthetic-fixture',
	});
	result = {
		status: classification.status,
		domain: classification.classification?.domain,
		atoms: classification.resolved?.atoms?.length,
	};
} else
	result = await fetchHtmlDocumentResult(transport, {
		url: `http://fixture.example:${port}/`,
		timeoutMs: 100,
		resolveHostname,
	});
console.log('RESULT', JSON.stringify(result));
await new Promise((r) => setTimeout(r, 100));
for (const s of sockets) s.destroy();
await new Promise((r) => server.close(r));
if (lifecycle) {
	console.log('SHUTTING_DOWN', lifecycle.isShuttingDown());
	if (lifecycle.isShuttingDown()) await lifecycle.completeShutdown();
	else {
		await lifecycle.stop('workerCompleted');
		lifecycle.dispose();
	}
}
if (behavior === 'observe') {
	console.log(
		'ASSERT no unhandled rejection:',
		errors.length === 0 ? 'PASS' : 'FAIL',
		errors.length
	);
	process.exitCode = errors.length ? 2 : 0;
}
