# Schore Protocol v1.0-draft — 06. Disputes, corrections and recalls

Status: draft, normative. Keywords as in 00 §1. Authorization rules for every kind here
are in 02 §5; signers in 02 §6.

## 1. Corrections are appended

No entry is ever edited or removed. A dispute, its panel, each decision, its resolution
and any appeal are entries of their own, pointing at the disputed entry (a receipt, or a
`job_lapsed`, §2 item 5) by hash. The disputed entry's signed body stays exactly as signed;
its effect on figures follows from the latest resolution (04 §1, 04 §1.1). Every published
view of a receipt or a lapse MUST show its disputes and their results.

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
5. **Target.** A `dispute_opened.target` is the entry hash of a receipt or of a `job_lapsed`
   (02 §9.2). The **target's agent, source and job type** are: for a receipt, its `agent`,
   `source_id` and `job_type`; for a `job_lapsed`, those of the `job_started` it names.
   Every rule of this document that refers to a receipt's agent, source or job type uses
   these. Items 2 to 4 apply to a lapse as to a receipt.
6. **Claim.** The claim `lapse_not_agent_fault` is valid only when the target is a
   `job_lapsed`. The claims `outcome_wrong`, `not_my_job` and `measurement_wrong` are valid
   only when the target is a receipt. `proposed_outcome` is `completed`, `partial`,
   `blocked` or `null` for either target.
7. **Standing** for a lapse: the agent on the start (signing as `agent`) or the start's
   source (signing as `source`, with `by` set to the source key's key id), as in item 2.
   A retired or compromised identity's open starts still lapse against it (02 §9.2 item 2):
   rotating a key does not escape a lapse. The source keeps its standing to dispute such a
   lapse. The retired agent cannot sign a new entry (01 §6 item 3). **Successor
   standing** (decided 2026-12-08): the successor named by the retirement, which co-signed
   it (01 §6), MAY dispute, while active, a lapse of its predecessor's start, or a receipt
   that closes one of its predecessor's starts (02 §9.3), with `by` set to its own key id
   and signing as `agent` with its own working key. It MAY appeal the decision on such a
   dispute (§5). The dispute counts as the agent's side. A receipt with no start is not
   covered.
8. **Process.** Panels (§3), decisions and resolution (§4) and appeals (§5) apply
   unchanged to a lapse, with the target's job type for reviewer eligibility and reviewer
   weight. The two parties of a lapse dispute are the start's agent and the start's source,
   so "the party that opened it" and "the party that did not open the dispute" (§3 item 3)
   are defined for a lapse exactly as for a receipt.
9. **Effect on a lapse.** While the lapse's latest dispute is not resolved (including after
   an appeal, until round 2 resolves), the job is contested. Under formula v2 it counts as
   recorded, as lapsed (abandoned), with `contested: true` (04 §1.1 item 3): opening a
   dispute never makes a record cleaner while it waits. Under formula v1 a lapse never
   enters a figure. When the dispute is resolved:

   | Result | The job |
   |---|---|
   | `uphold` | stays terminal with the outcome lapsed (abandoned) |
   | `remove` | is excused: not counted, so it is neither started nor lapsed (abandoned) |
   | `correct` | is terminal with the `corrected_outcome`. It has no duration, tool calls or tokens, and never enters an average (04 §3) |

   The `job_lapsed` entry stays on the chain whatever the result. No result creates a
   receipt, and no receipt may name the start once its `job_lapsed` exists (02 §9.3). Which
   resolved disputes count against the agent in an acceptance policy check is a scoring
   rule (04 §11 item 4): a lapse dispute counts against the agent only when the agent
   opened it and the result is `uphold`; a lapse the source excuses never counts against
   the agent.
10. **Spot audits (draft).** A failed spot audit (12 §4 item 5) is a dispute target too: its
    `spot_audit_result`, or its `spot_audit_request` when it failed with no answer. Only the
    audited source may dispute it (signing as `source`), with claim `audit_result_wrong` and
    `proposed_outcome` `null`, and only once: a second dispute on the same audit is refused,
    whatever the first one's result (an exception to §1 item 4). Either the audited source or
    the operator (signing as `operator`, `by` its key id) may appeal the panel's decision, once in
    all; the round-2 decision is final, and the round-1 decision stands until it is made. The target's agent and job type are those
    of the audited receipt; reviewer eligibility and weight use that job type, and neither the
    source nor the receipt's agent may review. Panels, decisions, resolution and appeals (§3 to
    §5) apply unchanged, except that a `correct` decision is refused: an audit has no outcome to
    correct. `uphold` keeps the failure; `remove` voids it, so the flag and the probation it
    started never existed (12 §4 item 5). A spot-audit dispute is on the audit, not on the receipt: it never changes
    the receipt's own dispute history, and never counts against the agent (04 §11 item 4).

## 3. Panels

1. **Eligibility.** For a dispute whose target's job type is `J` (§2 item 5), an identity is
   an eligible reviewer when it is an active `agent` identity, is not the target's agent,
   is not the successor that a `retirement` recorded for the target's agent (decided
   2026-12-09: the successor inherits that agent's standing, §1 item 7, so it never judges
   that agent's jobs; only the direct successor is meant), did not sit on an earlier round
   of the same dispute, and has at least
   `reviewer_min_jobs` counted production receipts of job type `J` ("counted" as in 04 §1,
   which under formula v2 includes contested work).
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
   dispute is open: under formula v1 the receipt does not count (04 §1); under formula v2
   the receipt, or the lapse (abandoned), counts as recorded and is shown as contested
   (04 §1.1 item 3).
