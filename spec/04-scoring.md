# Schore Protocol v1.0-draft — 04. Scoring (formula v1 and v2)

Status: draft, normative for formula versions 1 and 2. Formula v3 (§12) is a draft body
version: specified and checked by the reference implementations, used by no running ledger.
Keywords as in 00 §1.

Which rules apply is decided by the `v` of the latest `formula_version` body (§9). Rules
marked **(v2)** apply only under a `"v": 2` formula. Under a `"v": 1` formula every figure is
computed exactly as before formula v2 existed (§1.1 item 8), the figures marked (v2) are
`null`, and a v1 ledger's published numbers do not change.

Every published number on a tool card, a check response or an Agent Track Record MUST be
computed exactly as written here, from the export and the formula entry it contains. Two
conforming implementations produce identical numbers; if they do not, this document is
wrong and is corrected as a new formula version (10 §3).

Parameters (`outcome_milli`, weights, `decay_table_ppm`, `min_cohort`, …) come from the
latest `formula_version` entry in chain order, not from this page (§9). **Chain order**
is `seq` order; "latest" means highest `seq`.

All arithmetic is on integers. Divisions are one of:

- `round_half_up(a, b)` for a ≥ 0, b > 0: `floor((2·a + b) / (2·b))`
- `floor(a / b)`, and `ceil(a / b) = floor((a + b − 1) / b)`, for a ≥ 0, b > 0
- `pct(a, n) = round_half_up(100·a, n)` for a ≥ 0, n > 0: a whole percent, used for
  display. A pass test never compares a `pct()` value with a bar; it compares the exact
  fraction (§11 item 5)

No floating point is used, so no result depends on a language's `pow` or `sqrt`.
Implementations MUST use 64-bit-safe or arbitrary-precision integers: sums exceed 2^53
on large cohorts.

## 1. Which receipts count

A receipt **counts** when all of these hold:

1. It has a countersign (by the agent named on it; 02 §5 allows no other), or its
   countersign window lapsed (02 §3.3).
2. Its latest dispute, if any, is resolved.
3. That resolution is not `remove`.
4. The countersign, if any, agreed (`agree: true`), or the receipt has a resolved dispute. A
   disagreeing countersign makes the receipt *contested*; it counts only once a panel
   has ruled.
5. The agent's key was not exposed before the job finished: if one or more `exposure`
   entries name the agent's key id, let `E` be the earliest `exposed_at`; receipts with
   `finished_at ≥ E` do not count. A version 2 receipt is judged at the time its start was
   recorded instead (§1.1 item 3), under either formula version.
6. (draft) It was not recorded, its job did not finish, and its job's on-ledger start (a
   `job_started` entry, version 2 and 3 receipts) was not recorded, while its source was flagged
   by a failed spot audit (12 §4 item 5): a receipt whose recorded time, `finished_at` or start's
   recorded time falls in one of the source's flagged periods never counts, under either formula version, even after the flag clears or a dispute on the
   receipt resolves. Its job is **not counted** (§1.1 item 3), never open. This holds in every
   place that uses counted receipts: the figures, rating labels, reviewer eligibility and
   depth, the recall scan and the Ledger Test views.

**Disputes and appeals.** A receipt's disputes are taken in chain order and only the
latest matters. A dispute is resolved by its latest `dispute_resolved` entry. An `appeal`
reopens it: until a round-2 `dispute_resolved` follows, the dispute is not resolved, the
receipt does not count, and its outcome is the one in the receipt body.

**Results.** `uphold`: the receipt stands as signed and counts, even if the agent
disagreed. `correct`: it counts with `corrected_outcome` in place of the signed outcome.
`remove`: it does not count.

The **outcome** of a receipt is its latest resolution's `corrected_outcome` when that
resolution is `correct`; otherwise the outcome in the receipt body.

**Production only.** Every score, rate and average in §3–§7 uses counted receipts with
`source: "production"`. Ledger Test runs (`ledger_test`) enter only §8.

**Under formula v2** the figures of §3–§6, §10 and §11 are computed over the jobs of §1.1,
whose state rule differs from this section in two points: contested work counts as recorded
(§1.1 item 3), and an exposure is judged at the start for a job that has one (§1.1 item 3).

**"Counted" under formula v2.** Every other place that uses counted receipts follows the
same rule under v2: reviewer eligibility and reviewer depth (06 §3 items 1 and 3), the recall
scan (06 §6) and the Ledger Test views (§8). Under v2 a receipt counts unless it is excluded
by an exposure (§1.1 item 3) or its latest dispute is resolved with `remove`; otherwise it
counts when it has a countersign (agreeing or not), a countersign lapse, or an open
dispute. Contested work therefore counts toward a reviewer's eligibility and in a recall
scan exactly as it counts in the figures. Under v1 the rule of this section applies
everywhere, unchanged.

### 1.1 Jobs (v2, draft)

1. Under formula v2 every rate, count and score of §3–§6, §10 and §11 is computed over
   **jobs**, not receipts. The jobs of a chain are:
   - one job per `job_started` entry (02 §9.1), keyed by its entry hash. Its receipt, if
     any, is the version 2 receipt whose `start` is that hash (02 §9.3); its lapse, if any,
     is the `job_lapsed` whose `start` is that hash (02 §9.2);
   - one **legacy job** per version 1 receipt, keyed by the receipt's entry hash, with
     `counterparty` and `started_at` both `null`.
