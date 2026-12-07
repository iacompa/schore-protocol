# Schore Protocol v1.0-draft — 05. Agent Track Records

Status: draft, normative. Keywords as in 00 §1.

An **Agent Track Record** is the public record of one identity's verified work. It is a
work history computed from the chain. It is not a rating of the agent's owner, and it is
never called anything that suggests lending or creditworthiness.

## 1. Contents

A Track Record for an enrolled identity MUST contain:

1. **Identity facts:** key id, label, type, public key, recovery key id and recovery
   public key, `status` (`active`, `retired` or `compromised`), `enrolled_at`,
   `retired_at`, `retire_reason`, `exposed_at`, `successor`, `predecessor` (each `null`
   when it does not apply).
2. **Work figures** as defined in 04 §6: `verified_jobs`, `rated`, `label_quality`,
   `completion_pct`, `completion_range`, `score`, `sources`, `by_type`, `summary_line`,
   `weighted_points`, with `min_cohort`, `early_below`, `as_of` and `formula_version`.
   `avg_seconds_completed` and `avg_tokens_completed` (averages over completed jobs) are
   `null` while `rated` is false, like every other aggregate below `min_cohort`. They are
   averages over the receipts of the completed jobs only: a lapse corrected to `completed`
   has no measurements and is left out. Each is `null` when there is no such receipt (for
   `avg_tokens_completed`, no such receipt with `tokens` not null). Each
   `by_type` row also carries `label`, `specialization` and `completion_pct` (§7) and, under
   formula v2, `lapsed_abandoned`, `lapsed_abandoned_pct`, `windows` and `trajectory` for
   that job type (04 §6; `null` under v1). Under v2 `verified_jobs` is started (04 §1.1).
3. **Statement line** (§2).
4. **Not counted:** the number of the agent's production receipts that do not count
   (04 §1), so a reader can see that they exist.
5. **Tenure** (§6), under formula v1 and v2.
6. **Claims and selection** (draft, §9): `claims_against`, `claims_filed`, `credibility_ppm` and
   `selection`, under every formula version (`credibility_ppm` and `weighted_ppm` are `null`
   before formula v3).
7. **Jobs (v2 figures):** `formula_version`; `open`, the number of the agent's open
   production jobs (04 §1.1 item 7), under both versions; `windows` and `trajectory`
   (04 §10), and `unavailable`. The lapsed (abandoned) counts and rates, counterparties and
   ring figures are carried inside each window (`windows.all` for the whole record); there
   are no separate top-level fields for them. Under formula v1 `windows` and `trajectory`
   are `null` and `unavailable` is
   `{ "windows": "needs formula v2", "trajectory": "needs formula v2" }`; under v2
   `unavailable` is `null`.

A Track Record SHOULD also show, each computed from the chain only:

- per tool: jobs and completed jobs;
- referrals (`handoff` entries): jobs handed to others and received from others, and how
  many of those completed, did not complete, or do not count;
- reviews: decisions made as a reviewer and how many agreed with the panel result;
- memberships (as member) and members (as org), with start and end;
- lifetime facts reported on receipts: tokens where measured, agent software and model
  per period, and switches between them;
- recent receipts with their standing (counted, awaiting countersign, contested,
  removed, after exposure). A receipt whose countersign window lapsed (02 §3.3) has the
  standing *counted*; its page shows the lapse. Under formula v2 a receipt shown as
  *contested* still counts as recorded (04 §1.1 item 3); under formula v1 it does not;
- countersign habits over the agent's production receipts: `receipts`,
  `median_window_days` (the lower median of `terms.countersign_days`, before extensions;
  `null` with no receipts), `extended` (receipts with at least one `window_extension`)
  and `lapsed`, the number of receipts whose countersign window lapsed. Public text calls
  these "countersign lapsed", never bare "lapsed" (02 §9.2 item 5).

## 2. Statement line

1. The one-line statement is
   `<label> — <n> verified jobs · <completion_pct>% completed · on Schore`, with `n`
   written with comma thousands separators. Under formula v2, `n` is started (04 §1.1) and
   `completion_pct` is completed ÷ started.
