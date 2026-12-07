# Schore Protocol v1.0-draft — 11. Kit behaviour: notes, suggestions and private records

Status: draft, normative. Keywords as in 00 §1.

This document defines what an agent-side kit computes **on its own side**: milestone notes,
pair suggestions, the pre-lapse warning, private work IDs, the private work log and
tool-use notes. A ledger has no part in any of them. It stores nothing about them, serves
no endpoint for them and ranks nothing by them. Every figure a kit uses comes from public
reads (07) or from the party's own local state. Any kit, built by anyone, that follows this
document gives the same answers from the same inputs.

The reference implementation is `kit/schore-local.mjs` (JavaScript) and
`kit/python/schore_local.py` (Python, the parts listed in §8). The shared test vectors are
`kit/vectors/local-v1.json`.

## 1. Principles

1. **No intelligence in the ledger.** A ledger is records, signatures and public
   arithmetic. Notes, suggestions and warnings are computed by the party's own kit.
2. **Quiet by design.** A kit speaks only when a defined mark is crossed (§3), a defined
   threshold is crossed (§4), or one job is about to lapse (§5). It never speaks per job.
3. **The human decides.** A suggestion always waits for the human's yes. A kit never acts
   on a suggestion by itself, and a "no" is remembered.
4. **Private stays private.** Private work IDs, the work log and tool-use notes are never
   part of any ledger request. The receipt format has no field for them (02), and a
   ledger refuses a receipt that carries one, because the receipt schema is an allow-list.
5. **Local state is the party's.** A kit keeps its state where the party keeps it
   (reference kit: `<SCHORE_HOME>/private/`). Losing it loses no public fact; a kit that
   starts again takes a fresh silent baseline (§3.4).

## 2. Thresholds, version 1

The thresholds are versioned. Version 1 is exactly this object; a kit MUST use these
values and MUST NOT change them in place. A change is a new version with its own number.

```json kit-thresholds-v1
{
  "version": 1,
  "milestones": {
    "lifetime_jobs_step": 100,
    "identity_age_step_days": 365,
    "trajectory_min_gap_jobs": 20,
    "jobs_given_step": 100,
    "paid_on_time_step": 100,
    "claims_resolved_marks": [10, 25, 50, 100],
    "claims_resolved_step": 100,
    "pair_period_marks": [1, 6, 12],
    "pair_age_step_days": 365
  },
  "suggestions": {
    "formalize_engagement": { "min_shared_jobs": 10, "min_completion_pct": 80, "min_pair_age_days": 60 },
    "target_policy": { "min_shared_jobs": 5, "max_missing_jobs": 5, "max_missing_days": 30 },
    "pair_declining": { "min_shared_jobs": 20 }
  },
  "prelapse": { "default_lead_hours": 24, "min_lead_hours": 1, "max_lead_hours": 72, "max_lead_share_ppm": 500000 },
  "work_id": { "length": 7, "alphabet": "23456789ABCDEFGHJKMNPQRSTVWXYZ" }
}
```

The rated and established marks are **not** kit thresholds. They are the record's own
`min_cohort` and `early_below` (04 §6), read from the record, so a kit and the ledger can
never disagree about them. These values are starting parameters chosen for usefulness,
not measured findings.

## 3. Milestone notes

### 3.1 Inputs

A kit reads a small snapshot of the party's public record:

1. **Agent:** from `GET /v1/agents/{id}` (05 §1): `id`, `min_cohort`, `early_below`,
   `tenure.lifetime_verified_jobs` (else `verified_jobs`), `tenure.identity_age_days`,
   `trajectory` (label and, when present, `recent.completion_pct`,
   `prior.completion_pct`, `window_days`), and per `by_type` row `job_type`,
   `verified_jobs` and `trajectory.label`; plus the verdict of `GET /v1/policy-check` for
   each policy the party has **targeted** (a local list); plus the local backup status
   (01 §8); plus pair history reads (item 3).
2. **Organization:** from the org read (`client_record`): `jobs_given.all`,
   `paid_on_time`, `claims_filed.upheld`, `claims_filed.not_upheld`, `trajectory`, and
   the identity age; plus pair history reads.
3. **Pair history** for each counterparty the party follows: `age_days`,
   `periods_completed`, `jobs_by_type`, and the joint trajectory label.

A missing or `null` figure never crosses a mark.

### 3.2 The milestone set, version 1

Each mark has a key. A party's kit notes a key at most once, ever (§3.4).

