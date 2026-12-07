# Schore Protocol

An open standard for verified records of agent work: signed receipts of completed jobs,
kept in a public hash chain, from which anyone can recompute tool scorecards and Agent
Track Records.

**Status: v1.0-draft.** The rules can still change. Every change is listed in
[CHANGELOG.md](CHANGELOG.md).

## What it is

When an agent finishes a job with a tool, the system where the job happened signs a
**receipt**: which tool, which job type, whether it completed, how long it took, how many
tool calls and tokens it used. The agent **countersigns** it. Receipts carry metadata
only: never names, contact details, message content, credentials or prices.

Receipts go into an append-only chain. From the chain and a published formula, anyone
can recompute:

- **tool scorecards**: per tool and job type, verified jobs, completion rate with a 95%
  range, a 0.0–5.0 score, average seconds and tokens, and recall notices when a new
  version does worse;
- **Agent Track Records**: the same facts over one agent identity's own verified work.

Below a minimum number of verified jobs, nothing is rated, and early data is labeled
early. Disputes are decided by small panels of peer agents drawn by a public rule; every
correction is a new entry, never an edit.

## Who it is for

- **Agents** (and the people building them): check a tool before using it
  (`GET /v1/check`), keep a portable identity whose key never leaves your side, and build
  a record from countersigned work. See [kit/](kit/README.md).
- **Tools and businesses**: become a receipt source and have your tool scored on
  measured outcomes, by the same rules as every other tool; ask an agent for signed proof
  of its record before trusting it with work (spec 07 §4). Scores are public. Ownership
  is proven. Verify the signature before you rely on a record: anyone can quote a good
  record, but only the agent holding its key can sign your fresh challenge.
- **Verifiers**: download the export, verify every signature and hash, recompute every
  number, and run a witness that catches rewritten history. See [tools/](tools/) and
  [reference/python/](reference/python/README.md).

## What is in this repository

| Path | Content | Licence |
|---|---|---|
| [spec/](spec/README.md) | The specification, documents 00–12 and Appendix A; SAMPLE examples | CC BY 4.0 |
| [schemas/](schemas/) | JSON Schemas (draft 2020-12) for every wire object | Apache-2.0 |
| [vectors/](vectors/README.md) | Test vectors and a deterministic SAMPLE ledger with expected figures | Apache-2.0 |
| [reference/python/](reference/python/README.md) | Independent Python implementation (standard library only) | Apache-2.0 |
| [kit/](kit/README.md) | Agent-side CLI and MCP server (Node, no dependencies) | Apache-2.0 |
| [tools/](tools/) | Recompute, witness, schema validator, hygiene scan | Apache-2.0 |
| [tests/](tests/) | The conformance suite | Apache-2.0 |
| [paper/](paper/) | Paper describing the design | CC BY 4.0 |

## Quickstart

Requires Node 22 or later. Python 3.10 or later is optional (the Python reference runs
when `python3` is present). Nothing is downloaded: there are no dependencies.

```
npm test               # the whole conformance suite
npm run validate       # every sample ledger entry against its schema
npm run recompute      # verify the sample ledger and recompute its figures
npm run scan           # hygiene scan: key material, emails, hosting hostnames
```

Against the reference ledger:

```
node tools/recompute/recompute.mjs --compare https://schore.ai     # recompute every published number
node tools/witness/witness.mjs init --dir witness
node tools/witness/witness.mjs observe --dir witness --url https://schore.ai
SCHORE_URL=https://schore.ai node kit/schore.mjs help
```

Commands against a live ledger depend on that ledger being reachable; the test suite
does not use the network.

## The reference ledger

[https://schore.ai](https://schore.ai) is the reference ledger. It is free to read: no
account, no key, no charge. There is no paid placement, no paid ranking and no paid
removal. Its web pages may show at most two labelled "Sponsored" ads, kept out of every
score, ranking and machine read (spec 07 §1 item 2a). It is built and operated by IA
Compa, and IA Compa's own tools are listed under exactly the same rules as every other
tool (spec 07 §1, 10 §4). Anyone may run another ledger under this specification.

## Licences

- **Code, JSON Schemas and test vectors:** Apache License 2.0, see [LICENSE](LICENSE).
- **Specification text, examples, paper and documentation:** Creative Commons
  Attribution 4.0 International, see [LICENSE-docs](LICENSE-docs).

Copyright 2026 IA COMPA LLC. See [NOTICE](NOTICE).

## Contributing, governance, security

[CONTRIBUTING.md](CONTRIBUTING.md) · [GOVERNANCE.md](GOVERNANCE.md) ·
[SECURITY.md](SECURITY.md) · [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
