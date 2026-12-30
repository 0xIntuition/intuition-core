/**
 * Gateway secrecy (FR-37, AC-42, and the API mapping clause of AC-9).
 *
 * The dedicated gateway token is a sentinel that exists only in this file.
 * The suite runs the parse worker, the resolve loop (claim and resolve,
 * requeue and predicate steps, shutdown), `kg-resolve-ipfs` (dry run, `--yes`,
 * slice mode and a partial report after SIGTERM), the worker health server and
 * the API atom mappings, against a dedicated gateway mock that echoes the
 * request header back in every way it can: in an `x-echo` response header, in
 * a 401 body, in `Content-Type`, in `Retry-After` and in a mismatching block.
 * Every request goes through the real `fetchRemoteBytes` with an injected
 * fetcher and resolver, so no real host is contacted.
 *
 * Then it searches every output Core produces for the sentinel: captured log
 * entries at every level and anything written to the console, the metrics
 * text, every health endpoint, every printed command line, the options
 * `parseAtom` received, the JSON and inspected forms of `WorkerConfig` and of
 * the gateway pools, every stored row, and the API mappings of every atom.
 *
 * Stored rows: with `DATABASE_KG_URL` set, the scenario runs on a throwaway
 * Postgres database with the real actions and reads every table of the `kg`
 * schema back as text, plus a byte search over `kg.ipfs_documents.block`.
 * Without it, the same scenario runs on an in-memory model of the actions, and
 * the search covers its final state and every argument and result the actions
 * were called with.
 *
 * To cover a new output, push its text to `outputs` with a label (see
 * `collect`). The search runs once, at the end, over everything collected.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parseAtom } from '@0xintuition/atom-parser/parse';
import { fetchRemoteBytes } from '@0xintuition/atom-parser/remote';
import type { ParseOptions } from '@0xintuition/atom-parser/types';
import {
	exposeAtomDetailView,
	exposeAtomListView,
	exposeExpandedAtomTerm,
} from '../services/api/src/atom-view';
import {
	createIpfsGatewayPool,
	type IpfsFetchBytes,
	type IpfsGatewayPool,
	ManualIpfsResolverClock,
} from '../services/workers/src/core/ipfs-resolver';
import type { CompactParseResult } from '../services/workers/src/core/parse';
import {
	createKgParseNodeHandler,
	KG_PARSE_ACTIONS,
	type KgParseActions,
} from '../services/workers/src/kg/atom-parsing/index';
import {
	RESOLVE_IPFS_ACTIONS,
	type ResolveIpfsActions,
	runResolveIpfs,
	runResolveIpfsCommand,
} from '../services/workers/src/kg/commands/resolve-ipfs';
import type { KgIpfsResolveActions } from '../services/workers/src/kg/ipfs-resolve/actions';
import {
	runKgIpfsResolveLoop,
	runKgIpfsResolveTick,
} from '../services/workers/src/kg/ipfs-resolve/index';
import {
	createInMemoryIpfsResolveKg,
	rawIpfsBlock,
	runClockWhileIdle,
	trackActionsInFlight,
} from '../services/workers/src/kg/ipfs-resolve/testing';
import { CircuitBreaker } from '../services/workers/src/shared/circuit-breaker';
import { loadWorkerConfig } from '../services/workers/src/shared/config';
import {
	createKgTestDatabase,
	insertKgTestNodes,
	type KgTestDatabase,
	kgTestNodeId,
	kgTestServerUrl,
} from '../services/workers/src/shared/kg-test-db';
import { startLifecycleServer } from '../services/workers/src/shared/lifecycle';
import type { Logger } from '../services/workers/src/shared/logger';
import { WorkerMetrics } from '../services/workers/src/shared/metrics';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The gateway token. It exists only in this file. */
const SENTINEL = 'tok-SENTINEL-7d1f';
const SENTINEL_HEX = Buffer.from(SENTINEL, 'utf8').toString('hex');
const DEDICATED_HOST = 'dedicated.example';
const DEDICATED = `https://${DEDICATED_HOST}`;
const TOKEN_HEADER = 'x-pinata-gateway-token';
const RAW = 'application/vnd.ipld.raw';
const START = 1_800_000_000_000;

/** AC-9: a dedicated gateway URL that holds a credential in its user info and path. */
const CREDENTIAL = 's3cr3t-token';
const CREDENTIAL_URL = `https://user:${CREDENTIAL}@gateway.example/key/${CREDENTIAL}`;

const BASE_ENV: Record<string, string> = {
	WORKERS_ID: 'gateway-secrecy-test',
	WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: DEDICATED,
	WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: SENTINEL,
	// The dedicated gateway alone, so every request reaches the echoing mock.
	WORKERS_IPFS_GATEWAYS: '',
	WORKERS_IPFS_MAX_DOCUMENT_BYTES: '1024',
	WORKERS_PARSE_IPFS_REQUEST_TIMEOUT_MS: '1000',
	WORKERS_CIRCUIT_FAILURE_THRESHOLD: '100',
	WORKERS_PARSE_REMOTE_FETCH: 'false',
};

const id = (n: number) => kgTestNodeId(n);
const thing = (name: string) => ({ '@context': 'https://schema.org', '@type': 'Thing', name });

/** A dag-pb CIDv1 from the synthetic fixtures, for the no-raw-support case. */
const DAG_PB_CID = (
	JSON.parse(
		readFileSync(
			new URL(
				'./fixtures/legacy-mainnet/synthetic/blocks/dag-pb-single-block.json',
				import.meta.url
			),
			'utf8'
		)
	) as { cidV1: string }
).cidV1;

// ---------------------------------------------------------------------------
// The echoing dedicated gateway
// ---------------------------------------------------------------------------

type Answer =
	| { kind: 'response'; build: (echo: string) => Response }
	| { kind: 'timeout' }
	| { kind: 'network_error' }
	| { kind: 'hang'; onRequest: () => void };

type SeenRequest = { url: string; host: string; cid: string; headers: Record<string, string> };

function response(
	status: number,
	body: BodyInit | null,
	headers: Record<string, string>,
	echo: string
): Response {
	return new Response(body, { status, headers: { 'x-echo': echo, ...headers } });
}