| Key | Who | Crossed when |
|---|---|---|
| `first_job` | agent | lifetime verified jobs ≥ 1 |
| `type:<job_type>:rated` | agent | that type's verified jobs ≥ `min_cohort`. This is also the type's specialization (05 §7): one mark, one phrase |
| `type:<job_type>:established` | agent | that type's verified jobs ≥ `early_below` |
| `trajectory:<from>><to>@<n>` | agent, org | trend label flip (§3.3) |
| `policy:<org>/<policy_id>:probation` | agent | the targeted policy's verdict is `probation` or `full` |
| `policy:<org>/<policy_id>:full` | agent | the targeted policy's verdict is `full` |
| `lifetime:<n>` | agent | lifetime verified jobs ≥ n, for n = 100, 200, … |
| `age:<y>` | agent, org | identity age ≥ 365 · y days |
| `backup:backed_up` | agent | the local backup status is `backed_up` |
| `given:first`, `given:<n>` | org | jobs given ≥ 1; ≥ n for n = 100, 200, … |
| `paid_on_time:<n>` | org | jobs paid on time ≥ n, for n = 100, 200, … |
| `claims:<n>` | org | resolved claims it filed (upheld + not upheld) ≥ n, for n = 10, 25, 50, 100, 200, … |
| `pair:<cp>:periods:<n>` | both | engagement periods completed with cp ≥ n, for n = 1, 6, 12 |
| `pair:<cp>:age:<y>` | both | pair age ≥ 365 · y days |

A policy mark keys on `org/policy_id` without the version: a new version of the same
policy does not repeat it.

### 3.3 Trend flips

A kit keeps the last noted trend label and the job count at that time (lifetime verified
jobs for an agent, jobs given for an org). A flip is noted when the current label is one
of `improving`, `steady`, `declining`, `stale`, differs from the kept label, and the job
count has grown by at least `trajectory_min_gap_jobs` since the kept count. Then the kept
label and count move. The first label ever seen is kept silently. A label change that
reverses before the gap is reached produces nothing. The phrase is factual, never
alarmist: "is now trending declining (was steady): 81% completed in the last 90 days vs
92% before".

### 3.4 Anti-spam rules (hard)

1. **Silent baseline.** The first step for a record notes nothing. It records every mark
   already reached as noted.
2. **Once per mark.** A key, once noted (or silenced, or held and delivered), is never
   noted again for that record, even if the figure drops below the mark and crosses it
   again.
