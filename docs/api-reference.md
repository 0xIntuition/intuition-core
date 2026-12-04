# API reference

Two HTTP services. All examples below are real responses from a running node.

- **Query API** (`:3000`) — the graph you've built: reads open, writes key-gated
- **Atom services** (`:4010`) — stateless classify/enrich, no database

## Authentication

Writes require an API key unless `API_AUTH=open`. Send it as a bearer token:

```
Authorization: Bearer ik_da186a4d…
```

| Failure | Status | Body |
| --- | --- | --- |
| missing key on a write | 401 | `{"error":"api_key_required"}` |
| unknown/revoked key | 401 | `{"error":"invalid_api_key"}` |
| read-only key on a write | 403 | `{"error":"api_key_not_writable"}` |

Mint / manage keys (only the SHA-256 hash is stored):

```bash
cd services/api
bun run keys:create -- --name partner --account 0xWallet [--read-only]
bun run keys:list
bun run keys:revoke -- --id key_…
```

---

## Query API

### `POST /api/atoms` 🔑

Create an atom from any raw input. The ID is `keccak(ATOM_SALT, keccak(bytes))`
— a pure function of the input, identical to the onchain derivation — so the
endpoint is **idempotent**: `201` on first create, `200` with the same ID after.

This endpoint ingests an off-chain KG row with the protocol-compatible term id;
it does **not** submit a transaction. Seed/application writers perform on-chain
creation (`createAtomsWithUris`) through the public `@0xintuition/protocol`
builder, and Core indexes the resulting `AtomContextRegistered` events (see
[Architecture](./architecture.md#the-two-databases)).

```bash
curl -X POST localhost:3000/api/atoms \
  -H "Authorization: Bearer ik_…" -H 'Content-Type: application/json' \
  -d '{"input":"https://github.com/oven-sh/bun"}'
```

```json
{
  "data": {
    "id": "0x951d18ba45fdf5ef5c3304ea3ae46a45e00b68464e2b1561cce4b48ffa1c09d3",
    "created": true,
    "createdBy": "0x1111111111111111111111111111111111111111"
  }
}
```

`input` may be a URL, plain string, or JSON (≤ 64 KB). The raw type is detected
automatically; the parse → classify → enrich workers process the atom within
seconds.

Errors: `400 invalid_json` · `400 invalid_input` · `413 input_too_large`.

### `GET /api/atoms`

List atoms (only `active` + `public` records are ever served).

Query params: `limit` (≤ 100, default 25) · `offset` · `classification_type` ·
`q` (substring search over the atom's search text).

```bash
curl "localhost:3000/api/atoms?q=joji&limit=1"
```

```json
{
  "data": [
    {
      "id": "0x49ed8bdcd1954e1de3af8bb5fca0f0377ebe598de5dd82ab5b4a45a82d53a53f",
      "rawType": "string",
      "data": "joji",
      "isOnchain": true,
      "classificationType": "Unknown",
      "parseStatus": "completed",
      "classificationStatus": "completed",
      "enrichmentStatus": "skipped"
    }
  ],
  "pagination": { "limit": 1, "offset": 0, "count": 1 }
}
```

### `GET /api/atoms/:id`

One atom, full row (processing state, results, timestamps), plus `stats` —
graph-degree data from the adjacency projections (`inDegree`, `outDegree`,
`neighborKindCounts`, `predicateCounts`; `null` until the atom participates in
a triple). `404 not_found` if absent or not public.

### Semantic atom reads and `display`

With `API_ATOM_SEMANTIC_READS_ENABLED=true`, atom responses (`GET /api/atoms`,
`GET /api/atoms/:id`, `GET /api/iids/:iid/atoms` and the terms embedded by
`?expand=terms`) also carry the semantic envelope, including an optional
`display` object derived from `dataResolved`:

| Field | Value |
| --- | --- |
| `name` | The first usable `name`, `title`, `displayName` or `headline` |
| `description` | The first usable `description` or `summary` |
| `image` | An image URL a client can load (rules below) |
| `imageUri` | The original `ipfs://` value, only when `image` was built from one |

- A string that trims to `""`, `"null"` or `"undefined"` counts as absent, so
  the next candidate field is used.
- An `http`, `https` or `data:image/` image is returned as stored, with no
  `imageUri`.
- An `ipfs://<cid>[/<path>]` image (also written `ipfs://ipfs/<cid>[/<path>]`)
  is returned as `<API_IPFS_GATEWAY_BASE_URL>/ipfs/<cid>[/<path>]`, with the
  original value in `imageUri`. The gateway defaults to `https://ipfs.io`. Its
  URL is sent to every client, so it must not hold a credential.
- Any other image value (`javascript:`, `file:`, a relative path, a malformed
  `ipfs://` value) is omitted.
- `display` is omitted when nothing usable remains.

```json
"display": {
  "name": "Ada",
  "description": "Mathematician",
  "image": "https://ipfs.io/ipfs/bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku/a.png",
  "imageUri": "ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku/a.png"
}
```

With the setting off (the default), responses keep their existing shape and
carry no `display` field.

### Values that change when atoms are processed again

No field is added, removed or renamed by legacy schema.org and IPFS atom
support. The API returns stored rows, so whatever the setting says, atoms the
workers process again can show new values in existing fields:

- `rawType`: atoms stored as `string` can become `ipfs_uri`, `http_uri` or
  `json`.
- `dataResolved`: for an `ipfs://` atom, the schema.org document fetched from
  IPFS and checked against its CID, with empty and `"null"` values removed.
  Other atoms whose parse finds a structured document get the same cleanup.
- `classificationType`: schema.org vocabulary atoms, `caip10:` account atoms
  and some `Thing` atoms get a more specific type.
- `parseResult` (detail only) gains `revision` and, for `ipfs://` atoms, an
  `ipfs` object with the CID and the document's status (`pending`,
  `resolved`, `unavailable` or `rejected`). It no longer carries a gateway URL.
- `classificationResult` (detail only) may gain `refinement`.
- Stage statuses, attempts and timestamps change as the atoms are processed
  again, and `q` matches the new search text.
- `GET /api/predicates` returns a readable `label` and `slug` for predicates
  that were created from an atom with a name.

### `GET /api/atoms/:id/artifacts`

Enrichment artifacts attached to the atom — one row per provider output
(`opengraph`, `github-repo`, …): `artifactKind`, `artifactVersion`, `status`,
`sourceUri`, the raw `data` payload, normalized `extracted` fields, and
`error` when the provider failed. Newest first, paginated.

```bash
curl "localhost:3000/api/atoms/0x85ec2459…/artifacts"
```

### `GET /api/atoms/:id/triples`

Every triple touching the atom **in any position** — subject, predicate, or
object — served by the hexastore indexes. Paginated like `GET /api/atoms`.
Supports `?expand=terms` (see `GET /api/triples`).

### `POST /api/triples` 🔑

Create a claim between existing terms. The ID is
`keccak(TRIPLE_SALT, subject, predicate, object)` — idempotent like atoms.

```bash
curl -X POST localhost:3000/api/triples \
  -H "Authorization: Bearer ik_…" -H 'Content-Type: application/json' \
  -d '{
    "subject_id":   "0x951d18ba…",
    "predicate_id": "0x0840db45…",
    "object_id":    "0x49ed8bdc…"
  }'
```

```json
{
  "data": {
    "id": "0x9aaea0e8bbda670c2a1c120dfb4633f974c9ac572ec3e3890331c9e56148e58a",
    "created": true,
    "createdBy": "0x1111111111111111111111111111111111111111"
  }
}
```

Term ids must be 32-byte protocol ids: `400 invalid_term_id` otherwise.

### `GET /api/triples`

Filters: `subject_id` · `predicate_id` · `object_id` (combinable), plus
`limit`/`offset`. `GET /api/triples/:id` fetches one.

Add `?expand=terms` to embed a `{id, data, classificationType, rawType}`
summary for each subject/predicate/object term (a term is `null` when its
atom isn't in the public read model) — this is what makes a triple table
readable without N follow-up atom fetches.

### `GET /api/events`

Append-only activity feed (`kg.events`): node/triple/predicate/artifact
creations, onchain and off. Filters: `entity_kind` · `event_type` ·
`entity_id`, plus `limit`/`offset`. Rows carry `eventTime`, `eventType`,
`entityKind`, `entityId`, `actorId`, `isOnchain`, `blockNumber`, `txHash`,
and the event `payload`.

### `GET /api/stats/pipeline`

Worker-pipeline health: per-stage status counts over public atoms.

```json
{
  "data": {
    "parse":          { "completed": 57, "pending": 1 },
    "classification": { "completed": 57, "pending": 1 },
    "enrichment":     { "completed": 12, "skipped": 44, "pending": 2 }
  }
}
```

### `GET /api/predicates`

The predicate registry — 14 baseline predicates are seeded on first migrate
(`references`, `follows`, `has-tag`, `trusted-in-the-context-of`, …).

### `GET /api/schema`

Machine-readable metadata for base tables in the local `kg` schema. This is
read-only and unauthenticated, including in `API_AUTH=gated`, so tooling can
discover available KG tables without minting a key. The response is cached by
the API process because schema metadata does not change at runtime.

```json
{
  "data": {
    "schema": "kg",
    "generatedAt": "2026-07-03T00:00:00.000Z",
    "tables": [
      {
        "name": "kg.nodes",
        "schema": "kg",
        "columns": [
          { "name": "id", "type": "text", "nullable": false, "default": null, "position": 1 }
        ],
        "primaryKey": ["id"],
        "foreignKeys": [
          {
            "name": "nodes_created_by_accounts_id_fk",
            "columns": ["created_by"],
            "references": { "schema": "kg", "table": "kg.accounts", "columns": ["id"] },
            "definition": "FOREIGN KEY (created_by) REFERENCES kg.accounts(id) ON DELETE SET NULL"
          }
        ],
        "constraints": [
          { "name": "nodes_pkey", "type": "primary_key", "columns": ["id"], "definition": "PRIMARY KEY (id)" }
        ],
        "indexes": [
          { "name": "idx_nodes_classification_type", "definition": "CREATE INDEX ..." }
        ]
      }
    ]
  }
}
```

The example is shortened; live responses include every base-table column,
constraint, foreign key, and index returned by Postgres metadata.

The separate TimescaleDB schema is documented in
[data-model.md](./data-model.md) and is not returned by this endpoint.

### `GET /api/stats`

```json
{ "data": { "atoms": 55, "triples": 1, "accounts": 3, "predicates": 14 } }
```

### `GET /health`

`{"status":"ok"}` — or `503` with `"database":"unreachable"`.

---

## Atom services (stateless)

No database, no auth by default (set `ATOM_SERVICES_AUTH_TOKEN` to gate).
Provider API keys are optional everywhere — plugins without keys degrade
gracefully or skip.

### `POST /v1/classify`

```bash
curl -X POST localhost:4010/v1/classify -H 'Content-Type: application/json' \
  -d '{"input":"https://github.com/vercel/next.js"}'
```

```json
{
  "ok": true,
  "status": "complete",
  "message": "Resolved by github-resolver with 1 candidate atom.",
  "classification": { "type": "url", "domain": "github", "subtype": "repo", "confidence": 0.97 }
}
```

### `POST /v1/process`

Classify **and** enrich in one call. Note the payload key is `rawInput`:

```bash
curl -X POST localhost:4010/v1/process -H 'Content-Type: application/json' \
  -d '{"rawInput":"https://en.wikipedia.org/wiki/Ethereum"}'
```

Returns the classification (`wikipedia/article @ 0.95`) plus enrichment
artifacts — for this URL, five of them with zero API keys: OpenGraph, JSON-LD,
icons, the Wikipedia extract, and the full Wikidata entity (claims, sitelinks,
`instanceOf`). Inapplicable plugins report `skipped`; failing upstreams report
a `retriable` error without failing the run.

### `POST /v1/enrich` · `POST /v1/process/batch`

Enrich-only (same `rawInput` payload), and the batch variant
(`GET /v1/process/batch/:jobId` to poll).

### `GET /health` · `GET /ready` · `GET /metrics`

Liveness, readiness, and Prometheus metrics.
