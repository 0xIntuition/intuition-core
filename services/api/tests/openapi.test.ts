/**
 * `docs/openapi.yaml` is the public contract of the query API. The repository
 * has no OpenAPI linter, so this test parses the document, checks its overall
 * shape and every internal `$ref`, and checks that `display` describes the
 * fields the atom mappers return (FR-28, AC-33).
 */
import { describe, expect, test } from 'bun:test';
import { presentAtom } from '../src/atom-view';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const document = Bun.YAML.parse(
	await Bun.file(new URL('../../../docs/openapi.yaml', import.meta.url)).text()
) as JsonObject;

function asObject(value: Json | undefined, at: string): JsonObject {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new Error(`${at} is not an object`);
	}
	return value;
}

/** Follows a local JSON pointer such as `#/components/schemas/Atom`. */
function resolvePointer(ref: string): Json | undefined {
	if (!ref.startsWith('#/')) {
		return undefined;
	}
	let current: Json | undefined = document;
	for (const raw of ref.slice(2).split('/')) {
		const key = raw.replaceAll('~1', '/').replaceAll('~0', '~');
		if (typeof current !== 'object' || current === null || Array.isArray(current)) {
			return undefined;
		}
		current = current[key];
	}
	return current;
}

function collectRefs(value: Json, at: string, out: { ref: string; at: string }[] = []) {
	if (Array.isArray(value)) {
		for (const [index, entry] of value.entries()) {
			collectRefs(entry, `${at}/${index}`, out);
		}
	} else if (typeof value === 'object' && value !== null) {
		for (const [key, entry] of Object.entries(value)) {
			if (key === '$ref' && typeof entry === 'string') {
				out.push({ ref: entry, at });
			} else {
				collectRefs(entry, `${at}/${key}`, out);
			}
		}
	}
	return out;
}

const schemas = asObject(asObject(document.components, 'components').schemas, 'schemas');

describe('docs/openapi.yaml', () => {
	test('parses as an OpenAPI 3.1 document with paths and component schemas', () => {
		expect(String(document.openapi)).toMatch(/^3\.1\.\d+$/);
		const info = asObject(document.info, 'info');
		expect(typeof info.title).toBe('string');
		expect(typeof info.version).toBe('string');
		const paths = asObject(document.paths, 'paths');
		expect(Object.keys(paths).length).toBeGreaterThan(0);
		for (const [path, item] of Object.entries(paths)) {
			expect(path.startsWith('/')).toBe(true);
			for (const [method, operation] of Object.entries(asObject(item, path))) {
				const responses = asObject(asObject(operation, `${path} ${method}`).responses, method);
				expect(Object.keys(responses).length, `${method} ${path}`).toBeGreaterThan(0);
			}
		}
	});

	test('every $ref points at a definition in the document', () => {
		const refs = collectRefs(document, '#');
		expect(refs.length).toBeGreaterThan(0);
		const broken = refs.filter(({ ref }) => resolvePointer(ref) === undefined);
		expect(broken).toEqual([]);
	});

	test('AtomDisplay describes name, description, image and imageUri as optional strings', () => {
		const display = asObject(schemas.AtomDisplay, 'AtomDisplay');
		expect(display.type).toBe('object');
		expect(display.additionalProperties).toBe(false);
		expect(display.required).toBeUndefined();
		const properties = asObject(display.properties, 'AtomDisplay.properties');
		expect(Object.keys(properties).sort()).toEqual(['description', 'image', 'imageUri', 'name']);
		for (const [name, property] of Object.entries(properties)) {
			expect(asObject(property, name).type, name).toBe('string');
		}
		expect(String(asObject(properties.image, 'image').description)).toContain(
			'API_IPFS_GATEWAY_BASE_URL'
		);
		expect(String(asObject(properties.imageUri, 'imageUri').description)).toContain('ipfs://');
		expect(String(display.description)).toContain('API_ATOM_SEMANTIC_READS_ENABLED');
	});

	test('display is an optional field of list items, atoms and expanded term summaries', () => {
		const ref = '#/components/schemas/AtomDisplay';
		const listItem = asObject(schemas.AtomListItem, 'AtomListItem');
		expect(asObject(asObject(listItem.properties, 'properties').display, 'display')).toEqual({
			$ref: ref,
		});
		expect(listItem.required).not.toContain('display');
		// `Atom` extends the list item.
		expect(JSON.stringify(schemas.Atom)).toContain('#/components/schemas/AtomListItem');
		const term = asObject(schemas.TermSummary, 'TermSummary');
		expect(asObject(asObject(term.properties, 'properties').display, 'display')).toEqual({
			$ref: ref,
		});
	});

	test('the mapper returns no display field the schema does not describe', () => {
		const properties = Object.keys(
			asObject(asObject(schemas.AtomDisplay, 'AtomDisplay').properties, 'properties')
		);
		const view = presentAtom({
			rawType: 'ipfs_uri',
			data: 'ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku',
			classificationType: 'Thing',
			dataResolved: {
				name: 'Ada',
				description: 'Mathematician',
				image: 'ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku/a.png',
			},
		});
		expect(Object.keys(view.display ?? {}).sort()).toEqual([...properties].sort());
	});
});
