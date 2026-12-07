# Schore Protocol v1.0-draft — 08. Conformance

Status: draft, normative. Keywords as in 00 §1.

## 1. Conformance classes

| Class | Must do | Proven by |
|---|---|---|
| **Verifier** | canonical JSON (02 §4), key ids (01 §2), Ed25519 verification, entry hashes, export verification (03 §5) | §2 vectors, and §3 verification of the sample ledger |
| **Key-file reader** | open `schore-key/v1` files and refuse every tampered variant (01 §5.3) | §2 `key_file` vectors |
| **Scorer** | every figure of 04 from an export and an `as_of` | §3 expected values |
| **Ledger** | all of the above, plus the authorization rules (02 §5), signer table (02 §6), follow-ups (06) and endpoints (07) | §3 replay of the sample ledger, §4 schemas |
| **Witness** | 03 §7 | `tests/witness.test.mjs` scenarios |

An implementation claims a class only after passing every check listed for it.

## 2. Test vectors

`vectors/test-vectors.json` (SAMPLE data, throwaway keys) holds:

- `items`: canonical-JSON inputs with their exact canonical string, signing message,
  signature and hashes;
- `chain`: a three-entry chain with every `entry_hash`;
- `public_key`, `key_id`: one key and its id;
- `key_file`: a `schore-key/v1` file, its passphrase (including an NFD form that must
  open after NFC normalization), the expected public key, and five variants that MUST
  be refused: wrong passphrase, `role` edited, public key and key id swapped for
  another key's, iterations below 600,000, damaged ciphertext.

A conforming implementation reproduces every byte string and hash exactly, verifies
every signature, and refuses every `must_refuse` case. The vectors are checked by two
separately written implementations: `tests/vectors.test.mjs` (Node) and
`reference/python/test_vectors.py` (Python standard library only).

## 3. Sample ledger and expected values

1. `vectors/sample-ledger.ndjson` is a deterministic SAMPLE chain built by
   `vectors/generate-sample-ledger.mjs` from fixed seeds. It contains every one of the 24
   entry kinds and exercises every counting rule of 04 §1: agreeing and disagreeing
   countersigns, receipts without countersign, disputes resolved as `uphold`, `correct`
   and `remove`, an appeal, an exposure, a retirement co-signed by its successor, Ledger Test runs, a recall notice
   and checkpoints.
2. `vectors/sample-ledger-expected.json` holds the figures for that chain at
   `as_of = 2026-03-01T00:00:00Z`: every tool card, every Agent Track Record, every
   source record, 28 check responses and a Ledger Test release check. They were computed
   by the reference ledger implementation, which shares no code with the tools in this
   repository.
3. A **scorer** conforms when it reproduces every value in the expected file from the
   export alone (fields marked as URLs are placeholders and are not compared, nor is
   `businesses`, 05 §3). The tests in this repository compare a defined subset of the
   file: `tests/sample-ledger.test.mjs` compares the tool and agent figures that
   `tools/recompute/recompute.mjs` produces, and `reference/python/scores.py` (default
   mode `--expected`) compares its own subset. Fields neither compares are not yet
   independently checked.
4. A **ledger** conforms when replaying the sample chain write by write accepts every
   entry, and computing follow-ups after each write produces exactly the operator
   entries in the chain.
5. Agreement between independently written implementations is the evidence. A check
   that one implementation passes against its own output proves nothing; each test in
   `tests/` that claims a pass also runs a negative control (a tampered chain, a changed
   formula parameter, a mutated object) that MUST fail.

## 4. Schemas

1. Every wire object has a JSON Schema (draft 2020-12) in `schemas/`. Every line of the
   sample export and every file in `spec/examples/` validates against its schema
   (`npm run validate`, `tests/schemas.test.mjs`).
2. `tools/schema/validate.mjs` is a dependency-free validator for the subset of JSON
   Schema these files use; it throws on any keyword it does not implement, so no schema
   can silently rely on an ignored keyword. A full validator SHOULD give the same
   results.
3. One known difference: the reference ledger counts the 200-character limit of
   `countersign.note` in UTF-16 code units; JSON Schema counts code points. A note with
   characters outside the Basic Multilingual Plane can pass the schema and be refused
   by the ledger. Implementations SHOULD apply the stricter count.

## 5. Running the suite

```
npm test                                   # Node 22+, no dependencies
python3 reference/python/test_vectors.py   # Python 3.10+, standard library only
python3 reference/python/test_scores.py
python3 reference/python/verify_export.py
python3 reference/python/scores.py
```

`npm test` also runs the Python scripts when `python3` is on the path.

## 6. What conformance does not prove

- That a live ledger follows the rules: only its export, verified and recomputed, and
  independent witnesses (03 §7) show that.
- Anything about private context (02 §8) or figures computed from it.
- That receipts describe real work. The protocol makes a fake costly (a registered
  source, an enrolled agent, two signatures, exposure to disputes); it cannot make one
  impossible.
