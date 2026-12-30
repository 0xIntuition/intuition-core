import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const tree = process.argv[2] ?? 'candidate';
const base = process.cwd();
const { readBoundedResponseText } = await import(
	pathToFileURL(base + '/node_modules/@0xintuition/pipeline-runtime/dist/bounded-text.js')
);
let unhandled = 0;
process.on('unhandledRejection', (e) => {
	unhandled++;
	console.log('UNHANDLED', e.message);
});
for (const scenario of [
	'pre-abort',
	'abort-during-read',
	'late-reject',
	'late-resolve',
	'healthy',
	'body-limit',
]) {
	const ac = new AbortController();
	let cancelCalls = 0;
	let readCalls = 0;
	if (scenario === 'pre-abort') ac.abort(new Error('deadline'));
	const reader = {
		read() {
			readCalls++;
			if (scenario === 'healthy')
				return Promise.resolve(
					readCalls === 1 ? { done: false, value: new TextEncoder().encode('OK') } : { done: true }
				);
			if (scenario === 'body-limit')
				return Promise.resolve({ done: false, value: new Uint8Array(20) });
			return new Promise((resolve, reject) =>
				setTimeout(
					() =>
						scenario === 'late-resolve'
							? resolve({ done: true })
							: reject(new Error('late read rejection')),
					25
				)
			);
		},
		cancel() {
			cancelCalls++;
			return new Promise((resolve, reject) =>
				setTimeout(() => reject(new Error('late cancel rejection')), 30)
			);
		},
		releaseLock() {},
	};
	const response = { headers: new Headers(), body: { getReader: () => reader } };
	if (!['pre-abort', 'healthy', 'body-limit'].includes(scenario))
		setTimeout(() => ac.abort(new Error('deadline')), 5);
	let result, err;
	const start = Date.now();
	try {
		result = await readBoundedResponseText(response, { maxBytes: 10, signal: ac.signal });
	} catch (e) {
		err = e;
	}
	if (scenario === 'healthy') assert.deepEqual(result, { ok: true, value: 'OK' });
	else if (scenario === 'body-limit') assert.equal(result.reason, 'body_limit');
	else {
		assert.equal(err?.message, 'deadline');
		assert.ok(Date.now() - start < 200);
	}
	await new Promise((r) => setTimeout(r, 65));
	console.log(
		'CASE',
		scenario,
		JSON.stringify({ result, error: err?.message, unhandled, cancelCalls })
	);
}
assert.equal(unhandled, 0);
console.log('PASS late operation rejection observed');
