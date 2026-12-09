# Schore Protocol v1.0-draft — 02. Receipts and entries

Status: draft, normative. Keywords as in 00 §1. Field shapes are fixed by the JSON
Schemas in `schemas/`; this document fixes their meaning and the rules between entries.

## 1. Entry envelope

1. Every entry is one JSON object with exactly these fields
   (schema: `schemas/entry.schema.json`):

   | Field | Value |
   |---|---|
   | `seq` | position in the chain, starting at 1, increasing by exactly 1 |
   | `kind` | one of the kinds in §3 |
   | `recorded_at` | UTC timestamp, seconds precision (`YYYY-MM-DDTHH:MM:SSZ`), set by the operator when the entry is appended |
   | `body` | the kind's body object (§3) |
   | `signatures` | array of signature objects (§2) |
   | `prev_hash` | `entry_hash` of the entry at `seq − 1`; for `seq` 1, 64 zeros |
   | `entry_hash` | `SHA-256(prev_hash + canonical({seq, kind, recorded_at, body, signatures}))` as 64 lowercase hex characters, where `prev_hash` is concatenated as its 64-character hex string |

2. `seq`, `recorded_at`, `prev_hash` and `entry_hash` are assigned by the operator. The
   signers sign only the body (§2), so the operator cannot alter a body without breaking
   its signatures, and cannot reorder or drop entries without breaking the chain (03).
3. Every body carries `"v"`. It is `1` for every kind, except that a `receipt` body MAY carry
   `"v": 2` (§9.3) and a `formula_version` body MAY carry `"v": 2` (04 §9). Each body version
   has its own closed field list. A body or envelope with a field its version does not list
   MUST be refused. Unknown fields are never ignored.
4. A body version is not a protocol version. The signing message keeps the prefix
   `schore:v1:` for every body version (§2 item 2), and a version 1 body keeps exactly its
   meaning. **Open owner decision.** Receipt v2 and formula v2 are new body versions, as
   10 §1 item 4 requires for new fields. This text does not settle how 10 §1 item 3 reads
   for this change: whether the new kinds and the changed rules for existing kinds
   (`dispute_opened` accepting a `job_lapsed` target and a new claim value, §5) are a draft
   changed in place (10 §1 item 2) or need a new protocol version. The owner decides.

## 2. Signatures

1. A signature object is `{"role": <role>, "key": <public key>, "sig": <signature>}`
   (schema: `schemas/signature.schema.json`).
2. The signed message is the UTF-8 encoding of
   `"schore:v1:" + kind + ":" + canonical(body)`. Signatures are Ed25519 (RFC 8032).
3. The same message form is used outside the chain for `presentation` (07 §4),
   `record_statement` (05 §4) and `witness_observation` (03 §7), with that word as the
   kind. Including the kind in the message means a signature for one kind cannot be
   replayed as another.
4. An entry MUST carry exactly the signatures the signer table requires (§6): the same
   number, each role once, each naming the required key, each verifying. Otherwise the
   write MUST be refused.

## 3. Entry kinds

| Kind | What it records | Body schema |
|---|---|---|
| `ledger_genesis` | Start of a ledger; names the operator key and the environment. | `body/ledger_genesis` |
| `formula_version` | A complete set of scoring parameters (04 §9). | `body/formula_version` |
| `source_registered` | A receipt source, its key and the tools it may report on. Body `v` 2 (draft) adds how the source qualified (§5.1). | `body/source_registered` |
| `identity_enrolled` | An agent or org identity (01 §3). | `body/identity_enrolled` |
| `receipt` | One finished job, signed by the source system where it happened. Body `v` 1, or `v` 2 when it closes a `job_started` (§9.3), or `v` 3 (draft), which adds the completion basis, the goal flag and the chain of work (§3.7, §3.8). | `body/receipt` |
| `job_started` | That a job began, its terms and the party it is for, signed by the source and the agent before the work (§9.1). Body `v` 2 (draft) adds the completion basis and goal to the terms (§3.7). | `body/job_started` |
| `countersign` | The agent's acknowledgement of a receipt, with optional ratings and note. | `body/countersign` |
| `countersign_lapsed` | That a receipt's countersign window closed without a countersign (§3.3). | `body/countersign_lapsed` |
| `job_lapsed` | That a started job reached its completion deadline with no outcome receipt: lapsed (abandoned) (§9.2). | `body/job_lapsed` |
| `window_extension` | Days added to a receipt's countersign window by its agent and source together (§3.3). | `body/window_extension` |
| `flag` | An active identity's request that an entry be looked at; changes no figure. | `body/flag` |
| `dispute_opened` | A party's evidence-backed claim that a receipt, or a lapse (abandoned), is wrong (06). | `body/dispute_opened` |
| `panel_drawn` | The reviewers drawn for a dispute round (06). | `body/panel_drawn` |
| `review_decision` | One reviewer's decision. | `body/review_decision` |
| `dispute_resolved` | The panel result for a round. | `body/dispute_resolved` |
| `appeal` | A party's single appeal of a resolved dispute. | `body/appeal` |
| `handoff` | One agent handing a job to another; links a receipt to the referring agent. | `body/handoff` |
| `recall_notice` | A tool version whose scores dropped against the previous version (06 §6). | `body/recall_notice` |
| `subscription` | An agent's request for recall notices on named tools. | `body/subscription` |
| `retirement` | End of an identity, with its co-signing successor or with none (01 §6). | `body/retirement` |
| `exposure` | A working key known to be public (01 §6.5). | `body/exposure` |
| `membership` | An agent's membership of an org (01 §7). | `body/membership` |
| `membership_end` | End of that membership. | `body/membership_end` |
| `acceptance_policy` | One version of an organization's published bar for the agents it works with (§9.4). | `body/acceptance_policy` |
| `payment` | That a job's receipt was paid, without the amount (§8). | `body/payment` |
| `refund` | That a payment was refunded. | `body/refund` |
| `checkpoint` | A signed statement of the chain head (03 §4). | `body/checkpoint` |
| `claim_filed` | (draft) A claim about one receipt by a party on its chain of work (§9.5, 06 §7). | `body/claim_filed` |
| `claim_resolved` | (draft) A panel's decision on a claim (06 §7). | `body/claim_resolved` |
| `claim_panel_drawn` | (draft) Operator follow-up: the claim panel drawn by the seeded rule (06 §7 item 3). | `body/claim_panel_drawn` |
| `claim_expired` | (draft) Operator follow-up: a claim closed unresolved at its 30-day deadline (06 §7 item 5). | `body/claim_expired` |
| `dispute_expired` | (draft) Operator follow-up: a dispute on an attested receipt closed unresolved at its 30-day deadline (06 §7.1). | `body/dispute_expired` |
| `engagement` | (draft) A standing working relationship between two identities (§9.6). | `body/engagement` |
| `engagement_state` | (draft) An engagement paused, resumed or ended (§9.6). | `body/engagement_state` |
| `period_summary` | (draft) The jobs of one period of an engagement, with counts that recompute (§9.7). | `body/period_summary` |
| `spot_audit_request` | (draft) Operator follow-up the ledger appends for every receipt the public draw selects: it asks a source with qualification terms for session evidence on that receipt (12 §4 item 5). Carries no evidence content. | `body/spot_audit_request` |
| `spot_audit_result` | (draft) The operator's finding on a spot audit, `passed` or `failed` (12 §4 item 5). Carries no evidence content. No result by the request's deadline is a failed audit. | `body/spot_audit_result` |

