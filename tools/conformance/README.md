# Conformance runner

One command runs the checks of `spec/08-conformance.md`, against this repository's
reference implementations or against yours. Node 22 or later, no dependencies. Python
3.10+ is used only for the Python reference implementation; without it those lines
are reported as SKIP, never as PASS.

```
npm run conformance                         # same as: node tools/conformance/run.mjs
node tools/conformance/run.mjs --class verifier,scorer
node tools/conformance/run.mjs --vectors "<cmd>" --verifier "<cmd>"    # your Verifier
node tools/conformance/run.mjs --scorer "<cmd>"                        # your Scorer (partial check)
```

Each check prints one line starting with `PASS`, `FAIL` or `SKIP`. The last line is
`RESULT: PASS` or `RESULT: FAIL`, with the classes run and the version of the
specification text (read from `spec/README.md`, currently `v1.0-draft`).

| Exit status | Meaning |
|---|---|
| 0 | every check of every class run passed |
| 1 | a check failed, a command could not run, or a class needs a command that was not given |
| 2 | usage error: unknown option or class, or a `--timeout` that is not a whole number of seconds |

## Fresh inputs on every run

Published inputs can be memorized, so every run also generates new ones
(`fresh.mjs`, SAMPLE data, throwaway keys discarded after the run):

- a fresh Ed25519 key, four freshly signed items with random bodies (nested objects and
  arrays, negative integers, non-ASCII keys and strings), one of them tampered, and a
  three-entry chain signed with that key;
- a small, valid, freshly keyed ledger: genesis, formula, two sources, four agents,
  receipts with countersigns, two checkpoints;
- random `as_of` times.

The expected answers for fresh inputs are computed during the run by `tools/recompute`,
an implementation written separately from the reference ledger. Implementations that
look answers up in this repository fail: `tests/conformance.test.mjs` runs such lookup
implementations and checks that they fail.

## What runs

| Class (08 §1) | Reference implementations checked by default | Your implementation |
|---|---|---|
| Verifier | `tools/recompute` (JS) and `reference/python`, through the vectors and verifier contracts below | `--vectors` and `--verifier` (both required) |
| Key-file reader | `kit/schore.mjs` against the `key_file` vectors; `reference/python/test_vectors.py` | not offered by this runner |
| Scorer | `tools/recompute` (JS) and `reference/python`, through the scorer contract below: a **partial** check | `--scorer` (partial check) |
| Ledger | `reference/js` core: write-by-write replay of the sample ledger and of the fresh ledger, refusal of every tampered export, schema check of every entry | not offered by this runner |
| Witness | the scenarios in `tests/witness.test.mjs` | not offered by this runner |

The adapters in `adapters/` connect the reference implementations to the contracts;
they are worked examples of each contract.

## Contracts

A command is run by the shell with the arguments below appended, from the directory you
run the runner in. Each run has a time limit (`--timeout <seconds>`, default 600); a run
that times out fails the check.

### Vectors (`--vectors "<cmd>"`)

`<cmd> <input.json>`, run twice: once with `vectors/test-vectors.json` with every
answer removed plus one item whose body was changed after signing, and once with the
fresh vectors of this run. Input:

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

Items and chain are in input order. Every value is compared; the tampered item must
give `signature_valid: false`.

### Verifier (`--verifier "<cmd>"`)

`<cmd> <export.ndjson>`. Exit 0 if the export verifies (spec 03 §5 items 1–4), any
other status if it does not. Output is not read. There are three exports that must be
accepted (the published sample ledger, the published vector chain, and this run's fresh
ledger), and fourteen tampered copies that must be refused: seven kinds of tampering,
each applied to the sample ledger and to the fresh ledger:

| Tampered copy | Must be |
|---|---|
| a receipt's outcome edited, hashes left as they were | refused |
| the same edit with the chain re-hashed, so only the signature fails | refused |
| one entry before the first checkpoint deleted (gap in `seq`) | refused |
| the same entry deleted, the rest renumbered and re-hashed, so only the checkpoints disagree | refused |
| two adjacent entries swapped | refused |
| a countersign signed under the role `reviewer`, re-hashed | refused |
| a receipt validly signed by a fresh key that is not the source's registered key, re-hashed | refused |

### Scorer (`--scorer "<cmd>"`): a partial check

`<cmd> <export.ndjson> <as_of>`. Print one JSON object on stdout and exit 0 (the
numbers shown are from the SAMPLE ledger):

```
{"tools":  {"<tool>": {"<job_type>": {"verified_jobs": 363, "score": "4.2", ...}}},
 "agents": {"<key id>": {"verified_jobs": 135, "completion_pct": 84, ...}}}
```

Values use the shapes of the read API (spec 04): `score` and `avg_tool_calls` as
strings with one decimal, `completion_range` as `{"low", "high"}`, `null` where a
figure is not rated. Other fields are ignored. Compared fields: for every tool and job
type, `verified_jobs`, `score`, `completion_pct`, `completion_range`, `sources`,
`first_party_jobs`, `independent`, `avg_seconds`, `avg_tool_calls`, `avg_tokens`,
`tokens_measured_jobs`, `tool_calls_measured_jobs`; for every agent, `verified_jobs`, `completion_pct`,
`completion_range`, `score`, `sources` (the expected file's `sources.count`).

The command runs three times:

1. the sample ledger at the expected file's `as_of`, compared with
   `vectors/sample-ledger-expected.json`;
2. the sample ledger at a random `as_of`, compared with `tools/recompute` run live;
3. the fresh ledger at a random `as_of`, compared with `tools/recompute` run live.

The compared values of the sample ledger seldom change with `as_of` (time decay moves a
score only after years), so run 2 mainly catches a scorer that answers only at the
published `as_of`; run 3 is the one that catches a scorer that ignores its input.

**Why it is partial.** Spec 08 §3.3 defines a Scorer as reproducing every value of the
expected file except URL fields and `businesses`. The runner compares only the fields
above, which both independent reference scorers in this repository reproduce. Every
Scorer line reports how many values it compared and, for the expected file, how many it
did not, counting each leaf value once (a `completion_range` is two values). A PASS of
this check is therefore not a Scorer conformance result, and `COMPATIBLE.md` does not
let anyone call an implementation a compatible Scorer on its strength.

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
```

## What a PASS does not show

Everything in spec 08 §6 applies: a PASS says nothing about whether a live ledger
follows the rules, about private context, or about whether receipts describe real work.
The runner does not check the read endpoints of spec 07. The limits of the Verifier
check, and what a PASS lets you claim, are in `COMPATIBLE.md`.

## Tests

`tests/conformance.test.mjs` runs the runner against the reference implementations
(PASS, exit 0) and against deliberately broken stand-ins in
`tests/fixtures/conformance/` (FAIL, exit 1): a verifier that skips signatures and
checkpoints, canonical JSON without sorted keys, a scorer off by one, a scorer that
prints the expected file whatever its input, and an independent reviewer's lookup
cheats (a verifier and vectors part that recognise only the published inputs, and a
scorer that answers only at the published `as_of`).