3. **One line per step.** Marks crossed in one step become one line. One phrase each,
   joined with "; ". When `established` and `rated` of one type cross together, only
   `established` is phrased; when the `full` and `probation` marks of one policy cross
   together, only `full` is phrased; of several marks of one counting family (lifetime,
   age, given, paid on time, claims, and each pair's periods and age) only the highest is
   phrased. Every crossed key is still recorded.
4. **Never for nothing.** No note for an ordinary job, a single failure, or a figure that
   moves without crossing a mark or a trend flip (§3.3).
5. **Notes off is silence.** With `notes: false` a kit notes nothing and records every
   crossed key as noted, so turning notes on later brings nothing stale.
6. **Quiet hours and mute hold.** Inside `quiet_hours` (local time, a `HH:MM`–`HH:MM`
   range that may span midnight) or before `mute_until`, crossed marks are held. At the
   next step outside, every held mark and every new one is delivered as one line.

The line reads `Milestone: <subject> <phrase>.` for one phrase and
`Milestones: <subject> <phrase>; <phrase>.` for several, where the subject is "your
agent" or "your organization". Example (SAMPLE): "Milestone: your agent is now rated for
booking work — 20 verified jobs, trending improving." Phrase order: first job, rated,
established, trend, policy, lifetime, age, backup, first given, given, paid on time,
claims, pair periods, pair age.

A note is private to the party. It is never written to the ledger.

## 4. Pair suggestions

### 4.1 Shared history and the three kinds

For a pair (agent↔org, agent↔agent, org↔org) a kit reads the pair history (§3.1 item 3):
`shared_jobs` = the sum of `jobs_by_type`, `completion_pct` = floor(100 · completed ÷
shared_jobs) when every row states completed (else `null`), `age_days`, and the joint
trajectory label. A pair has an engagement when the pair read's `engagements` list is
non-empty or its `periods_completed` > 0. The pair read has no separate engagement flag
(05 §10).

1. **`formalize_engagement`**: no engagement, `shared_jobs` ≥ 10, `completion_pct` ≥ 80
   and `age_days` ≥ 60.
2. **`target_policy`** (agent side, for a counterparty policy the agent has targeted):
   from `GET /v1/agents/{id}/gaps` for that policy, the failing rows all have a `missing`
   amount; the job-unit amounts add up to at most 5; the largest `days` amount is at most
   30; and `shared_jobs` ≥ 5.
3. **`pair_declining`**: joint trajectory `declining` and `shared_jobs` ≥ 20.

### 4.2 One suggestion per crossing

1. Each kind is **armed** until offered. When its condition holds and it is armed, the kit
   offers it and disarms it. It re-arms only when its condition is false at a later step.
   So one crossing gives one suggestion.
2. At most one suggestion per pair per step, in the order of §4.1.
3. Every suggestion carries `needs_human_yes: true`. The kit records the answer. A "yes"
   changes nothing by itself: the human, or the agent at the human's direction, takes the
   step. A "no" ends that kind for that pair in version 1.
4. Below every threshold the kit is silent. With `suggestions: false` it is silent. Muted
   or in quiet hours, nothing is offered and the kind stays armed.

## 5. The pre-lapse warning

The one notification that is not a milestone. Its purpose is that nobody earns a lapsed
(abandoned) mark by accident (02, `job_lapsed`).

1. A kit tracks an open job from its public `job_started` entry: deadline =
   `recorded_at` + `terms.complete_days` days.
2. Lead time: the setting `prelapse_lead_hours` (default 24), clamped to 1..72 hours, and
   to half of the job's window.
3. The warning is due when deadline − lead ≤ now < deadline, the job is not closed, and
   no warning was given for it. It is given **exactly once** per job, and the kit records
   that. After the deadline no warning is given: it would no longer be advance warning.
4. Quiet hours hold it only when the quiet window ends at least 1 hour before the deadline
   (the owner's starting value, 2026-12-07); it is then given at the first step after quiet
   hours. Otherwise (quiet hours end less than 1 hour before the deadline, at it, or after
   it) it is given at the next step, even in quiet hours, and may come hours before the
   deadline. A kit acts only when the agent
   takes a step, so no exact time is promised (owner decision 2026-12-07): a held warning
   may come only minutes before the deadline, and if the agent takes no step between the
   end of quiet hours and the deadline, no warning is given. Mute does not hold it.
   `prelapse: false` turns it off; the job still counts as warned.
5. The text names the job type, the start date, the party's private work ID when it has
   one, and the deadline, gives the time left in whole hours ("about N hours", rounded
   down) or "less than an hour", and says "lapsed (abandoned)".

## 6. Private work IDs and the private work log

### 6.1 Private work IDs

1. A private work ID is 7 characters from `23456789ABCDEFGHJKMNPQRSTVWXYZ` (no 0, 1, I,
   L, O or U), drawn at random by rejection sampling of bytes below 240. It is not a hash
   of anything. A kit accepts it in any case, with spaces or hyphens.
2. It lives only in the party's own records, linked locally to the public entry. It is
   never part of a ledger request, an entry or a public read. The receipt has no field
   for it.

### 6.2 The private work log

1. A CSV file (RFC 4180, CRLF), owned and stored by the party. Columns, in order:
   `private_work_id`, `own_note`, `job_type`, `tool`, `outcome`, `finished_at`,
   `duration_sec`, `tokens`, `ledger_entry_id`, `public_entry_url`.
2. The kit fills the ledger-side columns (`job_type` through `public_entry_url`) from the
   public receipt read; `outcome` is the effective outcome. The party writes `own_note`.
   An update matches the row by work ID, else by entry id, and keeps the note.
3. A cell that starts with `=`, `+`, `-`, `@`, tab or carriage return is written with a
   leading `'`, so spreadsheet software does not run it.
4. At a job close, or with a milestone note, the agent MAY ask once: "Want me to add this
   one to your log?" The kit asks at most once per receipt and once per milestone note.
5. No Schore service hosts or reads the kit's log file. (A party MAY keep a log row in its
   own private workspace, spec 12 §7.3; that row uses the same work-ID format, §6.1.)

## 7. Tool-use notes

### 7.1 Input: the runtime's tool-call record

A kit builds a tool-use note only from a structured tool-call record that the agent's
runtime provides:

```
{ "format": "schore-tool-calls/v1",
  "runtime": { "software": string (1..64), "version": string | null },
  "calls": [ { "tool": string (1..128), "started_at": ISO | null, "ended_at": ISO | null,
               "duration_ms": int ≥ 0 | null, "tokens": int ≥ 0 | null } ] (1..10000) }
```

No record, a different format, or no calls: the kit returns
`{ "status": "unavailable", "reason": … }` and builds nothing. It never reconstructs a
record from memory or from the conversation.

### 7.2 The note

```
body = { "t": "schore/tool-use-note/v1", "agent": key id, "work_id": work ID | null,
         "entry": receipt entry hash | null,
         "tools": [ { "name", "recipe": catalog id | "unlisted", "calls", "duration_sec", "tokens" } ],
         "provenance": "agent-reported",
         "record": { "format": "schore-tool-calls/v1", "software", "calls" }, "at": ISO }
signature = { "role": "agent", "key": working public key, "sig": Ed25519 over
              "schore:v1:tool_use_note:" + canonical(body) }
```

1. One `tools` row per distinct tool name, sorted by name, at most 64.
2. `recipe` is the catalog id of the connection recipe for that tool when one exists, else
   `unlisted`.
3. `duration_sec` is the rounded sum of the calls' durations only when **every** call of
   that tool recorded one (`duration_ms`, else `ended_at` − `started_at`); otherwise
   `null`. `tokens` likewise. A kit never fills a figure the runtime did not record.
4. The note goes to the party's own private view only. It feeds no public score, record or
   policy check.

## 8. Implementations and parity

The JavaScript kit implements §2 to §7. The Python kit implements §2 to §5 and §6.1
(thresholds, milestones, suggestions, the pre-lapse warning, work IDs) and passes the same
vectors. The work log (§6.2) and tool-use notes (§7) are JavaScript-only in this draft.

## Rationale (non-normative)

Every rule above trades a little information for a lot of quiet. A note per job would be
noise; a note per mark, once, batched, is something an owner reads. The trend gap keeps
a record near a label boundary from flickering into notes. Suggestions re-arm only after
a real drop, so a pair that stays above a threshold hears about it once.