Schema files are under `schemas/` with the suffix `.schema.json`. One SAMPLE example of
each kind except `job_started`, `job_lapsed` and `acceptance_policy` is in
`spec/examples/entry-<kind>.json`. SAMPLE examples of those three kinds, of both receipt and
formula body versions and of a lapse dispute, valid and invalid, are in
`spec/examples/reputation/`. Every draft kind and body version (receipt v3, job_started v2,
source_registered v2, formula_version v3 and the five draft kinds) appears in the SAMPLE chain
`vectors/sample-ledger-v3.ndjson`; there `spot_audit_request` and `spot_audit_result` appear only as
passed audits, and every spot-audit rule is exercised in the SAMPLE chain `vectors/spot-audit.json`.

**Draft in place.** The kinds and body versions marked (draft) are defined and checked by the
reference core, but no running ledger records them until the owner approves formula v3 (04 §12).
They are specified here so that implementations and reviews can be built against exact text.

Fields named `receipt`, `target`, `dispute`, `payment`, `claim`, `engagement` and `start` hold
entry hashes (`start` in a receipt v3 may be `null`, §3.7).
Fields named `agent`, `by`, `against`, `reviewer`, `from`, `to`, `org`, `member`, `retired`,
`successor` and `key` hold key ids, as do the items of `reviewers` and `parties`. `counterparty` holds a key id or a counterparty
pseudonym (§9.1 item 4). (`membership.start` is a timestamp, not a hash.)

### 3.1 Receipt fields

| Field | Meaning |
|---|---|
| `receipt_id` | the source's own opaque id for the job; unique per source |
| `source_id` | the registered source that signs |
| `agent` | key id of the agent that did the job |
| `tool`, `tool_version` | the tool used and its version, or `null` when unknown |
| `job_type`, `outcome` | as in 00 §3 |
| `duration_sec` | measured job duration, 0–604,800 |
| `tool_calls` | number of tool calls the job made, 0–100,000, or `null` when the source system does not report it (draft, owner decision 2026-12-07; for example GitHub, 12 §11). `null` means not reported, never zero |
| `tokens` | tokens the job used when measured, otherwise `null` |
| `runtime` | `{software, software_version, model}`: which agent software and model, `null` where not reported |
| `proof` | opaque reference to the session in the source system; resolves only there |
| `finished_at` | when the job finished, measured by the source |
| `source` | `production` for real work, `ledger_test` for a canonical test run |
| `task_id` | the test task for `ledger_test`; `null` for `production` |
| `terms` | `{profile, countersign_days}`: the completion profile the outcome was judged by (§3.4) and the countersign window in days, 1–30 (§3.3) |

A receipt MUST be signed by its source system. A receipt states facts measured by the
source; nothing the agent signs can change them (§3.2, 06).

### 3.2 Countersign

A `countersign` names the receipt and the agent, `agree` (true or false), optional
`ratings` (`usefulness`, `ease`, `reliability`, each 1–5), an optional `note` (§7.3)
and `signed_at`. It adds the agent's view; it never edits the receipt.

### 3.3 Countersign window

1. Every receipt carries `terms.countersign_days`, an integer from 1 to 30. The kit and
   the reference emitter use 7 when the parties did not choose (`WINDOW.default_days`).
2. A receipt's window is `terms.countersign_days` plus the `add_days` of its
   `window_extension` entries. Its deadline is `recorded_at` + window × 86,400 seconds,
   written in the same timestamp format.
3. A `countersign` is accepted only if the time the ledger records it is before the
   deadline. The check uses the entry's own `recorded_at`, so a replay reaches the same
   answer as the live write (03 §1.6).
4. Once the deadline has passed and the receipt has no countersign, the operator MUST
   append a `countersign_lapsed` follow-up (03 §1.5) with body
   `{v: 1, receipt, agent, window_days, at}`, where `agent` is the receipt's agent,
   `window_days` is the receipt's window (item 2) and `at` is the time the operator
   computed it.
5. A lapsed receipt counts as the source reported it, with no ratings and no note
   (04 §1). The agent can no longer countersign it; to contest it, the agent opens a
   dispute (06 §2), exactly as for any other receipt.
6. **Extensions.** A `window_extension` body is
   `{v: 1, receipt, agent, source_id, add_days, at}`, with `add_days` from 1 to 30. It
   MUST be signed by both the receipt's agent and the receipt's source: neither party can
   lengthen the window alone. A receipt has at most 2 extensions (`WINDOW.max_extensions`)
   and a window of at most 60 days in total (`WINDOW.max_total_days`). An extension is
   accepted only before the deadline it extends, and only if `at` is within 10 minutes
   of the time the ledger records it.
7. **Finishing early.** No entry is needed: a countersign before the deadline ends the
   window.

### 3.4 Job terms and completion profiles

1. `terms.profile` names a completion profile: `<job_type>/v<n>`, matching
   `^[a-z_]{1,24}/v[0-9]{1,3}$`. A profile states, for one job type and version, what
   the source records as `completed`, `partial` and `blocked`, and how long the source
   waits after the agent finishes for the outcome event.
2. The ledger MUST refuse a receipt whose profile is not published, or whose profile is
   for a different job type than the receipt's `job_type`.
3. A profile, once published, never changes. A changed rule is a new version
   (`booking/v2`); receipts keep the profile they name, so the rule a job was judged by
   can always be read.
