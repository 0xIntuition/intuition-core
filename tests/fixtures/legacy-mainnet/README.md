# Legacy mainnet fixtures

Fixtures for legacy schema.org atoms: the documents that older Intuition
atoms point at, usually through an `ipfs://` URI. Tests read them offline. No
test fetches anything from a network.

## Layout

```text
legacy-mainnet/
  README.md
  corpus/                     collected mainnet atoms (FR-19, AC-24)
    corpus.json               entries with their blocks and legacy indexer values
    deviations.json           every parity mismatch, with its reason
  manifest/                   reference manifest of legacy-resolved atoms (FR-33)
    resolved-atom-ids.txt.gz  one lowercase 0x atom id per line, sorted, unique
    manifest.json             collectedAt, chainId, snapshotBlock, source,
                              definition, count and the sha256 of the id list
  handoff/                    target and provider-handoff cases (AC-26)
  synthetic/                  hand-built cases, one concern per file
    references.json           atom data and the expected IPFS reference check
    blocks/                   IPFS blocks with their CIDs
      raw.json                raw (0x55) block holding a schema.org document
      dag-pb-single-block.json  single-block dag-pb UnixFS File (CIDv0 and CIDv1)
      flipped-byte.json       the raw block with one bit flipped, under the original CID
      dag-pb-with-links.json  dag-pb File root with a link: verifies, does not extract
      json.json               the same document under the json (0x0200) codec
      dag-json.json           the same document under the dag-json (0x0129) codec
    normalizer/               normalizeLegacyDocument cases
      rule-1-context.json … rule-5-image.json   one file per normalizer rule
      nested-junk.json        junk at the top level and inside nested values
      not-schema-org.json     documents the normalizer must return unchanged
```

The corpus and the manifest were collected from the public legacy indexer
GraphQL of chain 1155 and from public IPFS gateways. Every block was checked
against its CID when it was collected, and the tests check it again.

## File formats

**Blocks** (`synthetic/blocks/*.json`):

| Field | Meaning |
| --- | --- |
| `cid` | The bare CID the block is checked against (no `ipfs://`, no path) |
| `cidV1` | Optional second CID for the same block |
| `codec` | `raw`, `dag-pb`, `json` or `dag-json` |
| `blockBase64` | The block bytes, standard base64 |
| `documentBase64` | The document extraction must yield, when it succeeds |
| `flippedByteOffset` | The byte that differs from the original block, in the mismatch case |

All blocks use sha2-256 multihashes. The schema.org document inside them is
deliberately dirty (padded `name`, empty `description`, `image: "null"`), so
the same bytes exercise verification and normalization.

**References** (`synthetic/references.json`): `cases` is a list of
`{ name, data, expected }`. `data` is an atom's raw data. `expected` is
`null` when the atom is not parse kind `ipfs`, otherwise
`{ status: "accepted", cid, codec }` or
`{ status: "rejected", cid, reason }` with reason `path_unsupported`,
`unverifiable_hash` or `unsupported_codec`. `cid` is always the canonical
CID.

**Normalizer cases** (`synthetic/normalizer/*.json`): `cases` is a list of
`{ input, expected }`. `expected` is the normalized document, compared as
JSON text so key order counts. In `not-schema-org.json` there is no
`expected`: the output must be the input itself.

**Corpus** (`corpus/corpus.json`): `collectedAt`, `chainId`, `snapshotBlock`,
`source` and `entries`. Each entry has:

| Field | Meaning |
| --- | --- |
| `stratum` | The row of the test plan's corpus table it fills |
| `atomId` | The atom id, lowercase |
| `data` | The atom's on-chain data, as text |
| `blockNumber` | The block the atom was created in |
| `legacyStatus` | The legacy indexer's resolving status |
| `legacy` | The legacy indexer's `type`, and its `name`, `description`, `url` and `image` when it has a value |
| `collectedAt` | When the entry was collected |
| `cid`, `codec` | The canonical CID and codec, for an accepted `ipfs://` reference |
| `blockBase64` | The raw block, standard base64, for an `ipfs://` atom whose block was fetched |

The synthetic strata of the corpus table live in `synthetic/` and `handoff/`.
`services/workers/src/core/legacy-corpus.test.ts` checks every stratum's
minimum.

**Deviations** (`corpus/deviations.json`): a list of
`{ atomId, field, legacy, core, reason }`, one row per field where the
normalized document differs from the legacy value under the parity mapping.
A value longer than 256 characters is recorded as its sha2-256 and length.
The parity suite compares the list exactly: a mismatch that is not listed
fails, and so does a listed row that no longer differs.

**Manifest** (`manifest/`): see FR-33. The runbook's manifest query loads
`resolved-atom-ids.txt.gz` with `psql`. Rebuild the list with `gzip -9 -n`
so the same ids give the same bytes.

## Adding a case

Add an entry to the matching file rather than a new format. Compute a CID
from the exact block bytes (sha2-256, then the CID for the codec) and check
it with `decodeIpfsCid` from `@0xintuition/atom-parser/ipfs`, which is the
decoder the parse stage uses. Never put a gateway host, URL or token in a
fixture.

## Tests that read these files

- `services/workers/src/core/legacy-document.test.ts` (normalizer)
- `services/workers/src/core/ipfs-verify.test.ts` (references, verification,
  extraction)
- `services/workers/src/core/parse.test.ts` and
  `services/workers/src/core/upstream-parser-contract.test.ts` (the raw and
  dag-pb blocks)
- `services/workers/src/core/legacy-corpus.test.ts` (corpus integrity and
  strata), and the corpus-wide cases in `legacy-document.test.ts` (AC-23),
  `structured-targets.test.ts` (AC-26) and
  `upstream-classification-contract.test.ts` (AC-6)
- `tests/conformance/legacy-schema-org-parity.test.ts` (AC-24)
- `tests/conformance/legacy-manifest.test.ts` and
  `packages/database-kg/src/actions/legacy-manifest-query.postgres.test.ts`
  (AC-38)

The `services/workers` Turborepo `test` task does not list the root `tests/`
directory as an input, so a fixture-only change can be replayed from cache.
Run `bun run test --force` after editing fixtures.