2. A job's fields are `agent`, `source_id`, `tool`, `job_type` (from the start, or from the
   legacy receipt), `counterparty`, `started_at`, `production`, `first_party` (02 §3.6),
   `state`, `contested`, `outcome` and `at`. `production` is `true` unless the job's receipt
   has `source: "ledger_test"`; a start with no receipt is production. A job whose receipt is
   a Ledger Test receipt is not counted at every moment, under both formula versions: it is
   never terminal and never open. Ledger Test runs are read from their receipts (§8).
3. **State.** Let a receipt's or a lapse's **open dispute** be a latest dispute that is not
   resolved (an appealed dispute is not resolved until round 2 resolves), and **E** the
   earliest `exposed_at` of the agent's key, if any. A production job is exactly one of:
   - **not counted** when its receipt was recorded while its source was flagged (§1 item 6,
     draft), or its start (`job_started`) was recorded while its source was flagged, whether the
     job is open, lapsed, corrected or closed (12 §4 item 5.4, draft); or when the job has a start recorded at or after E (the start entry's
     `recorded_at ≥ E`), or, for a job with no start (a version 1 receipt), when its
     receipt has `finished_at ≥ E` (§1 item 5); or when its receipt's or lapse's latest
     dispute is resolved with the result `remove` (an excused job);
   - otherwise **open** when it is a start with neither a receipt nor a lapse, or when its
     receipt has no countersign, no countersign lapse and no open dispute (the standing
     *awaiting countersign*);
   - otherwise **terminal**.

   **Under formula v1** the two dispute rules above for a receipt with no countersign (a
   resolved `remove` makes the job not counted; an open dispute ends *awaiting countersign*)
   do not apply. Such a receipt, with no countersign and no countersign lapse, is **open**
   whatever its disputes, unless its source's flag or its agent's key exposure makes it not
   counted. Once it has a countersign or a countersign lapse, item 8 decides it. Both rules
   apply under formula v2 (owner decisions 2026-12-08).

   **Exposure is judged at the start.** A start recorded before E was signed by the agent
   while the key was still its own. It stays open until a receipt closes it (02 §9.3 item 3)
   or it lapses, and its receipt, its lapse and its open state count against the agent as
   usual, whatever the receipt's `finished_at` or the lapse's `at`: publishing a
   key never erases work the agent had already taken on.

   **Contested work counts as recorded.** A terminal job is **contested** (`contested:
   true`) when its receipt or lapse has an open dispute, or when its receipt has a
   disagreeing countersign (`agree: false`) and no resolved dispute. A contested job counts
   like any other terminal job, with the outcome the source reported, or lapsed (abandoned)
   for a lapse. Only a resolved dispute changes it: `remove` makes it not counted, `correct`
   gives it the corrected outcome, `uphold` leaves it as recorded (06 §2 item 9). This differs
   from §1, where under formula v1 a contested receipt does not count (item 8). A job that is
   not counted because of its source's flag (12 §4 item 5.4), its agent's key exposure or a
   resolved `remove` has `contested: false`, whatever disputes are open on it: it counts nowhere.
4. **Outcome and time.** For a job with a receipt: the outcome of §1 (the latest
   resolution's `corrected_outcome` when that resolution is `correct`, otherwise the outcome
   in the receipt body) and `at` = `finished_at`. For a job with a lapse: `at` = the lapse's
   `at`; the outcome is the latest resolution's `corrected_outcome` when the latest dispute is
   resolved with `correct`, otherwise `lapsed`, written "lapsed (abandoned)" in public text
   (02 §9.2 item 5). An open job has outcome `null`; its `at` is the receipt's `finished_at`
   when it has a receipt, and `null` for a start with neither a receipt nor a lapse. An open
   job is in no window and in no count of §10 (only in `open`).
5. **Order.** Jobs are in chain order of the entry that decides them: the receipt, else the
   lapse, else the start.
6. **Started.** For any set of jobs, `started` is the number of terminal production jobs in
   it. Open and not-counted jobs never enter a rate.
7. **Open.** `open` is published as a count, never as a rate: the number of the scope's
   **production** jobs in the state *open*. Ledger Test jobs are never counted in `open`,
   and neither is a start recorded at or after its key's exposure (item 3).
8. **Under formula v1** the terminal jobs that enter any figure are exactly the counted
   receipts of §1 (a contested receipt does not count, and a lapse with an open dispute is
   not counted): a job decided by a lapse is never used, because a version 1 formula has no
   value for the lapsed (abandoned) outcome. Every figure of §3–§8 is then computed
   exactly as before formula v2 existed. The figures marked (v2) are `null`, and where a
   reason is given it is `"needs formula v2"`. `open` is computed under both versions.
   `contested` is defined under formula v2 only: under v1 every job has `contested: false`,
   because a contested receipt is not counted at all.

## 2. as_of

`as_of` is midnight UTC (`YYYY-MM-DDT00:00:00Z`) of the day a number is computed. It is
the reference date for decay, not a cutoff: receipts that finished later that day are
included with age 0. Published figures carry `as_of` and `formula_version`.

To compare published numbers with a recomputation without a race, a reader reads the
head (03 §3.4) before and after fetching the export and the published numbers; only a
run where both readings are equal compares one fixed chain state.

## 3. Per tool and job type (tool cards and the check call)

Over the counted production receipts of one tool and one job type: `n` is their number,
`k` how many have outcome `completed`.

