import { enrichmentPresetSchema } from '@0xintuition/atom-services/contracts';
import { z } from 'zod/v4';
import { PROCESSING_SCOPE_PRESETS, type ProcessingScopePreset } from './processing-scope';

export const DEFAULT_IPFS_PUBLIC_GATEWAYS = [
	'https://ipfs.filebase.io',
	'https://gateway.pinata.cloud',
] as const;
export const DEFAULT_IPFS_TOKEN_HEADER = 'x-pinata-gateway-token';
export const DEFAULT_IPFS_REQUEST_TIMEOUT_MS = 15_000;
const IPFS_TOKEN_MAX_LENGTH = 4_096;
/** RFC 9110 field-name characters (`token`). */
const HTTP_FIELD_NAME = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/;
/** Header names the gateway request sets itself. */
const RESERVED_TOKEN_HEADERS = new Set(['accept', 'host']);
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

function blankToUndefined(value: unknown): unknown {
	return typeof value === 'string' && value.trim() === '' ? undefined : value;
}

function isHttpUrl(value: string): boolean {
	return URL.canParse(value) && /^https?:$/.test(new URL(value).protocol);
}

/** An http(s) gateway base URL, returned without trailing slashes. */
const gatewayBaseUrlSchema = z
	.string()
	.url()
	.refine(isHttpUrl, 'Expected an http or https URL')
	.transform((value) => value.replace(/\/+$/, ''));

/**
 * A configured secret. It reveals its value only through `reveal()`: JSON,
 * string conversion and inspection all give `[redacted]` (FR-37).
 */
export class RedactedSecret {
	readonly #value: string;

	constructor(value: string) {
		this.#value = value;
	}

	reveal(): string {
		return this.#value;
	}

	toJSON(): string {
		return '[redacted]';
	}

	toString(): string {
		return '[redacted]';
	}

	[Symbol.for('nodejs.util.inspect.custom')](): string {
		return '[redacted]';
	}
}

/**
 * Settings of the IPFS resolve loop and `kg-resolve-ipfs`. Nothing else reads
 * this section; `parseOptions` carries no gateway URL and no token (FR-7).
 */
export type WorkerIpfsConfig = {
	/** `WORKERS_IPFS_FETCH_ENABLED`; `false` stops every gateway request. */
	fetchEnabled: boolean;
	/** `WORKERS_PARSE_IPFS_GATEWAY_BASE_URL`, no trailing slash; blank is unset. */
	dedicatedGatewayUrl: string | undefined;
	/** Sent only to the dedicated gateway. Serializes as `[redacted]`. */
	dedicatedGatewayToken: RedactedSecret | undefined;
	/** Header name for the token; not a secret. */
	dedicatedGatewayTokenHeader: string;
	dedicatedGatewayRps: number;
	dedicatedGatewayMaxConcurrent: number;
	/** `WORKERS_IPFS_GATEWAYS` in order, no trailing slashes; may be empty. */
	publicGatewayUrls: string[];
	publicGatewayRps: number;
	publicGatewayMaxConcurrent: number;
	maxDocumentBytes: number;
};

export class WorkerConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'WorkerConfigError';
	}
}

/**
 * Validates the token and its header name (FR-36). Errors name the setting and
 * the rule, never the token or any part of it.
 */
function parseDedicatedGatewayAuth(
	source: Record<string, string | undefined>,
	dedicatedGatewayUrl: string | undefined
): { token: RedactedSecret | undefined; header: string } {
	const header =
		source.WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER?.trim() || DEFAULT_IPFS_TOKEN_HEADER;
	if (!HTTP_FIELD_NAME.test(header)) {
		throw new WorkerConfigError(
			"WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER must be a valid HTTP field name: letters, digits and !#$%&'*+-.^_`|~ only."
		);
	}
	if (RESERVED_TOKEN_HEADERS.has(header.toLowerCase())) {
		throw new WorkerConfigError(
			'WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER must not be accept or host: the gateway request sets those itself.'
		);
	}

	const token = source.WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN?.trim();
	if (!token) {
		return { token: undefined, header };
	}
	if (token.length > IPFS_TOKEN_MAX_LENGTH) {
		throw new WorkerConfigError(
			`WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN must be at most ${IPFS_TOKEN_MAX_LENGTH} characters.`
		);
	}
	if (!PRINTABLE_ASCII.test(token)) {
		throw new WorkerConfigError(
			'WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN must contain printable ASCII characters only (0x20 to 0x7E).'
		);
	}
	if (!dedicatedGatewayUrl) {
		throw new WorkerConfigError(
			'WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN requires WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: the token is sent only to the dedicated gateway, and none is set.'
		);
	}
	return { token: new RedactedSecret(token), header };
}