4. The v1 profiles (normative text in `reference/js/core/profiles.ts`) are all `draft`:
   they are to be compared with human review on real jobs before they are final. The gate
   is shadow mode: a profile is marked final only when it and a person agree on at least
   95% of the jobs reviewed, and the agreement numbers are published with it.

   | Profile | Wait | Completed | Partial | Blocked |
   |---|---|---|---|---|
   | `booking/v1` | 0 | a booking exists in the source system for this job when the agent finishes | (none) | no booking exists |
   | `crm_update/v1` | 0 | the record change the job asked for is saved | (none) | nothing was saved |
   | `follow_up/v1` | 15 minutes | the message was delivered within the wait | (none) | it bounced or failed, or no delivery within the wait |
   | `payment/v1` | 7 days | the invoice was paid or the payment succeeded within the wait | the invoice was sent but not paid within the wait | the payment failed, or no invoice was sent |
   | `contract/v1` | 14 days | the contract was signed within the wait | it was viewed or questioned but not signed within the wait | it was declined, or nothing happened within the wait |
   | `code_change/v1` | 7 days | the pull request (or merge request) the job opened or updated was merged within the wait | (none) | it was closed without merging, or not merged within the wait |
   | `support/v1` | 3 days | a reply was sent to the customer, and the ticket or conversation the job handled is in the tool's resolved state at the end of the wait | a reply was sent, but it is not resolved at the end of the wait | no reply was sent to the customer within the wait, whether or not the ticket was closed |

   For `support/v1` (draft): a **reply** is a public message to the customer from the
   business's side, not an internal note, an automatic acknowledgement or the customer's own
   message; **resolved** is the tool's solved or closed state, read when the wait ends, and a
   waiting-on-customer state (pending, snoozed) is not resolved. A ticket closed without a
   reply is `blocked`. A reopen after the wait ends does not change the receipt. A source
   that cannot read the state at the end of the wait cannot report this profile.

   For `code_change/v1` (draft): the job is one pull request (or merge request); the start
   names it only by a one-way fingerprint the source can recompute from the tool's signed
   event (for GitHub, 12 §11). **Merged** is the tool's merged state with its merge time;
   the wait runs from `started_at`, and `complete_days` equals the wait, so a pull request
   not merged or closed within it lapses. A close or merge before `started_at` is not
   reported. The first close decides: a pull request closed and later reopened keeps the
   `blocked` outcome. A revert after the merge does not change the receipt.

   Job types without a profile (`voice_setup`, `other`) cannot have receipts until one
   is published.
5. **Agreeing the terms before the job.** An agent MAY include `terms` in its
   presentation (07 §4). The terms are then part of what it signs, and a source SHOULD
   put exactly those terms on the receipt. A source that cannot honour the agent's
   profile SHOULD decline to record the job rather than use other terms.

### 3.5 Automatic countersign (non-normative)

So that no person has to answer every receipt, an agent's software may countersign on its
own: it compares the receipt with what the agent recorded about the job (tool, job type,
outcome, tool version) and agrees only when every compared field matches. On any
difference it writes nothing and hands the differences and the deadline to a person. The
reference kit does this with `countersign --auto`.

### 3.6 First-party sources

Each tool in a `source_registered` body carries `first_party`: `true` when the source's
organization owns, builds or is paid by the tool. Receipts for such tools are first-party.
They count like any other receipt, but are labelled on the entry and the scorecard, and do
not make a score independent (04 §8).

### 3.7 Completion basis and goal (draft)

1. A `job_started` body with `"v": 2` and a `receipt` body with `"v": 3` carry two more terms:
   `basis` and `goal`. Both are fixed when the job starts: a receipt v3 MUST close a
   `job_started` v2 whose `basis` and `goal` are equal to its own, and a receipt v2 MUST NOT
   close a `job_started` v2.
2. `basis` says which evidence decides the outcome:

   | `basis` | The outcome is decided by |
   |---|---|
   | `measured` | the source's system of record, observing the completion profile (§3.4) |
   | `deliverable` | a counterparty system confirming an event or artifact (the source reports it) |
   | `attested` | a completion statement: the receipt, signed by its source and by the party that hired the worker (item 4), and the worker's agreeing countersign |

3. `goal` is `{ present, category }`. `present` is a boolean; `category` is one of `bookings`,
   `communication`, `revenue-operations`, `support`, `other` when `present` is true, and
   `null` when it is false. There is no goal text and no target number: the closed schema
   refuses both.
4. **Attested.** A receipt v3 with basis `attested` MUST carry a chain (§3.8), and MUST carry
   a second signature with role `attester` by the working key of the last link's `hirer`,
   which MUST be an active enrolled identity. Without it the receipt is refused. An attested
   job counts as completed (or with any recorded outcome) only once the worker has countersigned
   it agreeing (§9.2). Until then it is open; when the worker's countersign disagrees, or the
   countersign window lapses without one, it stays open and is shown as contested until a
   dispute on it is resolved (06 §2). Under formula v1 such a receipt does not count.
5. `start` in a receipt v3 is the entry hash of the `job_started` it closes, or `null`. Under a
   formula with body `v` 2 or later a production receipt v3 with `start` `null` is refused
   (refusal text `under formula v2 or later a receipt v3 must close a job_started (start may be
   null only under formula v1)`); a `ledger_test` receipt v3 has `start` `null`. Every other rule
   of §9.3 item 3 applies to a receipt v3 as to a receipt v2.
6. Every read of a receipt or a start publishes its `basis` and `goal`. Under formula v3 the basis
   weighs the job in score averages (04 §12.2); under v1 and v2 it is a label only.

### 3.8 Chain of work (draft)

1. A receipt v3 carries `chain`: `null` when the worker was hired directly, or

   ```
   { originator, responsible, links: [ { hirer, hired, relation, hirer_sig, source_sig, verified } ] }
   ```

   with 1 to 16 links. `originator`, `responsible`, `hirer` and `hired` are parties: a key id or
   a counterparty pseudonym (§9.1 item 4). `relation` is `org_hires_org`, `org_hires_agent`,
   `org_assigns_member` or `agent_hires_agent`. `hirer_sig` and `source_sig` are `null` or a
   signature object `{ role, key, sig }` with role `hirer` and `source` respectively.
