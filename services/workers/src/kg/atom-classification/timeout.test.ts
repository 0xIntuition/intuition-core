import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scenarios = [
	['minimal', 'minimal.mjs', []],
	['stalled body', 'repro.mjs', ['body', 'observe']],
	['header timeout', 'repro.mjs', ['headers', 'observe']],
	['abrupt close', 'repro.mjs', ['close', 'observe']],
	['healthy response', 'repro.mjs', ['healthy', 'observe']],
	['real classifier and fatal lifecycle', 'repro.mjs', ['body', 'lifecycle']],
	['fallback and healthy follow-on stay ready', 'follow-on.mjs', []],
	['abort and late operation settlement', 'late.mjs', []],
] as const;

for (const [name, fixture, args] of scenarios) {
	test(`published classifier: ${name}`, () => {
		const path = fileURLToPath(
			new URL(`../../../../../tests/fixtures/classification-timeout/${fixture}`, import.meta.url)
		);
		const result = spawnSync(process.execPath, [path, 'core', ...args], {
			cwd: fileURLToPath(new URL('../../../../../', import.meta.url)),
			encoding: 'utf8',
			timeout: 10_000,
			env: {
				PATH: process.env.PATH,
				TMPDIR: process.env.TMPDIR,
				BUN_RUNTIME_TRANSPILER_CACHE_PATH: process.env.TMPDIR,
				ENGINE: '1',
			},
		});
		expect({
			error: result.error?.message,
			status: result.status,
			output: result.stdout + result.stderr,
		}).toMatchObject({ error: undefined, status: 0 });
		expect(result.stdout).not.toContain('UNHANDLED');
	}, 15_000);
}
