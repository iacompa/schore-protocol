# Schore Protocol v1.0-draft

Status: **draft**. Rules can still change; every change is listed in `../CHANGELOG.md`.
Licence: CC BY 4.0 (`../LICENSE-docs`).

| Doc | Title |
|---|---|
| [00](00-overview.md) | Overview: conventions, terms, roles |
| [01](01-identity-and-keys.md) | Identity and keys |
| [02](02-receipts-and-entries.md) | Receipts and entries |
| [03](03-ledger-and-integrity.md) | Ledger and integrity |
| [04](04-scoring.md) | Scoring (formula v1 and v2; draft v3) |
| [05](05-track-records.md) | Agent Track Records |
| [06](06-disputes-corrections-recalls.md) | Disputes, corrections and recalls |
| [07](07-read-api.md) | Read API and writes |
| [08](08-conformance.md) | Conformance |
| [09](09-security-and-privacy-considerations.md) | Security and privacy considerations |
| [10](10-governance-and-versioning.md) | Governance and versioning |
| [11](11-kit-behaviour.md) | Kit behaviour: notes, suggestions and private records |
| [12](12-connections-and-private-workspace.md) | Source connection and the private workspace (draft) |
| [A](appendix-a-not-in-v1.md) | Not in v1 |

Sections marked **(draft)** inside a document (for example receipt version 3 and chains of
work, claims, engagements, formula v3, and all of document 12) are defined and checked by the reference
implementation but not in use on any production ledger; formula v3 is not switched on
anywhere.

Known connection recipes (how evidence from one tool can be accepted) are data, not
protocol: `../recipes/README.md`.

Wire-object schemas: `../schemas/`. SAMPLE examples: [`examples/`](examples/README.md).
Test vectors: `../vectors/`.

Where this text, the schemas and the vectors disagree, the vectors decide (00 §1) and
the text is corrected.
