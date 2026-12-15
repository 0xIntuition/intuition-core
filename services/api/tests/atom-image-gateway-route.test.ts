import { expect, spyOn, test } from 'bun:test';
import * as database from '@0xintuition/database-kg';
import { createApp } from '../src/app';

// Regression: the HTTP routes must pass the configured API_IPFS_GATEWAY_BASE_URL
// to the atom view (FR-28), not fall back to the default gateway.
const CID = 'bafkreifa2nporvzu7nwsesc63yb5jfrxtdvtgb3wdil4njcvnaqhmc2dmi';
const ATOM = {
	id: '0xa632a94306ab1d56911cff8c06473659a7caa2dfec6de3921bc23ec8ebf96ced',
	rawType: 'ipfs_uri',
	data: `ipfs://${CID}`,
	dataHex: null,
	dataResolved: {
		'@context': 'https://schema.org',
		'@type': 'Thing',
		name: 'has type',
		image: `ipfs://${CID}/avatar.png`,
	},
	classificationType: 'Thing',
	classificationStatus: 'completed',
	createdAt: '2026-12-04T00:00:00.000Z',
};

function stubConnection(rows: unknown[]) {
	const query = {
		from: () => query,
		where: () => query,
		orderBy: () => query,
		limit: () => query,
		offset: () => query,
		execute: async () => rows,
	};
	return spyOn(database, 'createKgConnection').mockReturnValue({
		db: { select: () => query },
	} as unknown as ReturnType<typeof database.createKgConnection>);
}

for (const [label, configured, expectedBase] of [
	['configured gateway', 'https://images.example', 'https://images.example'],
	['default gateway', undefined, 'https://ipfs.io'],
] as const) {
	test(`atom list route resolves ipfs:// images through the ${label}`, async () => {
		const connection = stubConnection([ATOM]);
		try {
			const { app } = createApp({
				port: 3000,
				databaseKgUrl: 'unused',
				allowedOrigins: [],
				authMode: 'open',
				rateLimitRpm: 0,
				trustProxy: false,
				atomSemanticReadsEnabled: true,
				ipfsGatewayBaseUrl: configured ?? 'https://ipfs.io',
			});
			const response = await app.request('/api/iids/int:wd:film:Q188035/atoms');
			expect(response.status).toBe(200);
			const body = (await response.json()) as {
				data: Array<{ display?: { image?: string; imageUri?: string } }>;
			};
			expect(body.data[0]?.display?.image).toBe(`${expectedBase}/ipfs/${CID}/avatar.png`);
			expect(body.data[0]?.display?.imageUri).toBe(`ipfs://${CID}/avatar.png`);
		} finally {
			connection.mockRestore();
		}
	});
}
