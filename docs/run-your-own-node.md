# Run your own node

From clone to a queryable knowledge graph. Everything here works with **zero paid
accounts** — the Intuition testnet RPC is public and keyless.

## Prerequisites

- **Docker** (Compose v2)
- **Bun** ≥ 1.3 (`curl -fsSL https://bun.sh/install | bash`)
- Rust only if you want to build the indexer crates natively (`cargo check --workspace`)

## 1. Boot the stack

```bash
git clone <this repo> && cd intuition-core
scripts/bootstrap.sh
```

That runs preflight checks, creates `.env` from `example.env` when needed,
installs dependencies, starts Docker Compose, waits for `localhost:3000/health`,
and prints the first API commands. `make bootstrap` is the equivalent Makefile
entrypoint.

Manual startup remains available:

```bash
cp example.env .env
bun install
docker compose up
```

To skip local service builds and run published GHCR images from a clean
checkout, use the published-image override:

```bash
cp example.env .env
make up-published IMAGE_TAG=vX.Y.Z
make smoke-published IMAGE_TAG=vX.Y.Z
```

Published-image Make targets require explicit semver or release-candidate tags
for local trials. Use digest pins copied from the publish workflow summary for
production or reproducible release verification. See
[container-images.md](./container-images.md#running-published-images).

What comes up:

| Service | Port | What it is |
| --- | --- | --- |
| `postgres-kg` | 5432 | knowledge graph (atoms, triples, accounts, predicates) |
| `timescale` | 5433 | event store + market read models |
| `redis` | 6379 | indexer leader election |
| `migrate` / `timescale-migrate` | — | one-shot: apply both schemas + seed baseline predicates, then exit 0 |
| `api` | 3000 | auth-free read / key-gated write REST |
| `atom-services` | 4010 | stateless classify/enrich HTTP |
| `workers-*` | — | parse → classify → enrich pipeline over new atoms |

```bash
curl localhost:3000/health          # {"status":"ok"}
curl localhost:3000/api/predicates  # 14 baseline predicates
```

## 2. Create your first atom

Writes need an API key (see [Auth](#auth--api-keys) — or set `API_AUTH=open` for local hacking):

```bash
# Mint a key bound to your wallet (printed once — store it)
cd services/api
DATABASE_KG_URL=postgresql://intuition:intuition@localhost:5432/intuition_kg \
  bun run keys:create -- --name me --account 0xYourWallet

# Create an atom from any URL, string, or JSON
curl -X POST localhost:3000/api/atoms \
  -H "Authorization: Bearer ik_…" \
  -H 'Content-Type: application/json' \
  -d '{"input":"https://github.com/oven-sh/bun"}'
# → {"data":{"id":"0x951d…","created":true,"createdBy":"0xYourWallet"}}
```

The ID is a **pure function of the bytes** — the exact atom ID MultiVault would
register onchain. Posting the same input twice returns the same atom (idempotent).
The workers pick it up automatically: within seconds it is parsed, classified
(`SoftwareSourceCode` for the URL above), and enriched (OpenGraph, favicon,
GitHub metadata — no API keys needed for public sources).

```bash
curl localhost:3000/api/atoms/0x951d…   # watch parse/classify/enrich complete
```

> **Network egress & SSRF controls:** When `WORKERS_PARSE_REMOTE_FETCH=true` (the default), the parse worker fetches remote URLs over HTTPS and blocks private/loopback/link-local IP ranges (`WORKERS_PARSE_ALLOW_PRIVATE_NETWORKS=false`, `WORKERS_PARSE_ALLOW_HTTP=false`). Operators running in restricted networks should enforce outbound egress allow-listing at the container or firewall layer. `WORKERS_PARSE_REMOTE_FETCH=false` stops URL inspection only; IPFS gateway requests are governed separately by `WORKERS_IPFS_FETCH_ENABLED` (see [configuration.md](./configuration.md#ipfs-documents)). Setting both switches to false disables URL inspection and IPFS gateway requests in the parse-worker process. Classification, enrichment and other network clients remain independently active; whole-node egress isolation requires network-level enforcement.

## 3. Connect atoms with triples

```bash
curl -X POST localhost:3000/api/triples \
  -H "Authorization: Bearer ik_…" \
  -H 'Content-Type: application/json' \
  -d '{"subject_id":"0x951d…","predicate_id":"0x0840db…","object_id":"0x49ed…"}'
```

Triple IDs are deterministic too: `keccak(TRIPLE_SALT, subject, predicate, object)`.
Read them back from any position via the hexastore:

```bash
curl "localhost:3000/api/atoms/0x951d…/triples"
```

## 4. Classify and enrich any URL (stateless)

No database writes — hand `atom-services` a URL and get the intelligence back:

```bash
curl -X POST localhost:4010/v1/classify -H 'Content-Type: application/json' \
  -d '{"input":"https://github.com/vercel/next.js"}'
# → {"classification":{"type":"url","domain":"github","subtype":"repo","confidence":0.97}}

curl -X POST localhost:4010/v1/process -H 'Content-Type: application/json' \
  -d '{"rawInput":"https://en.wikipedia.org/wiki/Ethereum"}'
# → classification + enrichment artifacts (OpenGraph, JSON-LD, Wikipedia extract, Wikidata entity)
```

Provider API keys (Spotify, Etherscan, TMDB, …) are optional — plugins
without keys degrade gracefully or skip. **[enrichment-providers.md](./enrichment-providers.md)**
lists what works keyless and how to get each key.

## 5. Index the chain

Point the indexer at the Intuition chain (or any MultiVault deployment) and
reconstruct the graph yourself. Set in `.env`:

```bash
INTUITION_RPC_URL=https://testnet.rpc.intuition.systems/http   # public, keyless
CHAIN_ID=13579
MULTIVAULT_CONTRACT_ADDRESS=0xeBc49d356B7f64D888130D85CC6D17114a6843ec
MULTIVAULT_START_BLOCK=9030416
# Cheap test run: bound the range instead of syncing to head
MULTIVAULT_END_BLOCK=9032416
```

```bash
docker compose --profile indexing up
```

Events land in the Timescale event store, ~20 checkpointed projection workers
fan them into typed read models, and `core_entities` writes the atoms/triples
into the KG — where the same workers and API serve them. A 2,000-block test
window indexes in under a second once synced.

Remove `MULTIVAULT_END_BLOCK` (or leave it empty) for a full sync to head.

## 6. Mainnet: legacy IPFS atoms

Most mainnet atoms were created by Portal-era apps. Their on-chain data is an
`ipfs://<cid>` URI that points to a small schema.org JSON-LD document. Core
resolves these documents in the background, verifies every block against its
CID, and promotes the document (name, description, image) into the atom. The
settings and the two commands used below are described in
[configuration.md](./configuration.md#ipfs-documents); the table is
[`kg.ipfs_documents`](./data-model.md#kgipfs_documents).

To index mainnet, set in `.env`:

```bash
INTUITION_RPC_URL=https://rpc.intuition.systems/http
CHAIN_ID=1155
MULTIVAULT_CONTRACT_ADDRESS=0x6E35cF57A41fA15eA0EaE9C33e751b01A784Fe7e
```

### Candidate package and rollout checks

The current local PR #40 candidate uses this coordinated frozen set:

| Package | Exact version |
| --- | --- |
| `@0xintuition/pipeline-runtime` | `0.1.2-alpha.0` |
| `@0xintuition/atom-enrichment` | `0.1.2-alpha.0` |
| `@0xintuition/atom-parser` | `0.1.2-alpha.1` |
| `@0xintuition/atom-classification` | `0.1.2-alpha.1` |
| `@0xintuition/atom-runtime` | `0.1.2-alpha.1` |

Keep every Core consumer and `bun.lock` aligned; atom-runtime and classification
pin their companion prereleases exactly. Use `bun install --frozen-lockfile`,
check one physical target graph, and run runtime contracts/conformance and the
classifier/lifecycle/PostgreSQL regressions. The cancellation fix must leave
fallback bounded, readiness healthy and the next job completing with no
unhandled rejection; fatal handling remains strict. The supply-chain policy
guard and audit are separate checks: current Zod `4.1.12` and ws `8.21.0`
findings remain unresolved, and no risk waiver is supplied here.

The original FR-27/AC-32 first-tick requirement remains unchanged. The optimized
candidate passes the original five sparse PostgreSQL cases locally, including
V1/V2 and behind-cursor insert/name changes. Independent final review and rollout
approval remain separate; saturation, persistent locks and repeated early restarts
still limit progress. This is local evidence, not deployed acceptance.

Before any approved activation, export the registry as below, record atom IDs,
V1/V2 resolved/search/identity fields, stage attempts/leases and cache counts,
and retain a restorable database copy. Stop/drain old worker processes and verify
they have exited before migrations/new workers; a stale process may still write
old semantics while it owns a run. Run guards protect replaced runs, not a mixed
worker-version rollout. Migration 0006 builds its nodes expression index
non-concurrently in a transaction and takes ShareLock: it can wait on writers and
block their writes through commit. Rehearse on populated representative data,
measure wait and held-lock upper bounds separately, and arrange an approved
writer pause/lock window. No synthetic timing establishes a production SLA.
After activation, sample completions/readiness and terminal failures/leases
separately, verify vocabulary is offline and V1/V2 reads remain compatible, and
follow predicate progress through wrap rather than accepting only a first page.

### Predicate discovery, performance and restart limits

The selector returns genuinely eligible named lazy predicates before applying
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

Local synthetic measurements show a tradeoff, not a production SLA. The combined
candidate's independent 60,000-unrelated-node harness took 3–6 ms for empty small
registries, 7 ms for a new tail name and 4 ms for empty wrap. The implementer's
nine-sample optimized-head benchmark with 100,000/500,000 nodes reported small
registry medians 2.44/2.52 ms and new-name calls 3.17/2.91 ms. At 500,000 rows,
all-named and sparse-tail medians were about 316 ms (sparse tail refined in 9/9
first calls); sparse tail after 201 refusals was 797 ms, range 576–819 ms.
The former raw selector was about 97 ms for all-named but missed sparse tail
refinement. Adaptive/probe costs and deadline fallback vary with population,
planning, contention and cache state. These supplied larger local benchmarks
were not rerun on deployed data; capacity/lock rehearsal remains required.

### Fresh node

No operator action. Atoms parse immediately with their document `pending`,
the parse worker's resolve loop fetches the documents in the background, and
each atom is requeued and parsed again when its document arrives: the
requeue step runs after every batch, however long the backlog. Until then an
atom shows its CID, as before. A keyed dedicated gateway (below) makes the
first sync much faster.

### Node that already parsed these atoms

Commands run from `services/workers` as `bun run command <verb>`, and SQL
runs with `psql` against the KG from the repository root:

```bash
psql postgresql://intuition:intuition@localhost:5432/intuition_kg
```

**Before deploying**, export the predicate registry and keep the file:

```sql
\copy (SELECT id, slug, label, updated_at FROM kg.predicates ORDER BY id) TO 'predicates-before-refinement.csv' CSV HEADER
```

The predicate step can refine already-named lazy rows on the first tick of the
new worker, so the export must precede deployment. The unchanged FR-27/AC-32 criteria still require independent final review;
local sparse-case success does not waive overload/restart limitations.
It is the record of pre-change values that any later reversal needs.

**Gateway for the backfill.** Use a keyed dedicated gateway, for example a
Pinata dedicated gateway, for the mainnet backfill. Set
`WORKERS_PARSE_IPFS_GATEWAY_BASE_URL` to the gateway's base URL and
`WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN` to its gateway key in `.env`, then
recreate the parse-worker container (`docker compose up -d workers-parse`),
the only service that reads them.

- The key goes in `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN` and never in the
  gateway URL: not in its user info, not in its path and not as a query
  parameter such as `pinataGatewayToken`. A credential in that URL is not
  supported and must not be used. Core sends the key as a request header to
  the dedicated gateway only.
- The gateway key needs read access to arbitrary CIDs, not only to the
  account's pins. A dedicated gateway serves only the account's own pins
  unless such a key is sent, and almost none of the legacy CIDs are pinned to
  an operator's account, so without it the gateway answers 401 for nearly
  every document.
- The header name defaults to `x-pinata-gateway-token`. For another
  provider, set `WORKERS_IPFS_DEDICATED_GATEWAY_TOKEN_HEADER`; for an
  `Authorization` header, the token value includes its scheme, for example
  `Bearer <key>`.
- The evidence for the dedicated default of 20 requests per second, measured
  on 2026-11-25 against a Pinata dedicated gateway with mainnet legacy CIDs:
  512 of 512 warm CIDs verified at 623 ms median and 789 ms p95; a ramp to
  about 29 requests per second with no 429 in 1,540 requests; and a cold run
  of 1,490 CIDs at 19.8 requests per second with 1,474 verified, no
  mismatch, no 429, 667 ms median, 880 ms p95 and 16 transient connection
  errors that did not recur.
- The default public pool stays behind the dedicated gateway as a second
  source. Setting `WORKERS_IPFS_GATEWAYS` to empty uses the dedicated gateway
  alone, which is the faster of the two estimates under
  [Throughput](#throughput): about 2.2 hours alone, about 2.5 hours with the
  default public pool behind it.
- Run the slice gate below with the keyed gateway configured. The foreground
  command of step 5 reads the same gateway settings, the token included,
  from its environment. In the slice report, a 401 or 403 count under the
  dedicated host (`gateways.<host>.statuses`) means the key is missing, wrong
  or lacks read access to arbitrary CIDs; fix it before the full backfill.
- `docker compose config` prints the token with the rest of the rendered
  environment. Do not share that output.

Without a dedicated gateway, fetching runs against the two public gateways
at 1 request per second each. Raise `WORKERS_IPFS_GATEWAY_RPS` above 1 only
after a slice gate has passed.

After deploying and running the standard migration (the `migrate` service on
`docker compose up`), steps 2 to 7 are the **slice gate**. It proves on about
5,000 atoms that the pool resolves at least 99% of their documents with no
hash mismatch, before the whole node is requeued.

1. Run
   `bun run command kg-requeue-stale-parse --kinds=ipfs,plain_string --data-prefix=ipfs:// --limit=1000`
   without `--yes`, to see the first page. Note the `currentRevision` it
   prints; the slice query needs it.
2. Disable fetching in every background parse-worker process while keeping
   parsing active: set `WORKERS_IPFS_FETCH_ENABLED=false` in `.env` and run
   `docker compose up -d workers-parse`. Parsing, cache reads, the requeue
   step and the predicate step keep running.
3. Requeue a slice of 5,000 atoms: five pages of
   `bun run command kg-requeue-stale-parse --kinds=ipfs,plain_string --data-prefix=ipfs:// --limit=1000 --yes`,
   each started with `--after=<nextCursor>` of the page before (the first
   page has no `--after`). The kinds and the prefix select every stale node
   whose `data` starts with `ipfs://`, malformed URIs included, which is the
   set the slice query counts; with `--kinds=ipfs` alone a malformed URI
   would keep its old parse result and hold the slice not ready. A page
   returns only when every node it selected is reset: a node under a live
   lease is retried every reconcile interval, without being forced, until
   its lease ends. If a page is interrupted it exits 1 and prints a
   `resumeCursor`; rerun that page with `--after=<resumeCursor>` (or without
   `--after` when it is `null`) before going on. If a page fails with any
   other error it prints no report; rerun it with the same `--after`.
   Record the cursor the first page started after (empty for the first
   page) and the `nextCursor` the fifth page printed.

   A page's last selected id is the `nextCursor` it prints; an empty page
   prints `nextCursor: null`, which says the scan has ended and is never a
   bound. When the scan ends before the fifth page, the slice is the
   non-empty pages: its upper bound is the last selected id of the last
   non-empty page, and its population is the actual `distinct_cids` read at
   step 4. **Bounded window variant**, for smoke window B: use its first
   non-empty page as the entire slice, keep that page's last selected id as
   `slice-through`, do not replace it with an empty page's cursor, and record
   the actual distinct-CID population at step 4. The five-page procedure
   applies to the full mainnet dataset.
4. Wait until all selected slice atoms have completed parsing and their
   distinct CID rows exist: run the [slice query](#slice-query), with
   `revision` set to the `currentRevision` from step 1, until
   `unparsed = 0` and `cid_rows = distinct_cids`. `unparsed` counts every
   slice node whose parse is not `completed` at the current revision, so a
   failed parse or a node that still holds an old parse result keeps the
   slice not ready, and no smaller population can be recorded around it.
   - If `failed` is above zero, read the node's stored parse error
     (`parse_error`) and fix the cause, then rerun the pages of step 3: they
     also reset a failed or skipped node whose `data` is a valid IPFS
     reference. A failed node the pages do not select, such as a malformed
     `ipfs://` URI, is requeued with `bun run command kg-requeue-parse <node id>`.
   - If `stale` is above zero, rerun the pages of step 3.
   - A slice that cannot be made ready is not gated: start a new slice at
     step 3 with the next pages.

   Record `distinct_cids` as the **original population** of the slice. It is
   recorded once, the first time the slice is ready, and is not recorded
   again on a retry.
5. Enable fetching only for the foreground command. With the bounds
   recorded in step 3 and the population recorded in step 4, run

   ```bash
   WORKERS_IPFS_FETCH_ENABLED=true bun run command kg-resolve-ipfs \
     --slice-after=<cursor> --slice-through=<last node id> --slice-population=<original population>
   ```

   without `--yes` and read the snapshot: `slice.refusal` must be `null` and
   `slice.candidateCount` is the number of CIDs the run will attempt. Then
   run the same command with `--yes` and read the report. Each invocation
   selects only the unresolved CIDs of that slice, snapshots its due
   candidates and attempts each one at most once. The foreground process is
   the only one sending gateway requests, so the report's rates and status
   counts describe one process's budget.
6. This slice run gates the full backfill. Continue only if the command
   exited 0, the report's `slice.gatePassed` is true, its
   `slice.originalPopulation` equals the population recorded in step 4, and
   `projectedHoursRemaining` is a number you accept. A null estimate cannot
   satisfy this step.
   - The estimate covers every unresolved `ipfs://` CID on the node
     (`estimatedRemainingCids`), including atoms not yet requeued, at the
     throughput this invocation measured. It excludes future retry delays,
     and a retry that resolved only a few documents measures throughput
     poorly, so read the first run's figure beside it.
   - `remainingPending` is not the size of the backfill: at this point it
     counts the slice's cache rows only.
   - `gatePassed` means the invocation attempted every candidate,
     `resolvedAfter × 100` is at least `originalPopulation × 99`, and the
     hash-mismatch count is zero. An empty or incomplete slice report cannot
     pass: the resolved count is compared with the original population, not
     with the number attempted, and a refused or zero-candidate invocation
     exits 1.

   Otherwise lower the rate, fix the pool or add a keyed dedicated gateway,
   and retry. **Retry rule:** keep the original slice bounds and population
   and do not record them again. Run
   `bun run command kg-resolve-ipfs --retry-deferred --yes`, wait until the
   slice query again reports `unparsed = 0` and `cid_rows = distinct_cids`
   (the background workers parse again the atoms whose documents the last
   run resolved), and repeat step 5 with the same three values. The retry
   attempts only what is still unresolved and due in the slice, and passes
   on the same rule against the original population; documents earlier runs
   resolved count through `resolvedBefore`. A CID with a counted answer
   becomes due again when its backoff passes, 5 minutes after the first. If
   a retry has no candidate, it cannot pass; to gate a changed pool, start a
   new slice at step 3 with the next pages.
7. Resume background fetching after the gate: set
   `WORKERS_IPFS_FETCH_ENABLED=true` in `.env` and run
   `docker compose up -d workers-parse`.
8. Requeue the rest of the node with two new scans. A **scan** is the pages
   that share one `--kinds` and one `--data-prefix`.
   - Start a new scan with `--kinds=ipfs,url,json`, no `--after` and no
     `--data-prefix`, then page using that scan's `nextCursor` until its
     selection is empty:
     `bun run command kg-requeue-stale-parse --kinds=ipfs,url,json --limit=1000 --yes`.
   - Start another new scan with `--kinds=plain_string --data-prefix=caip10:`
     and no `--after`, and page it to exhaustion.

   Do not reuse either scan's cursor for the other; current-revision atoms
   already handled by the slice are excluded automatically. The slice scan's
   cursor and its `ipfs://` prefix are not carried into this step either:
   stale URL and JSON atoms have ids on both sides of the slice cursor, and
   the prefix excludes them. As in step 3, each page returns only when every
   node it selected is reset, its `nextCursor` is the `--after` of the next
   page of the same scan, and an interrupted page is rerun from its
   `resumeCursor`. No node is left behind for a lease.

   The first scan also selects every `failed` or `skipped` node, anywhere on
   the node, whose `data` is a valid IPFS reference, and resets it with its
   attempts back to zero, so an atom whose earlier parse ran out of attempts
   needs no per-node command. Every completed IPFS atom and every such failed
   or skipped one is therefore parsed again. A failed node whose `data` is a
   malformed URI or a rejected reference is not selected; it cannot resolve
   to a document and is not a manifest member. The worker's loop completes
   the backfill unattended, through rate limits and outages. The full
   backfill is not complete while a valid IPFS node remains `failed` or
   `skipped`; step 9 checks it.
9. Run the [manifest query and the other measurement queries](#measuring-the-backfill).
   The backfill meets its goal when `meets_goal` is true. Rows still pending
   with `deferrals > 0` are documents no gateway answered for; the second
   manifest statement lists them, along with any member whose search text
   still holds its CID. The count of parse results that still carry
   `hints.gatewayUrl` must be zero, and a dry run of
   `bun run command kg-requeue-stale-parse --kinds=ipfs,url,json` must list
   no node. That dry run is also the completeness check of step 8: it lists
   every valid IPFS node whose parse is `failed` or `skipped`. If it lists
   one after the scans of step 8 and the workers have drained the parse
   queue, the node's parse failed again: read its stored parse error, fix the
   cause and run the first scan of step 8 again. The backfill is not complete
   until the dry run lists no node.

#### Slice query

Run with `psql`. `after` is the cursor the first slice page started after, or
an empty string when the slice starts at the first node. `through` is the last
node id the last slice page printed. `revision` is the `currentRevision` that
`kg-requeue-stale-parse` printed.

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
`unparsed` counts every slice node whose parse status is not `completed` or
whose parse revision is below the current revision, treating a missing
revision as 1. Such nodes block readiness, and `kg-resolve-ipfs` refuses the
slice as `not_ready`; they cannot be excluded by recording a smaller
population. `failed` and `stale` are parts of `unparsed`, shown so you can
see why a slice is not ready; they decide nothing. A node that has been
requeued and not parsed again is `pending` with no parse result, so it adds
to `unparsed` and to no CID column. A malformed `ipfs://` atom parses as plain
text and has no CID; it counts as parsed once it has been parsed at the
current revision. The range is by node id, the order `kg-requeue-stale-parse`
pages in.

#### Measuring the backfill

The reference manifest
`tests/fixtures/legacy-mainnet/manifest/resolved-atom-ids.txt.gz` lists the
atoms the legacy indexer resolved (one lowercase id per line), and
`manifest.json` beside it records its `count`, snapshot block and source.
Atoms outside the manifest do not count. Run the manifest query with `psql`
from the repository root:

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

`members` must equal `manifest.json`'s `count`. The backfill meets its goal
when `meets_goal` is true: at least 99% of members have a non-empty name and
a search text without their CID (`named_without_cid × 100 >= members × 99`,
so rounding cannot pass a shortfall). `named_pct` is for diagnosis and
decides nothing: a member with a name whose search text still holds its CID
raises `named` and not `named_without_cid`. On a node that indexes only part
of the chain, `absent` is large and `meets_goal` is false; that is expected.

The other measurement queries, in the same session:

```sql
-- Cache rows by status. A pending row with deferrals > 0 is a document no
-- gateway answered for yet.
SELECT status, count(*) AS cid_rows,
       count(*) FILTER (WHERE deferrals > 0) AS deferred,
       count(*) FILTER (WHERE status = 'pending' AND next_attempt_at <= now()
                          AND (claim_expires_at IS NULL OR claim_expires_at <= now())) AS due
  FROM kg.ipfs_documents GROUP BY status ORDER BY status;

-- Every unavailable row names a CID-specific outcome: expect 0.
SELECT count(*) AS unavailable_without_outcome
  FROM kg.ipfs_documents
 WHERE status = 'unavailable'
   AND (last_outcome IS NULL
        OR last_outcome NOT IN ('hash_mismatch', 'oversized', 'not_found', 'no_raw_support'));

-- Parse results that still carry a gateway URL: expect 0.
SELECT count(*) AS with_gateway_url
  FROM kg.nodes WHERE parse_result->'hints' ? 'gatewayUrl';

-- Lazy predicates whose atom has a name but whose label is still the id:
-- expect 0. A row here is waiting for the next tick or has a slug conflict.
SELECT p.id, btrim(n.data_resolved->>'name') AS name
  FROM kg.predicates p JOIN kg.nodes n ON n.id = p.id
 WHERE p.label = p.id
   AND jsonb_typeof(n.data_resolved->'name') = 'string'
   AND btrim(n.data_resolved->>'name') <> '';

-- Parse dead letters on IPFS atoms: expect 0.
SELECT count(*) AS ipfs_parse_dead_letters
  FROM kg.nodes
 WHERE data LIKE 'ipfs://%' AND parse_status = 'failed' AND parse_error IS NOT NULL
   AND (parse_error->>'code' = 'MAX_ATTEMPTS_EXCEEDED'
        OR (parse_error->'details'->>'maxAttempts' ~ '^[0-9]+$'
            AND parse_attempts >= (parse_error->'details'->>'maxAttempts')::int));
```

The hash-mismatch count of the slice report (`gateways.<host>.hashMismatches`,
summed in `outcomes.hash_mismatch`) must be zero, which `gatePassed` already
requires. After the gate, `atom_workers_ipfs_fetch_total{outcome="hash_mismatch"}`
counts mismatches by gateway host.

#### Throughput

The parse stage makes no request, so its speed is unchanged. Resolution is
bounded by the gateway pool, not by `WORKERS_CONCURRENCY`.

| Pool | Rate | 146,957 CIDs |
|---|---|---|
| Default, both gateways healthy | 2 requests per second | about 20 hours |
| Default, one gateway throttled or down | 1 request per second | about 41 hours |
| Default, raised to 3 per gateway after a clean slice run | 6 requests per second | about 7 hours |
| Keyed dedicated gateway alone (`WORKERS_IPFS_GATEWAYS` empty), default settings | 20 configured; about 18 to 19 effective | about 2.2 hours |
| Keyed dedicated gateway ahead of the default public pool, default settings | 22 configured; about 16 to 17 effective | about 2.5 hours |

Fetching is on by default against the two public gateways at 1 request per
second each. Use a keyed dedicated gateway for the mainnet backfill, and
raise `WORKERS_IPFS_GATEWAY_RPS` above 1 only after a slice gate has passed.
The dedicated estimates assume 1 to 3 seconds of requeue and predicate work
per batch; the latencies behind them are measured. These are planning
figures, not promises: both default gateways describe themselves as for
testing or light use, and an earlier burst test saw 21% of requests rate
limited. The slice run measures the real rate and turns it into
`projectedHoursRemaining`. A foreground run that finds every gateway cooling
down or failing stops with exit status 1 and a partial report rather than
waiting; rerun it when the cooldown has passed. The cache is about 45 MB for
the current documents.

#### Turning it off

Set `WORKERS_IPFS_FETCH_ENABLED=false` in `.env` and recreate the parse-worker
container with `docker compose up -d workers-parse`; shutdown cancels queued
and in-flight gateway work. Cached documents keep serving and pending atoms
stay pending. `WORKERS_PARSE_REMOTE_FETCH=false` does not turn gateway
requests off: it stops URL inspection only. Setting both switches to false
disables URL inspection and IPFS gateway requests in the parse-worker
process. Classification, enrichment and other network clients remain
independently active; whole-node egress isolation requires network-level
enforcement. A rate or gateway change takes the same step as the off switch:
edit `.env`, then `docker compose up -d workers-parse`.

#### Rollback

No proven complete known-good V2 six-image digest set is available. Hold rollout
and use stop/drain/forward-fix as the default recovery, preserving data and the
expanded schema. Prior-main source retention tests are not a rollback release:
`a402f880600f92969dc8fb013ca0f69fc9a02420` restores the old classifier crash;
RC2 lacks compatible IID parsing; the dependency-only ancestor restores predicate
starvation. None is prescribed as an operational fallback. A rollback requires
owner-selected immutable digests for all six services, provenance, configuration
and populated-data compatibility rehearsal, not a parser-only downgrade.

Stop/drain all parse replicas and ad-hoc executors/writers and verify actual exit,
closed KG sessions, live leases/run tokens and no continuing refinement. Parse,
CID resolver, requeue and predicate refinement are inseparable in the current
parse process. Fetching/URL switches or an empty gateway pool do not stop
refinement. Stopping parse also stops parsing and CID/requeue progress. Compose
classifier/enrichment dependencies may bring parse back; prevent inadvertent
restart during recovery. Continuing a matching healthy classifier on parsed
backlog requires separately approved isolation. Stale workers can still write
while they own a run; guards reject replaced runs but do not authorize overlap.
Keep backups, the pre-refinement export and expanded schema; no down migration,
blanket reset or inferred slug ownership. The following are local source-based
retention observations, not a verified deployed rollback procedure.

Redeployment stops the new code but does not restore previously promoted
data. Parsing again on the previous version does not clear IPFS or
vocabulary documents when that version produces no structured document, and
does not restore raw types. Reversing those stored values requires a
separately reviewed data-repair plan; it is outside this rollback, and this
runbook provides no statement that reverses them. Predicate refinement is
retained on code rollback. Do not infer ownership from a slug suffix. Any
later reversal must use recorded pre-change values (the export made before
deploying) and compare-and-set guards against the exact values written by
refinement, which each `kg predicate refined` log entry records; rows edited
afterward are preserved.

What a parse on the previous version does change: it rewrites
`parse_result` in the old shape and `search_text` from the old rule, so an
IPFS atom keeps its promoted document while its search text returns to the
CID. Inline JSON-LD atoms get their raw, un-normalized document back.
`classification_type` follows the previous plugin list once the atom is
classified again.

The previous version also passes a configured dedicated gateway to the
parser again and stores its URL in parse results, and it does not read the
token settings, so it sends no key. Pointed at a keyed gateway it gets 401,
which its parser records as a successful fetch with no document. Remove
`WORKERS_PARSE_IPFS_GATEWAY_BASE_URL` from `.env` before rolling back. The
token was never stored, so a rollback leaves nothing to scrub.

The migration is append-only and is not rolled back. Promoted documents on
IPFS and schema.org term atoms, promoted raw types and refined predicate
labels and slugs are one-way: no command or statement here undoes them.

#### Mainnet smoke windows

`scripts/smoke-index.sh` indexes a bounded block window into a throwaway
Compose project and checks the counts. Three mainnet windows on chain 1155
are counted on both the legacy indexer and the RPC logs:

| Window | Blocks | Atoms | Contents |
|---|---|---|---|
| A | 1,325 to 1,325 | 90 | 36 `ipfs://` atoms, 11 `caip10:` atoms (5 `eip155`), no triples |
| B | 4,988,100 to 4,988,200 | 61 | all `ipfs://`; 52 triples; the predicate `has type` is created at 4,988,130 and used by 7 triples |
| C | 7,909,683 to 7,909,700 | 24 | all `ipfs://`; 56 triples whose predicates were created earlier |

```bash
INTUITION_RPC_URL=https://rpc.intuition.systems/http CHAIN_ID=1155 \
MULTIVAULT_CONTRACT_ADDRESS=0x6E35cF57A41fA15eA0EaE9C33e751b01A784Fe7e \
MULTIVAULT_START_BLOCK=4988100 MULTIVAULT_END_BLOCK=4988200 \
SMOKE_EXPECT_ATOM_COUNT=61 KEEP_SMOKE_STACK=1 scripts/smoke-index.sh
```

With `KEEP_SMOKE_STACK=1` the stack stays up, and the documents resolve in
the background over the live public pool. Check the window in its KG:

```bash
docker compose -p intuition-core-smoke-index exec -T postgres-kg \
  psql -U intuition -d intuition_kg -c "
SELECT count(*) AS ipfs_atoms,
       count(*) FILTER (WHERE raw_type = 'ipfs_uri') AS ipfs_uri,
       count(*) FILTER (WHERE jsonb_typeof(data_resolved->'name') = 'string'
                          AND btrim(data_resolved->>'name') <> '') AS named
  FROM kg.nodes WHERE data LIKE 'ipfs://%';"
```

Every `ipfs://` atom has `raw_type = 'ipfs_uri'`, and at least 95% of them
should be named within the timeout. In window B, the predicate
`0xa632a94306ab1d56…6ced` has the label `has type`:
`SELECT id, label, slug FROM kg.predicates WHERE id LIKE '0xa632a94306ab1d56%6ced';`.
Tear the stack down with
`docker compose -p intuition-core-smoke-index --profile indexing down -v`.

**Bounded slice gate on window B.** A window indexed by this version has no
stale atoms, so `kg-requeue-stale-parse` selects none of them. To rehearse the
runbook on a node that already parsed these atoms:

1. On a commit from before legacy IPFS atom support, index window B with the
   command above (`KEEP_SMOKE_STACK=1`) and wait until its 61 atoms have
   completed parse.
2. Check out this version and upgrade the kept stack in place. Do not rerun
   the script, which removes the project first. Export the same window
   variables and `API_HOST_PORT=0 ATOM_SERVICES_HOST_PORT=0
   POSTGRES_KG_HOST_PORT=0 TIMESCALE_HOST_PORT=0 REDIS_HOST_PORT=0`, then run
   `docker compose -p intuition-core-smoke-index --profile indexing up -d --build`.
   The `migrate` service applies the migration.
3. Point the commands at the kept KG with
   `DATABASE_KG_URL=postgresql://intuition:intuition@127.0.0.1:<port>/intuition_kg`,
   where `<port>` is the host port that
   `docker compose -p intuition-core-smoke-index port postgres-kg 5432`
   prints, and recreate `workers-parse` in that project for steps 2 and 7.
4. Follow steps 1 to 7 with the bounded window variant of step 3. The first
   page selects the window's stale `ipfs://` nodes and prints a `nextCursor`
   equal to its last selected id; the next page selects nothing and prints
   `nextCursor: null`. Gate the slice with `--slice-through` equal to the
   first page's `nextCursor` and `--slice-population` equal to the
   `distinct_cids` recorded at step 4. The population is at most 61, and with
   fewer than 100 CIDs the 99% rule passes only when every one resolves. The
   foreground command must exit 0 with `slice.gatePassed` true and
   `slice.originalPopulation` equal to the recorded value.
5. Run the manifest query for its diagnostics: `members` equals
   `manifest.json`'s `count`, `absent` is large and `meets_goal` is false,
   which is the expected reading on a window, and the second statement lists
   each member that misses either condition with its reason.

Keep the output of both requeue pages, the slice query, the slice report and
both manifest statements as the record of the rehearsal.

## Auth & API keys

| `API_AUTH` | Reads | Writes |
| --- | --- | --- |
| `public-read` *(default)* | open | require a key |
| `gated` | require a key | require a key |
| `open` | open | open (unattributed) |

Keys are minted per account (wallet): everything written with a key is
attributed via `created_by`. Only the SHA-256 hash is stored.

```bash
bun run keys:create -- --name partner --account 0x…   # add --read-only for read keys
bun run keys:list
bun run keys:revoke -- --id key_…
```

## Where to go next

- [architecture.md](./architecture.md) — how the pipeline fits together
- [configuration.md](./configuration.md) — every environment variable
- [data-model.md](./data-model.md) — the tables, including the IPFS document cache
- [troubleshooting.md](./troubleshooting.md) — the failure modes we've actually hit