| Field | Rule |
|---|---|
| `verified_jobs` | `n` |
| `rated` | `n ≥ min_cohort`. Every field below except `label`, `tokens_measured_jobs`, `tool_calls_measured_jobs` and `sources` is `null` when not rated. |
| `label` | `not yet rated` when not rated; `early` when `n < early_below`; otherwise `established` |
| `completion_pct` | `round_half_up(100·k, n)` |
| `completion_range` | §5 with `k`, `n` |
| `avg_seconds` | `round_half_up(Σ duration_sec, n)` |
| `avg_tool_calls` | over the `c` receipts whose `tool_calls` is not null: `t = round_half_up(10·Σ tool_calls, c)`, written as a string with one decimal (`t/10`, e.g. `"6.0"`); `null` when `c = 0`. When every receipt reports `tool_calls`, `c = n` and this is the plain average (draft, owner decision 2026-12-07) |
| `avg_tokens` | over the `m` receipts whose `tokens` is not null: `round_half_up(Σ tokens, m)`; `null` when `m = 0` |
| `tokens_measured_jobs` | `m`, always shown |
| `tool_calls_measured_jobs` | `c`, always shown (draft, owner decision 2026-12-07) |
| `sources` | number of distinct `source_id` among the `n` receipts, always shown |
| `first_party_jobs` | how many of the `n` receipts are first-party (02 §3.6), always shown |
| `independent` | `n − first_party_jobs ≥ min_cohort`, always shown |
| `score` | §4, written as a string with one decimal (e.g. `"4.3"`) |
| `latest_note` | when rated, the `note` of the latest countersign (chain order of the receipts) that has one; otherwise `null` |

**Under formula v2** the rows above are computed over the terminal production jobs of the
tool and job type (§1.1), with these changes:

| Field | Rule (v2) |
|---|---|
| `verified_jobs` | `n` = started (§1.1 item 6) |
| `completion_pct` | `pct(k, n)`: completed ÷ started |
| `lapsed_abandoned`, `lapsed_abandoned_pct` (v2) | `l`, the number of jobs with outcome lapsed (abandoned), and `pct(l, n)`; the rate is `null` when not rated. Both are `null` under v1 |
| `completion_range` | §5 with `k` completed and `n` started |
| `avg_seconds`, `avg_tool_calls`, `avg_tokens`, `tokens_measured_jobs`, `tool_calls_measured_jobs` | over the jobs that have a receipt only: a job decided by a lapse, corrected or not, never enters an average. The divisor is the number of those receipts (for `avg_tokens`, of those with `tokens` not null; for `avg_tool_calls`, of those with `tool_calls` not null) |
| `latest_note` | over the receipts of those jobs |
| `windows` (v2) | §10.1; `null` under v1 |

A tool card also carries `open` (§1.1 item 7) for the tool, all job types together. The
check response (07 §2) carries `lapsed_abandoned_pct` when rated (`null` under v1). Version
rows use only jobs with a receipt, because a lapse has no `tool_version`.

**Job types on a card:** those with at least one counted production receipt (under v2: at
least one terminal production job) for the tool, in this fixed order: `booking`, `contract`, `payment`, `follow_up`, `voice_setup`,
`crm_update`, `code_change`, `support`, `other`.

**Versions:** a card's per-version rows cover all counted production receipts of the
tool with that `tool_version`, job types together. A receipt with `tool_version: null`
belongs to the version `unversioned`. Each row has `verified_jobs` (always shown) and
`completion_pct` and `score` (`null` below `min_cohort`). Rows appear in order of each
version's first receipt in chain order.

**Independence and ranking:** any list that ranks or compares tools by a score, a
completion rate or any other figure of this section MUST include a tool and job type only
when `independent` is true. A card always shows its own figures, with `first_party_jobs`
next to them; a card whose receipts are all first-party is labelled "first-party data
only".

**Recall:** when a `recall_notice` exists for the tool and job type, the latest one is
shown with the job type (06 §6).

## 4. Score (0.0–5.0)

For each counted production receipt `i` (under formula v2: each terminal production job
`i`, §1.1):

- **Age in days:** `age = max(0, floor((as_of − at) / 86 400 000 ms))`, where `at` is the
  receipt's `finished_at` (under v2, the job's `at`, §1.1 item 4).
- **Decay weight:** `d = decay_table_ppm[min(floor(age / decay_unit_days), len − 1)]`.
  Implementations use the table as published in the formula entry.
- **Job weight (v2):** `p = ring_weight_ppm` when the job is a ring job (§10.4), otherwise
  `p = 1 000 000`. Under v1, `p = 1 000 000` for every receipt.
- **Weight:** `w = d · p`.
- **Outcome value:** `o = outcome_milli[outcome]`. Under v2 the lapsed (abandoned) outcome
  uses `outcome_milli.lapsed`; a lapse has no ratings.
- **Quality, in millionths:**
  - without ratings: `q = 1000 · o`
  - with ratings: `r = round_half_up(1000 · (usefulness + ease + reliability), 15)`, then
    `q = outcome_weight_milli · o + rating_weight_milli · r`

Then `score_tenths = round_half_up(50 · Σ(w·q), 1 000 000 · Σw)`, and the score is
`score_tenths / 10` with one decimal. When `Σw = 0` there is no score (`null`); this happens
under v2 only when `ring_weight_ppm` is 0 and every job is a ring job. Multiplying every `w` by the same `p` leaves the score
unchanged, so under v1 the result equals the formula v1 score exactly.

## 5. Completion range (95%, rounded outward)

The Wilson score interval with z = 1.96, computed on integers and always rounded
outward, so the range can only overstate doubt, never hide it. With `k` completed out of
`n` (0 ≤ k ≤ n, n > 0):

