import { describe, expect, test } from 'bun:test';
import {
	DEFAULT_IPFS_PUBLIC_GATEWAYS,
	DEFAULT_IPFS_TOKEN_HEADER,
	loadWorkerConfig,
	PROCESSING_SECRET_ENV_KEYS,
	RedactedSecret,
} from './config';

describe('worker config', () => {
	test('defaults processing scope to full', () => {
		expect(loadWorkerConfig({}).processingScope).toBe('full');
	});

	test('keeps IID read and resolution paths disabled by default', () => {
		const config = loadWorkerConfig({});
		expect(config.iidReadEnabled).toBe(false);
		expect(config.iidResolutionEnabled).toBe(false);
	});

	test('allows IID read and resolution switches to be enabled independently', () => {
		expect(loadWorkerConfig({ WORKERS_IID_READ_ENABLED: 'true' }).iidReadEnabled).toBe(true);
		expect(loadWorkerConfig({ WORKERS_IID_RESOLUTION_ENABLED: 'true' }).iidResolutionEnabled).toBe(
			true
		);
	});

	test('rejects malformed IID switch values', () => {
		expect(() => loadWorkerConfig({ WORKERS_IID_READ_ENABLED: 'yes' })).toThrow(
			/WORKERS_IID_READ_ENABLED/
		);
		expect(() => loadWorkerConfig({ WORKERS_IID_RESOLUTION_ENABLED: '1' })).toThrow(
			/WORKERS_IID_RESOLUTION_ENABLED/
		);
	});

	test('accepts music and podcast processing scope presets', () => {
		expect(
			loadWorkerConfig({
				WORKERS_PROCESSING_SCOPE: 'music-and-podcasts',
			}).processingScope
		).toBe('music-and-podcasts');
	});

	test('rejects unknown processing scope values', () => {
		expect(() =>
			loadWorkerConfig({
				WORKERS_PROCESSING_SCOPE: 'movies',
			})
		).toThrow(/WORKERS_PROCESSING_SCOPE/);
	});

	test('copies only allow-listed provider and cache keys into config.env', () => {
		const config = loadWorkerConfig({
			DATABASE_URL: 'postgres://secret',
			DATABASE_KG_URL: '  postgresql://worker:secret@database/knowledge_graph  ',
			ADMIN_API_KEY: 'super-secret-admin-key',
			UNRELATED_SECRET: 'should-not-leak',
			SPOTIFY_CLIENT_ID: 'spotify-id',
			UPSTASH_REDIS_REST_TOKEN: 'upstash-token',
		});

		expect(config.env).toEqual({
			SPOTIFY_CLIENT_ID: 'spotify-id',
			UPSTASH_REDIS_REST_TOKEN: 'upstash-token',
		});
		expect(config.env.DATABASE_URL).toBeUndefined();
		expect(config.env.DATABASE_KG_URL).toBeUndefined();
		expect(config.databaseKgUrl).toBe('postgresql://worker:secret@database/knowledge_graph');
		expect(config.env.ADMIN_API_KEY).toBeUndefined();
		expect(config.env.UNRELATED_SECRET).toBeUndefined();
		expect(PROCESSING_SECRET_ENV_KEYS).toContain('SPOTIFY_CLIENT_ID');
	});

	test('treats a missing or blank database connection as unconfigured', () => {
		expect(loadWorkerConfig({}).databaseKgUrl).toBeUndefined();
		expect(loadWorkerConfig({ DATABASE_KG_URL: '  ' }).databaseKgUrl).toBeUndefined();
	});
});

/** Exists only in this file; every output below is searched for it. */
const SENTINEL = 'sentinel-token-7f3a9c2e-only-in-config-test';
const DEDICATED = 'https://gateway.example';

function loadError(source: Record<string, string | undefined>): Error {
	try {
		loadWorkerConfig(source);
	} catch (error) {
		if (error instanceof Error) {
			return error;
		}
		throw new Error('loadWorkerConfig threw a non-Error value');
	}
	throw new Error('loadWorkerConfig did not throw');
}

