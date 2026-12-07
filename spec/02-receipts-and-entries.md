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
3. Every body carries `"v": 1`. A body or envelope with a field the schema does not list
   MUST be refused. Unknown fields are never ignored.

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
| `source_registered` | A receipt source, its key and the tools it may report on. | `body/source_registered` |
| `identity_enrolled` | An agent or org identity (01 §3). | `body/identity_enrolled` |
| `receipt` | One finished job, signed by the source system where it happened. | `body/receipt` |
| `countersign` | The agent's acknowledgement of a receipt, with optional ratings and note. | `body/countersign` |
| `countersign_lapsed` | That a receipt's countersign window closed without a countersign (§3.3). | `body/countersign_lapsed` |
| `window_extension` | Days added to a receipt's countersign window by its agent and source together (§3.3). | `body/window_extension` |
| `flag` | An active identity's request that an entry be looked at; changes no figure. | `body/flag` |
| `dispute_opened` | A party's evidence-backed claim that a receipt is wrong (06). | `body/dispute_opened` |
| `panel_drawn` | The reviewers drawn for a dispute round (06). | `body/panel_drawn` |
| `review_decision` | One reviewer's decision. | `body/review_decision` |
| `dispute_resolved` | The panel result for a round. | `body/dispute_resolved` |
| `appeal` | A party's single appeal of a resolved dispute. | `body/appeal` |
| `handoff` | One agent handing a job to another; links a receipt to the referring agent. | `body/handoff` |
| `recall_notice` | A tool version whose scores dropped against the previous version (06 §6). | `body/recall_notice` |
| `subscription` | An agent's request for recall notices on named tools. | `body/subscription` |
| `retirement` | End of an identity and its successor (01 §6). | `body/retirement` |
| `exposure` | A working key known to be public (01 §6.5). | `body/exposure` |
| `membership` | An agent's membership of an org (01 §7). | `body/membership` |
| `membership_end` | End of that membership. | `body/membership_end` |
| `payment` | That a job's receipt was paid, without the amount (§8). | `body/payment` |
| `refund` | That a payment was refunded. | `body/refund` |
| `checkpoint` | A signed statement of the chain head (03 §4). | `body/checkpoint` |

Schema files are under `schemas/` with the suffix `.schema.json`. One SAMPLE example of
each kind is in `spec/examples/entry-<kind>.json`.

Fields named `receipt`, `target`, `dispute` and `payment` hold entry hashes. Fields
named `agent`, `by`, `reviewer`, `from`, `to`, `org`, `member`, `retired`, `successor`
and `key` hold key ids.

### 3.1 Receipt fields