```
A    = 38416·n + 40000·k·(n − k)
root = 196 · ceil_sqrt(A · n)          ceil_sqrt(x) = the smallest integer s with s·s ≥ x
base = 20000·k·n + 38416·n
den  = n · (20000·n + 76832)
low  = 0                                     if base − root ≤ 0
       floor(100·(base − root) / den)        otherwise
high = min(100, ceil(100·(base + root) / den))
```

**Golden values** (also in `reference/python/test_scores.py`):

| k / n | range |
|---|---|
| 0/20 | 0–17 |
| 20/20 | 83–100 |
| 19/20 | 76–100 |
| 30/30 | 88–100 |
| 495/521 | 92–97 |
| 11 400/12 000 | 94–96 |

Measured property (run `python3 reference/python/test_scores.py`): over every
`k ≤ n ≤ 400` (80,600 pairs) this range is never narrower than the exact interval, and is
at most 1.0053 percentage points wider at either end.

## 6. Agent Track Record figures

Over the agent's counted production receipts, all job types together (under formula v2:
its terminal production jobs, §1.1, so `verified_jobs` is started and `completion_pct` is
completed ÷ started; per job type "at least one receipt" reads "at least one job"):

| Field | Rule |
|---|---|
| `verified_jobs`, `rated`, `completion_pct`, `completion_range`, `score` | as §3–§5, over all of them |
| `label_quality` | as `label` in §3 |
| `sources.count` | distinct `source_id` |
| `by_type[]` | per job type with at least one receipt, in the order of §3: `verified_jobs`, `completed`, `sources` (distinct `source_id` for that type), `difficulty_tier`, and `label`, `specialization` and `completion_pct` (05 §7). Under v2 also `lapsed_abandoned`, `lapsed_abandoned_pct`, `windows` (§10.1) and `trajectory` (§10.2) for that job type; under v1 these four are `null` |
| `summary_line` | §6.1 |
| `businesses` | not recomputable from the export (05 §3); shown only when rated |

### 6.1 Summary line

Up to two sentences joined by one space.

1. The first lists the job types with `verified_jobs ≥ min_cohort`:
   `Rated for <type> (<n> jobs, <low>–<high>% completed), <type> (…).`
2. The second lists the others: `Not yet rated: <type> (<n> of <min_cohort> jobs), <type> (…).`

Items are joined by `, `; each sentence ends with `.`. Within a sentence, more jobs come
first and ties keep the job-type order of §3. A sentence with no items is left out. With
no counted receipts (under v2: no terminal production jobs) the line is `No verified jobs yet.`. Counts use comma thousands
separators (`12,000`); the range dash is U+2013 (`–`).

### 6.2 Weighted points

`weighted_points` = `round_half_up(Σ tier_weight_tenths[t<difficulty_tier[job_type]>] · p, 1 000 000)`
over counted completed production receipts (under v2: terminal production jobs with outcome
`completed`), divided by 10, with `p` as in §4. Under v1 every `p` is 1,000,000, so the value
equals the plain sum of tier weights divided by 10. The value is a JSON number written as
the shortest decimal that reads back as `t / 10`, where `t` is the rounded sum in tenths: a
whole number has no decimal point (`153`), otherwise one decimal (`10.1`). It is a count of
completed work adjusted for difficulty, not a score.

## 7. Receipt sources

Over a source's production receipts, counted or not:

- **Agreement:** `agreed` / `countersigned`, where `agreed` counts countersigns with
  `agree: true`. Shown with its §5 range only when `countersigned ≥ min_cohort`.
- **Outcome changed:** the number of disputed receipts whose latest resolution is
  `correct` or `remove`.

## 8. Ledger Test release check

Compares a tool version against a baseline version, task by task, over counted
`ledger_test` receipts for the tool.

- Both sides need at least `recall_min_jobs` runs; otherwise the task is `too few runs`.
- A task is `regressed` when `completion_pct(baseline) − completion_pct(version)` is at
  least `recall_completion_drop_pct`.
- Overall: `regressed` if any task regressed; otherwise `incomplete` if any task has too
  few runs; otherwise `ok`.

## 9. The formula entry

1. A `formula_version` body holds every parameter used above, plus those used by 06:

   | Parameter | v1 value | Used in |
   |---|---|---|
   | `outcome_milli` | completed 1000, partial 500, blocked 0 | §4 |
   | `outcome_weight_milli`, `rating_weight_milli` | 700, 300 | §4 |
   | `decay_unit_days` | 30 | §4 |
   | `decay_table_ppm` | 61 entries from 1,000,000, halving every 180 days | §4 |
   | `min_cohort` | 20 | §3, §6, §7, 06 |
   | `early_below` | 100 | §3 |
   | `difficulty_tier` | booking 2, contract 3, payment 3, follow_up 1, voice_setup 2, crm_update 1, other 1 (a job type the formula entry does not list, such as `code_change` or `support`, is tier 1) | §6 |
   | `tier_weight_tenths` | t1 10, t2 15, t3 20 | §6.2 |
   | `reviewer_min_jobs`, `reviewer_full_weight_jobs` | 100, 500 | 06 §3 |
   | `panel_size` | 3 | 06 §3 |
   | `recall_min_jobs` | 10 | §8, 06 §6 |
   | `recall_score_drop_tenths`, `recall_completion_drop_pct` | 10, 20 | §8, 06 §6 |
   | `earnings_min_paid_jobs`, `earnings_min_businesses` | 20, 5 | not computed by readers in v1 (Appendix A) |