const workerConfigSchema = z
	.object({
		NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
		WORKERS_PORT: z.coerce.number().int().min(1).max(65_535).default(4110),
		WORKERS_PARSE_HEALTH_PORT: z.coerce.number().int().min(1).max(65_535).optional(),
		WORKERS_CLASSIFICATION_HEALTH_PORT: z.coerce.number().int().min(1).max(65_535).optional(),
		WORKERS_ENRICHMENT_HEALTH_PORT: z.coerce.number().int().min(1).max(65_535).optional(),
		WORKERS_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
		WORKERS_LEASE_MS: z.coerce.number().int().min(5_000).max(3_600_000).default(60_000),
		WORKERS_RECONCILE_INTERVAL_MS: z.coerce
			.number()
			.int()
			.min(1_000)
			.max(3_600_000)
			.default(10_000),
		WORKERS_LIVE_RECONNECT_MS: z.coerce.number().int().min(1_000).max(60_000).default(5_000),
		WORKERS_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),
		WORKERS_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(100).default(5),
		WORKERS_RETRY_BASE_MS: z.coerce.number().int().min(100).max(60_000).default(2_000),
		WORKERS_RETRY_MAX_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(300_000),
		WORKERS_WATCHDOG_INTERVAL_MS: z.coerce.number().int().min(1_000).max(300_000).default(10_000),
		WORKERS_WATCHDOG_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(3_600_000).default(120_000),
		WORKERS_CIRCUIT_FAILURE_THRESHOLD: z.coerce.number().int().min(1).max(100).default(5),
		WORKERS_CIRCUIT_RESET_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(60_000),
		WORKERS_PARSE_VERSION: z.string().min(1).max(64).default('v1'),
		WORKERS_ENRICHMENT_VERSION: z.string().min(1).max(64).default('v1'),
		WORKERS_DEFAULT_PRESET: enrichmentPresetSchema.default('default'),
		WORKERS_PROCESSING_SCOPE: z.enum(PROCESSING_SCOPE_PRESETS).default('full'),
		WORKERS_IID_READ_ENABLED: z
			.enum(['true', 'false'])
			.default('false')
			.transform((value) => value === 'true'),
		WORKERS_IID_RESOLUTION_ENABLED: z
			.enum(['true', 'false'])
			.default('false')
			.transform((value) => value === 'true'),
		WORKERS_CACHE_PROVIDER: z.enum(['memory', 'none', 'upstash']).default('memory'),
		WORKERS_MEMORY_CACHE_MAX_ENTRIES: z.coerce.number().int().min(10).default(500),
		WORKERS_CLASSIFICATION_MEMORY_CACHE_MAX_ENTRIES: z.coerce.number().int().min(10).optional(),
		WORKERS_CLASSIFICATION_RESOLVER_CACHE_TTL_MS: z.coerce
			.number()
			.int()
			.min(1_000)
			.max(86_400_000)
			.default(300_000),
		WORKERS_CACHE_HTTP_TIMEOUT_MS: z.coerce.number().int().min(250).max(10_000).default(1_500),
		WORKERS_PARSE_REMOTE_FETCH: z
			.enum(['true', 'false'])
			.default('true')
			.transform((value) => value === 'true'),
		WORKERS_PARSE_ALLOW_HTTP: z
			.enum(['true', 'false'])
			.default('false')
			.transform((value) => value === 'true'),
		WORKERS_PARSE_ALLOW_PRIVATE_NETWORKS: z
			.enum(['true', 'false'])
			.default('false')
			.transform((value) => value === 'true'),
		WORKERS_PARSE_MAX_REDIRECTS: z.coerce.number().int().min(0).max(10).default(3),
		WORKERS_PARSE_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(3_000),
		WORKERS_PARSE_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
		WORKERS_PARSE_IPFS_REQUEST_TIMEOUT_MS: z.coerce
			.number()
			.int()
			.min(100)
			.max(120_000)
			.default(DEFAULT_IPFS_REQUEST_TIMEOUT_MS),
		WORKERS_PARSE_MAX_RESPONSE_BYTES: z.coerce
			.number()
			.int()
			.min(1_024)
			.max(10_485_760)
			.default(1_048_576),
		WORKERS_PARSE_INSPECT_BYTES: z.coerce.number().int().min(256).max(1_048_576).default(262_144),
		WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: z.preprocess(
			blankToUndefined,
			z.string().trim().pipe(gatewayBaseUrlSchema).optional()
		),
		WORKERS_IPFS_FETCH_ENABLED: z
			.enum(['true', 'false'])
			.default('true')
			.transform((value) => value === 'true'),
		WORKERS_IPFS_GATEWAYS: z
			.string()
			.default(DEFAULT_IPFS_PUBLIC_GATEWAYS.join(','))
			.transform((value) =>
				value
					.split(',')
					.map((entry) => entry.trim())
					.filter((entry) => entry.length > 0)
			)
			.pipe(z.array(gatewayBaseUrlSchema)),
		WORKERS_IPFS_GATEWAY_RPS: z.coerce.number().min(0.1).max(50).default(1),
		WORKERS_IPFS_DEDICATED_GATEWAY_RPS: z.coerce.number().min(0.1).max(200).default(20),
		WORKERS_IPFS_GATEWAY_MAX_CONCURRENT: z.coerce.number().int().min(1).max(64).default(8),
		WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT: z.coerce
			.number()
			.int()
			.min(1)
			.max(128)
			.default(32),
		WORKERS_IPFS_MAX_DOCUMENT_BYTES: z.coerce
			.number()
			.int()
			.min(1_024)
			.max(1_048_576)
			.default(262_144),
	})
	.passthrough();