function expectNoSentinel(error: Error, sentinel = SENTINEL): void {
	expect(error.message).not.toContain(sentinel);
	expect(String(error.stack)).not.toContain(sentinel);
	expect(Bun.inspect(error)).not.toContain(sentinel);
}

describe('worker IPFS settings', () => {
	test('default to the FR-18 values', () => {
		const config = loadWorkerConfig({ WORKERS_ID: 'config-test' });
		expect(config.ipfs).toEqual({
			fetchEnabled: true,
			dedicatedGatewayUrl: undefined,
			dedicatedGatewayToken: undefined,
			dedicatedGatewayTokenHeader: 'x-pinata-gateway-token',
			dedicatedGatewayRps: 20,
			dedicatedGatewayMaxConcurrent: 32,
			publicGatewayUrls: ['https://ipfs.filebase.io', 'https://gateway.pinata.cloud'],
			publicGatewayRps: 1,
			publicGatewayMaxConcurrent: 8,
			maxDocumentBytes: 262_144,
		});
		expect(DEFAULT_IPFS_PUBLIC_GATEWAYS).toEqual([
			'https://ipfs.filebase.io',
			'https://gateway.pinata.cloud',
		]);
		expect(DEFAULT_IPFS_TOKEN_HEADER).toBe('x-pinata-gateway-token');
		expect(config.parseOptions.ipfsRequestTimeoutMs).toBe(15_000);
	});

	test('parseOptions carries no gateway URL and no token', () => {
		const config = loadWorkerConfig({
			WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: DEDICATED,
			WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: SENTINEL,
		});
		expect(Object.keys(config.parseOptions)).not.toContain('ipfsGatewayBaseUrl');
		expect(JSON.stringify(config.parseOptions)).not.toContain('gateway.example');
		expect(JSON.stringify(config.parseOptions)).not.toContain(SENTINEL);
		expect(config.ipfs.dedicatedGatewayUrl).toBe(DEDICATED);
	});

	test('reads every setting from the environment', () => {
		const config = loadWorkerConfig({
			WORKERS_IPFS_FETCH_ENABLED: 'false',
			WORKERS_IPFS_GATEWAYS: ' https://a.example/ , https://b.example:8443//',
			WORKERS_IPFS_GATEWAY_RPS: '0.5',
			WORKERS_IPFS_DEDICATED_GATEWAY_RPS: '5',
			WORKERS_IPFS_GATEWAY_MAX_CONCURRENT: '64',
			WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT: '16',
			WORKERS_IPFS_MAX_DOCUMENT_BYTES: '1048576',
			WORKERS_PARSE_IPFS_REQUEST_TIMEOUT_MS: '8000',
			WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: ' https://gateway.example/ ',
			WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER: 'authorization',
		});
		expect(config.ipfs.fetchEnabled).toBe(false);
		expect(config.ipfs.publicGatewayUrls).toEqual(['https://a.example', 'https://b.example:8443']);
		expect(config.ipfs.publicGatewayRps).toBe(0.5);
		expect(config.ipfs.dedicatedGatewayRps).toBe(5);
		expect(config.ipfs.publicGatewayMaxConcurrent).toBe(64);
		expect(config.ipfs.dedicatedGatewayMaxConcurrent).toBe(16);
		expect(config.ipfs.maxDocumentBytes).toBe(1_048_576);
		expect(config.parseOptions.ipfsRequestTimeoutMs).toBe(8_000);
		expect(config.ipfs.dedicatedGatewayUrl).toBe(DEDICATED);
		expect(config.ipfs.dedicatedGatewayTokenHeader).toBe('authorization');
	});

	test('an empty gateway list means no public pool', () => {
		expect(loadWorkerConfig({ WORKERS_IPFS_GATEWAYS: '' }).ipfs.publicGatewayUrls).toEqual([]);
		expect(loadWorkerConfig({ WORKERS_IPFS_GATEWAYS: ' , ' }).ipfs.publicGatewayUrls).toEqual([]);
	});

	test('an empty or blank dedicated gateway URL means no dedicated gateway', () => {
		for (const value of ['', '   ']) {
			expect(
				loadWorkerConfig({ WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: value }).ipfs.dedicatedGatewayUrl
			).toBeUndefined();
		}
	});

	test('a gateway that is not an http URL refuses to start', () => {
		expect(() => loadWorkerConfig({ WORKERS_IPFS_GATEWAYS: 'not-a-url' })).toThrow(
			/WORKERS_IPFS_GATEWAYS/
		);
		expect(() =>
			loadWorkerConfig({ WORKERS_IPFS_GATEWAYS: 'https://ipfs.example,ftp://files.example' })
		).toThrow(/WORKERS_IPFS_GATEWAYS/);
		expect(() => loadWorkerConfig({ WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: 'not-a-url' })).toThrow(
			/WORKERS_PARSE_IPFS_GATEWAY_BASE_URL/
		);
	});

	test('an invalid URL error does not repeat the configured value', () => {
		const error = loadError({ WORKERS_IPFS_GATEWAYS: `${SENTINEL}-not-a-url` });
		expect(error.message).toContain('WORKERS_IPFS_GATEWAYS');
		expectNoSentinel(error);
	});

	test('rates, caps and the block cap are range checked', () => {
		const cases: Array<[string, string]> = [
			['WORKERS_IPFS_GATEWAY_RPS', '0.09'],
			['WORKERS_IPFS_GATEWAY_RPS', '50.1'],
			['WORKERS_IPFS_DEDICATED_GATEWAY_RPS', '0.09'],
			['WORKERS_IPFS_DEDICATED_GATEWAY_RPS', '200.1'],
			['WORKERS_IPFS_GATEWAY_MAX_CONCURRENT', '0'],
			['WORKERS_IPFS_GATEWAY_MAX_CONCURRENT', '65'],
			['WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT', '0'],
			['WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT', '129'],
			['WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT', '2.5'],
			['WORKERS_IPFS_MAX_DOCUMENT_BYTES', '1023'],
			['WORKERS_IPFS_MAX_DOCUMENT_BYTES', '1048577'],
			['WORKERS_IPFS_FETCH_ENABLED', 'no'],
		];
		for (const [key, value] of cases) {
			expect(() => loadWorkerConfig({ [key]: value })).toThrow(new RegExp(key));
		}
		const bounds = loadWorkerConfig({
			WORKERS_IPFS_GATEWAY_RPS: '0.1',
			WORKERS_IPFS_DEDICATED_GATEWAY_RPS: '200',
			WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT: '128',
			WORKERS_IPFS_MAX_DOCUMENT_BYTES: '1024',
		}).ipfs;
		expect(bounds.publicGatewayRps).toBe(0.1);
		expect(bounds.dedicatedGatewayRps).toBe(200);
		expect(bounds.dedicatedGatewayMaxConcurrent).toBe(128);
		expect(bounds.maxDocumentBytes).toBe(1_024);
	});
});