function createDedicatedGateway() {
	const answers = new Map<string, Answer>();
	const seen: SeenRequest[] = [];
	const transport = {
		fetcher: async (input: string, init?: RequestInit): Promise<Response> => {
			const url = new URL(input);
			const headers: Record<string, string> = {};
			new Headers(init?.headers).forEach((value, name) => {
				headers[name] = value;
			});
			const cid = url.pathname.split('/ipfs/')[1] ?? '';
			seen.push({ url: input, host: url.host, cid, headers });
			if (url.host !== DEDICATED_HOST) {
				throw new Error(`unexpected host ${url.host}`);
			}
			const echo = headers[TOKEN_HEADER] ?? '';
			const answer = answers.get(cid) ?? {
				kind: 'response',
				build: (value: string) => response(404, `missing ${value}`, {}, value),
			};
			switch (answer.kind) {
				case 'response':
					return answer.build(echo);
				case 'network_error':
					throw new Error(`connect ECONNREFUSED while sending ${echo}`);
				case 'timeout':
				case 'hang':
					if (answer.kind === 'hang') {
						setTimeout(answer.onRequest, 0);
					}
					return new Promise<Response>((_, reject) => {
						init?.signal?.addEventListener('abort', () => reject(new Error(`aborted ${echo}`)), {
							once: true,
						});
					});
			}
		},
		resolve: async () => [{ address: '93.184.216.34', family: 4 }],
	};
	/**
	 * The real `fetchRemoteBytes` over the mock transport. Its deadline is a
	 * real timer, so the clock driver must not move the injected clock while
	 * a request is open: `idle()` says when none is.
	 */
	let open = 0;
	const fetchBytes: IpfsFetchBytes = async (url, policy, options) => {
		open += 1;
		try {
			return await fetchRemoteBytes(url, policy, { ...options, ...transport });
		} finally {
			open -= 1;
		}
	};
	return { answers, seen, fetchBytes, idle: () => open === 0 };
}

// ---------------------------------------------------------------------------
// Output collection and the search
// ---------------------------------------------------------------------------

type Output = { label: string; text: string };

function safeJson(value: unknown): string {
	const seen = new WeakSet<object>();
	return JSON.stringify(value, (_key, entry: unknown) => {
		if (entry instanceof Uint8Array) {
			// latin1 maps each byte to one character, so a substring search is a byte search.
			return `bytes:${Buffer.from(entry).toString('latin1')}`;
		}
		if (typeof entry === 'bigint') {
			return entry.toString();
		}
		if (typeof entry === 'function') {
			return `[function ${entry.name}]`;
		}
		if (entry instanceof Error) {
			return { name: entry.name, message: entry.message, stack: entry.stack };
		}
		if (typeof entry === 'object' && entry !== null) {
			if (seen.has(entry)) {
				return '[circular]';
			}
			seen.add(entry);
		}
		return entry;
	});
}

function capturingLogger(sink: { level: string; message: string; context: unknown }[]): Logger {
	const make = (base: Record<string, unknown>): Logger => {
		const emit = (level: string) => (message: string, context?: Record<string, unknown>) =>
			sink.push({ level, message, context: { ...base, ...context } });
		return {
			info: emit('info'),
			warn: emit('warn'),
			error: emit('error'),
			debug: emit('debug'),
			child: (context) => make({ ...base, ...context }),
		};
	};
	return make({});
}

/** Wraps every action so its arguments (after the database) and its result are recorded. */
function recordActions<T extends object>(actions: T, calls: string[]): T {
	return Object.fromEntries(
		Object.entries(actions).map(([name, action]) => [
			name,
			async (...args: unknown[]) => {
				const result = await (action as (...a: unknown[]) => Promise<unknown>)(...args);
				calls.push(safeJson({ action: name, args: args.slice(1), result }));
				return result;
			},
		])
	) as T;
}

const breaker = (name: string) =>
	new CircuitBreaker({ name, failureThreshold: 100, resetAfterMs: 1_000 });

// ---------------------------------------------------------------------------
// Backends: the real actions on Postgres, or an in-memory model
// ---------------------------------------------------------------------------

type AtomRow = {
	id: string;
	rawType: string;
	data: string | null;
	dataResolved: unknown;
	parseResult: unknown;
	classificationType: string;
	[key: string]: unknown;
};

type Backend = {
	kind: 'postgres' | 'memory';
	db: Parameters<KgParseActions['getNodeForProcessing']>[0];
	parseActions: KgParseActions;
	resolveActions: ResolveIpfsActions;
	/** Whether no tracked database call is in flight, for the clock driver. */
	idle: () => boolean;
	seedNodes(rows: { id: string; data: string }[]): Promise<void>;
	seedLazyPredicate(nodeId: string): Promise<void>;
	seedResolvedDocument(cid: string, block: Uint8Array, now: Date): Promise<void>;
	document(
		cid: string
	): Promise<{ status: string; lastOutcome: string | null; hasBlock: boolean } | null>;
	predicateLabel(predicateId: string): Promise<string | null>;
	pendingParseIds(): Promise<string[]>;
	atom(nodeId: string): Promise<AtomRow>;
	/** Every stored row, as text. */
	dumpRows(): Promise<Output[]>;
	/** Every stored block. */
	blocks(): Promise<Uint8Array[]>;
	close(): Promise<void>;
};

type MemoryNode = AtomRow & {
	parseStatus: string;
	parseAttempts: number;
	processingMeta: Record<string, unknown>;
	searchText: string | null;
	iid: string | null;
	dataHex: string | null;
};

