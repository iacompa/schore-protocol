# Test vectors — SAMPLE DATA

Everything in this folder is sample data, generated for conformance testing. No agent,
tool, source or business here is real, and no figure is a measurement. The private keys
behind every signature are derived from public seeds; they protect nothing.

| File | What it is | Made by |
|---|---|---|
| `test-vectors.json` | Canonical JSON, signing messages, signatures, key id, a three-entry chain, and a `schore-key/v1` key file with must-refuse variants (spec 08 §2) | `generate.mjs` |
| `sample-ledger.ndjson` | A deterministic chain of 900 entries using 24 entry kinds and every counting rule of formula v1 (spec 08 §3), including a countersign window that lapses and a countersign just inside its window | `generate-sample-ledger.mjs` |
| `sample-ledger-expected.json` | Figures for that chain at `as_of = 2026-03-01T00:00:00Z`: tool cards, Agent Track Records, sources, 28 check responses, a release check | the reference ledger implementation (see below) |
| `sample-ledger-v2.ndjson` | A deterministic chain of 1,633 entries for the reputation layer (formula v2, spec 02 §9, 04 §1.1, §10, §11): it starts under formula v1 with version 1 receipts, then records a formula v2 entry and exercises job starts with counterparties, version 2 receipts, lapses (abandoned) and their disputes (remove, correct, uphold), a ring pair and a control, an improving and a stale trajectory, a retired identity with a linked successor, memberships (one ended), an acceptance policy in two versions, one start still open, a declining trajectory, an unlinked new identity, a record mixing ring and non-ring jobs (each start naming an identity is co-signed by it), contested work (a disagreeing countersign and an open dispute, counted as recorded), a predecessor whose recent work a policy that accepts successors still sees, a key that retires and is then exposed whose earlier starts still count (exposure is judged at the start), and a ring hidden by a key rotation (detected over lineages). 19 entry kinds; with `sample-ledger.ndjson` every entry kind of the core appears | `generate-sample-ledger-v2.mjs` |
| `sample-ledger-v2-expected.json` | Figures for that chain at `as_of = 2026-09-01T00:00:00Z`: everything in the v1 expected file's sections, plus `policies`, `jobs` (one row per job), `policy_checks` (each SAMPLE agent against each published policy) and `gaps` | the reference ledger implementation (see below) |
| `tool-sharing.json` | A 13-entry chain for spec 02 §5.1 item 3 as amended on 2026-12-08: two sources report on one tool (one operator-path, one version 1), an older operator-path source holds a domain, the maker registers self-serve with the same tool id and a second one and joins the first two, and all three report; then seven candidate entries every implementation must refuse, with the core's words (a new source naming either of the maker's tools, a second self-serve source for a held domain, the maker's domain or the older source's, a self-serve source of another domain naming the tool, a reused `source_id`, a reused source key), and a pair showing that a refused registration is not recorded. Checked by `tests/tool-sharing.test.mjs` (JS core, recompute) and `reference/python/test_tool_sharing.py` | `generate-tool-sharing.mjs` |

## Regenerating

```
node vectors/generate-sample-ledger.mjs > vectors/sample-ledger.ndjson
node reference/js/replay.mjs --write-expected vectors/sample-ledger-expected.json
node vectors/generate-sample-ledger.mjs --examples vectors/sample-ledger-expected.json spec/examples
```

The tool-sharing chain (spec 02 §5.1 item 3):

```
node vectors/generate-tool-sharing.mjs > vectors/tool-sharing.json
```

The formula v2 chain:

```
node vectors/generate-sample-ledger-v2.mjs > vectors/sample-ledger-v2.ndjson
node reference/js/replay.mjs --write-expected-v2 vectors/sample-ledger-v2-expected.json
node vectors/generate-sample-ledger-v2.mjs --examples spec/examples/reputation
```

`tests/reputation-vectors.test.mjs` checks that the v2 generator rebuilds its file byte for
byte and that the replay reproduces the v2 expected file byte for byte. The v2 sample keys
are derived from public seeds with the prefix `v2:`, and each source's counterparty key
from a public label (`sampleCounterpartyKey`); they protect nothing.

The sample ledger generator is deterministic: `tests/sample-ledger.test.mjs` checks that
it rebuilds the committed file byte for byte. `generate.mjs` creates fresh random keys
on every run, so regenerating `test-vectors.json` changes every key and signature in it;
do that only on purpose, and explain the change.

## Where the expected figures come from

`sample-ledger-expected.json` is computed by the reference ledger's own protocol code,
`reference/js/core` (the second regeneration step above), replaying
`sample-ledger.ndjson` entry by entry. The figures are reproduced by code that shares
nothing with it:
`tools/recompute/recompute.mjs` (Node) and `reference/python/scores.py` (Python). The
evidence that the rules in `spec/04-scoring.md` are implementable is that agreement.

For the formula v2 chain, the independent Python check is
`reference/python/test_reputation_v2.py`, run by `tests/python-reference.test.mjs`. Until
that check passes, the v2 expected figures are confirmed only by the reference core and by
the hand-computed values in `tests/reputation-vectors.test.mjs`.

URL fields in the expected file use the reference ledger's address as a placeholder and
are not compared. `businesses` is not in the file: it needs private context (spec 05 §3).