describe('dedicated gateway token (FR-36, FR-37)', () => {
	test('a token with no dedicated gateway URL fails and names both settings', () => {
		for (const url of [undefined, '', '  ']) {
			const error = loadError({
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: SENTINEL,
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: url,
			});
			expect(error.message).toContain('WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN');
			expect(error.message).toContain('WORKERS_PARSE_IPFS_GATEWAY_BASE_URL');
			expectNoSentinel(error);
		}
	});

	test('an empty or blank token is unset, with or without a dedicated gateway', () => {
		for (const token of ['', '   ']) {
			expect(
				loadWorkerConfig({ WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: token }).ipfs.dedicatedGatewayToken
			).toBeUndefined();
			expect(
				loadWorkerConfig({
					WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: token,
					WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: DEDICATED,
				}).ipfs.dedicatedGatewayToken
			).toBeUndefined();
		}
	});

	test('a token is trimmed and held only in the ipfs section', () => {
		const config = loadWorkerConfig({
			WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: DEDICATED,
			WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: `  ${SENTINEL}  `,
		});
		expect(config.ipfs.dedicatedGatewayToken).toBeInstanceOf(RedactedSecret);
		expect(config.ipfs.dedicatedGatewayToken?.reveal()).toBe(SENTINEL);
		expect(config.ipfs.dedicatedGatewayTokenHeader).toBe('x-pinata-gateway-token');
		expect(JSON.stringify(config.env)).not.toContain(SENTINEL);
		expect(JSON.stringify(config.parseOptions)).not.toContain(SENTINEL);
	});

	test('the configuration serializes and prints the token as [redacted]', () => {
		const config = loadWorkerConfig({
			WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: DEDICATED,
			WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: SENTINEL,
		});
		const json = JSON.stringify(config);
		expect(json).not.toContain(SENTINEL);
		expect(JSON.parse(json).ipfs.dedicatedGatewayToken).toBe('[redacted]');
		expect(Bun.inspect(config)).not.toContain(SENTINEL);
		expect(`${config.ipfs.dedicatedGatewayToken}`).toBe('[redacted]');
		expect(Object.keys(config.ipfs.dedicatedGatewayToken ?? {})).toEqual([]);
	});

	test('a token with a line feed, a non-printable or non-ASCII character fails without echoing it', () => {
		for (const token of [`${SENTINEL}\nsecond-line`, `${SENTINEL}\u0007`, `${SENTINEL}é`]) {
			const error = loadError({
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: DEDICATED,
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: token,
			});
			expect(error.message).toContain('WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN');
			expect(error.message).toContain('printable ASCII');
			expectNoSentinel(error);
		}
	});

	test('a token longer than 4,096 characters fails without echoing it; 4,096 is accepted', () => {
		const long = SENTINEL.padEnd(4_097, 'x');
		const error = loadError({
			WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: DEDICATED,
			WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: long,
		});
		expect(error.message).toContain('WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN');
		expect(error.message).toContain('4096');
		expectNoSentinel(error);
		expectNoSentinel(error, long.slice(0, 64));

		const atLimit = SENTINEL.padEnd(4_096, 'x');
		expect(
			loadWorkerConfig({
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: DEDICATED,
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: atLimit,
			}).ipfs.dedicatedGatewayToken?.reveal()
		).toBe(atLimit);
	});

	test('an invalid header name fails, with a token or without', () => {
		for (const header of ['bad header', 'x:token', 'x-tökén', 'accept', 'Host', 'ACCEPT']) {
			for (const token of [undefined, SENTINEL]) {
				const error = loadError({
					WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: DEDICATED,
					WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: token,
					WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER: header,
				});
				expect(error.message).toContain('WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER');
				expectNoSentinel(error);
			}
		}
	});

	test('an empty or blank header name takes the default; any field name is accepted', () => {
		for (const header of ['', '  ']) {
			expect(
				loadWorkerConfig({ WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER: header }).ipfs
					.dedicatedGatewayTokenHeader
			).toBe('x-pinata-gateway-token');
		}
		expect(
			loadWorkerConfig({ WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER: "X-Key!#$%&'*+-.^_`|~9" })
				.ipfs.dedicatedGatewayTokenHeader
		).toBe("X-Key!#$%&'*+-.^_`|~9");
	});

	test('a token, a dedicated gateway and fetching disabled load', () => {
		const config = loadWorkerConfig({
			WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: DEDICATED,
			WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: SENTINEL,
			WORKERS_IPFS_FETCH_ENABLED: 'false',
		});
		expect(config.ipfs.fetchEnabled).toBe(false);
		expect(config.ipfs.dedicatedGatewayToken?.reveal()).toBe(SENTINEL);
	});

	test('the dedicated cap is 32 and the public cap 8 when unset', () => {
		const config = loadWorkerConfig({ WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: DEDICATED });
		expect(config.ipfs.dedicatedGatewayMaxConcurrent).toBe(32);
		expect(config.ipfs.publicGatewayMaxConcurrent).toBe(8);
	});
});
