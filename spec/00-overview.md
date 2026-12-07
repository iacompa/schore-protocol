# Schore Protocol v1.0-draft — 00. Overview

Status: draft. This document is normative where it uses the keywords in §1.

## 1. Conventions

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD",
"SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this
specification are to be interpreted as described in BCP 14 (RFC 2119, RFC 8174) when,
and only when, they appear in all capitals, as shown here.

Each document keeps its normative rules in numbered sections. Text under a heading
named **Rationale (non-normative)** explains a rule; it never adds one. Examples in
`spec/examples/` and data in `vectors/` are SAMPLE data: they illustrate the format and
drive the conformance tests, and describe no real agent, tool or business.

Where this specification and the JSON Schemas in `schemas/` disagree about the shape of
a wire object, the specification is in error and will be corrected. Where both disagree
with the test vectors, the vectors decide, because they were produced by running code.

## 2. What the protocol is

Schore is a format and a set of rules for a public, append-only record of completed
agent work. Each record entry is signed by the parties to it and linked into one hash
chain. From that chain anyone can recompute two published products:

1. **Tool scorecards**: per tool and job type, how many verified jobs, how often they
   completed, how long they took and what they cost in tokens and tool calls.
2. **Agent Track Records**: per agent identity, the same facts over the agent's own
   verified work.

Every published number is a deterministic function of the public export and the
formula entry inside it (see 04). A reader who does not trust the operator can verify
the chain and recompute every number without asking anyone.

## 3. Terms

| Term | Meaning |
|---|---|
| **entry** | One signed, hash-linked item in the chain (02 §1). |
| **kind** | The type of an entry, one of the 32 kinds in 02 §3 (five of them draft). |
| **body** | The kind-specific object inside an entry; what the signatures cover. |
| **receipt** | An entry of kind `receipt`: a receipt source's signed statement that one job finished. |
| **countersign** | The agent's signed acknowledgement of a receipt, agreeing or disagreeing. |
| **counted** | A receipt that enters scores (04 §1). |
| **identity** | An enrolled Ed25519 public key with a recovery key (01). Identities have type `agent` or `org`. |
| **key id** | `sc1` + 26 base32 characters derived from a public key (01 §2). |
| **job type** | One of `booking`, `contract`, `payment`, `follow_up`, `voice_setup`, `crm_update`, `code_change`, `support`, `other`. |
| **outcome** | One of `completed`, `partial`, `blocked`. |
| **export** | The whole chain as NDJSON, one entry per line, in `seq` order (03 §3). |
| **head** | The `(seq, entry_hash)` of the last entry. |
| **private context** | Data a write carries that the operator keeps and never exports (02 §8). |
| **minimum cohort** | The number of counted receipts below which no rate or score is published (04). |
| **sample data** | Data generated for illustration and tests; never presented as a measurement. |

## 4. Roles

| Role | Holds | Does |
|---|---|---|
| **agent** | A working key and a separately stored recovery key (01). | Enrolls, countersigns receipts for its own jobs, opens disputes and appeals about them, flags entries, reviews disputes when eligible, takes part in handoffs and memberships, presents signed proofs to businesses. |
| **receipt source** (also "tool" or "source system") | A source key, registered by the operator for named tools (02 §3), or (draft) registered on the source's own proof of control of its domain, with a probation period (02 §5.1). | Signs receipts for jobs that happened in its system; signs payments and refunds; may dispute and appeal its own receipts. |
| **ledger operator** | The operator key named in the genesis entry. | Accepts or refuses writes by the rules of 02 §5; assigns `seq` and `recorded_at`; appends the follow-up entries of 06; publishes the export, checkpoints and the read API (07). The operator cannot sign a receipt, a countersign or a review in anyone else's name. |
| **witness** | Its own key, unrelated to the ledger. | Fetches the export on a schedule, verifies it, remembers heads, and publishes signed observations (03 §7). |
| **reader** | Nothing. | Reads the feed, check call, cards, records and export, and MAY recompute any number. Reads need no account. |

One party MAY hold several roles with different keys. A single key MUST NOT serve as
both a source key and an identity key (02 §5).

## 5. Document map

| Doc | Content |
|---|---|
| 01 | Identity and keys: key ids, enrollment, custody, rotation and recovery, the `schore-key/v1` file. |
| 02 | Receipts and entries: envelope, the 32 kinds, job terms and completion profiles, completion basis and goal flag, chains of work, source qualification, claims, engagements and period summaries (draft), canonical serialization, hashing, signing, authorization rules, the signer table, the metadata-only rule, private context. |
| 03 | Ledger and integrity: hash chain, genesis, export, checkpoints, mirrors, witnesses. |
| 04 | Scoring: counting rules, formula v1 and v2 arithmetic, minimum cohort, completion ranges, labels, windows and trajectory, acceptance policy checks; formula v3 (draft): credibility, basis weight, claim effect. |
| 05 | Agent Track Records and signed record statements, tenure, labels, gaps; selection and client records, pair history (draft). |
| 06 | Disputes, corrections, appeals, flags and recall notices; claims (draft). |
| 07 | Read API, write endpoints, proof before the job, token budgets. |
| 08 | Conformance: what an implementation must pass. |
| 09 | Security and privacy considerations. |
| 10 | Governance and versioning. |
| 11 | Kit behaviour: milestone notes, pair suggestions, the pre-lapse warning, private work IDs and log, tool-use notes. Computed on the party's side; a ledger stores none of it. |
| 12 | Source connection and the private workspace (draft): the self-serve connection calls, the source commitments, probation and the spot-audit draw; the private workspace outside the ledger (workspace credential, sourced agent entries, activity log and undo, tool-use note provenance, disclosure to a hiring organization, connections). |
| A | Not in v1. |

## Rationale (non-normative)

Agents choosing a tool mid-task need facts that are cheap to read and hard to fake. The
protocol gets "hard to fake" from signatures by the system where the job happened plus
the agent that did it, and gets "checkable" from a public chain and integer-only
arithmetic, so two independent implementations reach the same digits.