function createMemoryBackend(clock: ManualIpfsResolverClock): Backend {
	const kg = createInMemoryIpfsResolveKg({ now: () => clock.now() });
	const nodes = new Map<string, MemoryNode>();
	let runs = 0;
	const TX = { memory: 'transaction' } as unknown as Backend['db'];

	const requireRun = (nodeId: string, runId: string) => {
		const node = nodes.get(nodeId);
		if (!node || node.parseStatus !== 'processing' || node.processingMeta.parseRunId !== runId) {
			throw new Error('Processing stage is not claimed by this run.');
		}
		return node;
	};
	/** Mirrors an IPFS node into the resolve model, which the requeue and predicate steps read. */
	const sync = (node: MemoryNode) => {
		const result = node.parseResult as CompactParseResult | null;
		const name = (node.dataResolved as { name?: unknown } | null)?.name;
		const existing = kg.nodes.get(node.id);
		kg.seedIpfsNode(node.id, result?.ipfs?.cid ?? '', {
			rawType: node.rawType,
			parseStatus: node.parseStatus as 'completed',
			ipfsStatus: result?.ipfs?.status ?? null,
			name: typeof name === 'string' ? name : null,
			requeues: existing?.requeues ?? [],
		});
	};

	const parseActions = {
		async getNodeForProcessing(_db: unknown, nodeId: string) {
			const node = nodes.get(nodeId);
			return node ? structuredClone(node) : null;
		},
		async claimNodeProcessingStage(_db: unknown, input: { nodeId: string }) {
			const node = nodes.get(input.nodeId);
			if (!node || !['pending', 'failed'].includes(node.parseStatus)) {
				return null;
			}
			runs += 1;
			node.parseStatus = 'processing';
			node.parseAttempts += 1;
			node.processingMeta = { ...node.processingMeta, parseRunId: `run-${runs}` };
			return structuredClone(node);
		},
		async completeNodeProcessingStage(
			_db: unknown,
			input: {
				nodeId: string;
				runId: string;
				data?: unknown;
				promotedFields?: Record<string, unknown>;
			}
		) {
			const node = requireRun(input.nodeId, input.runId);
			node.parseStatus = 'completed';
			if (input.data !== undefined) node.parseResult = structuredClone(input.data);
			const fields = input.promotedFields ?? {};
			if (fields.dataResolved !== undefined)
				node.dataResolved = structuredClone(fields.dataResolved);
			if (fields.searchText !== undefined) node.searchText = fields.searchText as string;
			if (fields.rawType !== undefined) node.rawType = fields.rawType as string;
			if (fields.iid !== undefined) node.iid = fields.iid as string;
			sync(node);
			return structuredClone(node);
		},
		async failNodeProcessingStage(
			_db: unknown,
			input: { nodeId: string; runId: string; error: unknown }
		) {
			const node = requireRun(input.nodeId, input.runId);
			node.parseStatus = 'failed';
			node.parseError = input.error;
			return structuredClone(node);
		},
		async inKgTransaction<T>(_db: unknown, run: (tx: unknown) => Promise<T>) {
			return run(TX);
		},
		async markNodeProcessingStageSkipped(_db: unknown, input: { nodeId: string; runId: string }) {
			const node = requireRun(input.nodeId, input.runId);
			node.parseStatus = 'skipped';
			return structuredClone(node);
		},
		async markNodeProcessingStagesSkipped() {},
		async reapStuckProcessingNodes() {
			return { reaped: 0, ids: [] };
		},
		async listNodeProcessingCandidates() {
			return [];
		},
		async releaseClaimedProcessingStageLeases() {
			return { released: 0, ids: [] };
		},
		async getIpfsDocument(_db: unknown, input: { cid: string }) {
			const row = kg.documents.get(input.cid);
			return row ? { ...row, block: row.block ? Uint8Array.from(row.block) : null } : null;
		},
		async insertPendingIpfsDocument(_db: unknown, input: { cid: string; codec: 'raw'; now: Date }) {
			if (kg.documents.has(input.cid)) {
				return { inserted: false };
			}
			kg.seedDocument(input.cid, {
				codec: input.codec,
				nextAttemptAt: input.now.getTime(),
				updatedAt: input.now.getTime(),
			});
			return { inserted: true };
		},
		async resetCorruptIpfsDocument(_db: unknown, input: { cid: string; now: Date }) {
			const row = kg.documents.get(input.cid);
			if (!row || row.status !== 'resolved') {
				return { reset: false };
			}
			Object.assign(row, {
				status: 'pending',
				block: null,
				attempts: 0,
				deferrals: 0,
				nextAttemptAt: input.now.getTime(),
				lastOutcome: 'cache_corrupt',
				updatedAt: input.now.getTime(),
			});
			return { reset: true };
		},
	} as unknown as KgParseActions;

	const due = (
		row: { status: string; nextAttemptAt: number; claimExpiresAt: number | null },
		now: number
	) =>
		row.status === 'pending' &&
		row.nextAttemptAt <= now &&
		(row.claimExpiresAt === null || row.claimExpiresAt <= now);

	const resolveActions: ResolveIpfsActions = {
		...kg.actions,
		requeueNodeProcessingStage: (async (db, input) => {
			const result = await kg.actions.requeueNodeProcessingStage(db, input);
			const node = nodes.get(input.nodeId);
			if (node) {
				node.parseStatus = 'pending';
				node.processingMeta = {};
			}
			return result;
		}) as KgIpfsResolveActions['requeueNodeProcessingStage'],
		async resetUnavailableIpfsDocuments(_db, { now }) {
			let reset = 0;
			for (const row of kg.documents.values()) {
				if (row.status !== 'unavailable') continue;
				Object.assign(row, {
					status: 'pending',
					attempts: 0,
					deferrals: 0,
					nextAttemptAt: now.getTime(),
					updatedAt: now.getTime(),
				});
				reset++;
			}
			return { reset };
		},
		async resetDeferredIpfsDocuments(_db, { now }) {
			let reset = 0;
			for (const row of kg.documents.values()) {
				if (
					row.status !== 'pending' ||
					row.deferrals === 0 ||
					(row.claimExpiresAt !== null && row.claimExpiresAt > now.getTime())
				)
					continue;
				Object.assign(row, {
					deferrals: 0,
					nextAttemptAt: now.getTime(),
					updatedAt: now.getTime(),
				});
				reset++;
			}
			return { reset };
		},
		async listResolvedIpfsDocumentCids(_db, { cids }) {
			return cids.filter((cid) => kg.documents.get(cid)?.status === 'resolved').sort();
		},
		async readIpfsSliceSnapshot(_db, bounds) {
			const now = bounds.now.getTime();
			const inSlice = [...nodes.values()].filter(
				(node) =>
					(bounds.after === '' || node.id > bounds.after) &&
					node.id <= bounds.through &&
					node.data?.startsWith('ipfs://')
			);
			const revisionOf = (node: MemoryNode) =>
				(node.parseResult as { revision?: number } | null)?.revision ?? 1;
			const parsed = inSlice.filter(
				(node) => node.parseStatus === 'completed' && revisionOf(node) >= bounds.revision
			);
			const cids = [
				...new Set(
					parsed
						.map((node) => (node.parseResult as CompactParseResult).ipfs)
						.filter((ipfs) => ipfs && ipfs.status !== 'rejected')
						.map((ipfs) => ipfs?.cid as string)
				),
			].sort();
			const rows = cids.map((cid) => kg.documents.get(cid));
			return {
				unparsed: inSlice.length - parsed.length,
				sliceCids: cids.length,
				cidRows: rows.filter(Boolean).length,
				resolvedBefore: rows.filter((row) => row?.status === 'resolved').length,
				liveClaims: rows.filter((row) => row?.claimExpiresAt != null && row.claimExpiresAt > now)
					.length,
				cids,
				candidates: cids.filter((cid) => {
					const row = kg.documents.get(cid);
					return row !== undefined && due(row, now);
				}),
			};
		},
		async listIpfsNodeDataPage(_db, { after, limit }) {
			return [...nodes.values()]
				.filter((node) => node.data?.startsWith('ipfs://') && (after == null || node.id > after))
				.sort((a, b) => (a.id < b.id ? -1 : 1))
				.slice(0, limit)
				.map((node) => ({ id: node.id, data: node.data as string }));
		},
	};

	return {
		kind: 'memory',
		db: kg.db,
		parseActions,
		resolveActions,
		idle: () => true,
		async seedNodes(rows) {
			for (const row of rows) {
				nodes.set(row.id, {
					id: row.id,
					createdAt: new Date(START).toISOString(),
					updatedAt: new Date(START).toISOString(),
					isOnchain: true,
					status: 'active',
					visibility: 'public',
					createdBy: null,
					rawType: 'string',
					data: row.data,
					dataHex: null,
					iid: null,
					dataResolved: null,
					searchText: null,
					parseStatus: 'pending',
					parseAttempts: 0,
					parseError: null,
					parseResult: null,
					processingMeta: {},
					classificationType: 'Unknown',
					classificationStatus: 'pending',
					classificationResult: null,
					enrichmentStatus: 'pending',
					enrichmentError: null,
					enrichedAt: null,
				});
			}
		},
		async seedLazyPredicate(nodeId) {
			kg.seedPredicate(nodeId);
		},
		async seedResolvedDocument(cid, block, now) {
			kg.seedDocument(cid, {
				status: 'resolved',
				block,
				sourceGateway: DEDICATED_HOST,
				updatedAt: now.getTime(),
			});
		},
		async document(cid) {
			const row = kg.documents.get(cid);
			return row
				? { status: row.status, lastOutcome: row.lastOutcome, hasBlock: row.block !== null }
				: null;
		},
		async predicateLabel(predicateId) {
			return kg.predicates.get(predicateId)?.label ?? null;
		},
		async pendingParseIds() {
			return [...nodes.values()]
				.filter((node) => node.parseStatus === 'pending')
				.map((node) => node.id)
				.sort();
		},
		async atom(nodeId) {
			return structuredClone(nodes.get(nodeId) as MemoryNode);
		},
		async dumpRows() {
			return [
				{ label: 'memory kg.nodes', text: safeJson([...nodes.values()]) },
				{ label: 'memory kg.ipfs_documents', text: safeJson([...kg.documents.values()]) },
				{ label: 'memory kg.predicates', text: safeJson([...kg.predicates.values()]) },
				{ label: 'memory resolve-model nodes', text: safeJson([...kg.nodes.values()]) },
			];
		},
		async blocks() {
			return [...kg.documents.values()].flatMap((row) => (row.block ? [row.block] : []));
		},
		async close() {},
	};
}

