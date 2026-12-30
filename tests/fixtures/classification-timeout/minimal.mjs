import { pathToFileURL } from 'node:url';

const tree = process.argv[2] ?? 'baseline';
const { readBoundedResponseText } = await import(
	pathToFileURL(`${process.cwd()}/node_modules/@0xintuition/pipeline-runtime/dist/bounded-text.js`)
);
const ac = new AbortController();
let unhandled = 0;
process.on('unhandledRejection', (error) => {
	unhandled++;
	console.log('UNHANDLED', error.message);
});
let streamController;
const body = new ReadableStream({
	start(c) {
		streamController = c;
	},
});
const response = new Response(body);
setTimeout(() => {
	streamController.error(new Error('synthetic aborted body'));
	ac.abort(new Error('synthetic deadline'));
}, 10);
try {
	await readBoundedResponseText(response, { maxBytes: 100, signal: ac.signal });
} catch (error) {
	console.log('CAUGHT', error.message);
}
await new Promise((r) => setTimeout(r, 20));
console.log('ASSERT no unhandled rejection', unhandled === 0 ? 'PASS' : 'FAIL');
process.exitCode = unhandled ? 2 : 0;
