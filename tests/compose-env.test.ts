/**
 * AC-37 (FR-32): Compose passes the twelve feature settings to their services
 * with literal defaults that equal the code defaults.
 *
 * Renders `docker compose config --format json` with and without the
 * published-image overlay, starts no container, and feeds the rendered
 * environments of the worker services and `api` to their configuration
 * loaders. The render reads no `.env`: every case passes its own env file and
 * an environment holding only the Docker CLI's own variables plus the case's
 * overrides.
 *
 * The test never prints a rendered environment or a token. A failure names the
 * case and the setting only. Without the `docker compose` CLI the suite skips
 * with a logged reason, unless `REQUIRE_DOCKER_COMPOSE=1` (CI) makes that a
 * failure.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig } from '../services/api/src/config';
import { loadWorkerConfig } from '../services/workers/src/shared/config';

type Env = Record<string, string | undefined>;
type RenderedService = { environment?: Record<string, string | null> };
type Rendered = { services: Record<string, RenderedService> };

const REPO_ROOT = resolve(import.meta.dir, '..');
const WORKER_SERVICES = ['workers-parse', 'workers-classification', 'workers-enrichment'] as const;
const TOKEN_KEY = 'WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN';
/** Exists only in this file; compared in memory and never printed. */
const TEST_TOKEN = 'compose-env-test-token-5c1e8b';

const FEATURE_SETTINGS = [
	'WORKERS_IPFS_FETCH_ENABLED',
	'WORKERS_IPFS_GATEWAYS',
	'WORKERS_IPFS_GATEWAY_RPS',
	'WORKERS_IPFS_DEDICATED_GATEWAY_RPS',
	'WORKERS_IPFS_GATEWAY_MAX_CONCURRENT',
	'WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT',
	'WORKERS_IPFS_MAX_DOCUMENT_BYTES',
	'WORKERS_PARSE_IPFS_REQUEST_TIMEOUT_MS',
	'WORKERS_PARSE_IPFS_GATEWAY_BASE_URL',
	TOKEN_KEY,
	'WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER',
	'API_IPFS_GATEWAY_BASE_URL',
] as const;

/** The same two values go into the baseline and the rendered environment. */
const FIXED = {
	DATABASE_KG_URL: 'postgresql://compose-env-test.invalid/kg',
	WORKERS_ID: 'compose-env-test',
};

/** Only what the Docker CLI needs to find its binary, context and config. */
const DOCKER_ENV_KEYS = [
	'PATH',
	'HOME',
	'USER',
	'TMPDIR',
	'XDG_RUNTIME_DIR',
	'DOCKER_HOST',
	'DOCKER_CONTEXT',
	'DOCKER_CONFIG',
	'DOCKER_CERT_PATH',
	'DOCKER_TLS_VERIFY',
] as const;

type WorkerSelection = {
	WORKERS_IPFS_FETCH_ENABLED: boolean;
	WORKERS_IPFS_GATEWAYS: string;
	WORKERS_IPFS_GATEWAY_RPS: number;
	WORKERS_IPFS_DEDICATED_GATEWAY_RPS: number;
	WORKERS_IPFS_GATEWAY_MAX_CONCURRENT: number;
	WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT: number;
	WORKERS_IPFS_MAX_DOCUMENT_BYTES: number;
	WORKERS_PARSE_IPFS_REQUEST_TIMEOUT_MS: number;
	WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: string | null;
	/** Whether a token is set; the value itself is compared separately. */
	WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: boolean;
	WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER: string;
};

function composeAvailable(): boolean {
	if (!Bun.which('docker')) {
		return false;
	}
	const probe = Bun.spawnSync(['docker', 'compose', 'version'], {
		env: dockerEnv({}),
		stdout: 'ignore',
		stderr: 'ignore',
	});
	return probe.exitCode === 0;
}