async function createPostgresBackend(): Promise<{ backend: Backend; database: KgTestDatabase }> {
	const database = await createKgTestDatabase();
	const { db, client } = database.connection;
	const tracked = trackActionsInFlight(RESOLVE_IPFS_ACTIONS as KgIpfsResolveActions);
	const backend: Backend = {
		kind: 'postgres',
		db,
		parseActions: KG_PARSE_ACTIONS,
		resolveActions: tracked.actions as ResolveIpfsActions,
		idle: tracked.idle,
		async seedNodes(rows) {
			await insertKgTestNodes(db, rows);
		},
		async seedLazyPredicate(nodeId) {
			await client`INSERT INTO kg.predicates (id, slug, label) VALUES (${nodeId}, ${nodeId}, ${nodeId})`;
		},
		async seedResolvedDocument(cid, block, now) {
			const codec = 'raw' as const;
			await RESOLVE_IPFS_ACTIONS.countIpfsDocuments(db, { now });
			await KG_PARSE_ACTIONS.insertPendingIpfsDocument(db, { cid, codec, now });
			const claim = await RESOLVE_IPFS_ACTIONS.claimDueIpfsDocuments(db, {
				now,
				leaseMs: 60_000,
				batchSize: 1,
				candidateCids: [cid],
			});
			await RESOLVE_IPFS_ACTIONS.storeResolvedIpfsDocument(db, {
				cid,
				token: claim.token,
				now,
				block,
				sourceGateway: DEDICATED_HOST,
			});
		},
		async document(cid) {
			const [row] = await client<
				{ status: string; last_outcome: string | null; has_block: boolean }[]
			>`
				SELECT status, last_outcome, block IS NOT NULL AS has_block
				  FROM kg.ipfs_documents WHERE cid = ${cid}`;
			return row
				? { status: row.status, lastOutcome: row.last_outcome, hasBlock: row.has_block }
				: null;
		},
		async predicateLabel(predicateId) {
			const [row] = await client<{ label: string }[]>`
				SELECT label FROM kg.predicates WHERE id = ${predicateId}`;
			return row?.label ?? null;
		},
		async pendingParseIds() {
			const rows = await client<{ id: string }[]>`
				SELECT id FROM kg.nodes WHERE parse_status = 'pending' ORDER BY id`;
			return rows.map((row) => row.id);
		},
		async atom(nodeId) {
			// The detail route's select: the full row, camelCase, as drizzle returns it.
			const row = await db.query.nodes.findFirst({
				where: (nodes, { eq }) => eq(nodes.id, nodeId),
			});
			return row as unknown as AtomRow;
		},
		async dumpRows() {
			const tables = await client<{ table_name: string }[]>`
				SELECT table_name FROM information_schema.tables
				 WHERE table_schema = 'kg' AND table_type = 'BASE TABLE' ORDER BY table_name`;
			expect(tables.map((table) => table.table_name)).toContain('ipfs_documents');
			const out: Output[] = [];
			for (const { table_name } of tables) {
				const rows = await client.unsafe<{ row: string }[]>(
					`SELECT row_to_json(t)::text AS row FROM kg."${table_name.replaceAll('"', '""')}" t`
				);
				out.push({
					label: `postgres kg.${table_name}`,
					text: rows.map((row) => row.row).join('\n'),
				});
			}
			return out;
		},
		async blocks() {
			const rows = await client<{ block: Uint8Array }[]>`
				SELECT block FROM kg.ipfs_documents WHERE block IS NOT NULL`;
			return rows.map((row) => new Uint8Array(row.block));
		},
		async close() {
			await database.drop();
		},
	};
	return { backend, database };
}

// ---------------------------------------------------------------------------
// The scenario
// ---------------------------------------------------------------------------

type ScenarioResult = {
	outputs: Output[];
	gateway: ReturnType<typeof createDedicatedGateway>;
	logs: { level: string; message: string; context: unknown }[];
	backend: Backend;
	cooldownMs: number | undefined;
	sliceReport: Record<string, unknown>;
	names: Record<string, string | null>;
	documents: Record<string, Awaited<ReturnType<Backend['document']>>>;
	predicateLabel: string | null;
	blocks: Uint8Array[];
	commandExitCodes: number[];
};

const A = {
	match: rawIpfsBlock(thing('Secrecy match')),
	mismatch: rawIpfsBlock(thing('Secrecy mismatch')),
	oversized: rawIpfsBlock(thing('Secrecy oversized')),
	unauthorized: rawIpfsBlock(thing('Secrecy 401')),
	notFound: rawIpfsBlock(thing('Secrecy 404')),
	rateLimited: rawIpfsBlock(thing('Secrecy 429')),
	unavailable: rawIpfsBlock(thing('Secrecy 503')),
	redirect: rawIpfsBlock(thing('Secrecy 301')),
	timeout: rawIpfsBlock(thing('Secrecy timeout')),
	network: rawIpfsBlock(thing('Secrecy network error')),
};
const B = {
	raw: rawIpfsBlock(thing('Echo raw')),
	contentType: rawIpfsBlock(thing('Echo content type')),
	retryAfter: rawIpfsBlock(thing('Echo retry after')),
	body401: rawIpfsBlock(thing('Echo 401 body')),
};
const HANG = rawIpfsBlock(thing('Secrecy shutdown'));

