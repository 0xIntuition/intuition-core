# Configuration reference

Every variable, its consumer, default, and which tier needs it. `example.env`
carries the local-dev defaults; docker-compose wires container-network DSNs
automatically.

## Datastores

| Variable | Used by | Default (local) | Notes |
| --- | --- | --- | --- |
| `DATABASE_KG_URL` | api, workers, kg migrate, projections (optional) | `postgresql://intuition:intuition@localhost:5432/intuition_kg` | knowledge graph; projections use it for canonical nodes and atom-context evidence |
| `DATABASE_TIMESCALE_URL` | database-timescale tests | `postgresql://…@localhost:5433/intuition_timescale` | TS-package tests skip cleanly when unset |
| `DATABASE_URL` | indexer, projections, timescale migrate | container DSN → `timescale:5432` | the event store |
| `REDIS_URL` | indexer | `redis://localhost:6379` | leader election |
| `REDIS_LEADER_KEY` / `REDIS_LEADER_TTL_SEC` | indexer | `ingestion_leader_lock` / `15` | multi-instance coordination |

## Chain / indexer (`--profile indexing`)

| Variable | Required | Notes |
| --- | --- | --- |
| `INTUITION_RPC_URL` | yes | chain RPC; the Intuition testnet endpoint is public and keyless |
| `CHAIN_ID` | yes | **read at runtime by the generated typings too** — must be in the environment, not only in the manifest |
| `MULTIVAULT_CONTRACT_ADDRESS` | yes | the deployment to index |
| `MULTIVAULT_START_BLOCK` | yes | first block to index |
| `MULTIVAULT_END_BLOCK` | no | bound the range for cheap test runs; empty = sync to head |
| `RINDEXER_MANIFEST_PATH` | no | default `./rindexer.yaml` (container: `/rindexer/rindexer.yaml`) |
| `METRICS_PORT` / `RINDEXER_HEALTH_PORT` | no | `9091` / `8080` |

## Projections

| Variable | Default | Notes |
| --- | --- | --- |
| `SURREAL_DB_URL` | *(empty)* | **keep empty** — selects the no-op graph sink; Core is Postgres-only |
| `DATABASE_KG_URL` | unset | when set, `core_entities` writes atoms/triples and `atom_context:dual` writes immutable URI/evidence rows into the KG |
| `USE_TYPED_READER` | `true` in Core Compose | use the per-event typed tables, including the byte-preserving `AtomContextRegistered` table; the standalone binary retains its legacy default of `false` |
| `ENABLED_PROJECTIONS` / `DISABLED_PROJECTIONS` | — / `funnel_tracker,user_activity_batch,vault_state:dual,vault_holders_index:dual` | CSV allow/deny lists; `atom_context:dual` is intentionally enabled by default after migration because it records chain truth |
| `PROJECTIONS_BATCH_SIZE` / `PROJECTIONS_POLL_INTERVAL_MS` | `500` / `1000` | throughput tuning |
| `PROJECTIONS_METRICS_PORT` | `9092` | health: `/health/live` |

## Query API (`services/api`)

| Variable | Default | Notes |
| --- | --- | --- |
| `API_PORT` | `3000` | |
| `API_AUTH` | `public-read` | `open` \| `public-read` \| `gated` — see run-your-own-node.md |
| `API_ALLOWED_ORIGINS` | *(empty = allow all)* | comma-separated CORS origins |
| `API_ATOM_SEMANTIC_READS_ENABLED` | `false` | expose additive `raw`, `identity`, `classification`, `context`, `resolution`, and `display` atom fields; existing fields remain present |
| `API_IPFS_GATEWAY_BASE_URL` | `https://ipfs.io` | public IPFS gateway that `display.image` points at for an `ipfs://` image (semantic reads only); `http(s)` without user info, query or fragment; empty means the default. Every client receives it, so never put a key in it |

## Explorer (`apps/explorer`)

| Variable | Default | Notes |
| --- | --- | --- |
| `VITE_API_URL` | `http://localhost:3000` | query API base URL |
| `VITE_ATOM_SEMANTIC_READS_ENABLED` | `false` | independently consume semantic atom fields and show identity/context UI; this is a Vite build/start setting |

## Workers (`services/workers`)

