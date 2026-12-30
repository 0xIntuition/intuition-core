export type ApiAuthMode = 'open' | 'public-read' | 'gated';

export type ApiConfig = {
	port: number;
	databaseKgUrl: string;
	/** Comma-separated allowed CORS origins; empty means allow all (dev). */
	allowedOrigins: string[];
	/**
	 * Endpoint gating:
	 * - `public-read` (default): GET endpoints are open; writes require an API key.
	 * - `gated`: every endpoint requires an API key.
	 * - `open`: nothing requires a key (local dev); writes are unattributed.
	 */
	authMode: ApiAuthMode;
	/**
	 * Default requests-per-minute per caller (API key, or IP for anonymous
	 * reads). 0 disables rate limiting. Keys can carry their own override.
	 */
	rateLimitRpm: number;
	/**
	 * Trust the x-forwarded-for header for anonymous rate-limit buckets. Only
	 * enable behind a reverse proxy that overwrites the header — otherwise
	 * clients can mint a fresh bucket per request and bypass limits entirely.
	 */
	trustProxy: boolean;
	/**
	 * Expose the additive semantic atom envelope on read endpoints. Default-off
	 * until identity/context ingestion and consumer compatibility are verified.
	 */
	atomSemanticReadsEnabled: boolean;
	/**
	 * Public IPFS gateway that `display.image` URLs point at, without a
	 * trailing slash. Written into responses for every client, so it must not
	 * hold a credential.
	 */
	ipfsGatewayBaseUrl: string;
};

export const DEFAULT_API_IPFS_GATEWAY_BASE_URL = 'https://ipfs.io';

/**
 * `API_IPFS_GATEWAY_BASE_URL`: blank means the default. The error names the
 * setting and never repeats the value, which could hold a credential.
 */
export function parseIpfsGatewayBaseUrl(raw: string | undefined): string {
	const value = raw?.trim() || DEFAULT_API_IPFS_GATEWAY_BASE_URL;
	const url = URL.canParse(value) ? new URL(value) : undefined;
	if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
		throw new Error('API_IPFS_GATEWAY_BASE_URL must be an http or https URL');
	}
	if (url.username || url.password || url.search || url.hash) {
		throw new Error(
			'API_IPFS_GATEWAY_BASE_URL must not contain credentials, a query or a fragment: it is served to every client'
		);
	}
	return value.replace(/\/+$/, '');
}

function parseAuthMode(raw: string | undefined): ApiAuthMode {
	const mode = (raw ?? 'public-read').trim().toLowerCase();
	if (mode === 'open' || mode === 'public-read' || mode === 'gated') {
		return mode;
	}
	throw new Error(`API_AUTH must be one of: open, public-read, gated (got "${raw}")`);
}

export function parseBooleanFlag(raw: string | undefined, name: string): boolean {
	const normalized = (raw ?? 'false').trim().toLowerCase();
	if (normalized === 'true' || normalized === '1') {
		return true;
	}
	if (normalized === 'false' || normalized === '0' || normalized === '') {
		return false;
	}
	throw new Error(`${name} must be true, false, 1, or 0 (got "${raw}")`);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): ApiConfig {
	const databaseKgUrl = env.DATABASE_KG_URL?.trim();
	if (!databaseKgUrl) {
		throw new Error('DATABASE_KG_URL must be set');
	}

	return {
		port: Number.parseInt(env.API_PORT ?? '3000', 10),
		databaseKgUrl,
		allowedOrigins: (env.API_ALLOWED_ORIGINS ?? '')
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean),
		authMode: parseAuthMode(env.API_AUTH),
		rateLimitRpm: Number.parseInt(env.API_RATE_LIMIT_RPM ?? '120', 10),
		trustProxy: (env.API_TRUST_PROXY ?? '').trim() === '1',
		atomSemanticReadsEnabled: parseBooleanFlag(
			env.API_ATOM_SEMANTIC_READS_ENABLED,
			'API_ATOM_SEMANTIC_READS_ENABLED'
		),
		ipfsGatewayBaseUrl: parseIpfsGatewayBaseUrl(env.API_IPFS_GATEWAY_BASE_URL),
	};
}
