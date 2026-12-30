# Target and handoff fixtures

Synthetic inputs for the target selector, both planners and the provider
handoff of legacy schema.org documents, with literal snapshots of what the
planners produced before the selector changed. Tests read them offline.

## Files

`cases.json` holds literal parse results, built once with the installed
parser from inline JSON and then labeled with the source the case models
(`inline_json`, `resolved_ipfs` or `resolved_url`):

| Key | Cases |
| --- | --- |
| `cid` | The CID the IPFS cases use (the raw block under `../synthetic/blocks/raw.json`) |
| `targets` | Selector cases: `{ name, rawInput, parseResult, expected }`. `expected` is `{ url, source }`, `null` for no target, or `"main"` for a document that keeps the selection it had before |
| `handoff` | The four handoff cases: a vocabulary `url` only, a vocabulary `sameAs` only, a URL atom whose JSON response has only an `image`, and a vocabulary `url` with three `sameAs` entries. `storedClassificationTargetUrl` is the target the previous classification stored |
| `parity` | Cases whose plans or classified input must not change: a resolved `Thing` with a Wikipedia `url`, a document without a schema.org context, and a URL atom with no structured document |
| `identityPlan` | A non-IPFS identity plan with no structured document and one provider artifact |

`main-snapshots.json` holds what the unmodified planners returned for those
inputs at commit `46f6b05`: the selector result, the classification plan, the
enrichment plan (and, for handoff cases, the plan built from the stored
classification target), the classified input with `source.classifiedAt`
replaced by `<classifiedAt>`, the identity plan's promoted fields, the
configured preset's plugin ids and the classification plugin ids. Values are
JSON, so `undefined` fields are absent.

Never regenerate `main-snapshots.json` from current code: it is the baseline
the parity tests compare against.

## Tests that read these files

- `services/workers/src/core/structured-targets.test.ts`
- `services/workers/src/core/classification.test.ts`
- `services/workers/src/core/enrichment.test.ts`
- `services/workers/src/core/enrichment-handoff.test.ts`
- `services/workers/src/core/upstream-classification-contract.test.ts` (every URL
  under `legacy-mainnet/`, for `refineSchemaTypeFromUrl`)
