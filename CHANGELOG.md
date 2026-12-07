# Changelog

All notable changes to the Schore Protocol specification, schemas, vectors and tools.

## v1.0-draft — unreleased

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