function dockerEnv(overrides: Env): Env {
	const env: Env = {};
	for (const key of DOCKER_ENV_KEYS) {
		if (process.env[key] !== undefined) {
			env[key] = process.env[key];
		}
	}
	return { ...env, ...overrides };
}

const workDir = mkdtempSync(join(tmpdir(), 'compose-env-test-'));
const EMPTY_ENV_FILE = join(workDir, 'empty.env');
writeFileSync(EMPTY_ENV_FILE, '');
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

function render(input: {
	caseName: string;
	published: boolean;
	overrides?: Env;
	envFile?: string;
}): Rendered {
	const files = ['-f', 'docker-compose.yml'];
	if (input.published) {
		files.push('-f', 'docker-compose.published.yml');
	}
	const result = Bun.spawnSync(
		[
			'docker',
			'compose',
			'--env-file',
			input.envFile ?? EMPTY_ENV_FILE,
			...files,
			'config',
			'--format',
			'json',
		],
		{
			cwd: REPO_ROOT,
			env: dockerEnv({
				...(input.published ? { INTUITION_CORE_IMAGE_TAG: 'ci' } : {}),
				...input.overrides,
			}),
			stdout: 'pipe',
			stderr: 'pipe',
		}
	);
	if (result.exitCode !== 0) {
		// Compose's own output may hold interpolated values; report the case only.
		throw new Error(
			`docker compose config failed for case "${input.caseName}" (exit ${result.exitCode}); rerun it by hand to see the error`
		);
	}
	return JSON.parse(result.stdout.toString()) as Rendered;
}

function environmentOf(rendered: Rendered, service: string): Env {
	const environment = rendered.services[service]?.environment;
	if (!environment) {
		throw new Error(`rendered Compose has no environment for ${service}`);
	}
	const env: Env = {};
	for (const [key, value] of Object.entries(environment)) {
		env[key] = value ?? undefined;
	}
	return env;
}

function withFixed(env: Env): Env {
	return { ...env, ...FIXED };
}

function baselineOf(env: Env): Env {
	const baseline = { ...env };
	for (const key of FEATURE_SETTINGS) {
		delete baseline[key];
	}
	return withFixed(baseline);
}

function selectWorker(env: Env): WorkerSelection {
	const { ipfs, parseOptions } = loadWorkerConfig(env);
	return {
		WORKERS_IPFS_FETCH_ENABLED: ipfs.fetchEnabled,
		WORKERS_IPFS_GATEWAYS: ipfs.publicGatewayUrls.join(','),
		WORKERS_IPFS_GATEWAY_RPS: ipfs.publicGatewayRps,
		WORKERS_IPFS_DEDICATED_GATEWAY_RPS: ipfs.dedicatedGatewayRps,
		WORKERS_IPFS_GATEWAY_MAX_CONCURRENT: ipfs.publicGatewayMaxConcurrent,
		WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT: ipfs.dedicatedGatewayMaxConcurrent,
		WORKERS_IPFS_MAX_DOCUMENT_BYTES: ipfs.maxDocumentBytes,
		WORKERS_PARSE_IPFS_REQUEST_TIMEOUT_MS: parseOptions.ipfsRequestTimeoutMs,
		WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: ipfs.dedicatedGatewayUrl ?? null,
		WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: ipfs.dedicatedGatewayToken !== undefined,
		WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER: ipfs.dedicatedGatewayTokenHeader,
	};
}

function workerTokenMatches(env: Env, expected: string): boolean {
	return loadWorkerConfig(env).ipfs.dedicatedGatewayToken?.reveal() === expected;
}

/** Names of the settings whose parsed values differ; never the values. */
function differingSettings(actual: WorkerSelection, expected: WorkerSelection): string[] {
	return (Object.keys(expected) as (keyof WorkerSelection)[]).filter(
		(key) => actual[key] !== expected[key]
	);
}

const available = composeAvailable();
const required = process.env.REQUIRE_DOCKER_COMPOSE === '1';
if (!available && !required) {
	console.warn('compose-env.test.ts skipped: the docker compose CLI is not available');
}

