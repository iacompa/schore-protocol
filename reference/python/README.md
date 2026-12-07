# Python reference implementation

An independent implementation of the Schore Protocol primitives and scoring, in Python
3.10+ with the standard library only. It shares no code with the Node tools in this
repository or with any ledger server, so agreement between them is evidence that the
specification is complete enough to implement.

| File | Does |
|---|---|
| `schore.py` | base64url, key ids, canonical JSON, signing messages, entry hashes, Ed25519 verification, AES-256-GCM, opening `schore-key/v1` files, chain verification |
| `test_vectors.py` | known-answer tests from FIPS 197, SP 800-38D and RFC 8032; every vector in `vectors/test-vectors.json`; negative controls |
| `test_scores.py` | golden completion ranges; the never-narrower property over every k ≤ n ≤ 400 in exact rational arithmetic; helper checks |
| `verify_export.py` | verifies an export: chain, signatures, the signer table of spec 02 §6, and every operator follow-up re-derived from the chain, none missing (spec 03 §1.5) |
| `test_export_controls.py` | tampered copies of an export that `verify_export.py` must reject, including forged and missing follow-ups |
| `scores.py` | recomputes tool-card and Agent Track Record figures from an export and compares them with an expected file or a live ledger |

## Running

From the repository root:

```
python3 reference/python/test_vectors.py
python3 reference/python/test_scores.py
python3 reference/python/verify_export.py
python3 reference/python/test_export_controls.py
python3 reference/python/scores.py
```

Without arguments every script uses the SAMPLE files in `vectors/` and needs no network.
`verify_export.py` and `scores.py` also accept a live ledger (`--head URL`, `--base URL`;
read-only GET requests). `npm test` runs all five scripts when `python3` is installed.

Each script prints its counts and exits 0 only if every check passed.
