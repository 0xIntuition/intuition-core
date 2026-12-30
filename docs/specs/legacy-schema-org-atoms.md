---
artifact: spec
title: Read legacy schema.org atoms on mainnet by resolving, verifying and classifying their IPFS documents
status: accepted
revision: 14
---
# Spec: legacy-schema-org-atoms

## Integration status (2026-12-30)

The package set in FR-5 reconciles the published cancellation fix with Core's
manifests and lockfile. Local integration evidence does not authorize a release.
The original FR-27/AC-32 first-tick acceptance criterion remains in force.
The optimized eligible-first selector passes the original five sparse PostgreSQL
cases locally, including V1/V2 tails, insertion and naming behind the cursor.
That repairs the ordinary first-tick regression; it does not establish arbitrary
overload fairness or progress through indefinitely repeated early restarts.
The behavior and limits below preserve the acceptance bar for independent final
review. Historical decision tables retain their original version references;
FR-5 is the current candidate package contract. Dependency audit findings and
the absence of a proven complete V2 rollback release remain unresolved.

## Problem

A Core node pointed at Intuition mainnet (chain 1155) cannot read most of the
graph. 146,957 of 270,288 atoms (54%) are `ipfs://<cid>` pointers to small
schema.org JSON-LD documents, and about 200,000 of 286,566 triples use such an
atom as their predicate. Core indexes the on-chain bytes but never fetches the
documents, so these atoms have no name, description or image, are searchable
only by CID, and most predicates are labeled with a 66-character atom ID.
Node operators and API consumers therefore still depend on the legacy indexer
to read mainnet.

## Goals

Each goal names the intent outcome it serves and the requirements that
deliver it.

1. **Resolution** (outcome 1; FR-1, FR-6 to FR-8, FR-11 to FR-17, FR-20,
   FR-31, FR-33). After the backfill on a keyless node with default
   settings, at least 99% of the atoms in the reference manifest of
   legacy-resolved atoms (146,836 atoms with legacy status `Resolved`,
   measured 2026-11-24) meet both conditions: a non-empty
   `data_resolved.name`, and search text that does not contain the atom's
   CID. The manifest query reports that combined count as
   `named_without_cid`. Atoms outside the manifest do not count. Baseline:
   0 of 146,957.
2. **Raw type** (outcome 2; FR-9). Every parsed atom has the `raw_type` its
   encoding implies. Baseline: every chain atom that is not an IID is
   `string`.
3. **Normalization** (outcome 3; FR-19 to FR-21, FR-26, FR-28). For
   schema.org documents newly promoted by this change, no top-level key
   has JSON null or a string value that trims to `""`, `"null"` or
   `"undefined"`; nested values and retained older documents are outside
   this guarantee. Zero schema.org documents have an enrichment target
   that comes from a field other than `url` or `sameAs`, in either planner
   or in what providers receive. Baseline: junk is promoted as-is, and 48
   of 405 sampled documents get their `image` as the target.
4. **Parity** (outcome 4; FR-19). Normalized `name`, `description`, `url`
   and `image` equal the legacy indexer's values on at least 99% of a
   committed fixture corpus, per field. Baseline measured for this spec on
   2026-11-24: 220 of 220 on all four fields, on a random live sample.
5. **Classification** (outcome 5; FR-4, FR-22 to FR-25). Documents are typed
   by `@type`. Generic `Thing`s are refined only through an offline URL
   allowlist. schema.org vocabulary URL atoms become `DefinedTerm` and are
   parsed and classified without a request, in the scope Goal 6 states.
   `caip10:` atoms are recognized offline. Baseline:
   `https://schema.org/keywords` is typed `WebSite` and fetched during
   parse; `caip10:` atoms are typed `Thing` from plain text.
6. **Enrichment** (outcome 6; FR-21, FR-23, FR-26). Existing providers run
   from the document's `url`, then its `sameAs`. No provider is added. For a
   schema.org document, providers receive the selected target and no other
   URL of the document. In the KG worker stages, no stage selects a
   schema.org vocabulary URL as a fetch or enrichment target, and a
   vocabulary term atom is parsed and classified without a request. The KG
   worker stages are parse, classification and enrichment in
   `services/workers`, running the default plugin list of FR-22; non-goal
   20 names what stays outside. Baseline: the handoff carries the
   document's own `url` and `sameAs`, and providers read them when the plan
   has no target.
7. **Predicate labels** (outcome 7; FR-23, FR-27). No lazily created
   predicate keeps `label = id` once its atom has a name. Baseline: every
   lazily created predicate has `slug = label = id`. The target is the
   registry `/api/predicates` returns. Triple labels are a separate path
   that this goal does not change (see "Predicates" under "What exists
   today").
8. **Verified, cached resolution** (outcome 8; FR-6, FR-7, FR-11, FR-17,
   FR-20, FR-37).
   100% of the IPFS content this change promotes has been checked against
   its CID, at parse completion and at enrichment completion alike.
   A value that an earlier version promoted and that this change retains
   carries no such guarantee; "Security and privacy" gives the rule that
   tells the two apart. Each CID is
   stored once. Parsing an atom makes zero gateway requests. Zero persisted
   parse results and zero API responses contain a worker gateway URL (the
   dedicated gateway or a pool entry). Zero persisted rows, log lines,
   metric labels, reports, error messages and API responses contain the
   dedicated gateway token. Baseline: no verification and no
   cache, and a configured dedicated gateway URL is persisted in every
   IPFS parse result. Core has no way to send a gateway key except inside
   that URL.
9. **Rate-limit and outage safety** (outcome 9; FR-12 to FR-18, FR-31,
   FR-32, FR-35, FR-36). Gateway rate limiting and outages of any length
   cause zero parse failures, zero dead-lettered atoms, zero opens of the
   parse circuit and zero documents marked `unavailable`. During a fetch
   backlog, every batch is followed by a requeue step handling up to four
   times the batch size in eligible nodes; remaining eligible nodes are
   reconsidered on subsequent ticks. The batch is 50 CIDs and the requeue
   step 200 nodes on the default pool, and both are sized from the
   configured rates above it (FR-14, FR-15). Promotion also waits for the
   parse queue and any live downstream lease.
   A full mainnet backfill needs no operator intervention, including after
   an outage ends. Planning estimate on the default pool: 20 to 41 hours.
   With a keyed dedicated gateway at its default settings (20 requests per
   second, 32 in flight), the dedicated gateway sustains at least 18
   requests per second at the measured latency, and the estimate is about
   2.2 hours with that gateway alone and about 2.5 hours with the default
   public pool behind it ("Throughput" under "Rollout and rollback").
   Baseline: a gateway that needs a key cannot be used at all, and an
   in-flight cap of 8 holds any gateway to about 12 requests per second at
   that latency.

Outcomes 10 to 15 of the intent describe this document. They are met by the
gap table and departures table under "What exists today", the DDL and SQL
under "Data and interface changes", the test plan under "Verification map",
and the runbook and lanes under "Rollout and rollback". FR-34 and FR-35
make two parts of that runbook testable: what a code rollback leaves in
place, and the slice gate that precedes the full backfill.

## Non-goals

1. Implementing any of this, filing tickets, running the full mainnet
   backfill, live migrations or any deployment.
2. Dedicated enrichment providers for the Deep3 trust-assessment cluster
   (28.7k atoms) and the ERC-8004 agent cluster (26.5k atoms).
3. Migrating legacy atoms to IID, or adding identity-ladder rules for them.
4. Merging refined predicates into baseline predicates, and curating or
   deduplicating predicates that share a name.
5. Pinning, re-hosting or proxying third-party IPFS content or media. Core
   never fetches a document's `image`.
6. Changes to chain ingestion or projections beyond two comment fixes.
7. Resolving bare CID strings without a scheme (50 atoms), recovering the 121
   malformed `ipfs://` URIs, and typing the roughly 137 untyped inline JSON
   blobs.
8. Browser QA and explorer changes. The explorer prefers `display.image`
   when its semantic-reads flag is enabled; otherwise it uses its existing
   resolved-image extraction (`atomDisplayImage`,
   `apps/explorer/src/lib/atom-presentation.ts`, lines 42 to 50).
9. Testnet or other chains.

Cut from the earlier draft, with the reason:

10. **Unverified content.** Every codec present on mainnet can be verified
    with no new dependency (FR-11), so nothing unverified enters the graph.
11. **Multi-block and path-bearing CIDs.** Zero atoms carry a path and the
    largest sampled document is 38 KB, far below one 256 KiB block.
12. **The `ipfs-media` enrichment plugin, the `legacy-document` artifact and
    `identityStrength`.** No required outcome reads them.
13. **Key aliasing (`Display Name` to `name`), `additionalProperty`
    regrouping and schemeless-URL upgrading in the normalizer.** They change
    meaning beyond what parity needs and affect a handful of documents.
14. **The CAIP-19 name hint and the bare-CID hint.** Nothing in scope reads
    them. They belong with the ERC-8004 provider.
15. **An account type for non-`eip155` `caip10:` atoms.** 11,186 of the
    16,193 are other namespaces, mostly `bip122`. The only account slug is
    `ethereum-account`, and a new slug is an identity-sensitive upstream
    change.
16. **A parser fix for non-2xx responses on URL atoms.** After this change
    Core never routes IPFS through the parser's own fetch, and the fix would
    change parser output for existing URL atoms.
17. **Gateway authentication beyond one secret request header on the
    dedicated gateway.** The owner reversed the earlier non-goal
    "authenticated gateway tokens or headers" when reviewing revision 9
    (decision 6): the dedicated gateway may now be sent one secret header
    (FR-36). Still out of scope: a key in the gateway URL or in a query
    parameter, a key for a public pool gateway, more than one header,
    more than one dedicated gateway, and signed or OAuth requests.
18. **Labels for predicates whose atom is plain text.** Clients already show
    the atom's `data` on those edges.
19. **Passing `WORKERS_PARSE_ALLOW_HTTP` and
    `WORKERS_PARSE_ALLOW_PRIVATE_NETWORKS` through Compose.** They relax the
    guard for every URL the parse stage fetches, not only for a gateway. A
    dedicated gateway on a private address or plain HTTP is an operator
    decision made outside the default stack (see open questions).

Deferred to a follow-up by the owner when reviewing revision 12:

20. **Stateless atom-services vocabulary handling and provider redirect
    policy for vocabulary URLs. Owner: maintainer. Separate issue.** The
    vocabulary rules of this spec cover the three KG worker stages running
    the default plugin list. `/v1/process`, `/v1/process/batch` and any
    caller-selected `classification.pluginIds` in `services/atom-services`
    keep today's request handling and enrichment URL reconstruction; the
    service changes only by registering the plugin (FR-22). A provider that
    follows a redirect from a valid, non-vocabulary target to a schema.org
    page is outside this change and goes to the follow-up. The follow-up
    starts from findings 1 to 3 of the critique of revision 12, which this
    spec does not act on:
    1. With `classification.pluginIds: ['default-url']`, `process` forwards
       the filter, `legacy-vocabulary` is filtered out, and
       `https://schema.org/keywords` is classified `WebSite` through the
       resolver's pinned HTTP transport. A bypass placed at enrichment runs
       too late to prevent that request.
    2. The default URL resolver and the enrichment HTTP hop use the pinned
       Node transport of `@0xintuition/atom-parser/ssrf`, so a replaced
       global `fetch` records none of their requests. A proof of zero
       requests on these paths needs fail-closed interception of both
       transports, installed before the runtime is imported.
    3. The pinned OpenGraph provider follows public redirects and its
       page-source policy admits schema.org: in an offline probe a target
       of `https://example.com/from` followed a 302 to
       `https://schema.org/Thing`. Removing URL fields from the handoff
       (FR-26) does not constrain redirects.

## What exists today

**Pipeline.** `crates/projections/src/projection/dual/core_entities.rs`
inserts `kg.nodes` rows with `raw_type = 'string'` and lazy `kg.predicates`
rows as `(id, slug, label) = ($1, $1, $1)` with `ON CONFLICT (id) DO NOTHING`
(lines 477 to 505). The workers in `services/workers` claim rows stage by
stage under a 60-second lease: parse (`src/kg/atom-parsing/index.ts`),
classify (`src/kg/atom-classification/index.ts`), enrich
(`src/kg/atom-enrichment/index.ts`). Stage state goes through
`packages/database-kg/src/actions/processing.ts`. A claim is one `UPDATE`
whose `WHERE` checks the stage status, the lease and the prerequisite
stage. Completion writes are guarded by the claim's run id
(`stageRunGuard`). `renewNodeProcessingLease` exists but no worker calls
it, so a lease is never renewed. The stage actions take no time from their
caller: `claimNodeProcessingStage`, `requeueNodeProcessingStage` and
`renewNodeProcessingLease` each read the clock themselves with `new Date()`
(`processing.ts`, lines 81, 418 and 718) and have no `now` input.

**Requeue.** `requeueNodeProcessingStage` (`processing.ts`, lines 387 to
477) checks for a live lease with an ordinary `SELECT`, then issues a
separate unconditional `UPDATE` in the same transaction. A stage claim that
commits between the two statements has its lease erased. Today only
operator commands call it. Without `force`, the action refuses a node when
the requested stage or, with cascade, any downstream stage is `processing`
under a lease that has not expired: it throws an invalid-input error and
changes nothing. No caller retries after that refusal. The reset covers
stage status, attempts, lease, error and stage result. It does not touch
`data_resolved`, `search_text`, `raw_type` or `classification_type`.

**Promotion.** `completeNodeProcessingStage` (`processing.ts`, lines 230 to
270) writes a promoted field only when the completion supplies it; an
omitted field keeps its stored value. The parse worker always supplies
`searchText`, supplies `dataResolved` only when the parse found a
structured document, and supplies `rawType` only for an IID
(`src/kg/atom-parsing/index.ts`, lines 130 to 138). Without an identity
plan, enrichment completion promotes nothing when it has no structured
document. Identity plans can instead promote presentation derived from
provider artifacts. `buildEnrichmentCompletionPromotedFields`
(`src/core/enrichment.ts`, line 266) checks `plan.identity` first and, when
it is set, returns `buildIdentityPromotedFields(plan, artifacts)` (line
412), which builds `dataResolved` and `searchText` from the first provider
artifact and returns nothing only when there is no artifact. A stored
document or raw type therefore survives a re-parse that produces neither.

**Enrichment reads the stored parse result.** The enrichment worker does
not re-run parse. It reads the claimed node's persisted `parse_result`
(`src/kg/atom-enrichment/index.ts`, line 117), builds its plan from it and
passes that plan to `buildEnrichmentCompletionPromotedFields` (line 290),
which promotes the plan's structured document whenever it is an object
with a name or description. A node that ran an earlier version with a
dedicated gateway can hold an IPFS parse result whose structured document
came from a gateway response nobody checked. Retrying enrichment alone on
such a node promotes that document again, with no parse in between.

**Parse.** `parseAtom` from `@0xintuition/atom-parser` 0.1.0 calls
`inspectRemote(result, policy)` with no way to inject a fetcher. With no
gateway configured it returns `REMOTE_FETCH_SKIPPED_NO_IPFS_GATEWAY` and
parse completes. `toCompactParseResult` (`src/core/parse.ts`) drops warnings
and the remote outcome, so nothing persisted marks an atom as unresolved.
The parse worker promotes `rawType` only for IIDs (lines 130 to 138).
`inspectResponse` does not reject non-2xx responses, so a gateway's 429 or
404 body can be analyzed as the atom's document. `RemoteFetchOptions` has
`fetcher` and `resolve` only; it carries no headers and no abort signal.
`WORKERS_PARSE_REMOTE_FETCH` (default `true`) becomes
`config.parseOptions.remoteFetch` (`src/shared/config.ts`, line 202), and
the parser skips `inspectRemote` for every atom, URL and IPFS alike, when
that option is `false` (`atom-parser/dist/parse.js`, line 20). One switch
therefore governs both kinds today.

**Gateway URL in stored results.** `loadWorkerConfig` puts
`WORKERS_PARSE_IPFS_GATEWAY_BASE_URL` into `config.parseOptions` as
`ipfsGatewayBaseUrl` (`src/shared/config.ts`, line 211), and the parse
worker hands the whole object to `parseAtom`. The parser builds
`result.gatewayUrl` from that base and the CID (`atom-parser/dist/detect.js`,
`tryIpfs`), with or without `remoteFetch`. `toCompactParseResult` copies it
into `hints.gatewayUrl` (`src/core/parse.ts`, line 93), which is persisted
in `kg.nodes.parse_result`. The detail API returns the parse result on both
mappings of `exposeAtomDetailView`. A credential an operator puts in the
dedicated gateway URL is therefore stored on every IPFS atom and served to
API clients. Nothing in the repository reads `hints.gatewayUrl`.

**Keyed gateways.** A dedicated gateway is configured as a URL and nothing
else: no worker setting holds a gateway key, and the parser's
`RemoteFetchOptions` carries no request headers. A gateway that needs a
key can therefore be given one only inside the URL, where the paragraph
above shows it is stored and served. A Pinata dedicated gateway is such a
gateway: it serves only the account's own pins unless a gateway key is
sent, and almost none of the legacy CIDs are pinned to an operator's
account. Pointed at one without a key, `parseAtom` from `atom-parser`
0.1.0 reports `remote.outcome: "success"` with status 401, no structured
document and no warning, so Core cannot use a keyed gateway today and
does not say so. The measurements are under "Checks made on 2026-11-25".

**Retries.** A claim increments the stage's attempts. Retriable failed rows
are offered again on every 10-second reconcile, oldest first, up to
`WORKERS_MAX_ATTEMPTS = 5`. There is no not-before column. An error that
`classifyWorkerError` marks `circuitProtected` (429, 502 to 504, timeouts) is
rethrown, opens `kg-parse-worker:atom-parser` after five failures and stops
parse for every atom. `CircuitBreaker`
(`src/shared/circuit-breaker.ts`) counts consecutive failures, a success
resets the count, and an open circuit admits one probe call after its reset
period.

**Exhausted attempts.** A node whose parse used all its attempts is offered
to no worker again. `claimNodeProcessingStage` and
`listNodeProcessingCandidates` both require the stage's attempts to be
below `maxAttempts` (`processing.ts`, lines 103 and 145 to 157), and a
`failed` row is offered only while its stored error is retriable. Such a
node has `parse_status = 'failed'` and, when it never completed a parse or
was requeued before the failure, a null `parse_result`. A `skipped` parse
is never offered either. Only a reset that sets attempts back to zero
brings such a node back: `requeueNodeProcessingStage` (line 447), which
cascades, or `resetNodeProcessingStage` behind `kg-backfill-parse`, which
by default resets the `failed` and `skipped` rows of the stage, takes no
filter on `data` and does not cascade.

**Structured documents.** Once a document is present,
`deriveClassificationPlan` (`src/core/classification.ts`) types it from
`@type` and skips the classification engine. `resolveStructuredDocumentTarget`
(`src/core/structured-targets.ts`, line 17) takes the first http entry of
`urlCandidates`. The parser builds that list from twelve fields in this
order: `url`, `contentUrl`, `homepage`, `externalUrl`, `downloadUrl`,
`codeRepository`, `logoUrl`, `iconUrl`, `image`, `imageUrl`, `audio`,
`audioUrl`, and then `sameAs` (`atom-parser/dist/structured.js`,
`URL_CANDIDATE_FIELDS`). So ten fields other than `url` outrank `sameAs`.
`buildEnrichmentCompletionPromotedFields` (`src/core/enrichment.ts`, line
266) promotes the raw document as `data_resolved` a second time at
enrichment completion.

**Target fallbacks and the provider handoff.** The selector is not the only
source of a target. `deriveClassificationPlan` uses
`documentTarget.url ?? fallbackTarget.url` (`src/core/classification.ts`,
line 66). `deriveEnrichmentPlan` takes the stored classification result's
`targetUrl`, then the document target, then `resolveFallbackUrl`
(`src/core/enrichment.ts`, lines 224 to 227). For parse kind `url`,
`resolveFallbackUrl` returns the remote final URL, then the canonical id,
then the raw input (`src/core/structured-targets.ts`, lines 45 to 60); for
every other kind it returns nothing. The parser gives a URL atom a
structured document only when the response body is JSON
(`atom-parser/dist/remote.js`, `classifyRemoteKind`), not from JSON-LD
embedded in an HTML page. `buildClassifiedInputFromPlan`
(`src/core/enrichment.ts`, line 296) spreads the whole document into
`jsonLd`, so the document's `url` and `sameAs` reach providers even when the
plan has no target. In `@0xintuition/atom-enrichment` 0.1.0, `getRequestUrl`
(`dist/plugins/providers/__shared__/request.js`) reads `hints.url`, then
`jsonLd.url`, then `jsonLd.sameAs`. The `tmdb` provider reads all three
directly, and the `coingecko` provider and the enrichment cache key read
`hints.url` and `jsonLd.url`. A provider can therefore fetch a URL the
selector rejected.

**Classification engine.** URL classification is not offline. In
`client-only` mode the engine still fetched the target page for a URL with no
platform pattern (observed for this spec). `caip10:eip155:1:0x…` classifies
as `Thing` by `plain-text`. `https://schema.org/keywords` classifies as
`WebSite` by `default-url-resolver`. A bare `0x…` address classifies as
`EthereumAccount` with `canonicalId` `eip155:1:0x…`.

**Egress outside the parse worker.** `WORKERS_PARSE_REMOTE_FETCH` is read
by the parse stage only. When a parse leaves no structured document,
`deriveClassificationPlan` sets `runtimeInput` to the fallback target, the
normalized input or the raw input
(`services/workers/src/core/classification.ts`, line 101), whatever the
parse switch was, and the classification worker passes it to
`classificationRuntime.engine.classify`
(`src/kg/atom-classification/index.ts`, line 148). The enrichment worker
calls `engine.enrich` with `runtime: 'server'`
(`src/kg/atom-enrichment/index.ts`, line 227), and its providers make
their own requests. A URL atom parsed with remote fetching off can
therefore still be fetched at classification, and no worker setting stops
every outbound request. `docs/configuration.md` (line 72) tells production
operators to pair the application-level checks with network-level egress
allow-listing "or disable remote parse fetching" in air-gapped or
untrusted environments. The second alternative does not isolate a node,
for the reason above.

`@0xintuition/atom-runtime` accepts `pluginOverrides.classification`, which
replaces the default list, and exports `createClassificationPlugins`. Core
reaches it through `services/atom-services/src/service/runtime.ts`, which
both `services/workers` and `services/atom-services` use.

**Predicates.** `kg.predicates.slug` is `NOT NULL UNIQUE`
(`packages/database-kg/src/schemas/kg/predicates.ts`). Fourteen baseline
predicates are seeded on every migrate with `ON CONFLICT (slug) DO NOTHING`
(`src/seeds/predicates.ts`). `/api/predicates` (`services/api/src/app.ts`,
line 717) is the only reader of `label` and `slug`. With semantic reads
enabled in both the API and explorer, triple labels prefer the predicate
atom's display name or resolved name. With the default flags off, they use
raw data and the existing fallback. Predicate registry labels are returned
independently by `/api/predicates`. The two flags are separate:
`exposeExpandedAtomTerm` (`services/api/src/atom-view.ts`, line 157)
returns only `id`, `data`, `classificationType` and `rawType` for a
triple's terms unless `API_ATOM_SEMANTIC_READS_ENABLED=true`, and
`termDisplayLabel` (`apps/explorer/src/lib/atom-presentation.ts`, line 52)
reads `display.name` or the resolved name only when the explorer's own
`VITE_ATOM_SEMANTIC_READS_ENABLED` is on. Refining the registry (FR-27)
therefore changes `/api/predicates` and does not change a default triple
label.

**API.** `resolveDisplay`, `firstString` and `firstImage`
(`services/api/src/atom-view.ts`, lines 344 to 426) accept any non-blank
string, so `"null"` and `ipfs://` values pass through. `display` exists only
when `API_ATOM_SEMANTIC_READS_ENABLED=true` and is not described in
`docs/openapi.yaml`. With the flag off, `exposeAtomDetailView` (line 115)
returns the stored node row minus `iid` and `context`, and expanded terms
still carry `rawType` and `classificationType`. Stored values therefore
reach clients whatever the flag says.

**Operator commands.** `kg-backfill-parse` resets only the parse stage, has
no data filter and by default skips `completed` rows. `kg-requeue-parse`
cascades but takes one node id. `kg-reconcile-iid` is the paged,
dry-run-first, cascading shape to copy
(`services/workers/src/kg/commands/index.ts`, lines 258 to 380).

**Configuration and Compose.** `services/workers/src/index.ts` calls
`loadWorkerConfig()` once at process start (line 12); nothing reloads it.
`docker-compose.yml` gives each service an explicit `environment` list and
no `env_file`. The three worker services share one `workers-env` block, and
no IPFS setting appears in it or under `api`, so a value in the operator's
`.env` reaches a container only if the Compose file names it.
`WORKERS_PARSE_IPFS_GATEWAY_BASE_URL` is declared as
`z.string().trim().url().optional()`, so an empty string fails startup. CI
already renders Compose with `docker compose config --format json` and
asserts on the result (`.github/workflows/ci.yml`, "Validate compose
config"). Neither loader accepts an empty environment as a comparison
point: `loadConfig({})` in `services/api/src/config.ts` throws
`DATABASE_KG_URL must be set` (line 55), and `loadWorkerConfig({})`
generates a new `workerId` from the process id, the clock and a random
value on every call (`src/shared/config.ts`, lines 169 to 171) and has no
database URL. Compose sets `DATABASE_KG_URL` for both services and does not
set `WORKERS_ID`. Operator commands run from `services/workers` as
`bun run command <verb>` (`docs/configuration.md`).

**Packages and policy.** Core pins `@0xintuition/*` at exactly `0.1.0` in the
root, `services/workers` and `services/atom-services` manifests.
`atom-runtime@0.1.0` depends on `atom-parser` and `atom-classification` as
`^0.1.0`. Upstream's release policy bumps the patch version for a compatible
change below `1.0.0`. `bunfig.toml` exempts the first-party packages from
the 14-day release-age rule. `multiformats` is present only as a dependency
of `atom-parser`. `CONTRIBUTING.md` requires an agreed issue before code
for public APIs, database schemas, deterministic IDs, classification slugs
and predicate keys, and maintainer review with a migration note for
atom and triple IDs, classification output, parser output shapes and
predicate keys.

**Checks made for this spec on 2026-11-24**, against the public legacy
GraphQL, the public RPC and public gateways:

- 146,957 `ipfs://` atoms; 0 carry a path; 136,195 are `bafkrei…` (CIDv1
  raw), 10,719 are `Qm…` (CIDv0 dag-pb) and 29 are `bafy…`. The legacy
  indexer reports 146,836 of them as `Resolved` and 121 as `Failed`.
- A random sample of 220 documents: 220 fetched as raw blocks, 220 matched
  their CID by sha2-256 (206 raw, 14 single-block dag-pb), largest 2,242
  bytes. Normalized `name`, `description`, `url` and `image` matched the
  legacy indexer on 220 of 220. The legacy indexer does no trimming and
  stores a missing field as `""`.
- Gateways: `ipfs.filebase.io` answered 165 of 165 at 530 ms median (903 ms
  p95). `gateway.pinata.cloud` answered 55 of 55 at 6.1 s median (7.7 s
  p95). No 429 at about 1.3 requests per second combined. `ipfs.io` and
  `dweb.link` redirect raw-block requests to a host that returned 5xx.
  `ipfs.4everland.io` timed out on every sampled document.
- A CID that nobody has published (one valid random `bafkrei…`, one request
  to each default gateway, 35 s client timeout): neither gateway answered
  and neither returned 404. On the default pool a missing document looks
  like a timeout, not like a "not found".
- Smoke windows on chain 1155, counted on both GraphQL and RPC logs: block
  1,325 (90 atoms), blocks 4,988,100 to 4,988,200 (61 atoms) and blocks
  7,909,683 to 7,909,700 (24 atoms).

**Checks made on 2026-11-25**, by the owner, against a Pinata dedicated
gateway (`<name>.mypinata.cloud`) with real mainnet legacy CIDs. They are
the evidence for decision 6 below, for the dedicated gateway's default
rate of 20 requests per second and for its in-flight cap of 32:

- Without a gateway key the gateway answers 401 ("This content cannot be
  requested through the gateway you are using"). With the key in the
  request header `x-pinata-gateway-token` it answers 200. The query
  parameter `pinataGatewayToken` also works, but it puts the secret in a
  URL and does not fit the `<base>/ipfs/<cid>?format=raw` request, so this
  spec uses the header only.
- `?format=raw` with `Accept: application/vnd.ipld.raw` returns
  `application/vnd.ipld.raw` blocks. Both `bafkrei…` (raw) and `Qm…`
  (dag-pb) blocks hash-verify against their CIDs. Without `format=raw` a
  dag-pb CID returns the unwrapped file (68 bytes instead of the 76-byte
  block), which cannot be verified. This confirms the request of FR-12 and
  the verification of FR-11.
- Warm sample, 512 CIDs fetched one at a time: 512 of 512 returned 200 and
  verified, 0 mismatches, 623 ms median, 789 ms p95.
- Ramp over the same 512 CIDs at 2, 5, 10, 20 and about 29 requests per
  second achieved: 0 responses were 429 across 1,540 requests.
- Cold run, 1,490 CIDs not fetched before, at 19.8 requests per second:
  1,474 returned 200 and verified, 0 mismatches, 0 responses were 429,
  667 ms median, 880 ms p95. 16 requests ended in transient connection
  errors and did not recur on a rerun (0 errors in 600 requests at 20 per
  second). FR-13 already classes such errors as gateway-level and defers
  the CID.
- At 650 to 880 ms per request, 8 requests in flight complete about 9 to
  12 per second, so an in-flight cap of 8 cannot carry 20 requests per
  second. 20 per second needs 13 to 18 in flight.

### Gaps and where each is closed

| Gap | Closed by | Files and packages | Lane |
|---|---|---|---|
| G1 IPFS never fetched by default | Resolve loop, on by default (FR-12 to FR-14, FR-18, FR-32) | `services/workers/src/core/ipfs-resolver.ts` (new), `src/shared/config.ts`, `docker-compose.yml`; `atom-parser` | L1, L5, L6 |
| G2 One gateway, no fallback or backoff | Ordered pool with per-gateway rate, cooldown and circuit; token-owned claims (FR-12, FR-13, FR-31) | `src/core/ipfs-resolver.ts` (new), `src/shared/circuit-breaker.ts` | L3, L6 |
| G3 Bytes not checked against the CID | Block-level sha2-256 check before storing and on every read (FR-7, FR-11) | `src/core/ipfs-verify.ts` (new); `atom-parser` `decodeIpfsCid` | L1, L5, L6 |
| G4 No content-addressed cache | `kg.ipfs_documents` (FR-6, FR-7) | `packages/database-kg/src/schemas/kg/ipfs_documents.ts` (new), `src/actions/ipfs-documents.ts` (new) | L3 |
| G5 `raw_type` stays `string` | Promotion from the parse kind (FR-9) | `src/kg/atom-parsing/index.ts`, `crates/projections/.../core_entities.rs` (comments) | L4 |
| G6 Image or other non-`url` field used as the enrichment target | For schema.org documents, targets come from `url`, then `sameAs`, only (FR-21) | `src/core/structured-targets.ts` | L4, L8 |
| G17 Planner fallbacks and the provider handoff can supply a URL the selector rejected | For schema.org documents FR-21 is the only source of a target in both planners, and the handoff exposes that target and no other URL of the document (FR-26) | `src/core/classification.ts`, `src/core/enrichment.ts` | L8 |
| G7 Junk values promoted | Normalizer applied at both promotions, plus an API read filter (FR-19, FR-20, FR-28) | `src/core/legacy-document.ts` (new), `src/core/parse.ts`, `src/core/enrichment.ts`, `services/api/src/atom-view.ts` | L4, L9 |
| G8 `ipfs://` images unusable by clients | `display.image` gateway URL and `display.imageUri` (FR-28) | `services/api/src/atom-view.ts`, `src/config.ts`, `docs/openapi.yaml` | L9 |
| G9 No predicate label refinement | Periodic label and slug refinement (FR-27) | `packages/database-kg/src/actions/predicate-labels.ts` (new), `src/core/predicate-slug.ts` (new) | L7 |
| G10 Legacy `Thing` never re-typed | Offline URL-pattern refinement (FR-4, FR-25) | `atom-classification`; `src/core/classification.ts` | L2, L8 |
| G11 schema.org vocabulary URLs misread | `legacy-vocabulary` plugin; in the KG worker stages a term atom is parsed and classified without a request and no stage selects a vocabulary URL as a target (FR-4, FR-21 to FR-23, FR-26) | `atom-classification`; `services/atom-services/src/service/runtime.ts`, `src/kg/atom-parsing/index.ts` | L2, L8 |
| G12 `caip10:` and bare CIDs unrecognized | `caip10:` recognized (FR-24). Bare CIDs are out of scope: 50 atoms with ambiguous intent | `atom-classification` | L2, L8 |
| G13 Periodic requeue can erase a live lease | Row lock before the lease check (FR-15) | `packages/database-kg/src/actions/processing.ts` | L6 |
| G14 Coverage cannot be measured against the legacy population | Committed reference manifest and a manifest-joined query that counts a name and CID-free search text together (FR-33) | `tests/fixtures/legacy-mainnet/manifest/` (new), `docs/run-your-own-node.md` | L10, L11 |
| G15 A configured gateway URL is persisted in parse results and served by the detail API, and the URL is the only place a gateway key can be put | Gateway URLs reach the resolve loop only; `hints.gatewayUrl` is not written (FR-7). A gateway key is a separate secret setting, sent as a request header to the dedicated gateway only, never placed in a URL and never persisted, logged, labeled, reported or served (FR-36, FR-37) | `src/shared/config.ts`, `src/core/parse.ts`, `src/kg/atom-parsing/index.ts`, `src/core/ipfs-resolver.ts` (new), `tests/ipfs-gateway-secrecy.test.ts` (new) | L5, L6 |
| G16 A code rollback does not undo promoted documents, raw types or refined predicates | Stated as a limit, pinned by a fixed-row check (FR-34); no reversal ships | `packages/database-kg/src/actions/processing.ts` (tests), `docs/run-your-own-node.md` | L6, L11 |
| G18 Enrichment completion promotes whatever document the stored parse result holds, so an enrichment-only retry can promote an unchecked legacy IPFS document | For parse kind `ipfs`, enrichment promotes only from a parse result that records a verified document (FR-20) | `src/core/enrichment.ts` | L4, L5 |
| G19 A stale node refused for a live lease is never revisited, so it can keep its old parse result, CID search text and `hints.gatewayUrl` | `kg-requeue-stale-parse` retries lease refusals until the node is reset or no longer stale, and advances its cursor only then (FR-17) | `src/kg/commands/index.ts` | L4 |
| G20 A slice can be gated while some of its nodes are failed or still hold an old parse result | `unparsed` counts every slice node that is not completed at the current parse revision, and such a node refuses the gate (FR-16, FR-35) | `src/kg/commands/index.ts`, `docs/run-your-own-node.md` | L6, L11 |
| G21 One switch, `WORKERS_PARSE_REMOTE_FETCH`, gates URL inspection and IPFS resolution together | IPFS atoms always parse through the cache-only resolver; the switch keeps governing URL inspection, and `WORKERS_IPFS_FETCH_ENABLED` governs gateway requests (FR-7) | `src/kg/atom-parsing/index.ts`, `docs/configuration.md` | L5, L6 |
| G22 No worker setting stops classification or enrichment requests, so the two fetch switches cannot isolate a node | Not closed by a switch. The documentation states what the two switches cover and that whole-node egress isolation requires network-level enforcement (FR-7, FR-30) | `docs/configuration.md` | L6 |
| G23 The parser has no deadline for an injected resolver, so a hung callback would hold a parse claim | The resolver call is bounded by the effective `ipfsRequestTimeoutMs`, and Core handles an unsettled cache read as a database error (FR-1, FR-7) | `atom-parser`; `src/kg/atom-parsing/index.ts` | L1, L5 |
| G24 A dedicated gateway that needs a key cannot be used: no setting holds the key, no header can be sent, and the parser records the gateway's 401 as a success | `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN` and its header name, sent on every request to the dedicated gateway and to no other host, with startup validation (FR-18, FR-36). The parser's own gateway fetch is already replaced by FR-7, and a 401 in the resolve loop is a gateway-level outcome (FR-13) | `src/shared/config.ts`, `src/core/ipfs-resolver.ts` (new), `docker-compose.yml`, `example.env`; `atom-parser` `fetchRemoteBytes` | L1, L6 |
| G25 One in-flight cap of 8 for every gateway holds a dedicated gateway to about 12 requests per second, and a fixed batch of 50 waits for its slowest request before the next batch starts | A separate in-flight cap for the dedicated gateway, default 32, and a batch and requeue limit sized from the configured rates (FR-12, FR-14, FR-15, FR-18) | `src/shared/config.ts`, `src/core/ipfs-resolver.ts` (new), `src/kg/ipfs-resolve/index.ts` (new) | L6 |
| G26 A valid IPFS atom whose parse is `failed` or `skipped` is selected by no scan and claimed by no worker once its attempts are spent, so the backfill can end with such atoms unresolved | The stale selection of `kg-requeue-stale-parse` also takes failed and skipped nodes below the current revision whose raw input is a valid IPFS reference, and resets them through the same cascading requeue; the backfill is not complete while one remains (FR-17) | `src/kg/commands/index.ts`, `docs/run-your-own-node.md` | L5, L6, L11 |

### Departures from the earlier draft

| Draft section | Departure | Why |
|---|---|---|
| §5.2 resolver blocks inside the claimed parse | Parse reads the cache only. A separate loop fetches. | Leases last 60 s and are never renewed, a claim consumes an attempt, a thrown 429 opens the shared parse circuit, and one gateway took 6 s per request. |
| §5.2 cache row written in the parse transaction | Written by the loop when the block is verified | The row is content-addressed, so an idempotent write at fetch time is as safe and keeps the parser out of transactions. |
| §5.2 table columns | `block` replaces `bytes`, `content_type`, `verified` and `json`; status, retry and claim columns are added | The stored block can be re-verified by anyone. The rest is derivable. Retry state per CID replaces per-atom attempts. |
| §5.2 five-gateway default pool | Two gateways | Three of the five no longer serve these documents to backend clients. |
| §5.2 dag-pb accepted with `verified=false`; 404 retried forever | Verified from the raw block; eight attempts for a pool-wide answer about the CID; gateway failures deferred with a capped backoff | Single-block dag-pb is checkable with sha2-256 and a small protobuf read. A gateway failure says nothing about the document, and a pool-wide "not found" must still settle. |
| §5.4 normalizer | No key aliasing, no `additionalProperty`, no provenance inside `data_resolved`; applied at parse and at enrichment completion | Smallest rule set that meets parity. Enrichment completion would otherwise overwrite the cleaned value. |
| §5.4 upstream change to `URL_CANDIDATE_FIELDS` | For schema.org documents Core reads `url` and `sameAs` from the normalized document and ignores `urlCandidates` | Persisted parse results already contain the other candidates, so Core must select anyway. Parser output stays frozen. |
| §5.5 refinement through `engine.classify(url)` | A pure upstream matcher | The engine fetches the target, which is neither offline nor deterministic. |
| §5.5 `enrichment: skip-remote` | Core never selects a schema.org term URL as a target, and parses those atoms without fetching | The plugin type has no skip signal, and the fetch happens in parse today. |
| §5.5 `caip10:` typed `Account` | `eip155` becomes `EthereumAccount`; other namespaces stay `Thing` | No `Account` type exists. |
| §5.6 new enrichment plugin and artifact | Cut | No required outcome reads them. |
| §5.7 refinement at parse completion; suffix on collision | Periodic refinement; the slug always carries an id suffix | A predicate row can be created after its atom is parsed. Suffix-on-collision depends on processing order. |
| §5.8 `kg-backfill-parse` with a data filter; 5 to 8 hours | Two new commands; 20 to 41 hours | The command neither targets completed rows nor cascades. The estimate assumed four times the measured safe rate. |
| §7 three upstream packages, release numbers open | Two packages at `0.1.1`; no `atom-runtime` or `atom-enrichment` release | `pluginOverrides` registers the plugin, and `^0.1.0` ranges accept a patch release without duplication. |
| §8 malformed `ipfs://` URIs fail parse | They parse as plain text | `CID.parse` rejects them before the IPFS branch. |

### Decisions made by the owner

The owner answered the five architecture questions of revision 3 when
reviewing it. They are decided and are no longer open. Decision 5 also
settles the per-gateway default rate, which revision 3 listed as a separate
question. Decision 6 was made when reviewing revision 9, on the
measurements under "Checks made on 2026-11-25". It reverses the earlier
non-goal 17 and the open question that defaulted to "URL only". These
decisions settle the design. They do not replace the agreed
issues that "Boundary changes" requires before a lane starts.

| # | Decision | Answer | Where this spec applies it |
|---|---|---|---|
| 1 | A second resolve loop inside the parse worker, with no new stage status, is within "no new pipeline stage" | Yes | FR-14, FR-15 |
| 2 | `kg.ipfs_documents` may hold pending and unavailable CIDs with status, retry and claim columns, in one table keyed by CID | Yes. This refines decision D2: the cache table also carries retry and ownership state for CIDs that are not resolved | FR-6, FR-31, the DDL under "Data and interface changes" |
| 3 | Document normalization lives in Core workers as a pure function, not upstream in `atom-parser` | Yes | FR-19, FR-20 |
| 4 | Unverified content never enters the graph | Yes, verified blocks only | FR-7, FR-11, FR-13, non-goal 10 |
| 5 | Fetching stays on by default with `ipfs.filebase.io` and `gateway.pinata.cloud` at 1 request per second each. The rate is raised only after a clean slice run, and the runbook recommends a dedicated gateway for backfills | Yes, per D3 | FR-18, FR-30, FR-35, "Throughput" under "Rollout and rollback" |
| 6 | A dedicated gateway may need a secret request header | Yes. The key is its own secret setting with a configurable header name, sent to the dedicated gateway only and never in a URL. The setting names are vendor-neutral; no `PINATA_*` name is used in Core. The dedicated gateway gets its own in-flight cap, default 32; the public cap stays 8 | FR-12, FR-14, FR-18, FR-32, FR-36, FR-37, non-goal 17, "Security and privacy", "Throughput" |

## Functional requirements

### Upstream packages (`0xIntuition/packages`)

- FR-1 `@0xintuition/atom-parser` adds `ParseOptions.ipfsResolver`, of type
  `(ref: { cid: string; path: string | undefined }, ctx: { signal: AbortSignal; maxBytes: number }) => Promise<{ status: 'resolved'; bytes: Uint8Array; contentType?: string } | { status: 'unresolved'; reason: string }>`.
  When it is set, the atom is kind `ipfs` and `remoteFetch` is not `false`,
  `parseAtom` calls it exactly once and makes no HTTP request for that atom.
  A `resolved` result is analyzed exactly as a 200 gateway body is today
  (content sniffing, then `analyzeStructuredDocument` with source
  `resolved_ipfs`). An `unresolved` result, a thrown error, a rejection, a
  timeout or more than `maxBytes` bytes yields no structured document and
  the warning `IPFS_UNRESOLVED`; `parseAtom` never rejects because of the
  resolver. The result gains the optional field
  `resolution: { status: 'resolved' | 'unresolved'; reason?: string }`, with
  reason `resolver_error` or `oversized` for the parser-detected cases. With
  the option unset, output is identical to 0.1.0. Bound the resolver call
  by the effective `ipfsRequestTimeoutMs`. On expiry, abort `ctx.signal`
  and settle `parseAtom` with warning `IPFS_UNRESOLVED` and
  `resolution: { status: 'unresolved', reason: 'resolver_error' }`, even if
  the callback ignores cancellation; ignore any later result. The effective
  value is `ParseOptions.ipfsRequestTimeoutMs`, or the parser's default of
  8,000 ms when the option is unset. The deadline starts when the resolver
  is called. A result or rejection that arrives after it changes nothing in
  the returned value and raises no unhandled rejection. No public option is
  added for the deadline or for a clock.
- FR-2 `@0xintuition/atom-parser` exports, from a new `./ipfs` entry,
  `decodeIpfsCid(cid: string)`, returning
  `{ canonical: string; version: 0 | 1; codec: number; hashCode: number; digest: Uint8Array }`
  or `undefined`. It uses the same `CID.parse` as `parseAtom`, and
  `canonical` equals the `cid` that `parseAtom` reports for
  `ipfs://<input>`.
- FR-3 `@0xintuition/atom-parser` exports, from `./remote`,
  `fetchRemoteBytes(url, policy, options?)`, where `options` adds `headers`
  and `signal` (an `AbortSignal`) to the existing `RemoteFetchOptions`. It
  applies the same URL validation, DNS pinning, private-network denial,
  redirect limit and byte cap as `inspectRemote`, does no content analysis,
  never throws for a network failure, an HTTP failure or an abort, and
  returns
  `{ outcome: RemoteOutcome; statusCode?: number; headers: { contentType?: string; retryAfter?: string }; bytes?: Uint8Array; reason?: string }`
  for any HTTP status. `fetchRemoteBytes` preserves a received status and
  `Retry-After` when the body exceeds the cap: once a response has
  arrived, a body over the byte cap, whether declared by `Content-Length`
  or found while reading, yields outcome `oversized` and no `bytes`, and
  the result still carries that response's `statusCode` and `headers`,
  including `retryAfter`. When `signal` aborts, the request is cancelled
  and the result has `reason: 'aborted'` and no `bytes`. The entries of
  `options.headers` are sent on the request to `url` and on no other
  request. The function never copies request headers or their values into
  diagnostics, errors or logs. Returned response headers and bytes are
  untrusted and may reflect request values. Core keeps them inside the
  resolver, discards unverified bodies, and reports only parsed retry
  delays or the presence of Retry-After, never its raw value.
  "Diagnostics" are every field of the result other than `headers` and
  `bytes`: `outcome`, `statusCode` and `reason`. The function returns
  `headers.contentType`, `headers.retryAfter` and `bytes` exactly as the
  response carried them and does not compare them with, or strip them of,
  request values: a request sent with `Accept: application/vnd.ipld.raw`
  normally receives `Content-Type: application/vnd.ipld.raw`, and Core
  needs that value and the unaltered bytes to verify the block (FR-11,
  FR-13). The Core half of the rule is FR-37, item 4. Core relies on the
  routing half to send a secret header (FR-36), always with a redirect
  limit of zero.
- FR-4 `@0xintuition/atom-classification` exports three pure, synchronous
  functions and one plugin, none of which performs I/O or reads secrets:
  - `matchSchemaOrgTerm(input)` returns `{ term, url }` only when the trimmed
    input is an absolute `http` or `https` URL whose host is `schema.org` or
    `www.schema.org`, with no credentials, port, query or fragment, and
    whose path is `/<term>` with `term` matching `^[A-Za-z][A-Za-z0-9]*$`.
    `url` is `https://schema.org/<term>`.
  - `matchCaip10Atom(input)` returns `{ namespace, canonical }` only when the
    trimmed input starts with `caip10:` and
    `getScheme('caip10')?.canonicalize(remainder)` from the public
    `@0xintuition/iid` root returns a string; that string is `canonical`,
    and `namespace` is its first colon-delimited component. `remainder` is
    the trimmed input after the `caip10:` prefix. When the call returns
    anything other than a string, or throws, the function returns
    `undefined`. `getScheme` is the only `@0xintuition/iid` export the
    function uses, and it is imported from the package root, inside the
    `^0.1.1` range the candidate `atom-classification` depends on. No private
    subpath is imported and no IID release is needed. In `iid@0.1.0` the
    canonical value of an `eip155` account has its address lower-cased.
  - `refineSchemaTypeFromUrl(url)` returns one of `SocialMediaAccount`,
    `SoftwareSourceCode`, `MusicRecording`, `MusicAlbum`, `MusicGroup`,
    `Movie`, `TVSeries`, `Book`, `PodcastSeries`, or `undefined`. It matches
    only the host and path patterns in the table under "Data and interface
    changes", using the reserved-path rules the package's platform profiles
    already apply.
  - `createLegacyVocabularyPlugin()` returns a classification plugin with
    manifest id `legacy-vocabulary`. For a schema.org term it resolves
    `schemaType: 'DefinedTerm'`, category `thing`, `title` equal to the
    term, `canonicalId` equal to the term URL, and the same identifier hints
    the default URL resolver emits for that input today. For a `caip10:`
    atom in namespace `eip155` it resolves `schemaType: 'EthereumAccount'`,
    category `thing` and `canonicalId` equal to the canonical CAIP-10 value.
    For any other namespace it resolves `schemaType: 'Thing'`, category
    `thing` and the same `canonicalId`. `caip10:` results carry an empty
    identifier set. The plugin takes precedence over `default-url`,
    `plain-text` and `etherscan` for inputs it matches and claims no other
    input.
- FR-5 Core uses the following coordinated exact published package set across
  the root and every consumer in `services/workers`, `services/atom-services`,
  `packages/atom-rules-engine` and `packages/types`, wherever each is declared:

  | Package | Exact version |
  | --- | --- |
  | `@0xintuition/pipeline-runtime` | `0.1.2-alpha.0` |
  | `@0xintuition/atom-enrichment` | `0.1.2-alpha.0` |
  | `@0xintuition/atom-parser` | `0.1.2-alpha.1` |
  | `@0xintuition/atom-classification` | `0.1.2-alpha.1` |
  | `@0xintuition/atom-runtime` | `0.1.2-alpha.1` |

  `@0xintuition/iid` remains at the PR's `0.1.1`; it is not another upgrade.
  The frozen Bun graph must resolve one physical copy of each target. Runtime
  and classification pin their companion prereleases exactly. Compared with
  PR head `dd836691fb720c2af2b97ccc99d65d3d6559130a`, only these five
  package records change; no package is added or forced override introduced.
  The published shared bounded-operation helper observes an operation's
  fulfillment/rejection even if its signal has already aborted, preserves the
  caller deadline and releases abort listeners. A stalled HTML body must settle
  through bounded fallback with zero unhandled rejections, continued readiness
  and completion of the next job. Core's fatal-error policy stays strict.
  Exact pins and registry integrity do not establish source-build provenance
  or waive advisories: Zod `4.1.12` and ws `8.21.0` remain unresolved in this
  graph. Acceptance requires a separate remediation or explicit reviewed risk
  disposition; this document supplies neither.

### Cache and parse (Core)

- FR-6 The table `kg.ipfs_documents`, including its retry columns
  (`attempts`, `deferrals`, `last_outcome`, `next_attempt_at`) and its
  ownership columns (`claim_token`, `claim_expires_at`), and the index
  `idx_nodes_ipfs_unresolved_cid` exist as given under "Data and interface
  changes", generated by `bun run db:generate` as the next migration after
  `0005`.
- FR-7 The parse worker passes an `ipfsResolver` that only reads
  `kg.ipfs_documents`. For a `resolved` row it recomputes the sha2-256 of
  `block`, compares it with the CID's digest, and returns the document
  extracted by FR-11. If the hash differs, it returns `unresolved`, resets
  the row to `pending` with `block` cleared, `attempts = 0`,
  `deferrals = 0`, `next_attempt_at` set to the current time and
  `last_outcome = 'cache_corrupt'`, and counts it. The reset matches only a
  row that is still `resolved`. For any other row state or no row it
  returns `unresolved`. The parse stage makes zero gateway requests for
  IPFS atoms in every configuration. A database error raised inside the
  resolver is rethrown by the worker after `parseAtom` returns and is
  handled as a database error for that claim. The same holds when the
  deadline of FR-1 expires first: if `ctx.signal` aborts before the cache
  read has settled, the resolver records a database timeout error, the
  worker rethrows it after `parseAtom` returns, and the claim is handled as
  a database error. No parse completion is written, no `pending` row is
  inserted and no row is reset from a read that settles after the abort,
  because the worker did not learn the row's state. In Core the deadline
  is `parseOptions.ipfsRequestTimeoutMs`, which
  `WORKERS_PARSE_IPFS_REQUEST_TIMEOUT_MS` supplies (FR-18). Core omits
  `ipfsGatewayBaseUrl` from the options passed to `parseAtom` and omits
  `hints.gatewayUrl` from persisted IPFS parse results. Only the resolve
  loop receives the configured gateway URLs; persisted gateway provenance
  contains the host only. Concretely: `WorkerConfig.parseOptions` no longer
  has an `ipfsGatewayBaseUrl` key, the dedicated gateway and the public
  pool are carried in a separate `ipfs` section of `WorkerConfig` that only
  the resolve loop and `kg-resolve-ipfs` read, `toCompactParseResult`
  writes no `hints` for parse kind `ipfs`, and the only stored gateway
  provenance is `kg.ipfs_documents.source_gateway`, a host. For IPFS
  atoms, Core sets `remoteFetch: true` with its cache-only resolver even
  when `WORKERS_PARSE_REMOTE_FETCH=false`. That setting continues to
  control HTTP URL inspection; `WORKERS_IPFS_FETCH_ENABLED` controls IPFS
  gateway requests independently. Document this distinction. Concretely:
  before calling `parseAtom`, the parse worker applies the reference check
  of FR-8 to the raw input. When the check returns a CID or a rejection
  reason, so the atom is parse kind `ipfs`, the options passed are the
  configured parse options with `remoteFetch: true` and the resolver. For
  every other atom `remoteFetch` keeps the configured value, or `false`
  where FR-23 sets it. The override cannot cause a request: with a
  resolver set the parser makes no HTTP request for an IPFS atom (FR-1),
  and the resolver reads the cache only. `docs/configuration.md` states
  the three cases (FR-30): `WORKERS_PARSE_REMOTE_FETCH=false` stops URL
  inspection and nothing else; `WORKERS_IPFS_FETCH_ENABLED=false` stops
  gateway requests and nothing else. Setting both switches to false
  disables URL inspection and IPFS gateway requests in the parse-worker
  process. Classification, enrichment and other network clients remain
  independently active; whole-node egress isolation requires network-level
  enforcement.
- FR-8 For every atom of parse kind `ipfs`, the persisted parse result
  carries `ipfs: { cid, status, reason? }`:

  | Condition, checked in order | `status` | `reason` | Cache row |
  |---|---|---|---|
  | The atom has a path after the CID | `rejected` | `path_unsupported` | none |
  | The multihash is not sha2-256 with a 32-byte digest | `rejected` | `unverifiable_hash` | none |
  | The codec is not `raw`, `dag-pb`, `json` or `dag-json` | `rejected` | `unsupported_codec` | none |
  | Row is `resolved` and extraction succeeds | `resolved` | absent | unchanged |
  | Row is `resolved` and extraction fails | `rejected` | `unsupported_dag` | unchanged |
  | Row is `unavailable` | `unavailable` | the row's `last_outcome` | unchanged |
  | Row is `pending` or absent | `pending` | absent | inserted as `pending` if absent |

  The pending insert is `ON CONFLICT (cid) DO NOTHING` and commits in the
  same transaction as parse completion. Parse completes in every row of
  this table; none is a parse failure. The first three rows depend on the
  atom's `data` alone. They are one pure function of `data`, the
  **reference check**: parser detection with no fetch and no resolver,
  then `decodeIpfsCid`. It returns the canonical CID, or the rejection
  reason, or nothing when the atom is not parse kind `ipfs`. The parse
  worker and the forecast of FR-16 call the same function.
- FR-9 Every parse completion promotes `raw_type` from the parse kind:
  `ipfs` to `ipfs_uri`, `url` to `http_uri`, `json` to `json`, `iid` to
  `iid`, and every other kind to `string`.
- FR-10 Every parse completion writes `revision: N` into the persisted
  parse result, where `N` is one constant in
  `services/workers/src/core/parse.ts`. A parse result without the field is
  revision 1. L4 sets `N` to 2, and L5 and L8, which both depend on it,
  each increment `N` when they merge, so atoms parsed between two lanes
  are selected again by FR-17.

### Resolve loop (Core)

- FR-11 Verification and extraction are one pure function of the CID and
  the fetched bytes. The bytes are accepted only if their sha2-256 equals
  the CID's digest. The document is the block itself for codecs `raw`,
  `json` and `dag-json`. For `dag-pb` it is the `Data` field of the UnixFS
  message inside the `PBNode`, and only when the node has no links, the
  UnixFS type is `File`, and `filesize` is absent or equals the length of
  `Data`; otherwise extraction fails with `unsupported_dag`. No package is
  added to read the protobuf.
- FR-12 The pool is the dedicated gateway
  (`WORKERS_PARSE_IPFS_GATEWAY_BASE_URL`, if set) followed by
  `WORKERS_IPFS_GATEWAYS` in order. Each request is
  `GET <base>/ipfs/<cid>?format=raw` with
  `Accept: application/vnd.ipld.raw`, sent through `fetchRemoteBytes` with
  zero redirects, the IPFS request timeout, a byte cap of
  `WORKERS_IPFS_MAX_DOCUMENT_BYTES + 1` (the extra byte is an overflow
  sentinel, see FR-13), the loop's abort signal, and the
  parse stage's `allowHttp` and `allowPrivateNetworks` settings. A request
  to the dedicated gateway also carries the secret header of FR-36 when a
  token is configured; a request to any other gateway never carries it.
  Each gateway has a token bucket (its requests-per-second setting,
  capacity `max(1, ceil(rate))`), an in-flight cap
  (`WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT` for the dedicated
  gateway, `WORKERS_IPFS_GATEWAY_MAX_CONCURRENT` for each public gateway),
  a cooldown and its own `CircuitBreaker` built with the existing circuit
  threshold and reset settings. A gateway is **usable** when it is not cooling down and its
  circuit admits a call. A CID is sent to the first usable gateway in order
  that has a token and a free slot, then to the next such gateway if the
  first does not resolve it. Each gateway is asked at most once per
  attempt. A gateway that is not usable when its turn comes is **skipped**.
  When a usable gateway lacks only a token or a slot, the loop waits up to
  30 s for one and then skips it. A wait ends at once, as a skip, when the
  gateway stops being usable. For each dispatch, scan all not-yet-tried
  usable gateways in pool order for immediate capacity before waiting. If
  none has capacity, wait for capacity on any of them, rechecking
  usability, for at most 30 seconds. Never wait on an earlier gateway while
  a later usable gateway can dispatch. The wait of the two sentences before
  this rule is that one shared wait: it covers every not-yet-tried usable
  gateway of the attempt at once, the request goes to the first of them in
  pool order that gains a token and a free slot, and when 30 s pass with
  none gaining both, every gateway still waited on is skipped. A gateway
  that stops being usable during the wait leaves it as a skip, and the
  wait goes on for the others.
- FR-13 Each gateway response has one outcome code in one of two classes.
  The rows are checked in order and the first that applies decides.

  | Gateway response, checked in order | Gateway effect | Outcome code | Class |
  |---|---|---|---|
  | 429, whatever the body length | cooldown for `Retry-After` clamped to 30 s to 3,600 s, or 60 s when absent or unparseable | `rate_limited` | gateway-level |
  | 404 or 410, whatever the body length | none | `not_found` | CID-specific |
  | Any other non-200 status whatever the body length, a redirect, a timeout, a network error or an SSRF denial | circuit failure | `gateway_error` | gateway-level |
  | 200 and a body longer than `WORKERS_IPFS_MAX_DOCUMENT_BYTES`, decided before any hash check | none | `oversized` | CID-specific |
  | 200, a body within that maximum, and the hash matches | none | `ok` | resolves |
  | 200, hash differs, codec is not `raw` and the content type is not `application/vnd.ipld.raw` | none | `no_raw_support` | CID-specific |
  | 200 and the hash differs otherwise | circuit failure | `hash_mismatch` | CID-specific |

  Apply HTTP-status classification before body-size classification: 429 is
  `rate_limited`, 404/410 is `not_found`, and every other non-200 status is
  `gateway_error`, regardless of body length. Only a 200 response can
  produce CID-specific `oversized`; its size is checked before hashing.
  `fetchRemoteBytes` preserves a received status and `Retry-After` when the
  body exceeds the cap (FR-3), so the resolver reads `statusCode` first and
  looks at the transport's `oversized` outcome only when the status is 200.
  A 429 with an oversized body applies its cooldown from `retryAfter`
  exactly as a 429 with a small body does. An oversized error page is
  never hashed, stored or promoted.

  Before hash verification, any 200 body longer than
  `WORKERS_IPFS_MAX_DOCUMENT_BYTES` is `oversized`, even when it matches the
  CID; the extra byte is an overflow sentinel only. For a maximum of N
  bytes and a 200 response: an N-byte body goes on to the hash check. A
  body of N+1 bytes, which the transport's cap of N+1 lets through, is
  `oversized` by its length. A longer body is `oversized` because the
  transport stops reading at its cap. In the last two cases the body is not
  hashed, stored or promoted.

  A request aborted by shutdown has no outcome and no gateway effect. The
  attempt on a CID ends in exactly one of four results, checked in order:

  1. **Resolved.** The first `ok` stores the block, sets the row
     `resolved` and ends the attempt.
  2. **Counted.** Every gateway in the pool returned a CID-specific
     outcome. `attempts` increases by one, `deferrals` becomes 0,
     `last_outcome` is the first that applies of `hash_mismatch`,
     `oversized`, `not_found`, `no_raw_support`, and `next_attempt_at` is
     `now + min(24 h, 5 min × 2^(attempts − 1))`. At `attempts = 8` the row
     becomes `unavailable`.
  3. **Released.** No request was sent for the CID because every gateway
     was skipped. The claim is cleared and no other column changes.
  4. **Deferred.** Every other case: at least one request was sent, and at
     least one gateway was skipped or returned a gateway-level outcome.
     `attempts` and `last_outcome` are unchanged, `deferrals` increases by
     one, and `next_attempt_at` is
     `now + min(6 h, 30 s × 2^(deferrals − 1))`.

  Timeouts, network failures, 5xx responses, rate limits and open circuits
  therefore never increase `attempts` and never make a CID `unavailable`,
  alone or mixed with CID-specific outcomes from other gateways, and
  whatever the size of the error body a gateway sends with them. A
  `resolved` row is never updated except by the corruption reset in FR-7.
- FR-14 The parse worker process runs a second reconciliation loop named
  `kg-ipfs-resolve` at the worker's reconcile interval. Each tick does, in
  order: the claim and resolve step; the requeue step (FR-15); the
  predicate step (FR-27). The claim and resolve step runs only when
  `WORKERS_IPFS_FETCH_ENABLED` is true, the pool is not empty and at least
  one gateway is usable. It claims up to one batch of rows by FR-31,
  selected with
  `status = 'pending'`, `next_attempt_at <= now` and no live claim, ordered
  by `deferrals`, then `next_attempt_at`, then `cid`, using
  `FOR UPDATE SKIP LOCKED`, and resolves them by FR-12 and FR-13. Each tick
  claims and resolves at most one batch, then runs the requeue
  and predicate steps. A full batch permits another complete tick without
  sleeping, after rechecking the fetch conditions. A tick whose claim
  returns fewer rows than the batch size, or whose claim step did not run,
  is followed
  by the normal interval. The resolve step ends when every row of its batch
  has one of the four FR-13 results, so the requeue step of the same tick
  sees every document that batch verified.

  The **batch size** is sized from the configured rates. It is
  `min(1000, max(50, ceil(25 × R)))`, where `R` is the sum of the
  configured requests per second of every gateway in the pool:
  `WORKERS_IPFS_DEDICATED_GATEWAY_RPS` when a dedicated gateway is set,
  plus `WORKERS_IPFS_GATEWAY_RPS` once for each entry of
  `WORKERS_IPFS_GATEWAYS`. The product is taken as `25 × R − 10⁻⁹` before
  rounding up, so that the binary form of a decimal rate cannot add a row.
  The batch size is computed once at process start and does not change
  when a gateway cools down or its circuit opens. It is 50 for every pool
  whose rates sum to 2 requests per second or less, which includes the
  default pool and an empty pool; 500 for a dedicated gateway alone at its
  default rate; and 550 for that gateway ahead of the default public pool.
  A batch is therefore what the pool can dispatch in about 25 seconds,
  which is the time a batch of 50 takes on the default pool and is inside
  the 30-second dispatch wait of FR-12. A fixed batch of 50 would make a
  faster pool wait for the slowest request of every 50 before it claimed
  again ("Throughput" under "Rollout and rollback" gives the figures).

  When the worker's shutdown
  signal fires, the loop claims nothing more, aborts its in-flight gateway
  requests, and releases every row on which it still has a live claim
  (claim cleared, no other column changed) before the process exits. On
  exit, no row has a live claim owned by the loop. The release is the
  guarded write of FR-31: it releases only claims that still match the
  ownership token and unexpired lease; an expired token may remain until
  another owner reclaims the row, and shutdown must not bypass the FR-31
  guard. The loop never claims a
  processing stage, never changes a stage's attempts, and no gateway
  outcome reaches the `kg-parse-worker:atom-parser` circuit or stops the
  parse loop.
- FR-15 The requeue step selects up to the **requeue limit**, which is
  four times the batch size of FR-14 (200 nodes at a batch size of 50,
  2,000 at 500), of the nodes with
  `parse_status = 'completed'`, `raw_type = 'ipfs_uri'` and
  `ipfs.status` of `pending` or `unavailable`, whose cache row has status
  `resolved` or `unavailable` and differs from the node's `ipfs.status`. It
  calls `requeueNodeProcessingStage` for stage `parse` with cascade and
  reason `ipfs_document_<row status>`. A node refused for a live lease is
  skipped and selected again on a later tick. Before checking leases,
  `requeueNodeProcessingStage` locks the node with `SELECT FOR UPDATE` in
  the same transaction as the cascading reset; a concurrent stage claim
  either precedes that check and causes a skip, or follows the reset and
  must satisfy the updated prerequisites. The lock is taken on every call
  to the action, whoever the caller is, and the action's inputs, result and
  errors are otherwise unchanged. The step takes an optional list of CIDs.
  When one is given, the selection has one more condition: the node's
  canonical CID (`parse_result->'identifiers'->>'cid'`) is in the list. The
  loop of FR-14 passes no list, so its requeue step is global. Only slice
  mode passes one (FR-16).
- FR-16 The operator command `kg-resolve-ipfs` accepts `--limit=<1..20000>`
  (default 100), `--expect-due=<1..20000>`, `--retry-unavailable`,
  `--retry-deferred`, the three slice flags `--slice-after=<node id, or
  empty>`, `--slice-through=<node id>` and
  `--slice-population=<1..20000>`, and `--yes`. A row is **due** when it is `pending`,
  its `next_attempt_at` has passed and it has no live claim.
  Without `--yes` it makes no gateway request and no write, and prints one
  JSON object with the row counts by status, the number due, the number of
  pending rows with `deferrals > 0`, the number it would attempt,
  `estimatedRemainingCids` and the pool's hosts. With `--yes` it runs in
  the foreground, claiming by FR-31
  like any other loop: it repeats a claim and resolve step of at most
  `min(batch size, limit − attempted)` rows, with the batch size of FR-14,
  followed by the requeue step with the requeue limit of FR-15, until
  `limit` rows are attempted or none is due, then prints the report defined
  under "Data and interface changes" and exits 0. It does not run the
  predicate step. When fetching is disabled or the pool is empty, `--yes`
  attempts nothing and the report says `fetchEnabled: false`.

  A row is **attempted** when this invocation wrote a resolved, counted,
  unavailable or deferred result for it. A row that was released, whose
  write was stale, or that was never claimed is not attempted.

  Before every foreground claim, check gateway usability. If due rows
  remain but no gateway is usable, make no further claim, print the partial
  report and exit 1; released rows do not count as attempted. Shutdown also
  stops the command and releases its live claims. Concretely, before every
  claim, the first included, the command checks in this order and stops at
  the first that applies:

  1. `attempted = limit`: stop reason `limit`, exit 0.
  2. No row is due: stop reason `none_due`, exit 0. A claim that returns no
     row, because another process took the due rows first, is the same
     case.
  3. No gateway is usable (FR-12): stop reason `no_usable_gateway`, exit 1.

  The command never waits for a cooldown to end or a circuit to reset; a
  wait for a token or a slot on a usable gateway (FR-12) is not such a
  wait. On SIGINT or SIGTERM it claims nothing more, aborts its in-flight
  requests, releases every row on which it still has a live claim, as
  FR-14 specifies, prints
  the partial report with stop reason `shutdown` and exits 1. On every
  exit, no row has a live claim owned by this invocation. Release only
  claims that still match the ownership token and unexpired lease; an
  expired token may remain until another owner reclaims the row, and
  shutdown must not bypass the FR-31 guard. The report's
  `stopReason` holds the reason, and is `null` when the invocation made no
  claim attempt at all (a dry run, a retry flag, fetching disabled, a
  failed `--expect-due` precheck or a slice refusal). Exit status 1 from
  `--expect-due` takes precedence over an exit status of 0 from the list
  above and changes no stop reason.

  Before its first claim, and in a dry run, the command computes
  `estimatedRemainingCids`; the report's `projectedHoursRemaining` is
  derived from it. Both are defined under "`kg-resolve-ipfs` report".
  `--expect-due` is valid only with `--yes` and without a retry flag. With
  it, the command counts the due rows before its first claim and records
  the count as `dueAtStart`. If `dueAtStart` is below the given value it
  makes no gateway request and no write, prints the report with
  `attempted: 0` and exits 1. Otherwise it runs as above, and exits 1 after
  printing the report if it attempted fewer rows than the given value.
  With `--retry-unavailable --yes` it sets every
  `unavailable` row to `pending` with `attempts = 0`, `deferrals = 0` and
  `next_attempt_at = now`, prints the count and fetches nothing. With
  `--retry-deferred --yes` it sets `deferrals = 0` and
  `next_attempt_at = now` on every `pending` row that has `deferrals > 0`
  and no live claim, prints the count and fetches nothing.

  **Slice mode.** The three slice flags are given together or not at all,
  with or without `--yes`, and never with `--limit`, `--expect-due` or a
  retry flag. Any other combination is rejected before any read, with a
  usage message and a non-zero exit status. The flags carry the original
  slice bounds and the original population of FR-35, and an operator
  passes the same three values on every invocation for that slice. The
  **slice nodes** are the nodes with `id > slice-after`,
  `id <= slice-through` and `data` starting with `ipfs://`; an empty
  `--slice-after` means from the first node. Before any claim, the
  invocation takes one **slice snapshot** in a single statement, given
  under "Slice query":

  - `unparsed` counts every slice node whose parse status is not
    `completed` or whose parse revision is below the current revision,
    treating a missing revision as 1. Such nodes block readiness and
    produce `not_ready`; they cannot be excluded by recording a smaller
    population. The current revision is the constant `N` of FR-10. A node
    whose parse is `pending`, `processing`, `failed` or `skipped` counts,
    and so does a `completed` node that still holds a parse result written
    before the current revision, for example one `kg-requeue-stale-parse`
    has not reset yet;
  - the **slice CIDs**: the distinct canonical CIDs of slice nodes whose
    `ipfs.status` is not `rejected`, and their number `sliceCids`;
  - `cidRows`: slice CIDs that have a cache row;
  - `resolvedBefore`: slice CIDs whose row is `resolved`;
  - `liveClaims`: slice CIDs whose row has a live claim;
  - the **candidates**: slice CIDs whose row is due, and their number
    `candidateCount`.

  A resolved row is never due, so the candidates are unresolved CIDs of
  that slice and nothing else. `--slice-population` is the denominator of
  the gate rule only; it selects nothing.

  The invocation is **refused** in the first of these cases that applies:
  `not_ready` (`unparsed > 0` or `cidRows < sliceCids`), `too_large`
  (`sliceCids > 20000`), `live_claim` (`liveClaims > 0`, so another process
  is fetching the slice), `fetch_disabled` (fetching is disabled or the
  pool is empty) and `no_candidates` (`candidateCount = 0`). A refused
  invocation makes no gateway request and no write, prints the report with
  `candidatesAttempted: 0`, `resolvedAfter` equal to `resolvedBefore`,
  `gatePassed: false` and the refusal, and exits 1. Without `--yes` the
  command takes the snapshot, prints it with the refusal that would apply
  or `null`, makes no gateway request and no write, and exits 0.

  An invocation that is not refused claims candidates only. Each claim
  call is the FR-31 claim with one added condition, that `cid` is a
  candidate this invocation has not claimed before, for at most one batch
  of rows (FR-14);
  the resolve step and the requeue step follow it as above. The
  invocation claims each candidate at most once, whatever result it then
  writes, so no candidate gets more than one attempt (FR-12: one request
  per gateway at most). It stops when a claim call returns no row (stop
  reason `none_due`), when a claim step is due and no gateway is usable
  (`no_usable_gateway`), or on the shutdown signal (`shutdown`), with the
  same release of live claims as outside slice mode. A candidate is
  **attempted** by the rule above: this invocation wrote a resolved,
  counted, unavailable or deferred result for it; a candidate that was
  released, whose write was stale, or that was never claimed is not.
  `candidatesAttempted` is the number attempted, and the report's
  `expectedDue` is `candidateCount`. After its last result write, the
  command counts the snapshot's slice CIDs whose cache row is `resolved`,
  reading `kg.ipfs_documents` by CID, and reports the count as
  `resolvedAfter`; the requeue step's reset of parse results cannot change
  it. The report's `coverageMet` is true when
  `resolvedAfter × 100 >= slice-population × 99`. Its `gatePassed` is true
  only when the invocation was not refused,
  `candidatesAttempted = candidateCount`, `coverageMet` is true and the
  report's hash-mismatch count is zero. After printing the report, the
  command exits 0 when `candidatesAttempted = candidateCount` and 1
  otherwise. A slice-mode invocation never claims, requests or writes a
  row whose CID is not one of its candidates.

  In slice mode, the foreground requeue step additionally filters nodes by
  the invocation's snapshotted candidate CIDs. The background requeue step
  remains global. Concretely, every requeue step a slice-mode invocation
  runs passes the snapshot's `candidates` array as the CID list of FR-15,
  the whole array on every step, whether or not a candidate has been
  claimed yet. The invocation therefore resets the stages of no node whose
  canonical CID is not a candidate, including a completed node elsewhere
  whose parse result records `pending` while its cache row is already
  `resolved`, and a slice node whose CID an earlier invocation resolved.
  Those nodes are requeued by the background loop's requeue step, which
  runs with fetching enabled or disabled (FR-18). The report's
  `requeuedNodes` counts the nodes this invocation requeued and nothing
  else. Outside slice mode the foreground requeue step passes no list, as
  before.
- FR-17 The operator command `kg-requeue-stale-parse` accepts
  `--kinds=<list>` (default `ipfs,url,json`), `--data-prefix=<text>`,
  `--limit=<1..1000>` (default 100), `--after=<node id>` and `--yes`. The
  **stale selection** is the nodes with `parse_status = 'completed'`, parse
  revision below `N` (a missing revision is 1), a parse kind in the list
  and, when given, `data` starting with the prefix, together with the
  **recovery set** of failed and skipped IPFS nodes that the last
  paragraph of this requirement defines. One invocation handles
  one page: the first `limit` nodes of the stale selection, ordered by id
  after the cursor. Without `--yes` it prints the matching ids, the next
  cursor and `currentRevision` (the constant `N` of FR-10) and changes
  nothing. With `--yes`, requeue parse with cascade and automatically retry
  selected nodes refused only for a live lease at the reconcile interval,
  without forcing the lease, until each is reset or no longer matches the
  stale selection. Advance the page cursor only after all selected nodes
  are handled. On shutdown, exit 1 and print a resume cursor preceding
  every unhandled node. Concretely:

  1. **First pass.** For each selected node in id order, the command calls
     `requeueNodeProcessingStage` for stage `parse` with cascade, reason
     `stale_parse_revision` and `force` unset. A node the action resets is
     **handled**. A node the action refuses because the parse stage or a
     downstream stage is `processing` under a live lease is **waiting**.
     Any other error ends the invocation with that error and a non-zero
     exit status.
  2. **Retry rounds.** While a node is waiting, the command waits
     `WORKERS_RECONCILE_INTERVAL_MS`, re-reads the waiting nodes against
     the stale selection in one statement, marks as handled every node
     that no longer matches it (counted as `noLongerStale`), and calls the
     action again, as in step 1, for the rest. The number of rounds has no
     limit. No call passes `force`.
  3. **Normal end.** When no node is waiting, the command prints its
     report with `nextCursor` equal to the id of the last selected node
     (`null` when the page was empty) and `resumeCursor: null`, and exits
     0.
  4. **Shutdown.** On SIGINT or SIGTERM while a node is waiting or not yet
     visited, the command makes no further call, prints its report with
     `nextCursor: null` and `resumeCursor` equal to the cursor the page
     started after (the `--after` value, or `null` when none was given),
     and exits 1. Every unhandled node has an id after that cursor. A
     rerun with the same arguments and that cursor selects every unhandled
     node that is still stale; handled nodes are not selected again,
     because they no longer match the stale selection.

  The report is one JSON object, defined under "`kg-requeue-stale-parse`
  report". The wait of step 2 is the command's own timer. The lease check
  stays inside `requeueNodeProcessingStage`, on that action's own clock
  (FR-31).

  A **scan** is the sequence of pages that share one `--kinds` list and
  one `--data-prefix` value (or none). Its first page is run with no
  `--after`, and each later page with the `nextCursor` the page before it
  printed. A scan is exhausted when a page selects nothing. A cursor
  belongs to the scan that printed it: a scan with different kinds or a
  different prefix starts with no `--after`, because its selection
  contains nodes with smaller ids that the other scan never selected. The
  command stores no cursor and cannot check this, so the runbook states it
  (step 8).

  The stale selection also includes failed or skipped nodes below the
  current revision whose raw input passes the FR-8 reference check with an
  accepted CID. Determine their kind from that check, apply the same
  kinds, prefix and cursor filters, and reset them through the same
  cascading requeue path without force. The full backfill is not complete
  while any such node remains. Concretely:

  1. **Recovery set.** A node is in it when its `parse_status` is `failed`
     or `skipped`, its parse revision is below `N` (a missing revision is
     1, and a null `parse_result` has none), and the reference check of
     FR-8 applied to its `data` returns a canonical CID. A node for which
     the check returns a rejection reason (`path_unsupported`,
     `unverifiable_hash`, `unsupported_codec`) or nothing (a malformed
     `ipfs://` URI, a URL, plain text) is not in it. The stage's attempts
     and its stored error are not conditions: a node at
     `WORKERS_MAX_ATTEMPTS` with a non-retriable error is in the set, and
     so is one below the maximum.
  2. **Kind and filters.** A recovery node has no usable parse result to
     read a kind from, so its kind is the one the check implies, `ipfs`.
     It is selected only when `ipfs` is in `--kinds`, when its `data`
     starts with `--data-prefix` if one is given, and when its id is
     after the cursor. The stale selection is the union of the completed
     nodes of the first paragraph and the recovery set, and a page is its
     first `limit` nodes in id order, whichever part each comes from.
  3. **Reading a page.** The reference check is code, not SQL. The command
     reads, in id order after the cursor, the nodes that meet the
     completed conditions, and the nodes that are `failed` or `skipped`
     below `N` with `data` starting with `ipfs://` (and with the prefix,
     when one is given). That prefix test is the one the forecast of FR-16
     reads by. The command applies the check to each row of the second
     kind, drops the rows that do not pass, and reads on until the page
     holds `limit` nodes or no row is left. `nextCursor` is the id of the
     last node selected, as before.
  4. **Reset.** The four numbered steps above apply to a recovery node
     unchanged: the same action for stage `parse`, with cascade, reason
     `stale_parse_revision` and `force` unset, the same retry of a lease
     refusal and the same shutdown rule. The action sets the three stages
     `pending` with zero attempts and clears their errors and results, so
     the parse worker claims the node on its next reconcile and no
     per-node command is needed. In a retry round, the re-read tests a
     waiting recovery node's status and revision only, because `data`
     does not change; one that is no longer `failed` or `skipped` is
     counted in `noLongerStale`.
  5. **Completeness.** Without `--yes` the command lists recovery nodes
     among its `ids`. A recovery node that is reset and whose parse then
     fails or is skipped again has a null parse result, so it is in the
     recovery set again. One scan does not select it twice, because its
     cursor has passed it. A later scan selects it, and so does the dry
     run of runbook step 9, which must list no node before the full
     backfill counts as complete.
- FR-18 Worker settings are added to the zod schema in
  `services/workers/src/shared/config.ts` with these defaults, and an
  invalid value fails startup. Settings are read once at process start; a
  changed value takes effect when the process is restarted. An empty
  `WORKERS_PARSE_IPFS_GATEWAY_BASE_URL` is treated as unset. So are an
  empty `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN` and an empty
  `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER`, and the header name then
  takes its default. "Empty" means empty after trimming. FR-36 gives the
  startup validation of the token and its header name.

  | Setting | Default | Meaning |
  |---|---|---|
  | `WORKERS_IPFS_FETCH_ENABLED` | `true` | `false` stops every gateway request. Cache reads, the requeue step and the predicate step still run. Independent of `WORKERS_PARSE_REMOTE_FETCH` (FR-7). |
  | `WORKERS_IPFS_GATEWAYS` | `https://ipfs.filebase.io,https://gateway.pinata.cloud` | Ordered, comma-separated gateway base URLs. Empty means no public pool. |
  | `WORKERS_IPFS_GATEWAY_RPS` | `1` | Requests per second for each public gateway, 0.1 to 50. |
  | `WORKERS_IPFS_DEDICATED_GATEWAY_RPS` | `20` | Requests per second for the dedicated gateway, 0.1 to 200. |
  | `WORKERS_IPFS_GATEWAY_MAX_CONCURRENT` | `8` | In-flight requests per public gateway, 1 to 64. Does not apply to the dedicated gateway. |
  | `WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT` | `32` | In-flight requests for the dedicated gateway, 1 to 128. At the measured 650 to 880 ms per request, 20 requests per second need 13 to 18 in flight. |
  | `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN` | unset | Secret. The value of the request header sent to the dedicated gateway and to no other host (FR-36, FR-37). Requires `WORKERS_PARSE_IPFS_GATEWAY_BASE_URL`. |
  | `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER` | `x-pinata-gateway-token` | Name of that header, a valid HTTP field name. Not a secret. Ignored when no token is set. |
  | `WORKERS_IPFS_MAX_DOCUMENT_BYTES` | `262144` | Largest block accepted, 1,024 to 1,048,576. |
  | `WORKERS_PARSE_IPFS_REQUEST_TIMEOUT_MS` | `15000` (was `8000`) | Per-request timeout. Raised because one default gateway's p95 was 7.7 s. Also the deadline of the cache read at parse (FR-1, FR-7). |

### Document hygiene (Core)

- FR-19 `normalizeLegacyDocument` is a pure function with no I/O and no
  clock, and applying it twice equals applying it once. It applies only to
  a structured document whose top level is an object and whose `@context`
  is a string equal, after trimming and removing one trailing slash, to
  `https://schema.org` or `http://schema.org`. This spec calls such a
  document a **schema.org document**. It returns a copy with key order
  preserved and these changes only:
  1. `@context` becomes `https://schema.org`.
  2. A top-level key whose value is JSON `null` is removed.
  3. A top-level string value is trimmed. If the result is `""`, `"null"`
     or `"undefined"` (exact match), the key is removed.
  4. `url` is removed unless it is an absolute `http` or `https` URL.
  5. `image` is removed unless it is an absolute `http` or `https` URL,
     starts with `ipfs://`, or starts with `data:image/` and is at most
     65,536 characters long.
  Key names, `@type`, nested values and every other key are unchanged. Any
  other document is returned unchanged.
- FR-20 At parse completion, normalize any structured document before
  promoting it. At enrichment completion, normalize structured-document
  promotions and preserve existing artifact-derived identity promotion for
  non-IPFS parse kinds. For IPFS parse results, apply the verification
  condition below before either branch; when it passes, the promoted
  document is the normalized structured document. For a
  structured-document promotion, search text is built
  from the normalized `name` and `description`. For parse kind `ipfs`, when
  either is present, search text contains only those two values. The
  persisted `parse_result.structuredDocument.data` stays the raw document.
  For parse kind `ipfs`, enrichment completion supplies neither
  `dataResolved` nor `searchText` unless the current parse result has
  `ipfs.status = 'resolved'` and a structured document with source
  `resolved_ipfs`. Older IPFS parse results require a new verified parse
  before enrichment may promote their document. Omitting these fields
  preserves existing stored values under FR-34. The condition is read from
  the persisted parse result the enrichment claim returned, and from
  nothing else: a parse result with no `ipfs` field (every IPFS parse
  result written before this change), or with `ipfs.status` of `pending`,
  `unavailable` or `rejected`, or with no structured document, or with a
  structured document of any other source, fails it. When it fails,
  enrichment still plans, runs its providers, stores its artifacts and
  completes as it does today; only the two promoted fields are left out of
  the completion. The condition applies to every enrichment completion of
  an IPFS atom, whichever branch of
  `buildEnrichmentCompletionPromotedFields` would have built the fields.
  Parse kinds other than `ipfs` are not affected. At parse completion, the
  only structured document of parse kind `ipfs` that is normalized and
  promoted is one the cache-only resolver of FR-7 returned from a verified
  block. A response the parser fetched itself from a configured dedicated
  gateway is never normalized or promoted: L4 and L5 form one deployment
  unit, so no supported deployment runs this requirement with the parser's
  own gateway fetch still in place (see "Order" under "Rollout and
  rollback").
- FR-21 For schema.org documents, `resolveStructuredDocumentTarget` selects
  the first valid non-vocabulary HTTP(S) URL from normalized `url`, then
  normalized `sameAs`, preserving array order; no other field supplies a
  target, and `urlCandidates` is not read. "Valid" means a string that is
  an absolute `http` or `https` URL after trimming. "Non-vocabulary" means
  `matchSchemaOrgTerm` does not match it. `sameAs` may be a string or an
  array, and entries that are not strings are passed over. A target taken
  from `url` has source `structured_document`; one taken from `sameAs` has
  `structured_document_same_as`. When neither field yields one, there is no
  target. For every other document the function's current behavior is
  preserved.

### Classification and enrichment (Core)

- FR-22 `createCoreProcessingRuntime` passes
  `pluginOverrides.classification` equal to the list from
  `createClassificationPlugins(env)` followed by
  `createLegacyVocabularyPlugin()`. `services/workers` and
  `services/atom-services` therefore run the same plugin list.
- FR-23 For an atom whose raw input `matchSchemaOrgTerm` matches: parse
  runs with `remoteFetch: false`; classification completes as
  `DefinedTerm`; the same completion promotes `data_resolved` to
  `{"@context":"https://schema.org","@type":"DefinedTerm","name":<term>,"termCode":<term>,"inDefinedTermSet":"https://schema.org","url":<term URL>}`
  and search text to `<term> <term URL>`; and the enrichment plan has no
  target URL, including from the raw-input fallback. No stage makes an HTTP
  request for the atom. This requirement covers the three KG worker stages
  running the plugin list of FR-22. `services/atom-services` registers
  `createLegacyVocabularyPlugin()` through FR-22, so a stateless call that
  does not restrict the plugin list classifies a term URL as
  `DefinedTerm`; its request handling, caller-selected plugin ids and
  enrichment URL reconstruction are otherwise unchanged (non-goal 20).
- FR-24 A `caip10:` atom is classified by the plugin with no network
  request: `classification_type` is `EthereumAccount` for namespace
  `eip155` and `Thing` otherwise, and the stored classification result
  carries the canonical CAIP-10 value.
- FR-25 In `deriveClassificationPlan`, when the document is a schema.org
  document whose `@type` is exactly `Thing`, FR-21 selected a target, and
  `refineSchemaTypeFromUrl(targetUrl)` returns a type, the classification
  result uses that type and its category from the existing type
  definitions, and records
  `refinement: { from: 'Thing', by: 'url-pattern', url }`. The engine is
  not called and no request is made. In every other case the result is
  what it is today.
- FR-26 For a resolved legacy document, the enrichment plan's target is the
  one FR-21 selects. For schema.org documents, FR-21 is authoritative in
  both classification and enrichment planning: no classification-result,
  raw-input or remote-final-URL fallback supplies a target.
  `buildClassifiedInputFromPlan` removes `jsonLd.url`, `jsonLd.sameAs` and
  `hints.url` from an execution-only copy, then sets `jsonLd.url` and
  `hints.url` to the selected target when one exists. Persisted documents
  and the configured provider preset are unchanged. Concretely, when the
  parse result's structured document is a schema.org document, of any
  parse kind and any source:
  1. `deriveClassificationPlan` takes `targetUrl` and `targetSource` from
     FR-21 alone. When FR-21 selects nothing, the plan and the
     classification result carry neither field.
  2. `deriveEnrichmentPlan` applies FR-21 to the same document and uses
     the result as `targetUrl`. It does not read the stored classification
     result's `targetUrl` and does not call `resolveFallbackUrl`, so the
     remote final URL, the canonical id and the raw input never supply a
     target.
  3. The classified input that `buildClassifiedInputFromPlan` returns has
     `jsonLd.url` and `hints.url` equal to the plan's target when there is
     one and absent otherwise, and never has `jsonLd.sameAs`. Every other
     key of the document, the name and description hints and the
     identifier hints are passed as today. The classified input is built
     for the provider call and is not stored: `parse_result`,
     `data_resolved` and the stored classification result keep the
     document's own `url` and `sameAs`.

  For every other plan (a structured document that is not a schema.org
  document, or no structured document) both planners and the classified
  input are what they are today.

### Predicates (Core)

- FR-27 The predicate step refines up to 200 rows per tick. A row qualifies
  when `label = id` and `slug = id`, its id is not a baseline predicate id,
  and the node with the same id has a string `data_resolved.name` that is
  non-empty after trimming. The new label is that name, trimmed and cut to
  200 characters. The new slug is `<base>-<suffix>`: `base` is the name
  after Unicode NFKD normalization, removal of combining marks,
  lowercasing, replacement of every run of characters outside `[a-z0-9]`
  with `-`, trimming of `-`, a cut to 80 characters and a second trim, or
  `predicate` if that is empty; `suffix` is the 16 hex characters of the id
  after `0x`. The update is guarded by `label = id AND slug = id`. A unique
  violation on `slug` leaves the row unchanged and is counted. Only the
  qualifying row's `label`, `slug` and `updated_at` change; `updated_at`
  records the refinement time. Each row the update changes produces one
  structured log entry at `info` level with the message
  `kg predicate refined` and the fields `predicateId`, `label` and `slug`,
  holding the values written. This entry is the only record of what
  refinement wrote; the value it replaced is always the id. No statement,
  command or step in this change reverses a refinement.

**FR-27 optimized candidate behavior and limits.** The selector returns genuinely eligible named lazy predicates before applying
the 200-row limit. SQL and JavaScript use the same ECMAScript trim set, including
tabs and NBSP; seeded/manual rows remain protected. A retained eligible cursor
rotates after handled rows and wraps within the same tick to find names or
inserts behind it. The public candidate action still returns an array of
eligible rows; cursor bounds and deadline probes are optional additions.

Timed workers give each eligible range 800 ms of PostgreSQL statement allowance:
a 25 ms predicate-first probe, an adaptive probe up to 500 ms, and the remaining
allowance for a predicate-first retry, isolated by transactions/savepoints.
The adaptive path chooses predicate-first for a small lazy registry and can
scan nodes first for larger registries. Exhaustion uses a separate raw keyset
fallback with its own retained cursor/high bound and 100 ms read allowance;
100 ms is reserved for fallback work. Eligible and fallback processing share
one 200-row/attempt cap and a bounded seen set, so overlap does not duplicate
writes. Alternating normal and timed-out ticks retain fallback progress.
These are logical row/attempt limits, not bounds on physical reads, planner
work, arbitrary name bytes or Unicode allocations; no new index ships here.

The primary monotonic row-work budget is 1,000 ms, starting when selected rows
become available. Guarded writes respect at most 100 ms statement/lock deadlines,
remaining budget and stricter caller settings; settings restore on success or
rollback. Refusals, conflicts and recognized deadline deferrals advance without
changing those rows. Unknown errors/cancellations propagate. Abort stops new
rows and observes in-flight writes through commit/rollback. Server timers exclude
pool/network waits and scheduling, so neither the sum of two eligible-range
allowances nor these work budgets is a hard end-to-end or shutdown SLA.
Outer-transaction callers must restore/discard cursors if the whole step rolls back.

Only `label`, `slug`, `updated_at` change on qualifying guarded writes; each
successful write emits `kg predicate refined`. Returned results distinguish
refusal/conflict/deferred outcomes, selector/probe timeouts, recovered probes,
fallback progress and yields. The production logger emits
`kg predicate discovery deadline summary` immediately for the first deferred
or recovered deadline class, then aggregates at most once per minute per class
and logger. Repeated total discovery timeouts include no-progress call and
fallback counts, without names/atom payloads. Prometheus still exposes only
refined/conflict outcomes; no new metric or paging alert is installed.

Ordinary sparse eligible names no longer wait for a raw-prefix sweep. Under a
saturated prefix of eligible conflicts or persistent locks, a 200-attempt tick
can still leave a later name untouched. Retaining cursors permits subsequent
progress; repeatedly restarting before that progress can starve the tail.
Cursors are process-local, replay is idempotent, and there is no durable
checkpoint or unconditional restart/overload fairness guarantee. A full
predicate page alone does not trigger an immediate retick; the default
10-second reconciliation interval, other work and backoff add latency.
The original FR-27/AC-32 criteria remain unchanged, without an overload waiver.

### API, metrics and docs (Core)

- FR-28 With `API_ATOM_SEMANTIC_READS_ENABLED=true`: `display` treats a
  string that trims to `""`, `"null"` or `"undefined"` as absent. An image
  value matching `^ipfs://(ipfs/)?[A-Za-z0-9]+(/.*)?$` yields
  `display.image = <API_IPFS_GATEWAY_BASE_URL>/ipfs/<cid and path>` and
  `display.imageUri = <original value>`. An `http`, `https` or
  `data:image/` value is returned as `display.image` with no `imageUri`.
  Any other image value is omitted. `API_IPFS_GATEWAY_BASE_URL` defaults to
  `https://ipfs.io`. `docs/openapi.yaml` describes `display` with `name`,
  `description`, `image` and `imageUri`. For identical persisted input
  rows, disabling semantic reads preserves the existing response mapping
  and adds no display fields. Worker-driven changes to stored raw type,
  classification, resolved data and stage evidence remain visible through
  existing fields with the flag off.
- FR-29 The counters and gauge listed under "Flags and events" are emitted
  under the `atom_workers_` prefix and registered in `COUNTER_HELP` or
  `GAUGE_HELP`. A gateway label is the host only.
- FR-30 Documentation and tooling are updated: the new settings, their
  restart requirement and the commands in `docs/configuration.md`, which
  also states that `WORKERS_PARSE_REMOTE_FETCH` governs URL inspection
  only and that `WORKERS_IPFS_FETCH_ENABLED` governs IPFS gateway requests
  only, and carries this statement: "Setting both switches to false
  disables URL inspection and IPFS gateway requests in the parse-worker
  process. Classification, enrichment and other network clients remain
  independently active; whole-node egress isolation requires network-level
  enforcement." (FR-7). No document this change edits says or implies that
  the two switches keep a node off the network, and the existing sentence
  of `docs/configuration.md` that offers disabling remote parse fetching
  as an alternative to egress allow-listing for air-gapped environments
  is reworded to match;
  `kg.ipfs_documents` and the five `raw_type` values in
  `docs/data-model.md`; the changed values of existing response fields in
  `docs/api-reference.md`; a mainnet
  section with the runbook in
  `docs/run-your-own-node.md`, which contains the slice gate (FR-35), the
  manifest query (FR-33) and the rollback limits (FR-34) as this spec words
  them, recommends a keyed dedicated gateway (for example Pinata) for the
  mainnet backfill, records the measured figures of 2026-11-25 as the
  evidence for the dedicated default of 20 requests per second, tells the
  operator that the gateway key needs read access to arbitrary CIDs and
  not only to the account's pins, says that the key goes in
  `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN` and never in the gateway URL,
  keeps the warning against a credential in that URL, and says the
  public per-gateway rate is raised above its default only after a slice
  gate has passed; the two `raw_type` comments in
  `core_entities.rs` (lines 33 and 363) state that the parse worker sets it;
  `scripts/smoke-index.sh` accepts `SMOKE_EXPECT_EVENT_COUNT` and
  `SMOKE_EXPECT_ATOM_COUNT` and documents the three mainnet windows; and
  this spec replaces `docs/specs/legacy-schema-org-atoms.md`.

### Claim ownership, operator wiring, coverage reference, rollback limits and slice gate (Core)

- FR-31 Each claim has a unique ownership token and renewable expiry,
  maintained while queued or in flight; claim, renewal and result writes
  compare the token, and an expired owner cannot update the row.
  `next_attempt_at` represents retry scheduling only. Concretely: each
  claim call generates one UUID and sets `claim_token` to it and
  `claim_expires_at` to `now + WORKERS_LEASE_MS` on every row it selects. A
  row has a **live claim** while `claim_expires_at > now`. The owner renews
  the expiry of the rows it still holds to `now + WORKERS_LEASE_MS` at
  least once every third of that period. A renewal and every result write
  (resolved, counted, deferred, unavailable, released) match on `cid`,
  `claim_token` and `claim_expires_at > now`, and every result write
  clears both claim columns. A write that matches no row changes nothing,
  is counted as `stale`, and its fetched bytes are discarded. An owner
  whose renewal matches no row for a CID stops working on that CID and
  aborts its request. A row whose owner disappears becomes claimable when
  its expiry passes. The new IPFS cache actions accept caller-supplied
  `now`. Existing processing-stage actions obtain timestamps internally
  and retain their current clock interface; tests involving them control
  their clock separately.
- FR-32 `docker-compose.yml` passes the ten FR-18 settings and
  `WORKERS_PARSE_IPFS_GATEWAY_BASE_URL` to the worker services through the
  shared `workers-env` block, and `API_IPFS_GATEWAY_BASE_URL` to `api`,
  with the substitutions listed under "Data and interface changes". These
  twelve are the **feature settings**. With none of them set in the
  operator's environment, the value each service parses for every feature
  setting equals its code default. The code default is what the same loader
  parses from the **baseline environment**: the service's rendered
  environment with the twelve feature settings removed and every other
  variable unchanged, with `DATABASE_KG_URL` set to a synthetic value and
  `WORKERS_ID` set to a fixed value. The rendered environment gets the same
  two values before it is loaded. Only the parsed feature settings are
  compared: for the worker, fetch enabled, the public gateway list, the
  public and dedicated rates, the public and dedicated in-flight caps, the
  block cap, the IPFS request timeout, the dedicated gateway, whether a
  token is set and the token header name; for the API, the IPFS gateway
  base URL. No other part of either configuration is compared, and neither
  loader is called with an empty environment. A value set in the operator's
  environment, including `WORKERS_IPFS_GATEWAYS` set to empty, reaches the
  service unchanged. The token is passed to the worker services only: the
  rendered environment of `api` and of every other service has no
  `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN` key. `example.env` lists the
  token and its header name with an empty value and a comment, as given
  under "Data and interface changes"; with that file copied to `.env`
  unchanged, the parsed feature settings still equal their code defaults.
  The Compose test compares a parsed token with the value it set and
  never prints a rendered environment or a token (FR-37).
- FR-33 A public reference manifest of the legacy-resolved atoms is
  committed under `tests/fixtures/legacy-mainnet/manifest/`, separate from
  the document fixture corpus. `resolved-atom-ids.txt.gz` holds one
  lowercase `0x` atom id per line, sorted, without duplicates. Its members
  are the atoms whose on-chain data starts with `ipfs://`, that were
  created at or before `snapshotBlock`, and that the legacy indexer reports
  with status `Resolved`. `manifest.json` holds `collectedAt`,
  `chainId: 1155`, `snapshotBlock`, `source`, `definition`, `count` and the
  `sha256` of the uncompressed id list. `count` is the denominator of Goal
  1 and AC-36; it was 146,836 on 2026-11-24. The runbook contains the
  manifest query given under "Data and interface changes", which joins the
  manifest to local nodes and reports named members, missing members and
  the percentage. Atoms outside the manifest do not count toward the
  numerator. The manifest query also reports `named_without_cid`: members
  with a non-empty string name whose `search_text` excludes the CID from
  their on-chain IPFS URI. At least 99% of manifest members must meet both
  conditions. The on-chain CID is the text between `ipfs://` and the first
  `/`, `?` or `#` of the node's `data`; a member whose search text contains
  that text, or the canonical CID in its parse result, does not count. The
  query reports the result as `meets_goal`, true when
  `named_without_cid × 100 >= members × 99`, so rounding cannot pass a
  shortfall.
- FR-34 This change keeps the two action behaviors that decide what a code
  rollback leaves behind. `requeueNodeProcessingStage` resets stage state
  and stage results and leaves `data_resolved`, `search_text`, `raw_type`
  and `classification_type` as stored. `completeNodeProcessingStage` leaves
  a promoted field as stored when the completion does not supply it. No
  command, migration or loop in this change clears or restores a promoted
  value or a refined predicate. The runbook's rollback section states the
  consequence in the words under "Rollout and rollback".
- FR-35 The runbook's slice gate is the numbered procedure under "Rollout
  and rollback". It uses the slice query under "Data and interface
  changes" and the slice mode of `kg-resolve-ipfs` (FR-16). The slice
  query takes the cursor the first slice page started after, the last node
  id the last slice page printed and the current parse revision (the
  `currentRevision` that `kg-requeue-stale-parse` prints, FR-17). It
  reports, for nodes in that id range whose `data` starts with `ipfs://`:
  `unparsed`, `failed`, `stale`, `distinct_cids` (distinct canonical CIDs
  of nodes whose `ipfs.status` is not `rejected`), `cid_rows` (those CIDs
  that have a cache row) and `resolved_rows` (those whose row is
  `resolved`). `unparsed` counts every slice node whose parse status is
  not `completed` or whose parse revision is below the current revision,
  treating a missing revision as 1. Such nodes block readiness and produce
  `not_ready`; they cannot be excluded by recording a smaller population.
  `failed` (parse `failed`) and `stale` (parse `completed` at a revision
  below the current one) are parts of `unparsed`, reported so that the
  operator can see why a slice is not ready; they decide nothing. The
  slice is **ready** when `unparsed = 0` and `cid_rows = distinct_cids`.
  The `distinct_cids` value read the first time the slice is ready is the
  **original population**.

  A slice needs no fixed size. When the requeue scan of step 3 ends
  before its fifth page, the slice is the non-empty pages: its upper
  bound is the last selected id of the last non-empty page, never the
  `null` cursor an empty page prints, and its original population is the
  actual `distinct_cids` read at step 4. For bounded smoke window B that
  is one page of at most 61 nodes. The gate rule of FR-16 is the same at
  every size.

  Because every slice node counts, the runbook requeues the slice pages
  with `--kinds=ipfs,plain_string --data-prefix=ipfs://`. That selection
  is the stale nodes whose `data` starts with `ipfs://`, including a
  malformed `ipfs://` URI, which parses as plain text. With `--kinds=ipfs`
  alone such a node would keep its old parse result and hold the slice at
  `not_ready`.

  Keep the original slice bounds and population across retries: they are
  recorded once, and every foreground invocation for that slice, first run
  or retry, is given the same three values. Each foreground invocation
  selects only unresolved CIDs belonging to that slice, snapshots its due
  candidates, and attempts each candidate at most once. Its expected-due
  count is that candidate count, rather than the original population. The
  report records `resolvedBefore`, `candidateCount`, `candidatesAttempted`
  and `resolvedAfter`; the invocation fails, with exit status 1, if fewer
  candidates were attempted. Gate coverage remains
  `resolvedAfter × 100 >= originalPopulation × 99`. A zero-candidate
  invocation supplies no new gateway evidence and cannot independently
  pass the gate: it is refused and exits 1, whatever `resolvedAfter` is.

  The gate passes only when one slice-mode invocation exited 0 and its
  report has `gatePassed: true` and an `originalPopulation` equal to the
  recorded value. By FR-16 that means the invocation had at least one
  candidate, attempted every candidate, met the coverage rule against the
  original population and reported zero hash mismatches. Documents that
  earlier invocations resolved count through `resolvedBefore`; nothing
  else from an earlier report carries over.

### Authenticated dedicated gateway (Core)

- FR-36 When `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN` is set, every request
  the resolve loop or `kg-resolve-ipfs` sends to the dedicated gateway
  carries exactly one header `<name>: <token>`. `<name>` is
  `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER` and `<token>` is the
  configured value, trimmed and otherwise unchanged. The header is passed
  through the `headers` option of `fetchRemoteBytes` (FR-3), beside the
  `Accept` header of FR-12. The header belongs to the dedicated gateway's
  pool entry and to nothing else: no request to an entry of
  `WORKERS_IPFS_GATEWAYS` carries it, including an entry whose URL equals
  the dedicated gateway's, and a pool with no dedicated gateway carries it
  on no request. The token is never written into a URL: the request URL
  stays `<base>/ipfs/<cid>?format=raw` with no added query parameter.
  Redirects stay at zero (FR-12), so a redirect answer from the dedicated
  gateway is not followed and the header reaches no second host. With no
  token set, no such header is sent, whatever the header name is. The
  token is optional: the default stack sets none and runs keyless.

  The worker configuration loader validates the two settings, so the rule
  holds for every worker service and every operator command:

  1. A token with no dedicated gateway URL
     (`WORKERS_PARSE_IPFS_GATEWAY_BASE_URL` unset or empty) fails startup.
  2. A header name that is not a valid HTTP field name fails startup,
     whether or not a token is set. Valid means one or more characters,
     each a letter, a digit or one of ``!#$%&'*+-.^_`|~``. The names
     `accept` and `host`, in any letter case, also fail, because the
     request sets those itself.
  3. A token that is longer than 4,096 characters, or that contains a
     character outside printable ASCII (0x20 to 0x7E), fails startup.

  The startup error names the setting and the rule it broke. It never
  contains the token or any part of it.
- FR-37 The configured token appears in none of the following: a log
  entry at any level; a metric name, label or help text; an error message
  or stack trace Core produces, the startup error of FR-36 included; any
  column of `kg.nodes`, `parse_result` included; `kg.ipfs_documents`; any
  other table; the output of `kg-resolve-ipfs` and of every other operator
  command, dry runs and partial reports included; a response of the API,
  of `services/atom-services` or of a worker health endpoint; the options
  passed to `parseAtom`; and the files this change commits. Concretely:

  1. The token is held in the `ipfs` section of `WorkerConfig` (FR-7) and
     nowhere else. `parseOptions` never holds it.
  2. The JSON serialization of `WorkerConfig`, and of a pool gateway as
     the resolver holds it, carries the string `[redacted]` in place of
     the token.
  3. Gateway provenance stays a host: `source_gateway`, log fields, metric
     labels and the report's `gateways` keys.
  4. Core reads nothing from a gateway response but its status, its
     `Content-Type`, its `Retry-After` and its body. The last three are
     untrusted and may reflect request values, the token included
     (FR-3), so they stay inside the resolver. The `Content-Type` is
     compared with `application/vnd.ipld.raw` (FR-13) and is never
     logged, stored, labeled, reported or passed to `parseAtom`;
     `kg.ipfs_documents` has no column for a response header.
     `Retry-After` is parsed to the cooldown of FR-13, and Core reports
     only that parsed delay, a number of seconds, or the presence of the
     header, which is the report's `retryAfterSeen` count; the raw value
     appears nowhere, and an unparseable one is discarded for the 60 s
     default. A body that is not a verified block is discarded: it is
     neither logged nor stored (FR-13). A gateway that echoes the request
     header in any of the three therefore cannot put the token into
     Core's output.
  5. `docker-compose.yml` passes the token by reference, with an empty
     default, as an environment variable of the worker services only. It
     appears in no `command`, label, healthcheck or URL. `example.env`
     lists it with an empty value.

  The header name is not a secret and may appear in logs and
  documentation. `docker compose config` prints interpolated environment
  values, the token among them, as it does for every provider key the
  file already passes. That output is the operator's own: the runbook
  says not to share it, and no test or CI step prints it (FR-32).

## Acceptance criteria

- AC-1 (FR-1) Given a resolver that returns a JSON-LD document for
  `ipfs://<cid>` and a transport that fails on any request, when
  `parseAtom` runs, then the result has a structured document with source
  `resolved_ipfs` and `resolution.status = 'resolved'`, and the transport
  saw zero requests.
- AC-2 (FR-1) Given a resolver that returns `unresolved`, throws, or
  returns more than `maxBytes`, when `parseAtom` runs, then it resolves
  with no structured document and `resolution.status = 'unresolved'`.
  Given no resolver, the package's 0.1.0 test suite passes unchanged.
  With an injected clock and a resolver that never settles and ignores
  cancellation, advancing to that deadline settles parsing as specified
  and aborts the signal; a late resolution cannot add a structured
  document. Concretely: with `ipfsRequestTimeoutMs: 1000`, `parseAtom` is
  still pending at 999 ms; at 1,000 ms it resolves with the warning
  `IPFS_UNRESOLVED`, `resolution` equal to
  `{ status: 'unresolved', reason: 'resolver_error' }` and no structured
  document, and `ctx.signal.aborted` is true. When the resolver's promise
  is then resolved with a JSON-LD document, or rejected, the value
  `parseAtom` returned is unchanged and no unhandled rejection is raised.
  With the option unset the same holds at 8,000 ms.
- AC-3 (FR-2) Given a `bafkrei…`, a `Qm…`, a `bafy…` and a malformed
  string, when `decodeIpfsCid` runs, then it returns codecs `0x55`, `0x70`,
  `0x70` and `undefined`, and each `canonical` equals `parseAtom`'s `cid`.
- AC-4 (FR-3) Given a URL that resolves to a private address, a 429 with
  `Retry-After: 120`, a body over the cap and a 301, when
  `fetchRemoteBytes` runs with zero redirects, then it returns `denied`,
  then status 429 with `retryAfter: '120'`, then `oversized`, then a
  non-success outcome without following the redirect, and it never throws.
  Given a 429 with `Retry-After: 120` whose body is over the cap, then the
  result has outcome `oversized`, `statusCode: 429`, `retryAfter: '120'`
  and no bytes; given a 503 whose body is over the cap, then it has outcome
  `oversized`, `statusCode: 503` and no bytes. Both hold when the size is
  declared by `Content-Length` and when it is found while reading.
  Given a signal aborted while the response is pending, then it resolves
  with `reason: 'aborted'` and no bytes. Given
  `headers: { 'x-test-key': <sentinel> }`, then the transport receives
  that header on the request to `url`; and for a 200, a 401, a 301 that is
  not followed, a network failure and an abort, the result's diagnostics
  (`outcome`, `statusCode` and `reason`) and every error and log entry the
  function produces do not contain the sentinel, and the redirect target
  receives no request.
  Exercise the normal raw Content-Type response and a gateway that echoes
  the secret in Content-Type, Retry-After and an error body; verification
  remains functional and no Core log, persisted row, metric, report or API
  response contains the sentinel. In this package's tests: given
  `headers` that also carry `Accept: application/vnd.ipld.raw`, and a 200
  response with `Content-Type: application/vnd.ipld.raw` and a raw block,
  then `headers.contentType` is `application/vnd.ipld.raw` and `bytes`
  equal the block byte for byte, so the block still hashes to its CID.
  Given a transport that answers 200 with the sentinel as its
  `Content-Type`, 429 with the sentinel as its `Retry-After`, and 401
  with the sentinel in its body, then `headers.contentType`,
  `headers.retryAfter` and `bytes` are returned as received, sentinel
  included, and the diagnostics, errors and log entries still do not
  contain it. The Core half of the sentence, that none of those returned
  values reaches a log, a row, a metric, a report or an API response, is
  proven by AC-42.
- AC-5 (FR-4) Given the default preset plus the plugin and a transport that
  fails on any request, when the engine classifies
  `https://schema.org/keywords`, `caip10:eip155:1:0x…` and
  `caip10:bip122:…`, then the types are `DefinedTerm`, `EthereumAccount`
  and `Thing`, each resolved by `legacy-vocabulary`, with zero requests.
  Given `https://schema.org/docs/gs.html`, `https://schema.org/` and a bare
  `0x…` address, then the plugin does not claim them. Given
  `caip10:eip155:1:0x…` with a mixed-case address, then `matchCaip10Atom`
  returns namespace `eip155` and the string
  `getScheme('caip10').canonicalize` returns for the remainder, with the
  address lower-cased; given `caip10:garbage`, then it returns `undefined`.
  The zero-request proof must fail closed for global fetch, DNS and the
  parser's pinned Node HTTP(S) transport, not only a replaced global fetch.
  The matcher imports only published root exports of the pinned
  `iid@0.1.1`; no private subpath or additional IID upgrade is required.
- AC-6 (FR-4) Given every URL in the fixture corpus, when
  `refineSchemaTypeFromUrl` runs, then each result is `undefined` or one of
  the nine listed types, and each row of the pattern table returns its
  type.
- AC-7 (FR-4, FR-5) A clean `bun install --frozen-lockfile` resolves the
  exact FR-5 table in every consumer, one physical target graph including all
  target-to-target resolutions, with `@0xintuition/iid@0.1.1` unchanged.
  Compared with the pinned PR graph, no new package record appears and exactly
  the five target records change. The supply-chain policy guard passes; the
  dependency audit is reported separately and a red audit is not waived by a
  passing policy guard. Registry tarballs match lockfile integrity and installed
  bytes. On the installed Core graph, the stalled-body child regression fails
  on the prior set and passes twice on Bun 1.3.11 Alpine with the real classifier
  and unchanged lifecycle; Node controls cover late rejection, abort, healthy
  response and header/body timeout. With disposable PostgreSQL the actual worker
  completes bounded fallback in its original claim/run at attempt one, clears
  its lease, remains ready and completes a subsequent healthy job. Expired
  leases, retry attempts, stale-run rejection and terminal attempt reaping
  retain their existing contracts.

- AC-8 (FR-6) Given the migrations directory, when `db:generate` has run,
  then a new `0006_*.sql` creates the table, constraints and both indexes
  as specified, `0000` to `0005` are byte-identical to `main`, a `resolved`
  row without a `block` is rejected by the database, and so is a row with
  a `claim_token` but no `claim_expires_at`.
- AC-9 (FR-7, FR-8, FR-34) Given a `resolved` row for an atom's CID and a mock
  gateway, when the atom is parsed, then `data_resolved.name` is set,
  `ipfs.status = 'resolved'` and the mock gateway saw zero requests. With a
  synthetic credential in the dedicated gateway URL, neither the compact
  parse result nor either detail-response mapping contains that credential
  or the configured gateway URL. In the same run the options `parseAtom`
  received have no `ipfsGatewayBaseUrl`, the persisted parse result has no
  `hints.gatewayUrl`, and the same holds for an atom with no cache row and
  with `WORKERS_PARSE_REMOTE_FETCH=false`. Seed a legacy IPFS atom with an existing
  unchecked document and no cache row; re-parsing preserves that value
  under FR-34 but records `ipfs.status = 'pending'`, never `resolved`.
  With a verified non-JSON block instead, status is `resolved` but no
  structured document attests to the retained legacy value: the parse
  result has no `structuredDocument`. The attestation rule under "Security
  and privacy" (`ipfs.status` is `resolved`, and normalizing the current
  `structuredDocument.data` yields the stored `data_resolved`) is false
  for both seeded atoms and true for the first atom of this criterion.
- AC-10 (FR-7) Given a `resolved` row whose `block` was altered, when the
  atom is parsed, then nothing from the block is promoted,
  `ipfs.status = 'pending'`, and the row is `pending` with
  `last_outcome = 'cache_corrupt'`, zero attempts and zero deferrals.
  Given a cache read that never settles and an injected clock, when the
  clock reaches the configured `ipfsRequestTimeoutMs`, then `parseAtom`
  settles, the worker handles the claim as a database error on the
  existing path, no parse completion is written, no row is inserted into
  or changed in `kg.ipfs_documents`, and the node's `data_resolved`,
  `search_text` and `raw_type` are unchanged. When the read is then
  allowed to settle with a `resolved` row whose block does not match its
  CID, the row is still not reset.
- AC-11 (FR-8) Given no cache row, when the atom is parsed, then parse is
  `completed` with one attempt, `ipfs.status = 'pending'`, and a `pending`
  row exists. Classification completes; with no target, structured
  document or identifier hints, enrichment is skipped without requests or
  artifacts. Given a CID with a
  path, a non-sha2-256 multihash or an unsupported codec, then
  `ipfs.status = 'rejected'` with the specified reason and no row exists.
- AC-12 (FR-9) Given atoms of every parse kind, including a malformed
  `ipfs://` URI, when each is parsed, then `raw_type` equals the mapped
  value, and the malformed URI is `string` with parse `completed`.
- AC-13 (FR-10, FR-17) Given nodes parsed before and after this change,
  when `kg-requeue-stale-parse` runs without `--yes`, then it lists only
  nodes below the current revision of the selected kinds and writes
  nothing; with `--yes`,
  those nodes have all three stages `pending`; and a second dry run after
  they are re-parsed lists none. The dry run prints `currentRevision`.
  Given three stale IPFS nodes, one of which holds an IPFS parse result of
  the previous shape (no `revision`, a `hints.gatewayUrl`), CID search
  text and a classification stage that is `processing` under a lease that
  has not expired, when `kg-requeue-stale-parse --kinds=ipfs --yes` runs,
  then the first pass resets the other two, the leased node is refused
  with no column changed, no call passes `force`, and the command keeps
  running. When that lease then expires, the same invocation resets the
  node on a later retry round: its three stages are `pending`, its
  `parse_result` is null, the report has `requeued: 3`, `leaseRetries` of
  at least 1, `noLongerStale: 0`, `waiting: 0` and a `nextCursor` equal to
  the last selected id, and the exit status is 0. Given instead the
  classification claim completes while the command waits and the node is
  still stale, then the node is reset the same way. Given another process
  requeues the waiting node first, then the invocation calls the action
  for it no more, counts it in `noLongerStale` and exits 0. Given SIGTERM
  while the node is still leased, then the exit status is 1, the report
  has `nextCursor: null`, `waiting: 1` and a `resumeCursor` equal to the
  invocation's `--after` value, the node is unchanged, and a rerun with
  that cursor selects it.
  Given 12 stale nodes in id order, of which the 2nd and the 11th are URL
  atoms, the 3rd is a JSON atom, the 4th is a `caip10:` plain-text atom
  and the other 8 are `ipfs://` atoms, and given the first 6 `ipfs://`
  atoms were requeued and re-parsed by pages run with
  `--kinds=ipfs,plain_string --data-prefix=ipfs://`, whose last
  `nextCursor` is the id of the 9th node: when a new scan with
  `--kinds=ipfs,url,json`, no `--after` and no `--data-prefix` is paged
  with `--yes` on its own `nextCursor` until a page selects nothing, then
  the 2nd, 3rd and 11th nodes and the 2 remaining `ipfs://` atoms are
  requeued, the 6 already at the current revision are not selected, and a
  dry run of `kg-requeue-stale-parse --kinds=ipfs,url,json` lists no node.
  When a second new scan with `--kinds=plain_string --data-prefix=caip10:`
  and no `--after` is paged the same way, then the 4th node is requeued.
  As the contrast the runbook rule exists for: the same first scan started
  instead with `--after` equal to the slice's last `nextCursor` selects
  the 11th node and neither the 2nd nor the 3rd.
  Seed a valid IPFS node outside the slice with failed parse, attempts at
  the configured maximum, null parse result and no cache row; the full
  scan selects and resets it, and healthy workers subsequently create its
  cache row, resolve its document and promote its name without a separate
  per-node command. Concretely, given that node with a non-retriable
  stored error, a mock gateway that serves its block, a parse worker and
  the resolve loop: when the workers run for longer than a reconcile
  interval before any command, then the node is unchanged, still `failed`
  at the same attempts, and no cache row exists. When
  `kg-requeue-stale-parse --kinds=ipfs,url,json` runs without `--yes`,
  then its `ids` include the node. When the full scan of runbook step 8
  (the same kinds, no `--after`, no `--data-prefix`, `--yes`) is paged to
  an empty selection, then the node's three stages are `pending` with
  zero attempts and null errors, and no call passed `force`. When the
  workers then run, a `resolved` cache row exists for its CID, its
  `ipfs.status` is `resolved`, `data_resolved.name` is the document's
  name, its search text does not contain the CID, the only operator
  command the test ran is `kg-requeue-stale-parse`, and a final dry run
  lists no node. The same holds for a node seeded identically with
  `parse_status = 'skipped'`. In the same seed the full scan does not
  select a `failed` node whose `data` is a malformed `ipfs://` URI, a
  `failed` node whose reference carries a path, or a `failed` URL atom,
  and a scan run with `--kinds=url,json` or with `--data-prefix=caip10:`
  does not select the valid IPFS node. A slice page
  (`--kinds=ipfs,plain_string --data-prefix=ipfs://`) selects a `failed`
  valid IPFS node in its id range. Given a reset node whose parse then
  fails again, then the same scan does not select it a second time and a
  later dry run lists it.
- AC-14 (FR-11, FR-13) Given a raw block and a single-block dag-pb block from the
  fixtures, when verified, then both are accepted and the dag-pb document
  equals the file bytes. Given one flipped byte, then it is rejected and no
  row becomes `resolved`. Given a verified dag-pb node with links, then the block is
  stored as `resolved` and an atom parsed from it has `ipfs` `rejected`
  with `unsupported_dag`. For a configured maximum N and a gateway
  answering 200, a matching N-byte block is accepted, and matching blocks
  of N+1 and N+2 bytes are never stored as resolved: each of the two has
  outcome `oversized`, its row stays `pending` with no `block`, and
  nothing from it is promoted.
- AC-15 (FR-12) Given a dedicated gateway and two pool gateways, when a
  CID is resolved, then the dedicated gateway is asked first with
  `?format=raw` and the raw `Accept` header, a 301 is not followed, and a
  gateway host on a private address is denied unless private networks are
  allowed.
- AC-16 (FR-12, FR-13) Given a gateway that answers 429 with
  `Retry-After: 120`, when resolving continues under a fake clock, then
  that gateway receives no request for 120 s and the next gateway is used.
  Over any 10 s window a gateway receives at most
  `rate × 10 + capacity` requests and never more than its in-flight cap.
  With two healthy gateways at one request per second each, instant
  successful responses and 50 distinct due CIDs, both gateways are used and
  the resolve step finishes within 26 seconds under the injected clock.
- AC-17 (FR-13) Under a fake clock and a pool of two gateways, when a CID
  is attempted:
  - Given both answer 429, both time out, both answer 503, or one answers
    404 while the other times out, then `attempts` stays 0, `last_outcome`
    is unchanged, `deferrals` is 1 and `next_attempt_at` is 30 s ahead. On
    the eleventh consecutive deferral the delay is 6 h and the row is still
    `pending`.
  - Given both circuits are open so that no request is sent, then the row
    is released and only its claim columns change.
  - Given both answer 404, then `attempts` is 1, `deferrals` is 0 and
    `next_attempt_at` is 5 minutes ahead, and after the eighth such attempt
    the row is `unavailable` with `not_found`.
  - When every gateway lacks raw-block support, each attempt is counted,
    the eighth becomes unavailable with `last_outcome = 'no_raw_support'`,
    and no document is promoted.
  - Given repeated 503s, then that gateway's circuit opens after the
    configured threshold and it is skipped until reset.
  - Given every gateway fails with timeouts, 5xx responses or open circuits
    for a simulated 48 hours, which is longer than the 10.6-hour schedule
    of eight counted attempts, and then recovers, then no row is
    `unavailable` at any point and every row's `attempts` is 0. Every
    deferred valid CID becomes due within six hours of recovery;
    completion additionally depends on the configured request capacity and
    queue backlog. Once gateways remain healthy, all valid CIDs eventually
    resolve without an operator command. The proof: under an injected
    clock, assert each row's next retry deadline is no later than recovery
    plus six hours, then drain a finite backlog at the configured rate and
    assert eventual resolution without unavailable rows.
  - Given every gateway returns 429 or 503 with an N+2-byte body at a
    configured maximum N, repeated attempts are deferred, `attempts` stays
    zero, and no row becomes unavailable; 429 also applies its cooldown.
    Concretely, with two gateways, one row, and the clock advanced until
    requests have been sent for the row on nine separate attempts, more
    than the eight counted attempts that would settle it: when both answer
    503 with an N+2-byte body, each of those attempts is deferred with
    outcome code `gateway_error` on both gateways, `attempts` is 0,
    `last_outcome` is unchanged, the row is `pending` and no outcome is
    `oversized`. When both answer 429 with `Retry-After: 120` and an
    N+2-byte body, the same holds with outcome code `rate_limited`, and
    after each such answer that gateway receives no request for 120 s.
    Given both answer 404 with an N+2-byte body, then the attempt is
    counted with `last_outcome = 'not_found'`, not `oversized`.
  - Given one row first attempted at time 0, two gateways that answer
    503 at once on every attempt, and a circuit threshold configured
    above the number of attempts so that no circuit opens: when the
    clock is advanced through 24 hours and the row is claimed the moment
    it is due each time, then the row's attempts start at
    exactly 0, 30, 90, 210, 450, 930, 1,890, 3,810, 7,650, 15,330,
    30,690, 52,290 and 73,890 seconds, thirteen in all, and the
    fourteenth is due at 95,490 seconds, after the 24 hours. From the
    eleventh deferral on, consecutive attempts are 21,600 seconds apart.
    Each attempt sends each gateway exactly one request, so each gateway
    receives thirteen requests for the CID in those 24 hours and no more.
    Given the same run with both gateways answering 429 with
    `Retry-After: 120`, or with the default circuit threshold, then the
    n-th attempt starts no earlier than the n-th time of that list and
    the row has at most thirteen attempts in the 24 hours: cooldowns and
    circuit waits only lower the rate.
- AC-18 (FR-14) Given 1,000 pending IPFS atoms, 200 plain-text atoms and
  every gateway answering 429 for ten ticks, then no node has a failed
  parse, every node's parse attempts equal 1, no dead letter is counted,
  the `kg-parse-worker:atom-parser` circuit stays closed, and all 200
  plain-text atoms are parsed. Given instead every gateway timing out for
  longer than the eight-attempt schedule under an injected clock and then
  recovering, then the same holds throughout, no claim is made while no
  gateway is usable, and after recovery every IPFS atom is requeued and its
  next parse is `resolved`.
- AC-19 (FR-14, FR-31) Given two loops and one foreground
  `kg-resolve-ipfs --yes` running against one database, 100 due rows and
  one gateway at 0.1 requests per second each, when the clock is advanced
  past ten minutes, then each CID is requested exactly once in total and
  every row is `resolved`. Given an owner that stops renewing while it
  holds 10 claimed rows, then after `WORKERS_LEASE_MS` another loop claims
  and resolves them. Given the first owner then writes a completion for
  one of those rows, then the write changes nothing, `stale` is counted and
  the row keeps what the second owner wrote. Given shutdown is signalled
  while rows are queued and in flight, then the in-flight requests are
  aborted, no row is counted or deferred, and no row has a live claim
  owned by the stopped process. Given an owner's claim expires before
  shutdown and no successor has reclaimed it, shutdown exits without
  changing that row; the expired token may remain, and a second owner can
  immediately claim the row.
- AC-20 (FR-14, FR-15) Given a node with `ipfs.status = 'pending'` and its row
  turned `resolved`, when a tick runs, then the node is requeued with
  cascade and its next parse is `resolved`. Given the node holds a live
  classification lease, then it is skipped on that tick and requeued on a
  later one. Given a row turned `unavailable`, then the node's next parse
  records `unavailable` with the row's outcome. Given a classification
  claim that commits before the requeue obtains the row lock, then the
  requeue is refused and no column is reset. Given a classification claim
  issued while the requeue transaction holds the row lock, then the claim
  returns no row once the reset commits, because parse is no longer
  `completed`, and no lease is cleared. With at least 50 due rows
  continuously available, a node resolved in the first batch is requeued
  before the second batch finishes, and the predicate step also runs
  between batches. In that run no claim returns more than 50 rows, and the
  loop does not sleep between the two ticks. With 401 eligible nodes
  sharing one resolved CID, successive requeue steps eventually reset all
  401, without gateway work monopolizing the loop: with none of them
  leased and at least 50 due rows continuously available, no requeue step
  resets more than 200 nodes, all 401 are reset by the end of the third
  tick, and no claim between two requeue steps returns more than 50 rows.
- AC-21 (FR-16) Given due rows and a mock gateway, when `kg-resolve-ipfs`
  runs without `--yes`, then the gateway sees zero requests and no row
  changes; with `--yes --limit=10`, then at most 10 rows are attempted and
  the report contains every specified field; with
  `--retry-unavailable --yes`, then every `unavailable` row is `pending`
  with zero attempts and the gateway sees zero requests; with
  `--retry-deferred --yes`: Every pending row that had deferrals > 0 and no
  live claim has deferrals = 0 and next_attempt_at = now; every other row
  is unchanged. The gateway sees zero requests. The rows seeded for that
  command include a pending row with zero deferrals and a future
  counted-attempt deadline, which keeps its `attempts`, `deferrals` and
  `next_attempt_at`, and a pending row with deferrals > 0 under a live
  claim, which is also unchanged. With fetching
  disabled and `--yes`, then the gateway sees zero requests and the report
  has `fetchEnabled: false`.
  With 60 due rows and one gateway that answers the first request with 429
  and `Retry-After: 120`, the command terminates with exit 1, issues no
  further request or claim while the gateway is cooling down, and leaves no
  live claim that it owns. In that run the gateway received exactly one request, the
  report has `stopReason: 'no_usable_gateway'`, `attempted: 1`,
  `deferred: 1` and `released: 49`, the 59 other rows are still due with
  `attempts`, `deferrals` and `next_attempt_at` unchanged, and the command
  returned without the clock advancing to the end of the cooldown. Given
  10 due rows that all resolve, then the stop reason is `none_due` and the
  exit status 0; given `--limit=10` and 30 due rows, then it is `limit` and
  0; given SIGTERM while rows are queued, then it is `shutdown` and 1, and
  no row has a live claim owned by the invocation.
  Seed unresolved IPFS nodes outside the slice with no cache rows; they
  contribute to `estimatedRemainingCids` and the forecast even when every
  candidate in the slice resolves. Concretely: given a slice of 10 nodes
  with distinct due CIDs; 40 further `ipfs://` nodes with distinct CIDs
  that were never requeued, have an old-shape parse result and have no
  cache row; and, also outside the slice, one node whose CID has a
  `resolved` row, one `ipfs://` node with a path, one malformed `ipfs://`
  node and two nodes sharing one of the 40 CIDs, when a slice-mode run resolves all 10 candidates, then
  `estimatedRemainingCids` is 50, `remainingPending` is 0 and
  `projectedHoursRemaining` equals `40 × elapsedMs / (10 × 3600000)`
  rounded to two decimals, which is above zero. The dry run of the same
  command reports the same `estimatedRemainingCids`. Given a run in which
  the gateway resolves nothing, then `projectedHoursRemaining` is `null`.
- AC-22 (FR-7, FR-18) Given `WORKERS_IPFS_FETCH_ENABLED=false`, or an empty pool
  with no dedicated gateway, or no network, when the stack starts and atoms
  are indexed, then workers start, parse completes for every atom and no
  gateway request is made in the first two cases. Given
  `WORKERS_IPFS_GATEWAYS=not-a-url`, then the worker refuses to start.
  Given `WORKERS_PARSE_IPFS_GATEWAY_BASE_URL` set to an empty string, then
  the worker starts with no dedicated gateway.
  Given `WORKERS_PARSE_REMOTE_FETCH=false` with
  `WORKERS_IPFS_FETCH_ENABLED=true`, a mock gateway and a recording
  transport for every other request: when an IPFS atom whose CID has a
  `resolved` cache row is parsed, then the options `parseAtom` received
  have `remoteFetch: true` and the resolver, `ipfs.status` is `resolved`,
  `data_resolved.name` is set and the gateway saw zero requests. When an
  IPFS atom with no cache row is parsed, then it records `pending`, a
  `pending` row exists and the parse made zero requests; after the resolve
  loop has fetched and verified its block and the requeue step has run,
  its next parse is `resolved` and its document is promoted. In the same
  run a URL atom is parsed with `remoteFetch: false` and the transport saw
  zero requests for it. Given both settings `false`, then the cache hit
  resolves the same way and no request from the parse and IPFS resolve
  loops is made: the gateway mock saw zero requests and the transport
  recorded zero requests from the parse loop. Classification and
  enrichment are outside that assertion: the test runs neither stage, and
  this criterion claims nothing about their requests or about any other
  network client. Given `docs/configuration.md`, then it states which
  requests each of the two settings controls, contains the FR-30
  statement that classification, enrichment and other network clients
  remain independently active and that whole-node egress isolation
  requires network-level enforcement, and nowhere says that the two
  switches keep a node off the network.
- AC-23 (FR-19) Given one fixture per rule and the full corpus, when the
  normalizer runs, then each rule's output matches its snapshot,
  `normalize(normalize(d))` deep-equals `normalize(d)` for every document,
  and a document without a schema.org context is returned unchanged.
  A fixture containing nested junk values preserves them unchanged while
  removing top-level junk. Concretely: given a schema.org document with
  top-level `description: ""`, `image: " null "` and `alternateName: null`,
  a nested object `author` of `{"name": "null", "email": "", "url": null}`
  and a nested array `keywords` of `["", "undefined", null]`, when the
  normalizer runs, then the output has none of the three top-level keys,
  and its `author` and `keywords` deep-equal the input's.
- AC-24 (FR-19) Given every corpus document with a legacy value, when its
  normalized `name`, `description`, `url` and `image` are compared with the
  legacy values under the mapping in the test plan, then each field matches
  on at least 99% of documents and every mismatch is listed in
  `deviations.json` with a reason.
- AC-25 (FR-20) Given a document with `image: ""` and `url: "null"`, when
  the atom completes parse and then enrichment, then `data_resolved` after
  each has neither key, search text is the name and description without the
  CID, and `parse_result.structuredDocument.data` still has both keys.
  Seed an old-shape IPFS parse result with an unchecked document whose
  name contains surrounding whitespace and no cache row; run enrichment
  alone with a successful mock provider. Neither stored promoted field
  changes and no verification attestation appears. After verified
  parsing, enrichment promotes the normalized document. Concretely: the
  seeded node has completed parse and classification, a parse result of
  kind `ipfs` in the previous shape (no `ipfs` field, a structured
  document whose `name` is `"  Ada  "`), and stored `data_resolved` and
  `search_text` values that differ from what normalizing that document
  would give. When the enrichment stage alone is claimed and completes,
  then enrichment is `completed` with its artifact stored, the completion
  carries neither `dataResolved` nor `searchText`, `data_resolved` and
  `search_text` are byte-identical to the seeded values, `parse_result` is
  unchanged, and the attestation rule under "Security and privacy" is
  false for the node. The same holds for a new-shape parse result whose
  `ipfs.status` is `pending` and for one whose structured document has a
  source other than `resolved_ipfs`. Given the same atom after a `resolved`
  cache row exists for its CID and parse has run again, when enrichment
  completes, then `data_resolved.name` is `"Ada"`, search text is built
  from the normalized name and description, and the attestation rule is
  true. Given a non-IPFS identity plan with no structured document and a
  successful provider artifact, its promoted fields equal the existing
  implementation's output.
  In the first supported deployment containing normalization, an IPFS
  cache miss with a configured dedicated gateway promotes no unchecked
  response; only a block verified through L5 may supply a new document.
  Concretely, on the head of the L4 and L5 integration branch: given
  `WORKERS_PARSE_IPFS_GATEWAY_BASE_URL` set to a mock gateway that would
  answer any request with status 200 and a schema.org document whose
  `name` is `"  Unchecked  "`, an IPFS atom with no cache row and stored
  marker values in `data_resolved` and `search_text`, when the atom is
  parsed, then the mock gateway saw zero requests from the parse loop, the
  options `parseAtom` received have no `ipfsGatewayBaseUrl`, the parse
  completion carries no `dataResolved`, `ipfs.status` is `pending`,
  `data_resolved` is byte-identical to the marker and nothing derived
  from the mock's document is stored. Given a `resolved` cache row for the
  same CID whose verified block holds a document named `"  Ada  "`, when
  the atom is parsed again, then `data_resolved.name` is `"Ada"`. Given
  the first-parent history of `main`, then the first commit that contains
  `services/workers/src/core/legacy-document.ts` also contains
  `services/workers/src/core/ipfs-verify.ts`, and at that commit
  `WorkerConfig.parseOptions` has no `ipfsGatewayBaseUrl` key.
- AC-26 (FR-21, FR-26) Given a schema.org document with only an `image`
  URL, then no target is selected. Given `image` and `url`, then the target is `url`.
  Given `contentUrl`, `downloadUrl` and `sameAs`, then the target is the
  first valid `sameAs` entry. Given only `contentUrl` and `downloadUrl`,
  then no target is selected. Given a `url` of `https://schema.org/Thing`,
  then no target is selected, and with a valid `sameAs` beside it the
  target is that `sameAs` entry. Given a document without a schema.org
  context that has a `contentUrl`, then the target equals what `main`
  selects. Across the corpus, every target of a schema.org document equals
  its normalized `url` or one of its `sameAs` entries.
  Exercise both planners and the actual provider handoff for an IPFS
  document with only a vocabulary `url`, one with only vocabulary `sameAs`,
  and a URL atom whose document has only an image. None acquires a fallback
  target; the first two handoffs expose no URL to URL-consuming providers
  and produce zero vocabulary-page requests. Concretely, for each of the
  three: `deriveClassificationPlan` returns no `targetUrl` and no
  `targetSource`; `deriveEnrichmentPlan` returns no `targetUrl`, also when
  it is given a stored classification result whose `targetUrl` is the
  vocabulary URL or the image; and the classified input has no
  `jsonLd.url`, no `jsonLd.sameAs` and no `hints.url`. The URL atom's parse
  result has a remote final URL, a canonical id and a raw input that are
  all valid `https` URLs, and none of them becomes the target. When each
  classified input is run through the worker's enrichment runtime with the
  configured provider preset and a recording transport, the transport sees
  zero requests to `schema.org`, to the image URL and to the URL atom's own
  address. Given a document with `url: "https://schema.org/Thing"` and
  `sameAs` of a vocabulary URL followed by two other `https` URLs, then the
  target is the first of the two, the classified input has `jsonLd.url`
  and `hints.url` equal to it and no `jsonLd.sameAs`, and
  `parse_result.structuredDocument.data` and `data_resolved` still hold the
  document's own `url` and all three `sameAs` entries.
- AC-27 (FR-22) Given the runtimes built by `services/workers` and by
  `services/atom-services`, when their classification plugin ids are
  listed, then the lists are equal and end with `legacy-vocabulary`.
- AC-28 (FR-23) Given the atom `https://schema.org/keywords` and mocked
  transports that fail any request they are handed, when it passes all
  three worker stages, then parse and classification are completed,
  enrichment is skipped without requests or artifacts, and the
  classification-promoted DefinedTerm document is retained.
  `classification_type` is `DefinedTerm`, `data_resolved.name` is
  `keywords`, the options `parseAtom` received have `remoteFetch: false`,
  the enrichment plan has no target URL, and the mocked transports
  recorded zero requests. This is an offline conformance test over the
  worker functions with mocked transports. It asserts on what those mocks
  recorded and does not claim to observe every network request.
- AC-29 (FR-24) Given `caip10:eip155:8453:0x…` and `caip10:bip122:…`
  atoms, when classified, then the types are `EthereumAccount` and `Thing`,
  each result carries the canonical CAIP-10 value, and zero requests are
  made.
- AC-30 (FR-25) Given a `Thing` whose `url` is a GitHub repository, then
  `classification_type` is `SoftwareSourceCode` and the result records the
  refinement. Given a `Thing` whose `url` is a company home page, then it
  stays `Thing`. Given a `Person` whose `url` is a social profile, then it
  stays `Person`. In all three the engine is not called.
- AC-31 (FR-26) Given a resolved `Thing` whose `url` is a Wikipedia
  article and that has no `sameAs`, when the enrichment plan is derived,
  then its target is that URL and the classified input equals what the same
  document produces on `main`, apart from the `source.classifiedAt`
  timestamp. Given a document without a schema.org context that has `url`
  and `sameAs`, and a URL atom with no structured document, then both plans
  and both classified inputs equal what `main` produces, including
  `jsonLd.sameAs` and the raw-input target. In every case the provider
  preset's plugin ids equal those on `main`.
- AC-32 (FR-27) Given a lazy row whose node is named `has type` with id
  `0xa632a94306ab1d56…`, when a tick runs, then `label` is `has type` and
  `slug` is `has-type-a632a94306ab1d56`. Given a seeded row, a row whose
  label was edited, and a lazy row with a baseline id, then none changes.
  Given the node was parsed before the row existed, then the row is refined
  on the first tick after it appears. Given the projection replays the
  triple, then the refined row is unchanged. No baseline slug matches
  `-[0-9a-f]{16}$`. The log holds exactly one `kg predicate refined` entry
  for the refined row, carrying its id and the label and slug written, and
  none for a row that did not change. Comparing the whole table before and
  after the tick: the refined row differs in `label`, `slug` and
  `updated_at` and in no other column, its `updated_at` is not earlier
  than the start of the tick, and every other row, including the seeded
  row, the edited row and the row with a baseline id, is identical in
  every column, `updated_at` included.
  Candidate validation must also exercise whitespace refusals/conflicts, wrap,
  behind-cursor naming/insertion, interruption, unknown errors, concurrent owners,
  deadlines and restart replay. The five original sparse PostgreSQL cases pass
  locally on the optimized combined candidate. These results do not replace the
  first-tick assertion above or establish unconditional progress through saturated
  conflicts, persistent locks or indefinitely repeated early restarts.

- AC-33 (FR-28) Given the flag off and a fixed set of persisted rows that
  includes rows written by this change (`raw_type = 'ipfs_uri'`, a
  normalized `data_resolved`, a parse result with `ipfs` and `revision`),
  when each atom response mapper runs, then the existing flag-off tests
  pass unmodified, each output equals the stored row under the existing
  mapping (the row minus `iid` and `context` for the detail view), the new
  stored values appear in the existing fields, and no `display` key is
  present. Given the flag on and `data_resolved.image` of
  `ipfs://bafk…/a.png`, then `display.image` is
  `https://ipfs.io/ipfs/bafk…/a.png` and `display.imageUri` is the original.
  Given an `https` image, then there is no `imageUri`. Given a `name` of
  `"null"` or an image of `javascript:…`, then the field is absent. The
  OpenAPI document validates and describes the four fields.
- AC-34 (FR-29) Given the worker's metrics endpoint after one tick with a
  mock gateway, then each listed metric appears with help text and every
  `gateway` label is a bare host.
- AC-35 (FR-30, FR-35) Given each of the three mainnet windows and the live public
  pool, when `scripts/smoke-index.sh` runs, then the atom counts are 90,
  61 and 24, every `ipfs://` atom has `raw_type = 'ipfs_uri'`, at least 95%
  of them have a non-empty `data_resolved.name` within the timeout, and in
  the 4,988,100 window the predicate `0xa632…6ced` has label `has type`.
  Given the runbook's mainnet section, then it recommends a keyed
  dedicated gateway (for example Pinata) for the mainnet backfill; records
  the measured figures of 2026-11-25 as the evidence for the dedicated
  default of 20 requests per second; says that the gateway key needs read
  access to arbitrary CIDs, not only to the account's pins; says that the
  key goes in `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN` and never in the
  gateway URL, with the warning against a credential in that URL; states
  both dedicated-gateway estimates of "Throughput"; and says to raise
  `WORKERS_IPFS_GATEWAY_RPS` above its default only after a slice gate has
  passed.
  Given window B indexed and parsed on the commit before the L4 and L5
  integration merge, with its stack kept and then upgraded to the head
  that carries the runbook, when a reviewer executes the bounded-window
  variant of the slice gate (runbook steps 1 to 7), then: the first
  requeue page of step 3 selects the window's stale `ipfs://` nodes and
  prints a `nextCursor` equal to the last selected id; the next page
  selects nothing and prints `nextCursor: null`; the slice is gated with
  `--slice-through` equal to the first page's `nextCursor` and
  `--slice-population` equal to the `distinct_cids` recorded at step 4;
  the foreground command exits 0 with `slice.gatePassed` true and an
  `originalPopulation` equal to that recorded value; and the manifest
  query reports `members` equal to `manifest.json`'s `count`, a non-zero
  `absent`, and, in its second statement, each member that misses either
  condition with its reason. `meets_goal` is not expected to be true on a
  window: the full-manifest threshold is AC-36.
- AC-36 (FR-12 to FR-17, FR-27, FR-33) Given a mainnet node after the
  runbook's full backfill, when the runbook's manifest query runs, then it
  reports the member count, the named, absent and unnamed members and the
  percentage, and named members are at least 99% of the manifest's `count`.
  The manifest query also reports `named_without_cid`: members with a
  non-empty string name whose `search_text` excludes the CID from their
  on-chain IPFS URI. At least 99% of manifest members must meet both
  conditions, so `meets_goal` is true.
  No lazy predicate with a named atom has `label = id`, the dead-letter
  count attributable to IPFS is zero, the report's hash-mismatch count is
  zero, every `unavailable` row has a CID-specific `last_outcome`, and no
  stored parse result has a `hints.gatewayUrl`.
- AC-37 (FR-32) Given the Compose configuration rendered with
  `docker compose config --format json`, with no container started and no
  override set, when each service's rendered environment is passed to its
  configuration loader: compare only the parsed settings controlled by
  FR-18, the dedicated gateway setting and `API_IPFS_GATEWAY_BASE_URL`.
  Compare the rendered environment against a baseline that omits those
  settings but has the same non-feature configuration, including a
  synthetic `DATABASE_KG_URL` and a fixed `WORKERS_ID`. The selected
  settings must equal their code defaults; all override cases use the same
  baseline. Given `WORKERS_IPFS_FETCH_ENABLED=false`, then the worker
  configuration has fetching disabled and every other selected setting
  equals the baseline. Given `WORKERS_IPFS_GATEWAYS=` (empty), then the
  public pool is empty. Given
  `WORKERS_PARSE_IPFS_GATEWAY_BASE_URL=https://gateway.example`,
  `WORKERS_IPFS_DEDICATED_GATEWAY_RPS=5` and `WORKERS_IPFS_GATEWAY_RPS=0.5`,
  then the pool starts with that host at 5 requests per second and the
  public gateways run at 0.5. Given
  `API_IPFS_GATEWAY_BASE_URL=https://gateway.example`, then the API
  configuration has it. Given
  `WORKERS_PARSE_IPFS_GATEWAY_BASE_URL=https://gateway.example` and
  `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN` set to a test value, then the
  worker configuration has that token and the header name
  `x-pinata-gateway-token`, and the rendered environment of `api` has no
  `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN` key. Given also
  `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER=authorization` and
  `WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT=16`, then the header name
  is `authorization`, the dedicated in-flight cap is 16 and the public cap
  is still 8. Given `example.env`, unchanged, as the environment file,
  then the selected settings equal their code defaults: no token, the
  default header name and a dedicated in-flight cap of 32. The same
  results hold with the published-image
  overlay applied. No case calls a loader with an empty environment, no
  case compares a worker id or a database URL, and the test's output
  contains neither a rendered environment nor the test token.
- AC-38 (FR-33) Given the committed manifest, when the offline test reads
  it, then the number of ids equals `manifest.json`'s `count`, every id
  matches `^0x[0-9a-f]{64}$`, the list is sorted without duplicates, its
  sha2-256 equals the recorded `sha256`, and `collectedAt`, `chainId` and
  `snapshotBlock` are present. Given a seeded database holding a known
  subset of members plus named atoms outside the manifest, when the
  manifest query runs, then the named count equals the named members of
  that subset and the outside atoms change no number. Given the seed also
  holds a named member whose search text still contains its CID, then that
  member counts in `named` and does not count in `named_without_cid`, so it
  does not count toward the combined threshold. Given a seed in which 99 of
  100 members are named and 98 of them have CID-free search text, then
  `named_pct` is 99.00 and `meets_goal` is false.
- AC-39 (FR-34) Given two fixed node rows as this change leaves them, an
  IPFS atom with `raw_type = 'ipfs_uri'` and a resolved document in
  `data_resolved`, and a schema.org term atom with the `DefinedTerm`
  document, when each is requeued for parse with cascade and parse is then
  completed with the fields the previous version supplies for that atom (a
  parse result in the previous shape, a search text, no `dataResolved` and
  no `rawType`), then `data_resolved` and `raw_type` equal their values
  before the requeue, `parse_result` is the supplied previous-shape value
  and `search_text` is the supplied value. Given the IPFS row then
  completes enrichment with no promoted fields, then `data_resolved` is
  still unchanged. Given the runbook, then its rollback section says that
  redeployment does not restore promoted data or raw types, that refined
  predicates are retained, and that no reversal statement is provided.
- AC-40 (FR-16, FR-35) Given 20 requeued `ipfs://` atoms with distinct
  CIDs inside recorded slice bounds, parsing delayed so that only 5 have
  completed, no background fetching and a mock gateway:
  - When the slice query runs, then it reports `unparsed = 15` and the
    slice is not ready. When `kg-resolve-ipfs --yes --expect-due=20` runs,
    then the gateway sees zero requests, no row changes, the report has
    `dueAtStart: 5`, `expectedDue: 20` and `attempted: 0`, and the exit
    status is 1. When the command runs with `--yes`, the slice bounds and
    `--slice-population=20`, then it is refused with `not_ready`, the
    gateway sees zero requests, no row changes and the exit status is 1.
  - Given 20 selected slice atoms of which 15 have a `failed` parse and 5
    a `completed` parse at the current revision, each of the 5 with a
    cache row: when the slice query runs, then it reports `unparsed = 15`
    and `failed = 15` and the slice is not ready, although
    `cid_rows = distinct_cids = 5`. When the slice-mode command runs with
    `--yes` and `--slice-population=5`, and again with
    `--slice-population=20`, then each run is refused with `not_ready`
    before any gateway request: the gateway sees zero requests, no row
    changes, `gatePassed` is false and the exit status is 1. Without
    `--yes` the snapshot reports `refusal: 'not_ready'`.
  - Given 20 slice atoms of which 19 are `completed` at the current
    revision and one is `completed` with a parse result of the previous
    shape (no `revision` and no `ipfs` field), left in place because a
    live downstream lease kept `kg-requeue-stale-parse` from resetting it:
    when the slice query runs, then it reports `unparsed = 1` and
    `stale = 1`, with `cid_rows = distinct_cids = 19`. When the slice-mode
    command runs with `--yes` and `--slice-population=19`, and again with
    `--slice-population=20`, then each run is refused with `not_ready`
    before any gateway request, and the exit status is 1. The same holds
    when that node's parse result carries a `revision` one below the
    current value. Once the node has been requeued and re-parsed, the
    slice query reports `unparsed = 0` and `distinct_cids = 20`.
  - Given the same slice fully parsed while a second loop with fetching
    enabled holds live claims on 8 of its rows, then the slice-mode command
    is refused with `live_claim`, attempts nothing and exits 1.
  - Given the slice fully parsed, no other fetcher, 30 due rows whose CIDs
    belong to no slice node, and a gateway that serves 15 of the slice's
    CIDs and times out on the other 5, then the slice query reports
    `unparsed = 0` and `distinct_cids = cid_rows = 20`, which is recorded
    as the original population. A first run resolves 15 of 20 CIDs: its
    report has `resolvedBefore: 0`, `candidateCount: 20`,
    `expectedDue: 20`, `candidatesAttempted: 20`, `resolvedAfter: 15`,
    `coverageMet: false` and `gatePassed: false`, and it exits 0. After
    resetting deferrals with `kg-resolve-ipfs --retry-deferred --yes`, with
    the 15 requeued atoms re-parsed and the gateway now serving the other
    5, a second run with the same bounds and `--slice-population=20`
    attempts the remaining five and passes against the original population
    of 20: its report has `resolvedBefore: 15`, `candidateCount: 5`,
    `expectedDue: 5`, `candidatesAttempted: 5`, `resolvedAfter: 20`,
    `coverageMet: true` and `gatePassed: true`, it exits 0, and the
    gateway received requests for those 5 CIDs only. Once those atoms are
    re-parsed, the slice query reports `resolved_rows = 20`. Unrelated due
    rows affect neither invocation: none of the 30 received a request or
    had a column changed by either slice-mode run, and the slice fields of
    both reports are identical when the 30 rows are absent.
  - Given a third run with the same values, then `candidateCount` is 0, it
    is refused with `no_candidates`, the gateway sees zero requests,
    `gatePassed` is false and the exit status is 1, although
    `resolvedAfter` is 20.
  - Given a fully parsed slice and a pool of two gateways in which the
    first returns a body that does not match one CID and the second
    serves every CID, then every CID is `resolved`, the run exits 0, and
    `gatePassed` is false because the hash-mismatch count is 1.
  - Given shutdown is signalled while candidates are still queued, then
    the released candidates are not counted in `candidatesAttempted` and
    the exit status is 1.
  - Given the slice flags together with `--limit`, `--expect-due` or a
    retry flag, or only one or two of the three, then the command is
    rejected before any read. Given the three flags without `--yes` on a
    ready slice, then the snapshot is printed, the gateway sees zero
    requests and no row changes.
  - Given nodes outside the id range and nodes inside it whose `data` does
    not start with `ipfs://`, then they change no number in the slice
    query or in the slice snapshot.
  - Seed an unrelated completed node whose parse result records pending
    IPFS resolution while its cache row is resolved. A slice invocation
    changes neither its stage states nor its stage results. Concretely:
    the node is outside the slice's id range, all three of its stages are
    `completed`, its parse result has `ipfs.status = 'pending'`, its CID
    is no slice CID and that CID's cache row is `resolved`. When a
    slice-mode invocation runs on a ready slice, resolves at least one
    candidate and runs its requeue steps, then the node's three stage
    statuses, attempts, leases and stage results equal their seeded
    values, the nodes of the resolved candidates are requeued, and
    `requeuedNodes` equals the number of those nodes. When a background
    tick's requeue step then runs, the unrelated node is requeued with
    cascade.
- AC-41 (FR-12, FR-36) Given a dedicated gateway, two public gateways,
  the token `T` and the default header name, each gateway a recording
  mock: when one CID is resolved by the dedicated gateway, a second is
  answered 503 by the dedicated gateway and resolved by a public gateway,
  and a third is answered 404 by all three, then every request the
  dedicated mock received has the header `x-pinata-gateway-token` exactly
  once with the value `T`, the `Accept` header of FR-12 and the URL
  `<base>/ipfs/<cid>?format=raw` with no other query parameter. A public
  gateway in the same pool never receives the header: no request either
  public mock received has it, or contains `T` in its URL, its headers or
  its body. Given the header name `authorization` and the token
  `Bearer T`, then the dedicated mock receives `authorization: Bearer T`.
  Given the dedicated mock answers 301 with a `Location` on a public
  mock, then the redirect is not followed and the public mock receives no
  request for it. Given a public pool entry whose URL equals the dedicated
  gateway's, then requests sent through the public entry carry no token
  header. Given no token, then no request to any mock carries the header,
  whether the header name is set or not. Given no dedicated gateway and
  the default public pool, then no request carries the header. The same
  results hold for the requests `kg-resolve-ipfs --yes` sends.
- AC-42 (FR-37) Given the token set to a sentinel value that exists only
  in the test, a dedicated gateway mock and a logger that captures every
  level: when the worker parses IPFS atoms on a cache hit and on a cache
  miss; runs resolve ticks in which the dedicated gateway answers, in
  turn, 200 with a matching block, 200 with a mismatching block, 200 with
  an oversized body, 401, 404, 429 with `Retry-After`, 503, 301, a
  timeout and a network error, and echoes the request header's value in a
  response header and in the body of its 401; runs the requeue and
  predicate steps; runs `kg-resolve-ipfs` as a dry run, with `--yes`, in
  slice mode and to a partial report; and is shut down; then no persisted
  row, log line, report or API response contains the token. Concretely,
  the sentinel occurs in none of: the captured log entries; the text of
  the metrics endpoint; the health endpoint's response; any printed
  command output; the options `parseAtom` received; the JSON
  serialization of `WorkerConfig`, which contains `[redacted]` instead;
  any row of `kg.nodes` or `kg.ipfs_documents` read back as text; and the
  outputs of both detail-view mappings and the expanded-term mapping of
  the API for the parsed atoms. Given a startup that fails by AC-43 with
  the sentinel as the token, then the error's message and stack do not
  contain it. Given `docker-compose.yml` and `example.env` as committed,
  then neither assigns the token a non-empty value, and the Compose file
  names the token only in the `workers-env` block.
  Exercise the normal raw Content-Type response and a gateway that echoes
  the secret in Content-Type, Retry-After and an error body; verification
  remains functional and no Core log, persisted row, metric, report or API
  response contains the sentinel. Concretely, the dedicated mock's
  answers also include: a 200 with
  `Content-Type: application/vnd.ipld.raw` and a matching block; a 200
  with a matching block whose `Content-Type` is the sentinel; a 200 with
  a mismatching dag-pb block whose `Content-Type` is the sentinel; a 429
  whose `Retry-After` is the sentinel; and a 401 whose body is the
  sentinel. Then both matching blocks are stored as `resolved` and their
  atoms carry the documents' names after the next parse; the mismatching
  block has outcome `no_raw_support` and is not stored; the 429 applies
  the 60 s cooldown of an unparseable `Retry-After` and adds one to that
  host's `retryAfterSeen` in the report; the 401 body is discarded; and
  the search above finds the sentinel in none of the listed outputs. On
  `kg.ipfs_documents.block` the search is a byte search for the
  sentinel's UTF-8 encoding, not a search of the column's hex text.
- AC-43 (FR-18, FR-36) Given `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN` set
  and `WORKERS_PARSE_IPFS_GATEWAY_BASE_URL` unset, when the worker
  configuration is loaded, then a token with no dedicated gateway URL
  fails startup: loading throws, the error names both settings and does
  not contain the token. The same holds with the gateway URL set to an
  empty string. Given the token set to an empty string or to spaces only,
  then the worker starts with no token, with or without a dedicated
  gateway. Given a header name of `bad header`, `x:token`, a name with a
  non-ASCII letter, `accept` or `Host`, then loading fails, with a token
  set or not. Given an empty header name, then the name is
  `x-pinata-gateway-token`. Given a token that contains a line feed, or
  one of 4,097 characters, then loading fails and the error does not
  contain the token. Given `WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT`
  of `0` or `129`, then loading fails; unset, it is 32 and the public cap
  is 8. Given a token, a dedicated gateway URL and
  `WORKERS_IPFS_FETCH_ENABLED=false`, then the worker starts and sends no
  gateway request.
- AC-44 (FR-12, FR-14, FR-15, FR-18) Given the dedicated gateway alone
  (`WORKERS_IPFS_GATEWAYS` empty) at its default settings, 20 requests per
  second and 32 in flight, a mock that answers every request with the
  matching block after an injected latency of 650 ms, and 500 due CIDs:
  when the loop runs under the injected clock, then one claim returns all
  500 rows, every row is `resolved`, and the dedicated gateway sustains at
  least 18 requests per second: the clock advances at most 27.7 s between
  the first claim and the last result write. The mock never has more than
  32 requests in flight and receives at most 220 requests in any 10 s
  window. Given the same run with
  `WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT=8`, then the mock never
  has more than 8 in flight and fewer than 400 rows are resolved when the
  clock reaches 27.7 s. Given 1,500 due CIDs and the default settings,
  then three claims return 500 rows each, a requeue step runs after each,
  and the clock advances at most 83.3 s in total. Given the default public
  pool behind the dedicated gateway, both public mocks also answering
  after 650 ms, and 500 due CIDs, then every row is `resolved` within
  27.7 s and the dedicated mock received at least 18 requests per second
  over the run.
  The batch size and the requeue limit follow the configured rates: 50
  and 200 for the default pool, for one public gateway at 0.1 requests
  per second and for an empty pool; 55 and 220 for two public gateways at
  1.1; 500 and 2,000 for the dedicated gateway alone at 20; 550 and 2,200
  for it ahead of the default public pool; and 1,000 and 4,000 for a
  dedicated gateway at 200 with two public gateways at 50. No claim
  returns more rows than the batch size. Given 600 due rows and a batch
  size of 500, then the first claim returns 500, the second 100, and the
  normal interval follows the second. Given 2,001 eligible nodes at a
  batch size of 500, then one requeue step resets 2,000 of them and the
  next resets 1.

## Verification map

| AC | How it is proven | By whom |
|---|---|---|
| AC-1, AC-2, AC-3, AC-4 | Unit tests in `atom-parser/__tests__` with the package's fixture transport. For the deadline clause of AC-2: a unit test with an injected clock (the test runner's fake timers) and a resolver whose promise the test holds and that never reads `ctx.signal`; the test advances the clock to one millisecond before the deadline and then to it, asserts the pending and settled states, the warning, `resolution` and `ctx.signal.aborted`, then resolves and, in a second case, rejects the held promise and asserts the returned value is unchanged and no unhandled rejection was raised; a third case leaves `ipfsRequestTimeoutMs` unset and advances to 8,000 ms. For the header clause of AC-4: a fixture-transport test that records the request headers each host receives and searches each result's `outcome`, `statusCode` and `reason`, every thrown or returned error and a captured logger for the sentinel. For its echo clause: the same transport answers the raw request with `Content-Type: application/vnd.ipld.raw` and a fixture block, and the test hashes the returned `bytes` against the fixture's CID; it then answers with the sentinel as `Content-Type`, as `Retry-After` and in a 401 body, and the test asserts that `headers` and `bytes` equal what the transport sent, compared as strings and as bytes, and that the diagnostics, errors and log entries hold no sentinel | Packages engineer |
| AC-5, AC-6 | Unit tests in `atom-classification` with a failing transport. For the import clause of AC-5: a test that reads the plugin's source files and asserts that every `@0xintuition/iid` import specifier is the package root, plus the package's own typecheck and build against `iid@0.1.1` | Packages engineer |
| AC-7 | `bun run guard:supply-chain` and a lockfile assertion in `tests/atom-runtime-packages.test.ts`, which also asserts the unchanged `@0xintuition/iid@0.1.1` resolution and coherent FR-5 target graph | Workers engineer |
| AC-8 | Capturing-fake action tests; a database test that skips without `DATABASE_KG_URL`; `git diff` on `drizzle/` | Database engineer; reviewer |
| AC-9 | Worker unit tests with a fake database and a mock gateway, including the captured `parseAtom` options; `tests/ipfs-gateway-secrecy.test.ts`, which feeds the worker's persisted parse result through both `exposeAtomDetailView` mappings and searches the serialized output for the synthetic credential and the configured URL; two worker unit tests for the seeded legacy atoms (no cache row; verified non-JSON block), each asserting the preserved `data_resolved`, the recorded `ipfs.status` and the result of the attestation rule | Workers engineer; API engineer reviews the mapping case |
| AC-10, AC-11, AC-12 | Worker unit tests with a fake database and a mock gateway. For the skip clause of AC-11: the uncached atom is run through classification and enrichment with a recording transport that fails every request, and the test asserts classification `completed`, enrichment `skipped`, zero requests during the enrichment stage and zero stored artifacts. For the deadline clause of AC-10: a parse worker test with a fake database whose cache read returns a promise the test holds, an injected clock and a small configured `ipfsRequestTimeoutMs`; it advances the clock to the deadline, asserts the claim took the worker's database-error path and that the fake recorded no completion and no write to `kg.ipfs_documents`, then settles the held read with a mismatching `resolved` row and asserts that still no write was recorded | Workers engineer |
| AC-13 | Command tests in `services/workers/src/kg/commands`. For the lease clause: a Postgres command test, skipped without `DATABASE_KG_URL`, that seeds the leased old-shape node beside two other stale nodes, runs the command with an injected wait, records every call to `requeueNodeProcessingStage` with its `force` argument, and between two retry rounds either moves the stage's lease expiry into the past, completes the classification claim, or requeues the node from a second connection, one test per case; a shutdown test that signals while the node is still leased and reruns with the printed `resumeCursor`. For the scan clause: a Postgres command test, skipped without `DATABASE_KG_URL`, that seeds the 12 nodes, runs the slice pages and a parse of what they requeued, then pages each new scan to an empty selection, reads the ids each page selected and the final dry run, and runs the contrast invocation with the slice cursor as a dry run. For the recovery clause: a Postgres test, skipped without `DATABASE_KG_URL`, that seeds the failed node and the skipped node at the configured maximum attempts with null parse results and no cache rows, beside the three failed nodes that must not be selected; runs a parse worker and the resolve loop against a mock gateway before any command and reads the two nodes back unchanged; runs the dry run and pages the full scan with `--yes`, recording the ids each page selected and every `force` argument; runs the workers again and reads the cache rows, `ipfs.status`, `data_resolved.name` and `search_text`; and runs the final dry run. A second case makes the parse of one reset node fail again and reads the next page of the same scan and a later dry run | Workers engineer |
| AC-14 | Pure unit tests over fixture blocks; a resolver unit test with a mock fetcher and a small configured maximum N, serving matching blocks of N, N+1 and N+2 bytes | Workers engineer |
| AC-15, AC-16, AC-17 | Resolver unit tests with a mock fetcher and a fake clock, one test per bullet of AC-17. The outage bullet: under an injected clock, assert each row's next retry deadline is no later than recovery plus six hours, then drain a finite backlog at the configured rate and assert eventual resolution without unavailable rows. The large-error-body bullet: a small configured maximum N and a mock fetcher that returns what FR-3 specifies for an over-cap body (outcome `oversized` with the status and `Retry-After` preserved), nine attempts per status. The two-gateway clause of AC-16: 50 distinct due CIDs, two mock gateways at 1 request per second that answer at once with matching blocks, and a recorded request log; the test asserts that each gateway received at least one request, that every row is `resolved`, and that the injected clock advanced at most 26 s during the resolve step. The schedule bullet of AC-17: one row, two mock gateways that answer 503 at once, a circuit threshold above thirteen and a fake clock advanced from one `next_attempt_at` to the next through 24 hours; the test compares the recorded start time of every attempt with the thirteen listed times, reads the fourteenth `next_attempt_at`, and counts the requests each gateway received. It repeats the run with 429 and `Retry-After: 120`, and with the default circuit threshold, and asserts that no attempt starts before its listed time and that there are at most thirteen | Workers engineer |
| AC-18 | Worker integration tests against Postgres, skipped without `DATABASE_KG_URL`, with an injected clock for the resolver and the cache actions; the parse claims in the same run use the stage actions' own clock (see "Clocks and concurrency") | Workers engineer |
| AC-19 | Postgres integration tests with two loop instances, one command instance and an injected clock: the ten-minute run, the abandoned owner, the stale completion and the shutdown case, which reads the claim columns after exit and asserts that no row has an unexpired claim with the stopped process's token. The same ownership tests carry the expired-before-shutdown case: the injected clock is advanced past one claimed row's `claim_expires_at` while the owner's renewal is held back and no other owner runs, shutdown is signalled, and the test asserts that the process exits, that every column of that row equals its value before the signal, expired token included, and that a second owner's claim call then returns the row at once | Workers engineer |
| AC-20 | Postgres integration tests; the two interleavings use two connections, with the second statement issued while the first transaction is open. The backlog case runs the loop against Postgres with 120 due rows, a mock gateway and a recorded order of events (claim, result writes, requeue, predicate step). The shared-CID case seeds 401 nodes on one resolved CID in the same run and reads the number of nodes each requeue step reset from that record | Database engineer; workers engineer for the backlog and shared-CID cases |
| AC-21 | Command tests in `services/workers/src/kg/commands` with a mock gateway and an injected clock. The `--retry-deferred` case seeds a pending row with deferrals > 0 and no live claim, a pending row with deferrals > 0 under a live claim, a pending row with zero deferrals and a future counted-attempt deadline, and one `resolved` and one `unavailable` row, and compares every column of every row before and after the command. The 429 case, the stop-reason cases and the forecast case run against Postgres, skipped without `DATABASE_KG_URL`; the 429 case records every gateway request and claim call and reads the claim columns after exit | Workers engineer |
| AC-22 | Config tests; one manual start with the network disabled. For the `WORKERS_PARSE_REMOTE_FETCH=false` clause: a parse worker test with a fake database, a seeded `resolved` cache row, a mock gateway and a recording transport, which captures the options `parseAtom` received for the IPFS atom and for the URL atom and counts requests during parse; a Postgres integration test, skipped without `DATABASE_KG_URL`, that runs parse, one resolve tick and the requeue step for the uncached atom and reads its second parse. For the both-settings clause: the same parse worker test with both settings `false`, which runs the parse loop and one tick of the IPFS resolve loop and asserts zero requests on the gateway mock and zero requests from the parse loop on the recording transport; it starts no classification or enrichment worker and asserts nothing about those stages. A read of `docs/configuration.md` for the FR-30 statement, and a search of the documents this change edits for wording that promises a node off the network | Workers engineer; reviewer for the manual start and the documentation |
| AC-23 | Unit tests in `services/workers/src/core` over the corpus. For the nested clause: a unit test over the synthetic nested-junk fixture that asserts the three top-level keys are absent and deep-compares the nested object and the nested array with the input's | Workers engineer |
| AC-25 | Unit tests in `services/workers/src/core` over the corpus for the normalized promotion. For the enrichment-only clause: a unit test of the enrichment completion's promoted fields over literal parse results (previous shape; `ipfs.status = 'pending'`; a source other than `resolved_ipfs`; verified), and an enrichment worker test with a fake database and a successful mock provider that seeds the old-shape node, claims enrichment alone, captures the completion and compares the stored promoted fields and the attestation rule before and after. The verified half runs parse against a seeded `resolved` cache row first. For the identity-plan clause: a unit test that calls `buildEnrichmentCompletionPromotedFields` with a plan of a non-IPFS parse kind that has an identity and no structured document, plus one successful provider artifact, and compares the result with a literal snapshot recorded from the commit before L4. For the deployment-unit clause: a parse worker test on the head of the L4 and L5 integration branch, with a fake database, the dedicated gateway setting pointed at a recording mock that would answer 200 with the unchecked document, and marker values in the stored promoted fields; it runs the cache miss and then the parse from a seeded `resolved` row, and asserts the request count, the captured `parseAtom` options, the completion and the stored fields. It must pass before the integration branch merges. The history clause: the reviewer of that merge runs `git log --first-parent --diff-filter=A` for the two files on `main` and reads `WorkerConfig` at the commit found | Workers engineer; reviewer for the history check |
| AC-26 | Unit tests in `services/workers/src/core` over the corpus for the selector; planner unit tests for both planners on the handoff fixtures; a handoff test colocated in `services/workers/src/core` that passes each classified input to the worker's enrichment runtime with the configured preset and a recording transport that fails every request | Workers engineer |
| AC-24 | Parity suite `tests/conformance/legacy-schema-org-parity.test.ts` | Workers engineer |
| AC-27, AC-28, AC-29, AC-30, AC-31 | Conformance suite `tests/conformance/legacy-schema-org.test.ts`, offline. For AC-31 the expected classified inputs are literal snapshots recorded from the commit before L8. For AC-28 the suite runs the worker functions of the three stages with mocked transports and reads the three stage statuses (parse `completed`, classification `completed`, enrichment `skipped`), the captured `parseAtom` options, the enrichment plan, the stored artifact count (zero), `data_resolved` after the enrichment stage and the requests the mocks recorded (zero). It makes no claim about requests outside those mocks | Workers engineer |
| AC-32 | Action tests with a fake database, a Postgres integration test, and a guard test on baseline slugs. For the column clause: the Postgres test reads every column of every `kg.predicates` row before and after the tick and compares them row by row, and the capturing-fake test asserts that the update's `SET` list is exactly `label`, `slug` and `updated_at` | Database engineer |
| AC-33 | Tests in `services/api/src/atom-view.test.ts` over fixed row fixtures, the unmodified existing flag-off tests, and an OpenAPI lint | API engineer |
| AC-34 | Metrics unit test | Workers engineer |
| AC-35 | Manual run of the three windows against the public RPC and gateways; a read of the runbook's mainnet section for the keyed-gateway recommendation, the recorded measurements, the key-scope sentence, the rule that the key goes in the token setting and not in the URL, the two dedicated-gateway estimates and the rate rule. For the bounded-window clause: a manual run on window B, indexed with `KEEP_SMOKE_STACK=1` on the commit before the L4 and L5 integration merge and then upgraded, in which the reviewer keeps the output of both requeue pages, the slice query, the slice report and both statements of the manifest query, and attaches them to the L11 review | Reviewer |
| AC-36 | The manifest query and the other runbook queries at the first mainnet backfill, outside this run | Node operator |
| AC-37 | `tests/compose-env.test.ts`, which renders Compose without starting a container and compares the parsed feature settings against the baseline environment; run in the CI step "Validate compose config" with `REQUIRE_DOCKER_COMPOSE=1`, and skipped locally with a logged reason when the `docker compose` CLI is absent. The token, header-name and dedicated-cap cases set those variables for the render; the `example.env` case renders with `--env-file example.env`; the test reads the rendered `api` environment for the absent token key and searches its own captured output for the test token | Workers engineer; API engineer for the API case |
| AC-38 | Offline manifest test in the conformance suite; a database test of the manifest query that skips without `DATABASE_KG_URL` and seeds the CID-in-search-text member and the 99-of-100 case | Workers engineer |
| AC-39 | Fixed-row rollback check: a Postgres test in `packages/database-kg/src/actions` that skips without `DATABASE_KG_URL`, plus the same case on the capturing fake; a read of the runbook's rollback section against this spec | Database engineer; reviewer |
| AC-40 | Command tests against Postgres with a mock gateway, a held parse stage and a second loop instance, skipped without `DATABASE_KG_URL`, one test per bullet; the two-run case runs the command twice against one database with 30 unrelated due rows and a recorded list of requested CIDs; a database test of the slice query and the slice snapshot on a seeded range, which includes the failed-parse seed (15 `failed`, 5 `completed`) and the old-revision seed (one `completed` node with a previous-shape parse result, then with `revision` one below the current value) and asserts that the two statements report the same `unparsed`; the two refusal bullets run the command against those seeds with each `--slice-population` value and a mock gateway that records requests; the unrelated-node bullet seeds the completed node beside a ready slice, reads its stage columns and stage results before and after the slice-mode run, and then runs one background tick with fetching disabled | Workers engineer |
| AC-41 | Resolver unit tests with three recording mock fetchers and a fake clock, one test per clause, each asserting on the headers and URL of every recorded request per host; a command test in `services/workers/src/kg/commands` for the `kg-resolve-ipfs --yes` clause. The transport half, that a header given to `fetchRemoteBytes` reaches only the requested URL, is the header clause of AC-4 | Workers engineer; packages engineer for the transport half |
| AC-42 | `tests/ipfs-gateway-secrecy.test.ts`, extended with the token sentinel: it runs the parse worker, the resolve loop and `kg-resolve-ipfs` against a dedicated-gateway mock that plays the listed answers and echoes the header in `x-echo`, in `Content-Type`, in `Retry-After` and in an error body, with a capturing logger, and searches every listed output for the sentinel. It also asserts that verification still works: the two matching blocks are `resolved` and their atoms named, the mismatching block is `no_raw_support`, and the 429 with the sentinel as `Retry-After` gives a 60 s cooldown and a `retryAfterSeen` of one. The rows of `kg.nodes` and `kg.ipfs_documents` are read back from Postgres as text, and `block` also as bytes for a byte search, a part skipped without `DATABASE_KG_URL`; the same search runs over the fake database's recorded writes when it is unset. A config unit test covers the startup error. A file check reads the committed `docker-compose.yml` and `example.env` | Workers engineer; API engineer reviews the mapping case |
| AC-43 | Config tests in `services/workers/src/shared` over literal environments, one per clause, each asserting the thrown error's text or the parsed value; the fetch-disabled clause runs one loop tick against a recording mock | Workers engineer |
| AC-44 | Loop tests with an injected clock, a fake database for the cache actions and a mock fetcher that answers each request 650 ms after it arrives and records its in-flight count and request times: the single-batch run, the cap-of-8 contrast, the three-batch run and the mixed-pool run. A pure unit test of the batch-size and requeue-limit calculation over the listed pools. A Postgres test, skipped without `DATABASE_KG_URL`, for the 600-row claim sequence and the 2,001-node requeue case | Workers engineer |

### Test plan

**Fixture corpus**, committed under `tests/fixtures/legacy-mainnet/`. Each
entry holds the atom id, the on-chain `data`, the CID, the raw block in
base64, the legacy indexer's `type`, `name`, `description`, `url` and
`image` as returned by its public GraphQL, and the collection date. Every
block is hash-checked when collected. At least 150 entries:

| Stratum | Minimum |
|---|---|
| Clean six-key `Thing` (`@context`, `@type`, `name`, `description`, `image`, `url`), random | 60 |
| `Thing` with `""`, `"null"` or untrimmed fields | 25 |
| `ipfs://` image; `data:` image | 5; 1 |
| `Person`; `Organization`; `Movie` | 4; 2; 1 |
| CIDv0 dag-pb (`Qm…`); CIDv1 dag-pb (`bafy…`) | 10; 1 |
| Padded or stray keys; extra domain keys | 2; 2 |
| The IPFS predicate atoms `has type`, `same as`, `has trust assessment`, `provided by`, `has trust provider`, `implement` | 6 |
| Inline schema.org JSON-LD atoms; untyped inline JSON | 5; 2 |
| An `ipfs://` atom whose body is not JSON; malformed `ipfs://` URIs | 1; 2 |
| `caip10:` in `eip155`; in `bip122` | 3; 2 |
| The six `https://schema.org/<term>` atoms (`keywords`, `FollowAction`, `Thing`, `Person`, `Organization`, `skills`) | 6 |
| Synthetic: flipped-byte block, dag-pb with links, CID with a path | 3 |
| Synthetic targets: schema.org documents with `contentUrl`, `downloadUrl` and `sameAs`; with `contentUrl` and `downloadUrl` only; a document without a schema.org context that has `contentUrl` | 3 |
| Synthetic handoff: an IPFS schema.org document whose only link is a vocabulary `url`; one whose only link is a vocabulary `sameAs`; a URL atom whose JSON response is a schema.org document with only an `image`; a document with a vocabulary `url` and three `sameAs` entries | 4 |
| Synthetic nested junk: a schema.org document with `""`, a padded `"null"` and JSON `null` at the top level, and `""`, `"null"`, `"undefined"` and JSON `null` inside a nested object and a nested array | 1 |

**Parity mapping.** A legacy value is compared after trimming and after
mapping `""`, `"null"` and `"undefined"` to absent, because the legacy
indexer stores a missing field as `""` and does not trim. A legacy `image`
that rule 5 removes is also mapped to absent, because Core drops it on
purpose: on 2026-12-14, 255 of 145,791 legacy-resolved `Thing` images were
relative paths or other values rule 5 rejects, and the collected corpus
drew some of them. A Core value is the normalized document's field, or
absent.

**Suites.** Unit tests are colocated in `services/workers/src/core`,
`src/kg` and `packages/database-kg/src/actions`. The two conformance files
and `tests/ipfs-gateway-secrecy.test.ts` are added to the root
`test:conformance` list. All of them run offline with a mock gateway.
Database tests skip when `DATABASE_KG_URL` is unset.

**Gateway secrecy.** The AC-9 cases configure the dedicated gateway as
`https://user:s3cr3t-token@gateway.example/key/s3cr3t-token`, a value that
exists only in the test. The assertions search the JSON serialization of
the options `parseAtom` received, the compact parse result, the promoted
fields and both detail-view outputs for `s3cr3t-token` and for
`gateway.example/key`, and expect no match. They cover a cache hit, a
cache miss and `WORKERS_PARSE_REMOTE_FETCH=false`. A bare host may appear
only in `kg.ipfs_documents.source_gateway`, logs and metric labels.

**Gateway token.** The same file carries the redaction cases for the
dedicated gateway token (AC-42). The token is a sentinel such as
`tok-SENTINEL-7d1f`, a value that exists only in the test, set through
`WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN` beside a dedicated gateway URL with
no credential in it. The dedicated-gateway mock plays the ten answers of
AC-42 in turn and copies the request header's value into a response
header named `x-echo` and into the body of its 401, which models a gateway
that reflects what it was sent. It then plays the five echo answers of
AC-42, which put the value where Core does read: in `Content-Type` on a
matching block and on a mismatching dag-pb block, in `Retry-After` on a
429 and in a 401 body, beside one ordinary raw response. Those cases
assert both sides: the sentinel reaches no output, and the resolver still
verifies and stores the matching blocks, so a resolver that passed the
test by dropping response headers or bodies would fail it. The logger
captures every level. The
search is a plain substring search for the sentinel over each output
listed in AC-42, and a byte search over stored blocks, and it expects no
match anywhere; it also expects the
dedicated mock to have received the sentinel on every request, so a test
that never sent the token cannot pass. AC-41's tests are separate: they
assert where the header goes, and AC-42 asserts where its value does not
appear.

**Dedicated throughput.** The AC-44 loop tests give the mock a fixed
latency of 650 ms on the injected clock, the lower end of the latency
measured on 2026-11-25, and let the fake database answer at once, so the
requeue and predicate steps take no injected time and the clock measures
dispatch and latency only. The expected times are arithmetic. One batch
of 500 at 20 requests per second with a bucket of 20: 20 requests leave
at once, 480 more over 24.0 s, and the last answer arrives 0.65 s later,
24.65 s in all. Three batches take 74.65 s, because the bucket refills
while each batch waits for its last answer. With a cap of 8 in flight the
gateway completes 8 requests every 0.65 s, 336 by 27.7 s. The bounds in
AC-44 are the 18 requests per second the owner set, 500 ÷ 18 and
1,500 ÷ 18, not the expected times.

**Batch size in earlier criteria.** Every criterion written before
revision 10 that states a batch of 50 or a requeue step of 200 (AC-16,
AC-19, AC-20, AC-21, AC-40) runs with a pool whose configured rates sum
to at most 2 requests per second, so the batch size of FR-14 is 50 and
the requeue limit of FR-15 is 200 in those tests. Where a criterion does
not name its rates, the test uses public gateways at the default rate and
no dedicated gateway.

**Provider handoff.** The AC-26 handoff test builds each plan with the
real planners and passes the result of `buildClassifiedInputFromPlan` to
the enrichment runtime that `createCoreProcessingRuntime` returns, with the
configured provider preset. Its transport records every request and fails
it. The test asserts on the classified input's three URL fields and on the
recorded hosts, so it fails if a provider finds a URL through a field this
spec does not strip. For the URL atom, the parse result is a literal with
`kind: 'url'`, a remote final URL, a canonical id and a schema.org
structured document of source `resolved_url`.

**Foreground stop.** The 429 case of AC-21 uses one gateway at the default
rate, a mock that answers its first request with 429 and
`Retry-After: 120` and would answer 200 afterwards, and an injected clock
the test never advances past the cooldown. It asserts the exit status, one
recorded request, the report counts and that no row has a live claim
owned by the invocation.

**Forecast.** The forecast case of AC-21 seeds the nodes listed there,
leaves the 40 outside nodes with the parse result of the previous version,
and injects the clock so that `elapsedMs` is a known value. It asserts
`estimatedRemainingCids` in the dry run and in the report, and the
forecast to two decimals.

**Rollback check.** The AC-39 test seeds the two fixed rows, calls
`requeueNodeProcessingStage` with cascade, claims parse, and calls
`completeNodeProcessingStage` with literal completions recorded from the
commit before L4: for the IPFS atom, the previous compact parse result
with no structured document and its CID search text; for the term atom,
the previous URL parse result with no structured document. It asserts the
retained values column by column. The test exists to show what stays, not
to make it go away.

**Slice gate.** The AC-40 tests hold the parse stage with a lease on 15 of
20 requeued nodes to model delayed parsing, and run a second loop instance
with fetching enabled to model a background resolver. They assert the exit
status, the gateway's request count and the report fields. The retry case
uses one mock gateway that times out on 5 chosen CIDs during the first run
and serves them during the second, 30 due rows for CIDs outside the slice,
and a parse worker that re-parses the requeued atoms between the two runs.
It records every CID the gateway is asked for, and repeats both runs
without the 30 rows to compare the slice fields of the reports. The
unrelated-node case seeds one completed node outside the id range whose
parse result records `ipfs.status = 'pending'` and whose CID has a
`resolved` cache row, snapshots its stage statuses, attempts, leases and
the three stage results, runs a slice-mode invocation that resolves at
least one candidate, and compares the snapshot column by column. It then
runs one background tick with fetching disabled and asserts that the node
is requeued, which shows that only the foreground step is filtered.

The two readiness cases seed the node rows directly. The failed-parse case
gives 15 of 20 slice nodes `parse_status = 'failed'` with a stored error
and no parse result, and the other 5 a current-revision parse result and a
`pending` cache row. The old-revision case gives 19 nodes a
current-revision parse result and a cache row, and one node a `completed`
parse with a literal parse result recorded from the commit before L4,
which has no `revision` and no `ipfs` field; a second variant sets that
node's `revision` to one below the constant. Each case runs the slice
query, the dry run and the command with `--yes` under both population
values, and asserts the refusal, a gateway request count of zero and that
no row of `kg.nodes` or `kg.ipfs_documents` changed.

**Stale requeue retry.** The lease clause of AC-13 runs against Postgres,
because the refusal comes from the lease check inside
`requeueNodeProcessingStage`. The test injects the command's wait, so a
retry round starts when the test releases it, and wraps the action to
record each call and its `force` argument. Between the first pass and a
later round it ends the lease in one of three ways, one test each: it
writes a past time into the classification stage's lease-expiry column;
it completes the classification claim with its run id; or it requeues the
node from a second connection. It asserts the node's stage columns after
the first pass (unchanged) and after the round that resets it, the
report's counts and cursors, and the exit status. The shutdown test
signals while the lease is still live and asserts exit status 1, the
resume cursor, an unchanged node and that a rerun with the cursor selects
the node.

**Parse switch.** The appended clause of AC-22 sets
`WORKERS_PARSE_REMOTE_FETCH=false` in the configuration the parse worker
is built from. Its unit test wraps `parseAtom` to capture the options per
atom and serves gateway and other HTTP requests from two separate
recording mocks, so a request of either class during parse is visible. Its
Postgres test runs one parse, one resolve tick against a mock gateway that
serves the block, one requeue step and a second parse for the uncached
atom. A third run sets `WORKERS_IPFS_FETCH_ENABLED=false` as well, runs
the parse loop and one tick of the IPFS resolve loop, and asserts that
both mocks saw no request from the parse and IPFS resolve loops. That is
the whole of the assertion. The run starts no classification worker and
no enrichment worker, so it says nothing about the requests those stages
make; they are not governed by either switch (see "Egress outside the
parse worker" under "What exists today").

**Resolver deadline.** The deadline clause of AC-2 runs in the parser
package with the test runner's fake timers. The resolver returns a
promise the test controls and never reads `ctx.signal`, which models a
callback that ignores cancellation. The Core clause of AC-10 uses the
same shape one level up: the fake database's cache read is a held
promise, the clock is injected, and the test asserts on what the worker
wrote, which is nothing, and on the error path the claim took. Neither
test waits in real time.

**Deployment unit.** The appended clause of AC-25 runs on the head of the
integration branch that carries L4 and L5, before that branch merges. Its
mock gateway is configured through `WORKERS_PARSE_IPFS_GATEWAY_BASE_URL`
and answers every request with status 200 and a schema.org document that
matches no CID, so a parse that still used the parser's own gateway fetch
would promote `"Unchecked"` and fail the test. The stored promoted fields
hold marker values, so any write is visible. The history check is a
reviewer step on `main` after the merge.

**Scans.** The scan clause of AC-13 seeds 12 stale nodes with fixed ids
and parse results of the previous shape, runs the slice pages with
`--limit=6` and lets a parse worker re-parse what they requeued. It then
pages the two new scans with `--limit=2`, so each scan takes several
pages, and records the ids every page selected. The contrast invocation
is a dry run and writes nothing.

**Failed-parse recovery.** The recovery clause of AC-13 runs against
Postgres with a parse worker, the resolve loop and a mock gateway that
serves the two fixture blocks. It seeds the node rows directly:
`parse_status` `failed` (and, for the second node, `skipped`),
`parse_attempts` equal to the configured `WORKERS_MAX_ATTEMPTS`, a stored
error with `retriable: false`, a null `parse_result` and no row in
`kg.ipfs_documents`. The first phase runs the workers with no command and
shows that nothing recovers the nodes, which is the state the criterion
exists for. The second phase runs only `kg-requeue-stale-parse`. The
third runs the workers again until the queue is empty and reads the
promoted fields. The three nodes that must stay unselected (a malformed
`ipfs://` URI, a reference with a path, a URL atom, each `failed`) are
read back unchanged after the scan. The fails-again case injects a parse
error for one node after its reset, so its parse reaches the maximum
attempts a second time.

**Retry schedule.** The schedule bullet of AC-17 is arithmetic on FR-13:
the delay after the n-th consecutive deferral is
`min(6 h, 30 s × 2^(n − 1))`, which is 30, 60, 120, 240, 480, 960, 1,920,
3,840, 7,680 and 15,360 seconds for the first ten deferrals and 21,600
seconds from the eleventh. With instant answers the attempts therefore
start at the cumulative sums the criterion lists. The test uses a circuit
threshold above thirteen so that every attempt sends a request to both
gateways; the two contrast runs show that a cooldown or an open circuit
moves an attempt later and never earlier.

**Predicate columns.** The appended clause of AC-32 selects every column
of `kg.predicates` ordered by id before and after one predicate step and
compares the two results row by row. `updated_at` is compared for equality
on the rows that must not change and for being at or after the step's
start on the refined row.

**Outage recovery.** The outage bullet of AC-17 fails every gateway for a
simulated 48 hours and then lets them answer. At the moment of recovery it
reads every pending row and asserts `next_attempt_at <= recovery + 6 h`
and `attempts = 0`. It then advances the clock in steps while the resolver
runs at the configured rate over a fixed backlog, until no row is
`pending`, and asserts that every row is `resolved`, that none was ever
`unavailable` and that no operator command ran. It asserts no deadline for
the drain itself: that time is the backlog divided by the request
capacity.

**Large error bodies.** The last bullet of AC-17 configures a maximum of N
bytes and serves N+2-byte bodies with status 429, 503 and 404 in turn. It
advances the injected clock past each backoff, cooldown and circuit reset
until the gateways have been asked on nine separate attempts, and asserts
the outcome code per gateway request, the row's `attempts`, `deferrals`
and `status`, and the cooldown after each 429. The matching transport
behavior is proven upstream by AC-4.

**Enrichment-only promotion.** The appended clause of AC-25 seeds a node
whose parse result is a literal recorded from the commit before L4 for an
IPFS atom parsed with a dedicated gateway: kind `ipfs`, no `ipfs` field,
and a structured document whose `name` has surrounding whitespace. The
stored `data_resolved` and `search_text` are set to marker values, so any
write to either is visible. The mock provider succeeds, so the test
exercises a completion that would otherwise promote.

**Clocks and concurrency.** The resolver, the loop and the new IPFS cache
actions take the current time from their caller, so the retry schedule,
claim expiry and the long-outage cases run under an injected clock without
waiting. The existing processing-stage actions do not: they read the clock
themselves and keep that interface (FR-31). A test that involves one of
them, such as the lease cases of AC-13 and AC-20 and the parse claims of
AC-18, controls that clock separately. It seeds or updates the stage's
lease-expiry column to a time before or after the real current time, or
overrides the test runner's system time, and it never passes `now` to a
stage action. The injected clock of such a test moves the resolver and
the cache actions only. The ownership tests (AC-19) and the requeue
interleavings (AC-20) run against Postgres with separate connections,
because row locks and `SKIP LOCKED` cannot be proven with a fake database.
The expired-before-shutdown case of AC-19 is one of those ownership
tests. It holds back the owner's renewal for one row, as a stalled
process would, advances the injected clock past that row's
`claim_expires_at`, and signals shutdown before any other owner runs. The
guarded release then matches no row, so the test expects the row
byte-identical, with its expired token, and expects a second owner's
claim to take it at once.

**Rendered Compose.** `tests/compose-env.test.ts` runs
`docker compose config --format json` once per case in AC-37, with and
without `docker-compose.published.yml`, and feeds the rendered
`environment` of `workers-parse` and `api` to `loadWorkerConfig` and the
API configuration loader. Compare only the parsed settings controlled by
FR-18, the dedicated gateway setting and `API_IPFS_GATEWAY_BASE_URL`.
Compare the rendered environment against a baseline that omits those
settings but has the same non-feature configuration, including a synthetic
`DATABASE_KG_URL` and a fixed `WORKERS_ID`. The selected settings must
equal their code defaults; all override cases use the same baseline. The
test builds the baseline from the rendered environment of the no-override
case by deleting the twelve feature keys, sets
`DATABASE_KG_URL=postgresql://compose-env-test.invalid/kg` and
`WORKERS_ID=compose-env-test` in both environments, and opens no database
connection. It starts no container and opens no browser. CI sets
`REQUIRE_DOCKER_COMPOSE=1`, under which a missing CLI is a failure rather
than a skip. The token cases set `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN`
to a test value for the render, compare the parsed token with that value
in memory, and report a failure by setting name only. The test never
prints a rendered environment, so the test value, and any real key in
the environment of whoever runs it, stays out of the test's output.

**Reference manifest.** Retain a public reference manifest of the 146,836
legacy-resolved atom IDs, with collection date and chain snapshot, separate
from the document fixture sample. The AC-36 query joins that manifest to
local nodes and reports named members, missing members and percentage;
atoms outside the manifest do not count toward the numerator. It also
reports `named_without_cid` and `meets_goal`, and the release measurement
is `meets_goal`, not `named_pct`. The manifest
is collected by paging the public legacy GraphQL for `ipfs://` atoms with
status `Resolved` created at or before the snapshot block. If the
2026-11-24 population cannot be reproduced exactly at collection time, the
manifest's own `count` replaces 146,836 as the denominator and
`manifest.json` records the snapshot that produced it.

**Mainnet smoke windows**, manual, with
`INTUITION_RPC_URL=https://rpc.intuition.systems/http`, `CHAIN_ID=1155` and
`MULTIVAULT_CONTRACT_ADDRESS=0x6E35cF57A41fA15eA0EaE9C33e751b01A784Fe7e`:

| Window | Blocks | Atoms | Contents |
|---|---|---|---|
| A, 2025-11-01 | 1,325 to 1,325 | 90 | 36 `ipfs://` atoms, 11 `caip10:` atoms (5 `eip155`), no triples |
| B | 4,988,100 to 4,988,200 | 61 | All `ipfs://`; 52 triples; `has type` created at 4,988,130 and used by 7 triples |
| C, 2026-09-10 | 7,909,683 to 7,909,700 | 24 | All `ipfs://`; 56 triples whose predicates were created earlier |

**Bounded window.** The bounded-window clause of AC-35 needs atoms that
are stale, and a window indexed on the head is not: its atoms parse at the
current revision and `kg-requeue-stale-parse` selects none of them. The
reviewer therefore indexes window B with `KEEP_SMOKE_STACK=1` on the
commit before the L4 and L5 integration merge, where
`scripts/smoke-index.sh` already takes the window's bounds through
`MULTIVAULT_START_BLOCK` and `MULTIVAULT_END_BLOCK`, waits until its 61 atoms
have completed parse there, and upgrades the kept stack to the head. From
that point the run is the runbook's steps 1 to 7 with the bounded-window
variant of step 3: one non-empty page, whose `nextCursor` is the slice's
upper bound, and one empty page that confirms the scan has ended. The
population is whatever `distinct_cids` step 4 reports. It is at most 61,
and with fewer than 100 CIDs the 99% rule passes only when every one
resolves. The manifest query is run for its diagnostics: a window holds
61 of the manifest's members at most, so `absent` is large and
`meets_goal` is false, and that is the expected reading.

## Edge cases

| Case | Decided behavior | Reason |
|---|---|---|
| Cache hit | Parse promotes the document; zero requests | Content-addressed and already verified |
| 429 from a gateway | Gateway cools down; next gateway is tried; the attempt is deferred if nothing resolves it. Code `rate_limited`, never counted | Rate limits are not evidence about the document |
| 5xx, timeout or network error | Circuit failure for that gateway; next gateway. Code `gateway_error`, never counted: the attempt is deferred with a backoff from 30 s to 6 h | A gateway failure is not evidence about the document |
| Whole pool down for longer than the eight-attempt schedule | No claim while no gateway is usable; each circuit probe defers one row; no row becomes `unavailable`. Every deferred valid CID becomes due within six hours of recovery; completion additionally depends on the configured request capacity and queue backlog. Once gateways remain healthy, all valid CIDs eventually resolve without an operator command | An outage must never park a valid document. The six-hour cap bounds retry scheduling, not the time to drain a backlog |
| 429, 5xx or another error status with a body over the cap, for example a large error page during an outage | Classified by its status before its size: 429 is `rate_limited` with its cooldown, any other non-200 status is `gateway_error`. Never `oversized`, never counted, never hashed or stored | Only a 200 body says anything about the document's size; an error page must not spend the CID's eight attempts |
| 404 or 410 with a body over the cap | `not_found`, by status. Counted only when every gateway gave a CID-specific answer, as any 404 is | Same rule: status first |
| 404 from every gateway | Counted for 8 attempts over about 10.6 hours, then `unavailable` with `not_found` | Content can be pinned later, but not waited on forever |
| 404 from one gateway while another is skipped, rate limited or failing | Deferred, not counted | Only an answer from the whole pool settles a CID; the failing gateway may hold the document |
| A CID that no default gateway holds | Both default gateways hang instead of answering 404, so the attempt is deferred. The atom stays `pending`. The row gets up to thirteen attempts in its first 24 hours and at most four a day once its backoff reaches the six-hour cap, after about 8.5 hours of deferrals, and it is claimed after every row that was never deferred | Indistinguishable from an outage; see open questions |
| Hash mismatch | Never stored or promoted; circuit failure for that gateway; next gateway. Code `hash_mismatch`; counted only when every gateway gave a CID-specific answer | A bad gateway must not be able to settle a CID |
| 200 with a body over the cap | Reading stops one byte past `WORKERS_IPFS_MAX_DOCUMENT_BYTES`. Code `oversized`, decided before any hash check; counted only when every gateway gave a CID-specific answer | A truncated read cannot be verified |
| Block of exactly the maximum, one byte more, or two bytes more, each matching its CID and served with status 200 | N bytes: hashed and accepted. N+1 bytes: read in full, `oversized` by length, never hashed or stored. N+2 bytes: the transport stops at N+1, `oversized` | The extra byte the transport may read is an overflow sentinel, not extra capacity |
| No gateway returns the raw block for a dag-pb CID | Counted; the eighth attempt is `unavailable` with `no_raw_support` | The pool cannot serve a verifiable block; a dedicated gateway and `--retry-unavailable` recover it |
| Verified block that is not JSON | Row is `resolved`; the atom has no structured document and keeps CID search text | It is a valid atom that points at a file |
| Verified JSON that is not an object or has no schema.org context | Existing behavior; not normalized; existing target selection | Untyped blobs are out of scope |
| Malformed `ipfs://` URI | Parses as plain text, `raw_type = 'string'`, no failure | The parser already does this |
| CID with a path, non-sha2-256 hash or other codec | `rejected` at parse with a reason; never fetched | Cannot be verified by this design; zero such atoms today |
| dag-pb node with links or a non-file type | Block stored; atom `rejected` with `unsupported_dag` | Multi-block files are out of scope |
| Several atoms share one CID | One row, one fetch; each atom is requeued | The cache is keyed by CID |
| Atom parsed while its row is being resolved | Parse records `pending`; the requeue step corrects it on a later tick | The step compares committed states |
| Backlog of more due rows than one batch, or one that is refilled as fast as it drains | One batch per tick (50 rows on the default pool), then the requeue and predicate steps, then the next tick with no sleep | A fetch run must not hold verified documents back from display and search |
| Requeue step finds more nodes than the requeue limit after one batch (200 at a batch size of 50) | The rest are selected on the next tick, which follows without a sleep while batches are full | Bounded work per tick; no node is dropped |
| Pool whose configured rates sum to more than 2 requests per second, for example a dedicated gateway at 20 | The batch is `ceil(25 × R)` rows, 500 for that gateway alone, and the requeue limit is four times that. Above 40 requests per second the batch stays at 1,000 | A batch ends only when its slowest request has answered, so a fixed batch of 50 would stop a fast pool for that wait every 50 rows (FR-14) |
| 401 nodes share one CID that has just resolved | On the default pool, three successive requeue steps reset 200, 200 and 1 of them, with at most one batch of 50 CIDs fetched between two steps. Each node is promoted when the parse queue reaches it; a node under a live downstream lease waits for a later tick | The requeue step is bounded per tick and the parse queue is independent, so no fixed number of batches bounds promotion |
| Legacy IPFS atom that already holds a document an earlier version promoted from an unchecked gateway response | A re-parse keeps the value when it supplies no document (no cache row, rejected CID, unavailable document, or a verified block that is not a document) and still sets `raw_type = 'ipfs_uri'`. `ipfs.status` and the parse result's structured document say whether the value is attested | Omitted promoted fields are preserved (FR-34). The attestation rule under "Security and privacy" is the consumer's check |
| Enrichment re-run alone on an IPFS atom whose stored parse result predates this change and holds a document from an unchecked gateway response | Enrichment plans, runs its providers and completes, and supplies neither `dataResolved` nor `searchText`. The stored values stay as they were, untrimmed and unattested. The document is promoted only after a parse that reads a verified block | Enrichment reads the stored parse result and does not re-run parse, so the condition has to be on that result (FR-20). The backfill re-parses every IPFS atom |
| Enrichment on an IPFS atom whose current parse result is `pending`, `unavailable` or `rejected`, or has no structured document | No promoted field is supplied at enrichment completion; stored values are kept (FR-34) | Nothing verified is available to promote |
| Node is leased by another stage when its document resolves | Skipped, requeued on a later tick | Never clobber a live lease |
| Stage claim races the requeue | The requeue locks the node first: a claim that committed earlier causes a skip, a later claim fails its prerequisite check | The lease guarantee must hold under a periodic requeue |
| Atom requeued by an operator after it resolved | Re-parse is a cache hit; identical output | Idempotent |
| Several parse worker replicas, or a foreground command beside the loop | Each claim is owned by a token with a renewed expiry; a CID has one owner at a time. The request rate is the per-gateway rate times the number of processes | Token buckets are per process. The runbook says to divide the rate or disable fetching on all but one replica |
| Owner crashes or stalls while holding claims | Its claims expire after `WORKERS_LEASE_MS`; another loop claims the rows | No row is stranded |
| Owner returns after its claim expired | Its renewal and result writes match no row and are counted as `stale`; fetched bytes are discarded | An expired owner cannot update the row |
| Worker shutdown with queued and in-flight rows | Requests are aborted and every row on which the process still has a live claim is released through the FR-31 guard; nothing is counted or deferred. On exit no row has a live claim owned by the process | Shutdown is not an outcome |
| Owner's claim on a row expires before shutdown, and no other owner has reclaimed the row | Shutdown exits without changing that row. Its guarded release matches nothing and is counted as `stale`; the expired token may remain until another owner reclaims the row, which it can do at once | An expired owner cannot update the row, and shutdown must not bypass the FR-31 guard. An expired token is not a live claim |
| Setting changed in the operator's `.env` | No effect until the container is recreated | Configuration is read once at start |
| Fetching disabled, empty pool, or no network | Parse completes; atoms stay `pending`; no restart loop | Default-on must fail soft |
| Dedicated gateway on a private address or plain HTTP | Denied as an SSRF risk unless the operator relaxes the existing parse guards, which Compose does not pass through | The guards also cover user-supplied URLs; see non-goal 19 |
| Dedicated gateway URL that contains a credential in its user info or path | The URL reaches the resolve loop only. It is never passed to `parseAtom`, never persisted and never served; stored provenance, logs and metrics carry the host. The runbook still warns against it: a gateway key belongs in the token setting | The parse result is public through the detail API, and the previous version stores and serves the URL |
| Dedicated gateway that needs a key, with the token set | Every request to the dedicated gateway carries `<header>: <token>`. No request to a public gateway carries it, and the request URL is unchanged | The key authenticates Core to one host (FR-36) |
| Dedicated gateway answers 401 or 403: no token, a wrong token, or a key without read access to arbitrary CIDs | `gateway_error` by FR-13: a circuit failure for that gateway, the CID is tried on the next gateway or deferred, and it is never counted. The report's per-host status counts and `atom_workers_ipfs_fetch_total` show it. The public gateways may still resolve the slice, so the runbook tells the operator to read the dedicated host's status counts in the slice report before starting the full backfill | A 401 is the gateway refusing the caller. It says nothing about the document |
| Token set and no dedicated gateway URL | The worker and every operator command refuse to start. The error names both settings and not the token | A key with no host to send it to is a configuration mistake, and it must never fall through to a public gateway |
| Token set to an empty string, or header name set to an empty string | Unset: no header is sent, and the header name is its default | `example.env` and the Compose default both render an empty value |
| Header name set, no token | Validated at startup and otherwise ignored | The name is not a secret and costs nothing |
| Operator puts the key in the gateway URL as a query parameter, for example `?pinataGatewayToken=…` | Not supported. Core appends `/ipfs/<cid>?format=raw` to the base as FR-12 writes it and adds no parameter, so the gateway receives no usable key and its answer is a `gateway_error`. The documentation says to use the token setting | It would put the secret in a URL and break the request shape |
| Public pool entry whose URL equals the dedicated gateway's | Requests sent through the public entry carry no token header, and use the public rate and the public in-flight cap | The header belongs to the dedicated entry only |
| Dedicated gateway answers a request that carried the token with a redirect | Not followed: `gateway_error`. The header reaches no second host | Redirects stay at zero (FR-12) |
| Gateway that echoes the request header in a response header or in an error body, including in `Content-Type` or `Retry-After` | `fetchRemoteBytes` returns the response as received. Core keeps it inside the resolver: the `Content-Type` is only compared, `Retry-After` is only parsed (an echoed value is unparseable and gives the 60 s default), and a body that is not a verified block is discarded. Core reports the parsed delay or the `retryAfterSeen` count, never a raw header value | Response headers and bytes are untrusted and may reflect request values (FR-3); the token must not reach Core's output through the gateway (FR-37) |
| Gateway answers the raw request with `Content-Type: application/vnd.ipld.raw`, the same value Core sent as `Accept` | Returned unaltered, with the bytes intact; the block is verified and stored | The transport does not strip a response of values that also appear in the request, which would break verification (FR-3) |
| Dedicated gateway on plain HTTP with a token | Possible only where the operator has already relaxed the parse guard outside the default stack (non-goal 19). The token then crosses the network unencrypted; the documentation says to use HTTPS | The existing guard already denies plain HTTP by default; this change adds no second rule (see open questions) |
| `docker compose config` on a node whose `.env` holds the token | Prints the token, as it prints every interpolated provider key. The runbook says not to share that output. No test or CI step prints it | Compose renders the operator's own environment; Core cannot redact it |
| Token rotated | Edit `.env` and recreate the worker containers. Nothing persisted holds the old value, so there is nothing to scrub | Configuration is read once at start, and the token is never stored (FR-37) |
| Dedicated gateway slower than the in-flight cap allows at its rate, for example above 1.6 s per request at the defaults | The cap binds and the gateway carries 32 ÷ latency requests per second. A gateway that gives a CID no slot within 30 s is skipped for it (FR-12); a CID for which every gateway was skipped is released and claimed again, with nothing counted or deferred | The cap protects the gateway; `WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT` raises it up to 128 |
| Dedicated gateway configured ahead of the default public pool | While the dedicated gateway has no free token, CIDs go to a public gateway that has one (FR-12), about 2 of every 22. Each batch then waits for its slowest public answer, 6 to 8 s on one default gateway. Estimate about 2.5 hours instead of 2.2. Setting `WORKERS_IPFS_GATEWAYS` to empty uses the dedicated gateway alone | The dispatch rule of revision 7 is unchanged; the public pool still gives a second source for a CID the dedicated gateway fails on |
| Node that ran with a dedicated gateway before this change | Existing IPFS parse results keep `hints.gatewayUrl` until the atom is re-parsed; the backfill re-parses every completed IPFS atom, including one that was under a lease when its page ran, and every failed or skipped one whose reference is valid (FR-17), and the runbook counts what is left | A requeue clears the stage result, so no separate scrub is needed |
| Stale node whose classification or enrichment stage is under a live lease when `kg-requeue-stale-parse --yes` reaches it | Refused, not forced. The same invocation calls the action again every reconcile interval until the node is reset or no longer stale, and prints its next cursor only then | A skipped node would keep its old parse result, CID search text and `hints.gatewayUrl` for good, because nothing else revisits it |
| Waiting node that another process requeues, or that is re-parsed at the current revision, before the next retry round | Handled without a call; counted in `noLongerStale` | It no longer matches the stale selection, so there is nothing left to reset |
| Stale node that is leased again on every retry round | The command keeps retrying; it has no round limit. Leases last `WORKERS_LEASE_MS` and no worker renews them, and a stage is claimed at most `WORKERS_MAX_ATTEMPTS` times, so the wait ends | Forcing the lease would clobber a live worker's row |
| `kg-requeue-stale-parse --yes` interrupted while nodes are waiting or not yet visited | Exit 1, `nextCursor: null`, and a `resumeCursor` equal to the cursor the page started after. Nothing is forced. A rerun with that cursor selects what is still stale | The cursor must never pass a node that was not handled |
| Slice that contains a node whose parse is `failed` | The node counts in `unparsed`; the slice query shows it in `failed`; slice mode is refused with `not_ready` whatever `--slice-population` is given. The operator reads the stored error and fixes the cause. Rerunning the slice pages resets the node when its `data` is a valid IPFS reference (FR-17); any other failed node is requeued with `kg-requeue-parse`. Or the operator gates a new slice from later pages | An unprocessed atom must not leave the population that the 99% rule is measured against |
| Valid IPFS atom, inside or outside the slice, whose parse is `failed` or `skipped`, for example with its attempts spent, a null parse result and no cache row | In the stale selection (FR-17). A scan whose kinds include `ipfs` resets it with the cascading requeue, attempts back to zero, without force. Workers then parse it, create its cache row, resolve its document and promote its name. No per-node command | The parse worker never claims a stage at its maximum attempts, and no other scan selected the node, so it would stay unresolved for good while the slice and the stale dry run both looked clean |
| `failed` or `skipped` node whose `data` is a malformed `ipfs://` URI, a rejected IPFS reference (a path, a hash other than sha2-256, an unsupported codec), a URL, JSON or plain text | Not in the recovery set. It stays as it is until an operator requeues it with `kg-requeue-parse` or the existing `kg-backfill-parse` | The recovery set is the nodes the reference check accepts, as the finding words it. None of the others can become a resolved document, and a failed parse of another kind is not this change's backfill |
| Recovered node whose parse fails or is skipped again | In the recovery set again, with a null parse result. The scan that reset it does not select it twice, because its cursor has passed it; a later scan and the dry run of runbook step 9 list it. The operator reads the stored parse error and fixes the cause; the backfill is not complete until the dry run lists no node | FR-8 completes parse for every IPFS reference, so a repeated failure is a database or parser fault, and a loop that reset it forever would hide that |
| `failed` valid IPFS node that is below its maximum attempts and has a retriable error when a scan reaches it | Reset like any other recovery node. The parse worker would also have retried it | The finding's rule has no attempts condition; resetting a node the worker would retry costs one requeue and loses nothing |
| Slice that contains a `completed` node still holding a parse result below the current revision | The node counts in `unparsed`; the slice query shows it in `stale`; slice mode is refused with `not_ready`. Rerunning the slice's `kg-requeue-stale-parse` pages resets it | Its old parse result has no `ipfs` field, so its CID would otherwise be missing from the slice CIDs |
| Malformed `ipfs://` URI inside a slice | The slice pages are requeued with `--kinds=ipfs,plain_string --data-prefix=ipfs://`, so the node is re-parsed at the current revision as plain text and then counts as parsed with no CID | Every slice node is held to the readiness rule; `--kinds=ipfs` alone never selects this node |
| `WORKERS_PARSE_REMOTE_FETCH=false` while IPFS fetching is enabled | IPFS atoms are still parsed through the cache-only resolver and are promoted once the resolve loop has verified their block. URL atoms are not inspected. The parse stage makes no request | The parse switch governs URL inspection; gateway requests have their own switch (FR-7) |
| `WORKERS_PARSE_REMOTE_FETCH=false` and `WORKERS_IPFS_FETCH_ENABLED=false` | No request from the parse and IPFS resolve loops. Documents already cached still resolve at parse; other IPFS atoms stay `pending`. Classification, enrichment and other network clients remain independently active | The two switches cover URL inspection and IPFS gateway requests in the parse-worker process and nothing else (FR-7) |
| Operator who needs a node that makes no outbound request at all | Not achievable with these two switches. A URL atom parsed with remote fetching off is still handed to the classification engine, which can fetch it, and enrichment providers make their own requests. The documentation says whole-node egress isolation requires network-level enforcement | Neither switch is read by the classification or enrichment workers; promising isolation from them would be false advice |
| Resolver callback that never settles and ignores its abort signal | `parseAtom` settles at the effective `ipfsRequestTimeoutMs` with `IPFS_UNRESOLVED` and reason `resolver_error`, and the signal is aborted. A result or rejection that arrives later is ignored | A hung callback must not hold a parse claim until its lease is lost (FR-1) |
| Core's cache read does not settle before that deadline | The claim is handled as a database error, as a read that raised one is. No parse completion, no `pending` row and no reset of a corrupt row from a late read | The worker did not learn the row's state, so it must not record `pending` from a read it never saw (FR-7) |
| `WORKERS_PARSE_IPFS_REQUEST_TIMEOUT_MS` set above `WORKERS_LEASE_MS` | Allowed, as today. A cache read that hangs for the whole timeout can then outlast the parse lease. If another worker claimed the node meanwhile, the stage's run-id guard (`stageRunGuard`) refuses the first worker's write, as it does for any slow parse today | The setting keeps its existing range of 100 ms to 120 s, and the default of 15 s is a quarter of the default lease |
| Version that contains L4 without L5, for example L4's branch on its own | Not a supported deployment: it never reaches `main`, a release tag or a published image. With a dedicated gateway configured it would normalize and promote the parser's unchecked gateway response at parse completion | L4 and L5 form one deployment unit; the enrichment condition alone does not protect the parse side (FR-20) |
| Stale URL or JSON atom whose id is below the slice's last cursor, or any stale atom without an `ipfs://` prefix, when the full backfill starts | Selected by the new scan of step 8, which starts with no `--after` and no `--data-prefix`. Atoms the slice already brought to the current revision are not selected again | A cursor or a prefix carried over from the slice scan would skip these atoms for good, and step 9's zero-stale check would fail |
| Foreground `kg-resolve-ipfs --yes`, with or without a slice, when every gateway is cooling down or has an open circuit and rows are still due | No further claim and no request. The partial report has `stopReason: 'no_usable_gateway'` and the exit status is 1. Rows released from the last batch keep their retry time and are not attempted. The operator reruns the command later or leaves the rows to the background loop | A foreground command must terminate. Waiting out a cooldown of up to an hour is the loop's job |
| Foreground command while rows are due only in the future (all deferred or counted) | Stop reason `none_due`, exit 0 | Nothing is due, which is one of the two normal ends |
| Foreground command interrupted by SIGINT or SIGTERM | In-flight requests aborted, live claims released through the FR-31 guard, partial report with `stopReason: 'shutdown'`, exit 1. No row has a live claim owned by the invocation; a claim that had already expired is left as it is | Shutdown is not an outcome, and an interrupted run did not reach a normal end |
| Slice run while most `ipfs://` nodes have not been requeued and have no cache row | Their CIDs count in `estimatedRemainingCids` and in the forecast, through the reference check on `data`; `remainingPending` does not include them | The forecast approves the full backfill, so it must cover what the backfill will fetch |
| Invocation that resolves no document | `projectedHoursRemaining` is `null` | No throughput was measured |
| Slice invocation with `gatePassed: true` that resolved nothing, because coverage was already met and every candidate was counted or deferred | The forecast is `null`, so step 6 of the runbook is not satisfied. The operator gates on a new slice, which also measures throughput | A null estimate cannot approve the full backfill |
| Slice gate run while a background loop is fetching, or before the slice finished parsing | The slice-mode command is refused with `live_claim` or `not_ready`, sends no request and exits 1; the report cannot pass the gate | The report must cover the whole slice and one process's request budget |
| Slice gate retried after a partial run, for example 4,900 of 5,000 CIDs resolved | The retry is given the original bounds and population. Its candidates are the slice's unresolved CIDs that are due, 100 or fewer; it passes when `resolvedAfter × 100 >= 5,000 × 99` and it attempted every candidate | Resolved rows can never become due again, so a retry cannot be asked for the original population |
| Slice retry in which some unresolved CIDs are not due yet (a counted answer still in its backoff, or deferrals not reset) | They are not candidates of that invocation and are not requested. They count against coverage until a later invocation resolves them | An invocation snapshots what is due and attempts each candidate once |
| Slice invocation with no candidate, for example everything already resolved, or a first run that reported a hash mismatch but resolved every CID | Refused with `no_candidates`, exit 1, `gatePassed: false`, whatever `resolvedAfter` is. To gate a changed pool, the operator requeues a new slice | An invocation that sends no request is no evidence about the gateways |
| Due rows for CIDs outside the slice during a slice-mode run | Never claimed, requested or written by that run; they change no slice field of the report | The gate measures the slice only |
| Completed node outside the slice whose parse result records `pending` while its cache row is already `resolved` or `unavailable`, during a slice-mode run | Not requeued by that run: its stage states and stage results are unchanged. The background loop's requeue step requeues it | The foreground requeue step in slice mode is filtered by the invocation's candidate CIDs; the background step stays global |
| Slice node whose CID an earlier invocation resolved and whose node still records `pending`, during a later slice-mode run | Its CID is not a candidate of the later run, so that run does not requeue it; the background requeue step does. Step 6 of the runbook waits for `unparsed = 0` before a retry | Same filter. `resolvedAfter` reads the cache table, so coverage does not depend on the re-parse |
| Chain atoms arrive during the slice gate | Outside the slice's id range: not candidates, no effect. Inside it: once parsed, the atom's CID is a slice CID and a candidate, `sliceCids` exceeds the original population by it, and it counts in `resolvedAfter` if it resolves. The denominator stays the original population | The original population is fixed when it is recorded; the report shows both numbers. See open questions |
| A resolved slice CID whose atom re-parses as `rejected` with `unsupported_dag` | It leaves `sliceCids` on a later snapshot and no longer counts in `resolvedAfter`; the denominator stays the original population | Such a document is not usable, so it counts as a shortfall inside the 1% margin |
| A dev chain with no `ipfs://` atoms | The loop finds nothing due and makes no request | No cost when unused |
| `name` is `"null"` | Removed; the atom has no name | Matches the junk rule; a real name of `null` is accepted loss |
| `""`, `"null"`, `"undefined"` or JSON `null` inside a nested object or array of a schema.org document | Left as stored. Only top-level keys are removed | FR-19 changes top-level keys only, and Goal 3 does not cover nested values. Display fields read top-level keys |
| schema.org document an earlier version promoted with top-level junk, not yet re-parsed | Retained as stored until the atom is re-parsed (FR-34) | Goal 3 covers documents this change promotes; the backfill re-parses every stale atom |
| Requeue scan of the slice ends before its fifth page, as on smoke window B with 61 atoms | The non-empty pages are the entire slice. Its upper bound is the last selected id of the last non-empty page, and the population is the actual `distinct_cids` of step 4 | An empty page prints `nextCursor: null`, which bounds nothing |
| Slice of fewer than 100 distinct CIDs | The gate rule is unchanged, so every CID has to resolve: 60 of 61 is 98.4% and does not pass | One rule at every size; a reviewer's window is not a weaker gate (see open questions) |
| Runbook slice gate attempted on a window indexed by the new version | The first requeue page is empty and there is no slice to gate | Atoms parsed at the current revision are not stale. The bounded-window check indexes the window on the previous version first |
| Padded or non-standard key names | Left as extra keys; the atom has no name | Same result as the legacy indexer |
| `url` without a scheme, or with a scheme other than http(s) | Removed from `data_resolved` | Never store a link clients might follow unsafely; at most 157 documents |
| `data:` image over 65,536 characters | Removed | Bounds `data_resolved`; largest known document is 38 KB |
| schema.org document with `contentUrl`, `homepage`, `externalUrl`, `downloadUrl`, `codeRepository` or a media field but no usable `url` or `sameAs` | No target; the classified input carries no URL, so no provider that needs one runs | Only `url` and `sameAs` identify the thing the document is about |
| schema.org document whose `url` is a schema.org term URL | `url` is passed over; the first valid `sameAs` is the target, or none | No stage selects a vocabulary URL as a target (FR-21) |
| schema.org document whose only `url` or `sameAs` is a schema.org term URL | No target in either plan. The classified input has no `jsonLd.url`, `jsonLd.sameAs` or `hints.url`, so no provider is handed the vocabulary URL. The stored document keeps both fields | Providers read those fields themselves when the plan has no target, so the selector alone cannot keep them out |
| schema.org document with a selected target and further `sameAs` entries | Providers receive the selected target only. The other entries stay in the stored document and are not offered to providers | One target per document, chosen by FR-21; a provider that today matches on a later `sameAs` entry no longer sees it (see open questions) |
| URL atom whose response body is a schema.org JSON document with no permitted `url` or `sameAs`, for example only an `image` | No target. The remote final URL, the canonical id and the raw input are not used | FR-21 is the only source for schema.org documents. A URL atom whose page is HTML has no structured document and keeps today's fallback |
| Stored classification result from an earlier version carries a `targetUrl` FR-21 rejects, and only enrichment is re-run | Enrichment planning ignores it and re-derives the target from the document | The backfill cascades from parse, but a requeue of enrichment alone must not revive an old target |
| `Thing` refined by URL pattern, with `WORKERS_IID_READ_ENABLED=true` | Projected through the identity ladder as any document of that type is today | This spec adds no ladder rule |
| Predicate row created after its atom was parsed | Refined on the next tick | The step is periodic, not tied to parse |
| Lazy row whose id is a baseline predicate id | Not refined | Leave it for seeding |
| Two lazy rows produce the same slug | Requires equal names and a 64-bit id-prefix collision; the later row stays lazy and is counted | Never assign an order-dependent alternative |
| A predicate's atom never resolves | Row keeps `label = id` | No name to use |
| Semantic reads flag off after the backfill | Existing fields show the new stored values; no `display` field appears | The flag gates the display mapping, not stored data |
| Manifest member with no local node, or with a node that has no name | Counted as missing and listed by the query | The denominator is the manifest, not the local node count |
| Named atom that is not in the manifest | Ignored by the coverage number | Mainnet growth must not inflate coverage |
| Manifest member with a name whose search text still contains its CID | Counted in `named`, not in `named_without_cid`, and listed by the second query | Goal 1 requires both conditions on the same atom |
| Document whose own `name` or `description` contains its CID | Not counted in `named_without_cid` | The query cannot tell it from a stale index; it falls inside the 1% margin |
| Cache table imported from another node | Each block is re-verified when read; a bad row is reset and refetched | The cache is a verifiable seed, not a trusted one |
| Rollback to the previous version | Old code ignores the new parse-result fields and the new table. Promoted documents, raw types and refined predicates stay as stored | Persisted stage results tolerate optional fields; redeployment is not a data reversal |
| IPFS atom re-parsed on the previous version | `parse_result` and `search_text` return to the old values; `data_resolved` and `raw_type = 'ipfs_uri'` stay, unless that version fetched a document through its own gateway setting | The old worker omits both fields when it finds no document, and an omitted field is preserved |
| schema.org term atom re-parsed and re-classified on the previous version | `classification_type` returns to `WebSite`; the `DefinedTerm` document stays unless the fetched page yields a structured document | Same preservation rule |
| Refined predicate whose label was edited afterwards | Kept on rollback and by any later reversal | Ownership is not inferred from the slug's shape |

## Data and interface changes

### `kg.ipfs_documents` and the node index

The Drizzle schema is the source and the SQL is generated. The generated
migration must be equivalent to:

```sql
CREATE TABLE "kg"."ipfs_documents" (
  "cid" text PRIMARY KEY NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "codec" text NOT NULL,
  "block" bytea,
  "byte_length" integer,
  "source_gateway" text,
  "fetched_at" timestamp with time zone,
  "attempts" integer DEFAULT 0 NOT NULL,
  "deferrals" integer DEFAULT 0 NOT NULL,
  "last_outcome" text,
  "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
  "claim_token" uuid,
  "claim_expires_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "chk_ipfs_documents_status"
    CHECK ("status" IN ('pending', 'resolved', 'unavailable')),
  CONSTRAINT "chk_ipfs_documents_codec"
    CHECK ("codec" IN ('raw', 'dag-pb', 'json', 'dag-json')),
  CONSTRAINT "chk_ipfs_documents_resolved"
    CHECK (("status" = 'resolved') = ("block" IS NOT NULL
      AND "byte_length" IS NOT NULL AND "source_gateway" IS NOT NULL
      AND "fetched_at" IS NOT NULL)),
  CONSTRAINT "chk_ipfs_documents_byte_length"
    CHECK ("block" IS NULL OR "byte_length" = octet_length("block")),
  CONSTRAINT "chk_ipfs_documents_claim"
    CHECK (("claim_token" IS NULL) = ("claim_expires_at" IS NULL)),
  CONSTRAINT "chk_ipfs_documents_claim_pending"
    CHECK ("claim_token" IS NULL OR "status" = 'pending')
);
CREATE INDEX "idx_ipfs_documents_due"
  ON "kg"."ipfs_documents" USING btree ("deferrals", "next_attempt_at", "cid")
  WHERE "status" = 'pending';
CREATE INDEX "idx_nodes_ipfs_unresolved_cid"
  ON "kg"."nodes" USING btree (("parse_result"->'identifiers'->>'cid'))
  WHERE "raw_type" = 'ipfs_uri'
    AND "parse_result"->'ipfs'->>'status' IN ('pending', 'unavailable');
```

`cid` is the canonical string the parser emits (base58 for CIDv0, base32
for CIDv1). `block` is the verified raw block, not the extracted file, so
any reader can recheck `sha256(block)` against the CID. `source_gateway` is
a host. `attempts` counts pool-wide answers about the CID; `deferrals`
counts consecutive deferred attempts and orders the queue so that rows
never deferred are claimed first. `last_outcome` is one of `hash_mismatch`,
`oversized`, `not_found`, `no_raw_support` or `cache_corrupt`. No existing
table gains a column, and `chk_nodes_raw_type` already allows every value
FR-9 writes.

### Claim, renewal and result writes

`$now` is supplied by the caller of these new cache actions (FR-31); the
existing stage actions keep their own clock. `$token` is one UUID per
claim call. `$expires` is `$now + WORKERS_LEASE_MS`. `$batch` is the batch
size of FR-14, or the smaller number a foreground run still has to attempt
(FR-16); it is 50 on the default pool and never above 1,000.

```sql
-- Claim, at most one batch of rows.
UPDATE kg.ipfs_documents d
   SET claim_token = $token, claim_expires_at = $expires, updated_at = $now
 WHERE d.cid IN (
   SELECT cid FROM kg.ipfs_documents
    WHERE status = 'pending'
      AND next_attempt_at <= $now
      AND (claim_expires_at IS NULL OR claim_expires_at <= $now)
    ORDER BY deferrals, next_attempt_at, cid
    LIMIT $batch
    FOR UPDATE SKIP LOCKED)
RETURNING d.cid, d.codec, d.attempts, d.deferrals;

-- Renewal, for the rows the owner still holds.
UPDATE kg.ipfs_documents
   SET claim_expires_at = $expires
 WHERE claim_token = $token AND cid = ANY ($cids) AND claim_expires_at > $now
RETURNING cid;

-- Every result write (resolved, counted, deferred, unavailable, released)
-- carries this guard and clears the claim. Zero rows returned means stale.
UPDATE kg.ipfs_documents
   SET /* result columns */, claim_token = NULL, claim_expires_at = NULL,
       updated_at = $now
 WHERE cid = $cid AND claim_token = $token AND claim_expires_at > $now
RETURNING cid;
```

A slice-mode claim (FR-16) is the claim above with one more condition in
the inner `SELECT`, `AND cid = ANY ($unclaimed_candidates)`, where the
array holds the candidates of the slice snapshot that this invocation has
not claimed before.

The claim does not move `next_attempt_at`. The corruption reset (FR-7)
matches `status = 'resolved'`, `--retry-unavailable` matches
`status = 'unavailable'`, and `--retry-deferred` matches pending rows with
no live claim, so none of them touches a row another owner holds.

The release at shutdown is the result write above with no result columns,
guard included. A row whose claim has already expired does not match it,
so the row keeps its expired `claim_token` and `claim_expires_at` until
the next claim overwrites them. The claim's inner `SELECT` accepts such a
row at once, because `claim_expires_at <= $now`. No statement in this
change clears a claim without the guard.

### Requeue lock

`requeueNodeProcessingStage` begins its transaction with
`SELECT … FROM kg.nodes WHERE id = $1 FOR UPDATE`, evaluates the lease
check on the row that statement returns, and then issues the existing
reset. A stage claim is a single `UPDATE` on the same row, so it waits for
the lock and re-evaluates its `WHERE` against the committed reset.

### Requeue step selection

The requeue step (FR-15) selects with the conditions below. `$cids` is
null for the background loop and for a foreground run outside slice mode.
In slice mode it is the `candidates` array of the invocation's slice
snapshot (FR-16). `$requeue_limit` is four times the batch size of FR-14,
200 on the default pool.

```sql
SELECT n.id, d.status
  FROM kg.nodes n
  JOIN kg.ipfs_documents d
    ON d.cid = n.parse_result->'identifiers'->>'cid'
 WHERE n.parse_status = 'completed'
   AND n.raw_type = 'ipfs_uri'
   AND n.parse_result->'ipfs'->>'status' IN ('pending', 'unavailable')
   AND d.status IN ('resolved', 'unavailable')
   AND d.status <> n.parse_result->'ipfs'->>'status'
   AND ($cids::text[] IS NULL
        OR n.parse_result->'identifiers'->>'cid' = ANY ($cids))
 LIMIT $requeue_limit;
```

The last condition is the slice-mode filter; the others restate FR-15. It
uses the expression `idx_nodes_ipfs_unresolved_cid` already indexes, so
the filtered step needs no new index. Each selected node then goes through
`requeueNodeProcessingStage` and its row lock, as before.

### Persisted parse result

Two optional fields are added to `kg.nodes.parse_result`: `revision` (a
whole number, see FR-10) and, for parse kind `ipfs`,
`ipfs: { cid: string; status: 'resolved' | 'pending' | 'unavailable' | 'rejected'; reason?: string }`.
One field is removed: `hints.gatewayUrl` is no longer written for parse
kind `ipfs` (FR-7), and with it the `hints` object of that kind, which held
nothing else. Nothing in the repository reads it. Nothing else is removed
or renamed.

### Worker configuration shape

`WorkerConfig.parseOptions` loses `ipfsGatewayBaseUrl`. A new
`WorkerConfig.ipfs` section holds the fetch switch, the dedicated gateway
URL, the dedicated gateway's token and token header name, the public
gateway URLs, the two rates, the two in-flight caps, the block cap, and
the batch size and requeue limit derived from the rates (FR-14, FR-15).
The resolve loop and `kg-resolve-ipfs` are its only readers. The token is
the one secret in the section: serializing the configuration to JSON
gives `[redacted]` in its place, and `parseOptions` never holds it
(FR-37).
`parseOptions.ipfsRequestTimeoutMs` stays where it is and keeps supplying
the per-request timeout. Because it stays in `parseOptions`, it is also
the value the parser uses as the deadline of the resolver call (FR-1), so
`WORKERS_PARSE_IPFS_REQUEST_TIMEOUT_MS` bounds both a gateway request in
the resolve loop and the cache read at parse (FR-7).

### Enrichment completion for IPFS atoms

No stored shape changes. What the enrichment completion supplies for an
atom of parse kind `ipfs` depends on the persisted parse result the claim
returned (FR-20):

| Current parse result of the IPFS atom | `dataResolved` and `searchText` in the enrichment completion |
|---|---|
| `ipfs.status = 'resolved'` and a structured document with source `resolved_ipfs` | Supplied, from the normalized document |
| No `ipfs` field (written before this change), with or without a structured document | Omitted |
| `ipfs.status` of `pending`, `unavailable` or `rejected` | Omitted |
| `ipfs.status = 'resolved'` with no structured document, or with one of another source | Omitted |

An omitted field keeps its stored value (FR-34). Planning, the provider
run, the stored artifacts and the stage completion are the same in every
row. Atoms of other parse kinds are not affected.

### Enrichment planning and the provider handoff

No stored shape changes. For a schema.org document, the classification
result's optional `targetUrl` and `targetSource` are present only when
FR-21 selects a target, and `targetSource` is then `structured_document`
or `structured_document_same_as`; `remote_final_url` and `raw_input` no
longer occur for these documents. The classified input passed to providers
is an execution-only value (FR-26):

| Field of the classified input | Document has a selected target | No selected target |
|---|---|---|
| `jsonLd.url` | the target | absent |
| `jsonLd.sameAs` | absent | absent |
| `hints.url` | the target | absent |
| every other `jsonLd` key, `hints.name`, `hints.description`, `hints.identifiers` | as today | as today |

`@0xintuition/atom-enrichment` is not changed or released. In the pinned
0.1.0 package, `hints.url`, `jsonLd.url` and `jsonLd.sameAs` are the only
fields of the classified input that the request helper, any provider or
the cache key reads a URL from (checked for this revision by searching the
package's `dist` for every read of `input.jsonLd` and `input.hints`). The
AC-26 handoff test would fail if a later version read another.

### Upstream exports

- `@0xintuition/atom-parser@0.1.2-alpha.1`: `ParseOptions.ipfsResolver`, the
  optional `ParseResult.resolution`, the warning code `IPFS_UNRESOLVED`,
  the `./ipfs` entry with `decodeIpfsCid`, and `fetchRemoteBytes` from
  `./remote` with `headers` and `signal` options. An `oversized` result
  of `fetchRemoteBytes` keeps the `statusCode` and `headers` of the
  response it stopped reading (FR-3); Core's status-first classification
  in FR-13 depends on that. A header passed in `headers` is sent on the
  request to the given URL only, and the function copies no request
  header or value into `outcome`, `statusCode`, `reason`, an error or a
  log entry (FR-3); Core's secret header in FR-36 depends on that. The
  returned `headers` and `bytes` are the response as received and may
  reflect request values, so Core treats them as untrusted (FR-37). A call to `ipfsResolver` is bounded by the
  effective `ipfsRequestTimeoutMs` (FR-1). The deadline adds no option
  and no output field: its result is the existing `resolver_error`
  reason.
- `@0xintuition/atom-classification@0.1.2-alpha.1`: `matchSchemaOrgTerm`,
  `matchCaip10Atom`, `refineSchemaTypeFromUrl` and
  `createLegacyVocabularyPlugin`.
- `@0xintuition/iid` is not changed or released. `matchCaip10Atom` calls
  `getScheme`, which pinned `iid@0.1.1` exports from its root; the
  package's private `canonicalizeCaip10` is not imported.

### Compose substitutions

In the `workers-env` block of `docker-compose.yml`:

```yaml
WORKERS_IPFS_FETCH_ENABLED: ${WORKERS_IPFS_FETCH_ENABLED:-true}
WORKERS_IPFS_GATEWAYS: ${WORKERS_IPFS_GATEWAYS-https://ipfs.filebase.io,https://gateway.pinata.cloud}
WORKERS_IPFS_GATEWAY_RPS: ${WORKERS_IPFS_GATEWAY_RPS:-1}
WORKERS_IPFS_DEDICATED_GATEWAY_RPS: ${WORKERS_IPFS_DEDICATED_GATEWAY_RPS:-20}
WORKERS_IPFS_GATEWAY_MAX_CONCURRENT: ${WORKERS_IPFS_GATEWAY_MAX_CONCURRENT:-8}
WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT: ${WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT:-32}
WORKERS_IPFS_MAX_DOCUMENT_BYTES: ${WORKERS_IPFS_MAX_DOCUMENT_BYTES:-262144}
WORKERS_PARSE_IPFS_REQUEST_TIMEOUT_MS: ${WORKERS_PARSE_IPFS_REQUEST_TIMEOUT_MS:-15000}
WORKERS_PARSE_IPFS_GATEWAY_BASE_URL: ${WORKERS_PARSE_IPFS_GATEWAY_BASE_URL:-}
WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN: ${WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN:-}
WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER: ${WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER:-x-pinata-gateway-token}
```

Under `api`:

```yaml
API_IPFS_GATEWAY_BASE_URL: ${API_IPFS_GATEWAY_BASE_URL:-https://ipfs.io}
```

`WORKERS_IPFS_GATEWAYS` uses `-` rather than `:-` so that a value set to
empty stays empty and means "no public pool". Every literal default
repeats the code default, and AC-37 fails if the two drift: it parses the
rendered environment and the baseline environment of FR-32 with the same
loader and compares the twelve feature settings only. The token has an
empty default and no literal value, like the provider keys already in the
block, and it is named under no other service. The header name uses `:-`,
so the empty value in `example.env` renders as the default name.

### `example.env`

Two lines are added to the optional part of `example.env`, with empty
values and this comment:

```bash
# Authenticated dedicated IPFS gateway (optional; the default stack is keyless).
# The token is a secret. It is sent as a request header to
# WORKERS_PARSE_IPFS_GATEWAY_BASE_URL only, never to a public gateway.
# Never put a gateway key in the gateway URL. The header name defaults to
# x-pinata-gateway-token.
WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN=
WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER=
```

No other line of the file changes. A token needs
`WORKERS_PARSE_IPFS_GATEWAY_BASE_URL`, which the operator sets in `.env`
as before; `docs/configuration.md` documents the three settings
together.

### Predicate refinement

```sql
-- Candidates, at most 200 per tick. $1 is the list of baseline predicate ids.
SELECT p.id, btrim(n.data_resolved->>'name') AS name
  FROM kg.predicates p
  JOIN kg.nodes n ON n.id = p.id
 WHERE p.label = p.id AND p.slug = p.id
   AND p.id <> ALL ($1)
   AND jsonb_typeof(n.data_resolved->'name') = 'string'
   AND btrim(n.data_resolved->>'name') <> ''
 ORDER BY p.id
 LIMIT 200;

-- One statement per candidate; a unique violation on slug is caught and counted.
UPDATE kg.predicates
   SET label = $2, slug = $3, updated_at = now()
 WHERE id = $1 AND label = id AND slug = id;
```

The update's `SET` list is the whole write: `label`, `slug` and
`updated_at`, on the one row its guard matches. `updated_at` is the
refinement time. No other column of that row and no other row changes
(FR-27).

Slug collision rule: the slug always ends in the first 16 hex characters of
the predicate id, so it is a pure function of the name and the id and does
not depend on processing order. It cannot equal a baseline slug, because no
baseline slug ends in 16 hex characters and a guard test keeps that true. If
the unique constraint still rejects it, the row is left lazy.

### URL patterns for `refineSchemaTypeFromUrl`

| Host (with or without `www.`) | Path | Type |
|---|---|---|
| `x.com`, `twitter.com`, `instagram.com` | `/<handle>` | `SocialMediaAccount` |
| `tiktok.com` | `/@<handle>` | `SocialMediaAccount` |
| `github.com` | `/<user>` | `SocialMediaAccount` |
| `github.com` | `/<owner>/<repo>` | `SoftwareSourceCode` |
| `npmjs.com` | `/package/<name>` | `SoftwareSourceCode` |
| `open.spotify.com` | `/track/<id>`, `/album/<id>`, `/artist/<id>`, `/show/<id>` | `MusicRecording`, `MusicAlbum`, `MusicGroup`, `PodcastSeries` |
| `themoviedb.org` | `/movie/<id>`, `/tv/<id>` | `Movie`, `TVSeries` |
| `goodreads.com`, `openlibrary.org` | `/book/show/<id>`, `/works/<id>` | `Book` |

Every other URL returns `undefined`. `WebSite`, `WebPage` and `Thing` are
never returned.

### `kg-requeue-stale-parse` report

One JSON object per invocation (FR-17): `command`, `currentRevision` (the
constant `N` of FR-10), `kinds`, `dataPrefix` (or `null`), `after` (the
cursor the page started after, or `null`), `selected` (nodes in the page),
`requeued` (nodes this invocation reset), `noLongerStale` (waiting nodes
that stopped matching the stale selection before a retry), `leaseRetries`
(calls refused for a live lease), `waiting` (nodes neither reset nor
dropped when the invocation ended; 0 on a normal end), `nextCursor` and
`resumeCursor`. On a normal end `selected = requeued + noLongerStale`,
`nextCursor` is the id of the last selected node, or `null` for an empty
page, and `resumeCursor` is `null`. After a shutdown `nextCursor` is
`null` and `resumeCursor` is the `after` value. Without `--yes` the object
has `currentRevision`, `kinds`, `dataPrefix`, `after`, `selected`, the
matching `ids` and `nextCursor`, and nothing is written.

`selected`, `ids` and `requeued` cover both parts of the stale selection:
completed nodes below the current revision, and the recovery set of
failed and skipped nodes whose `data` is a valid IPFS reference (FR-17).
The report has no separate count for the recovery set and gains no field.
An empty `ids` from a dry run with `--kinds=ipfs,url,json` and no prefix
therefore means two things at once: no completed node of those kinds is
below the current revision, and no valid IPFS node is `failed` or
`skipped`. Runbook step 9 reads it as the completeness check of the full
backfill.

### `kg-resolve-ipfs` report

One JSON object: `command`, `fetchEnabled`, `dueAtStart`, `expectedDue`
(the `--expect-due` value, or `null`), `attempted`, `resolved`,
`deferred`, `counted`, `unavailable`, `released`, `stale`, `outcomes`
(counts by outcome code), `gateways` (per host: `requests`, counts by HTTP
status, `timeouts`, `p50Ms`, `p95Ms`, `retryAfterSeen`), `codecs` (counts
by codec), `requeuedNodes`, `elapsedMs`, `observedRps`, `remainingPending`,
`remainingDeferred` (pending rows with `deferrals > 0`),
`estimatedRemainingCids`, `projectedHoursRemaining`, `stopReason` (`null`,
or one of `limit`, `none_due`, `no_usable_gateway`, `shutdown`, as FR-16
defines them) and `slice`. A report printed after a stop for
`no_usable_gateway` or `shutdown` is a **partial report**: it has every
field, with the counts reached so far.

`retryAfterSeen` is a whole number: how many of that host's responses
carried a `Retry-After` header, parseable or not. The report carries no
raw `Retry-After` value and no `Content-Type` value from any gateway
(FR-37, item 4).

**Forecast.** Before fetching, compute `estimatedRemainingCids` from
distinct canonical CIDs of all local `ipfs://` nodes, including nodes not
yet requeued, excluding FR-8 rejected references and CIDs already resolved
in the cache. Report
`projectedHoursRemaining = max(0, estimatedRemainingCids - resolved) × elapsedMs / (resolved × 3600000)`,
or `null` when `resolved = 0`. This is a throughput estimate and excludes
future retry delays. A null estimate cannot satisfy rollout step 6.

The count is taken from node `data`, not from parse results, so a node
counts whether or not it was requeued or re-parsed. The command reads
`data` of every node whose `data` starts with `ipfs://`, in pages ordered
by id, and applies the reference check of FR-8 to each. A node that is not
parse kind `ipfs` (a malformed URI) and a reference the check rejects
(`path_unsupported`, `unverifiable_hash`, `unsupported_codec`) are left
out. From the distinct canonical CIDs that remain, it removes those whose
cache row is `resolved`; a CID with no cache row, or with a `pending` or
`unavailable` row, counts. The number is taken once per invocation, before
the first claim, and is not updated while the command runs. It covers the
whole node in slice mode too. `resolved` and `elapsedMs` in the formula are
the report's own fields, and the result is a JSON number rounded to two
decimal places. `remainingPending` takes no part in it: it counts cache
rows only, and a node that was never requeued has none.

`slice` is `null` outside slice mode. In slice mode it is an object with
`after`, `through`, `originalPopulation` (the `--slice-population` value),
`unparsed`, `sliceCids`, `cidRows`, `liveClaims`, `resolvedBefore`,
`candidateCount`, `candidatesAttempted`, `resolvedAfter`, `coverageMet`,
`gatePassed` and `refusal` (`null`, or one of `not_ready`, `too_large`,
`live_claim`, `fetch_disabled`, `no_candidates`), each as FR-16 defines
it. In slice mode the top-level `expectedDue` equals
`slice.candidateCount`, and the top-level counts (`attempted`, `resolved`,
`deferred`, `counted`, `unavailable`, `released`, `stale`, `outcomes`,
`gateways`) cover that invocation's candidates only, because it claims
nothing else. `requeuedNodes` likewise counts only nodes whose CID is a
candidate, because the foreground requeue step is filtered by the
candidate CIDs in slice mode (FR-16). The hash-mismatch count that
`gatePassed` reads is
`outcomes.hash_mismatch`. Without `--yes`, the dry-run object of FR-16
carries the same `slice` object, with `candidatesAttempted: 0`,
`resolvedAfter` equal to `resolvedBefore`, `gatePassed: false` and the
refusal that a run with `--yes` would get.

### Reference manifest and the coverage query

`tests/fixtures/legacy-mainnet/manifest/resolved-atom-ids.txt.gz` and
`manifest.json`, as FR-33 defines them. The id list is about 9.7 MB of
text and about 5 MB compressed, because hashes do not compress.

The runbook's manifest query, run with `psql` from the repository root:

```sql
CREATE TEMP TABLE legacy_manifest (id text PRIMARY KEY);
\copy legacy_manifest (id) FROM PROGRAM 'gzip -dc tests/fixtures/legacy-mainnet/manifest/resolved-atom-ids.txt.gz'

CREATE TEMP VIEW legacy_manifest_state AS
SELECT m.id,
       n.id IS NOT NULL AS present,
       coalesce(jsonb_typeof(n.data_resolved->'name') = 'string'
                AND btrim(n.data_resolved->>'name') <> '', false) AS named,
       -- True when search_text holds neither the CID as written on chain
       -- nor the parser's canonical form of it.
       coalesce(
         strpos(n.search_text, substring(n.data from '^ipfs://([^/?#]+)')) = 0
         AND strpos(n.search_text,
                    coalesce(n.parse_result->'identifiers'->>'cid',
                             substring(n.data from '^ipfs://([^/?#]+)'))) = 0,
         false) AS without_cid,
       n.parse_result->'ipfs'->>'status' AS ipfs_status,
       n.parse_result->'identifiers'->>'cid' AS cid
  FROM legacy_manifest m
  LEFT JOIN kg.nodes n ON n.id = m.id;

-- Coverage. Only manifest members are counted.
SELECT count(*)                                              AS members,
       count(*) FILTER (WHERE named)                         AS named,
       count(*) FILTER (WHERE named AND without_cid)         AS named_without_cid,
       count(*) FILTER (WHERE NOT present)                   AS absent,
       count(*) FILTER (WHERE present AND NOT named)         AS unnamed,
       round(100.0 * count(*) FILTER (WHERE named) / count(*), 2)
                                                             AS named_pct,
       round(100.0 * count(*) FILTER (WHERE named AND without_cid) / count(*), 2)
                                                             AS named_without_cid_pct,
       count(*) FILTER (WHERE named AND without_cid) * 100 >= count(*) * 99
                                                             AS meets_goal
  FROM legacy_manifest_state;

-- Members that miss either condition, with the reason.
SELECT s.id, s.named, s.without_cid, s.ipfs_status,
       d.status AS document_status, d.last_outcome, d.attempts, d.deferrals
  FROM legacy_manifest_state s
  LEFT JOIN kg.ipfs_documents d ON d.cid = s.cid
 WHERE NOT (s.named AND s.without_cid)
 ORDER BY s.id;
```

AC-36 passes when `members` equals `manifest.json`'s `count` and
`meets_goal` is true. `named_pct` is reported for diagnosis and decides
nothing: a member with a name whose search text still holds its CID raises
`named` and not `named_without_cid`.

### Slice query

The runbook's slice query (FR-35), run with `psql`. `after` is the cursor
the first slice page started after, or an empty string when the slice
starts at the first node. `through` is the last node id the last slice
page printed. `revision` is the current parse revision, the
`currentRevision` that `kg-requeue-stale-parse` prints (FR-17).

```sql
\set after ''
\set through '0x…'
-- Replace 2 with the currentRevision that kg-requeue-stale-parse printed.
\set revision 2

SELECT count(*) FILTER (
         WHERE n.parse_status <> 'completed'
            OR coalesce((n.parse_result->>'revision')::int, 1) < :revision)
                                                                     AS unparsed,
       count(*) FILTER (WHERE n.parse_status = 'failed')             AS failed,
       count(*) FILTER (
         WHERE n.parse_status = 'completed'
           AND coalesce((n.parse_result->>'revision')::int, 1) < :revision)
                                                                     AS stale,
       count(DISTINCT n.parse_result->'identifiers'->>'cid')
         FILTER (WHERE n.parse_result->'ipfs'->>'status' <> 'rejected')
                                                                     AS distinct_cids,
       count(DISTINCT d.cid)
         FILTER (WHERE n.parse_result->'ipfs'->>'status' <> 'rejected')
                                                                     AS cid_rows,
       count(DISTINCT d.cid)
         FILTER (WHERE n.parse_result->'ipfs'->>'status' <> 'rejected'
                   AND d.status = 'resolved')                        AS resolved_rows
  FROM kg.nodes n
  LEFT JOIN kg.ipfs_documents d
         ON d.cid = n.parse_result->'identifiers'->>'cid'
 WHERE n.id > :'after' AND n.id <= :'through'
   AND n.data LIKE 'ipfs://%';
```

The slice is ready when `unparsed = 0` and `cid_rows = distinct_cids`.
`unparsed` counts every slice node whose parse status is not `completed`
or whose parse revision is below the current revision, treating a missing
revision as 1. Such nodes block readiness and produce `not_ready`; they
cannot be excluded by recording a smaller population. `parse_status` is
never null, and a null parse result has no `revision`, so the `coalesce`
gives it revision 1.

A node that has been requeued and not re-parsed is `pending` with a null
parse result, so it adds to `unparsed` and to no CID column. A node whose
parse failed adds to `unparsed` and is shown in `failed`: the operator
reads its stored error and fixes the cause, and rerunning the slice's
`kg-requeue-stale-parse` pages resets it when its `data` is a valid IPFS
reference (FR-17); any other failed node is requeued with
`kg-requeue-parse`. A `completed` node that still holds a parse result
below the current revision adds to `unparsed` and is shown in `stale`:
rerunning the slice's `kg-requeue-stale-parse` pages resets it. `failed`
and `stale` are diagnostics and take no part in the readiness rule. When
`unparsed = 0`, every slice node of parse kind `ipfs` holds a
current-revision parse result with an `ipfs` field, so no node's CID can
be missing from `distinct_cids`. The range is by node id, which is the
order `kg-requeue-stale-parse` pages in. A malformed `ipfs://` atom in the
range parses as plain text and has no CID; it counts as parsed once it has
been re-parsed at the current revision, which is why the slice pages are
requeued with `--kinds=ipfs,plain_string --data-prefix=ipfs://` (FR-35).

The slice snapshot of `kg-resolve-ipfs` (FR-16) uses the same node range,
the same `unparsed` rule and the same CID rule, in one statement. `$now`
is supplied by the caller. `$revision` is the constant `N` of FR-10, read
from the code, not from a flag.

```sql
WITH slice_nodes AS (
  SELECT n.parse_status,
         coalesce((n.parse_result->>'revision')::int, 1) AS revision,
         n.parse_result->'ipfs'->>'status'     AS ipfs_status,
         n.parse_result->'identifiers'->>'cid' AS cid
    FROM kg.nodes n
   WHERE n.id > $after AND n.id <= $through
     AND n.data LIKE 'ipfs://%'),
slice_cids AS (
  SELECT DISTINCT cid FROM slice_nodes
   WHERE cid IS NOT NULL AND ipfs_status <> 'rejected')
SELECT (SELECT count(*) FROM slice_nodes
         WHERE parse_status <> 'completed'
            OR revision < $revision)                       AS unparsed,
       count(s.cid)                                        AS slice_cids,
       count(d.cid)                                        AS cid_rows,
       count(*) FILTER (WHERE d.status = 'resolved')       AS resolved_before,
       count(*) FILTER (WHERE d.claim_expires_at > $now)   AS live_claims,
       coalesce(array_agg(s.cid ORDER BY s.cid), '{}')     AS cids,
       coalesce(array_agg(s.cid ORDER BY s.cid) FILTER (
         WHERE d.status = 'pending'
           AND d.next_attempt_at <= $now
           AND (d.claim_expires_at IS NULL OR d.claim_expires_at <= $now)),
         '{}')                                             AS candidates
  FROM slice_cids s
  LEFT JOIN kg.ipfs_documents d ON d.cid = s.cid;

-- resolvedAfter, after the invocation's last result write.
-- $cids is the `cids` array of the snapshot.
SELECT count(*) FROM kg.ipfs_documents
 WHERE cid = ANY ($cids) AND status = 'resolved';
```

`unparsed`, `slice_cids`, `cid_rows` and `resolved_before` equal the slice
query's `unparsed`, `distinct_cids`, `cid_rows` and `resolved_rows` on the
same data, when the query is given the same revision. A snapshot with
`unparsed > 0` is refused with `not_ready` before any claim (FR-16),
whatever its other columns say. `resolvedAfter` reads the cache table by the snapshot's CID
list, because the requeue step that follows each batch clears the parse
result of the nodes it requeues until they are parsed again.

### Public API

`display.imageUri` is new and optional. `display.image` changes from the
stored value to a gateway URL for `ipfs://` images. Both are behind
`API_ATOM_SEMANTIC_READS_ENABLED`. `API_IPFS_GATEWAY_BASE_URL` is a new API
setting. No endpoint is added and no existing field is added, removed or
renamed.

Values of existing fields change for atoms the workers re-process, whatever
the flag says, because the API maps stored rows: `rawType` (`string` to
`ipfs_uri`, `http_uri` or `json`), `classificationType`, `dataResolved`,
the stage results (the parse result gains `revision` and `ipfs`; the
classification result may gain `refinement`), stage timestamps and
attempts, and search matches. `/api/predicates` returns refined `label`
and `slug` values for lazy predicates.

### Migration notes for identity-sensitive surfaces

Atom and triple IDs stay unchanged; parser output shapes, classification
output and the predicate registry change as specified below. IID behavior
and classification slugs do not change. Each surface needs maintainer
review and this migration note before its lane merges (see "Boundary
changes").

The last column says what redeploying or re-parsing on the previous version
does to stored values. It is not a promise of reversal. Redeployment stops
the new code but does not restore previously promoted data. Re-parsing on
the previous version does not clear IPFS or vocabulary documents when that
version produces no structured document, and does not restore raw types.
Reversing those stored values requires a separately reviewed data-repair
plan; it is outside this rollback. AC-39 pins the retained values on fixed
rows.

| Surface | What changes for atoms already indexed | How it is applied | What a rollback does |
|---|---|---|---|
| Parser output shape, upstream | `ParseResult` gains the optional `resolution` field and the warning code `IPFS_UNRESOLVED`, emitted only when `ipfsResolver` is set. Output with the option unset is identical to 0.1.0. | The coordinated FR-5 package set | Restore a known previous complete Core release and its full lockfile; a parser-only downgrade leaves the runtime's pinned parser/classification graph in place. Stored promotions follow the rows below. |
| Parser output shape, persisted | `parse_result` gains the optional `revision` and `ipfs` fields and loses `hints.gatewayUrl` for IPFS atoms. For IPFS atoms the persisted structured document goes from absent to the resolved document (source `resolved_ipfs`). schema.org term atoms are parsed with `remoteFetch: false`, so their remote inspection is absent. | Re-parse | A requeue clears `parse_result`, and a re-parse on the previous version rewrites it in the old shape. This reverses the stage result only, not the promoted values in the `data_resolved` and `raw_type` rows. With a dedicated gateway configured, the previous version writes `hints.gatewayUrl` again. |
| Classification output | `https://schema.org/<term>` atoms go from `WebSite` to `DefinedTerm` (6 atoms, 59,788 triples as predicates for the top two). `caip10:eip155:` atoms go from `Thing` to `EthereumAccount` (5,007). `Thing` documents whose target matches a pattern take that type (an estimated 4% of those with a URL) and record `refinement`. No slug is added. | Re-classification when `kg-requeue-stale-parse` requeues the atom | Removing the plugin from the override list and requeueing rewrites `classification_type` and the classification result. The `DefinedTerm` document already promoted for a term atom stays; see the `data_resolved` row. |
| Predicate registry: `kg.predicates.slug` and `label` | Lazy rows whose atom has a name go from `slug = label = id` to a name-derived label and an id-suffixed slug. Seeded and edited rows are untouched. The lazy `slug = id` value is treated as a placeholder, not a predicate key. | The predicate step | Predicate refinement is retained on code rollback. Do not infer ownership from a slug suffix. Any later reversal must use recorded pre-change values and compare-and-set guards against the exact values written by refinement; rows edited afterward are preserved. The records are the `kg predicate refined` log entries (FR-27) and the export the runbook takes before the predicate step first runs. |
| `data_resolved` shape | For schema.org documents, junk keys disappear, strings are trimmed, `@context` is canonical, and non-http `url` and unusable `image` values are removed. IPFS atoms gain a document where they had `{}`. schema.org term atoms gain a `DefinedTerm` document. | Re-parse | Not restored by redeployment. A re-parse on the previous version rewrites `data_resolved` only where that version itself produces a structured document: inline JSON-LD atoms and URL atoms whose page yields one return to the raw document. IPFS documents and term documents stay, because the previous version supplies no document for them and an omitted promoted field is preserved. Reversing them needs the data-repair plan. |
| Enrichment target | schema.org documents, inline or resolved, take their target from `url`, then `sameAs`, only. A document that today targets `contentUrl`, `homepage`, `externalUrl`, `downloadUrl`, `codeRepository` or a media field gets its `sameAs` target or none, and its enrichment artifacts change accordingly. Neither planner falls back to the stored classification target, the remote final URL, the canonical id or the raw input, so a URL atom that serves a schema.org JSON document with no permitted `url` or `sameAs` loses its own address as the target. Providers receive the selected target and no other `url` or `sameAs` value of the document. Other documents are unaffected. | Re-parse, which cascades to enrichment | A re-parse on the previous version re-derives the target from that version's parse result, which for an IPFS atom has no document. Stored documents follow the `data_resolved` row. |
| `raw_type` | Chain atoms move from `string` to `ipfs_uri`, `http_uri` or `json` | Re-parse | Not restored. The previous version writes `raw_type` only for an IID, so a re-parse there leaves `ipfs_uri`, `http_uri` and `json` in place. The values were always allowed by `chk_nodes_raw_type`. Restoring `string` needs the data-repair plan. |
| Existing API response fields | `rawType`, `classificationType`, `dataResolved`, stage results and timestamps, and `/api/predicates` `label` and `slug` carry the new stored values with the semantic reads flag on or off. No field is added with the flag off. The parse result of an IPFS atom no longer carries `hints.gatewayUrl`. | Follows the rows above | Follows the rows above: the previous version keeps serving whatever stays stored. |
| Identity ladder input | With `WORKERS_IID_READ_ENABLED=true` (default off), newly typed atoms are projected by the existing ladder rules for their type | Re-classification | Requeueing with the plugin removed re-classifies the atom. Stored documents follow the `data_resolved` row. |

## Flags and events

Core has no shared flag service and no product analytics. Capabilities are
gated by documented environment settings, and observability is metrics and
structured logs.

**Settings that gate the feature**

- `WORKERS_IPFS_FETCH_ENABLED`, default `true`: all gateway traffic. Read
  at process start; changing it means recreating the parse-worker
  container.
- `WORKERS_IPFS_GATEWAYS` set to empty, with no dedicated gateway: same
  effect as disabling fetching.
- `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN`, default unset, with
  `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER`, default
  `x-pinata-gateway-token`: the secret header sent to the dedicated
  gateway (FR-36). Unset, the stack runs keyless as before. It gates
  nothing else, and it needs `WORKERS_PARSE_IPFS_GATEWAY_BASE_URL`.
- `WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT`, default `32`: the
  dedicated gateway's in-flight cap. The public gateways keep
  `WORKERS_IPFS_GATEWAY_MAX_CONCURRENT`, default `8`.
- `WORKERS_PARSE_REMOTE_FETCH`, existing, default `true`: HTTP inspection
  of URL atoms during parse, and nothing else. It no longer decides
  whether an IPFS atom is resolved: IPFS atoms always parse through the
  cache-only resolver (FR-7). Setting both switches to false disables URL
  inspection and IPFS gateway requests in the parse-worker process.
  Classification, enrichment and other network clients remain
  independently active; whole-node egress isolation requires network-level
  enforcement.
- `API_ATOM_SEMANTIC_READS_ENABLED`, existing, default `false`: the
  `display` changes only. It does not hide changed values in existing
  fields.

Document hygiene, raw-type promotion, classification changes and predicate
refinement have no switch. They are deterministic and take effect when an
atom is next parsed.

**Metrics**

| Metric | Labels | Counts |
|---|---|---|
| `atom_workers_ipfs_fetch_total` | `gateway`, `outcome` | One per gateway request, by FR-13 outcome code |
| `atom_workers_ipfs_cache_total` | `result` (`hit`, `miss`, `corrupt`) | One per cache read during parse |
| `atom_workers_ipfs_documents_total` | `outcome` (`resolved`, `counted`, `deferred`, `released`, `unavailable`, `stale`) | One per CID attempt, by FR-13 result; `stale` is a refused write (FR-31) |
| `atom_workers_ipfs_requeued_nodes_total` | none | Nodes requeued by the requeue step |
| `atom_workers_predicate_labels_refined_total` | `result` (`refined`, `slug_conflict`) | Rows handled by the predicate step |
| `atom_workers_ipfs_pending_documents` (gauge) | `kind` (`new` for `deferrals = 0`, `deferred` otherwise) | Rows with `status = 'pending'`, sampled each tick |

Per-gateway circuits appear in the existing `atom_workers_breaker_*`
gauges. Logs name gateways by host and never include a full gateway URL
or the dedicated gateway token. No log entry, metric label or report
field carries a gateway's `Content-Type` or a raw `Retry-After` value; a
cooldown is logged as its parsed number of seconds (FR-37, item 4). No metric gains a label for the token or
for whether one is set; an operator sees a rejected key as status 401 or
403 in the `kg-resolve-ipfs` report's per-host counts and as
`gateway_error` in `atom_workers_ipfs_fetch_total`.

**Log entries**

- `kg predicate refined`, `info`, one per refined row, with `predicateId`,
  `label` and `slug` as written (FR-27). The label is a public atom name.
  This is the only new log entry with a fixed contract; it is the record a
  later reversal would compare against.

## Boundary changes

- **Database schema and migration.**
  `packages/database-kg/src/schemas/kg/ipfs_documents.ts` (new, including
  the retry and claim columns), `schemas/kg/index.ts` (export),
  `schemas/kg/nodes.ts` (one partial index), and the generated
  `packages/database-kg/drizzle/0006_*.sql` with its `drizzle/meta/` files.
  Reason: the cache, retry and ownership state (D2) and the lookup that
  requeues atoms. Committed migrations `0000` to `0005` are not edited.
- **Dependency manifests and lockfile.** Root `package.json`,
  `services/workers/package.json`, `services/atom-services/package.json`,
  `packages/atom-rules-engine/package.json` and `packages/types/package.json`
  use the coordinated exact FR-5 table wherever declared, together with
  `bun.lock`. Only the five target package records change from pinned PR
  dd83669; no forced overrides or new third-party package are introduced.
  The existing dependency audit remains a separate unresolved acceptance risk.
- **Root `package.json` scripts.** `test:conformance` gains the two new
  suite paths and `tests/ipfs-gateway-secrecy.test.ts`. Reason: the suite
  list is explicit, and AC-9 needs a test that imports both the worker's
  parse mapping and the API's detail mapping.
- **Compose and environment.** Update `docker-compose.yml` to pass the
  FR-18 settings, the dedicated gateway setting and
  `API_IPFS_GATEWAY_BASE_URL` into their consumers, preserving code
  defaults. Reason: the file names every variable a container receives and
  has no `env_file`, so the off switch, the rates, the dedicated
  gateway and its token are otherwise unreachable from the operator's
  `.env` (FR-32). The FR-18 settings include the dedicated gateway's
  token, its header name and its in-flight cap; the token is passed to
  the worker services only, by reference, with an empty default.
  `docker-compose.published.yml` inherits the block and is not edited.
  `example.env` gains the token and its header name with empty values and
  a comment, the two lines given under "Data and interface changes".
  Reason: the owner asked for them there, and a secret setting should be
  discoverable beside the other optional keys. No other line of
  `example.env` changes.
- **New secret setting.** `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN` is the
  first secret this change introduces. It is optional and unset by
  default, so the default stack still needs no account and no key.
  Reason: a keyed dedicated gateway cannot be used without it (decision
  6). It is read in `services/workers/src/shared/config.ts` and sent by
  `services/workers/src/core/ipfs-resolver.ts` (new) only.
- **CI.** `.github/workflows/ci.yml`: the existing "Validate compose
  config" step also runs
  `REQUIRE_DOCKER_COMPOSE=1 bun test tests/compose-env.test.ts`. Reason:
  AC-37 needs the `docker compose` CLI, which that step already uses. No
  other workflow change.
- **Lease semantics.** `packages/database-kg/src/actions/processing.ts`:
  `requeueNodeProcessingStage` locks the node before its lease check
  (FR-15). Reason: the new periodic requeue would otherwise make the
  existing race routine.
- **Identity-sensitive and public surfaces.** These are the review
  boundaries `CONTRIBUTING.md` and the repository guide name, even where
  the change is a compatible addition:
  - Upstream exports, listed under "Upstream exports": parser output shape
    (`ParseResult.resolution`, `IPFS_UNRESOLVED`), the `headers` and
    `signal` options of `fetchRemoteBytes`, and the classification
    plugin and matchers.
  - Core parse files: `services/workers/src/core/parse.ts`,
    `src/core/legacy-document.ts` (new), `src/core/ipfs-verify.ts` (new),
    `src/core/structured-targets.ts`, `src/kg/atom-parsing/index.ts`,
    and `src/shared/config.ts` for the move of the dedicated gateway out
    of `parseOptions`. Reason: FR-7 to FR-10 and FR-19 to FR-21 change
    persisted parser output, including the removal of `hints.gatewayUrl`
    from IPFS parse results.
  - Core classification files:
    `services/atom-services/src/service/runtime.ts`,
    `services/workers/src/core/classification.ts`,
    `src/core/enrichment.ts`, `src/kg/atom-classification/index.ts`.
    Reason: FR-22 to FR-26 change classification output, the target both
    planners derive and the classified input providers receive.
  - Core predicate files:
    `packages/database-kg/src/actions/predicate-labels.ts` (new) and
    `services/workers/src/core/predicate-slug.ts` (new). Reason: FR-27
    changes the public predicate registry.
  - Public API: `services/api/src/atom-view.ts`,
    `services/api/src/config.ts`, `docs/openapi.yaml` and
    `docs/api-reference.md`. Reason: FR-28, and the changed values of
    existing response fields listed in the migration notes.
  - Repository automation: `scripts/smoke-index.sh` (FR-30), together with
    the Compose and CI entries above.

  L1/L2 and the affected Core lanes require explicitly agreed issue scope
  before implementation, then maintainer review and migration notes before
  merge; unanswered defaults do not authorize these boundaries. The
  affected Core lanes are L3 (database schema), L4 and L5 (persisted
  parser output), L6 (lease semantics, Compose, CI), L7 (predicate
  registry), L8 (classification output), L9 (public API) and L10
  (repository automation). L1 and L2 need their issue in
  `0xIntuition/packages`; the Core lanes need theirs in
  `0xIntuition/intuition-core`. L11 touches documentation only and follows
  the lanes it documents.
- **Not changed.** `bunfig.toml`,
  `scripts/guard-supply-chain-policy.mjs`, Dockerfiles,
  `docker-compose.published.yml`, `docker-compose.datastores.yml`, Cargo
  manifests,
  `packages/database-kg/src/seeds/predicates.ts`, the identity actions and
  `packages/contracts`. `example.env` changes by the two lines named
  above and nothing else. New settings have defaults in code, are named in
  `docker-compose.yml`, and are documented in `docs/configuration.md`.

## Security and privacy

**Trust boundaries.** Gateways are untrusted. Document contents are written
by whoever created the atom and are untrusted. Gateway URLs come from
operator configuration, and so does the dedicated gateway token. The
token authenticates Core to the dedicated gateway; it does not make that
gateway trusted, and every block it returns is verified like any other.
The API serves document fields to clients.

**Controls.**

- **Content integrity.** A block is stored only if its sha2-256 equals the
  digest in the on-chain CID, and it is rechecked on every cache read. A
  gateway cannot inject or alter graph content. A mismatch is never stored,
  is counted, and trips that gateway's circuit.
- **SSRF.** Every gateway request goes through the parser's validated,
  DNS-pinned transport with the existing private-network and plain-HTTP
  guards, and redirects are not followed. Core never fetches a document's
  `image`. A schema.org document's `url` or `sameAs` is handed only to
  existing enrichment providers under their existing policy, never when it
  is a schema.org term URL, and no other field of such a document is
  handed to them. Two controls enforce this, because the selector alone
  does not (FR-26): neither planner falls back to another source of a
  target for such a document, and the classified input handed to providers
  carries the selected target as its only `url`, with the document's own
  `url` and `sameAs` removed. A document therefore cannot hand a provider
  a URL the selector rejected. This change adds no provider-transport or
  redirect policy: a provider that follows a redirect from a valid,
  non-vocabulary target to a schema.org page is outside this change and
  goes to the follow-up (non-goal 20). The stateless paths of
  `services/atom-services` keep today's behavior and belong to the same
  follow-up.
- **Egress switches.** `WORKERS_PARSE_REMOTE_FETCH=false` stops the parse
  stage's HTTP inspection of URL atoms, as it does today. It does not stop
  the resolve loop, which runs in the same process and is governed by
  `WORKERS_IPFS_FETCH_ENABLED` alone (FR-7). The parse stage itself makes
  no request for an IPFS atom under either value, because its resolver
  reads the cache only. Setting both switches to false disables URL
  inspection and IPFS gateway requests in the parse-worker process.
  Classification, enrichment and other network clients remain
  independently active; whole-node egress isolation requires network-level
  enforcement. The switches are therefore a way to turn two request
  classes off, not an isolation control: a URL atom parsed with remote
  fetching off is still handed to the classification engine, which can
  fetch it, and enrichment providers make their own requests (see "Egress
  outside the parse worker" under "What exists today").
  `docs/configuration.md` offers disabling remote parse fetching as an
  alternative to network-level egress allow-listing today; after this
  change it names both settings, says what they cover and says that
  isolation needs the network-level control. AC-22 proves that with both
  `false` there is no request from the parse and IPFS resolve loops, and
  asserts nothing about classification or enrichment.
- **Resource limits.** Blocks are capped at 256 KiB by default. Reading
  stops one byte past the cap, and that byte only detects overflow: a
  body longer than the cap is rejected before it is hashed, even when it
  matches its CID. Requests per gateway are rate limited and
  capped in flight. A CID costs at most 8 counted attempts, and a gateway
  cannot spend them with error pages: a response is classified by its
  status before its size, so a 429 or 5xx with a body over the cap is a
  gateway-level outcome and is never counted (FR-13). Deferred
  attempts are not bounded in number, because a gateway failure is never
  treated as an answer, but they are bounded in rate: the delay doubles
  from 30 s to a 6-hour cap. A continuously deferred CID can incur up to
  thirteen attempts in its first 24 hours; after its backoff reaches the
  six-hour cap, attempts are separated by at least six hours. Each
  attempt requests each gateway at most once, and request durations,
  cooldowns and circuit waits can only reduce this rate. The thirteen
  attempts start at 0, 30, 90, 210, 450, 930, 1,890, 3,810, 7,650,
  15,330, 30,690, 52,290 and 73,890 seconds (AC-17); the cap is reached
  at the eleventh deferral, about 8.5 hours in, and from then on the
  rate is at most four attempts a day. Such a row is claimed only after
  every row that was never deferred.
- **Residual risk.** An attacker who creates atoms with CIDs that nobody
  hosts spends on-chain fees for that bounded request rate and cannot slow
  the parse stage. Each such request is a timeout that counts toward a
  gateway's circuit, so a burst of them can open a circuit for one reset
  period (60 s by default). New documents are claimed first and are the
  probe that closes it. A dedicated gateway that answers 404 for missing
  content removes the exposure; settling such CIDs on the default pool is
  an open question.
- **Claim ownership.** A result write needs the live claim token, so a
  stalled or duplicated worker cannot overwrite another owner's result.
  Shutdown uses the same guard: a process releases only its live claims
  and leaves a row whose claim has expired untouched, so an exit can
  never clear a successor's claim.
  The stored block is verified regardless of who writes it.
- **Stored content.** `url` is kept only as http(s). `image` is kept only
  as http(s), `ipfs://` or a capped `data:image/` value. The API returns an
  `ipfs://` image only after a character-class check and never returns
  other schemes.
- **Secrets.** One new secret exists: the dedicated gateway token
  (`WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN`, FR-36). It is optional and
  unset by default. Its data class is a credential for a third-party
  service, and these controls follow (FR-37):
  - *Where it goes.* Core sends it as one request header to the dedicated
    gateway and to no other host: never to a public pool gateway, never
    when no dedicated gateway is set (that configuration fails startup),
    and never after a redirect, because redirects stay at zero. It is
    never written into a URL, so it cannot reach a gateway's access log
    as a query string or Core's own URL handling.
  - *Where it is kept.* In the process environment and in the `ipfs`
    section of `WorkerConfig`, and nowhere else. It is not in
    `parseOptions`, not in any table, and not in any committed file.
    Serializing the configuration gives `[redacted]`.
  - *Where it must not appear.* Logs, metric labels, errors (the startup
    validation error included), `parse_result`, `kg.ipfs_documents`,
    `kg-resolve-ipfs` reports, API responses and the output of tests and
    CI. AC-42 searches all of them for a sentinel value, including after
    a gateway echoes the header back.
  - *What comes back.* A gateway is untrusted and can reflect the header
    into its response. `fetchRemoteBytes` returns the response's
    `Content-Type`, `Retry-After` and bytes as received, because Core
    needs them unaltered to verify a block; it copies no request value
    into its own diagnostics, errors or logs (FR-3). Core keeps the three
    inside the resolver: it compares the `Content-Type`, parses
    `Retry-After` to a delay, discards any body that is not a verified
    block, and reports only the parsed delay or the presence of
    `Retry-After`, never a raw value (FR-37, item 4).
  - *Compose.* `docker-compose.yml` passes it by reference with an empty
    default, to the worker services only, and `example.env` lists it
    empty. `docker compose config` prints interpolated values, this one
    included; the runbook says not to share that output.
  - *Scope of the key.* The runbook tells the operator that the key
    needs read access to arbitrary CIDs. A leaked key lets its holder
    read through the operator's gateway at the operator's cost; it gives
    no access to the node or the graph. Rotation is an `.env` edit and a
    container recreation, with nothing stored to scrub.
  - *Transport.* The existing guard denies plain HTTP and private
    addresses by default, so the header travels over HTTPS unless the
    operator has relaxed that guard outside the default stack
    (non-goal 19).

  The token must not be placed in the gateway URL, and the warning
  against a credential in that URL still applies:
  an operator may put a credential
  in a dedicated gateway URL, so the URL is handled as a secret too. Core omits
  `ipfsGatewayBaseUrl` from the options passed to `parseAtom` and omits
  `hints.gatewayUrl` from persisted IPFS parse results. Only the resolve
  loop receives the configured gateway URLs; persisted gateway provenance
  contains the host only. This closes the path that exists today, where
  the URL is stored in `kg.nodes.parse_result` and returned by the detail
  API with semantic reads on or off. Logs, metric labels, the
  `kg-resolve-ipfs` report and `kg.ipfs_documents.source_gateway` carry
  hosts only. A node that ran with a dedicated gateway before this change
  holds the URL in existing parse results until those atoms are re-parsed;
  the backfill re-parses all of them, including an atom that was under a
  lease when its page ran, which `kg-requeue-stale-parse` retries until it
  is reset, and a valid IPFS atom whose parse is `failed` or `skipped`,
  which the same scans select (FR-17), and the runbook counts the remainder
  with `SELECT count(*) FROM kg.nodes WHERE parse_result->'hints' ? 'gatewayUrl'`.
  An operator whose URL held a credential rotates it after that count
  reaches zero, because the value was already served.
  `API_IPFS_GATEWAY_BASE_URL` is the opposite case: FR-28 writes it into
  `display.image` for every client, so it is public by design and
  `docs/configuration.md` says it must not hold a credential. The Compose
  file passes gateway URLs and the gateway token by reference to the
  operator's environment and contains no credential.

**What a consumer can trust.** CID verification of a promoted document is
attested only when the current `parse_result.ipfs.status` is `resolved` and
its current `structuredDocument.data` produced that normalized
`data_resolved`. An existing value retained without such evidence has no
verification guarantee. `raw_type`, the presence of `data_resolved`, and
successful verification of a non-document block alone establish none.

"Produced" has one test: normalizing the parse result's current
`structuredDocument.data` by FR-19 yields the stored `data_resolved`. The
retained case is real. `completeNodeProcessingStage` keeps a promoted field
that a completion omits (FR-34). A node that ran an earlier version with
`WORKERS_PARSE_IPFS_GATEWAY_BASE_URL` set may hold documents promoted from
gateway responses nobody checked. Such a document survives a re-parse that
finds no cache row, a rejected CID, an unavailable document or a verified
block that is not a document, while FR-9 sets the atom's `raw_type` to
`ipfs_uri` all the same. This change clears no such value (FR-34); the
rule is how a consumer tells an attested document from a retained one.

Retaining is all this change does with such a value. Enrichment reads the
stored parse result and does not re-run parse, so without a condition an
enrichment-only retry would normalize the unchecked document held in an
older parse result and write it again, changing its values. FR-20 closes
that path: for an IPFS atom, enrichment completion supplies a document and
search text only when the current parse result records
`ipfs.status = 'resolved'` and a structured document of source
`resolved_ipfs`, which only a parse that read a verified block writes
(FR-7, FR-8). An older IPFS parse result needs a new verified parse before
its document is promoted. AC-25 proves both halves.

Where the rule holds, the bytes behind the document match the atom's CID
and nothing more. The claims inside are author-asserted: a `name`, `url`
or `image` can impersonate anything. Clients must render images only in
image elements and treat `url` as an untrusted link. This change itself
promotes no unverified content, at parse completion or at enrichment
completion (FR-7, FR-20), so it adds no `verified = false` state to
interpret. That holds for every supported deployment because L4 and L5
deploy as one unit: the normalizer never runs at parse completion beside
the parser's own unchecked gateway fetch (see "Order" under "Rollout and
rollback"; AC-25 proves it on the combined head).

**Privacy.** `Person` and `Organization` documents may contain an `email`
or `identifier` the author published on IPFS. Core stores them as published
and adds no new class of personal data, no user accounts and no tracking.
The reference manifest holds public atom ids only.

## Rollout and rollback

**Before any lane starts.** The issues named under "Boundary changes" are
opened and their scope agreed. Defaults in the open questions table keep
this document complete; they are not that agreement.

**Order.** The five FR-5 packages form one coordinated release unit. The
published release plan orders pipeline-runtime, parser, enrichment,
classification, then atom-runtime so exact companion prereleases are available
before their consumers. Core installs that full set and frozen lock together;
no parser-only substitution is supported. L4 and L5 remain one deployment unit.
Before activation, stop/drain all old parse/classification/enrichment processes
and confirm they have exited; changing desired replicas/configuration alone
does not prove no stale worker can still complete a claim. Existing run guards
reject a replaced run, but an old process that still owns its run can write old
semantics. Apply the ordered migration before new workers start; retain the
expanded schema on code rollback.

The deployment unit is needed because L4 normalizes any structured
document at parse completion (FR-20) while only L5 replaces the parser's
own gateway fetch with the cache-only resolver (FR-7). L4 on its own, on a
node with `WORKERS_PARSE_IPFS_GATEWAY_BASE_URL` set, would normalize and
promote a gateway response nobody checked, which Goal 8 rules out. The
unit is enforced in three ways:

1. L4 and L5 stay separate tickets with separate reviews. Both are
   merged into one integration branch, L4 first, and that branch merges
   into `main` once.
2. The branch merges only after the acceptance criteria of both lanes
   pass on its head, including the deployment-unit clause of AC-25.
3. A supported deployment is a commit on the first-parent history of
   `main`, a release tag, or an image published from either. None of
   them contains L4's normalizer without L5's cache-only resolver, and
   AC-25's history clause checks `main` after the merge.

After a node deploys a version, each behavior in it reaches an atom when
that atom is next parsed.

**Fresh node.** No operator action. Atoms parse immediately as `pending`,
the loop resolves their documents in the background, and each atom is
requeued and re-parsed when its document arrives: the requeue step runs
after every batch (at most 50 documents on the default pool), however
long the backlog. Until
then an atom shows its CID, as it does today.

**Node that already parsed these atoms.** Commands run from
`services/workers` as `bun run command <verb>`.

Before deploying, export the predicate registry and keep the file:
`\copy (SELECT id, slug, label, updated_at FROM kg.predicates ORDER BY id) TO 'predicates-before-refinement.csv' CSV HEADER`.
The predicate step can refine already-named lazy rows on its first tick, so
this export must precede deployment. Local sparse-case success is not a deployed
acceptance claim or an unconditional overload/restart guarantee.
It is the record of pre-change values that any later reversal needs.

**Gateway for the backfill.** The runbook recommends a keyed dedicated
gateway, for example a Pinata dedicated gateway, for the mainnet
backfill. The operator sets `WORKERS_PARSE_IPFS_GATEWAY_BASE_URL` to the
gateway's base URL and `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN` to its
gateway key in `.env`, then recreates the worker containers. The runbook
says, in these terms:

- The key goes in the token setting and never in the gateway URL: not in
  its user info, not in its path and not as a query parameter such as
  `pinataGatewayToken`. Core sends it as a request header to the
  dedicated gateway only.
- The gateway key needs read access to arbitrary CIDs, not only the
  account's pins. A dedicated gateway serves only the account's own pins
  unless such a key is sent, and almost none of the legacy CIDs are
  pinned to an operator's account, so without it the gateway answers 401
  for nearly every document.
- The header name defaults to `x-pinata-gateway-token`. For another
  provider, set `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER`; for an
  `Authorization` header, the token value includes its scheme, for
  example `Bearer <key>`.
- The evidence for the dedicated default of 20 requests per second, as
  measured on 2026-11-25 against a Pinata dedicated gateway with mainnet
  legacy CIDs: 512 of 512 warm CIDs verified at 623 ms median and 789 ms
  p95; a ramp to about 29 requests per second with no 429 in 1,540
  requests; and a cold run of 1,490 CIDs at 19.8 requests per second with
  1,474 verified, no mismatch, no 429, 667 ms median, 880 ms p95 and 16
  transient connection errors that did not recur.
- The default public pool stays behind the dedicated gateway as a second
  source. Setting `WORKERS_IPFS_GATEWAYS` to empty uses the dedicated
  gateway alone, which is the faster of the two estimates under
  "Throughput".
- The slice gate below is run with the keyed gateway configured. The
  foreground command of step 5 reads the same gateway settings, the token
  included, from its environment. In the slice report, a 401 or 403 count
  under the dedicated host means the key is missing, wrong or lacks read
  access to arbitrary CIDs; fix it before the full backfill.
- `docker compose config` prints the token with the rest of the rendered
  environment. Do not share that output.

After deploying and running the standard migration, steps 2 to 7 are the
slice gate (FR-35):

1. `kg-requeue-stale-parse --kinds=ipfs,plain_string --data-prefix=ipfs:// --limit=1000`
   without `--yes`, to see the first page. Note the `currentRevision` it
   prints; the slice query needs it.
2. For the slice gate, disable fetching in every background parse-worker
   process while keeping parsing active: set
   `WORKERS_IPFS_FETCH_ENABLED=false` and recreate every parse-worker
   container. Parsing, cache reads, the requeue step and the predicate
   step keep running.
3. Requeue a slice of 5,000 atoms: five pages of
   `kg-requeue-stale-parse --kinds=ipfs,plain_string --data-prefix=ipfs:// --limit=1000 --yes`,
   each started after the `nextCursor` of the page before. The kinds and
   the prefix select every stale node whose `data` starts with `ipfs://`,
   malformed URIs included, which is the set the slice query counts. A
   page returns only when every node it selected is reset: a node under a
   live lease is retried every reconcile interval, without being forced,
   until its lease ends. If a page is interrupted it exits 1 and prints a
   `resumeCursor`; rerun that page with `--after=<resumeCursor>` (or
   without `--after` when it is `null`) before going on. Record the cursor
   the first page started after and the `nextCursor` the fifth page
   printed.
   For bounded smoke window B, use its first non-empty page as the entire
   slice, retain that page's last selected id as `slice-through`, and do
   not replace it with an empty page's cursor; record the actual
   distinct-CID population at step 4. The five-page procedure applies to
   the full mainnet dataset. A page's last selected id is the
   `nextCursor` it prints; an empty page prints `nextCursor: null`, which
   says the scan has ended and is never a bound. On any other node whose
   scan ends before the fifth page, the same rule holds with the last
   non-empty page in place of the first (FR-35).
4. Wait until all selected slice atoms have completed parsing and their
   distinct CID rows exist: run the slice query, with `revision` set to
   the `currentRevision` from step 1, until `unparsed = 0` and
   `cid_rows = distinct_cids`. `unparsed` counts every slice node whose
   parse is not `completed` at the current revision, so a failed parse or
   a node that still holds an old parse result keeps the slice not ready,
   and no smaller population can be recorded around it. If `failed` is
   above zero, read the node's stored parse error and fix the cause, then
   rerun the pages of step 3: they also reset a failed or skipped node
   whose `data` is a valid IPFS reference (FR-17). A failed node the
   pages do not select, such as a malformed `ipfs://` URI, is requeued
   with `kg-requeue-parse <node id>`. If `stale` is above zero, rerun the
   pages of step 3. A slice that cannot be made ready is not
   gated: start a new slice at step 3 with the next pages. Record
   `distinct_cids` as the original population of the slice. It is recorded
   once, the first time the slice is ready, and is not recorded again on a
   retry.
5. Enable fetching only for the foreground command. With the bounds
   recorded in step 3 and the population recorded in step 4, run
   `WORKERS_IPFS_FETCH_ENABLED=true bun run command kg-resolve-ipfs --slice-after=<cursor> --slice-through=<last node id> --slice-population=<original population>`
   without `--yes` and read the snapshot: `refusal` must be `null` and
   `candidateCount` is the number of CIDs the run will attempt. Then run
   the same command with `--yes` and read the report. Each invocation
   selects only the unresolved CIDs of that slice, snapshots its due
   candidates and attempts each one at most once. The foreground process
   is the only one sending gateway requests, so the report's rates and
   status counts describe one process's budget.
6. This slice run gates the full backfill. Continue only if the command
   exited 0, the report's `slice.gatePassed` is true, its
   `originalPopulation` equals the population recorded in step 4, and
   `projectedHoursRemaining` is a number the operator accepts. A null
   estimate cannot satisfy this step. The estimate covers every unresolved
   `ipfs://` CID on the node (`estimatedRemainingCids`), including atoms
   not yet requeued, at the throughput this invocation measured; it
   excludes future retry delays, and a retry that resolved only a few
   documents measures throughput poorly, so read the first run's figure
   beside it. `remainingPending` is not the size of the backfill: at this
   point it counts the slice's cache rows only. `gatePassed` means the
   invocation attempted every candidate, `resolvedAfter × 100` is at least
   `originalPopulation × 99`, and the hash-mismatch count is zero. An
   empty or incomplete slice report cannot pass: the resolved count is
   compared with the original population, not with the number attempted,
   and a refused or zero-candidate invocation exits 1.
   Otherwise lower the rate, fix the pool or add a keyed dedicated
   gateway, and retry. Keep the original slice bounds and population: do not record
   them again. Run `kg-resolve-ipfs --retry-deferred --yes`, wait until
   the slice query again reports `unparsed = 0` and
   `cid_rows = distinct_cids` (the background workers re-parse the atoms
   whose documents the last run resolved), and repeat step 5 with the same
   three values. The retry attempts only what is still unresolved and due
   in the slice, and passes on the same rule against the original
   population. A CID with a counted answer becomes due again when its
   backoff passes, 5 minutes after the first. If a retry has no candidate,
   it cannot pass; to gate a changed pool, start a new slice at step 3
   with the next pages.
7. Resume background fetching after the gate: set
   `WORKERS_IPFS_FETCH_ENABLED=true` and recreate every parse-worker
   container.
8. Start a new scan with `--kinds=ipfs,url,json`, no `--after` and no
   `--data-prefix`, then page using that scan's `nextCursor` until its
   selection is empty. Start another new scan with
   `--kinds=plain_string --data-prefix=caip10:` and no `--after`, and page
   it to exhaustion. Do not reuse either scan's cursor for the other;
   current-revision atoms already handled by the slice are excluded
   automatically. The slice scan's cursor and its `ipfs://` prefix are not
   carried into this step either: stale URL and JSON atoms have ids on
   both sides of the slice cursor, and the prefix excludes them. As in
   step 3, each page returns only when every node it selected is reset,
   and its `nextCursor` is the `--after` of the next page of the same
   scan; an interrupted page is rerun from its `resumeCursor`. No node is
   left behind for a lease. The first scan also selects every `failed` or
   `skipped` node, anywhere on the node, whose `data` is a valid IPFS
   reference, and resets it with its attempts back to zero (FR-17), so an
   atom whose earlier parse ran out of attempts needs no per-node
   command. Every completed IPFS atom and every such failed or skipped
   one is therefore re-parsed. A failed node whose `data` is a malformed
   URI or a rejected reference is not selected; it cannot resolve to a
   document and is not a manifest member. The worker's loop completes the
   backfill unattended, through rate limits and outages. The full
   backfill is not complete while a valid IPFS node remains `failed` or
   `skipped`; step 9 checks it.
9. Run the manifest query and the other measurement queries in the runbook
   (AC-36). The backfill meets Goal 1 when `meets_goal` is true. Rows
   still pending with `deferrals > 0` are documents no gateway answered
   for; the second manifest query lists them, along with any member whose
   search text still holds its CID. The count of parse results that still
   carry `hints.gatewayUrl` must be zero, and a dry run of
   `kg-requeue-stale-parse --kinds=ipfs,url,json` must list no node.
   That dry run is also the completeness check of step 8: it lists every
   valid IPFS node whose parse is `failed` or `skipped`. If it lists one
   after the scans of step 8 and the workers have drained the parse
   queue, the node's parse failed again: read its stored parse error, fix
   the cause and run the first scan of step 8 again. The backfill is not
   complete until the dry run lists no node.

**Throughput.** The parse stage makes no request, so its speed is
unchanged. Resolution is bounded by the pool, not by `WORKERS_CONCURRENCY`.

| Pool | Rate | 146,957 CIDs |
|---|---|---|
| Default, both gateways healthy | 2 requests per second | about 20 hours |
| Default, one gateway throttled or down | 1 request per second | about 41 hours |
| Default, raised to 3 per gateway after a clean slice run | 6 requests per second | about 7 hours |
| Keyed dedicated gateway alone (`WORKERS_IPFS_GATEWAYS` empty), default settings | 20 configured; about 18 to 19 effective | about 2.2 hours |
| Keyed dedicated gateway ahead of the default public pool, default settings | 22 configured; about 16 to 17 effective | about 2.5 hours |

Fetching is on by default against the two public gateways at 1 request
per second each. The runbook recommends a keyed dedicated gateway for the
mainnet backfill, and it tells the operator to raise
`WORKERS_IPFS_GATEWAY_RPS` above 1 only after a slice gate has passed.

**Dedicated gateway: in-flight cap and batch.** Revision 9 estimated
"about 2 hours" at 20 requests per second. Two parts of that design could
not deliver it, and both are changed.

The in-flight cap. At the measured 650 to 880 ms per request, 8 requests
in flight complete 9 to 12 per second, whatever the configured rate. The
dedicated gateway therefore has its own cap,
`WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT`, default 32; 20 requests
per second need 13 to 18 in flight. The public gateways keep a cap of 8.
AC-44 proves at least 18 requests per second at 650 ms with the defaults,
and that a cap of 8 falls short.

The batch. A batch ends only when every row has a result, and nothing is
claimed while the requeue and predicate steps run, so each batch costs a
gap: its slowest last answer plus the two steps. The token bucket holds
one second of tokens, so a gap of up to one second is free and the rest
is lost. With a gap of a second or more, a batch of `B` rows on a pool
of rate `R` takes about `(B − R) ÷ R` seconds to dispatch, plus the gap:

| Pool | Batch | Dispatch | Gap | Effective rate |
|---|---|---|---|---|
| Dedicated alone, fixed batch of 50 | 50 | 1.5 s | about 1.1 s: 0.9 s for the slowest answer (p95 880 ms) and about 0.2 s of steps | about 19 per second |
| Dedicated ahead of the default public pool, fixed batch of 50 | 50 | 1.3 s | about 6 to 8 s: about 2 CIDs of each batch go to `gateway.pinata.cloud`, which took 6.1 s median and 7.7 s p95 | about 6 per second, about 7 hours |
| Dedicated alone, batch sized from the rates | 500 | 24.0 s | 1.9 to 3.9 s: 0.9 s for the slowest answer and 1 to 3 s of steps for about 500 nodes | 17.9 to 19.3 per second, 2.1 to 2.3 hours |
| Dedicated ahead of the default public pool, batch sized from the rates | 550 | 24.0 s | 8.7 to 10.7 s: 7.7 s for the slowest public answer and 1 to 3 s of steps | 15.9 to 16.8 per second, 2.4 to 2.6 hours |

A fixed batch of 50 does not hold the dedicated gateway alone much below
its rate. It does hold the configuration an operator gets by adding a
keyed gateway and leaving the public pool at its default: by the dispatch
rule of FR-12 a CID goes to a public gateway whenever the dedicated one
has no free token, and every batch of 50 then waits for a public answer
that takes seconds. A single hung request does the same to any pool, for
up to the request timeout. The batch is therefore sized from the
configured rates (FR-14): about 25 seconds of dispatch, so the gap is
paid once per 500 or 550 documents instead of once per 50. On the default
pool the batch is still 50 and nothing changes.

The effective backfill estimate with a keyed dedicated gateway at its
defaults is about 2.2 hours with that gateway alone and about 2.5 hours
with the default public pool behind it, for 146,957 CIDs. The step time
of 1 to 3 seconds per batch is an assumption, not a measurement; the
latencies are measured. About 1% of requests in the cold run were
transient errors; each defers its CID for 30 seconds and adds one request,
which changes neither figure. The slice run of step 5 replaces the
estimate with a measured `projectedHoursRemaining`.

These are planning figures, not promises. Both default gateways describe
themselves as for testing or light use, and an earlier burst test saw 21%
of requests rate limited. The slice run measures the real rate, and its
report turns that rate into `projectedHoursRemaining` for every unresolved
CID on the node, requeued or not. A foreground run that finds every
gateway cooling down or failing stops with exit status 1 and a partial
report rather than waiting; rerun it when the cooldown has passed. One default
gateway took 6 s per request, which is why the public in-flight cap is 8.
The cache is about 45 MB for the current documents.

**Turning it off.** Set `WORKERS_IPFS_FETCH_ENABLED=false` and recreate the
parse-worker container; shutdown cancels queued and in-flight gateway work.
Cached documents keep serving and pending atoms stay pending.
`WORKERS_PARSE_REMOTE_FETCH=false` does not turn gateway requests off: it
stops URL inspection only (FR-7). Setting both switches to false disables
URL inspection and IPFS gateway requests in the parse-worker process.
Classification, enrichment and other network clients remain independently
active; whole-node egress isolation requires network-level enforcement.
A rate or gateway change takes the same step as the off switch: edit the
operator's `.env`, then `docker compose up -d workers-parse`.

**Migration and rollback gate.** Preserve a pre-refinement registry export
before any new worker starts, including when IPFS fetching is disabled. Migration
0006 creates a new cache table, its pending index, and a non-concurrent expression
index on existing `kg.nodes`. Drizzle applies it in a transaction: the nodes index
acquires ShareLock, can wait behind writers and blocks conflicting writes until
commit. Its duration depends on table size/contention; a 200-row predicate page
limit has no bearing on this DDL. Rehearse on a populated representative copy,
record writer-wait and held-lock upper bounds separately, and plan an approved
writer pause/lock window. Do not treat a small synthetic measurement or successful
empty-table migration as an online production-lock guarantee. Confirm migrations
0000–0005 remain ordered/unchanged and 0006 is pending exactly once. No down
migration or blanket predicate/data reset is part of rollback.

**Rollback readiness and safe stop.** No complete known-good immutable V2 release
set (all six image digests, provenance, configuration and schema compatibility)
has been demonstrated. Do not prescribe a tag or parser-only downgrade as a
recovery. Prior main `a402f880600f92969dc8fb013ca0f69fc9a02420` was a local
source-based retention rehearsal only: it restores the older classifier crash.
Published RC2 predates compatible IID parsing. The dependency-only ancestor
retains data but restores predicate starvation. None is an approved fallback.

Hold rollout and stop/drain every parse replica and ad-hoc executor/writer when
refinement must stop. Parse and the resolver share a process; disabling fetching,
URL inspection or the gateway pool does not stop predicate refinement. Stop also
suspends parsing, CID resolution and requeue. Compose dependencies can restart
parse when classifier/enrichment start, so verify actual process exit, closed KG
sessions and claim/run ownership, and absence of continuing refinement. Stale
workers with valid claims can still write old semantics; replaced-run guards do
not make mixed releases safe. Preserve backups, exports and expanded schema.
Forward-fix is the default recovery direction. Continuing an already healthy
matching classifier on parsed backlog needs separately approved isolation.
A full rollback requires owner-selected, rehearsed complete compatible digests;
there is no such deployment recipe proven here. No down migration or reset is
recommended. The following retained-data observations are local source rehearsal
evidence, not evidence of a known-good deployed rollback release.

Redeployment stops the new code but
does not restore previously promoted data. Re-parsing on the previous
version does not clear IPFS or vocabulary documents when that version
produces no structured document, and does not restore raw types. Reversing
those stored values requires a separately reviewed data-repair plan; it is
outside this rollback. Predicate refinement is retained on code rollback.
Do not infer ownership from a slug suffix. Any later reversal must use
recorded pre-change values and compare-and-set guards against the exact
values written by refinement; rows edited afterward are preserved.

What a re-parse on the previous version does change: it rewrites
`parse_result` in the old shape and `search_text` from the old rule, so an
IPFS atom keeps its promoted document while its search text returns to the
CID. Inline JSON-LD atoms get their raw, un-normalized document back.
`classification_type` follows the previous plugin list once the atom is
re-classified. The migration notes list each surface, and AC-39
demonstrates the retained values on fixed rows. The previous version also
passes a configured dedicated gateway to the parser again and persists its
URL, so an operator who rolls back with a credential in that URL removes
the setting first. The previous version does not read the token settings
and its Compose file does not pass them, so it sends no key. Pointed at a
keyed gateway it gets 401, which its parser records as a successful
fetch with no document; it promotes nothing from it. An operator who
rolls back removes `WORKERS_PARSE_IPFS_GATEWAY_BASE_URL` for that reason.
The token was never stored, so a rollback leaves nothing to scrub.

**Irreversible.** The migration is append-only and is not rolled back. The
FR-5 package artifacts are immutable; rollbacks select a complete prior release. Within
this change, promoted documents on IPFS and schema.org term atoms,
promoted raw types and refined predicate labels and slugs are also
one-way: no command or statement here undoes them.

### Delivery lanes

Each lane is one issue. "Blocks" lists the lanes that wait on
it. Design for every lane: no UI in this change. Every lane from L1 to L10
also depends on the agreed issue scope described under "Boundary changes".

#### L1 · Add an IPFS resolver hook, CID decoder and byte fetch to atom-parser

- **Repository, size:** `0xIntuition/packages`, small.
- **Goal:** Core can supply IPFS bytes to the parser and fetch and verify
  blocks itself without forking parser code.
- **Context:** `parseAtom` cannot inject a fetcher, and the SSRF-safe
  transport and CID parsing are not exported.
- **Deliverable:** FR-1 including the resolver deadline at the effective
  `ipfsRequestTimeoutMs`, its abort of `ctx.signal` and the discarded late
  result, FR-2, FR-3 including the status and
  `Retry-After` an `oversized` result keeps and the rule that a request
  header reaches the requested URL only and is copied into no
  diagnostic, error or log entry, while the response's headers and bytes
  are returned as received, released in the coordinated FR-5 set.
- **Acceptance criteria:** AC-1, AC-2, AC-3, AC-4.
- **Out of scope:** changing `URL_CANDIDATE_FIELDS`, non-2xx handling for
  URL atoms, any change to output when the option is unset.
- **Dependencies:** an agreed issue in `0xIntuition/packages` for the
  parser output shape. Blocks L5 and, through it, L6.
- **Repo paths:** `packages/atom-parser/src/types.ts`, `parse.ts`,
  `remote.ts`, `ipfs.ts` (new), `package.json` exports.
- **Flags and events:** none.
- **Test plan:** `bun test __tests__` in the package, with the fixture
  transport; the deadline cases of AC-2 under the test runner's fake
  timers; the header and echo cases of AC-4 with a sentinel value.
- **Boundary changes:** package version and exports map; the parser output
  shape named under "Boundary changes".

#### L2 · Add the legacy-vocabulary classification plugin and offline matchers

- **Repository, size:** `0xIntuition/packages`, small.
- **Goal:** schema.org term atoms and `caip10:` atoms are typed offline,
  and Core can refine a `Thing` from its URL without a request.
- **Context:** these inputs fall to `default-url` and `plain-text` today,
  and URL classification fetches the target.
- **Deliverable:** FR-4, released in the coordinated FR-5 set.
- **Acceptance criteria:** AC-5, AC-6.
- **Out of scope:** new slugs, an account type for other namespaces, the
  CAIP-19 hint, adding the plugin to the `atom-runtime` preset, any
  change to or release of `@0xintuition/iid`, and any import of an IID
  private subpath.
- **Dependencies:** an agreed issue in `0xIntuition/packages` for the
  classification output. Blocks L8.
- **Repo paths:** `packages/atom-classification/src/plugins/legacy-vocabulary/`
  (new), `src/plugins/index.ts`, `src/index.ts`.
- **Flags and events:** none.
- **Test plan:** package unit tests with a failing transport.
- **Boundary changes:** package version; the classification output named
  under "Boundary changes".

#### L3 · Add the IPFS document cache table and its actions

- **Repository, size:** `intuition-core`, small.
- **Goal:** verified blocks, per-CID retry state and claim ownership have a
  home.
- **Context:** no cache exists; the latest migration is `0005`.
- **Deliverable:** FR-6 with the ownership fields `claim_token` and
  `claim_expires_at`, and the actions the later lanes call: read by CID,
  insert pending if absent, claim due rows with a token, renew a claim,
  release a claim, store a resolved block, record a counted or deferred
  attempt, mark unavailable, reset unavailable rows, reset deferred rows,
  reset a corrupt row, list nodes to requeue. Every result action carries
  the FR-31 guard and reports a stale write.
- **Acceptance criteria:** AC-8, and the action-level parts of AC-19
  (claim, renewal, expiry, stale write).
- **Out of scope:** any fetching, any worker change.
- **Dependencies:** an agreed issue for the schema. Blocks L5, L6.
- **Repo paths:** `packages/database-kg/src/schemas/kg/ipfs_documents.ts`
  (new), `schemas/kg/index.ts`, `schemas/kg/nodes.ts`,
  `src/actions/ipfs-documents.ts` (new), `src/actions/index.ts`,
  `drizzle/`.
- **Flags and events:** none.
- **Test plan:** capturing-fake tests in `src/actions`; database tests of
  the constraints and of claim, renewal and stale writes on two
  connections, skipped without `DATABASE_KG_URL`.
- **Boundary changes:** the schema files and generated migration listed
  under "Boundary changes".

#### L4 · Normalize schema.org documents and promote raw type at parse

- **Repository, size:** `intuition-core`, large.
- **Goal:** documents already present (inline JSON-LD today, IPFS after L5)
  produce clean display data, correct `raw_type` and correct targets.
- **Context:** junk is promoted twice, ten fields outrank `sameAs` as
  targets, and `raw_type` is promoted only for IIDs.
- **Deliverable:** FR-9, FR-10, FR-17 including its retry of nodes
  refused for a live lease, its cursor rule, its shutdown exit and its
  report with `currentRevision`, FR-19, FR-20 including its
  condition on enrichment completion for IPFS atoms, FR-21 (selection from
  `url`, then `sameAs`; the vocabulary exclusion arrives with L8), and the
  comment fixes in `core_entities.rs`. The enrichment condition merges in
  this lane, with the normalizer, so that no state of the integration
  branch normalizes an unchecked IPFS document at enrichment completion.
  Until L5 writes `ipfs.status`, no IPFS parse result meets the condition
  and enrichment promotes nothing for IPFS atoms. That condition does not
  protect the parse side: with a dedicated gateway configured, this lane
  alone would normalize and promote the parser's unchecked gateway
  response at parse completion. The lane is therefore merged into the L4
  and L5 integration branch, not into `main`, and reaches `main` only
  together with L5 (see "Order"). The scan definition of FR-17 is part of
  this lane's command. The recovery set of FR-17 is not: it needs the
  reference check of FR-8, which L5 adds, so L5 extends this lane's
  command with it inside the same deployment unit.
- **Acceptance criteria:** AC-12, AC-13 except its recovery clause
  (L5 and L6), AC-23, AC-25, AC-26 except its
  schema.org term cases and its planner and handoff clause. For the
  verified half of AC-25's enrichment-only clause, this lane proves the
  promotion from a literal parse result in the verified shape; L5 adds the
  run that parses from a `resolved` cache row first.
- **Out of scope:** key aliasing, provenance inside `data_resolved`, any
  IPFS fetching.
- **Dependencies:** an agreed issue for the persisted parser output and the
  target change. Blocks L5, L8 and L10. Forms one deployment unit with L5.
- **Repo paths:** `services/workers/src/core/legacy-document.ts` (new),
  `src/core/parse.ts`, `src/core/structured-targets.ts`,
  `src/core/enrichment.ts`, `src/kg/atom-parsing/index.ts`,
  `src/kg/commands/index.ts`,
  `crates/projections/src/projection/dual/core_entities.rs`.
- **Flags and events:** none.
- **Test plan:** colocated unit tests; the Postgres command tests for the
  lease clause of AC-13 (lease expiry, stage completion, concurrent
  requeue, shutdown) and for its scan clause, skipped without
  `DATABASE_KG_URL`; `cargo fmt`,
  `clippy` and `test` for the comment change.
- **Boundary changes:** the Core parse files named under "Boundary
  changes".

#### L5 · Parse IPFS atoms from the cache

- **Repository, size:** `intuition-core`, small.
- **Goal:** an atom whose document is cached resolves at parse with no
  request, and one whose document is not cached is queued for resolution.
- **Context:** parse skips IPFS today and records nothing about it, and a
  configured dedicated gateway URL is stored in every IPFS parse result
  and served by the detail API.
- **Deliverable:** the `atom-parser` pin bump (FR-5), FR-7 including the
  move of the dedicated gateway out of `parseOptions`, the removal of
  `hints.gatewayUrl` and the `remoteFetch: true` override for IPFS atoms
  under `WORKERS_PARSE_REMOTE_FETCH=false`, the handling of a cache read
  that does not settle before the resolver deadline, FR-8, the
  verification and extraction function of FR-11, the parse revision
  increment of FR-10, and the recovery set of FR-17: the failed and
  skipped nodes whose `data` passes the reference check this lane adds,
  read, filtered and reset by the command L4 created. This lane closes the deployment unit with L4: it is
  merged into the same integration branch after L4, and the branch merges
  into `main` once the acceptance criteria of both lanes pass on its head
  (see "Order").
- **Acceptance criteria:** AC-7 (parser pin), AC-9, AC-10 including its
  deadline clause, AC-11, the selection and reset half of AC-13's
  recovery clause (the unchanged nodes before any command, the dry run,
  the scan, the reset stages, the nodes that must not be selected and the
  fails-again case, with the `pending` cache row the next parse inserts),
  AC-14,
  the cache-hit and URL-atom parts of AC-22's
  `WORKERS_PARSE_REMOTE_FETCH=false` clause, the verified half of AC-25's enrichment-only clause run from a
  `resolved` cache row through parse and enrichment, and the
  deployment-unit clause of AC-25, including its history check on `main`
  after the merge.
- **Out of scope:** gateway requests of any kind; scrubbing existing parse
  results outside a re-parse.
- **Dependencies:** L1, L3, L4 (the normalizer its promotion checks run
  through; one deployment unit with it), and an agreed issue for the
  persisted parser output, which names the removed hint. Blocks L6, L10,
  L11.
- **Repo paths:** `services/workers/src/core/ipfs-verify.ts` (new),
  `src/core/parse.ts`, `src/core/iid-inspection.ts`,
  `src/kg/atom-parsing/index.ts`, `src/kg/commands/index.ts`,
  `src/shared/config.ts`,
  `tests/ipfs-gateway-secrecy.test.ts` (new),
  `services/workers/package.json`, root `package.json`, `bun.lock`.
- **Flags and events:** `atom_workers_ipfs_cache_total`.
- **Test plan:** worker unit tests with a fake database, including the
  held-read deadline case of AC-10 and the deployment-unit case of AC-25
  with its recording dedicated-gateway mock; the Postgres command test
  for the selection and reset half of AC-13's recovery clause, skipped
  without `DATABASE_KG_URL`; the gateway secrecy test over
  both detail mappings; `bun run guard:supply-chain`.
- **Boundary changes:** the `atom-parser` pin and lockfile; the
  `test:conformance` script line; the Core parse files named under
  "Boundary changes".

#### L6 · Resolve IPFS documents in the background through a throttled gateway pool

- **Repository, size:** `intuition-core`, large.
- **Goal:** a keyless node fetches, verifies and caches every legacy
  document without failing or stalling the parse stage, through outages of
  any length, and an operator can stop or tune it from `.env`.
- **Context:** rate limits were turned into parse failures in the earlier
  design; leases, attempts and the shared circuit rule that out. The
  requeue action has a check-then-write race, and Compose passes no IPFS
  setting.
- **Deliverable:** FR-12 including the separate in-flight cap of the
  dedicated gateway, FR-13 with status classified before body size,
  FR-14 with one batch per tick, the batch size derived from the
  configured rates and the guarded release of live claims at shutdown,
  FR-15 including the row lock in `requeueNodeProcessingStage`, the
  requeue limit of four times the batch size and the
  optional CID list of the requeue step, FR-36 (the secret header on
  dedicated-gateway requests and its startup validation), FR-37 (token
  secrecy, with the token cases added to the gateway secrecy test of L5),
  the two `example.env` lines, FR-16
  including `--expect-due`, the foreground stop rule with `stopReason`,
  the forecast (`estimatedRemainingCids`, `projectedHoursRemaining`) and
  the slice mode with its snapshot (including the `unparsed` rule over
  parse status and parse revision), refusals, report fields and the
  candidate filter on its requeue step, FR-18, FR-29, FR-31 (the loop's claim,
  renewal, stale-write handling and shutdown release), FR-32 for the
  worker settings (update `docker-compose.yml` to pass the FR-18 settings
  and the dedicated gateway setting into the worker services, preserving
  code defaults, with the rendered-Compose test against the baseline
  environment and its CI line), the action half of FR-34 with its
  fixed-row rollback check, the slice query of FR-35 with its tests, and
  the `docs/configuration.md` text on the two fetch switches (FR-30):
  what each covers, the statement that classification, enrichment and
  other network clients remain independently active and that whole-node
  egress isolation requires network-level enforcement, and the reworded
  air-gapped sentence.
- **Acceptance criteria:** the end-to-end half of AC-13's recovery
  clause (after the scan, the workers create the cache row, resolve the
  document and promote the name with no per-node command), AC-15 to
  AC-22, including the retry schedule bullet of AC-17 and the cache-miss,
  both-switches-off and documentation parts of AC-22's
  `WORKERS_PARSE_REMOTE_FETCH=false` clause (the both-switches-off part
  asserts on the parse and IPFS resolve loops only), AC-34, AC-37 (worker cases),
  AC-39 (the action test), AC-40 and AC-41 to AC-44.
- **Out of scope:** unverified content, redirects, a gateway key in a URL
  or query parameter, a key for a public gateway, a second header,
  fetching images, passing the parse network guards through Compose.
- **Dependencies:** L1, L3, L5 (verification function and the `pending`
  rows it resolves), and an agreed issue for the lease change, Compose and
  CI. Blocks L7, L10, L11.
- **Repo paths:** `services/workers/src/core/ipfs-resolver.ts` (new),
  `src/kg/ipfs-resolve/index.ts` (new), `src/kg/atom-parsing/index.ts`,
  `src/kg/commands/index.ts`, `src/shared/config.ts`,
  `src/shared/metrics.ts`, `src/index.ts`,
  `packages/database-kg/src/actions/processing.ts`, `docker-compose.yml`,
  `example.env`, `tests/compose-env.test.ts` (new),
  `tests/ipfs-gateway-secrecy.test.ts`, `.github/workflows/ci.yml`,
  `docs/configuration.md`.
- **Flags and events:** `WORKERS_IPFS_FETCH_ENABLED` and the settings in
  FR-18, the dedicated gateway token among them; all metrics except the
  cache and predicate counters.
- **Test plan:** resolver unit tests with a mock fetcher and fake clock,
  including the outage-recovery, large-error-body and retry-schedule
  cases of AC-17;
  the header-routing tests of AC-41, the token sentinel cases of AC-42
  with their echo answers in `Content-Type`, `Retry-After` and an error
  body, the Postgres run that takes the recovered nodes of AC-13 from
  the scan to a promoted name,
  the configuration tests of AC-43 and the injected-latency throughput
  runs of AC-44;
  Postgres integration tests for ownership, crash recovery, stale
  completion, shutdown including the expired-before-shutdown case of
  AC-19, both requeue interleavings, the backlog ordering
  and the shared-CID case of AC-20, the rollback check of AC-39 and the
  slice gate of AC-40 including its two-run retry, its failed-parse and
  old-revision refusals and its unrelated-node case, the parse-switch
  case of AC-22, and the foreground stop and forecast cases of AC-21,
  skipped without `DATABASE_KG_URL`; the rendered-Compose test.
- **Boundary changes:** `docker-compose.yml`, `example.env`, the new
  secret setting, the CI step and the lease action, as listed under
  "Boundary changes".

#### L7 · Give lazily created predicates the name of their atom

- **Repository, size:** `intuition-core`, small.
- **Goal:** `/api/predicates` shows human labels for predicates whose atom
  has a name.
- **Context:** lazy rows are `slug = label = id` and nothing refines them.
- **Deliverable:** FR-27, including the `kg predicate refined` log entry
  and the write limited to `label`, `slug` and `updated_at`.
- **Acceptance criteria:** AC-32.
- **Out of scope:** merging into baseline predicates, plain-text atoms,
  editing seeds, any statement or command that reverses a refinement.
- **Dependencies:** L6 (hosts the step), and an agreed issue for the
  predicate registry change. Blocks L11.
- **Repo paths:** `packages/database-kg/src/actions/predicate-labels.ts`
  (new), `services/workers/src/core/predicate-slug.ts` (new),
  `src/kg/ipfs-resolve/index.ts`.
- **Flags and events:** `atom_workers_predicate_labels_refined_total`; the
  `kg predicate refined` log entry.
- **Test plan:** action tests, a slug unit test, a guard test over
  `BASELINE_PREDICATES`, one Postgres integration test that also compares
  every column of every row before and after the step, and a captured-log
  assertion for the refinement entry.
- **Boundary changes:** the predicate files named under "Boundary
  changes". `seeds/predicates.ts` is read, not edited.

#### L8 · Classify schema.org terms, CAIP-10 accounts and refined Things offline

- **Repository, size:** `intuition-core`, small.
- **Goal:** the legacy vocabulary is typed correctly, and no KG worker
  stage selects a schema.org vocabulary URL as a fetch or enrichment
  target.
- **Context:** `https://schema.org/keywords` is typed `WebSite` and fetched
  at parse; `caip10:` atoms are plain text; `Thing` is never refined. Both
  planners fall back to other targets, and the classified input carries
  the document's own `url` and `sameAs` to providers.
- **Deliverable:** the `atom-classification` pin bump (FR-5), FR-21 (the
  vocabulary exclusion), FR-22, FR-23 (the three KG worker stages),
  FR-24, FR-25, FR-26 (FR-21 as the only target source in both planners,
  and the execution-only classified input), and the parse revision
  increment of FR-10.
- **Acceptance criteria:** AC-7 (classification pin), the schema.org term
  cases and the planner and handoff clause of AC-26, AC-27 to AC-31.
- **Out of scope:** calling the engine for refinement, new slugs, ladder
  rules, any change to `@0xintuition/atom-enrichment` or to the provider
  preset, any change to planning or the classified input for documents
  that are not schema.org documents, any change to
  `services/atom-services` beyond the plugin registration of FR-22 (its
  routes, schemas, request handling and enrichment URL reconstruction stay
  as they are), and any provider-transport or redirect policy (non-goal
  20).
- **Dependencies:** L2, L4 (the FR-21 selector this lane adds the
  vocabulary exclusion to), and an agreed issue for the classification
  output. Blocks L10, L11.
- **Repo paths:** `services/atom-services/src/service/runtime.ts`,
  `services/workers/src/core/classification.ts`,
  `src/core/structured-targets.ts`, `src/core/enrichment.ts`,
  `src/kg/atom-parsing/index.ts`, `src/kg/atom-classification/index.ts`,
  the three manifests and `bun.lock`.
- **Flags and events:** none.
- **Test plan:** colocated unit tests for both planners and the classified
  input; the provider handoff test with a recording transport;
  `bun run test:atom-runtime`.
- **Boundary changes:** the `atom-classification` pin and lockfile; the
  Core classification files named under "Boundary changes".

#### L9 · Return usable images in the atom display view

- **Repository, size:** `intuition-core`, small.
- **Goal:** clients get an image URL they can load and never see junk
  display values, and the documented contract says which existing fields
  change value.
- **Context:** `ipfs://` and `"null"` pass through `resolveDisplay`, and
  the flag-off mapping returns stored rows.
- **Deliverable:** FR-28, the `docs/api-reference.md` part of FR-30 for
  the changed response fields, and
  FR-32 for the API setting: update `docker-compose.yml` to pass
  `API_IPFS_GATEWAY_BASE_URL` into `api`, preserving the code default, and
  extend the rendered-Compose test with the API case.
- **Acceptance criteria:** AC-33, AC-37 (API case).
- **Out of scope:** new endpoints, proxying images, explorer changes.
- **Dependencies:** an agreed issue for the public contract change,
  including the changed values of existing fields. Blocks nothing.
- **Repo paths:** `services/api/src/atom-view.ts`, `src/config.ts`,
  `docs/openapi.yaml`, `docs/api-reference.md`, `docs/configuration.md`,
  `docker-compose.yml`, `tests/compose-env.test.ts`.
- **Flags and events:** `API_ATOM_SEMANTIC_READS_ENABLED` (existing),
  `API_IPFS_GATEWAY_BASE_URL` (new).
- **Test plan:** `services/api` unit tests over fixed row fixtures; the
  existing flag-off tests unmodified; OpenAPI lint; the rendered-Compose
  test.
- **Boundary changes:** the public API files and the `api` entry in
  `docker-compose.yml`, as listed under "Boundary changes".

#### L10 · Commit the mainnet fixture corpus, the reference manifest, and the parity and conformance suites

- **Repository, size:** `intuition-core`, large.
- **Goal:** legacy-atom behavior is pinned by offline tests and three
  reproducible mainnet windows, and coverage has a fixed population to be
  measured against.
- **Context:** the repository has no mainnet fixtures, no mainnet smoke
  path and no record of which atoms the legacy indexer resolved.
- **Deliverable:** the corpus and both suites from the test plan, the
  `test:conformance` entries, the smoke-script part of FR-30, and the
  FR-33 reference manifest (`resolved-atom-ids.txt.gz` and
  `manifest.json`) with its offline integrity test and the exact manifest
  query, including `named_without_cid` and `meets_goal`, tested against a
  seeded database that holds a named member with its CID still in search
  text.
- **Acceptance criteria:** AC-24, AC-35 (the window runs; its
  bounded-window clause is L11's), AC-38, and the corpus-wide parts
  of AC-6, AC-23 and AC-26.
- **Out of scope:** live gateways or the live RPC in CI.
- **Dependencies:** fixture and manifest collection have none beyond the
  agreed issue for the smoke script. The suites need L4, L5, L6 and L8.
  Blocks L11.
- **Repo paths:** `tests/fixtures/legacy-mainnet/` (new),
  `tests/fixtures/legacy-mainnet/manifest/` (new),
  `tests/conformance/legacy-schema-org.test.ts` (new),
  `tests/conformance/legacy-schema-org-parity.test.ts` (new), root
  `package.json`, `scripts/smoke-index.sh`.
- **Flags and events:** none.
- **Test plan:** `bun run test:conformance`; one manual run per window.
- **Boundary changes:** the `test:conformance` script line and
  `scripts/smoke-index.sh`.

#### L11 · Document the mainnet backfill and replace the draft spec

- **Repository, size:** `intuition-core`, small.
- **Goal:** an operator can bring an existing node to parity, measure it
  against the manifest and turn fetching off by following one page.
- **Context:** no document mentions mainnet, the new table or the new
  commands.
- **Deliverable:** the remaining parts of FR-30: the runbook with the
  predicate export, the slice gate of FR-35 as numbered under "Rollout and
  rollback" with the exact slice query from L6, its `unparsed` rule, the
  requeue flags of step 3, its bounded-window variant (the first
  non-empty page as the entire slice, its last selected id as
  `slice-through`, never an empty page's cursor, and the actual
  population of step 4) and its retry rule, the two new scans of step 8
  with the rule that no cursor or prefix is carried from one scan to
  another, the statement that the first scan also resets failed and
  skipped valid IPFS nodes and that the backfill is not complete while
  one remains, the dry run of step 9 as that check, the
  "Gateway for the backfill" paragraph (the
  recommendation of a keyed dedicated gateway for the mainnet backfill,
  the measured figures of 2026-11-25, the key's scope, the rule that the
  key goes in the token setting and never in the URL, and both
  dedicated-gateway estimates) and the rule
  that the public rate is raised only after a slice gate has passed, the
  exact manifest query
  from L10 and the other measurement queries, the off switch with its
  container recreation step and the statement of what the two fetch
  switches do not cover, the rollback section worded as FR-34
  requires, `docs/data-model.md`, and this spec at
  `docs/specs/legacy-schema-org-atoms.md`.
- **Acceptance criteria:** AC-36 is defined by the runbook's manifest
  query; AC-39 (the runbook wording); the bounded-window clause of AC-35.
  A reviewer executes the bounded-window variant on window B, passes its
  slice gate against the recorded actual population, and checks the
  manifest query's missing-member diagnostics; the full-manifest
  threshold remains the later AC-36 operator check.
- **Out of scope:** running the full backfill.
- **Dependencies:** L5, L6, L7, L8, L10.
- **Repo paths:** `docs/run-your-own-node.md`, `docs/data-model.md`,
  `docs/configuration.md`, `docs/specs/legacy-schema-org-atoms.md`,
  `docs/README.md`.
- **Flags and events:** none.
- **Test plan:** `bunx @biomejs/biome ci .`; manual read-through; the
  bounded-window run on window B described under "Bounded window" in the
  test plan.
- **Boundary changes:** none.

## Open questions

Revision 13 makes the changes the owner asked for when reviewing
revision 12 (decision `changes-requested`). That decision outranks the
critique of revision 12, so findings 1 to 3 of that critique are not
applied and finding 4 is. Every earlier owner decision under "Decisions
made by the owner" is unchanged: the resolve loop, the
`kg.ipfs_documents` shape, verified-only content, the normalizer in Core,
the default public pool, the authenticated dedicated gateway header and
the dedicated concurrency. No requirement is added. The document went
from 5,290 lines in revision 12 to 5,228 lines, 62 fewer.

| Change the owner requested | Where it is made |
|---|---|
| 1 Goal 6: vocabulary clause replaced; stateless wording and its baseline sentence removed | Goal 6, with the owner's sentences and one sentence naming the stages. Goal 5 points to it instead of saying "never fetched" |
| 2 FR-23: worker behavior kept; stateless clause and its four numbered points deleted | FR-23, which now ends with the statement that `services/atom-services` registers the plugin through FR-22 and is otherwise unchanged |
| 3 FR-26: no provider-transport or redirect policy; one sentence under Non-goals and in the Security SSRF paragraph; no promise about redirects | Non-goal 20; Security (SSRF), where "fetched" became "handed to providers" and the sentence that a provider "cannot be steered" was narrowed to what a document can hand over. FR-26 itself is unchanged |
| 4 Gap G27 and the stateless sections removed; worker parts of AC-28 kept | Removed: gap G27 and its pointer in G11, whose "no fetch at any stage" is narrowed to the worker stages; "Stateless processing" under "What exists today" and in the test plan, with its global-fetch rule; "Stateless processing response"; six edge-case rows; the stateless clause of the verification map row for AC-27 to AC-31; the stateless and documentation clauses of AC-28. AC-28 now states that it is an offline conformance test over the worker functions with mocked transports |
| 5 Follow-up entry in Non-goals and in the table below, with findings 1 to 3 of the critique of revision 12 as evidence | Non-goal 20; the first row of the table below |
| 6 AC-21: `--retry-deferred` clause replaced with the wording of finding 4; zero-deferral row added to the command test | AC-21; the verification map row for AC-21 |
| 7 Trim what served only the stateless or redirect promise | Also removed: the `POST /v1/process` sentence of FR-30; the stateless row of the migration notes; the stateless entry and the lanes clause under "Boundary changes"; the stateless sentence of the rollback paragraph; the stateless parts of lane L8 (context, deliverable, criteria, dependencies, repo paths, test plan, boundary changes) and the pointer in lane L9; six rows of the table below and the evidence bullet for finding 1 of the critique of revision 11 |

| Finding of the critique of revision 12 | Disposition |
|---|---|
| 1 A caller-selected plugin filter bypasses the zero-fetch promise in stateless processing | Not applied, by the owner's decision. The promise it defends is removed (Goal 6, FR-23). No plugin-filter override is added. Recorded as evidence for the follow-up (non-goal 20) |
| 2 A replaced global `fetch` cannot prove zero requests on the stateless path | Not applied, by the owner's decision. The stateless tests and their interception rule are removed, and AC-28 no longer claims to observe every request. Recorded as evidence for the follow-up |
| 3 A provider can reach a vocabulary page through a redirect | Not applied, by the owner's decision. No transport or redirect policy is added to FR-26, and Security (SSRF) no longer promises otherwise. Recorded as evidence for the follow-up |
| 4 AC-21 makes every unclaimed pending row due, against FR-16 | Applied with the finding's wording, and the zero-deferral row is in the command test |

What the critique of revision 12 marked as strong is kept as it was.

Revision 12 addressed the three findings of the critique of revision 11.
Its edits for finding 1, which extended the zero-fetch rule to the
stateless processing path, are withdrawn by revision 13; its edits for
findings 2 and 3 stand. The checks made for those two:

- Finding 2: the five rules of FR-19 name top-level keys only and its
  closing sentence leaves nested values unchanged, and FR-34 keeps a
  document an earlier version promoted. Revision 11's Goal 3 claimed more
  than either.
- Finding 3: FR-17 prints `nextCursor: null` for an empty page, window B
  holds 61 atoms against a page limit of 1,000, and `--slice-population`
  accepts 1 to 20,000, so a 61-CID slice is a valid one. On this checkout
  `scripts/smoke-index.sh` takes `MULTIVAULT_START_BLOCK`,
  `MULTIVAULT_END_BLOCK` and `KEEP_SMOKE_STACK` (lines 57, 58 and 75). A
  window indexed on the head has no stale atom, which the
  critique does not mention and the bounded-window run has to allow for.

| Finding of the critique of revision 11 | Where it is addressed |
|---|---|
| 1 The stateless processing path is outside the zero-fetch rule | Withdrawn in revision 13 by the owner's decision. The path keeps today's behavior and is the follow-up of non-goal 20. What remains is the plugin registration of FR-22 |
| 2 Goal 3 promises more than FR-19 and FR-34 deliver | Goal 3 (clause replaced with the requested wording), AC-23 (the requested sentence appended, then the fixture), the verification map row for AC-23, one synthetic row of the fixture corpus, two edge-case rows |
| 3 The reviewer cannot follow the five-page slice procedure on window B | Runbook step 3 (the requested sentences appended), lane L11 (reviewer clause replaced with the requested wording; deliverable and test plan), FR-35 (one paragraph), AC-35 (now also tied to FR-35, with the bounded-window clause), the verification map row for AC-35, "Bounded window" in the test plan, three edge-case rows, lane L10 (AC-35 divided between L10 and L11) |

What the critique of revision 11 marked as strong is kept as it was:
raw-block verification, the enrichment promotion condition and the
attestation rule that distinguish newly verified documents from retained
legacy values; ownership tokens, renewable expiry, guarded shutdown
releases and node row locking with their Postgres concurrency proofs; and
the manifest that fixes the coverage denominator, with the rollback
contract that preserves promoted values and refined predicates.

Revision 11 addressed the three findings of the critique of revision 10,
each with the critique's replacement wording and its acceptance-criteria
additions. None was disputed. Each finding was checked
before its edit:

- Finding 1: `claimNodeProcessingStage` adds `attempts < maxAttempts` to
  its `WHERE` (`packages/database-kg/src/actions/processing.ts`, line
  103), and `listNodeProcessingCandidates` adds it to each of its three
  eligibility filters (lines 145 to 157). The parse worker passes
  `WORKERS_MAX_ATTEMPTS` to both
  (`services/workers/src/kg/atom-parsing/index.ts`, lines 151 and 236).
  `failNodeProcessingStage` writes no stage result (lines 299 to 326),
  and `requeueNodeProcessingStage` sets attempts to zero whatever the
  stage's status (line 447). In revision 10 the stale selection, the
  requeue step of FR-15 and the slice pages all required
  `parse_status = 'completed'`, so nothing selected such a node.
  `kg-backfill-parse` exists and resets failed and skipped rows
  (`services/workers/src/kg/commands/index.ts`, line 100); the runbook of
  revision 10 did not use it, and it neither filters on `data` nor
  cascades.
- Finding 2: FR-12 sends `Accept: application/vnd.ipld.raw` through
  `fetchRemoteBytes`, and the owner's measurement of 2026-11-25 records
  `application/vnd.ipld.raw` as the content type of the response. The
  sentence "no value from `options.headers` appears in the returned
  result" therefore could not hold beside the `contentType` the same
  requirement returns. A `Uint8Array` serializes to JSON as numbered
  entries, so the search of AC-4 could not see a sentinel inside `bytes`.
- Finding 3: the deferral delay of FR-13 gives the thirteen attempt times
  the critique lists, and the fourteenth falls at 95,490 seconds. The
  sums were recomputed for this revision.

| Finding of the critique of revision 10 | Where it is addressed |
|---|---|
| 1 Valid IPFS atoms whose parse failed or was skipped are outside the full backfill and cannot recover | FR-17 (the requested paragraph appended, then five numbered points; the definition sentence points to it), AC-13 (the requested case appended, for a failed and for a skipped node), the verification map row for AC-13, "Failed-parse recovery" in the test plan, "Exhausted attempts" under "What exists today", gap G26, Goal 1 (FR-17 added to its requirements), four added edge-case rows and two reworded ones (the failed slice node; the node that ran with a dedicated gateway), "`kg-requeue-stale-parse` report", the prose under "Slice query", Security (Secrets), runbook steps 4, 8 and 9, lanes L4, L5, L6 and L11 |
| 2 FR-3's secrecy sentence conflicts with the response it must return | FR-3 (sentence replaced with the requested wording, then the definition of diagnostics), FR-37 item 4 (the Core half), AC-4 (the search narrowed to diagnostics, errors and logs; the requested sentence appended), AC-42 (the requested sentence appended, with five echo answers and the byte search), the verification map rows for AC-1 to AC-4 and for AC-42, "Gateway token" in the test plan, the echo edge-case row (reworded) and one added row, "Upstream exports", "`kg-resolve-ipfs` report" (`retryAfterSeen` defined), "Flags and events", Security (Secrets, "What comes back"), lanes L1 and L6. FR-37's prohibition on secret output is kept as it was |
| 3 The security budget understates the attempts of the first 24 hours | Security (Resource limits, sentence replaced with the requested wording), AC-17 (schedule bullet appended), the verification map row for AC-15 to AC-17, "Retry schedule" in the test plan, the edge-case row for a CID no default gateway holds, the revision 2 row on timeouts in the table below |

What the critique of revision 10 marked as strong is kept as it was:
raw-block verification before storage and on cache reads, with the
enrichment completion condition and the attestation rule for retained
values; renewable ownership tokens, guarded shutdown releases and node
row locking with their Postgres concurrency proofs; and the manifest that
fixes the coverage denominator, the slice gate that separates readiness
from coverage, and the rollback section that retains promoted values and
refined predicates.

Revision 10 made the changes the owner requested on revision 9. Part A
added an authenticated dedicated gateway, on the owner's measurements of
2026-11-25. Part B applied the single finding of the critique of revision
9, with the critique's wording. Neither was disputed. Decision 6 was added
under "Decisions made by the owner", and decisions 1 to 5 are unchanged.
Checked against this checkout before the edits: neither `example.env` nor
`docker-compose.yml` names an IPFS setting today;
`WORKERS_PARSE_IPFS_GATEWAY_BASE_URL` is declared
`z.string().trim().url().optional()`
(`services/workers/src/shared/config.ts`, line 79); and `WORKERS_LEASE_MS`
defaults to 60,000 (line 13). The gateway measurements are the owner's and
were not re-run for that revision. The batch analysis under "Throughput"
is arithmetic on those measurements and on the public-gateway latencies
of 2026-11-24; the time of the requeue and predicate steps in it is an
assumption.

| Requested change on revision 9 | Where it is made |
|---|---|
| A1 Token and header-name settings; the header goes to the dedicated gateway only; zero redirects | FR-36, FR-12, FR-18, FR-3 (header clause), AC-41, AC-4 (appended), "Keyed gateways" and "Checks made on 2026-11-25" under "What exists today", gaps G15 and G24, decision 6, non-goal 17 (replaced), "Worker configuration shape", "Upstream exports", "Flags and events", four edge-case rows (a keyed gateway with the token set; 401 or 403; a public entry with the dedicated URL; a redirect), lanes L1 and L6 |
| A2 Secret handling; Compose; `example.env`; vendor-neutral names | FR-37, FR-32, AC-42, AC-37 (appended), Goal 8, Security (Trust boundaries; Secrets, rewritten), "Gateway token" and "Rendered Compose" in the test plan, "Compose substitutions" and "`example.env`" under "Data and interface changes", "Boundary changes" (Compose and environment; New secret setting; Not changed), gap G15 (extended), six edge-case rows (a credential in the URL, reworded; a key as a query parameter; an echoing gateway; plain HTTP; `docker compose config`; rotation) |
| A3 Startup validation | FR-36 (the three rules and the error text), FR-18, AC-43, three edge-case rows |
| A4 Throughput: a dedicated in-flight cap, the batch re-checked, the effective estimate | FR-18 and FR-12 (the dedicated cap), FR-14 (batch size), FR-15 (requeue limit), FR-16, AC-44, Goal 9, "Throughput" (the cap, the batch table and the estimate), the claim and requeue statements under "Data and interface changes", "Dedicated throughput" and "Batch size in earlier criteria" in the test plan, gap G25, three added edge-case rows (a pool above 2 requests per second; a gateway slower than its cap allows; the dedicated gateway ahead of the public pool) and three reworded ones (the backlog, the requeue limit, the 401 shared nodes), lane L6 |
| A5 Four acceptance criteria | AC-41 (the header reaches the dedicated gateway and never a public one), AC-42 (the sentinel), AC-43 (startup), AC-44 (at least 18 requests per second over 500 due CIDs at 650 ms), each with a verification map row |
| A6 Runbook | FR-30, AC-35, "Gateway for the backfill" and step 6 under "Rollout and rollback", Rollback, lane L11 |
| B Shutdown cleanup against the expired-owner guard | FR-16 (the sentence replaced with the critique's wording), FR-14 (the same qualification), AC-19 (qualified, and the critique's case appended), AC-21 (qualified), the verification map row for AC-19, "Clocks and concurrency" and "Foreground stop" in the test plan, the two shutdown edge-case rows and one added row, "Claim, renewal and result writes", Security (Claim ownership), lane L6 |

What the critique of revision 9 marked as strong is kept as it was:
verification at both promotion points with the attestation rule; token
ownership, renewed expiry and requeue row locking with their Postgres
proofs; and the manifest, the slice gate and the rollback limits.

Revision 9 addressed the four findings of the critique of revision 8,
each with the critique's replacement wording and its acceptance-criteria
additions. None was disputed. Each finding was checked against that
checkout before its edit:

- Finding 1: `deriveClassificationPlan` sets `runtimeInput` from the
  fallback target, the normalized input or the raw input whatever the
  parse switch was (`services/workers/src/core/classification.ts`, line
  101); the classification worker passes it to the engine
  (`src/kg/atom-classification/index.ts`, line 148); the enrichment worker
  calls `engine.enrich` with `runtime: 'server'`
  (`src/kg/atom-enrichment/index.ts`, line 227). None of the three files
  reads `remoteFetch`. The critique's fixture probe of the URL classifier
  was not re-run for this revision; the code path was read.
- Finding 2: the parse worker hands `config.parseOptions`, which holds
  `ipfsGatewayBaseUrl`, to `parseAtom` and promotes
  `compact.structuredDocument.data` as `dataResolved`
  (`src/kg/atom-parsing/index.ts`, lines 120 to 138). L4 changes the
  promotion and only L5 changes the options. Images are published by a
  manual workflow (`.github/workflows/publish-images.yml`), and the
  quick start builds from a clone (`docs/run-your-own-node.md`, lines 15
  to 29), so a commit on `main` is itself deployed.
- Finding 3: by FR-17 a page is the stale selection after the cursor, and
  the slice pages carry `--data-prefix=ipfs://`. A URL or JSON atom is in
  no slice page whatever its id.
- Finding 4: `atom-parser@0.1.0` has `ParseOptions.ipfsRequestTimeoutMs`
  with a default of 8,000 ms (`dist/types.js`, line 15), applied today to
  the gateway request only (`dist/remote.js`, line 66). Core supplies it
  from `WORKERS_PARSE_IPFS_REQUEST_TIMEOUT_MS`
  (`src/shared/config.ts`, line 208).

| Finding of the critique of revision 8 | Where it is addressed |
|---|---|
| 1 The switches do not give node-wide egress isolation | FR-7 (last clause replaced with the requested statement), FR-30, AC-22 (both-settings and documentation clauses replaced), the verification map row for AC-22, "Parse switch" in the test plan, the both-switches edge-case row (replaced) and one added row, "Egress outside the parse worker" under "What exists today", gap G22, "Flags and events", Security (Egress switches), "Turning it off", lanes L6 and L11, the revision 8 row on finding 5 in the table below |
| 2 An allowed intermediate deployment can promote unchecked IPFS content | "Order" (the two sentences replaced, then the three enforcement steps), FR-20 (appended), FR-10 (lane order), AC-25 (appended), the verification map row for AC-25, "Deployment unit" in the test plan, one edge-case row, Security ("What a consumer can trust"), lanes L4, L5 and L8 (dependencies, blocks and the unit) |
| 3 Runbook step 8 does not say which cursor and prefix the full requeue uses | Runbook step 8 (sentence replaced), FR-17 (the definition of a scan), AC-13 (appended), the verification map row for AC-13, "Scans" in the test plan, one edge-case row, lanes L4 and L11 |
| 4 The resolver has no deadline | FR-1 (appended), AC-2 (appended), the verification map row for AC-1 to AC-4, FR-7 and AC-10 (Core's handling of an unsettled cache read), the verification map row for AC-10 to AC-12, "Resolver deadline" in the test plan, three edge-case rows, gap G23, FR-18 (the timeout's meaning), "Worker configuration shape", "Upstream exports", lanes L1 and L5 |

What the critique marked as strong is kept as it was: verification of the
raw block before storage and on every cache read, with the attestation
rule that tells verified documents from retained legacy values; ownership
tokens, renewable expiry and requeue row locking with their Postgres
concurrency proofs, including the separate treatment of the two clock
interfaces; and the manifest that fixes the coverage denominator, with
the rollback section that preserves promoted values and refined
predicates.

Revision 8 addressed the six findings of the critique of revision 7, each
with the critique's replacement wording and its acceptance-criteria
additions. None was disputed. Each finding was checked against this
checkout before its edit:

- Finding 1: `chk_nodes_parse_status` allows `pending`, `processing`,
  `completed`, `failed` and `skipped`
  (`packages/database-kg/src/schemas/kg/nodes.ts`, line 100), and the
  revision 7 queries counted only the first two as unparsed. An old-shape
  parse result has no `ipfs` field, so `ipfs.status <> 'rejected'` is null
  for it and its CID dropped out of the slice CIDs.
- Finding 2: `requeueNodeProcessingStage` throws when a stage it would
  reset is `processing` under a live lease
  (`packages/database-kg/src/actions/processing.ts`, lines 420 to 440), and
  no command retries after it.
- Finding 3: the stage actions call `new Date()` at lines 81, 418 and 718
  of that file and take no `now`.
- Finding 4: `exposeExpandedAtomTerm` (`services/api/src/atom-view.ts`,
  line 157) returns `id`, `data`, `classificationType` and `rawType` with
  the flag off, and `termDisplayLabel`
  (`apps/explorer/src/lib/atom-presentation.ts`, line 52) reads the
  resolved name only under the explorer's own flag.
- Finding 5: `WORKERS_PARSE_REMOTE_FETCH` becomes `parseOptions.remoteFetch`
  (`services/workers/src/shared/config.ts`, line 202), and the pinned
  parser skips remote inspection for every kind when it is `false`
  (`atom-parser/dist/parse.js`, line 20).
- Finding 6: the refinement statement under "Predicate refinement" sets
  `updated_at`, which FR-27 denied.

| Finding of the critique of revision 7 | Where it is addressed |
|---|---|
| 1 The slice gate can hide unprocessed atoms | FR-16 (`unparsed`, the requested wording), FR-35 (the same wording, the `stale` diagnostic, the requeue flags for slice pages), both statements under "Slice query" and the prose after them, AC-40 (two bullets added), the verification map row for AC-40, "Slice gate" in the test plan, three edge-case rows, gap G20, runbook steps 1, 3 and 4, lanes L6 and L11 |
| 2 Leased stale atoms can escape the backfill | FR-17 (sentence replaced, then the four numbered steps), AC-13 (appended), the verification map row for AC-13, "Stale requeue retry" in the test plan, "`kg-requeue-stale-parse` report" under "Data and interface changes", four edge-case rows and the dedicated-gateway row, gap G19, "Requeue" under "What exists today", Goal 8, Security (Secrets), runbook steps 3, 8 and 9, lane L4 |
| 3 FR-31 cites a clock precedent that does not exist | FR-31 (last sentence replaced), "Pipeline" under "What exists today", "Claim, renewal and result writes", "Clocks and concurrency" in the test plan, the verification map row for AC-18 |
| 4 Triple labels are not taken from resolved data by default | "Predicates" under "What exists today" (sentence replaced, with the paths), non-goal 8 (replaced), Goal 7 (one sentence added, see the table below) |
| 5 The meaning of `WORKERS_PARSE_REMOTE_FETCH=false` for IPFS atoms is undecided | FR-7 (appended), FR-18 (the fetch switch's meaning), FR-30, AC-22 (extended, now also tied to FR-7), AC-9 (names the setting), the verification map row for AC-22, "Parse switch" in the test plan, two edge-case rows, gap G21, "Parse" under "What exists today", "Flags and events", Security (Egress switches), "Turning it off", lanes L5 and L6 |
| 6 FR-27's write contract contradicts its own statement | FR-27 (sentence replaced), AC-32 (appended), the verification map row for AC-32, "Predicate columns" in the test plan, "Predicate refinement" under "Data and interface changes", lane L7 |

What the critique marked as strong is kept as it was: verification of the
raw block before storage and on every cache read, with the attestation
rule that tells verified documents from retained legacy values; token
ownership, renewable expiry and requeue row locking with their Postgres
concurrency proofs; and the manifest that fixes the coverage denominator,
with the rollback section that preserves promoted values and refined
predicates.

Revision 7 made the three changes the owner requested on revision 6,
which are the three findings of the critique of revision 6, with its
replacement wording. None is disputed. The owner decisions recorded under
"Decisions made by the owner" are unchanged. Change 1 was checked against
this checkout before the edit: `buildEnrichmentCompletionPromotedFields`
(`services/workers/src/core/enrichment.ts`, line 266) tests `plan.identity`
first and returns `buildIdentityPromotedFields` (line 412), which builds
both promoted fields from the first provider artifact with no structured
document involved. Change 2 was checked the same way:
`buildClassifiedInputFromPlan` (line 296) returns nothing when the plan
has no target, no object structured document and no identifier hints, and
the enrichment worker then marks the stage `skipped`
(`services/workers/src/kg/atom-enrichment/index.ts`).

| Requested change on revision 6 | Where it is made |
|---|---|
| 1 False baseline for enrichment promotion, and FR-20's scope against identity promotion | "Promotion" under "What exists today" (sentence replaced, with the paths), FR-20 (first sentence replaced; the search-text sentence qualified, see the first row of the table below), AC-25 (appended), the verification map row for AC-25 |
| 2 AC-11 and AC-28 required enrichment to complete where the worker skips it | AC-11 and AC-28 (completion clauses replaced), the verification map rows for AC-10 to AC-12 and for AC-27 to AC-31 |
| 3 FR-12 did not say whether later gateways are checked before waiting on an earlier one | FR-12 (rule appended, with the reading of the existing wait), AC-16 (appended), the verification map row for AC-15 to AC-17 |

Nothing else changed. The verification map rows are extended only so that
each appended or replaced clause has a named proof.

Revision 6 addressed the four findings of the critique of revision 5,
with its replacement wording and its acceptance-criteria additions. None
was disputed. Finding 2 was checked against this checkout before the edit:
the enrichment worker reads the claimed node's persisted parse result
(`services/workers/src/kg/atom-enrichment/index.ts`, line 117) and passes
its plan to `buildEnrichmentCompletionPromotedFields` (line 290) without
re-running parse, and that function promotes the plan's structured
document whatever its origin. "What exists today" records the paths.
Finding 1 was checked against the pinned `atom-parser@0.1.0`, whose
`inspectResponse` reports `oversized` together with the response's status
code, which is the behavior FR-3 now requires of `fetchRemoteBytes`.

| Finding of the critique of revision 5 | Where it is addressed |
|---|---|
| 1 Large HTTP error bodies can exhaust CID attempts during an outage | FR-13 (table reordered, status before size, the requested wording), FR-3 (status and `Retry-After` kept on an `oversized` result), AC-17 (appended bullet), AC-4 (appended), AC-14 (qualified to status 200), three edge-case rows, Security (Resource limits), "Upstream exports", "Large error bodies" in the test plan, lanes L1 and L6 |
| 2 Enrichment can newly promote unchecked legacy IPFS content | FR-20 (appended), AC-25 (appended), Goal 8, "Enrichment reads the stored parse result" under "What exists today", gap G18, "Enrichment completion for IPFS atoms" under "Data and interface changes", Security ("What a consumer can trust"), two edge-case rows, "Enrichment-only promotion" in the test plan, lanes L4 and L5 |
| 3 Slice mode can requeue a node outside its candidates | FR-16 (appended), FR-15 (the optional CID list), AC-40 (appended bullet), "Requeue step selection" and the report definition under "Data and interface changes", two edge-case rows, "Slice gate" in the test plan, lane L6 |
| 4 The six-hour recovery deadline cannot be met for an arbitrary backlog | AC-17 (outage bullet replaced, with the requested proof), the whole-pool-outage edge-case row (replaced), the verification map row for AC-17, "Outage recovery" in the test plan |

What the critique marked as strong is kept as it was: verification of the
raw block against its CID before storage and on every cache read, with
the attestation rule that tells verified documents from retained legacy
values; ownership tokens, renewable expiry and row locking with their
Postgres tests; and the boundary approvals, the fixed-population coverage
measurements and the explicit rollback limits.

Revision 5 addressed the three findings of the critique of revision 4.
Its map is kept because rows of the table below refer to those findings.

| Finding of the critique of revision 4 | Where it is addressed |
|---|---|
| 1 Unchanged enrichment handoff lets providers fetch URLs the selector rejects | FR-26 (replaced), AC-26 (appended), AC-31, Goals 3 and 6, "Target fallbacks and the provider handoff" under "What exists today", gap G17, "Enrichment planning and the provider handoff" and the enrichment-target migration note under "Data and interface changes", Security (SSRF), four edge-case rows, the handoff fixtures and test in the test plan, lanes L4 and L8 |
| 2 Ordinary foreground mode has no stopping rule when no gateway is usable | FR-16 (stop rule, `stopReason`, the definition of attempted), FR-12 (a wait ends when the gateway stops being usable), AC-21 (appended), the report definition, three edge-case rows, "Foreground stop" in the test plan, Throughput, lane L6 |
| 3 `projectedHoursRemaining` has no defined population or calculation | The report definition ("Forecast"), FR-16, FR-8 (the reference check), AC-21 (appended), runbook step 6, three edge-case rows, "Forecast" in the test plan, lane L6 |

Revision 4 made the changes the owner requested on revision 3: all five
findings of the critique of revision 3 and the owner's answers to the five
architecture questions. Its map is kept because rows of the table below
refer to those findings.

| Finding of the critique of revision 3 | Where it is addressed |
|---|---|
| 1 FR-4 names an unavailable IID export | FR-4, AC-5, AC-7, "Upstream exports", lane L2 |
| 2 Slice gate cannot retry after partial resolution | FR-16 (slice mode), FR-35, AC-40, the slice snapshot and the report under "Data and interface changes", runbook steps 5 and 6, six edge-case rows, lane L6 |
| 3 A matching block one byte over the maximum can be stored | FR-12, FR-13, AC-14, two edge-case rows, Security (Resource limits) |
| 4 "One further batch of 50" promise is not met | Goal 9, AC-20, one edge-case row |
| 5 Consumer guarantee lacks a precondition | Security ("What a consumer can trust"), AC-9, Goal 8, one edge-case row |

The owner's five answers are recorded under "Decisions made by the owner"
and their rows are removed from the table below, together with the
per-gateway rate question that decision 5 settles.

The critique of revision 2 (findings 1 to 7) was addressed in revision 3.
Its map is kept because three rows of the table below refer to those
findings.

| Finding of the critique of revision 2 | Where it is addressed |
|---|---|
| 1 Gateway credential persisted and served | FR-7, AC-9, gap G15, "Persisted parse result", "Worker configuration shape", Security (Secrets), lane L5 |
| 2 Empty-environment comparison cannot run | FR-32, AC-37, "Rendered Compose" in the test plan, "Compose substitutions" |
| 3 Fetch run starves requeue and predicates | FR-14, FR-16, AC-20, Goal 9, two edge-case rows |
| 4 Rollback claims contradicted by the code | FR-34, AC-39, the migration notes table, Rollback, Irreversible, three edge-case rows |
| 5 Predicate reset by slug shape | The reset statement is removed from the migration notes and from Rollback; FR-27 and AC-32 add the record |
| 6 Slice gate can report on an empty slice | FR-35, FR-16 (`--expect-due`), AC-40, the slice query, runbook steps 2 to 7 |
| 7 Release measurement ignores CID in search text | Goal 1, FR-33, AC-36, AC-38, the manifest query |

The rows marked "revision 13" come first, then those marked
"revision 12", then those marked
"revision 11", then those marked
"revision 10", then those marked "revision 9",
then those marked "revision 8",
then those marked "revision 7", then those marked "revision 6", then
those marked "revision 5".
Each records a choice a revision had to make to write a requested rule
down, or a consequence of the requested rule that an owner may want to
revisit, with a default. None disputes a finding, except that the rows
marked "revision 13" record where the owner's decision set aside findings
1 to 3 of the critique of revision 12. Of the rows marked "revision 13",
one is the follow-up the owner asked to have recorded, four record a
conflict between a requested change and another part of revision 12,
resolved in favor of the request, one records a choice the request left
open, and two record a consequence of the request. Of the rows marked
"revision 12", one records a choice the finding's wording left open,
two record a consequence of the requested wording, and two record an
edit that goes further than its finding asked; the six rows that served
finding 1 of that critique are removed with the stateless rule. Of the
rows marked
"revision 11", one records a conflict between a finding and a row of
revision 10, resolved in favor of the finding; six record a choice the
finding's wording left open; and two record a consequence of the
requested wording. Of the rows marked
"revision 10", five record a conflict between a requested change and
another part of revision 9, resolved in favor of the request; seven
record a choice the request left open; two record a consequence of the
requested wording; and two record an edit that goes further than the
request asked. Of the rows marked
"revision 9", four record a choice the finding's wording left open, two
record a consequence of the requested wording, and one records an edit
that goes further than its finding asked. Of the rows marked
"revision 8", four record a choice the finding's wording left open, four
record a consequence of the requested wording, and one records an edit
that goes one sentence further than its finding asked. Of the rows marked
"revision 7", two record a conflict between a requested change and another
sentence of revision 6, resolved in favor of the request, and two record a
consequence of the requested wording.

Three rows below record where an edit goes further than its finding asked
(findings 5 and 6 of the critique of revision 2, and the consequence of
its finding 4), with the reason. The two rows marked "revision 2" carry
over extensions made for that critique. Of the rows marked "revision 4",
two record a conflict between a requested change and another part of
revision 3, resolved in favor of the request. The other three record a
choice that revision had to make to write the requested slice-gate rule
down, each with a maintainer default.

The defaults keep the document complete, but they do not authorize work
on the boundaries listed under "Boundary changes": those lanes start only
once their issue scope is explicitly agreed.

| Question | Owner | Default if unanswered |
|---|---|---|
| Revision 13, follow-up: Stateless atom-services vocabulary handling and provider redirect policy for vocabulary URLs. | Maintainer | Separate issue. Nothing in this spec depends on it. It starts from findings 1 to 3 of the critique of revision 12: (1) with `classification.pluginIds: ['default-url']`, `process` forwards the filter, `legacy-vocabulary` is filtered out, and `https://schema.org/keywords` is classified `WebSite` through the resolver's pinned HTTP transport, before any enrichment-time bypass could act; (2) the default URL resolver and the enrichment HTTP hop use the pinned Node transport of `@0xintuition/atom-parser/ssrf`, so a replaced global `fetch` records none of their requests, and a zero-request proof needs fail-closed interception of both transports installed before the runtime is imported; (3) the pinned OpenGraph provider follows public redirects and its page-source policy admits schema.org, so a target of `https://example.com/from` that answers 302 reaches `https://schema.org/Thing`, and removing URL fields from the handoff does not constrain redirects. |
| Revision 13, conflict: revision 12 extended the vocabulary rule to `/v1/process` and `/v1/process/batch` (FR-23, gap G27, AC-28, "Stateless processing response", FR-30, the migration notes, "Boundary changes", lane L8). The owner's decision limits the rule to the three KG worker stages with the default plugin list. Which holds? | Owner, decided | The owner's decision. Every stateless clause is removed. `services/atom-services` changes only by registering the plugin (FR-22), and `process` is not edited. |
| Revision 13, conflict: findings 1 to 3 of the critique of revision 12 ask for a plugin-filter override in `process`, fail-closed interception of both HTTP transports in the stateless tests, and rejection of vocabulary destinations in the provider transport, redirect hops included. The owner's decision says to add none of them. Which holds? | Owner, decided | The owner's decision. None is added. The three findings are the evidence the follow-up starts from (first row). |
| Revision 13, conflict: Goal 5, the Security SSRF paragraph, lane L8's goal and two edge-case reasons said a vocabulary page is "never fetched", and Security said a provider "cannot be steered" to a URL the selector rejected. A redirect or a stateless call can still reach such a page. Which wording holds? | Owner, decided | The owner's: no KG worker stage selects a vocabulary URL as a fetch or enrichment target, a term atom is parsed and classified without a request, and providers are handed the selected target and no other URL of the document. The five places are reworded to say that and nothing wider. |
| Revision 13, conflict: AC-21 said `--retry-deferred --yes` makes "every unclaimed `pending` row" due, while FR-16 resets only pending rows with `deferrals > 0` and no live claim. Which holds? | Owner, decided | FR-16. AC-21 carries the wording of finding 4, and its command test seeds a pending row with zero deferrals and a future counted-attempt deadline that must stay unchanged. |
| Revision 13, item 4: AC-28 may no longer claim to observe every network request. What does its worker test assert instead of "the transport saw zero requests"? | Spec author | The three stage statuses, the captured `parseAtom` options (`remoteFetch: false`), an enrichment plan with no target URL, zero stored artifacts, the retained `DefinedTerm` document, and zero requests recorded by the mocked transports the worker functions were given. Each is a clause FR-23 already had. Nothing is asserted about requests outside those mocks. |
| Revision 13, consequence: a `/v1/process` call that does not restrict the plugin list now classifies a schema.org term URL as `DefinedTerm` (FR-22), then rebuilds the enrichment URL from the raw input as it does today, so a provider may request the vocabulary page. A call with `classification.pluginIds` that leave out `legacy-vocabulary` classifies the URL as today. Is that accepted for this change? | Owner, decided | Yes. The stateless paths keep today's request handling, and their vocabulary handling is the follow-up. This spec proves only that both runtimes register the same plugin list (AC-27). |
| Revision 13, consequence: the agreed issue for lane L8 no longer has to cover a `/v1/process` response change, and `docs/api-reference.md` gets no `POST /v1/process` sentence. Does L8 still need an agreed issue? | Maintainer | Yes, for the classification output, as before revision 12. The stateless response is unchanged by this spec, so there is nothing to document for it. |
| Revision 12, finding 2, consequence: nested junk values stay in `data_resolved` and are served by the API. Is that accepted? | Maintainer | Yes, as the finding words it: nested values are outside the guarantee. Display fields and search text read top-level keys only. A recursive rule would rewrite nested structures the legacy indexer kept as they were, and would need its own parity measurement. |
| Revision 12, finding 3: the bounded-window run needs stale atoms, and a window indexed on the head has none. How does the reviewer get them? | Maintainer | By indexing window B on the commit before the L4 and L5 integration merge with `KEEP_SMOKE_STACK=1`, then upgrading the kept stack. That is also the situation the runbook is written for, a node that already parsed these atoms. Marking rows stale by hand in SQL would test a state no deployment produces. |
| Revision 12, finding 3, consequence: with at most 61 CIDs the 99% rule passes only when every CID resolves, while AC-35 asks the same window for names on 95% of atoms. Should the bounded window have a lower gate threshold? | Maintainer | No, as the finding words it: the reviewer passes the slice gate against the recorded actual population. One CID no gateway serves fails the gate. The reviewer then retries under step 6 or adds a keyed gateway, and a persistent miss is reported on the L11 review with the slice report attached, not waived. |
| Revision 12, finding 3, extension: the finding words the variant for window B. Should FR-35 state the rule for any scan that ends before the fifth page? | Spec author | Yes, one paragraph in FR-35 and one sentence in step 3: the slice is the non-empty pages, bounded by the last selected id of the last non-empty page. A testnet or a young node has the same shortfall as window B, and a null cursor is no bound on any of them. The gate rule is unchanged. |
| Revision 12, finding 3, extension: the reviewer check lived only in lane L11's text. Should it be an acceptance criterion with a verification map row? | Spec author | Yes: the bounded-window clause of AC-35, tied to FR-35, with the outputs the reviewer keeps. L10 keeps the window runs of AC-35 and L11 takes this clause. Without it the check had no named proof. |
| Revision 11, conflict (finding 2): the revision 10 row on part A1 below recorded that a header given in `headers` "is echoed nowhere in the result", and FR-3 and AC-4 said so. The finding says the returned response headers and bytes may reflect request values. Which holds? | Owner, decided by the critique | The finding. `fetchRemoteBytes` copies no request header or value into its diagnostics, errors or logs, and returns the response's headers and bytes as received. Keeping an echoed value out of Core's output is Core's job (FR-37, item 4), and AC-42 proves it. The revision 10 row is marked as superseded. |
| Revision 11, finding 1: the reference check is code, not SQL, and a failed node has no parse result to read a kind from. How is the recovery set's kind decided, how is a page read, and does the report change? | Maintainer | Kind `ipfs`, from the check, as the finding words it. The command reads failed and skipped rows below the current revision whose `data` starts with `ipfs://`, the prefix test the forecast already reads by, applies the check in code, and fills the page to `limit` in id order together with the completed rows. The requeue reason stays `stale_parse_revision` and the report gains no field: `selected`, `ids` and `requeued` cover both parts. A separate count is a follow-up if operators ask for one. |
| Revision 11, finding 1: is there a condition on the stage's attempts or on its stored error? The finding says "failed or skipped nodes below the current revision" and names neither. | Maintainer | No. A failed valid IPFS node is selected at its maximum attempts or below, with a retriable error or not. Resetting a node the parse worker would have retried anyway costs one requeue. A condition on attempts would tie the command to `WORKERS_MAX_ATTEMPTS`, which an operator can change between the failure and the scan. |
| Revision 11, finding 1: which lane delivers the recovery set? FR-17's command belongs to L4, the reference check to L5, and the criterion's last step needs the resolve loop of L6. | Maintainer | L5 delivers the selection and the reset, as an extension of the command L4 created, and proves that half of AC-13's recovery clause. L6 proves the half that runs from the scan to a promoted name. L4 and L5 are one deployment unit, so no supported deployment has the command without the recovery set. Making L4 depend on L1 instead would hold the normalizer lane behind an upstream release it does not otherwise need. |
| Revision 11, finding 1: the existing `kg-backfill-parse` already resets failed and skipped parse rows with their attempts. Should the runbook use it instead of a wider stale selection? | Maintainer | No, as the finding words it: the stale selection includes these nodes and resets them "through the same cascading requeue path". `kg-backfill-parse` resets failed rows of every kind, does not cascade to classification and enrichment, and has no `data` filter, cursor or dry run that could serve as the completeness check of step 9. It stays the tool for failed nodes outside the recovery set (a malformed URI, a rejected reference, a URL or JSON atom), which this change does not reset. |
| Revision 11, finding 1, consequence: a recovered node whose parse fails again is in the recovery set again, so one persistently failing valid IPFS atom keeps the dry run of step 9 non-empty and the backfill "not complete", even when `meets_goal` is already true. Is that accepted? | Maintainer | Yes, as the finding words it: the full backfill is not complete while any such node remains. FR-8 completes parse for every IPFS reference, so a repeated failure is a database or parser fault with a stored error to read. One scan never selects the node twice, so the command cannot loop on it. A round limit or an exclusion list would bring back the silently unresolved member the finding removes. |
| Revision 11, finding 2: what does "diagnostics" cover in FR-3, and what may Core report about `Retry-After`? The finding says "parsed retry delays or the presence of Retry-After". | Packages maintainer for FR-3; maintainer for the report | Diagnostics are every field of the result other than `headers` and `bytes`: `outcome`, `statusCode` and `reason`. Core reports the cooldown as a parsed number of seconds and the per-host `retryAfterSeen` count, which says how many responses carried the header. No output carries a raw `Retry-After` or a gateway's `Content-Type`. |
| Revision 11, finding 2, consequence: `fetchRemoteBytes` hands back `headers.retryAfter` and `headers.contentType` as raw strings that can hold a reflected secret, so every caller of this upstream export has to treat them as untrusted. Should the function return a parsed delay instead of the raw header? | Packages maintainer | No. The raw string is the result shape revision 6 fixed when it required that the status and `Retry-After` are preserved, and clamping a delay is Core's rule (FR-13), not the transport's. The package documentation states that response headers and bytes are untrusted and may reflect request values. |
| Revision 11, finding 3: the schedule assertion needs a request to both gateways on every attempt, but repeated gateway failures open a circuit and a 429 starts a cooldown, either of which delays an attempt. How does the test get the exact times? | Spec author | With gateways that answer 503 at once and a circuit threshold above thirteen, so that no circuit opens and no cooldown starts. Two contrast runs, one with 429 and `Retry-After: 120` and one with the default threshold, assert the other half of the finding's sentence: an attempt never starts before its listed time, and there are at most thirteen in the 24 hours. |
| Revision 10, conflict (part A): non-goal 17 excluded "authenticated gateway tokens or headers", and this table held "Should a dedicated gateway support a token or custom header? No. URL only." The request adds a secret request header. Which holds? | Owner, decided by the change request | The request. Decision 6 records it. Non-goal 17 now lists only what stays out of scope (a key in a URL or query parameter, a key for a public gateway, more than one header, more than one dedicated gateway, signed requests), and the old question row is removed. |
| Revision 10, conflict (part A): Security said "No new secret exists", "Boundary changes" listed `example.env` as not changed, and lane L6 listed gateway credentials as out of scope. The request adds a secret setting and two `example.env` lines. Which holds? | Owner, decided by the change request | The request. Security names the token as the one new secret with its controls, `example.env` moves to the changed files for exactly two lines, and L6 delivers FR-36 and FR-37. The token is optional and unset by default, so the default stack is still keyless. |
| Revision 10, conflict (part A): FR-12 and FR-18 gave every gateway one in-flight cap, `WORKERS_IPFS_GATEWAY_MAX_CONCURRENT`. The request gives the dedicated gateway its own. Which holds? | Owner, decided by the change request | The request. `WORKERS_IPFS_GATEWAY_MAX_CONCURRENT` (default 8) now caps each public gateway only, and `WORKERS_IPFS_DEDICATED_GATEWAY_MAX_CONCURRENT` (default 32, 1 to 128) caps the dedicated gateway. Neither setting exists in a released version, so nothing migrates. |
| Revision 10, conflict (part A): Goal 9, FR-14, FR-15 and a default in this table fixed the batch at 50 CIDs and the requeue step at 200 nodes, and Goal 9 and "Throughput" estimated "about 2 hours". The request asks for the batch to be re-checked and, failing that, sized from the configured rates, with the effective estimate stated. Which holds? | Owner, decided by the change request | The request. The check fails for a dedicated gateway ahead of the default public pool (about 6 requests per second with a fixed batch of 50), so the batch is `min(1000, max(50, ceil(25 × R)))`. It is still 50 on the default pool, where every earlier statement about 50 and 200 holds. The estimate is about 2.2 hours with the dedicated gateway alone and about 2.5 hours with the default public pool behind it. |
| Revision 10, conflict (part B): FR-16 said that on every exit no row carries the invocation's claim token, while FR-31 forbids an expired owner from updating a row. Which holds? | Owner, decided by the change request | The critique's wording, as requested: no row has a live claim owned by the invocation, only claims that still match the token and an unexpired lease are released, and shutdown does not bypass the FR-31 guard. |
| Revision 10, part A4: the request offers two ways to settle the batch question, show that 50 does not cap a 20-per-second gateway or size the batch from the rates. Which is taken, and with what rule? | Owner | Sizing, because the showing fails in the configuration an operator gets by adding a keyed gateway and leaving the public pool at its default. The rule is 25 seconds of the pool's summed configured rate, at least 50 and at most 1,000 rows. 25 seconds is what a batch of 50 takes on the default pool and stays inside the 30-second dispatch wait. A continuous claim with no batch boundary would remove the gap altogether, but it would undo the one-batch-then-requeue order that revision 3 introduced against starvation. |
| Revision 10, part A5: the fourth criterion says "the default dedicated settings". Is the public pool part of that run? | Spec author | AC-44 runs both: the dedicated gateway alone, where the bound is on the whole run, and the dedicated gateway ahead of the default public pool, where the bound is on the requests the dedicated mock received. Both must reach 18 per second. |
| Revision 10, part A2: the request lists "Compose output" among the places the token must never appear. `docker compose config` prints every interpolated value. What does the rule cover? | Owner | The committed Compose file (no literal, passed by reference, worker services only), the output of the services, and the output of tests and CI, which never print a rendered environment. `docker compose config` run by the operator prints the operator's own token, as it prints every provider key; Core cannot redact it, and the runbook says not to share it. |
| Revision 10, part A1 and A3: what is a valid header name, and what is a valid token value? The request says "a valid HTTP header name" and nothing about the value. | Maintainer | Name: an HTTP field-name token, and not `accept` or `host`, which the request sets itself. Value: trimmed, at most 4,096 characters of printable ASCII, so `Bearer <key>` is accepted and a line break cannot be injected into the request. An invalid value fails startup with an error that does not contain it. |
| Revision 10, part A2: is the token passed to all three worker services or to `workers-parse` only? Only the parse worker's process fetches. | Maintainer | All three, through the shared `workers-env` block, as FR-32 passes every other feature setting. That block is defined on `workers-parse` and merged into the other two, so a parse-only variable needs the block split. The classification and enrichment workers load the configuration and never read its `ipfs` section. Splitting the block is a follow-up if the narrower exposure is wanted. |
| Revision 10, part A2: should startup refuse a token when the dedicated gateway URL is plain HTTP? | Maintainer | No. The existing guard already denies plain HTTP unless the operator relaxes it outside the default stack (non-goal 19), so with defaults the header never leaves over HTTP. The documentation says to use HTTPS. A second rule would duplicate the guard for one case. |
| Revision 10, part A1: a missing or wrong key shows as 401 or 403. Should Core probe the dedicated gateway at startup, or treat a 401 differently from other errors? | Maintainer | No. A 401 is `gateway_error` under FR-13, unchanged: it opens that gateway's circuit, defers the CID and is never counted. The operator sees it in the slice report's per-host status counts and in the fetch metric, and the runbook says where to look. A startup probe would make the worker depend on the network to start. |
| Revision 10, part A1: should the upstream `fetchRemoteBytes` requirement (FR-3) say anything about the new header? The request relies on the `headers` option FR-3 already has. | Packages maintainer | Yes, one sentence and one clause of AC-4: a header given in `headers` goes to the requested URL only and is echoed nowhere in the result. "Errors" is in the request's secrecy list, and the transport's result is where a request error would carry it. This goes further than the request asked. Superseded in part by revision 11 (finding 2): the header still goes to the requested URL only and into no diagnostic, error or log entry, but the response's headers and bytes are returned as received and may reflect it. |
| Revision 10, part A4, extension: the request sizes the batch. Should the requeue limit follow it? | Maintainer | Yes, four times the batch size, which is the 200-to-50 ratio revision 9 had. A batch of 500 resolved documents with a requeue step still limited to 200 nodes would requeue fewer nodes per tick than the tick resolved, which is the starvation revision 3 removed. The predicate step stays at 200 rows per tick. |
| Revision 10, part A4, consequence: with the dedicated gateway ahead of the default public pool, the dispatch rule of revision 7 sends about 2 of every 22 CIDs to a public gateway, and each batch waits for the slowest public answer. That costs about 0.3 hours of a backfill. Should a dedicated gateway be waited on instead? | Owner | No. The dispatch rule is the owner's wording from revision 6 and is unchanged. The runbook states both estimates and says that setting `WORKERS_IPFS_GATEWAYS` to empty uses the dedicated gateway alone. |
| Revision 10, part B, consequence: a row whose owner's claim expired before shutdown keeps that token and expiry until another owner claims it. If fetching is then disabled, the expired token stays indefinitely. Is that accepted? | Maintainer | Yes, as the critique words it. An expired token is not a live claim: the row is due, the slice snapshot does not count it in `liveClaims`, and the next claim overwrites it. Clearing it at shutdown would need a write without the FR-31 guard. |
| Revision 9, finding 2: how is "no supported deployment contains L4 without L5" enforced? The finding requires the unit and names no mechanism. | Maintainer | One integration branch: L4 and L5 stay separate tickets with separate reviews, both merge into that branch, and it merges into `main` once, after the acceptance criteria of both lanes pass on its head. This departs, for this pair only, from the repository's habit of merging each short-lived branch straight into `main`. The alternative is one pull request that carries both lanes, which gives the same guarantee and a larger review. Merging L4 into `main` first and withholding a release does not work: the quick start builds from a clone, so `main` is deployed. |
| Revision 9, finding 2, consequence: L4 no longer reaches `main` on its own, so raw-type promotion and normalization of inline JSON-LD wait for L5, and through it for L1 and L3. Is that accepted? | Maintainer | Yes, as the finding words it: L4 and L5 form one deployment unit. Splitting L4 so that its non-IPFS parts ship earlier would need a parse-side rule for IPFS documents that exists only until L5 lands. |
| Revision 9, finding 4: what does Core record when the deadline expires while its cache read has not settled? The finding fixes the parser's result and says nothing about the worker. | Maintainer | Nothing: the claim is handled as a database error, on the path a read that raised an error already takes (FR-7). Completing the parse as `pending` would record a state the worker never read; the requeue step would correct it later, but a hung database is a fault the stage's retry and database circuit already exist for. |
| Revision 9, finding 4: the deadline is the gateway request timeout, 15 s by default and up to 120 s, which can exceed the 60 s parse lease. Should the cache read have its own, shorter deadline? | Maintainer | No, as the finding words it: the effective `ipfsRequestTimeoutMs`. A separate deadline would add a parser option and a worker setting. With a timeout above the lease, a node can be claimed again while the first read hangs; the stage's run-id guard then refuses the first worker's write, as it does for any slow parse today. |
| Revision 9, finding 4: how does the parser's test inject a clock, when FR-1 adds no public option for one? | Packages maintainer | The test runner's fake timers. The deadline is an ordinary timer inside `parseAtom`. A public `now` or timer option would widen `ParseOptions`, a parser interface, for a test's benefit. |
| Revision 9, finding 1, consequence: an operator who followed today's advice and disabled remote parse fetching to keep a node off the network has no application-level way to do it, before or after this change. Should Core add switches for classification and enrichment requests? | Maintainer | No, not in this change. The documentation states what the two switches cover and that whole-node egress isolation requires network-level enforcement. Offline classification and enrichment modes are a separate proposal with their own issue; they would change what those stages produce. |
| Revision 9, finding 3, extension: the finding replaces one runbook sentence. Should FR-17 also define a scan, and AC-13 test the fresh-scan rule? | Spec author | Yes. The definition changes no behavior of the command; it gives the runbook rule a requirement to cite and a database test that fails if stale URL and JSON atoms with ids below the slice cursor are left behind. |
| Revision 8, finding 1, consequence: a slice that contains a node whose parse stays `failed` can never become ready, so it can never be gated. Should slice mode take an override that leaves such a node out? | Maintainer | No, as the finding words it: such nodes block readiness and cannot be excluded by recording a smaller population. The operator reads the stored error, fixes the cause and requeues the node with `kg-requeue-parse`, or gates a new slice from later pages. FR-8 completes parse for every IPFS reference, so a failed parse in a slice is a database or parser fault worth stopping for. |
| Revision 8, finding 1, consequence: "every slice node" includes a malformed `ipfs://` URI, which parses as plain text and which `--kinds=ipfs` never selects. With the runbook's revision 7 flags such a node would stay below the current revision and hold its slice at `not_ready`; mainnet has 121 of them. How is that avoided? | Maintainer | The runbook requeues slice pages with `--kinds=ipfs,plain_string --data-prefix=ipfs://`, which selects exactly the stale nodes the slice query counts. Limiting the revision test to nodes of parse kind `ipfs` would depart from the finding's wording and needs the parse result to be trusted for the kind, which is what the finding distrusts. |
| Revision 8, finding 1: the runbook's slice query runs in `psql` and cannot read the revision constant from the code. Where does the operator get it? | Maintainer | `kg-requeue-stale-parse` prints `currentRevision` in every output, and the query takes it as the `revision` variable. The slice snapshot of `kg-resolve-ipfs` reads the constant itself, so the gate does not depend on the operator's value. The slice query also gains a `stale` column beside `failed`; both are diagnostics that decide nothing. |
| Revision 8, finding 2: is there a limit on how long `kg-requeue-stale-parse --yes` retries a leased node? The finding says "until each is reset or no longer matches the stale selection". | Maintainer | No limit. A lease lasts `WORKERS_LEASE_MS` (60 s by default) and no worker renews it, and a stage is claimed at most `WORKERS_MAX_ATTEMPTS` times, so the wait is bounded in practice. An operator who will not wait interrupts the command, which exits 1 with a resume cursor. A round limit would bring back the skipped node the finding removes. |
| Revision 8, finding 2: which value is the resume cursor? The finding requires one "preceding every unhandled node" and does not pick it. | Maintainer | The cursor the page started after: the `--after` value, or `null` when none was given. Handled nodes no longer match the stale selection, so rerunning the page selects only what is still stale. A tighter cursor, the last handled id before the first unhandled one, saves nothing and adds a rule. |
| Revision 8, finding 2, consequence: a page of `kg-requeue-stale-parse --yes` now returns only when its last leased node is released, so on a busy node a page can take a lease period or more instead of returning at once. Is that accepted? | Maintainer | Yes, as the finding words it: the cursor advances only after all selected nodes are handled. The first pass resets every unleased node immediately; only the leased remainder waits. |
| Revision 8, finding 3: how do tests control the clock of the existing stage actions, which take no `now`? The finding says "separately" and names no means. | Maintainer | By seeding or updating the stage's lease-expiry column, or by overriding the test runner's system time. No `now` input is added to a stage action: that would change an interface FR-15 and FR-31 keep. |
| Revision 8, finding 5, consequence: `WORKERS_PARSE_REMOTE_FETCH=false` no longer keeps IPFS atoms unresolved, and it never governed the resolve loop. An operator who set it to keep a node off the network, as `docs/configuration.md` advises today, gets gateway requests after upgrading unless `WORKERS_IPFS_FETCH_ENABLED=false` is set too. Is that accepted? | Maintainer | Yes, as the finding words it: the two settings are independent. `docs/configuration.md`, the runbook's "Turning it off" and the security notes say that setting both to false disables URL inspection and IPFS gateway requests in the parse-worker process, and AC-22 proves that configuration makes no request from the parse and IPFS resolve loops. Revision 9 removed this row's earlier claim that the two settings keep a node off the network: classification and enrichment stay active, and isolation requires network-level enforcement. Coupling the two would bring back the undefined case the finding removes. |
| Revision 8, finding 4, extension: the finding replaces one baseline sentence and qualifies non-goal 8. Should Goal 7 also say that it targets the registry and not triple labels? | Spec author | Yes, one sentence. It changes no target and no requirement, and it puts the distinction where a builder reads the goal, which is the mistake the finding names. |
| Revision 7, conflict (change 1): FR-20's second sentence said, without qualification, that search text is built from the normalized `name` and `description`. The requested first sentence preserves artifact-derived identity promotion for non-IPFS parse kinds, whose search text is built from the provider artifact. Which holds? | Owner, decided by the change request | The request. The sentence now applies to structured-document promotions only. For a non-IPFS parse kind the identity branch is tested first, as on `main`, and its `dataResolved` and `searchText` are what `main` builds, including when the plan also has a structured document and when there is no artifact (nothing promoted). AC-25's appended clause proves the no-document case. |
| Revision 7, change 1, consequence: for an IPFS atom with an identity plan whose parse result passes the verification condition, the promoted document is the normalized structured document, where `main`'s identity branch would promote presentation derived from the provider artifact. Is that accepted? | Maintainer | Yes, as the requested sentence words it: the condition is applied before either branch and, when it passes, the promoted document is the normalized structured document. The provider artifact is still stored. Letting the identity branch win for a verified IPFS atom would store a `data_resolved` that is not the normalized verified document, so the attestation rule under "Security and privacy" would be false for an atom whose document was verified. |
| Revision 7, conflict (change 3): FR-12 said that when a usable gateway lacks only a token or a slot, the loop waits up to 30 s for one and then skips it, which reads as one wait per gateway. The requested rule waits on all not-yet-tried usable gateways together. Which holds? | Owner, decided by the change request | The request. The earlier sentences are kept and are read through the appended rule: there is one shared wait of at most 30 s per dispatch, the request goes to the first waited-on gateway in pool order that gains a token and a free slot, and on expiry every gateway still waited on is skipped. A CID that is then asked of the next gateway after a non-resolving answer starts a new dispatch with its own wait. |
| Revision 7, change 3, consequence: with a dedicated gateway ahead of the public pool, a CID is dispatched to a public gateway that has capacity whenever the dedicated gateway has no token or free slot, instead of waiting for the dedicated one. A dedicated-gateway backfill therefore also sends the public gateways up to their configured rate. Is that accepted? | Maintainer | Yes, as the rule words it: never wait on an earlier gateway while a later usable gateway can dispatch. The dedicated gateway is still asked first whenever it has capacity (AC-15). An operator who wants only the dedicated gateway used sets `WORKERS_IPFS_GATEWAYS` to empty, which FR-18 defines as no public pool. |
| Revision 6, finding 1: how does `fetchRemoteBytes` report a response whose body is over the cap, so that Core can classify by status first? The finding requires that the status and `Retry-After` are preserved and does not name the result's shape. | Packages maintainer | Outcome `oversized` with no `bytes`, and `statusCode` and `headers` filled from the response, as the parser's `inspectResponse` already reports status with `oversized` in 0.1.0. Core reads `statusCode` first and the outcome second. A separate outcome per status would change `RemoteOutcome`, a parser output shape. |
| Revision 6, finding 1, consequence: a 404 or 410 with a body over the cap is `not_found`, a CID-specific answer that counts when the whole pool agrees. Is that accepted? | Maintainer | Yes, as the finding words it: 404/410 is `not_found` regardless of body length. It is the same evidence about the CID as a 404 with a small body. |
| Revision 6, finding 2: does the condition on enrichment completion also cover an IPFS atom whose promoted fields would come from the identity branch of `buildEnrichmentCompletionPromotedFields` (`WORKERS_IID_READ_ENABLED=true`)? The finding's wording has no exception. | Maintainer | Yes. For parse kind `ipfs`, no enrichment completion supplies `dataResolved` or `searchText` without a verified parse result, whichever branch would build them. An exception would let an identity derived from an unchecked document write promoted fields. |
| Revision 6, finding 2, consequence: on a node that ran an earlier version with a dedicated gateway, an IPFS atom keeps its old promoted document, untrimmed, until it is re-parsed from a verified block. Enrichment retries no longer refresh it. Is that accepted? | Maintainer | Yes, as the finding requires. The backfill re-parses every IPFS atom (`kg-requeue-stale-parse`), after which the document is verified and normalized. The attestation rule already tells a consumer the retained value is unattested. |
| Revision 6, finding 3, consequence: the slice-mode requeue step is filtered by the invocation's candidates, not by all slice CIDs. A slice node whose CID an earlier invocation resolved, and that was not requeued before that invocation ended, is left to the background requeue step. Is that enough? | Maintainer | Yes, as the finding words it. The background step runs in every parse-worker process with fetching on or off, and runbook step 6 waits for `unparsed = 0` before a retry. Filtering by all slice CIDs would let a slice run reset nodes it never fetched for. |
| Revision 5, finding 1, consequence: with no fallback, a URL atom that serves a schema.org JSON document with no permitted `url` or `sameAs` gets no enrichment target, where today its own address is the target. Is that accepted? | Maintainer | Yes, as the finding requires. The case is narrow: the parser gives a URL atom a structured document only when the response body is JSON, so a URL atom whose page is HTML keeps today's fallback. Keeping the atom's own address for such atoms would need a rule for when a document's silence about `url` means "this page", which FR-21 does not have. |
| Revision 5, finding 1, consequence: the classified input no longer carries the document's other `sameAs` entries. A provider that today matches on a later entry, such as a TMDB link listed after the first `sameAs`, no longer sees it. Is one target per document enough? | Maintainer | Yes, as the finding requires: the selected target is the only URL providers receive. Offering providers every permitted `sameAs` entry is a follow-up that needs its own rule for filtering vocabulary URLs out of the list. |
| Revision 5, finding 2: what exit status does a foreground run interrupted by SIGINT or SIGTERM return outside slice mode, and how does a report say why the run stopped? The finding fixes exit 1 for "no gateway usable" and says shutdown stops the command, without an exit status. | Maintainer | Exit 1 on shutdown, as slice mode already returns when candidates are left unattempted, and one new report field, `stopReason`. Without the field, exit 1 from an unusable pool, from shutdown and from `--expect-due` cannot be told apart in a script. |
| Revision 5, finding 3: how is the forecast's population read for nodes that were never requeued? Their parse result is in the previous shape or absent, so it cannot say whether FR-8 would reject the reference. | Maintainer | From node `data`, through the same pure reference check the parse worker uses (FR-8). The command reads about 147,000 short strings once per invocation. Reading parse results instead would count only re-parsed nodes, which is the error the finding describes. |
| Revision 5, finding 3: a slice invocation can pass the gate while resolving nothing, when coverage was already met and every remaining candidate was counted or deferred. Its estimate is null. Does it satisfy step 6? | Maintainer | No, as the finding states: a null estimate cannot satisfy step 6. The operator gates on a new slice. `gatePassed` itself is unchanged, so the report still says that coverage, attempts and hash checks were met. |
| Revision 4, conflict (finding 2): revision 3 required every gate run to pass `--expect-due` equal to the slice population, and the Finding 6 row below still describes that flag as the gate's check. The requested retry rule makes the expected-due count the candidate count of each invocation. Which holds? | Owner, decided by the change request | The request. In slice mode the command derives the expected-due count from its candidate snapshot, and `--expect-due` is not accepted there. The flag stays for runs without a slice, as FR-16 and the first bullet of AC-40 state. The preconditions it enforced for the gate are now the `not_ready` and `live_claim` refusals. |
| Revision 4, conflict (finding 5): Goal 8 said 100% of promoted IPFS content has been checked against its CID. The requested wording says a value retained from an earlier version carries no guarantee. Which holds? | Owner, decided by the change request | The request. Goal 8 now covers the content this change promotes, and points to the attestation rule for retained values. No reversal or scrub of retained values is added, in line with FR-34. |
| Revision 4, finding 2: should `kg-resolve-ipfs` take the original population and evaluate the gate rule itself, or only report the four counts and leave the comparison to the operator? | Maintainer | The command takes `--slice-population` and reports `coverageMet` and `gatePassed`, so the rule is integer arithmetic in one place and AC-40 can test it. The exit status still follows the requested rule alone: 1 when fewer candidates were attempted than were snapshotted. The runbook-only alternative relies on the operator doing the multiplication. |
| Revision 4, finding 2: with several reports for one slice, whose hash-mismatch count decides the gate? | Maintainer | The passing invocation's. A mismatch in an earlier run is the operator's reason to fix the pool before retrying. If that earlier run also resolved every CID, no retry has a candidate, and the changed pool is gated on a new slice. |
| Revision 4, finding 2: an atom indexed into the slice's id range after the population was recorded adds a CID to the slice. Does it count? | Maintainer | Yes in `resolvedAfter` if it resolves, and the denominator stays the original population, as the gate rule states. The report shows `sliceCids` beside `originalPopulation`, so the surplus is visible. At mainnet's rate it is under one CID per hour for a 5,000-atom slice, against a margin of 50. Excluding such atoms needs a per-node marker that does not exist. |
| Finding 4, consequence: should Core ship a command that reverses promoted documents and raw types after a rollback? | Maintainer | No. This change ships no reversal. A reversal is a separately reviewed data-repair plan with its own issue, because the previous value of `data_resolved` is not recorded per atom and a blanket reset would also erase documents promoted by other means. |
| Finding 5, extension: the finding asks only that the reset statement be removed. Should the predicate step also record what it writes, so that a later reversal has exact values to compare against? | Maintainer | Yes: one `kg predicate refined` log entry per refined row, and a registry export before deployment in the runbook. No table or column is added. Without a record, a later reversal could only guess ownership from the slug's shape, which the finding rules out. If log retention is too weak a record, the alternative is a `metadata` key on the row, which needs its own issue. |
| Finding 6, extension: the finding asks for a runbook procedure and a check. Should `kg-resolve-ipfs` enforce the precondition with `--expect-due`? | Maintainer | Yes. A flag turns "an empty or incomplete slice report cannot pass" into an exit status that AC-40 can test, including the case where a background resolver claims the slice first. The runbook-only alternative relies on the operator reading two numbers. |
| Revision 2, deferral of mixed outcomes: when one gateway gives a CID-specific answer and another is skipped or failing, is the attempt counted or deferred? | Maintainer | Deferred. So `unavailable` always means every gateway answered about the CID eight times. Otherwise a 404 from one gateway during another's long outage would still park a document only the second one holds. |
| Revision 2, timeouts only: should a CID that only ever produces timeouts settle? Both default gateways hang on a CID nobody hosts instead of answering 404 (checked 2026-11-24). | Maintainer | No. It stays `pending`, with up to thirteen attempts in its first 24 hours and at most four a day once its backoff reaches the six-hour cap, each asking a gateway at most once, and it is claimed after fresh rows. Settling it would again let a long outage mark valid documents unavailable. A dedicated gateway that answers 404 settles such CIDs in eight attempts. |
| Is one batch of 50 per tick the right unit between requeue steps? A larger batch has less per-tick overhead; a smaller one shortens the wait before a verified document reaches its atom. | Maintainer | 50 on the default pool. At the default 2 requests per second a batch takes about 25 s, and full batches follow each other with no sleep, so backfill throughput is unchanged. Revision 10 keeps that 25 s and sizes the batch from the configured rates above 2 requests per second (FR-14), as the owner requested. |
| Should an operator who had a credential in the dedicated gateway URL be told to rotate it? | Maintainer | Yes, in the runbook, once no parse result carries `hints.gatewayUrl`. The value was already stored and served by the detail API before this change. |
| Is a 6-hour cap on the deferral backoff right? A shorter cap recovers sooner after a long outage on a small node; a longer one sends fewer doomed requests to public gateways. | Maintainer | 6 hours, with `kg-resolve-ipfs --retry-deferred --yes` for an operator who wants an immediate retry. |
| Is the reference manifest committed to the repository (about 5 MB compressed) or published as a release asset with its hash committed? | Maintainer | Committed under `tests/fixtures/legacy-mainnet/manifest/`, so the coverage query works from a clone and the population cannot disappear with the legacy indexer. |
| Should Compose also pass `WORKERS_PARSE_ALLOW_HTTP` and `WORKERS_PARSE_ALLOW_PRIVATE_NETWORKS`, so that a self-hosted gateway on the Compose network works from `.env`? | Owner | No. They relax the guard for every parsed URL. The runbook recommends an HTTPS gateway on a public address; a gateway-only exemption is a follow-up. |
| Is an id-suffixed slug on every refined predicate acceptable? | Maintainer | Yes. It is the only form that does not depend on processing order. |
| Is `kg.predicates.slug` on a lazy row a predicate key under the determinism rule? | Maintainer | No, `slug = id` is a placeholder. The change still needs the agreed issue, maintainer review and the migration note above. |
| Does the API expose `display.imageUri` and rewrite `display.image`? | Maintainer | Yes, behind the existing flag, after an agreed issue. |
| What should `API_IPFS_GATEWAY_BASE_URL` default to? | Maintainer | `https://ipfs.io`, which the explorer already uses for images. |
| How long does a CID that every gateway reports missing stay retriable? | Maintainer | 8 counted attempts over about 10.6 hours, then `unavailable` until an operator runs `kg-resolve-ipfs --retry-unavailable --yes`. |
| Are the `ipfs-media` plugin and `legacy-document` artifact in scope? | Owner | No. Follow-ups. |
| Do non-`eip155` `caip10:` atoms (11,186) get an account type? | Packages maintainer | No. They stay `Thing` with the canonical CAIP-10 value until an account slug is agreed upstream. |
| Are the two upstream releases versioned `0.1.1`? | Packages maintainer | Yes. Both are compatible additions, and `0.2.0` would duplicate the packages under `atom-runtime`'s `^0.1.0` ranges. |
| Should plain-text predicate atoms also get labels? | Maintainer | No. |
| Which smoke-index windows? | Spec author | Settled: blocks 1,325; 4,988,100 to 4,988,200; 7,909,683 to 7,909,700, counted on GraphQL and RPC. |
| Is 99% parity achievable on `description` and `image`? | Spec author | Settled: 220 of 220 on all four fields in a random live sample. The committed corpus re-measures it. |