2. A `formula_version` body with `"v": 2` holds every v1 parameter, with `outcome_milli`
   extended by `lapsed`, and these:

   | Parameter | v2 value | Used in |
   |---|---|---|
   | `outcome_milli.lapsed` | 0 | §4 |
   | `window_long_days` | 90 | §10.1, §10.2, §11 |
   | `window_short_days` | 30 | §10.1, §11 |
   | `trajectory_min_jobs` | 20 | §10.2 |
   | `trajectory_delta_pct` | 5 | §10.2 |
   | `ring_weight_ppm` | 250,000 | §4, §6.2, §10.4 |

   All other v2 values equal the v1 values in the table of item 1. These values are
   starting parameters, not measured findings. Once the latest formula has body `v` 2, a
   formula with body `v` 1 is refused (02 §5): a ledger never steps back to formula v1.
3. `status` is `draft` or `approved`. The v1, v2 and v3 entries in the reference vectors are
   `draft`.
4. A `formula_version` body with `"v": 3` (draft) holds every v2 parameter and the three of
   §12.4. Under a v3 formula every v2 rule applies ("(v2)" means "v2 or later"), with §12 added.
5. Every figure is computed with the formula that is latest at the time of computing and
   says so in `formula_version`. Changing any parameter means a new entry with a higher
   `version` (10 §3).

## 10. Windows, trajectory, counterparties and rings (v2, draft)

`windows` (§10.1) is published for an Agent Track Record (05 §1), for each of its `by_type`
rows, and for each job type on a tool card. `trajectory` (§10.2) is published for an Agent
Track Record and each of its `by_type` rows; a tool card carries no trajectory. Each is
computed over the terminal production jobs of that scope (§1.1). Under formula v1 `windows`
and `trajectory` are `null`, and a Track Record gives the reason `"needs formula v2"`
(§1.1 item 8).

### 10.1 Windows

1. A terminal job is in the D-day window when `at > as_of − D · 86 400 s`. There is no upper
   bound. The window `all` holds every terminal job of the scope.
2. `windows = { all: W, d90: W, d30: W }`. `d90` uses `D = window_long_days` and `d30` uses
   `D = window_short_days` of the formula (§9 item 2). The names `d90` and `d30` are fixed;
   the formula's values are 90 and 30.
3. For the jobs of one window, `W` is:

   | Field | Rule |
   |---|---|
   | `started` | the number of jobs |
   | `completed`, `partial`, `blocked`, `lapsed_abandoned` | the number with that outcome (`lapsed_abandoned`: outcome `lapsed`) |
   | `completion_pct` | `pct(completed, started)`; `null` when `started < min_cohort` |
   | `lapsed_abandoned_pct` | `pct(lapsed_abandoned, started)`; `null` when `started < min_cohort` |
   | `score` | §4 over the window's jobs, with the same `as_of`; `null` when `started < min_cohort` |
   | `counterparties` | §10.3 |
   | `ring_jobs` | the number of ring jobs (§10.4) |
   | `effective_jobs` | `floor(Σ p / 1 000 000)` over the window's jobs, with `p` as in §4 |
   | `contested` | the number of contested jobs (§1.1 item 3); they are also in every count above |

### 10.2 Trajectory

1. `cut = as_of − window_long_days · 86 400 s`. **recent** is the terminal jobs of the scope
   with `at > cut`; **prior** is those with `at ≤ cut`. `rn` and `pn` are their numbers.
   With `m = trajectory_min_jobs`: `rp = pct(completed in recent, rn)` when `rn ≥ m`,
   otherwise `null`; `pp` likewise for prior.
2. The label and reason:

   | Case | `label` | `reason` | `delta_points` |
   |---|---|---|---|
   | `rn ≥ m` and `pn ≥ m` | `improving` when `rp − pp ≥ trajectory_delta_pct`; `declining` when `rp − pp ≤ −trajectory_delta_pct`; otherwise `steady` | `null` | `rp − pp` |
   | `rn < m` and `pn ≥ m` | `stale` | `null` | `null` |
   | `rn ≥ m` and `pn < m` | `null` | `"no earlier period to compare"` | `null` |
   | `rn < m` and `pn < m` | `null` | `"not enough work in either period"` | `null` |

   The reason is `null` whenever a label is set. The labels are exactly `improving`,
   `steady`, `declining` and `stale`.
3. Output: `trajectory = { label, reason, recent: { jobs: rn, completion_pct: rp },
   prior: { jobs: pn, completion_pct: pp }, delta_points, window_days }`, with
   `window_days = window_long_days`.
4. The trajectory compares rounded percentages (`pct()`), as written above. It is a label
   for reading, not a pass test; the pass tests of §11 compare exact fractions.

### 10.3 Counterparties

For the jobs of one window:

1. `distinct` is the number of distinct non-null `counterparty` values.
2. `top_share_pct` is `pct(c, s)`, where `s` is the number of jobs with a non-null
   counterparty and `c` the number of jobs of the most frequent counterparty; `null` when
   `s = 0`.
3. `unstated` is the number of jobs with a `null` counterparty (legacy jobs).
4. These figures are published at every size, with no `min_cohort`. They are counts. A
   reader MUST NOT present them as a rate of an agent's quality. A counterparty pseudonym is
   per source (02 §9.1 item 6), so one business served by two sources counts twice in
   `distinct`.

### 10.4 Ring jobs

