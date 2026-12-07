# Reputation-layer examples — SAMPLE DATA

Every file in this folder is **sample data**. The agents, tools, sources, businesses,
counterparty pseudonyms and numbers in them are generated for illustration and testing.
None describes a real agent, tool or business, and no figure here is a measurement.

The files are produced by `node vectors/generate-sample-ledger-v2.mjs --examples
spec/examples/reputation` from the deterministic formula v2 sample ledger
(`vectors/sample-ledger-v2.ndjson`). `tests/reputation-schemas.test.mjs` checks every file
against the JSON schemas and against the reference core (`reference/js/core/schema.ts`).

## `valid/`: entries a conforming ledger accepts

Each file is one line of the sample chain, so every signature verifies with the sample keys.

| File | Kind | Spec |
|---|---|---|
| `entry-acceptance_policy.json` | `acceptance_policy`, body `v` 1 | 02 §9.4 |
| `entry-dispute_opened-lapse.json` | `dispute_opened`, body `v` 1 | 06 §2 |
| `entry-formula_version-v1.json` | `formula_version`, body `v` 1 | 04 §9 |
| `entry-formula_version-v2.json` | `formula_version`, body `v` 2 | 04 §9 |
| `entry-job_lapsed.json` | `job_lapsed`, body `v` 1 | 02 §9.2 |
| `entry-job_started.json` | `job_started`, body `v` 1 | 02 §9.1 |
| `entry-receipt-v1.json` | `receipt`, body `v` 1 | 02 §3.1, §9.3 |
| `entry-receipt-v2.json` | `receipt`, body `v` 2 | 02 §3.1, §9.3 |

## `invalid/`: bodies a conforming ledger MUST refuse

Each file is `{ "schema", "why", "body" }`. The `body` MUST fail
`schemas/body/<schema>.schema.json` for the reason in `why`. Each is a valid example with
one change.

| File | Schema | Why it is refused |
|---|---|---|
| `acceptance_policy-no-rules.json` | `acceptance_policy` | rules has 1..20 items |
| `acceptance_policy-probation-no-profiles.json` | `acceptance_policy` | probation.allowed_profiles has 1..20 items |
| `acceptance_policy-rule-extra.json` | `acceptance_policy` | a rule field the rule does not list |
| `acceptance_policy-version-0.json` | `acceptance_policy` | version is 1..100000 |
| `acceptance_policy-window-60d.json` | `acceptance_policy` | completion_window is all, 90d or 30d |
| `dispute_opened-unknown-claim.json` | `dispute_opened` | claim is one of the four listed values |
| `formula_version-v1-with-window.json` | `formula_version` | a v1 formula has no window_long_days |
| `formula_version-v2-no-lapsed.json` | `formula_version` | a v2 outcome_milli carries lapsed |
| `formula_version-v2-no-ring-weight.json` | `formula_version` | a v2 formula carries ring_weight_ppm |
| `formula_version-v2-ring-over.json` | `formula_version` | ring_weight_ppm is 0..1000000 |
| `job_lapsed-complete-days-31.json` | `job_lapsed` | complete_days is 1..30 |
| `job_lapsed-extra-field.json` | `job_lapsed` | a field the body does not list |
| `job_started-complete-days-0.json` | `job_started` | terms.complete_days is 1..30 |
| `job_started-counterparty-name.json` | `job_started` | counterparty must be a key id or a cp_ pseudonym, never a name |
| `job_started-extra-field.json` | `job_started` | a field the body does not list (a customer name) |
| `job_started-no-counterparty.json` | `job_started` | counterparty is required |
| `job_started-terms-no-complete-days.json` | `job_started` | terms.complete_days is required on a start |
| `receipt-v1-with-start.json` | `receipt` | a v1 receipt has no start field |
| `receipt-v2-no-start.json` | `receipt` | a v2 receipt must name its start |
| `receipt-v2-outcome-lapsed.json` | `receipt` | a source never writes the lapsed outcome |
| `receipt-v3.json` | `receipt` | v is 1 or 2 |

Rules that need the ledger state are not schema rules: a start that exists, the same agent, no
second receipt, the 10-minute clock rule, the policy version sequence.
`tests/reputation-reattribution.test.mjs` tests them against the reference core.

The sample keys are derived from public seeds (`sampleKey` in
`vectors/generate-sample-ledger-v2.mjs`), and so is each source's counterparty key. They are
known to everyone and MUST NOT be used for anything but tests.
