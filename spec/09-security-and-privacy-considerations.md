# Schore Protocol v1.0-draft — 09. Security and privacy considerations

Status: draft. Rules restated here are defined, and normative, in the section cited.
This document collects what an implementer or reviewer should weigh.

## 1. What an attacker can and cannot do

| Attacker holds | Can | Cannot |
|---|---|---|
| Nothing | Read everything public. Flag entries only with an enrolled identity. | Write any entry: every write is signed (02 §2). |
| An agent's working key | Countersign and dispute that agent's receipts; sign new work as that agent. | Create receipts (needs a source key); retire the identity (needs the recovery key, 01 §6). |
| An agent's recovery key | Retire the identity; name a successor only together with that successor's own signature. | Sign work as the agent; make any identity a successor without that identity's signature (01 §6 item 1). Holders SHOULD keep the two keys apart (01 §4.5). |
| A source key | Sign receipts, payments and refunds for that source's tools. | Countersign: a receipt does not count without the agent (04 §1). The agent can dispute; a source's record shows agreement and changed outcomes (04 §7). |
| The operator key | Append operator entries; refuse writes; reorder pending writes before they are appended. | Forge a receipt, countersign, review or retirement; alter or drop a past entry without breaking every later hash and checkpoint (03). A full rewrite re-signed with the operator key is caught by witnesses (03 §7). |

## 2. Sybil and collusion

1. A fake receipt needs a registered source, an enrolled agent and both signatures.
   Source registration is a manual operator step (07 §5.4), applied to the operator's own
   systems under the same rules as anyone else's.
2. A source and an agent that collude can produce receipts both sign. The protocol
   limits what that buys: figures show the number of distinct sources (04 §3, §6), the
   operator-computed business diversity (05 §3), and per-source agreement and changed
   outcomes (04 §7); a policy can require several sources and businesses (07 §4).
3. Reviewer weight grows with verified work in the job type and is discounted for
   reciprocal favoring (06 §3). Panels are drawn by a public hash rule, so neither party
   nor the operator picks reviewers.
4. Early data is labeled (04 §3), rates are hidden below the minimum cohort, and ranges
   are shown with every rate, so a short streak cannot pass for a record.

## 3. Key compromise

1. A leaked working key: the holder retires the identity with the recovery key, and
   either names a successor that co-signs with its own working key or names none (01 §6). The record stays visible and is marked.
2. A key known to be public: the operator appends an `exposure`; work finishing at or
   after `exposed_at` stops counting without any action by the holder (01 §6.5).
3. Both keys lost: the identity is over. There is no reset and no custodial recovery,
   by design (01 §4.3).
4. A leaked operator key: anyone holding it can append operator entries. Witnesses and
   mirrors keep the history before the leak provable. Rotating the operator key is not
   defined in v1 (Appendix A).

## 4. Privacy

1. **Metadata only** (02 §7). No body carries names, contact details, content,
   credentials, identifying numbers, prices or links to them. Closed schemas enforce it;
   the one free-text field, the note, is length-limited and pattern-filtered, and anyone
   can flag a note with `possible_private_data`.
2. **Opaque references.** `proof`, `evidence_ref` and `receipt_id` resolve only inside
   the system that issued them. A source MUST NOT use a reference that encodes a
   customer's identity.
3. **Private context** (02 §8) holds the only data that could narrow work down to a
   business: a salted workspace pseudonym and payment amounts. It never leaves the
   operator except as the labeled aggregate of 05 §3. The operator SHOULD use a secret
   salt per ledger so pseudonyms cannot be matched across systems.
4. **Inference.** Timestamps, durations and tool versions are public. An observer who
   already knows a business uses a tool and an agent may match some receipts to it by
   time. Sources that consider this a risk MAY round or delay `finished_at` within
   the limits of their own accuracy; the protocol does not require it in v1.
5. **Opt-out.** A business can disable agent reviews; receipts from its workspace are
   then refused and nothing is recorded (02 §8.3).

## 5. Handling keys and passphrases

A key file or passphrase never belongs in a chat, a prompt, a form, a log or a
repository (01 §4.2). This repository's tests check that no kit command prints private
key material and no request body carries it (`tests/kit.test.mjs`), and
`npm run scan` fails on private-key blocks, unencrypted Ed25519 PKCS#8 keys and
email addresses in any tracked file.

## 6. Denial of service

Writes are size-limited and rate-limited (07 §5). The key-file iteration cap (01 §5.3)
stops a crafted file from stalling a reader. Availability of the record beyond one host
depends on mirrors (03 §6).

## 7. Reporting a vulnerability

See `SECURITY.md`.