1. Every identity key id, agent and counterparty alike, is first mapped to its **lineage
   root**: the first key of its predecessor chain (01 §6 item 6). A counterparty pseudonym
   is its own root. For agent X, a terminal job with counterparty C is a **ring job** when X
   and C have the same root, or when C is the key id of an enrolled identity, whatever its
   status (active, retired or compromised), and at least one terminal production job whose
   agent has C's root has a counterparty with X's root. Reciprocity is evaluated over all
   the terminal production jobs of the chain the figure is computed from, not only the
   window. Because roots are compared, rotating a key between the two legs of a ring does
   not hide it, and a job whose counterparty is the agent's own predecessor or successor is
   a ring job. (`C = X` cannot occur on a valid chain, because 02 §9.1 item 5 refuses such
   a start; the branch is kept so a reader never weighs a self-commissioned job in full. A
   job between two keys of one lineage can occur: a key may name an active identity as
   counterparty, with its co-signature, and later retire with that identity as its
   successor.)
2. A ring job counts in `started`, in every rate and in `verified_jobs`. It weighs
   `p = ring_weight_ppm` in §4, §6.2 and `effective_jobs` (§10.1).
3. The ring weight applies wherever §4 applies, tool cards included. A job's ring status is
   judged for the job's agent.
4. Under formula v1 no job is a ring job.
5. Ring detection covers only counterparties that are identity key ids. Each such
   counterparty co-signed the start that names it (02 §9.1 item 2), so reciprocity always
   rests on both identities' signatures, and a ring cannot be attributed to an identity that
   did not sign. A counterparty pseudonym is never part of a ring; it rests on the honesty of
   the registered source, which is approved and audited (02 §9.1 item 4).
6. **Limit.** Only two-party rings are detected (X works for C and C works for X, over
   lineages). Rings of three or more parties (X for C, C for D, D for X) are not detected
   yet: this rule does not see them, and they are out of scope for this version.

## 11. Acceptance policy check (draft)

1. A check takes an agent key id, a policy and `as_of`. The policy is a published
   `acceptance_policy` entry (02 §9.4) or an unpublished body of the same `title`, `rules`
   and `probation`. The check returns

   ```
   { agent, as_of, formula_version,
     policy: { published, org?, policy_id?, version?, entry?, title, example? },
     verdict, full: [Row], probation: [Row] | null, admits }
   Row = { job_type, criterion, required, actual, pass, note }
   ```

   For a published policy `published` is `true` and `org`, `policy_id`, `version` and
   `entry` (its entry hash) are present. For an unpublished body `published` is `false` and
   those four are absent. `example: true` is present only for a template (item 9). A check
   for a key id that is not enrolled returns no result.
2. **Scope and window.** For a rule, the scope is the agent's terminal production jobs
   (§1.1), restricted to `job_type` unless it is `null`; the rows of a rule with
   `job_type: null` carry `job_type` `"all job types"`. The rule's window is its
   `completion_window`: `all`, `90d` (`D = window_long_days`) or `30d`
   (`D = window_short_days`), with membership as in §10.1 item 1.

   **Lineage.** For a rule with `accept_successors: true`, every criterion of that rule is
   evaluated on the agent's **lineage** (01 §6 item 6): the scope is the union of the
   terminal production jobs of this key and of every predecessor, and the countersign figure
   and the disputes of item 4 likewise cover every key of the lineage. The age is the
   lineage age. For a rule with `accept_successors: false` the key is judged alone, with its
   own jobs and its own age. The record itself never merges (05 §5); only the check and gaps
   (05 §8) read the lineage. Rotating a key therefore can never shed a record while keeping
   its age. Under formula v1 only
   `all` is available: every criterion that needs the `90d` or `30d` window has
   `actual: null`, `pass: false`, and a note saying the window needs formula v2.
3. **Rows.** Each tier (`full`, and `probation` when the policy has one) starts with the row
   `active identity`: `job_type` `"all job types"`, `required` `true`, `actual` true when the
   agent's status is `active`, pass when `actual` is true. A retired or
   compromised identity therefore never gets `full` or `probation`; a linked successor is
   checked under its own key. Then, for each rule of the tier in order, one row per
   criterion, in this order: `min_jobs`, the completion criterion, `max_upheld_dispute_pct`,
   `max_lapsed_pct` when the field is not `null`; `trajectory` when it is not `any`;
   `min_countersign_pct` and `min_identity_age_days` when not `null`; `accept_successors`
   and `owner_linked` when `true`. With `n` = started, `c` = completed and `l` = lapsed
   (abandoned) in the rule's window:

   | `criterion` | `required` | `actual` | `pass` |
   |---|---|---|---|
   | `min_jobs` | `min_jobs` | `n` | `actual ≥ required` |
   | `min_completion_pct` (basis `rate`) | `min_completion_pct` | `pct(c, n)`; `null` when `n < min_cohort` | `actual` is not `null` and `100·c ≥ required·n` |
   | `min_completion_pct (range_low)` (basis `range_low`) | `min_completion_pct` | `low` of the range of §5 with `c`, `n`; `null` when `n < min_cohort` | `actual` is not `null` and `actual ≥ required` |
   | `max_upheld_dispute_pct` | `max_upheld_dispute_pct` | `pct(u, n)`, with `u` as in item 4; `null` when `n < min_cohort` | `actual` is not `null` and `100·u ≤ required·n` |
   | `max_lapsed_pct` | `max_lapsed_pct` | `pct(l, n)`; `null` when `n < min_cohort`, and always `null` under formula v1 | `actual` is not `null` and `100·l ≤ required·n` |
   | `trajectory` | `not_declining` or `improving` | the §10.2 `label` of the rule's job-type scope, all time (the rule's window does not apply); `null` under formula v1 | `improving`: `actual = improving`. `not_declining`: `actual` is `improving` or `steady`; `declining`, `stale` and `null` fail |
   | `min_countersign_pct` | `min_countersign_pct` | `pct(cs, cs + cl)` over the agent's production receipts of the job-type scope, all time (the rule's window does not apply), counted or not, except a receipt recorded, or whose job finished, or whose start was recorded, while its source was flagged (§1 item 6, 12 §4 item 5.4), where `cs` is the number with a countersign and `cl` the number countersign lapsed; `null` when `cs + cl < min_cohort` | `actual` is not `null` and `100·cs ≥ required·(cs + cl)` |
   | `min_identity_age_days` | `min_identity_age_days` | `lineage_age_days` when the rule's `accept_successors` is `true`, otherwise `identity_age_days` (05 §6) | `actual ≥ required` |
   | `accept_successors` | `true` | `true` | always |
   | `owner_linked` | `true` | `owner_linked` (05 §6) | `actual` is `true` |