| Variable | Default | Notes |
| --- | --- | --- |
| `WORKERS_PORT` | `4110` | health `/healthz`; use distinct ports per worker locally |
| `WORKERS_CONCURRENCY` | `4` | |
| `WORKERS_LEASE_MS` | `60000` | processing-stage lease; stuck leases are reaped automatically |
| `WORKERS_MAX_ATTEMPTS` | `5` | per stage |
| `WORKERS_RECONCILE_INTERVAL_MS` | `10000` | worker reconcile interval; also the retry wait of `kg-requeue-stale-parse` |
| `WORKERS_PARSE_REMOTE_FETCH` | `true` | HTTP inspection of URL atoms during parse, and nothing else; it does not control IPFS gateway requests (see [IPFS documents](#ipfs-documents)) |
| `WORKERS_PARSE_ALLOW_HTTP` | `false` | plain-http fetches off by default |
| `WORKERS_PARSE_ALLOW_PRIVATE_NETWORKS` | `false` | block loopback, RFC1918, and link-local IP ranges during remote parse fetches |
| `WORKERS_PARSE_IPFS_GATEWAY_BASE_URL` and the other `WORKERS_IPFS_*` settings | see [IPFS documents](#ipfs-documents) | IPFS gateway requests are made by the parse worker's resolve loop, never by the parse stage |
| `WORKERS_PROCESSING_SCOPE` | `full` | `full`, `music`, `podcasts`, or `music-and-podcasts`; scoped modes gate enrichment only |
| `WORKERS_IID_READ_ENABLED` | `false` | enable IID parse/classification reads after package and persistence compatibility is verified |
| `WORKERS_IID_RESOLUTION_ENABLED` | `false` | independently enable IID provider resolution; keep off until IID reads are enabled and stable |

When `WORKERS_PARSE_REMOTE_FETCH=true`, the parse worker fetches user-supplied URLs over HTTPS with private-network (`WORKERS_PARSE_ALLOW_PRIVATE_NETWORKS=false`) and plain-HTTP (`WORKERS_PARSE_ALLOW_HTTP=false`) guards enabled by default. Production operators should pair these application-level checks with container/network-level outbound egress allow-listing. `WORKERS_PARSE_REMOTE_FETCH=false` stops URL inspection only, and `WORKERS_IPFS_FETCH_ENABLED=false` stops IPFS gateway requests only. Setting both switches to false disables URL inspection and IPFS gateway requests in the parse-worker process. Classification, enrichment and other network clients remain independently active; whole-node egress isolation requires network-level enforcement. The Compose files pass `WORKERS_IPFS_FETCH_ENABLED` from `.env` but not `WORKERS_PARSE_REMOTE_FETCH`; to change the latter under Compose, set it in the worker services' `environment`, for example in a `docker-compose.override.yml`.

The worker entrypoint statically imports `@0xintuition/iid`,
`@0xintuition/iid-registry`, and `@0xintuition/iid-ladder` at the exact versions
pinned in `services/workers/package.json`. When `WORKERS_IID_READ_ENABLED` is on it
checks the installed package manifests against those exact pins before starting and
fails fast on a mismatch; with the flag off the legacy path runs and the check is
skipped, so an installed-version drift cannot stop a node that never enabled IID reads. The committed `bun.lock` resolves the exact published npm versions, including transitive
first-party packages. No local package checkout or tarballs are required.

`WORKERS_IID_READ_ENABLED` is a plain toggle: when enabled, the entrypoint supplies
inspection, registry, and ladder bindings to every stage. The enrichment worker composes the capability
for the optional Wikipedia/Wikidata P31 gate from the installed ladder and forwards
it through the service runtime and engine into plugin context. Public packages own
inspection, classification, provider selection, and the ladder policy tables.
Core retains `projectIdentityRungs` to apply alias-only, URL-exclusion, and
plain-Wikidata admission rules until the public ladder supplies that projection.
Rung projections persist in `classificationResult`; a policy-admitted primary
fills `nodes.iid` only when it is null. With the flag off, the legacy path is unchanged.
The rung projection also uses the installed IID inspector to enforce alias-only,
URL exclusion, and plain-Wikidata admission across canonical input paths. Legacy
identity metadata does not establish admission. Malformed persisted rung projections
are ignored while the remaining classification record is retained.

Typed Wikidata IIDs are handled entirely by the installed `iid` module, including validity, typing, and anchor eligibility. Core's Rust path stores them opaquely as strings with `Unknown` classification; the TS parse worker persists the module's identity even when it is not anchor-eligible.

### Worker maintenance commands

`kg-reenrich-missing-provider` selects completed IID nodes with stored alias rungs
that have never received an active artifact from the requested plugin. It is an
operator batch tool, keyset-paginated by ascending `nodes.id`, not a hot path.

```sh
bun run command kg-reenrich-missing-provider --plugin spotify --limit 100 --batch-size 25
bun run command kg-reenrich-missing-provider --plugin spotify --rungs spotify:album --created-since 2026-10-01T00:00:00Z --limit 100 --batch-size 25 --confirm
bun run command kg-reenrich-missing-provider --plugin spotify --limit 100 --batch-size 25 --confirm --cursor 0xLAST_SUCCESSFUL_BATCH_ID
```

Dry run is the default and prints one JSON line per batch with `count`, up to ten
`sampleIds`, cumulative candidate/reset counts, and `cursor`. Only `--confirm`
resets enrichment through `resetNodeProcessingStage`, restricted to `completed`
rows, with reason `kg-reenrich-missing-provider:<plugin>`. `--limit` bounds total
candidates (default 10000); `--batch-size` is 1..5000 (default 1000). Both must be
positive integers; the total limit must be a safe integer. All value flags accept
separate and `--flag=value` forms. `--created-since` requires a valid ISO timestamp
with timezone and filters node creation time inclusively. `--cursor` is exclusive.

Default rungs are all entries mapped to the plugin in `REENRICHMENT_RUNG_PLUGINS`:
Spotify album/track/artist/show/episode; TMDB movie/tv; Wikidata `wd`, `wd:film`,
`wd:television-series`; OpenLibrary `olid`/`isbn`; Podcast Index `podcastguid`/`rssitem`.
`--rungs` may narrow that list; unmapped plugins and rungs are rejected. Provider-local
Apple Podcasts and Podcast Index IIDs remain omitted under R16.

On an error, the command prints cumulative progress, `lastResetId`, and `cursor`
for the last fully successful batch, then fails. Resume with the same plugin,
rungs, date and mode plus `--cursor <printed-cursor>`; adjust `--limit` for the
remaining candidate budget. A null cursor means restart without `--cursor`.
`lastResetId` names the greatest ID actually reset; concurrent eligibility changes
can make it differ from the scanned batch cursor. Each reset is one atomic update;
an interrupted batch can safely be scanned again. `limitReached: true` means the
budget ended, and further candidates may remain even without another batch line.

The missing-provider predicate is `NOT EXISTS` correlated on artifact `node_id`,
requiring `status = 'active'` and `data->'meta'->>'pluginId' = <plugin>`.
The enrichment engine stamps `meta.pluginId` on every artifact; the worker forwards
it into persisted `data.meta`. Any active row from that plugin counts, including
older versions; failed rows do not. No supersession or current-pointer semantics
are implied. The selector action also supports an optional `missingArtifactKind`,
which adds an exact kind filter; the command uses plugin-wide absence.
`idx_artifacts_kind_version_status` helps only when a kind is supplied; there is
no dedicated JSON provenance index. No index or migration is added by this tool.

Enrichment reads aliases from `kg.node_identifiers`, in `created_at, iid` order,
and resolves each through the installed IID inspection and registry packages.
Primary providers run first; providers are deduplicated. Primary hints win, then
the first alias to fill an unset hint wins. Conflicting alias values are dropped
and logged as `droppedAliasHints`; refused aliases are counted as
`skippedAliasIids` once per distinct IID, excluding an alias equal to the primary.
This includes noncanonical, unregistered/provider-local and providerless aliases.
Existing primary-target conflicts still throw. The entrypoint supplies the static
`iidRegistry` binding when reads are enabled, including alias resolution through
the installed IID inspector. Reads remain under
`WORKERS_IID_READ_ENABLED`. The pinned registry emits `mbidType` for typed MBIDs;
it does not yet emit `podcastIndexFeedId` (packages follow-up under R16).

Run maintenance commands from `services/workers` with the configured KG connection:

```sh
bun run command kg-reconcile-iid --limit=100 --after=0xNODE
bun run command kg-backfill-identifiers --limit=100 --after=0xNODE
bun run command kg-backfill-identifiers --yes --limit=100 --after=0xNODE
```

Both verbs default to a dry run. `kg-reconcile-iid --yes` requeues parse with
classification/enrichment cascaded; its optional `--parse-version`,
`--registry-version`, and `--resolver-version` values record package provenance.
`--force` explicitly overrides processing eligibility for reconciliation.

`kg-backfill-identifiers` materializes only supplied IIDs from stored
`classificationResult.identityRungs`; it does not derive identities. Each invocation
handles one ascending `nodes.id` page. `--limit` is an integer from 1 to 1000
(default 100); `--after` is the exclusive cursor. Both `--limit=100` and
`--limit 100` forms (likewise `--after`) are accepted. Repeat with the printed
`nextAfter` until `count` is zero. `aliases` counts rows after primary-ownership filtering, including
existing rows whose inserts are ignored on conflict; it is not a new-insert count.

Both dry-run and apply use one transaction per page, with `SET LOCAL lock_timeout = '5s'` and
`statement_timeout = '30s'`. Dry-run takes no row locks and inserts nothing.
In apply mode, candidate rows take `FOR NO KEY UPDATE` locks so
classification cannot change the projection or primary while aliases are inserted.
The verb only adds aliases; classification completion reconciles removed rungs.
Primary IID and same-primary-scheme rungs are excluded; alias-only rungs are retained,
duplicates are removed, and at most 32 alias rows are projected per node.
One bounded ownership query over the page's candidate IIDs excludes primaries held by
other nodes, including draft/private nodes (R38, proposed default). A concurrent
node creation or primary promotion after that query can still claim the same IID;
Core has no create-reservation path to prevent this accepted race.
Malformed or absent projections are skipped. Classification completion preserves
existing aliases for those inputs; a well-formed empty projection clears rung aliases.
Drizzle 0005 must be applied through Core's regular migration runner first.

### IPFS documents

Atoms whose on-chain data is an `ipfs://<cid>` URI, such as the Portal-era
schema.org atoms on mainnet, are read from a verified cache,
[`kg.ipfs_documents`](./data-model.md#kgipfs_documents). The parse stage
never makes a gateway request: it reads the cache by the atom's canonical
CID, records `ipfs.status` (`resolved`, `pending`, `unavailable` or
`rejected`) in the parse result, and queues a `pending` row for a CID it has
not seen. A second loop in the parse-worker process, `kg-ipfs-resolve`,
claims due rows, fetches each block from a gateway pool as
`<base>/ipfs/<cid>?format=raw`, keeps it only when its sha2-256 matches the
CID, and then requeues the atoms that wait on it, so their next parse
promotes the document. The same loop gives a lazily created predicate the
name of its atom (see [data-model.md](./data-model.md#kgpredicates-and-kgpredicate_stats)).
The classification and enrichment workers read none of these settings.

| Variable | Default | Notes |
| --- | --- | --- |
| `WORKERS_IPFS_FETCH_ENABLED` | `true` | `false` stops every IPFS gateway request. Cache reads, parsing, the requeue step and the predicate step keep running. Independent of `WORKERS_PARSE_REMOTE_FETCH` |
| `WORKERS_IPFS_GATEWAYS` | `https://ipfs.filebase.io,https://gateway.pinata.cloud` | ordered public gateway base URLs, comma-separated, each `http(s)`; empty means no public pool. Both defaults describe themselves as for testing or light use |
| `WORKERS_IPFS_GATEWAY_RPS` | `1` | requests per second for each public gateway, 0.1 to 50. Raise it above 1 only after a slice gate has passed ([runbook](./run-your-own-node.md#6-mainnet-legacy-ipfs-atoms)) |
| `WORKERS_IPFS_GATEWAY_MAX_CONCURRENT` | `8` | in-flight requests per public gateway, 1 to 64 |
| `WORKERS_PARSE_IPFS_GATEWAY_BASE_URL` | unset | optional dedicated gateway, tried before the public pool; `http(s)`; empty means none. Never put a key or any other credential in this URL |
| `WORKERS_IPFS_DEDICATED_GATEWAY_RPS` | `20` | requests per second for the dedicated gateway, 0.1 to 200 |
| `WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT` | `32` | in-flight requests for the dedicated gateway, 1 to 128. At 650 to 880 ms per request, 20 requests per second need 13 to 18 in flight |
| `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN` | unset | **secret**. Sent as a request header to the dedicated gateway and to no other host; requires `WORKERS_PARSE_IPFS_GATEWAY_BASE_URL`. Printable ASCII, at most 4,096 characters; empty means unset |
| `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER` | `x-pinata-gateway-token` | name of that header, a valid HTTP field name other than `accept` or `host`. Not a secret. For an `Authorization` header, the token includes its scheme, for example `Bearer <key>` |
| `WORKERS_IPFS_MAX_DOCUMENT_BYTES` | `262144` | largest block accepted, 1,024 to 1,048,576. A document longer than `WORKERS_PARSE_INSPECT_BYTES` (default 262,144) may not be read as JSON, so raise both together |
| `WORKERS_PARSE_IPFS_REQUEST_TIMEOUT_MS` | `15000` | per-request gateway timeout (was 8000), and the deadline of the cache read during parse |

Settings are read once at process start. A changed value takes effect when
the process restarts; under Compose, edit `.env` and recreate the container
with `docker compose up -d workers-parse`. An invalid value (for example
`WORKERS_IPFS_GATEWAYS=not-a-url`, a token with no dedicated gateway, or a bad
header name) stops the worker at startup with an error that names the
setting and never the token. The token is redacted from every serialized
configuration, log, metric, report and stored row. `docker compose config`
prints it with the rest of the rendered environment, so do not share that
output.

The dedicated gateway is used first while it has capacity, and the public
pool takes the rest. A 429 cools a gateway down for its `Retry-After`
(30 s to 1 hour); timeouts, network errors and other non-200 answers count
toward opening its circuit.
None of them counts against a CID: a document is marked `unavailable` only
after 8 attempts in which every gateway answered about the CID itself (hash
mismatch, oversized, not found, no raw support). The loop claims about 25
seconds of the pool's configured rate at a time, from 50 rows (the default
pool) to 1,000, and after each batch requeues up to four times that many
waiting atoms.

**Two switches, two kinds of request.** `WORKERS_PARSE_REMOTE_FETCH` governs
URL inspection only; IPFS atoms always parse through the cache whatever it
says. `WORKERS_IPFS_FETCH_ENABLED` governs IPFS gateway requests only; it
does not stop URL inspection. Setting both switches to false disables URL
inspection and IPFS gateway requests in the parse-worker process.
Classification, enrichment and other network clients remain independently
active; whole-node egress isolation requires network-level enforcement.
With fetching off, cached documents keep serving and pending atoms stay
pending. `WORKERS_IPFS_GATEWAYS` set to empty with no dedicated gateway has
the same effect as `WORKERS_IPFS_FETCH_ENABLED=false`.

Predicate discovery selects eligible named lazy rows first, with same-tick wrap
and a shared 200-row/attempt cap. It keeps running when fetching is disabled.
Timed selection uses 25 ms predicate-first, up to 500 ms adaptive, and remaining
800 ms range-allowance probes; exhaustion uses a separate 100 ms raw fallback.
Cursor state is process-local; alternating timeouts preserve fallback progress,
but repeated early restarts or saturated conflicts can delay the tail. See
[the runbook](./run-your-own-node.md#predicate-discovery-performance-and-restart-limits)
for original FR-27/AC-32 requirements, repeated deadline summaries, small/large
benchmark tradeoffs and stop/drain guidance. Stopping the parse process also
stops CID resolution/requeue; there is no predicate-only off switch.

Row work has a 1,000 ms budget after selection; writes use at most 100 ms local
PostgreSQL deadlines and respect stricter caller settings. These are constants,
not environment settings. Pool/network waits and scheduling remain outside server
timers, and there is no hard shutdown SLA. No acceptance or audit waiver follows.

Metrics: `atom_workers_ipfs_fetch_total{gateway,outcome}`,
`atom_workers_ipfs_cache_total{result}`,
`atom_workers_ipfs_documents_total{outcome}`,
`atom_workers_ipfs_requeued_nodes_total`,
`atom_workers_predicate_labels_refined_total{result}` and the gauge
`atom_workers_ipfs_pending_documents{kind}`. Gateway labels are hosts only.
Each gateway's circuit appears in the `atom_workers_breaker_*` gauges as
`kg-ipfs-gateway:<kind>:<host>`. A rejected key shows as `gateway_error` and
as status 401 or 403 under the dedicated host in a `kg-resolve-ipfs` report.

Two operator commands go with it. Run them from `services/workers` with
`bun run command <verb>`, like the maintenance commands above; they read the
KG connection and every `WORKERS_*` setting, the token included, from the
process environment and the root `.env`, and a value set on the command line
wins. Both default to a dry run that writes nothing, and both print their report
as one JSON line on stdout; `kg-resolve-ipfs` writes its logs to stderr.

`kg-requeue-stale-parse` requeues parse, with classification and enrichment
cascaded, for atoms parsed by an earlier parse revision:

```sh
bun run command kg-requeue-stale-parse --kinds=ipfs,url,json --limit=100
bun run command kg-requeue-stale-parse --kinds=ipfs,url,json --limit=100 --after=0xLAST_SELECTED_ID --yes
```

- `--kinds=<list>` (default `ipfs,url,json`) selects completed atoms by parse
  kind; a misspelled kind is refused. `--data-prefix=<text>` keeps atoms whose
  data starts with the text. `--limit` is 1 to 1000 (default 100); `--after`
  is the exclusive node-id cursor.
- When `ipfs` is in the kinds, the selection also holds every `failed` or
  `skipped` atom from an earlier revision whose data is a valid IPFS
  reference, whatever its attempts or error, so it is reset with zero
  attempts.
- The dry run prints `currentRevision`, the selected `ids` and `nextCursor`.
  With `--yes`, a node under a live processing lease is retried every
  `WORKERS_RECONCILE_INTERVAL_MS` until the lease ends, never forced. The page
  returns once every selected node is reset or no longer stale, and prints
  `requeued`, `noLongerStale`, `leaseRetries` and `nextCursor`, the last
  selected id (`null` for an empty page, which means the scan has ended).
- On SIGINT or SIGTERM it stops, prints `resumeCursor` (the page's `--after`)
  and exits 1; rerun the page from there. Any other error prints no report
  and exits 1; rerun the page with the same `--after`. Handled nodes are not
  selected again.
- A **scan** is the pages that share one `--kinds` and `--data-prefix`. Start
  every scan with no `--after`, and never reuse a cursor from another scan.

`kg-resolve-ipfs` reports on the cache and, with `--yes`, resolves due
documents in the foreground through the same pool the loop uses:

```sh
bun run command kg-resolve-ipfs
bun run command kg-resolve-ipfs --yes --limit=1000
bun run command kg-resolve-ipfs --retry-deferred --yes
bun run command kg-resolve-ipfs --slice-after=0xCURSOR --slice-through=0xLAST_ID --slice-population=4987 --yes
```

- `--limit` is 1 to 20000 (default 100). `--expect-due=<n>` (with `--yes`)
  exits 1 without fetching when fewer than `n` rows are due, and exits 1
  after the run when fewer than `n` were attempted.
- `--retry-unavailable --yes` sets every `unavailable` row back to `pending`
  with zero attempts. `--retry-deferred --yes` makes every deferred pending
  row due now. Neither fetches.
- `--slice-after`, `--slice-through` and `--slice-population` are given
  together and run the slice gate of the [mainnet runbook](./run-your-own-node.md#6-mainnet-legacy-ipfs-atoms).
  They cannot be combined with `--limit`, `--expect-due` or a retry flag.
- The report always has the same fields: row counts by status, `dueAtStart`,
  `wouldAttempt`, `attempted` and its results, per-host `gateways` (requests,
  statuses, timeouts, p50 and p95 latency, hash mismatches), `observedRps`,
  `estimatedRemainingCids` (every unresolved `ipfs://` CID on the node,
  requeued or not), `projectedHoursRemaining`, `stopReason` and `slice`.
- It never waits for a cooldown. It exits 0 when it stops at `limit` or with
  nothing due, and 1 when no gateway is usable (`no_usable_gateway`), on
  SIGINT or SIGTERM (`shutdown`), or when a slice is refused or incomplete.
  Every exit releases the rows it holds.
- With fetching disabled or an empty pool, `--yes` attempts nothing and the
  report says `fetchEnabled: false`.

## Atom services (`services/atom-services`)

| Variable | Default | Notes |
| --- | --- | --- |
| `ATOM_SERVICES_PORT` | `4010` | health `/health` |
| `ATOM_SERVICES_AUTH_TOKEN` | unset | optional bearer gate for the service |

## Optional provider keys (enrichment/classification)

All optional. Missing keys → the plugin degrades or skips; public sources
(Wikipedia, Wikidata, OpenGraph, favicons, GitHub public data) work keyless.

`SPOTIFY_CLIENT_ID` + `SPOTIFY_CLIENT_SECRET`, `GITHUB_TOKEN`,
`ETHERSCAN_API_KEY`, `BRANDFETCH_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`,
`OPENAI_API_KEY` / `ANTHROPIC_API_KEY` (reserved for the Search tier).

Provider credentials are stripped at the provider HTTP boundary (`ProviderHttpError` keeps only the status, the provider hostname, and a URL without query, fragment, or userinfo) and the enrichment engine redacts every plugin error message it emits. Workers redact diagnostics again before persisting them, and atom-services redacts classification resolver errors, enrichment errors, skipped reasons, and batch item errors before returning them on every endpoint. Existing rows are not rewritten by this change; rotate ETHERSCAN_API_KEY in environments that previously persisted provider errors.
