import { describe, expect, test } from 'bun:test';
import { DEFAULT_API_IPFS_GATEWAY_BASE_URL, loadConfig, parseBooleanFlag } from '../src/config';

describe('semantic atom read configuration', () => {
	test('is default-off', () => {
		expect(loadConfig({ DATABASE_KG_URL: 'postgres://test' }).atomSemanticReadsEnabled).toBe(false);
	});

	test('accepts explicit boolean values', () => {
		for (const value of ['true', 'TRUE', '1']) {
			expect(parseBooleanFlag(value, 'FLAG')).toBe(true);
		}
		for (const value of ['false', 'FALSE', '0', '', undefined]) {
			expect(parseBooleanFlag(value, 'FLAG')).toBe(false);
		}
	});

	test('rejects ambiguous values instead of accidentally enabling exposure', () => {
		expect(() => parseBooleanFlag('yes', 'FLAG')).toThrow('FLAG must be true, false, 1, or 0');
	});
});

describe('IPFS gateway base URL configuration', () => {
	const base = { DATABASE_KG_URL: 'postgres://test' };

	test('defaults to https://ipfs.io, also when blank', () => {
		expect(DEFAULT_API_IPFS_GATEWAY_BASE_URL).toBe('https://ipfs.io');
		for (const value of [undefined, '', '  ']) {
			expect(loadConfig({ ...base, API_IPFS_GATEWAY_BASE_URL: value }).ipfsGatewayBaseUrl).toBe(
				'https://ipfs.io'
			);
		}
	});

	test('reads the configured gateway without a trailing slash', () => {
		expect(
			loadConfig({ ...base, API_IPFS_GATEWAY_BASE_URL: ' https://gateway.example// ' })
				.ipfsGatewayBaseUrl
		).toBe('https://gateway.example');
		expect(
			loadConfig({ ...base, API_IPFS_GATEWAY_BASE_URL: 'https://gateway.example/prefix' })
				.ipfsGatewayBaseUrl
		).toBe('https://gateway.example/prefix');
	});

	test('refuses a value that is not a public http URL, without repeating it', () => {
		for (const value of [
			'not-a-url-secret-value',
			'ftp://files.example/secret-value',
			'https://user:secret-value@gateway.example',
			'https://gateway.example/?key=secret-value',
			'https://gateway.example/#secret-value',
		]) {
			let message = '';
			try {
				loadConfig({ ...base, API_IPFS_GATEWAY_BASE_URL: value });
			} catch (error) {
				message = error instanceof Error ? error.message : String(error);
			}
			expect(message).toContain('API_IPFS_GATEWAY_BASE_URL');
			expect(message).not.toContain('secret-value');
		}
	});
});