/** The node ids of each atom. A: 1..10, B: 101..105, the shutdown atom: 201. */
const A_IDS = Object.fromEntries(
	Object.keys(A).map((key, index) => [key, id(index + 1)])
) as Record<keyof typeof A, string>;
const B_IDS = {
	raw: id(101),
	contentType: id(102),
	dagPb: id(103),
	retryAfter: id(104),
	body401: id(105),
};
const HANG_ID = id(201);

function installAnswers(gateway: ReturnType<typeof createDedicatedGateway>, onHang: () => void) {
	const echoDocument = (echo: string) => new TextEncoder().encode(JSON.stringify({ echo }));
	const set = (cid: string, build: (echo: string) => Response) =>
		gateway.answers.set(cid, { kind: 'response', build });
	// The ten answers of AC-42, each echoing the header in `x-echo`.
	set(A.match.cid, (echo) =>
		response(200, new Uint8Array(A.match.block), { 'content-type': RAW }, echo)
	);
	set(A.mismatch.cid, (echo) => response(200, echoDocument(echo), { 'content-type': RAW }, echo));
	set(A.oversized.cid, (echo) =>
		response(
			200,
			echo.repeat(Math.ceil(4_096 / Math.max(1, echo.length))),
			{ 'content-type': RAW },
			echo
		)
	);
	set(A.unauthorized.cid, (echo) => response(401, `invalid gateway token ${echo}`, {}, echo));
	set(A.notFound.cid, (echo) => response(404, 'not found', {}, echo));
	set(A.rateLimited.cid, (echo) => response(429, 'slow down', { 'retry-after': '120' }, echo));
	set(A.unavailable.cid, (echo) => response(503, 'busy', {}, echo));
	set(A.redirect.cid, (echo) =>
		response(301, null, { location: `https://elsewhere.example/ipfs/x?key=${echo}` }, echo)
	);
	gateway.answers.set(A.timeout.cid, { kind: 'timeout' });
	gateway.answers.set(A.network.cid, { kind: 'network_error' });
	// The five echo answers, which put the value where Core does read.
	set(B.raw.cid, (echo) =>
		response(200, new Uint8Array(B.raw.block), { 'content-type': RAW }, echo)
	);
	set(B.contentType.cid, (echo) =>
		response(200, new Uint8Array(B.contentType.block), { 'content-type': echo }, echo)
	);
	set(DAG_PB_CID, (echo) => response(200, echoDocument(echo), { 'content-type': echo }, echo));
	set(B.retryAfter.cid, (echo) => response(429, 'slow down', { 'retry-after': echo }, echo));
	set(B.body401.cid, (echo) => response(401, echo, {}, echo));
	gateway.answers.set(HANG.cid, { kind: 'hang', onRequest: onHang });
}