export type WorkerConfig = {
	nodeEnv: 'development' | 'test' | 'production';
	/** Infrastructure credentials stay separate from the provider environment. */
	databaseKgUrl: string | undefined;
	workerId: string;
	healthPort: number;
	parseHealthPort: number;
	classificationHealthPort: number;
	enrichmentHealthPort: number;
	concurrency: number;
	leaseMs: number;
	reconcileIntervalMs: number;
	liveReconnectMs: number;
	shutdownTimeoutMs: number;
	maxAttempts: number;
	retryBaseMs: number;
	retryMaxMs: number;
	watchdogIntervalMs: number;
	watchdogTimeoutMs: number;
	circuitFailureThreshold: number;
	circuitResetMs: number;
	parseVersion: string;
	enrichmentVersion: string;
	defaultPreset: z.infer<typeof enrichmentPresetSchema>;
	processingScope: ProcessingScopePreset;
	iidReadEnabled: boolean;
	iidResolutionEnabled: boolean;
	cacheProvider: 'memory' | 'none' | 'upstash';
	memoryCacheMaxEntries: number;
	classificationMemoryCacheMaxEntries: number;
	classificationResolverCacheTtlMs: number;
	cacheHttpTimeoutMs: number;
	parseOptions: {
		remoteFetch: boolean;
		allowHttp: boolean;
		allowPrivateNetworks: boolean;
		maxRedirects: number;
		connectTimeoutMs: number;
		requestTimeoutMs: number;
		ipfsRequestTimeoutMs: number;
		maxResponseBytes: number;
		inspectBytes: number;
	};
	ipfs: WorkerIpfsConfig;
	env: Record<string, string | undefined>;
};

export const PROCESSING_SECRET_ENV_KEYS = [
	'BRANDFETCH_API_KEY',
	'CANOPY_API_KEY',
	'COINGECKO_API_KEY',
	'ETHERSCAN_API_KEY',
	'GITHUB_TOKEN',
	'GOOGLE_PLACES_API_KEY',
	'PODCAST_INDEX_API_KEY',
	'PODCAST_INDEX_API_SECRET',
	'SPOTIFY_CLIENT_ID',
	'SPOTIFY_CLIENT_SECRET',
	'SPOTIFY_MARKET',
	'TMDB_API_KEY',
	'UPSTASH_REDIS_REST_TOKEN',
	'UPSTASH_REDIS_REST_URL',
	'X_BEARER_TOKEN',
	'YOUTUBE_API_KEY',
] as const;

export function pickProcessingEnv(
	source: Record<string, string | undefined>
): Record<string, string | undefined> {
	const picked: Record<string, string | undefined> = {};
	for (const key of PROCESSING_SECRET_ENV_KEYS) {
		if (source[key] !== undefined) {
			picked[key] = source[key];
		}
	}
	return picked;
}

