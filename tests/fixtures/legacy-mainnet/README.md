# Legacy mainnet fixtures

Fixtures for legacy schema.org atoms: the documents that older Intuition
atoms point at, usually through an `ipfs://` URI. Tests read them offline. No
test fetches anything from a network.

## Layout

```text
legacy-mainnet/
  README.md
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

The mainnet corpus (collected entries with their legacy indexer values) and
the reference manifest are added later under this directory, beside
`synthetic/`.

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

The `services/workers` Turborepo `test` task does not list the root `tests/`
directory as an input, so a fixture-only change can be replayed from cache.
Run `bun run test --force` after editing fixtures.