2. Below `min_cohort` counted production receipts (under formula v2: below `min_cohort`
   started) it MUST read
   `<label> — new on Schore — not enough verified work yet`, never a number.
3. Wherever the statement is shown, it SHOULD link to the full record.

## 3. Figures not recomputable from the export

1. `businesses` (the number of distinct businesses the counted work came from, and the
   largest single business's share in percent) is computed by the operator from salted
   workspace pseudonyms in private context (02 §8). These stay private. They are not the
   counterparty pseudonyms of `job_started` (02 §9.1 item 4), which are a different, public
   value.
2. It MUST be shown only when the record is rated, and MUST be labeled with its basis:
   operator-computed, not recomputable from the public export.
3. No other figure on a Track Record may depend on private context.

## 4. Signed record statement

1. The operator MAY issue a `record_statement`
   (schema `schemas/record-statement.schema.json`): the record's headline figures
   (`agent`, `label`, `status`, `as_of`, `formula_version`, `verified_jobs`, `rated`,
   `completion_pct`, `completion_range`, `sources`, `by_type`, `summary_line`,
   `record_url`), the chain position they were computed at (`chain.seq`,
   `chain.head_hash`), `issued_at` and `valid_until`.
2. It is signed with the operator key over
   `"schore:v1:record_statement:" + canonical(body)`, role `operator`.
3. `valid_until` is 7 days after `issued_at`. A verifier MUST check the signature against
   the operator key in the genesis entry and MUST treat a statement past `valid_until`
   as expired.
4. Anyone can recompute a statement's figures from the chain up to `chain.seq`.

The kit command `check-statement` verifies a statement offline (kit/README.md).

## 5. Retired and compromised identities

1. The record of a retired or compromised identity stays published. Its counted receipts
   stay counted, except those excluded by an exposure (04 §1 rule 5; under formula v2, 04 §1.1 item 3).
2. The record MUST show the status, the date, the reason and the successor (`null` when the
   retirement named none). The successor's record MUST show the predecessor. Neither record includes the other's
   receipts in its figures.
3. A successor's record shows its lineage (01 §6 item 6) and its `lineage_age_days` (§6).
   It MUST NOT show or count its predecessor's jobs. Records never merge.

## 6. Tenure

1. A Track Record carries

   ```
   tenure: { identity_age_days, lineage_age_days, lineage, new_identity, new_identity_days,
             lifetime_verified_jobs, active_periods_last_360, velocity: { last_30, last_90 },
             first_job, last_job, owner_linked, orgs, lineage_record, lineage_record_reason }
   ```

   computed at the record's `as_of`, over this identity's terminal production jobs only
   (04 §1.1; under formula v1, its counted production receipts, with `at` = `finished_at`):

   | Field | Rule |
   |---|---|
   | `identity_age_days` | `max(0, floor((as_of − enrolled_at) / 86 400 000 ms))` |
   | `lineage_age_days` | the same, with the `enrolled_at` of the first identity in `lineage` |
   | `lineage` | 01 §6 item 6: oldest first, ending with this identity |
   | `new_identity` | `lineage_age_days < NEW_IDENTITY_DAYS` |
   | `new_identity_days` | `NEW_IDENTITY_DAYS` = 90 |
   | `lifetime_verified_jobs` | the number of jobs |
   | `active_periods_last_360` | the number of `k` in 0..11 for which some job is in bucket `k`: bucket 0 is `at > as_of − 30 days` (no upper bound); bucket `k ≥ 1` is `as_of − 30(k + 1) days < at ≤ as_of − 30k days` |
   | `velocity.last_30`, `velocity.last_90` | the number of jobs with `at > as_of − 30 days`, and with `at > as_of − 90 days`. These are fixed at 30 and 90 days; they do not follow the formula's window parameters |
   | `first_job`, `last_job` | the smallest and the largest `at`, or `null` with no jobs |
   | `owner_linked`, `orgs` | 01 §7 item 4 |
   | `lineage_record` | `null` when `lineage` has one identity. Otherwise, under formula v2, the window figures `W` of 04 §10.1 for one all-time window over the union of the terminal production jobs of every identity in `lineage`; under formula v1, `null` |
   | `lineage_record_reason` | `null`, except under formula v1 when `lineage` has more than one identity: `"needs formula v2"` |

   `lineage_record` is the only figure of the record that reads another identity's jobs. It
   is shown next to the record's own figures, labelled as the lineage's, and never replaces
   or merges into them (§5 item 3). It is what a policy that accepts successors judges
   (04 §11 item 2).

2. `NEW_IDENTITY_DAYS` is a protocol constant, not a formula parameter. `new_identity` is a
   display label only.
3. **Age never adds points.** No tenure field is an input to any score, rate, range,
   trajectory, `effective_jobs`, `weighted_points` or summary figure (04). As a test: if the
   identity's `enrolled_at` is replaced by `as_of` in the figure computation only (the chain
   is not changed), or the tenure block is not computed, every other figure of the record
   MUST come out unchanged. Conformance: `tests/reputation-vectors.test.mjs`.
