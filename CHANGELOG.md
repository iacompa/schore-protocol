# Changelog

All notable changes to the Schore Protocol specification, schemas, vectors and tools.

## v1.0-draft — unreleased

First public draft.

- Specification documents 00–10 and Appendix A (`spec/`), written from the reference
  implementation's behaviour.
- JSON Schemas for every wire object (`schemas/`): the entry envelope, 22 entry bodies,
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
