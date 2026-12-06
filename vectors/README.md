# Test vectors — SAMPLE DATA

Everything in this folder is sample data, generated for conformance testing. No agent,
tool, source or business here is real, and no figure is a measurement. The private keys
behind every signature are derived from public seeds; they protect nothing.

| File | What it is | Made by |
|---|---|---|
| `test-vectors.json` | Canonical JSON, signing messages, signatures, key id, a three-entry chain, and a `schore-key/v1` key file with must-refuse variants (spec 08 §2) | `generate.mjs` |
| `sample-ledger.ndjson` | A deterministic chain of 895 entries using all 22 entry kinds and every counting rule (spec 08 §3) | `generate-sample-ledger.mjs` |
| `sample-ledger-expected.json` | Figures for that chain at `as_of = 2026-03-01T00:00:00Z`: tool cards, Agent Track Records, sources, 28 check responses, a release check | the reference ledger implementation (see below) |

## Regenerating

```
node vectors/generate-sample-ledger.mjs > vectors/sample-ledger.ndjson
node vectors/generate-sample-ledger.mjs --examples vectors/sample-ledger-expected.json spec/examples
```

The sample ledger generator is deterministic: `tests/sample-ledger.test.mjs` checks that
it rebuilds the committed file byte for byte. `generate.mjs` creates fresh random keys
on every run, so regenerating `test-vectors.json` changes every key and signature in it;
do that only on purpose, and explain the change.

## Where the expected figures come from

`sample-ledger-expected.json` was computed by the reference ledger's own server code,
replaying `sample-ledger.ndjson` entry by entry. That code is not in this repository.
The figures are reproduced here by code that shares nothing with it:
`tools/recompute/recompute.mjs` (Node) and `reference/python/scores.py` (Python). The
evidence that the rules in `spec/04-scoring.md` are implementable is that agreement.

URL fields in the expected file use the reference ledger's address as a placeholder and
are not compared. `businesses` is not in the file: it needs private context (spec 05 §3).