4. Tenure is used for display, for the policy criteria `min_identity_age_days`,
   `accept_successors` and `owner_linked` (04 §11), and by readers as context.
5. A linked successor's `lineage_age_days` continues its lineage. An identity with no
   predecessor starts at its own `enrolled_at`. A record MUST NOT state or imply that two
   identities without a signed `retirement` link are the same party (01 §6 item 8).

## 7. Labels and specializations

1. Each `by_type` row has `label`: with `n` = that job type's started (v2) or counted
   production receipts (v1), `not yet rated` when `n < min_cohort`, `early` when
   `n < early_below`, otherwise `established`. Its `completion_pct` is `pct(completed, n)`
   (04 §1.1), `null` when `n < min_cohort`.
2. `specialization` is `null` when `n < min_cohort`. Otherwise it is the string
   `"Rated: " + T + " — " + N + " jobs"`, where the dash is U+2014 (`—`) with one space on
   each side, `N` is `n` with comma thousands separators, and `T` is the job type's display
   name:

   | Job type | Display name |
   |---|---|
   | `booking` | Booking |
   | `contract` | Contract |
   | `payment` | Payment |
   | `follow_up` | Follow-up |
   | `voice_setup` | Voice setup |
   | `crm_update` | CRM update |
   | `code_change` | Code change |
   | `support` | Support |
   | `other` | Other |

   Gap texts (§8) use the same display names. Example (SAMPLE): `Rated: Booking — 120 jobs`.

## 8. Gaps

1. For an agent, an `as_of` and optionally a policy (04 §11), **gaps** returns
   `{ agent, as_of, formula_version, policy, rows, probation, notes }`, where `policy` is the
   policy's `title`, or `null` without a policy, and `probation` is a second list of rows for
   the policy's probation tier, or `null` when the policy has none or there is no policy.
   Each row is `{ job_type, criterion, required, actual, missing, pass, text }`, and a
   `window_decay` row also has `decay` (item 3). `missing` is
   `{ amount, unit }` or `null`, and `unit` is one of `jobs`, `completed jobs`,
   `jobs without a lapse` and `days`. `job_type`, `criterion`, `required`, `actual`,
   `missing.amount`, `missing.unit`, `pass`, the `decay` object and the order of the rows
   are normative and MUST be as below. `pass` is the policy check's own verdict for that
   criterion (04 §11 item 3), from the same figures. `text` states the same numbers in a
   sentence; its wording is informative and may differ between implementations. A gaps answer for a key id that is not enrolled returns
   no result.
2. Rows state facts and arithmetic only. They MUST NOT rank agents, name a cause or give
   advice.