async function runScenario(
	backend: Backend,
	clock: ManualIpfsResolverClock
): Promise<ScenarioResult> {
	const outputs: Output[] = [];
	const collect = (label: string, value: unknown) =>
		outputs.push({ label, text: typeof value === 'string' ? value : safeJson(value) });
	const logs: ScenarioResult['logs'] = [];
	const logger = capturingLogger(logs);
	const calls: string[] = [];
	const lines: string[] = [];
	const commandExitCodes: number[] = [];
	const metrics = new WorkerMetrics();
	const gateway = createDedicatedGateway();
	let sigterm: (() => void) | undefined;
	installAnswers(gateway, () => sigterm?.());

	const config = loadWorkerConfig(BASE_ENV);
	collect('WorkerConfig JSON', JSON.stringify(config));
	collect('WorkerConfig inspect', Bun.inspect(config));
	expect(JSON.stringify(config)).toContain('[redacted]');

	const parseActions = recordActions(backend.parseActions, calls);
	const resolveActions = recordActions(backend.resolveActions, calls);
	const captured: { input: string; options: ParseOptions }[] = [];
	const parse = createKgParseNodeHandler({
		db: backend.db,
		config,
		logger,
		metrics,
		circuits: { database: breaker('parse-database'), runtime: breaker('parse-runtime') },
		actions: parseActions,
		now: () => new Date(clock.now()),
		parseAtom: (input, options) => {
			captured.push({ input, options });
			return parseAtom(input, options);
		},
	});
	const parseAll = async (ids: readonly string[]) => {
		for (const nodeId of ids) {
			await parse(nodeId);
		}
	};
	const parsePending = async () => parseAll(await backend.pendingParseIds());

	const loopPool = createIpfsGatewayPool(config, { clock, fetchBytes: gateway.fetchBytes });
	collect('loop pool JSON', JSON.stringify(loopPool));
	collect('loop pool inspect', Bun.inspect(loopPool));
	const predicateCursor = { afterId: null as string | null, throughId: null as string | null };
	const tickInput = (signal: AbortSignal) => ({
		predicateCursor,
		db: backend.db,
		actions: resolveActions,
		database: breaker('database'),
		logger,
		metrics,
		config,
		pool: loopPool,
		signal,
	});
	const drive = <T>(promise: Promise<T>) =>
		runClockWhileIdle(clock, promise, { idle: () => backend.idle() && gateway.idle() });
	const tick = async () => {
		const result = await drive(runKgIpfsResolveTick(tickInput(new AbortController().signal)));
		expect(result.settled).toBe(true);
		collect('tick result', result);
		return result;
	};
	const command = (args: string[], signal = new AbortController().signal, pool?: IpfsGatewayPool) =>
		drive(
			runResolveIpfs(backend.db, args, {
				pool: pool ?? createIpfsGatewayPool(config, { clock, fetchBytes: gateway.fetchBytes }),
				leaseMs: config.leaseMs,
				signal,
				actions: resolveActions,
				write: (line) => lines.push(line),
				logger,
			})
		);
	/**
	 * The command as `runKgCommand` calls it: its own configuration, pool and
	 * signal handlers. A `hang` answer delivers SIGTERM through `sigterm`.
	 */
	const commandEntry = async (args: string[]) => {
		const handlers = new Map<string, () => void>();
		const previousExitCode = process.exitCode;
		process.exitCode = 0;
		sigterm = () => handlers.get('SIGTERM')?.();
		try {
			const run = await drive(
				runResolveIpfsCommand(backend.db, args, {
					config,
					poolOptions: { clock, fetchBytes: gateway.fetchBytes },
					signals: {
						once: ((event: string, handler: () => void) => {
							handlers.set(event, handler);
							return process;
						}) as typeof process.once,
						off: ((event: string) => {
							handlers.delete(event);
							return process;
						}) as typeof process.off,
					},
					actions: resolveActions,
					write: (line) => lines.push(line),
					logger,
				})
			);
			expect(run.settled).toBe(true);
			commandExitCodes.push(Number(process.exitCode ?? 0));
			return run.settled ? run.value : undefined;
		} finally {
			sigterm = undefined;
			// Bun keeps a previous exit code of 1 when it is set to undefined.
			process.exitCode = previousExitCode ?? 0;
		}
	};

	// Phase A: the parse worker on a cache miss, then one resolve tick through the ten answers.
	await backend.seedNodes(
		Object.entries(A).map(([key, doc]) => ({
			id: A_IDS[key as keyof typeof A],
			data: `ipfs://${doc.cid}`,
		}))
	);
	await parseAll(Object.values(A_IDS));
	const firstTick = await tick();
	expect(firstTick.settled && firstTick.value.resolve?.claimed.length).toBe(10);
	await parsePending();

	// Phase B: the five echo answers through `kg-resolve-ipfs` in slice mode.
	await backend.seedNodes([
		{ id: B_IDS.raw, data: `ipfs://${B.raw.cid}` },
		{ id: B_IDS.contentType, data: `ipfs://${B.contentType.cid}` },
		{ id: B_IDS.dagPb, data: `ipfs://${DAG_PB_CID}` },
		{ id: B_IDS.retryAfter, data: `ipfs://${B.retryAfter.cid}` },
		{ id: B_IDS.body401, data: `ipfs://${B.body401.cid}` },
	]);
	await parseAll(Object.values(B_IDS));
	const slicePool = createIpfsGatewayPool(config, { clock, fetchBytes: gateway.fetchBytes });
	const sliceArgs = [
		'--slice-after',
		id(100),
		'--slice-through',
		id(105),
		'--slice-population',
		'5',
	];
	const sliceDryRun = await command(sliceArgs, undefined, slicePool);
	expect(sliceDryRun.settled).toBe(true);
	const slice = await command([...sliceArgs, '--yes'], undefined, slicePool);
	expect(slice.settled).toBe(true);
	const sliceReport = slice.settled
		? (slice.value.report as unknown as Record<string, unknown>)
		: {};
	const retryAfterRequest = gateway.seen.find((request) => request.cid === B.retryAfter.cid);
	expect(retryAfterRequest).toBeDefined();
	const dedicated = slicePool.gateways.find((entry) => entry.kind === 'dedicated');
	const cooldownMs =
		dedicated?.cooldownUntil !== undefined && dedicated.cooldownUntil !== null
			? Number(dedicated.cooldownUntil) - clock.now()
			: undefined;
	collect('slice pool JSON', JSON.stringify(slicePool));
	collect('slice pool inspect', Bun.inspect(slicePool));

	// Phase C: the command entry as an operator runs it: a dry run, `--yes`, `--retry-deferred`,
	// and a run stopped by SIGTERM while a request is in flight (a partial report).
	await commandEntry([]);
	await commandEntry(['--yes', '--limit', '50']);
	await commandEntry(['--retry-deferred', '--yes']);
	await backend.seedNodes([{ id: HANG_ID, data: `ipfs://${HANG.cid}` }]);
	await parseAll([HANG_ID]);
	const partial = await commandEntry(['--yes', '--limit', '20000']);
	expect(partial?.report.stopReason).toBe('shutdown');

	// Phase D: requeue, the next parse, and predicate refinement on a later tick.
	await tick();
	await parsePending();
	await backend.seedLazyPredicate(B_IDS.raw);
	await tick();

	// Phase E: the background loop starts, runs one tick and is shut down.
	const loopStop = new AbortController();
	const loop = await drive(
		runKgIpfsResolveLoop({ ...tickInput(loopStop.signal), onTick: () => loopStop.abort() })
	);
	expect(loop.settled).toBe(true);

	// Phase F: the worker health server, as `src/index.ts` builds it for the parse worker.
	let handler: ((request: Request) => Response | Promise<Response>) | undefined;
	const circuits = loopPool.gateways.map((entry) => ({
		dependency: entry.circuitName,
		circuit: entry.circuit,
	}));
	const lifecycle = startLifecycleServer({
		port: 0,
		service: 'kg-parse-worker',
		logger,
		metrics,
		shutdownTimeoutMs: 30_000,
		serve: (input) => {
			handler = input.fetch;
			return { port: 0, stop() {} };
		},
		debugState: () => ({
			service: 'kg-parse-worker',
			workerId: config.workerId,
			circuits: circuits.map((entry) => ({
				dependency: entry.dependency,
				...entry.circuit.snapshot(),
			})),
		}),
		collectMetrics: () => {
			for (const entry of circuits) {
				metrics.setCircuitBreaker({
					worker: 'kg-parse-worker',
					dependency: entry.dependency,
					snapshot: entry.circuit.snapshot(),
				});
			}
		},
		exitProcess: () => {},
	});
	try {
		lifecycle.setReady(true);
		for (const path of ['/healthz', '/readyz', '/metrics', '/debug/state']) {
			const res = await (handler as NonNullable<typeof handler>)(
				new Request(`http://worker${path}`)
			);
			expect(res.status, path).toBe(200);
			collect(`health ${path}`, await res.text());
		}
	} finally {
		lifecycle.dispose();
	}
	collect('metrics renderPrometheus', metrics.renderPrometheus());

	// The API mappings of every atom, with semantic reads on and off.
	const atomIds = [...Object.values(A_IDS), ...Object.values(B_IDS), HANG_ID];
	for (const nodeId of atomIds) {
		const row = await backend.atom(nodeId);
		for (const enabled of [false, true]) {
			collect(`api detail ${enabled} ${nodeId}`, exposeAtomDetailView(row, enabled));
			collect(`api list ${enabled} ${nodeId}`, exposeAtomListView(row, enabled));
			collect(`api expanded term ${enabled} ${nodeId}`, exposeExpandedAtomTerm(row, enabled));
		}
	}

	// What the scenario reports on, read before the dumps.
	const names: Record<string, string | null> = {};
	for (const [label, nodeId] of [
		['match', A_IDS.match],
		['raw', B_IDS.raw],
		['contentType', B_IDS.contentType],
		['dagPb', B_IDS.dagPb],
	] as const) {
		const row = await backend.atom(nodeId);
		const name = (row.dataResolved as { name?: unknown } | null)?.name;
		names[label] = typeof name === 'string' ? name : null;
	}
	const documents = {
		match: await backend.document(A.match.cid),
		mismatch: await backend.document(A.mismatch.cid),
		oversized: await backend.document(A.oversized.cid),
		notFound: await backend.document(A.notFound.cid),
		raw: await backend.document(B.raw.cid),
		contentType: await backend.document(B.contentType.cid),
		dagPb: await backend.document(DAG_PB_CID),
	};

	collect(
		'parseAtom options JSON',
		captured.map(({ input, options }) => ({ input, options }))
	);
	collect('parseAtom options inspect', Bun.inspect(captured));
	collect('printed command lines', lines.join('\n'));
	collect('captured log entries', logs);
	// Every argument and result of every action call, real or in memory.
	collect('recorded action calls', calls.join('\n'));
	outputs.push(...(await backend.dumpRows()));

	return {
		outputs,
		gateway,
		logs,
		backend,
		cooldownMs,
		sliceReport,
		names,
		documents,
		predicateLabel: await backend.predicateLabel(B_IDS.raw),
		blocks: await backend.blocks(),
		commandExitCodes,
	};
}