4. **Disputes against the agent.** `u` counts, over the agent's production jobs of the
   rule's job-type scope whose `at` is in the rule's window, in any state (terminal or
   not), every dispute on the job's receipt or lapse that is resolved and that went against
   the agent. Under formula v1 only jobs with a receipt are used. A flagged-source job is
   left out (12 §4 item 5.4, draft): one whose receipt was recorded, or whose job finished,
   or whose start was recorded while its source was flagged. Its disputes count neither for
   nor against the agent. A resolved dispute is
   **against the agent** when:
   - its target is a receipt, and it was opened by the source with result `correct` or
     `remove`, or by the agent with result `uphold`; or
   - its target is a `job_lapsed`, and it was opened by the agent with result `uphold`.
   A lapse dispute opened by the source never counts against the agent (06 §2 item 9).
5. **Exact comparison.** Every rate criterion passes or fails on the
   exact fraction, by the integer inequality in the table, never on the rounded `actual`.
   `actual` is `pct()`, shown for reading. Example (SAMPLE): 179 completed of 200 started has
   `actual` 90 and fails a bar of 90, because `100·179 = 17 900 < 90·200 = 18 000`. The
   `range_low` basis compares integers already rounded outward (§5), so it needs no exact
   form. A figure that is `null` gives `pass: false`.
6. **Notes.** `note` is a sentence for a reader: it states the figures behind the row and,
   when the rounded `actual` and the exact fraction disagree, says so (for example
   "89.5% shown as 90% does not meet a 90% bar"). The note of a completion criterion gives the
   all-time rate and the named window's rate together. The wording of `note` is
   informative, not normative.
7. **Verdict.** `full` when every row of `full` passes. Otherwise `probation` when the policy
   has a probation tier and every row of `probation` passes. Otherwise `does_not_meet`.
   `admits` is `{ tier: "full" }`, `{ tier: "probation", allowed_profiles,
   max_countersign_days }` (from the policy's probation tier) or `null`, respectively.
8. **Determinism.** The result is a function of the chain, the policy and `as_of` only.
   One implementation MUST give byte-identical results for the same inputs. Two conforming
   implementations MUST give results that are canonically identical (02 §4) in every field
   except `note`. An implementation SHOULD use the reference wording of `note`
   (`reference/js/core/policy.ts`).
9. **Templates.** An operator SHOULD serve three unpublished example policies, titled
   "Standard service bar", "High-value work bar" and "New-agent friendly bar", each marked
   `example: true` and labelled `EXAMPLE — copy and adjust`; the last has a probation tier.
   Their rule values are SAMPLE starting points, not measured recommendations, and are not
   part of the protocol.
10. A check writes no entry and changes no figure.

## 12. Formula v3 (draft)

Formula v3 adds three things to v2, each computed at `as_of` from the chain and none changing an
entry: completion-basis weights, the credibility of a claimant, and the effect of claims on a
worker's score. Under formula v1 and v2 claims and bases are shown, never scored, and
`credibility_ppm` and `claims_against.weighted_ppm` are `null`. The test vectors are
`vectors/formula-v3-vectors.json`, from the SAMPLE chain `vectors/sample-ledger-v3.ndjson`.

### 12.1 Credibility

1. A party's **resolved claims** are the `claim_filed` entries it filed whose `claim_resolved`
   is recorded at or before `as_of` (06 §7), and the disputes it opened whose
   `dispute_resolved` is at or before `as_of` (06 §4). A claim resolved `upheld` counts in
   `U`; `not_upheld` counts in `N`. A dispute resolved `uphold` (the entry stands) counts in
   `N` for the party that opened it; `correct` or `remove` counts in `U`. Open claims and open
   disputes count in neither, and so does a claim closed unresolved: a claim with no
   `claim_resolved` by its deadline (its `at` plus 30 days, 06 §7 item 5) is closed from that
   instant in every read as of that time or later, whether or not `claim_expired` is recorded yet, and
   weighs 0 (§12.3). Disputes are read as of `as_of`: a dispute appealed at or before
   `as_of` whose round 2 is not resolved by `as_of` is open and counts in neither; after its
   round 2 resolves, the round-2 result counts (06 §5).
2. With `credibility.window` `all` every resolution counts; with `long` or `short`, only
   resolutions with `at` in (`as_of` − `window_long_days` or `window_short_days`, `as_of`].
3. The credibility of party P, in parts per million, is

   ```
   c_ppm = max(floor_ppm, floor((U + prior) · 1 000 000 / (U + N + 2 · prior)))
   ```

   The prior is neutral: `prior` imagined upheld and `prior` imagined not upheld. A party with no
   resolved claims has 500,000 (with `prior` 1, 1/2). Each claim upheld raises it and each claim
   not upheld lowers it, but never below `floor_ppm`: with `prior` 1 and `floor_ppm` 200,000, one
   upheld claim gives 2/3 = 666,666; 1, 2 and 3 not-upheld claims and none upheld give 333,333,
   250,000 and 1/5 = 200,000; 4 give 1/6 = 166,666, which the floor raises to 200,000.

### 12.2 Basis weight

A job's weight in the score average (§4) is its v2 weight (1,000,000, or `ring_weight_ppm` for a
ring job, §10.4) multiplied by `basis_weight_ppm[basis]` of its start's basis (02 §3.7), floored:
`w_job = floor(w_v2 · basis_weight_ppm[basis] / 1 000 000)`. Legacy jobs and jobs without a
basis are `measured`. The decay weight multiplies `w_job` as in §4. Completion rates, counts and
windows are unchanged: the basis weighs the score only.

