# Conformance runner

One command runs the checks of `spec/08-conformance.md`, against this repository's
reference implementations or against yours. Node 22 or later, no dependencies. Python
3.10+ is used only for the Python reference implementation; without it those lines
are reported as SKIP, never as PASS.

```
npm run conformance                         # same as: node tools/conformance/run.mjs
node tools/conformance/run.mjs --class verifier,scorer
node tools/conformance/run.mjs --vectors "<cmd>" --verifier "<cmd>"    # your Verifier
node tools/conformance/run.mjs --scorer "<cmd>"                        # your Scorer
```

Each check prints one line starting with `PASS`, `FAIL` or `SKIP`. The last line is
`RESULT: PASS` or `RESULT: FAIL`, with the classes run and the version of the
specification text (read from `spec/README.md`, currently `v1.0-draft`).

| Exit status | Meaning |
|---|---|
| 0 | every check of every class run passed |
| 1 | a check failed, a command could not run, or a class needs a command that was not given |
| 2 | usage error (unknown option or class) |

## What runs

| Class (08 §1) | Reference implementations checked by default | Your implementation |
|---|---|---|
| Verifier | `tools/recompute` (JS) and `reference/python`, through the vectors and verifier contracts below | `--vectors` and `--verifier` (both required) |
| Key-file reader | `kit/schore.mjs` against the `key_file` vectors; `reference/python/test_vectors.py` | not offered by this runner |
| Scorer | `tools/recompute` (JS) and `reference/python`, through the scorer contract below | `--scorer` |
| Ledger | `reference/js` core: write-by-write replay of the sample ledger, refusal of the tampered exports, schema check of every entry | not offered by this runner |
| Witness | the scenarios in `tests/witness.test.mjs` | not offered by this runner |

The adapters in `adapters/` connect the reference implementations to the contracts;
they are worked examples of each contract.

## Contracts

A command is run by the shell with the arguments below appended, from the directory you
run the runner in. Each run has a time limit (`--timeout <seconds>`, default 600); a run
that times out fails the check.

### Vectors (`--vectors "<cmd>"`)

`<cmd> <input.json>`. The input is `vectors/test-vectors.json` with every answer
removed, plus one item whose body was changed after signing:

```
{"public_key": "<base64url>",
 "items": [{"kind": "...", "body": {...}, "signature": "<base64url>"}, ...],
 "chain": [{"seq": 1, "kind": "...", "recorded_at": "...", "body": {...}, "signatures": [...], "prev_hash": "<hex>"}, ...]}
```

Print one JSON object on stdout and exit 0:

```
{"key_id": "<key id of public_key>",
 "items": [{"canonical": "<canonical(body)>", "message_hex": "<hex of the signing message>", "signature_valid": true}, ...],
 "chain": ["<entry_hash of each chain entry>", ...]}
```

Items and chain are in input order. The runner compares every value with the vectors
file; for the changed item it expects `signature_valid: false`.

### Verifier (`--verifier "<cmd>"`)

`<cmd> <export.ndjson>`. Exit 0 if the export verifies (spec 03 §5 items 1–4), any
other status if it does not. Output is not read. The runner gives two exports that must
be accepted and seven that must be refused:

| Export | Must be |
|---|---|
| the sample ledger, 900 entries (SAMPLE) | accepted |
| the three-entry chain of the vectors (SAMPLE) | accepted |
| a receipt's outcome edited, hashes left as they were | refused |
| the same edit with the chain re-hashed, so only the signature fails | refused |
| entry 400 deleted (gap in `seq`) | refused |
| entry 400 deleted, the rest renumbered and re-hashed, so only the checkpoints disagree | refused |
| entries 501 and 502 swapped | refused |
| a countersign signed under the role `reviewer`, re-hashed | refused |
| a receipt validly signed by a key that is not the source's registered key, re-hashed | refused |

### Scorer (`--scorer "<cmd>"`)

`<cmd> <export.ndjson> <as_of>`. Print one JSON object on stdout and exit 0 (the numbers shown are from the SAMPLE ledger):

```
{"tools":  {"<tool>": {"<job_type>": {"verified_jobs": 363, "score": "4.2", ...}}},
 "agents": {"<key id>": {"verified_jobs": 135, "completion_pct": 84, ...}}}
```

Values use the shapes of the read API (spec 04): `score` and `avg_tool_calls` as
strings with one decimal, `completion_range` as `{"low", "high"}`, `null` where a
figure is not rated. Other fields are ignored. The runner compares, for every tool and
job type in `vectors/sample-ledger-expected.json`: `verified_jobs`, `score`,
`completion_pct`, `completion_range`, `sources`, `first_party_jobs`, `independent`,
`avg_seconds`, `avg_tool_calls`, `avg_tokens`, `tokens_measured_jobs`; and for every
agent: `verified_jobs`, `completion_pct`, `completion_range`, `score`, `sources` (the
expected file's `sources.count`). That is 83 values. The command is then run again with
`as_of` 2031-03-01T00:00:00Z, and its figures must differ from the expected ones, so an
implementation that ignores its input fails.

**Limit.** Spec 08 §3.3 defines a Scorer as reproducing every value of the expected file
except URL fields and `businesses`. The runner compares the 83 values above, which both
reference scorers in this repository reproduce. The expected file holds 1,481 further
values (tool and version rows, source records, check responses, the release check,
statistics) that no tool in this repository checks yet; the runner reports that count
on every Scorer line.

## In CI

The runner needs this repository next to your code. The command in both snippets was
run as written against a fresh clone of this repository, with the reference adapters
standing in for an implementation; replace the quoted commands with your own. To pin
the checks, check out a fixed commit of this repository instead of the default branch.

GitHub Actions:

```yaml
name: schore-conformance
on: [push, pull_request]
jobs:
  conformance:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: git clone --depth 1 https://github.com/iacompa/schore-protocol.git schore-protocol
      - run: >-
          node schore-protocol/tools/conformance/run.mjs
          --vectors "node schore-protocol/tools/conformance/adapters/vectors.mjs"
          --verifier "node schore-protocol/tools/recompute/recompute.mjs --verify-only"
          --scorer "node schore-protocol/tools/conformance/adapters/scorer.mjs"
```

GitLab CI:

```yaml
schore-conformance:
  image: node:22
  script:
    - git clone --depth 1 https://github.com/iacompa/schore-protocol.git schore-protocol
    - >-
      node schore-protocol/tools/conformance/run.mjs
      --vectors "node schore-protocol/tools/conformance/adapters/vectors.mjs"
      --verifier "node schore-protocol/tools/recompute/recompute.mjs --verify-only"
      --scorer "node schore-protocol/tools/conformance/adapters/scorer.mjs"
```

## What a PASS does not show

Everything in spec 08 §6 applies: a PASS says nothing about whether a live ledger
follows the rules, about private context, or about whether receipts describe real work.
The runner does not check the read endpoints of spec 07. What a PASS lets you claim is in
`COMPATIBLE.md`.

## Tests

`tests/conformance.test.mjs` runs the runner against the reference implementations
(PASS, exit 0) and against deliberately broken stand-ins in
`tests/fixtures/conformance/` (FAIL, exit 1): a verifier that skips signatures and
checkpoints, canonical JSON without sorted keys, a scorer off by one, and a scorer that
prints the expected file whatever its input.
