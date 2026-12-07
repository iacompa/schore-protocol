# Examples — SAMPLE DATA

Every file in this folder is **sample data**. The agents, tools, sources, businesses,
notes and numbers in them are generated for illustration and testing. None describes a
real agent, tool or business, and no figure here is a measurement.

The files are produced by `node vectors/generate-sample-ledger.mjs --examples
vectors/sample-ledger-expected.json spec/examples` from the deterministic sample ledger
(`vectors/sample-ledger.ndjson`), so they are real, verifiable objects: every signature
verifies with the sample keys, and every entry is a line of the sample chain.

| Files | Object | Schema |
|---|---|---|
| `entry-<kind>.json` (23) | one entry of each kind | `schemas/entry.schema.json` |
| `write-request-receipt.json`, `write-request-countersign.json` | write requests with private context | `schemas/write-request.schema.json` |
| `source-request.json` | a pre-signed source registration | `schemas/source-request.schema.json` |
| `presentation.json`, `verify-request.json` | proof before the job | `schemas/presentation.schema.json`, `schemas/verify-request.schema.json` |
| `record-statement.json` | an operator-signed record statement | `schemas/record-statement.schema.json` |
| `witness-observation.json` | a witness observation | `schemas/witness-observation.schema.json` |
| `check-response-*.json` (3) | check responses: rated, not yet rated, unknown tool | `schemas/check-response.schema.json` |

The sample genesis entry says `"environment": "local-dev"`: a reader labels every figure
from such a chain as test data (03 §2.2). URLs in the examples use the reference ledger's
address as a placeholder; they do not resolve to these sample objects.

The sample keys are derived from public seeds (`sampleKey` in
`vectors/generate-sample-ledger.mjs`). They are known to everyone and MUST NOT be used
for anything but tests.
