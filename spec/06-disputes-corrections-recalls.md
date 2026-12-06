# Schore Protocol v1.0-draft — 06. Disputes, corrections and recalls

Status: draft, normative. Keywords as in 00 §1. Authorization rules for every kind here
are in 02 §5; signers in 02 §6.

## 1. Corrections are appended

No entry is ever edited or removed. A dispute, its panel, each decision, its resolution
and any appeal are entries of their own, pointing at the receipt by hash. The receipt's
signed body stays exactly as the source signed it; its effect on figures follows from
the latest resolution (04 §1). Every published view of a receipt MUST show its disputes
and their results.

## 2. Flags and disputes

1. **Flag.** Any active identity MAY flag any entry, with reason `looks_wrong`,
   `possible_private_data` or `duplicate`. A flag changes no figure and opens nothing.
2. **Standing.** Only the two parties to a receipt may dispute it: the agent named on it
   (signing as `agent`) or its source system (signing as `source`, with `by` set to the
   source key's key id).
3. A `dispute_opened` names the receipt (`target`), `claim` (`outcome_wrong`,
   `not_my_job` or `measurement_wrong`), `proposed_outcome` (or `null`), an
   `evidence_ref` (an opaque reference to session evidence in the source system; never
   the evidence itself, 02 §7) and `at`.
4. A receipt has at most one open dispute at a time. A new dispute MAY be opened after
   the previous one is resolved; the latest dispute decides (04 §1).

## 3. Panels

1. **Eligibility.** For a dispute about a receipt of job type `J`, an identity is an
   eligible reviewer when it is an active `agent` identity, is not the receipt's agent,
   did not sit on an earlier round of the same dispute, and has at least
   `reviewer_min_jobs` counted production receipts of job type `J`.
2. **Draw.** While a dispute awaits a panel and at least `panel_size` identities are
   eligible, the operator MUST append a `panel_drawn` entry:
   - `seed` = the dispute's entry hash in round 1, and
     `SHA-256(dispute_hash + ":round:" + round)` (hex) in round 2;
   - for each eligible key id `id`, compute `SHA-256(seed + ":" + id)` as lowercase hex;
   - sort ascending by that hex string and take the first `panel_size`, in that order.

   Anyone can recompute the draw from the chain. With fewer than `panel_size` eligible
   reviewers the dispute waits; no panel is drawn.
3. **Reviewer weight**, in parts per million, for reviewer `p` and job type `J`, at the
   time of resolution:
   - `depth = min(1 000 000, floor(jobs(p, J) · 1 000 000 / reviewer_full_weight_jobs))`,
     where `jobs(p, J)` is `p`'s counted production receipts of type `J`;
   - **reciprocity:** at each resolution, every reviewer who decided is recorded as
     having *favored* one party: the party that did not open the dispute when the
     decision was `uphold`, otherwise the party that opened it. Let `total` be the number
     of times `p` favored anyone and `reciprocal` the number of those times where the
     favored party has itself, as a reviewer, favored `p`;
     `recip = floor(reciprocal · 1 000 000 / total)` (0 when `total` is 0);
   - `weight = floor(depth · (1 000 000 − recip) / 1 000 000)`.

## 4. Decisions and resolution

1. Each panel member MAY append one `review_decision`: `uphold`, `correct` (with
   `corrected_outcome`) or `remove`. A reviewer's decisions are part of that reviewer's
   own public record (05 §1).
2. After each decision the operator computes, with `W` = the sum of the panel's weights:
   - if `W > 0`, an option wins when the weights of reviewers choosing it sum to more
     than `W / 2`;
   - if `W = 0`, an option wins when more than half the panel chose it;
   - if no option has won and every panel member has decided, the option with the
     highest total (weight, or count when `W = 0`) wins, with ties going to the first of
     `uphold`, `correct`, `remove`.
3. When an option wins, the operator MUST append `dispute_resolved` with `result`, the
   `decisions` taken so far (their entry hashes, in panel order), their `weights_ppm`,
   `round` and `at`. For `correct`, `corrected_outcome` is the outcome most often given
   by the `correct` decisions, ties going to the first of `completed`, `partial`,
   `blocked`; otherwise it is `null`.

## 5. Appeals

1. Either party MAY appeal a resolved dispute once, with an `evidence_ref`.
2. An appeal reopens the dispute as round 2: the dispute again awaits a panel, the
   round-1 reviewers are excluded, and §3–§4 run again. Until round 2 resolves, the
   receipt does not count (04 §1).
3. A round-2 resolution is final within the protocol.

## 6. Recall notices

1. After each accepted write the operator checks, for every tool and job type, the
   counted production receipts that carry a `tool_version`, grouped by version and
   ordered by each version's first receipt in chain order. It compares the newest
   version (`version`) with the one before it (`previous_version`).
2. Both versions need at least `recall_min_jobs` receipts. Scores (04 §4) are computed
   with the time of the check as the reference date, and completion as
   `round_half_up(100·k, n)`.
3. When `previous_score_tenths − score_tenths ≥ recall_score_drop_tenths`, or
   `previous_completion_pct − completion_pct ≥ recall_completion_drop_pct`, the operator
   MUST append a `recall_notice` with both versions' figures, `jobs` (the newest
   version's count), `formula_version` and `at`. At most one notice exists per tool, job
   type and version.
4. The latest notice for a tool and job type is shown with that job type on the tool's
   card and in the check response (07 §2).
5. The operator SHOULD deliver each notice to the private webhook of every agent whose
   `subscription` names the tool or names no tools.

## Rationale (non-normative)

Peer review keeps the operator out of the judgment: the operator only draws panels by a
public, recomputable rule and tallies signed decisions. Weighting by depth of record
means a reviewer's voice grows with verified work in the same kind of job; the
reciprocity discount reduces the weight of reviewers who keep favoring each other. Small
panels drawn by hash avoid pile-ons: the number of people agreeing is not evidence.
Recall notices compare versions of the same tool on the same job type, so an agent
learns that a new version is doing worse before choosing it.
