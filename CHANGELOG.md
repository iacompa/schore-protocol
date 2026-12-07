# Changelog

All notable changes to the Schore Protocol specification, schemas, vectors and tools.

## v1.0-draft — unreleased

Stability: what may and may not change within protocol version `v1` is stated in
`spec/10-governance-and-versioning.md` §1 item 5.

### 2026-12-07: conformance runner, compatibility criteria, Python kit, event mappings

One wording change in normative text, which the owner must confirm while spec prose
changes are paused: spec 10 §1 item 5 (below). No vector, schema or sample-ledger byte
changed.

- **Stability** (spec 10 §1 item 5). Restates §1 items 2–4: what may change within `v1`
  and what may not, and that a draft can still change in place. It also fixes, within
  `v1`, the key-file format (01 §5) and the derivation of key ids (01 §2), which items
  2–4 do not name.
- **Governance** (`GOVERNANCE.md`). Names the maintainers (IA COMPA LLC) as the ones who
  decide; states that rankings are never for sale, scores are never pay-to-improve, and
  formula changes are always public and versioned.
- **Conformance runner** (`tools/conformance/run.mjs`, `npm run conformance`). Runs the
  checks of spec 08 in one command with PASS/FAIL and a non-zero exit on failure. By
  default it checks the reference implementations of all five classes; with
  `--vectors`, `--verifier` and `--scorer` it checks another implementation through
  command contracts (`tools/conformance/README.md`, with GitHub Actions and GitLab CI
  snippets). Every run also generates fresh inputs (`tools/conformance/fresh.mjs`): a
  throwaway key with freshly signed items and a chain, a small freshly keyed ledger with
  tampered copies, and random `as_of` times, with answers computed live by
  `tools/recompute`, so answers cannot be looked up in this repository. The Scorer check
  is partial: it compares a subset of the expected file's values, prints how many it
  compared and did not (counted in code, each leaf once), and is not a conformance
  result. A `--timeout` that is not a whole number of seconds is a usage error (exit 2).
  Tests: `tests/conformance.test.mjs`, with deliberately broken stand-ins that must
  fail, including an independent reviewer's lookup cheats.
- **`COMPATIBLE.md`**: what an implementation must pass to call itself
  Schore-compatible (today only as a Verifier), how a claim names its class and text
  version, what a Verifier pass cannot distinguish, and what does not count.
- **Agent kit.** `kit/schore.mjs check <tool> <job_type>` (and `check()`): the check
  call in one command. New Python kit `kit/python/schore_kit.py` (standard library
  only): `check`, `countersign`, `auto_countersign` (same result shape as the JS kit),
  opening the JS kit's key file. JSDoc-typed example `kit/examples/quickstart.mjs`.
  Cold-start section in `kit/README.md`, runnable as written against a local stub
  ledger (`tools/stub-ledger/stub.mjs`, SAMPLE data, not a conforming ledger). Tests:
  `tests/kit-cold-start.test.mjs`, `tests/kit-readme.test.mjs`,
  `kit/python/test_schore_kit.py`.
- **Event mappings** (`examples/event-mappings/`, SAMPLE). GitHub and GitLab CI, merge
  and deployment events mapped to receipt fields. `fields_used` is a whitelist: every
  other event field is dropped, among them GitLab CI variables and job users; a test
  fails if a receipt value comes from a field outside it. No v1 job type or profile
  fits this work; the README says so and a test checks it.
- **Spec structure test** (`tests/spec-structure.test.mjs`): every spec document has
  numbered sections in order, and every `NN §x.y` reference resolves.
- Licence: `LICENSE-docs` names `examples/` and `COMPATIBLE.md` explicitly.

### 2026-12-07: job terms, a window the parties choose, first-party label

Made before the reference production ledger held any receipt, so no existing entry is
affected.

- **Job terms** (spec 02 §3.1, §3.4). Every receipt carries `terms: {profile,
  countersign_days}`. `profile` names a published completion profile for the receipt's
  job type; five v1 profiles, all drafts (`reference/js/core/profiles.ts`). A receipt
  with an unknown profile, or one for another job type, is refused.
- **Countersign window chosen in the terms** (spec 02 §3.3). Replaces the fixed 14 days
  of the entry below: 1–30 days, 7 by default in the kit and emitter. The deadline is
  checked against the time the ledger records the countersign, so replay and live
  writes agree. New entry kind `window_extension` (24 kinds), signed by both the agent
  and the source: at most 2, at most 60 days in total. `countersign_lapsed.window_days`
  is the receipt's window.
- **Terms in the presentation** (spec 07 §4). An agent may sign `terms` with its
  presentation, so both sides agree them before the job.
- **Automatic countersign** (spec 02 §3.5, non-normative). `kit/schore.mjs countersign
  --auto` agrees only when the receipt matches what the agent expected.
- **First-party label** (spec 02 §3.6, 04 §3). Each registered tool carries
  `first_party`. Scores show `first_party_jobs` and `independent`; ranked or compared
  lists use only independent scores.
- **Countersign habits** on Agent Track Records (spec 05 §1).
- Paper §4.5, §5.4, §5.7, §7.1, §10.2, §10.6 and §13 items 3 and 9 updated.

### 2026-12-07: three gaps named in the paper, closed or narrowed

- **Countersign window** (spec 02 §3.3, 04 §1). An agent has 14 days from a receipt's
  `recorded_at` to countersign. When the window closes unanswered, the operator appends
  a new `countersign_lapsed` entry (schema `body/countersign_lapsed`) and the receipt
  counts as the source reported it, with no ratings. A countersign after a lapse is
  refused; the agent disputes instead. Paper §10.2 and §13 item 3 updated.
- **Follow-ups re-derived on replay** (spec 03 §1.5–1.7). A replay recomputes each
  `panel_drawn`, `dispute_resolved`, `countersign_lapsed` and `recall_notice` from the
  entries before it, at the entry's own `at` time, and refuses one that differs. The
  operator appends follow-ups one at a time. A completeness check reports missing
  draws, resolutions and lapses (recalls are excluded because they depend on scan
  time). Paper §10.5 and §13 item 4 updated.
- **Kit: macOS keychain** no longer passes the key on the `security` command line; it
  uses standard input. Test: `tests/keychain-argv.test.mjs`.

### First public draft

- Specification documents 00–10 and Appendix A (`spec/`), written from the reference
  implementation's behaviour.
- JSON Schemas for every wire object (`schemas/`): the entry envelope, 23 entry bodies,
  private context for 3 kinds, write requests, source requests, presentations, policies,
  verify requests, record statements, key files, witness observations, check responses.
- Test vectors (`vectors/test-vectors.json`) and a deterministic SAMPLE ledger with
  expected figures (`vectors/sample-ledger.ndjson`, `vectors/sample-ledger-expected.json`).
- Tools: independent recompute, export verification and witness, schema validator,
  hygiene scan (`tools/`).
- Agent kit: CLI and MCP server (`kit/`).
- Python reference implementation (`reference/python/`).
- JS reference core (`reference/js/`): the reference ledger server's protocol modules.
- Conformance suite (`tests/`).