3. A round-2 resolution is final within the protocol.
4. Every read as of a time `T` uses the dispute as it stood at `T`: the round-1 result before
   the appeal, open from the appeal until round 2 resolves, the round-2 result after.

## 6. Recall notices

1. After each accepted write the operator checks, for every tool and job type, the
   counted production receipts ("counted" as in 04 §1, which under formula v2 includes
   contested work) that carry a `tool_version`, grouped by version and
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

## 7. Claims (draft)

A claim is a party's evidence-backed statement that the work on one receipt went wrong, filed by
someone on the receipt's chain of work (02 §3.8). A dispute (§2) says a receipt is wrong; a
claim says the receipt is right but a party failed. Bodies are in 02 §9.5.

1. **Kinds.** Agent-targeted: `agent_failed`, `not_delivered`. Org-targeted:
   `hirer_non_payment`, `hirer_blocked_work`.
2. **Standing.** An agent-targeted claim is filed by a `hirer` of a verified link of the
   receipt's chain, against the receipt's `agent` (the worker). An org-targeted claim is filed
   by the worker, against a `hirer` of a verified link. A claim on a receipt with no chain, or
   by or against a party only on unverified links, is refused. Non-payment lands on the hirer's
   side, never on the worker. A party files at most one claim per receipt, ever: a resolved
   claim cannot be filed again (02 §9.5 item 5). The receipt must be a
   production receipt; the claimant must be active and signs with role `claimant`.
3. **Panel: drawn by the public seeded rule.** An eligible claim reviewer is an active `agent`
   identity that is not a party to the claim (claimant, the party claimed against, the worker,
   the receipt's source, or any party of its chain), is not the successor that a `retirement`
   recorded for the worker (decided 2026-12-09, the same rule as §3 item 1; direct successor
   only), and has at least `reviewer_min_jobs` counted
   production jobs of the receipt's job type. While a claim is open, has no panel, and at least
   `panel_size` identities are eligible, the operator MUST append a `claim_panel_drawn` follow-up
   (02 §9.5) whose `seed` is the claim's entry hash and whose `reviewers` are drawn exactly as in
   §3 item 2. With fewer eligible reviewers the claim waits. No other panel is valid: the
   operator never chooses reviewers.
4. **Resolution.** A `claim_resolved` lists exactly the drawn panel's `reviewers`, in the drawn
   order, with result `upheld` or `not_upheld`. The operator signs the entry; each reviewer signs
   the same body with role `reviewer_1` … `reviewer_n`, in list order. It is recorded once per
   claim, after the panel is drawn and before the claim's deadline.
5. **Deadline: 30 days.** A claim with no `claim_resolved` by its `at` plus 30 days (the
   deadline) closes as unresolved: the operator MUST append a `claim_expired` follow-up for it,
   at or after the deadline, and no resolution is accepted after it. Like every follow-up, its
   `at` is within 10 minutes of when it is recorded, so a claim cannot be closed before its
   deadline by an entry dated ahead; a panel is not drawn at or after the deadline. An unresolved claim counts
   as neither upheld nor not upheld for credibility (04 §12.1), weighs nothing from its closing
   on, and the receipt stands as recorded.
6. **Effect.** Claims and their results are shown on the receipt's entry read and on both
   parties' records under every formula version. Under formula v3 they enter the arithmetic as in
   04 §12: an open claim weighs by the claimant's credibility, an upheld claim in full (whatever
   the claimant's credibility), a claim not upheld or closed unresolved not at all. The receipt
   itself never changes.

### 7.1 Contested attested jobs

An attested job (02 §3.7 item 4) counts only on the worker's agreeing countersign. When the worker
disagrees, or its countersign window closes without agreement, the job is contested: it has no
outcome in any rate and its standing is `contested`. Once a dispute on an attested receipt closes
unresolved (item 2), the job is not counted, whether or not the worker had agreed, and its standing
is `unresolved`.

1. **Standing.** Besides the worker and the source (§2), the hirer who attested the job (the
   `hirer` of the last link of the receipt's chain) may open a dispute on it, and appeal it once
   resolved (§5), signing with role `attester`. Reviewers of that dispute are drawn by §3, and none of them may be a party of the
   receipt's chain.
2. **Deadline: 30 days.** A dispute on an attested receipt that is not resolved within 30 days
   of the start of its current round (the `dispute_opened` entry's `at` in round 1, the
   `appeal` entry's `at` in round 2) closes as unresolved: the operator MUST append a
   `dispute_expired` follow-up for it, and no decision, resolution or appeal is accepted after
   it. The `at` of a `dispute_expired` or of that dispute's `dispute_resolved` is within 10
   minutes of when it is recorded, and a resolution's `at` is before the deadline. From the
   `dispute_expired` on, the job is not counted (also when the worker had agreed), standing
   `unresolved`, and no further dispute may be opened on the receipt.

## Rationale (non-normative)

Peer review keeps the operator out of the judgment: the operator only draws panels by a
public, recomputable rule and tallies signed decisions. Weighting by depth of record
means a reviewer's voice grows with verified work in the same kind of job; the
reciprocity discount reduces the weight of reviewers who keep favoring each other. Small
panels drawn by hash avoid pile-ons: the number of people agreeing is not evidence.
Recall notices compare versions of the same tool on the same job type, so an agent
learns that a new version is doing worse before choosing it.

A lapse is recorded by a fixed rule when a job's time runs out, so it can be wrong in the
same ways a receipt can: the source's system failed, the business cancelled, the work was
done somewhere the source could not see. The same panel process that corrects a receipt
corrects a lapse, with its own claim so a reviewer always knows which question is asked. An
excused lapse leaves the record entirely; a corrected one counts with its new outcome but
without measurements that never existed.