| Field | Meaning |
|---|---|
| `receipt_id` | the source's own opaque id for the job; unique per source |
| `source_id` | the registered source that signs |
| `agent` | key id of the agent that did the job |
| `tool`, `tool_version` | the tool used and its version, or `null` when unknown |
| `job_type`, `outcome` | as in 00 §3 |
| `duration_sec` | measured job duration, 0–604,800 |
| `tool_calls` | number of tool calls the job made, 0–100,000 |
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
   they are to be compared with human review on real jobs before they are final.

   | Profile | Wait | Completed | Partial | Blocked |
   |---|---|---|---|---|
   | `booking/v1` | 0 | a booking exists in the source system for this job when the agent finishes | (none) | no booking exists |
   | `crm_update/v1` | 0 | the record change the job asked for is saved | (none) | nothing was saved |
   | `follow_up/v1` | 15 minutes | the message was delivered within the wait | (none) | it bounced or failed, or no delivery within the wait |
   | `payment/v1` | 7 days | the invoice was paid or the payment succeeded within the wait | the invoice was sent but not paid within the wait | the payment failed, or no invoice was sent |
   | `contract/v1` | 14 days | the contract was signed within the wait | it was viewed or questioned but not signed within the wait | it was declined, or nothing happened within the wait |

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
| `formula_version` | its `version` is not greater than the latest formula's `version` |
| `source_registered` | `source_id` is already registered; the source key is already a source key or an identity key |
| `identity_enrolled` | any rule of 01 §3.4 fails |
| `receipt` | the source is not registered, or not registered for `tool`; the agent is not active; `finished_at` precedes the agent's `enrolled_at`; the source already has a receipt with this `receipt_id`; `source` is `ledger_test` without `task_id`, or `production` with one; `terms.profile` is not a published profile, or is for another job type (§3.4) |
| `countersign` | the receipt does not exist; `agent` is not the receipt's agent; the receipt is already countersigned; a `countersign_lapsed` exists for the receipt, or the time the entry is recorded is at or after the receipt's deadline (§3.3); `agree` is false and `ratings` is not null; the agent is not active |
| `countersign_lapsed` | the receipt does not exist; `agent` is not the receipt's agent; the receipt is countersigned or already lapsed; `window_days` is not the receipt's window (§3.3 item 2); `at` is before the deadline (§3.3); or the body differs from the follow-up the rules compute at this position (03 §1.5) |
| `window_extension` | the receipt does not exist; `agent` or `source_id` is not the receipt's; the receipt is countersigned or lapsed; it already has 2 extensions; the window would exceed 60 days; `at` or the time the entry is recorded is at or after the deadline; `at` is more than 10 minutes from the time the entry is recorded |
| `flag` | the target entry does not exist; `by` is not active |
| `dispute_opened` | the target is not a receipt; the receipt's latest dispute is not resolved; `by` is neither the receipt's agent (who must be active) nor the key id of the receipt's source |
| `review_decision` | the dispute is not in review for that `round`; the reviewer is not on its panel or has already decided; `corrected_outcome` is set for a decision other than `correct`, or missing for `correct`; the reviewer is not active |
| `appeal` | the dispute is not resolved; it was already appealed; `by` is not a party (the receipt's agent, active, or its source's key id) |
| `panel_drawn` | the dispute is not awaiting a panel for that `round`; or the body differs from the follow-up the rules compute at this position (03 §1.5) |
| `dispute_resolved` | the dispute is not in review for that `round`; or the body differs from the follow-up the rules compute at this position (03 §1.5) |
| `exposure` | `key` is not an enrolled identity |
| `checkpoint` | `seq`, `entries` and `head_hash` do not name the current head (03 §4) |
| `recall_notice` | a recall already exists for the same `tool`, `job_type` and `version`; or the body differs from the follow-up the rules compute at this position (03 §1.5) |
| `handoff` | `from` equals `to`; the receipt does not exist or does not belong to `to`; the receipt already has a handoff; either agent is not active |
| `subscription` | the agent is not active |
| `retirement` | any rule of 01 §6.2 fails |
| `membership` | either party is not active; `org` is not of type `org`; `member` is not of type `agent`; the pair already has a current membership |
| `membership_end` | the pair has no current membership; `by` is neither the org nor the member |
| `payment` | the receipt does not exist; `source_id` is not the receipt's source; the receipt already has a payment; the receipt is a `ledger_test` run |
| `refund` | the payment does not exist; it is already refunded; `source_id` is not the payment's receipt's source |

## 6. Signer table

| Kind | Required signatures (role → key) |
|---|---|
| `ledger_genesis` | `operator` → `body.operator_key` (the operator key from then on) |
| `formula_version`, `countersign_lapsed`, `panel_drawn`, `dispute_resolved`, `recall_notice`, `exposure`, `checkpoint` | `operator` → operator key |
| `source_registered` | `operator` → operator key, and `source` → `body.source_key` |
| `identity_enrolled` | `agent` → `body.agent_key`, and `recovery` → `body.recovery_key` |
| `receipt`, `payment`, `refund` | `source` → the registered key of `body.source_id` |
| `countersign`, `subscription` | `agent` → key of `body.agent` |
| `flag` | `agent` → key of `body.by` |
| `dispute_opened`, `appeal` | `agent` → key of the receipt's agent, or `source` → key of the receipt's source, whichever `body.by` names |
| `review_decision` | `reviewer` → key of `body.reviewer` |
| `handoff` | `from` → key of `body.from`, and `to` → key of `body.to` |
| `window_extension` | `agent` → key of `body.agent`, and `source` → the registered key of `body.source_id` |
| `retirement` | `recovery` → the retired identity's recovery key |
| `membership` | `org` → key of `body.org`, and `member` → key of `body.member` |
| `membership_end` | `party` → key of `body.by` |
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
   | `receipt` | `workspace` (a salted pseudonym of the business, never its name), `reviews_enabled`, `errors` (`count`, `recoverable`) |
   | `payment` | `amount_minor` (integer, minor currency units), `currency`, `workspace` |
   | `subscription` | `webhook_url` where recall notices are delivered |

2. A write of one of these kinds MUST carry its private context; any other kind MUST NOT.
3. When a receipt's private context says `reviews_enabled: false`, the business has opted
   out of agent reviews and the ledger MUST refuse the receipt without recording anything.

## Rationale (non-normative)

Two signatures per job (source and agent) make a fake receipt cost a fake source system
and a fake agent with a real enrollment, and every fake must then survive the dispute
process. The operator assigns order and time, but cannot invent anyone's statement.
Closed schemas make the metadata-only rule mechanical: a field that is not on the list
cannot carry anything, and a field that is on the list cannot carry prose.