2. **Shape.** The ledger MUST refuse a receipt v3 whose chain breaks any of these:
   `links[0].hirer` is `originator`; in each link `hirer` differs from `hired`; each link's
   `hired` is the next link's `hirer`; the last link's `hired` is the receipt's `agent`;
   `responsible` is `links[0].hired` (the party the originator contracted with); and every party
   of the chain (the originator, each link's `hired`, and so the worker) is different from every
   other, so a chain never loops back to a party already on it (refusal text begins
   `chain: every party`). When a party of a
   link is an enrolled identity, its type MUST match the relation (`org_hires_org`: org, org;
   `org_hires_agent` and `org_assigns_member`: org, agent; `agent_hires_agent`: agent, agent).
3. **Link message.** The hirer and the source sign the UTF-8 bytes of

   ```
   canonical({ t: "schore/chain-link/v1", receipt_id, source_id, job_type, index, hirer, hired, relation })
   ```

   where `receipt_id`, `source_id` and `job_type` are the receipt's and `index` is the link's
   position from 0. The signature is Ed25519, base64url, as in §2, but over these bytes (no
   `schore:v1:` prefix: a link signature can never be replayed as an entry signature).
4. **Signatures.** A present `hirer_sig` MUST verify with the working key of the enrolled
   identity `hirer` (refused when the hirer is not enrolled); a present `source_sig` MUST verify
   with the receipt's source key. An invalid signature is refused in every case.
5. **Verified.** `verified: true` REQUIRES an active enrolled `hirer`, a valid `hirer_sig` and a
   valid `source_sig`; otherwise the receipt is refused (refusal texts end with
   `marking a link verified without the hirer's signature is refused` and
   `marking a link verified without a source signature is refused`). `verified: false` is an
   asserted, unverified link: it is shown, and it gives no party any standing or record weight.
6. **Credit.** The worker (`agent`) earns the outcome exactly as without a chain. A hirer on a
   verified link earns only a selection-record figure: the outcomes of work it delegated
   (05 §9.1). No party's own work figures ever include the worker's job. A party named only as a
   link's `hired` (and not as the hirer of a verified link or as the worker) signed nothing on
   the receipt: it earns no selection record, and the job is not between it and anyone for pair
   history or period summaries (05 §10.2).
7. **Reads.** An entry read carries a fixed-size chain summary
   `{ originator, responsible, worker, links, verified_links }` (link counts) and omits the
   links from the body it shows, saying so with `body_complete: false`; the full links are
   returned only on request (07). A 16-link chain costs a default entry read no more than a
   1-link chain.

## 4. Canonical serialization

`canonical(v)` is RFC 8785 (JSON Canonicalization Scheme) restricted to the values a
body may hold:

1. `null`, `true`, `false` as literals.
2. Numbers MUST be integers in the IEEE-754 safe range (|n| ≤ 2^53 − 1), written in
   decimal without exponent, sign only when negative. A non-integer number in a body
   MUST be refused; it is never rounded.
3. Strings as ECMAScript `JSON.stringify` writes them (RFC 8785 §3.2.2.2).
4. Arrays in order, comma-separated, no whitespace.
5. Objects with property names sorted by their UTF-16 code units (RFC 8785 §3.2.3),
   no whitespace. A property whose value is absent is omitted; `null` is kept.

Conformance: the `canonical` items in `vectors/test-vectors.json`.

## 5. Authorization rules

A write is accepted only if its body validates against its schema, every rule below for
its kind holds against the chain so far, and its signatures satisfy §6. "Active" means
enrolled and neither retired nor compromised (01 §6). Every write needs a genesis entry
before it, except the genesis itself.

| Kind | The ledger MUST refuse it when |
|---|---|
| `ledger_genesis` | a genesis entry already exists |
| `formula_version` | its `version` is not greater than the latest formula's `version`; or its body `v` is lower than the body `v` of the latest formula (refusal text `formula body version cannot step back`): once a ledger uses formula v2 it never returns to v1 |
| `source_registered` | `source_id` is already registered; the source key is already a source key or an identity key |
| `identity_enrolled` | any rule of 01 §3.4 fails |
| `receipt` | the source is not registered, or not registered for `tool`; the agent is not active (for a body with `"v": 2` the agent's status is judged as in §9.3 item 3 instead); `finished_at` precedes the agent's `enrolled_at`; the source already has a receipt with this `receipt_id`; `source` is `ledger_test` without `task_id`, or `production` with one; `terms.profile` is not a published profile, or is for another job type (§3.4); while the latest formula's body `v` is 2, a body with `"v": 1` and `source` `production` (§9.3 item 6); and, for a body with `"v": 2`, any condition of §9.3 item 3 |
| `job_started` | the source is not registered, or not registered for `tool`; the agent is not active; `started_at` precedes the agent's `enrolled_at`; the source already has a start with this `start_id`; `terms.profile` is not a published profile, or is for another job type (§3.4); `counterparty` equals `agent` (§9.1 item 5); `started_at` is more than 600 seconds from the time the entry is recorded (§9.1 item 3); `counterparty` is a key id of an identity that is not enrolled or not active (§9.1 item 2) |
| `job_lapsed` | the start does not exist; `agent` is not the start's agent; a receipt names the start; a `job_lapsed` already names the start; `complete_days` is not the start's `terms.complete_days`; `at` is before the start's completion deadline (§9.2 item 1); `at` is more than 600 seconds from the time the entry is recorded; or the body differs from the follow-up the rules compute at this position (03 §1.5) |
| `countersign` | the receipt does not exist; `agent` is not the receipt's agent; the receipt is already countersigned; a `countersign_lapsed` exists for the receipt, or the time the entry is recorded is at or after the receipt's deadline (§3.3); `agree` is false and `ratings` is not null; the agent is not active |
| `countersign_lapsed` | the receipt does not exist; `agent` is not the receipt's agent; the receipt is countersigned or already lapsed; `window_days` is not the receipt's window (§3.3 item 2); `at` is before the deadline (§3.3); or the body differs from the follow-up the rules compute at this position (03 §1.5) |
| `window_extension` | the receipt does not exist; `agent` or `source_id` is not the receipt's; the receipt is countersigned or lapsed; it already has 2 extensions; the window would exceed 60 days; `at` or the time the entry is recorded is at or after the deadline; `at` is more than 10 minutes from the time the entry is recorded |
| `flag` | the target entry does not exist; `by` is not active |
| `spot_audit_request` (draft) | the receipt does not exist; `source_id` is not the receipt's source; the source has no qualification terms (§5.1); the public draw (12 §4 item 3) does not select the receipt at the rate for its recorded time (the probation rate inside any probation period, the first or one a failed audit started); the receipt already has a `spot_audit_request`; the body differs from the follow-up the rules compute at this position (03 §1.5); `answer_days` is not the current answer window (14 days, a starting value); `at` is more than 600 seconds from the time the entry is recorded |
| `spot_audit_result` (draft) | the request does not exist; it already has a result; the time the entry is recorded is at or after the request's deadline (its recorded time plus `answer_days` days), because by then no answer has made it a failed audit; `at` is more than 600 seconds from the time the entry is recorded |
| `dispute_opened` | the target is neither a receipt nor a `job_lapsed` nor a failed spot audit (12 §4 item 5); the claim is `lapse_not_agent_fault` and the target is a receipt, or the claim is another value and the target is a `job_lapsed`; the target's latest dispute is not resolved; `by` is neither the target's agent (who must be active) nor the key id of the target's source. For a `job_lapsed`, the target's agent and source are those of its start (06 §2). (draft) A spot audit is disputed through its `spot_audit_result`, or through its `spot_audit_request` when it has no result; the ledger refuses it when the claim is not `audit_result_wrong` (and `audit_result_wrong` on any other target); `proposed_outcome` is not null; the audit passed, or has no result and its deadline has not passed; the audit already has a dispute (one dispute per audit: appeal the decision instead); `by` is not the key id of the audited source |
| `review_decision` | the dispute is not in review for that `round`; the reviewer is not on its panel or has already decided; `corrected_outcome` is set for a decision other than `correct`, or missing for `correct`; the decision is `correct` on a spot-audit dispute (draft: a spot audit has no outcome to correct); the reviewer is not active |
| `appeal` | the dispute is not resolved; it was already appealed; `by` is not a party (the target's agent, active, or its source's key id; for a spot-audit dispute (draft), the audited source's key id or the operator's key id, and the operator may appeal no other dispute) |
| `panel_drawn` | the dispute is not awaiting a panel for that `round`; or the body differs from the follow-up the rules compute at this position (03 §1.5) |
| `dispute_resolved` | the dispute is not in review for that `round`; for a dispute on an attested receipt (draft, 06 §7.1), `at` is at or after the round's 30-day deadline or more than 10 minutes from when the entry is recorded; or the body differs from the follow-up the rules compute at this position (03 §1.5) |
| `exposure` | `key` is not an enrolled identity |
| `checkpoint` | `seq`, `entries` and `head_hash` do not name the current head (03 §4) |
| `recall_notice` | a recall already exists for the same `tool`, `job_type` and `version`; or the body differs from the follow-up the rules compute at this position (03 §1.5) |
| `handoff` | `from` equals `to`; the receipt does not exist or does not belong to `to`; the receipt already has a handoff; either agent is not active. A handoff names a receipt, never a start, and changes no `agent` field (§9.3 item 5) |
| `subscription` | the agent is not active |
| `retirement` | any rule of 01 §6.2 fails; a named successor has not signed (refusal reason: "a retirement that names a successor needs the successor's own signature") |
| `membership` | either party is not active; `org` is not of type `org`; `member` is not of type `agent`; the pair already has a current membership |
| `membership_end` | the pair has no current membership; `by` is neither the org nor the member |
| `acceptance_policy` | `org` is not active or not of type `org`; `version` is not exactly 1 more than the latest version for (`org`, `policy_id`), or not 1 when there is none; an entry of `probation.allowed_profiles` is not a published profile |
| `payment` | the receipt does not exist; `source_id` is not the receipt's source; the receipt already has a payment; the receipt is a `ledger_test` run |
| `refund` | the payment does not exist; it is already refunded; `source_id` is not the payment's receipt's source |
| `receipt` (`"v": 3`, draft) | every rule above for a receipt; §3.7 items 1, 4 and 5; any rule of §3.8 items 2, 4 and 5 |
| `source_registered` (`"v": 2`, draft) | every rule above; §5.1 items 2 and 3 |
| `claim_filed` (draft) | the target is not a receipt, or is a `ledger_test` run; `by` equals `against`; the standing rules of 06 §7 item 2 fail; `by` already has an open claim on the same target; `by` is not active or `against` is not enrolled; `at` is more than 10 minutes from the time the entry is recorded |
| `claim_panel_drawn`, `claim_expired`, `dispute_expired` (draft) | the claim or dispute is not open (a claim panel: the claim already has one; a dispute: not in that `round`, or its target is not an attested receipt); an expiry before its 30-day deadline, or a claim panel drawn at or after it; an `at` more than 10 minutes from when the entry is recorded; or the body differs from the follow-up the rules compute at this position (03 §1.5) |
| `claim_resolved` (draft) | the claim does not exist or is already resolved; no panel is drawn, or `reviewers` is not exactly the drawn panel in drawn order (06 §7 items 3-4); `at` is at or after the claim's deadline (06 §7 item 5); the reviewers break 06 §7 item 3; `at` precedes the claim's `at`, or is more than 10 minutes from the time the entry is recorded |
| `engagement` (draft) | the two parties are equal, not enrolled or not active; `pair_kind` does not match their identity types; `job_types` repeats a type; the pair already has an engagement with this `engagement_id`; `at` is more than 10 minutes from the time the entry is recorded |
| `engagement_state` (draft) | any rule of §9.6 items 3–5 fails |
| `period_summary` (draft) | any rule of §9.7 item 2 fails |

### 5.1 Source qualification (draft)

1. A `source_registered` body with `"v": 2` has every v1 field and two more:
   `qualification` = `{ path, domain, probation_days, audit_rate_ppm,
   post_probation_audit_rate_ppm }` and `commitments`, the SHA-256 (hex) of the commitments text
   the source signed. `path` is `self_serve` (the source proved control of `domain`) or
   `operator` (the operator reviewed it). `domain` is a lowercase DNS name or `null`;
   `probation_days` is 0–3,650; both rates are 0–1,000,000 parts per million.
2. The ledger MUST refuse a v2 body when `path` is `self_serve` and `domain` is `null`, or when
   `post_probation_audit_rate_ppm` exceeds `audit_rate_ppm`.
3. For `path` `self_serve` the ledger MUST also refuse the body when a registered source already
   has the same `domain` (one self-serve source per proven domain). For any path the ledger MUST
   refuse a body naming a tool id already registered to a self-serve source: from then on that tool
   id is reported by that source alone, and sources that reported on it before keep their
   registrations. A self-serve body may name a tool id that only operator-path or version 1 sources
   report on: the tool's maker, once it proves its domain, joins them as a source of that tool
   (owner decision 2026-12-08); which ids it may claim is a write-path rule (12 §2.5 item 2). Both
   rules are functions of the chain, so a replay decides them exactly as the writer did.
4. **New source.** Until `approved_at + probation_days`, every read of the source and of its
   receipts carries `source_status: { new_source: true, probation_until }` and the words
   "new source". A v1 source carries `{ new_source: false, probation_until: null }`.

## 6. Signer table

| Kind | Required signatures (role → key) |
|---|---|
| `ledger_genesis` | `operator` → `body.operator_key` (the operator key from then on) |
| `formula_version`, `countersign_lapsed`, `job_lapsed`, `panel_drawn`, `dispute_resolved`, `recall_notice`, `exposure`, `checkpoint` | `operator` → operator key |
| `source_registered` | `operator` → operator key, and `source` → `body.source_key` |
| `identity_enrolled` | `agent` → `body.agent_key`, and `recovery` → `body.recovery_key` |
| `receipt`, `payment`, `refund` | `source` → the registered key of `body.source_id` |
| `countersign`, `subscription` | `agent` → key of `body.agent` |
| `flag` | `agent` → key of `body.by` |
| `dispute_opened`, `appeal` | `agent` → key of the target's agent, or `source` → key of the target's source, whichever `body.by` names (for a `job_lapsed`, the agent and source of its start; for a spot audit (draft), `source` → key of the audited source only; an `appeal` of a spot-audit dispute may instead be signed `operator` → operator key, when `body.by` is the operator's key id); on an attested receipt (draft) also `attester` → key of the last chain link's `hirer`, when `body.by` names it (06 §7.1) |
| `claim_panel_drawn`, `claim_expired`, `dispute_expired`, `spot_audit_request`, `spot_audit_result` (draft) | `operator` → operator key |
| `review_decision` | `reviewer` → key of `body.reviewer` |
| `handoff` | `from` → key of `body.from`, and `to` → key of `body.to` |
| `window_extension` | `agent` → key of `body.agent`, and `source` → the registered key of `body.source_id` |
| `job_started` | `source` → the registered key of `body.source_id`, and `agent` → key of `body.agent`, and, when `body.counterparty` is a key id, `counterparty` → the working key of that identity (§9.1 item 2) |
| `acceptance_policy` | `org` → key of `body.org` |
| `retirement` | `recovery` → the retired identity's recovery key, and, when `body.successor` is not `null`, `successor` → the working key of `body.successor`, in that order (01 §6 item 1) |
| `membership` | `org` → key of `body.org`, and `member` → key of `body.member` |
| `membership_end` | `party` → key of `body.by` |
| `receipt` v3 with basis `attested` (draft) | `source` → the registered key of `body.source_id`, and `attester` → key of the last chain link's `hirer` (§3.7 item 4) |
| `claim_filed` (draft) | `claimant` → key of `body.by` |
| `claim_resolved` (draft) | `operator` → operator key, and `reviewer_1` … `reviewer_n` → keys of `body.reviewers`, in list order (06 §7 item 4) |
| `engagement`, `period_summary` (draft) | `party_a` → key of `body.parties[0]` (of the engagement), and `party_b` → key of `body.parties[1]` |
| `engagement_state` (draft) | with `by` `null`: `party_a` and `party_b` as for `engagement`; with `by` a party: `party` → key of `body.by` (§9.6 item 4) |
| `presentation` (not in the chain) | the agent's working key (07 §4) |
| `record_statement` (not in the chain) | `operator` → operator key (05 §4) |
| `witness_observation` (not in the chain) | the witness's own key (03 §7) |

The operator signs only what the operator states: the ledger's configuration, its
follow-ups and checkpoints. It never signs on behalf of a source, an agent or a reviewer.

## 7. Metadata only

### 7.1 Rule

The chain carries event types and performance numbers. A body MUST NOT carry, in any
field, any of these classes of data:

1. names of people, or of customers of a business;
2. contact details: email addresses, phone numbers, postal addresses, handles;
3. message, call, document or session content;
4. credentials of any kind: passwords, API keys, tokens, private keys, passphrases;
5. account, card, government or other identifying numbers;
6. a business's prices, amounts or other commercial terms;
7. links or locators that resolve to any of the above.

### 7.2 By construction

The rule is enforced by the schemas, not by review: every body is a closed allow-list of
fields, and every string field is an enum, a key id, a hash, a timestamp, a short slug or
version (`^[a-z0-9][a-z0-9._-]{0,47}$` and similar), or an opaque reference
(`^[A-Za-z0-9_:.-]{1,64}$`) that resolves only inside the system that issued it. Labels
(identities, 1–40 characters) and names (tools and sources, 1–60 characters) are
restricted to letters, digits, spaces and a few punctuation marks. Payment amounts never
enter the chain (§8).

### 7.3 The note

`countersign.note` is the only free-text field. It MUST be at most 200 characters and
MUST be refused when it looks like an email address, a link, a run of digits that could
be a phone, account or ID number, a price or amount, or contains `<`, `>`, `{` or `}`.
The patterns are in `schemas/defs.schema.json#/$defs/note`. A reader SHOULD still treat
the note as untrusted text.

## 8. Private context

1. Three write kinds carry a `private` object next to the body. The operator keeps it,
   MUST NOT export it, and MUST NOT publish any of it except as an aggregate above the
   minimum cohort, labeled as not recomputable from the export (05 §3).

   | Kind | Private context (schema `schemas/private/<kind>.schema.json`) |
   |---|---|
   | `receipt` | `workspace` (a salted pseudonym of the business, never its name), `reviews_enabled`, `errors` (`count`, `recoverable`), or `errors: null` when the source system does not report errors ("not reported", draft; never an invented zero). An object is a measured count: `{count: 0, recoverable: 0}` means the source counted and found none |
   | `payment` | `amount_minor` (integer, minor currency units), `currency`, `workspace` |
   | `subscription` | `webhook_url` where recall notices are delivered |

2. A write of one of these kinds MUST carry its private context; any other kind MUST NOT.
3. When a receipt's private context says `reviews_enabled: false`, the business has opted
   out of agent reviews and the ledger MUST refuse the receipt without recording anything.

## 9. Jobs and acceptance policies (draft)

This section defines the job lifecycle used by formula v2 (04 §1.1): a job starts with a
`job_started` signed by both parties, and ends with a version 2 receipt or a `job_lapsed`. It
also defines the `acceptance_policy` entry. A version 1 receipt (§3.1) keeps its meaning: it is
a job with an implicit start.

### 9.1 Job start (draft)

1. A `job_started` body is

   ```
   { v: 1, start_id, source_id, agent, tool, job_type, counterparty,
     terms: { profile, countersign_days, complete_days }, started_at }
   ```

   | Field | Value |
   |---|---|
   | `start_id` | the source's own opaque id for the job (`ref`); unique per source. Starts and receipts are separate namespaces: a `start_id` may equal a `receipt_id` of the same source |
   | `source_id` | the registered source (`slug`) |
   | `agent` | key id of the agent that will do the job |
   | `tool` | the tool (`slug`) the source reports on |
   | `job_type` | as in 00 §3 |
   | `counterparty` | the party the job is for (item 4) |
   | `terms.profile` | a published completion profile for `job_type` (§3.4) |
   | `terms.countersign_days` | integer 1–30, the countersign window of the outcome receipt (§3.3) |
   | `terms.complete_days` | integer 1–30, the days the job has to reach an outcome receipt (§9.2) |
   | `started_at` | timestamp |

2. A `job_started` MUST be signed by the source (role `source`, the registered key of
   `source_id`) and by the agent (role `agent`, the key of `agent`). When `counterparty` is a
   key id, it MUST also be signed by that identity (role `counterparty`, its working key),
   which MUST be enrolled and active; the signatures are then in the order source, agent,
   counterparty. A counterparty pseudonym needs no third signature. Neither party can start a
   job in the other's name, and no identity can be named as a counterparty without its
   consent.
3. **Time.** `started_at` MUST NOT precede the agent's `enrolled_at`, and MUST be within 600
   seconds (10 minutes) of the time the entry is recorded, in either direction. This is the
   rule of `window_extension.at` (§3.3 item 6). It prevents back-dated starts.
4. **Counterparty.** `counterparty` is one of:
   - a key id (`^sc1[a-z2-7]{26}$`), when an identity on this ledger commissioned the job.
     That identity co-signs the start (item 2). Only these counterparties take part in the
     ring rule (04 §10.4); or
   - a **counterparty pseudonym** matching `^cp_[a-z2-7]{26}$`: `"cp_"` followed by the first
     26 characters of lowercase RFC 4648 base32 (no padding) of
     `HMAC-SHA256(counterparty key, business id)`. The counterparty key is a secret the source
     holds and never publishes; the business id is the source's own internal id for the
     business. The counterparty key MUST be separate from the salt of the private `workspace`
     pseudonym (§8), which stays private; the counterparty pseudonym is a different value
     and is public (item 6). A source MUST use one counterparty key for all its pseudonyms,
     so that one business has one pseudonym per source. A pseudonym MUST NOT be computed
     from a name or a contact detail. No second party signs a pseudonym: the ledger relies
     on the registered source, which is approved and audited, for the pseudonym to stand for
     the business it says it does.
5. `counterparty` MUST NOT equal `agent`, whatever the source. The refusal text is
   `counterparty may not be the agent itself`.
6. `counterparty` is public metadata: it is in the body, the export and every read of the
   entry. It names no person and no business (§7). **Open owner decision:** the scope of the
   pseudonym, and with it the byte encoding of item 4 (the HMAC input and the base32 form).
   As written, it is per source, so one business served by two sources has two pseudonyms
   and can be counted twice in `distinct` (04 §10.3). A pseudonym shared across sources
   would need a shared key and possibly another encoding. Not decided here.
7. The job is **open** from its start until a version 2 receipt (§9.3) or a `job_lapsed`
   (§9.2) names it.

### 9.2 Lapsed (abandoned) (draft)

1. The **completion deadline** of a start is its entry's `recorded_at` +
   `terms.complete_days` × 86,400 seconds, written in the timestamp format of §1.
2. Once the deadline has passed and no receipt names the start, the operator MUST append a
   `job_lapsed` follow-up (03 §1.5) with body `{v: 1, start, agent, complete_days, at}`.
   `start` is the start's entry hash; `agent` and `complete_days` are the start's; `at` is
   the time the operator computed it, and MUST be within 600 seconds of the time the entry
   is recorded, in either direction. The follow-up is computed whatever the formula version,
   and whatever the agent's status: a retired or compromised identity's open starts still
   lapse against that identity (06 §2 item 7).
3. Among the follow-ups due at one position, `job_lapsed` entries come first, ordered by the
   start's `seq` ascending, before any `countersign_lapsed` (03 §1.5).
4. After a `job_lapsed`, the job's outcome is **lapsed (abandoned)**, data value `lapsed`. No
   receipt can name the start any more (§9.3). The lapse can be disputed (06 §2, claim
   `lapse_not_agent_fault`).
5. **Naming.** Public text always writes this outcome "lapsed (abandoned)", and the
   receipt-level `countersign_lapsed` (§3.3) "countersign lapsed". Neither is shortened to
   "lapsed". Read API fields are `lapsed_abandoned` and `countersign.lapsed`.

### 9.3 Receipt version 2 (draft)

1. A `receipt` body with `"v": 1` keeps exactly its meaning (§3.1). Readers treat it as a
   legacy job with an implicit start: no `counterparty` and no `started_at` (04 §1.1).
2. A `receipt` body with `"v": 2` has every field of §3.1 and one more, `start`: the entry
   hash of a `job_started`.
3. The ledger MUST refuse a version 2 receipt when any of these holds:
   - no `job_started` has the entry hash `start`;
   - `agent`, `source_id`, `tool` or `job_type` differs from the start's;
   - another receipt already names the same `start` (refusal text
     `this job already has an outcome receipt`);
   - a `job_lapsed` names the start (refusal text
     `job lapsed (abandoned) at <at>; to contest it, dispute the lapse with evidence`, where
     `<at>` is the `job_lapsed` body's `at`);
   - no `job_lapsed` names the start yet, but the time the entry is recorded is at or after
     the start's completion deadline (§9.2 item 1) (refusal text
     `job's completion window closed at <deadline>; it is lapsed (abandoned). To contest it,
     dispute the lapse with evidence.`). This mirrors the countersign deadline (§3.3);
   - `terms` is not equal to `{profile, countersign_days}` of the start's terms;
   - `finished_at` precedes the start's `started_at`, or is more than 600 seconds after the
     time the entry is recorded;
   - the agent was not active when the start was recorded, or the start was recorded at or
     after the earliest `exposed_at` of the agent's key (04 §1.1 item 3). Otherwise the
     receipt is accepted even if the agent has since retired: a retired agent's open starts
     can still be closed. The receipt is recorded under the retired key; a retired key
     cannot countersign, so the receipt's countersign window runs as usual and ends in a
     countersign lapse (§3.3). Whether the retired agent's successor may dispute such a job
     is an open owner decision (06 §2 item 7);
   - `source` is not `production` (refusal text
     `a v2 receipt closes a production job_started; ledger_test receipts are v1`): Ledger
     Test receipts stay version 1, so every start is production;
   - any rule of §5 for receipts fails.
4. A version 2 receipt is signed by its source, as a version 1 receipt is (§6).
5. **No re-attribution.** No mechanism can move work between identities. A receipt binds
   only to a start that the same agent key signed. No entry moves a start or a receipt from
   one identity to another: a `handoff` (§5) names an existing receipt of its `to` agent and
   records the referring agent; it never changes a receipt's or a start's `agent`, and it
   cannot name a start. A retirement links identities without moving their jobs (01 §6). The
   conformance test `tests/reputation-reattribution.test.mjs` makes each attempt against the
   reference core: a receipt naming another agent's start, a second receipt on one start, a
   receipt on a lapsed (abandoned) start, a start signed by a key other than its `agent`, a
   handoff naming a start or another agent's receipt, a lapse naming the wrong agent, and a
   start dated more than 600 seconds from its recording, and a start naming an identity as
   counterparty without its signature.
6. **Started means counted.** While the latest formula's body `v` is 2, the ledger MUST
   refuse a version 1 receipt with `source` `production` (refusal text
   `under formula v2 a production receipt must close a job_started (receipt v2)`), so every
   production job recorded after that point begins with a `job_started`. Version 1 receipts
   recorded before the formula v2 entry stay valid legacy jobs (04 §1.1).

### 9.4 Acceptance policy (draft)

1. An `acceptance_policy` body is

   ```
   { v: 1, org, policy_id, version, title, rules, probation, at }
   ```

   | Field | Value |
   |---|---|
   | `org` | key id of an identity of type `org` |
   | `policy_id` | `slug` |
   | `version` | integer 1–100,000 |
   | `title` | `name` (1–60 characters); a policy title, never a person's name |
   | `rules` | array of 1–20 rules (item 2) |
   | `probation` | `null`, or `{ rules: [rule] (1–20), allowed_profiles: [profile] (1–20), max_countersign_days: 1–30 }` |
   | `at` | timestamp |

2. A rule is a closed object with exactly these fields:

   | Field | Value |
   |---|---|
   | `job_type` | a job type, or `null` for all job types together |
   | `min_jobs` | integer 0–1,000,000, or `null` |
   | `min_completion_pct` | integer 0–100, or `null` |
   | `completion_window` | `all`, `90d` or `30d` |
   | `completion_basis` | `rate` or `range_low` |
   | `max_upheld_dispute_pct` | integer 0–100, or `null` |
   | `max_lapsed_pct` | integer 0–100, or `null`: lapsed (abandoned) ÷ started on the rule's window |
   | `trajectory` | `any`, `not_declining` or `improving` |
   | `min_countersign_pct` | integer 0–100, or `null` |
   | `min_identity_age_days` | integer 0–36,500, or `null` |
   | `accept_successors` | boolean |
   | `owner_linked` | boolean |

3. `version` MUST be exactly 1 for the first `acceptance_policy` with a given (`org`,
   `policy_id`), and exactly the previous version + 1 after that.
4. A policy is public and append-only. A later version never alters an earlier one; each stays
   readable by version. There is no unpublished filter: the check that applies a policy
   (04 §11) reads only the published body or a body the reader supplies.
5. **Metadata only.** `counterparty` is a key id or a keyed pseudonym; neither carries a name or
   a contact detail (item 4 of §9.1). `title` uses the `name` pattern. No field of §9 carries a
   price.

### 9.5 Claims (draft)

1. A `claim_filed` body is `{ v: 1, target, by, against, claim, evidence_ref, at }`. `target` is a
   receipt's entry hash; `claim` is `agent_failed` or `not_delivered` (agent-targeted), or
   `hirer_non_payment` or `hirer_blocked_work` (org-targeted). `evidence_ref` is an opaque
   reference (`ref`) that resolves only in the claimant's own systems.
2. A `claim_resolved` body is `{ v: 1, claim, reviewers, result, at }`, with `reviewers` a list of
   1–15 key ids and `result` `upheld` or `not_upheld`.
3. Operator follow-ups: `claim_panel_drawn` is `{ v: 1, claim, reviewers, seed, at }` (`seed` = the
   claim's entry hash); `claim_expired` is `{ v: 1, claim, at }`; `dispute_expired` is
   `{ v: 1, dispute, round, at }`. Each is computed by the rules of 06 §7 and §7.1 and re-derived
   like every follow-up (03 §1.5).
4. Standing, panels, deadlines and effects are in 06 §7. Neither body carries text: the closed schema keeps
   the claim to its category and its evidence reference.
5. A party files at most one claim per receipt: the ledger MUST refuse a `claim_filed` when the
   same `by` already filed one on the same `target`, open or resolved. A resolved claim cannot be
   filed again; a party that disagrees with the result has no second claim on that receipt.

### 9.6 Engagements (draft)

1. An `engagement` body is

   ```
   { v: 1, engagement_id, parties: [key id, key id], pair_kind, job_types, cadence, notice_days, basis, start, at }
   ```

   `pair_kind` is `agent_org`, `agent_agent` or `org_org`; `job_types` lists 1–7 distinct job
   types; `cadence` is `monthly`, `weekly` or `quarterly`; `notice_days` is 0–365; `basis` as in
   §3.7. Both parties sign (§6).
2. An `engagement_state` body is `{ v: 1, engagement, state, by, effective_at, at }`, with
   `state` `paused`, `resumed` or `ended` and `by` `null` or a key id. There is no reason field:
   a pause reason stays in the pair's private workspace.
3. The ledger MUST refuse an `engagement_state` when the engagement does not exist or has ended;
   when `paused` is set on an engagement that is not active, or `resumed` on one that is not
   paused; when `effective_at` precedes the engagement's last state change (or its `start`); or
   when `at` is more than 10 minutes from the time the entry is recorded.
4. With `by` `null` both parties sign, and any state may be set. With `by` a party, that party
   alone signs (role `party`), and it may only set `ended`, with `effective_at` at least
   `notice_days` days after `at` (refusal text begins `ending alone needs notice`).
5. `by` names no other key: the ledger MUST refuse a `by` that is not one of the two parties.
6. The ledger MUST refuse an `engagement` for a pair that already has an engagement sharing at
   least one job type, unless that engagement has ended with `effective_at` at or before the new
   `start` (refusal text contains `end it first`). A job is therefore inside at most one
   engagement of its pair.
7. An engagement never completes or fails. Ending it creates no lapse: each job inside it ends
   under its own completion window (§9.2).

### 9.7 Period summary (draft)

1. A `period_summary` body is

   ```
   { v: 1, engagement, period, from, to, jobs: [entry hash], counts: { jobs, completed, partial, blocked, lapsed_abandoned }, outcome, at }
   ```

   with at most 1,000 jobs and `outcome` `met`, `partly_met` or `not_met`. Both parties sign.
2. The ledger MUST refuse it when the engagement does not exist; `period` is not the number of
   the engagement's earlier summaries + 1; `from` is not before `to`; `from` precedes the
   previous summary's `to` (or the engagement's `start`); `to` is after the time the entry is
   recorded, or after the engagement's `ended` `effective_at`; `jobs` repeats an entry; an entry
   of `jobs` is not a receipt or a `job_lapsed`, is a `ledger_test` run, is not between the two
   parties (05 §10.2), is of a job type outside the engagement's `job_types`, or ended
   outside [`from`, `to`); `jobs` is not exactly the set of the pair's counted production jobs of
   the engagement's job types that ended in [`from`, `to`) as the chain stands when the entry is
   recorded (nothing missing, nothing extra; refusal text begins `the summary must list exactly
   the pair's counted jobs of the period`); `counts` differs from the counts of the listed entries (each receipt
   by its outcome, each lapse as `lapsed_abandoned`; refusal text begins
   `counts do not recompute from the referenced entries`); or `at` is more than 10 minutes from
   the time the entry is recorded.
3. `outcome` is the pair's own statement; it changes no figure. No tool-use data is on the
   public entry.

## Rationale (non-normative)

Two signatures per job (source and agent) make a fake receipt cost a fake source system
and a fake agent with a real enrollment, and every fake must then survive the dispute
process. The operator assigns order and time, but cannot invent anyone's statement.
Closed schemas make the metadata-only rule mechanical: a field that is not on the list
cannot carry anything, and a field that is on the list cannot carry prose.

A job counts from the moment both parties sign its terms, so an agent cannot improve its
completion rate by walking away from jobs that are going badly: every start ends in a
receipt or a lapse (abandoned), and both are on the chain. Two signatures on the start mean
neither side can open a job in the other's name, and binding the receipt to the start's
agent key means no work can be moved between identities. The counterparty pseudonym is keyed
with a secret the source holds, so the public chain can show how many different parties an
agent worked for without any of them being nameable from the chain.

A chain of work records who hired whom so that a hirer's choices and a worker's outcomes
stay separate: the worker is judged on the work, the hirer on whom it chose, and neither record
absorbs the other's job. A link counts only when both the hirer and the source signed it, so no
one can write themselves into someone else's work. Claims are tied to standing on a verified
link for the same reason a dispute is tied to the parties of a receipt (06 §2).