test('the docker compose CLI is available when required', () => {
	if (required) {
		expect(available).toBe(true);
	}
});

const describeWithCompose = available ? describe : describe.skip;

for (const published of [false, true]) {
	const overlay = published ? 'with the published-image overlay' : 'local build';

	describeWithCompose(`Compose feature settings (${overlay})`, () => {
		// The baseline: the no-override render with the twelve feature keys removed.
		let noOverride: Rendered;
		let baselineWorker: WorkerSelection;
		let baselineApiGateway: string;

		beforeAll(() => {
			noOverride = render({ caseName: 'no override', published });
			baselineWorker = selectWorker(baselineOf(environmentOf(noOverride, 'workers-parse')));
			baselineApiGateway = loadConfig(
				baselineOf(environmentOf(noOverride, 'api'))
			).ipfsGatewayBaseUrl;
		});

		function workerCase(input: {
			caseName: string;
			overrides?: Env;
			envFile?: string;
			expected: Partial<WorkerSelection>;
		}): Rendered {
			const rendered = render({ ...input, published });
			for (const service of WORKER_SERVICES) {
				const actual = selectWorker(withFixed(environmentOf(rendered, service)));
				const expected = { ...baselineWorker, ...input.expected };
				expect({
					case: input.caseName,
					service,
					differing: differingSettings(actual, expected),
				}).toEqual({
					case: input.caseName,
					service,
					differing: [],
				});
			}
			return rendered;
		}

		test('with no override, every parsed feature setting equals its code default', () => {
			const rendered = noOverride;
			const parseEnv = environmentOf(rendered, 'workers-parse');
			for (const key of FEATURE_SETTINGS.filter((key) => key !== 'API_IPFS_GATEWAY_BASE_URL')) {
				expect({ service: 'workers-parse', key, present: key in parseEnv }).toEqual({
					service: 'workers-parse',
					key,
					present: true,
				});
			}
			expect('API_IPFS_GATEWAY_BASE_URL' in environmentOf(rendered, 'api')).toBe(true);

			for (const service of WORKER_SERVICES) {
				const actual = selectWorker(withFixed(environmentOf(rendered, service)));
				expect({ service, differing: differingSettings(actual, baselineWorker) }).toEqual({
					service,
					differing: [],
				});
			}
			const apiGateway = loadConfig(withFixed(environmentOf(rendered, 'api'))).ipfsGatewayBaseUrl;
			expect(apiGateway === baselineApiGateway).toBe(true);
		});

		test('WORKERS_IPFS_FETCH_ENABLED=false disables fetching and changes nothing else', () => {
			workerCase({
				caseName: 'fetch disabled',
				overrides: { WORKERS_IPFS_FETCH_ENABLED: 'false' },
				expected: { WORKERS_IPFS_FETCH_ENABLED: false },
			});
		});

		test('WORKERS_IPFS_GATEWAYS set to empty reaches the worker as an empty pool', () => {
			workerCase({
				caseName: 'empty public pool',
				overrides: { WORKERS_IPFS_GATEWAYS: '' },
				expected: { WORKERS_IPFS_GATEWAYS: '' },
			});
		});

		test('a dedicated gateway and both rates reach the worker', () => {
			workerCase({
				caseName: 'dedicated gateway and rates',
				overrides: {
					WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://gateway.example',
					WORKERS_IPFS_DEDICATED_GATEWAY_RPS: '5',
					WORKERS_IPFS_GATEWAY_RPS: '0.5',
				},
				expected: {
					WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://gateway.example',
					WORKERS_IPFS_DEDICATED_GATEWAY_RPS: 5,
					WORKERS_IPFS_GATEWAY_RPS: 0.5,
				},
			});
		});

		test('API_IPFS_GATEWAY_BASE_URL reaches the API', () => {
			const rendered = render({
				caseName: 'API gateway',
				published,
				overrides: { API_IPFS_GATEWAY_BASE_URL: 'https://gateway.example' },
			});
			const apiGateway = loadConfig(withFixed(environmentOf(rendered, 'api'))).ipfsGatewayBaseUrl;
			expect(apiGateway === 'https://gateway.example').toBe(true);
			expect(baselineApiGateway === 'https://ipfs.io').toBe(true);
		});

		test('the token reaches the worker services only', () => {
			const rendered = workerCase({
				caseName: 'token',
				overrides: {
					WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://gateway.example',
					[TOKEN_KEY]: TEST_TOKEN,
				},
				expected: {
					WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://gateway.example',
					WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: true,
					WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER: 'x-pinata-gateway-token',
				},
			});
			for (const service of WORKER_SERVICES) {
				const matches = workerTokenMatches(withFixed(environmentOf(rendered, service)), TEST_TOKEN);
				expect({ service, tokenMatches: matches }).toEqual({ service, tokenMatches: true });
			}
			const servicesWithToken = Object.keys(rendered.services).filter(
				(service) =>
					!(WORKER_SERVICES as readonly string[]).includes(service) &&
					TOKEN_KEY in (rendered.services[service]?.environment ?? {})
			);
			expect(servicesWithToken).toEqual([]);
			expect(TOKEN_KEY in environmentOf(rendered, 'api')).toBe(false);
		});

		test('the header name and the dedicated cap reach the worker; the public cap stays 8', () => {
			workerCase({
				caseName: 'token header and dedicated cap',
				overrides: {
					WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://gateway.example',
					[TOKEN_KEY]: TEST_TOKEN,
					WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER: 'authorization',
					WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT: '16',
				},
				expected: {
					WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'https://gateway.example',
					WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: true,
					WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER: 'authorization',
					WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT: 16,
				},
			});
			expect(baselineWorker.WORKERS_IPFS_GATEWAY_MAX_CONCURRENT).toBe(8);
		});

		test('example.env, unchanged, gives the code defaults', () => {
			workerCase({
				caseName: 'example.env',
				envFile: join(REPO_ROOT, 'example.env'),
				expected: {},
			});
			expect(baselineWorker.WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN).toBe(false);
			expect(baselineWorker.WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER).toBe(
				'x-pinata-gateway-token'
			);
			expect(baselineWorker.WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT).toBe(32);
		});
	});
}

