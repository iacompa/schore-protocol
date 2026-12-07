# Schore Protocol v1.0-draft — 04. Scoring (formula v1)

Status: draft, normative for formula version 1. Keywords as in 00 §1.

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
   `finished_at ≥ E` do not count.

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
| `rated` | `n ≥ min_cohort`. Every field below except `label`, `tokens_measured_jobs` and `sources` is `null` when not rated. |
| `label` | `not yet rated` when not rated; `early` when `n < early_below`; otherwise `established` |
| `completion_pct` | `round_half_up(100·k, n)` |
| `completion_range` | §5 with `k`, `n` |
| `avg_seconds` | `round_half_up(Σ duration_sec, n)` |
| `avg_tool_calls` | `t = round_half_up(10·Σ tool_calls, n)`, written as a string with one decimal (`t/10`, e.g. `"6.0"`) |
| `avg_tokens` | over the `m` receipts whose `tokens` is not null: `round_half_up(Σ tokens, m)`; `null` when `m = 0` |
| `tokens_measured_jobs` | `m`, always shown |
| `sources` | number of distinct `source_id` among the `n` receipts, always shown |
| `first_party_jobs` | how many of the `n` receipts are first-party (02 §3.6), always shown |
| `independent` | `n − first_party_jobs ≥ min_cohort`, always shown |
| `score` | §4, written as a string with one decimal (e.g. `"4.3"`) |
| `latest_note` | when rated, the `note` of the latest countersign (chain order of the receipts) that has one; otherwise `null` |

**Job types on a card:** those with at least one counted production receipt for the
tool, in this fixed order: `booking`, `contract`, `payment`, `follow_up`, `voice_setup`,
`crm_update`, `other`.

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

For each receipt `i`:

- **Age in days:** `age = max(0, floor((as_of − finished_at) / 86 400 000 ms))`.
- **Decay weight:** `w = decay_table_ppm[min(floor(age / decay_unit_days), len − 1)]`.
  Implementations use the table as published in the formula entry.
- **Outcome value:** `o = outcome_milli[outcome]`.
- **Quality, in millionths:**
  - without ratings: `q = 1000 · o`
  - with ratings: `r = round_half_up(1000 · (usefulness + ease + reliability), 15)`, then
    `q = outcome_weight_milli · o + rating_weight_milli · r`

Then `score_tenths = round_half_up(50 · Σ(w·q), 1 000 000 · Σw)`, and the score is
`score_tenths / 10` with one decimal.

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

Over the agent's counted production receipts, all job types together:

| Field | Rule |
|---|---|
| `verified_jobs`, `rated`, `completion_pct`, `completion_range`, `score` | as §3–§5, over all of them |
| `label_quality` | as `label` in §3 |
| `sources.count` | distinct `source_id` |
| `by_type[]` | per job type with at least one receipt, in the order of §3: `verified_jobs`, `completed`, `sources` (distinct `source_id` for that type), `difficulty_tier` |
| `summary_line` | §6.1 |
| `businesses` | not recomputable from the export (05 §3); shown only when rated |

### 6.1 Summary line

Up to two sentences joined by one space.

1. The first lists the job types with `verified_jobs ≥ min_cohort`:
   `Rated for <type> (<n> jobs, <low>–<high>% completed), <type> (…).`
2. The second lists the others: `Not yet rated: <type> (<n> of <min_cohort> jobs), <type> (…).`

Items are joined by `, `; each sentence ends with `.`. Within a sentence, more jobs come
first and ties keep the job-type order of §3. A sentence with no items is left out. With
no counted receipts the line is `No verified jobs yet.`. Counts use comma thousands
separators (`12,000`); the range dash is U+2013 (`–`).

### 6.2 Weighted points

`weighted_points` = Σ over counted completed production receipts of
`tier_weight_tenths[t<difficulty_tier[job_type]>]`, divided by 10. It is a count of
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
   | `difficulty_tier` | booking 2, contract 3, payment 3, follow_up 1, voice_setup 2, crm_update 1, other 1 | §6 |
   | `tier_weight_tenths` | t1 10, t2 15, t3 20 | §6.2 |
   | `reviewer_min_jobs`, `reviewer_full_weight_jobs` | 100, 500 | 06 §3 |
   | `panel_size` | 3 | 06 §3 |
   | `recall_min_jobs` | 10 | §8, 06 §6 |
   | `recall_score_drop_tenths`, `recall_completion_drop_pct` | 10, 20 | §8, 06 §6 |
   | `earnings_min_paid_jobs`, `earnings_min_businesses` | 20, 5 | not computed by readers in v1 (Appendix A) |

2. `status` is `draft` or `approved`. The v1 entry in the reference vectors is `draft`.
3. Every figure is computed with the formula that is latest at the time of computing and
   says so in `formula_version`. Changing any parameter means a new entry with a higher
   `version` (10 §3).

## Rationale (non-normative)

Below `min_cohort` the protocol publishes counts but no rate or score, because a rate on
a handful of jobs is mostly noise. Between `min_cohort` and `early_below` figures carry
the label `early`. The completion range is shown next to every rate so a reader sees how
much the evidence supports; rounding it outward means the protocol errs toward showing
more doubt. Decay makes recent work weigh more without ever deleting old work.