// ---------------------------------------------------------------------------
// AC-42
// ---------------------------------------------------------------------------

const consoleOutput: string[] = [];
const consoleSpies: ReturnType<typeof spyOn>[] = [];
let database: KgTestDatabase | undefined;
let result: ScenarioResult;

beforeAll(async () => {
	for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
		consoleSpies.push(
			spyOn(console, method).mockImplementation((...args: unknown[]) => {
				consoleOutput.push(safeJson(args));
			})
		);
	}
	const clock = new ManualIpfsResolverClock(START);
	let backend: Backend;
	if (kgTestServerUrl()) {
		const created = await createPostgresBackend();
		backend = created.backend;
		database = created.database;
	} else {
		backend = createMemoryBackend(clock);
	}
	result = await runScenario(backend, clock);
}, 120_000);

afterAll(async () => {
	for (const spy of consoleSpies) {
		spy.mockRestore();
	}
	await database?.drop();
});

describe(`gateway token secrecy (AC-42, ${kgTestServerUrl() ? 'Postgres' : 'in-memory actions'})`, () => {
	test('the dedicated gateway received the token on every request, in a header and never in a URL', () => {
		const requests = result.gateway.seen;
		expect(requests.length).toBeGreaterThanOrEqual(16);
		for (const request of requests) {
			expect(request.host).toBe(DEDICATED_HOST);
			expect(request.headers[TOKEN_HEADER]).toBe(SENTINEL);
			expect(request.url).toBe(`${DEDICATED}/ipfs/${request.cid}?format=raw`);
			expect(request.url).not.toContain(SENTINEL);
		}
		// Every one of the fifteen answers and the shutdown request were played.
		const cids = new Set(requests.map((request) => request.cid));
		for (const cid of [
			...Object.values(A).map((doc) => doc.cid),
			...Object.values(B).map((doc) => doc.cid),
			DAG_PB_CID,
			HANG.cid,
		]) {
			expect(cids.has(cid), cid).toBe(true);
		}
	});

	test('verification still works when the gateway echoes the token', () => {
		// The ordinary raw response and the matching block with the token as Content-Type.
		expect(result.documents.match).toEqual({
			status: 'resolved',
			lastOutcome: null,
			hasBlock: true,
		});
		expect(result.documents.raw).toEqual({ status: 'resolved', lastOutcome: null, hasBlock: true });
		expect(result.documents.contentType).toEqual({
			status: 'resolved',
			lastOutcome: null,
			hasBlock: true,
		});
		expect(result.names).toMatchObject({
			match: 'Secrecy match',
			raw: 'Echo raw',
			contentType: 'Echo content type',
			dagPb: null,
		});
		// The mismatching dag-pb block with the token as Content-Type is not stored.
		expect(result.documents.dagPb).toMatchObject({
			lastOutcome: 'no_raw_support',
			hasBlock: false,
		});
		expect(result.documents.mismatch).toMatchObject({
			lastOutcome: 'hash_mismatch',
			hasBlock: false,
		});
		expect(result.documents.oversized).toMatchObject({ lastOutcome: 'oversized', hasBlock: false });
		expect(result.documents.notFound).toMatchObject({ lastOutcome: 'not_found', hasBlock: false });
		// Only the three verified blocks are stored.
		expect(result.blocks).toHaveLength(3);
	});

	test('a 429 whose Retry-After is the token gives the 60 s default and one retryAfterSeen', () => {
		const gateways = result.sliceReport.gateways as Record<
			string,
			{ retryAfterSeen: number; statuses: Record<string, number> }
		>;
		expect(Object.keys(gateways)).toEqual([DEDICATED_HOST]);
		expect(gateways[DEDICATED_HOST]?.retryAfterSeen).toBe(1);
		expect(gateways[DEDICATED_HOST]?.statuses['429']).toBe(1);
		const cooling = result.logs.filter((entry) => entry.message === 'kg ipfs gateway cooling down');
		expect(
			cooling.map((entry) => (entry.context as { cooldownSeconds?: number }).cooldownSeconds)
		).toContain(60);
		// The parsed 120 of the plain 429 is reported too, so the 60 is not a constant.
		expect(
			cooling.map((entry) => (entry.context as { cooldownSeconds?: number }).cooldownSeconds)
		).toContain(120);
		expect(result.cooldownMs).toBeGreaterThan(0);
		expect(result.cooldownMs).toBeLessThanOrEqual(60_000);
	});

	test('every command run printed one report line; the partial run exits 1', () => {
		const lines =
			result.outputs.find((output) => output.label === 'printed command lines')?.text ?? '';
		const reports = lines
			.split('\n')
			.map((line) => JSON.parse(line) as { stopReason: unknown; slice: unknown });
		// Slice dry run, slice run, dry run, --yes, --retry-deferred, partial.
		expect(reports).toHaveLength(6);
		expect(reports[1]?.slice).not.toBeNull();
		expect(reports.at(-1)?.stopReason).toBe('shutdown');
		expect(result.commandExitCodes.at(-1)).toBe(1);
	});

	test('the predicate step refined the lazy predicate from the resolved name', () => {
		expect(result.predicateLabel).toBe('Echo raw');
		expect(result.logs.some((entry) => entry.message === 'kg predicate refined')).toBe(true);
	});

	test('the sentinel appears in no log, metric, health response, report, option, config form, row or API response', () => {
		const labels = result.outputs.map((output) => output.label);
		for (const required of [
			'WorkerConfig JSON',
			'loop pool JSON',
			'slice pool JSON',
			'health /healthz',
			'health /readyz',
			'health /metrics',
			'health /debug/state',
			'metrics renderPrometheus',
			'parseAtom options JSON',
			'printed command lines',
			'captured log entries',
			'recorded action calls',
		]) {
			expect(labels, required).toContain(required);
		}
		expect(labels.some((label) => label.startsWith('api expanded term true'))).toBe(true);
		expect(
			labels.some((label) => label.endsWith('kg.ipfs_documents') || label.endsWith('kg.nodes'))
		).toBe(true);

		const leaks = [...result.outputs, { label: 'console', text: consoleOutput.join('\n') }]
			.filter((output) => output.text.includes(SENTINEL) || output.text.includes(SENTINEL_HEX))
			.map((output) => output.label);
		expect(leaks).toEqual([]);

		// The search is not vacuous: the outputs are large and name the host.
		const all = result.outputs.map((output) => output.text).join('\n');
		expect(all).toContain(DEDICATED_HOST);
		expect(all).toContain('[redacted]');
		expect(all).toContain('atom_workers_ipfs_fetch_total');
		expect(all).toContain('Echo raw');
	});

	test('a byte search over stored blocks finds no sentinel', () => {
		const needle = Buffer.from(SENTINEL, 'utf8');
		for (const block of result.blocks) {
			expect(Buffer.from(block).indexOf(needle)).toBe(-1);
		}
		// Control: the same search finds the sentinel in a block that holds it.
		expect(Buffer.from(`x${SENTINEL}x`).indexOf(needle)).toBe(1);
	});
});