describe('committed Compose and example.env (FR-37)', () => {
	test('neither file assigns the token a value; Compose names it only in workers-env', async () => {
		const compose = await Bun.file(join(REPO_ROOT, 'docker-compose.yml')).text();
		const lines = compose.split('\n');
		const exactKey = new RegExp(`${TOKEN_KEY}(?![A-Z0-9_])`);
		const tokenLines = lines
			.map((line, index) => ({ line, index }))
			.filter(({ line }) => exactKey.test(line));
		expect(tokenLines.map(({ line }) => line.trim())).toEqual([`${TOKEN_KEY}: \${${TOKEN_KEY}:-}`]);
		const blockStart = lines.findIndex((line) => line.includes('environment: &workers-env'));
		const blockEnd = lines.findIndex(
			(line, index) =>
				index > blockStart && /^ {4}\S/.test(line) && !line.startsWith('    environment')
		);
		const tokenIndex = tokenLines[0]?.index ?? -1;
		expect(blockStart).toBeGreaterThan(-1);
		expect(tokenIndex > blockStart && tokenIndex < blockEnd).toBe(true);

		const exampleEnv = await Bun.file(join(REPO_ROOT, 'example.env')).text();
		const assignments = exampleEnv
			.split('\n')
			.filter((line) => line.startsWith(`${TOKEN_KEY}=`))
			.map((line) => line.trim());
		expect(assignments).toEqual([`${TOKEN_KEY}=`]);
		expect(exampleEnv).toContain('WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER=\n');
	});
});
