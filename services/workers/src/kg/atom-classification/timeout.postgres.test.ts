import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { kgTestServerUrl } from '../../../../../packages/database-kg/src/testing/kg-test-db';

const describeWithKg = kgTestServerUrl() ? describe : describe.skip;
describeWithKg('classification worker on disposable Postgres', () => {
	test('stalled body falls back, completes its lease and lets the next job finish', () => {
		const fixture = fileURLToPath(
			new URL('../../../../../tests/fixtures/classification-timeout/worker.mjs', import.meta.url)
		);
		const result = spawnSync(process.execPath, [fixture], {
			cwd: fileURLToPath(new URL('../../../../../', import.meta.url)),
			env: {
				PATH: process.env.PATH,
				TMPDIR: process.env.TMPDIR,
				BUN_RUNTIME_TRANSPILER_CACHE_PATH: process.env.TMPDIR,
				DATABASE_KG_URL: process.env.DATABASE_KG_URL,
			},
			encoding: 'utf8',
			timeout: 25_000,
		});
		expect({
			status: result.status,
			error: result.error?.message,
			output: result.stdout + result.stderr,
		}).toMatchObject({ status: 0, error: undefined });
		expect(result.stdout).toContain('PASS actual worker default plugins');
		console.log(result.stdout.trim());
	}, 30_000);
});