// ---------------------------------------------------------------------------
// AC-42: startup errors and the committed files
// ---------------------------------------------------------------------------

describe('startup and committed files (AC-42)', () => {
	test('a startup that fails by AC-43 does not repeat the token in its message or stack', () => {
		const failing: Record<string, string>[] = [
			{ WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: SENTINEL },
			{ WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: SENTINEL, WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: '' },
			{
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: `${SENTINEL}\nx`,
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: `${DEDICATED}/`,
			},
			{
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: `${SENTINEL}\u0007x`,
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: DEDICATED,
			},
			{
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: SENTINEL.repeat(300),
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: DEDICATED,
			},
			{
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: SENTINEL,
				WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: DEDICATED,
				WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER: 'bad header',
			},
		];
		for (const env of failing) {
			let caught: unknown;
			try {
				loadWorkerConfig({ WORKERS_ID: 'secrecy-startup', ...env });
			} catch (error) {
				caught = error;
			}
			expect(caught, Object.keys(env).join(',')).toBeInstanceOf(Error);
			const error = caught as Error;
			for (const text of [
				error.message,
				String(error.stack),
				Bun.inspect(error),
				safeJson(error),
			]) {
				expect(text).not.toContain(SENTINEL);
			}
		}
	});

	test('docker-compose.yml and example.env never assign the token a value', () => {
		const root = new URL('../', import.meta.url);
		const compose = readFileSync(new URL('docker-compose.yml', root), 'utf8').split('\n');
		const mentions = compose
			.map((line, index) => ({ line, index }))
			.filter(({ line }) => /WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN(?!_HEADER)/.test(line));
		expect(mentions).toHaveLength(1);
		const mention = mentions[0] as { line: string; index: number };
		// Passed by reference with an empty default: `${NAME:-}`.
		expect(mention.line.trim()).toBe(
			`WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: \${WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN:-}`
		);
		// The mention sits inside the `&workers-env` block.
		const anchor = compose.findIndex((line) => line.includes('&workers-env'));
		expect(anchor).toBeGreaterThanOrEqual(0);
		const indent = (line: string) => line.length - line.trimStart().length;
		const anchorIndent = indent(compose[anchor] as string);
		expect(mention.index).toBeGreaterThan(anchor);
		for (const line of compose.slice(anchor + 1, mention.index)) {
			if (line.trim() !== '') {
				expect(indent(line)).toBeGreaterThan(anchorIndent);
			}
		}

		const exampleEnv = readFileSync(new URL('example.env', root), 'utf8').split('\n');
		const assignments = exampleEnv.filter((line) =>
			/^\s*WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN\s*=/.test(line)
		);
		expect(assignments).toEqual(['WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN=']);
	});
});

// ---------------------------------------------------------------------------
// AC-9: a credential in the dedicated gateway URL never reaches a parse
// result, the options `parseAtom` received, or either API detail mapping.
// ---------------------------------------------------------------------------

describe('credential in the dedicated gateway URL (AC-9)', () => {
	const cases: { label: string; env: Record<string, string> }[] = [
		{ label: 'remote fetch on', env: { WORKERS_PARSE_REMOTE_FETCH: 'true' } },
		{
			label: 'WORKERS_PARSE_REMOTE_FETCH=false',
			env: { WORKERS_PARSE_REMOTE_FETCH: 'false' },
		},
	];

	for (const { label, env } of cases) {
		test(`cache hit and cache miss, ${label}`, async () => {
			const clock = new ManualIpfsResolverClock(START);
			let backend: Backend;
			let drop: (() => Promise<void>) | undefined;
			if (kgTestServerUrl()) {
				const created = await createPostgresBackend();
				backend = created.backend;
				drop = () => created.database.drop();
			} else {
				backend = createMemoryBackend(clock);
			}
			try {
				const config = loadWorkerConfig({
					WORKERS_ID: 'secrecy-ac9',
					WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: CREDENTIAL_URL,
					...env,
				});
				const captured: { options: ParseOptions }[] = [];
				const parse = createKgParseNodeHandler({
					db: backend.db,
					config,
					logger: capturingLogger([]),
					metrics: new WorkerMetrics(),
					circuits: { database: breaker('database'), runtime: breaker('runtime') },
					actions: backend.parseActions,
					now: () => new Date(clock.now()),
					parseAtom: (input, options) => {
						captured.push({ options });
						return parseAtom(input, options);
					},
				});
				const hit = rawIpfsBlock({
					...thing('  Credential hit  '),
					image: 'ipfs://bafyimage/a.png',
				});
				const miss = rawIpfsBlock(thing('Credential miss'));
				await backend.seedResolvedDocument(hit.cid, hit.block, new Date(clock.now()));
				await backend.seedNodes([
					{ id: id(401), data: `ipfs://${hit.cid}` },
					{ id: id(402), data: `ipfs://${miss.cid}` },
				]);
				await parse(id(401));
				await parse(id(402));

				expect(captured).toHaveLength(2);
				const searched: string[] = [];
				for (const { options } of captured) {
					expect('ipfsGatewayBaseUrl' in options).toBe(false);
					searched.push(safeJson(options), Bun.inspect(options));
				}
				const rows = [await backend.atom(id(401)), await backend.atom(id(402))];
				expect((rows[0]?.parseResult as CompactParseResult).ipfs?.status).toBe('resolved');
				expect((rows[0]?.dataResolved as { name?: string }).name).toBe('Credential hit');
				expect((rows[1]?.parseResult as CompactParseResult).ipfs?.status).toBe('pending');
				for (const row of rows) {
					const result = row.parseResult as CompactParseResult & { hints?: unknown };
					expect(result.hints).toBeUndefined();
					searched.push(
						safeJson(row.parseResult),
						safeJson({
							dataResolved: row.dataResolved,
							searchText: row.searchText,
							rawType: row.rawType,
						}),
						safeJson(exposeAtomDetailView(row, false)),
						safeJson(exposeAtomDetailView(row, true)),
						safeJson(exposeExpandedAtomTerm(row, true))
					);
				}
				// The display image of the cache hit points at the API gateway, not the worker's.
				expect(safeJson(exposeAtomDetailView(rows[0] as AtomRow, true))).toContain(
					'https://ipfs.io/ipfs/bafyimage/a.png'
				);
				for (const text of searched) {
					expect(text).not.toContain(CREDENTIAL);
					expect(text).not.toContain('gateway.example/key');
					expect(text).not.toContain('gatewayUrl');
				}
			} finally {
				await drop?.();
			}
		}, 60_000);
	}
});
