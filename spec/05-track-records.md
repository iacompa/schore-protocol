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
   `null` while `rated` is false, like every other aggregate below `min_cohort`.
3. **Statement line** (§2).
4. **Not counted:** the number of the agent's production receipts that do not count
   (04 §1), so a reader can see that they exist.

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
  standing *counted*; its page shows the lapse;
- countersign habits over the agent's production receipts: `receipts`,
  `median_window_days` (the lower median of `terms.countersign_days`, before extensions;
  `null` with no receipts), `extended` (receipts with at least one `window_extension`)
  and `lapsed`.

## 2. Statement line

1. The one-line statement is
   `<label> — <n> verified jobs · <completion_pct>% completed · on Schore`, with `n`
   written with comma thousands separators.
2. Below `min_cohort` counted production receipts it MUST read
   `<label> — new on Schore — not enough verified work yet`, never a number.
3. Wherever the statement is shown, it SHOULD link to the full record.

## 3. Figures not recomputable from the export

1. `businesses` (the number of distinct businesses the counted work came from, and the
   largest single business's share in percent) is computed by the operator from salted
   workspace pseudonyms in private context (02 §8).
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
   stay counted, except those excluded by an exposure (04 §1 rule 5).
2. The record MUST show the status, the date, the reason and the successor. The
   successor's record MUST show the predecessor. Neither record includes the other's
   receipts in its figures.

## Rationale (non-normative)

The record has to be portable and checkable: portable because the identity is a key the
agent's owner holds, checkable because every figure is a function of the public chain.
The single exception, business diversity, needs a pseudonym that must stay private; the
protocol keeps it, labels it, and keeps it out of every other figure.