### 12.3 Claim effect

1. For each counted job with a receipt, let the job's claims be the `claim_filed` entries with
   an agent-targeted claim (`agent_failed`, `not_delivered`) on that receipt, `against` its
   agent, with `at` ≤ `as_of`. The weight of one claim is 1,000,000 when it is resolved
   `upheld`, 0 when it is resolved `not_upheld`, and the claimant's `c_ppm` (§12.1) at
   `as_of` while it is open. The job's claim weight `w` is the largest weight among its
   claims (0 with none).
2. With `q` the job's quality (§4) and `q_claim` the quality of a `blocked` outcome with no
   ratings,

   ```
   q' = round_half_up(q · (1 000 000 − w) + q_claim · w, 1 000 000)
   ```

   and the score uses `q'` in place of `q`. With `w` = 0, `q'` = `q`.
3. The claim never changes the receipt or the job's outcome, and an open claim always weighs at
   least `floor_ppm`. As the claimant's other claims are resolved not upheld, its credibility
   falls and the open claim weighs less; the worker's score recovers in part, never fully
   while the claim is open.
4. Org-targeted claims (`hirer_non_payment`, `hirer_blocked_work`) are weighed by the same
   function and appear on the hirer's client record as `claims_against.weighted_ppm`, the sum
   of their weights (05 §9.2). They never touch the worker's score.

### 12.4 Parameters

| Parameter | v3 value | Used in |
|---|---|---|
| `basis_weight_ppm` | measured 1,000,000, deliverable 1,000,000, attested 500,000 | §12.2 |
| `credibility` | `{ prior: 1, floor_ppm: 200000, window: "all" }` | §12.1 |
| `payment_on_time_days` | 30 | 05 §9.2 |

All other v3 values equal the v2 values (§9 item 2). These are starting parameters, not measured
findings. Attested work weighs half because its outcome rests on the parties' own statement,
not on a system of record; the value is a starting point to be checked against real claims and
disputes before any ledger uses it.

## 13. Monthly boards

1. A ledger MAY publish a board for each UTC month and job type, and an overall board for
   each month. Publishing boards is optional; a ledger that publishes them MUST compute
   them as this section states.
2. A board is computed over the counted production jobs (§1; under formula v2, §1.1) whose
   outcome time falls in that month: a receipt's `finished_at`, or a lapse's `at`. For the
   overall board every job type counts; otherwise only the board's job type. `as_of` is the
   first instant of the next month.
3. An agent appears only with at least `min_cohort` such jobs. Each row carries at least the agent's
   key id, `verified_jobs`, `completion_pct`, `score` (§4) and `weighted_points` (§6.2),
   all over those jobs.
4. Order. Per job type: `score` descending, then `verified_jobs` descending, then key id
   ascending. Overall: `weighted_points` descending, then `score` descending, then key id
   ascending. Ranks are 1, 2, 3, … in that order, with no ties.
5. Nothing else changes a row or its rank: no paid placement, no editorial change (07 §1).

## Rationale (non-normative)

Below `min_cohort` the protocol publishes counts but no rate or score, because a rate on
a handful of jobs is mostly noise. Between `min_cohort` and `early_below` figures carry
the label `early`. The completion range is shown next to every rate so a reader sees how
much the evidence supports; rounding it outward means the protocol errs toward showing
more doubt. Decay makes recent work weigh more without ever deleting old work.

Formula v2 counts a job from its signed start, so completion is completed ÷ started and an
abandoned job is an outcome, not an absence. Windows show recent work on its own instead of
asking a reader to infer it from a decayed average; the trajectory label compares two periods
with a fixed minimum on each side, so a few jobs cannot swing it. Counterparty figures are
facts about the shape of the work. The ring rule discounts mutual commissioning in the
arithmetic but never removes a job, because the job happened. On a record whose jobs are all
ring jobs the score does not move, because equal weights cancel (§4); the
discount shows in `weighted_points` and `effective_jobs`. On a record that mixes ring and other
jobs the score moves toward the other jobs. Policy checks compare exact fractions because a
bar is a promise: an agent at 89.5% has not met a 90% bar, whatever the rounded display says.

Formula v3 weighs a claim by the claimant's own history of claims, so a party that keeps
claiming without being upheld moves other records less and less, but never to zero: the floor
keeps a real problem from vanishing because the party reporting it was wrong before. An upheld
claim counts in full because a panel decided it on evidence. The same function applies to both
sides, so a worker's claim against a hirer and a hirer's claim against a worker carry the same
weight for the same history.