export function loadWorkerConfig(
	source: Record<string, string | undefined> = process.env
): WorkerConfig {
	const parsed = workerConfigSchema.parse(source);
	const dedicatedGatewayUrl = parsed.WORKERS_PARSE_IPFS_GATEWAY_BASE_URL;
	const dedicatedGatewayAuth = parseDedicatedGatewayAuth(source, dedicatedGatewayUrl);

	return {
		nodeEnv: parsed.NODE_ENV,
		databaseKgUrl: source.DATABASE_KG_URL?.trim() || undefined,
		workerId:
			source.WORKERS_ID?.trim() ||
			`${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
		healthPort: parsed.WORKERS_PORT,
		parseHealthPort: parsed.WORKERS_PARSE_HEALTH_PORT ?? parsed.WORKERS_PORT,
		classificationHealthPort: parsed.WORKERS_CLASSIFICATION_HEALTH_PORT ?? parsed.WORKERS_PORT + 2,
		enrichmentHealthPort: parsed.WORKERS_ENRICHMENT_HEALTH_PORT ?? parsed.WORKERS_PORT + 1,
		concurrency: parsed.WORKERS_CONCURRENCY,
		leaseMs: parsed.WORKERS_LEASE_MS,
		reconcileIntervalMs: parsed.WORKERS_RECONCILE_INTERVAL_MS,
		liveReconnectMs: parsed.WORKERS_LIVE_RECONNECT_MS,
		shutdownTimeoutMs: parsed.WORKERS_SHUTDOWN_TIMEOUT_MS,
		maxAttempts: parsed.WORKERS_MAX_ATTEMPTS,
		retryBaseMs: parsed.WORKERS_RETRY_BASE_MS,
		retryMaxMs: parsed.WORKERS_RETRY_MAX_MS,
		watchdogIntervalMs: parsed.WORKERS_WATCHDOG_INTERVAL_MS,
		watchdogTimeoutMs: parsed.WORKERS_WATCHDOG_TIMEOUT_MS,
		circuitFailureThreshold: parsed.WORKERS_CIRCUIT_FAILURE_THRESHOLD,
		circuitResetMs: parsed.WORKERS_CIRCUIT_RESET_MS,
		parseVersion: parsed.WORKERS_PARSE_VERSION,
		enrichmentVersion: parsed.WORKERS_ENRICHMENT_VERSION,
		defaultPreset: parsed.WORKERS_DEFAULT_PRESET,
		processingScope: parsed.WORKERS_PROCESSING_SCOPE,
		iidReadEnabled: parsed.WORKERS_IID_READ_ENABLED,
		iidResolutionEnabled: parsed.WORKERS_IID_RESOLUTION_ENABLED,
		cacheProvider: parsed.WORKERS_CACHE_PROVIDER,
		memoryCacheMaxEntries: parsed.WORKERS_MEMORY_CACHE_MAX_ENTRIES,
		classificationMemoryCacheMaxEntries:
			parsed.WORKERS_CLASSIFICATION_MEMORY_CACHE_MAX_ENTRIES ??
			parsed.WORKERS_MEMORY_CACHE_MAX_ENTRIES,
		classificationResolverCacheTtlMs: parsed.WORKERS_CLASSIFICATION_RESOLVER_CACHE_TTL_MS,
		cacheHttpTimeoutMs: parsed.WORKERS_CACHE_HTTP_TIMEOUT_MS,
		parseOptions: {
			remoteFetch: parsed.WORKERS_PARSE_REMOTE_FETCH,
			allowHttp: parsed.WORKERS_PARSE_ALLOW_HTTP,
			allowPrivateNetworks: parsed.WORKERS_PARSE_ALLOW_PRIVATE_NETWORKS,
			maxRedirects: parsed.WORKERS_PARSE_MAX_REDIRECTS,
			connectTimeoutMs: parsed.WORKERS_PARSE_CONNECT_TIMEOUT_MS,
			requestTimeoutMs: parsed.WORKERS_PARSE_REQUEST_TIMEOUT_MS,
			ipfsRequestTimeoutMs: parsed.WORKERS_PARSE_IPFS_REQUEST_TIMEOUT_MS,
			maxResponseBytes: parsed.WORKERS_PARSE_MAX_RESPONSE_BYTES,
			inspectBytes: parsed.WORKERS_PARSE_INSPECT_BYTES,
		},
		ipfs: {
			fetchEnabled: parsed.WORKERS_IPFS_FETCH_ENABLED,
			dedicatedGatewayUrl,
			dedicatedGatewayToken: dedicatedGatewayAuth.token,
			dedicatedGatewayTokenHeader: dedicatedGatewayAuth.header,
			dedicatedGatewayRps: parsed.WORKERS_IPFS_DEDICATED_GATEWAY_RPS,
			dedicatedGatewayMaxConcurrent: parsed.WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT,
			publicGatewayUrls: parsed.WORKERS_IPFS_GATEWAYS,
			publicGatewayRps: parsed.WORKERS_IPFS_GATEWAY_RPS,
			publicGatewayMaxConcurrent: parsed.WORKERS_IPFS_GATEWAY_MAX_CONCURRENT,
			maxDocumentBytes: parsed.WORKERS_IPFS_MAX_DOCUMENT_BYTES,
		},
		env: pickProcessingEnv(source),
	};
}