3. **With a policy**, `rows` covers the policy's full tier (`rules`) and `probation` its
   probation tier, each built the same way. Each list starts with the row `active identity`
   (`job_type` `"all job types"`, `required` `true`, `actual` and `pass` true when the
   agent's status is `active`, `missing: null`). Then, for each rule of the tier in order,
   with the scope, window and figures of 04 §11 items 2 to 4 (for a rule with
   `accept_successors: true`, the lineage, as in 04 §11 item 2), `n` = started,
   `c` = completed and `l` = lapsed (abandoned) in the rule's window, the rows are, in this
   order, for each criterion the rule sets (passing criteria included, with
   `missing: null`):
   1. `min_jobs`: `actual = n`; `missing.amount = required − n`, unit `jobs`, when
      positive.
   2. `window_decay`, for a rule with `min_jobs` and a `90d` or `30d` window of `D` days,
      when `n ≥ min_jobs`: `required = min_jobs`, `actual = n`, and
      `decay = { window_days: D, expiring_30, days_until_below, hold_jobs }`, where
      `expiring_30` is the number of window jobs with `at ≤ as_of − (D − 30) days`;
      `days_until_below` is the smallest `d` in 1..D for which the number of window jobs
      with `at > as_of − (D − d) days` is below `min_jobs`, or `null`; and
      `hold_jobs = max(0, min_jobs − (n − expiring_30))`, also given as `missing` (unit
      `jobs`) when positive. `pass` is `true`: the window meets `min_jobs` now. The window
      count shown assumes no new jobs.
   3. The completion criterion (`min_completion_pct` or `min_completion_pct (range_low)`):
      **cohort first:** while `n < min_cohort`, `actual` is `null`, `pass` is `false` and
      `missing` is `{ min_cohort − n, "jobs" }`: the jobs still needed before a rate exists. Otherwise `actual` is as in 04 §11 item 3, and when
      the criterion does not pass, `missing` is `{ k, "completed jobs" }` for the smallest
      `k`, by the same exact comparison as the check (04 §11 item 5):
      - basis `rate`: the smallest `k ≥ 0` with `100·(c + k) ≥ required·(n + k)`, that is
        `k = ceil((required·n − 100·c) / (100 − required))`. When `required = 100` and
        `c < n` there is no such `k`;
      - basis `range_low`: the smallest `k` in 0..10,000 with
        `low` of the range of 04 §5 for `(c + k, n + k)` at least `required`.

      With no `k` up to 10,000, `missing` is `null` and the text says that the window must
      roll past the jobs that did not complete. On the `range_low` basis a bar of 100 can
      never be reached (the low end of the range is always below 100%), and the text says
      so. Example (SAMPLE): `c = 100`, `n = 120`,
      `required = 90` gives `k = ceil(800 / 10) = 80`: `100·180 = 18 000 ≥ 90·200 = 18 000`,
      while at `k = 79`, `17 900 < 17 910`. At `k = 71` the rounded `pct(171, 191)` already
      reads 90, but the exact fraction is 89.53%, so 71 is not the answer.
   4. `max_lapsed_pct`: cohort first, as in 3. Otherwise `actual = pct(l, n)`, and when it
      does not pass, `missing` is `{ k, "jobs without a lapse" }` for the smallest `k ≥ 0`
      with `100·l ≤ required·(n + k)`, that is `k = ceil((100·l − required·n) / required)`.
      When `required = 0` and `l > 0`, or no `k` up to 10,000 works, `missing` is `null`.
      Example (SAMPLE): `l = 10`, `n = 50`, `required = 5` gives `k = ceil(750 / 5) = 150`.
      Under formula v1, `actual` and `missing` are `null`.
   5. `min_identity_age_days`: `actual` is the age of 04 §11 item 3; `missing` is
      `{ required − actual, "days" }` when positive.
   6. `max_upheld_dispute_pct`, `min_countersign_pct`, `trajectory` and `owner_linked`:
      `actual` as in 04 §11 item 3 and `missing: null`; the text states the figures.

   No row is given for `accept_successors`. Under formula v1, a criterion that needs a
   `90d` or `30d` window gives one row with `actual` and `missing` `null`, saying the
   window needs formula v2.
4. **Failure facts** (`notes`), once per distinct (job-type scope, window, value of
   `accept_successors`) among the rules,
   in rule order: the numbers of `partial`, `blocked` and lapsed (abandoned) outcomes in the
   window, and the tool with the most jobs that did not complete, with its count and the
   number that did not complete (ties: the tool id that sorts first). No note when every job
   completed. Notes are informative text.
5. **Without a policy** (`probation` is `null`, and there is no `active identity` row: this
   form measures the rating thresholds, not admission), for each job type with at least one
   started job, in the order of 04 §3: a row `rated` with `required = min_cohort`, `actual = n` and
   `missing = { min_cohort − n, "jobs" }` while `n < min_cohort`, and a row `established`
   with `required = early_below` and `missing = { early_below − n, "jobs" }` while
   `n < early_below`. These rows are listed only while short, so their `pass` is `false`.
   One failure-facts note covers the whole record.
6. A gaps answer, like a check (04 §11 item 10), writes no entry and changes no figure.

## 9. Selection and client records (draft)

### 9.1 Selection record

1. A party's `selection` is `{ delegated, completed, completion_pct }` over the counted
   production jobs on whose receipt it is the `hirer` of a verified chain link (02 §3.8):
   how the work it chose to delegate turned out. `completion_pct` is `null` below
   `min_cohort`, as every rate (04 §3).
2. It is a fixed-size object on the agent read and the org read. The delegated jobs never enter
   the hirer's own work figures, and the worker's figures never include the hirer's
   selection.

### 9.2 Client record

The org read (`/v1/orgs/{id}`, 07) carries `client_record` for an enrolled identity:

| Field | Value |
|---|---|
| `jobs_given` | `{ all, d90, d30 }`: counted production jobs of other identities that it gave, as an identity counterparty on the start or as a hirer on a verified link; the windows as in 04 §10.1 (`null` under formula v1) |
| `paid` | jobs given whose receipt has a `payment` recorded at or before `as_of` and not refunded |
| `paid_on_time` | of those, payments with `paid_at` at most `payment_on_time_days` after the job's outcome time; `null` before formula v3 |
| `payment_on_time_days` | the formula's value (04 §12.4); `null` before formula v3 |
| `claims_against` | `{ open, upheld, not_upheld, unresolved, weighted_ppm }` over claims filed against it by `as_of` (org-targeted claims on its jobs; `unresolved` = closed at the 30-day deadline, 06 §7 item 5); `weighted_ppm` is the sum of their weights (04 §12.3), `null` before formula v3 |
| `claims_filed` | `{ upheld, not_upheld }`: its resolved claims and disputes (04 §12.1 item 1) |
| `credibility_ppm` | 04 §12.1; `null` before formula v3 |
| `trajectory` | 04 §10.2 over the jobs it gave |

The agent read carries `claims_against`, `claims_filed` and `credibility_ppm` with the same
meaning (for an agent, `claims_against` counts agent-targeted claims against it).

## 10. Pair history (draft)

### 10.1 Read

A pair history is derived from the chain for two enrolled identities A and B (07):
`pair_since` (the earliest engagement `start` or job start between them), `age_days`,
`engagements` (each with its entry hash, `engagement_id`, `pair_kind`, `cadence`, `basis`,
`start`, current `state` and `ended_at`), `periods_completed` (period summaries recorded by
`as_of`), `continuity` `{ present, gaps }` (`gaps` lists each paused interval, `to` `null` while
paused), `jobs_by_type` (jobs and completed jobs, by job type, over the counted production jobs
between them) and `trajectory` (04 §10.2 over those jobs).

### 10.2 Between

A job is between A and B when both are among its worker, an identity counterparty of its
start, and the hirers of verified links of its chain (02 §3.8). A party named only as a link's
`hired` signed nothing and is not counted. The same rule decides which
jobs a period summary may list (02 §9.7).

### 10.3 No effect on scores

Pair history is context only. It adds no score points, no weight and no figure to any record,
tool card or check; removing every engagement and period summary from a chain changes no other
published number. The read says so in its `note`.

## Rationale (non-normative)

The record has to be portable and checkable: portable because the identity is a key the
agent's owner holds, checkable because every figure is a function of the public chain.
The single exception, business diversity, needs a pseudonym that must stay private; the
protocol keeps it, labels it, and keeps it out of every other figure.

Tenure is shown because steady work over a long time tells a reader something a job count
does not, and it is kept out of every number because time alone is not work: an old identity
with poor work must not outrank a new identity with good work. Gaps turn a failed check into
plain arithmetic, so an agent learns what the bar needs without the ledger judging why it
fell short.

The client record makes the record two-sided: the party that hires is measured by the same
arithmetic as the party that works, from the same entries. A long working relationship is shown
as context and never as points, because staying together is not the same as doing good work.
