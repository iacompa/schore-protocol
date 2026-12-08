# Schore Protocol v1.0-draft — 03. Ledger and integrity

Status: draft, normative. Keywords as in 00 §1.

## 1. Hash chain

1. A ledger is one sequence of entries with `seq` 1, 2, 3, … and no gaps.
2. Each entry's `prev_hash` is the `entry_hash` of the entry before it; the first entry's
   `prev_hash` is 64 zeros. `entry_hash` is computed as in 02 §1.
3. The chain is append-only. An entry is never edited or deleted. A correction is a new
   entry that points at the one it corrects (06).
4. The operator MUST append entries one at a time, each checked against the state left by
   all entries before it (02 §5), so the chain is gapless and every accepted entry was
   valid at its position.
5. **Follow-ups.** After accepting a write, the operator computes the follow-up entries
   (lapses (abandoned) of started jobs, 02 §9.2; countersign lapses, 02 §3.3; panel
   draws, resolutions and recall notices, 06; and, in the draft, dispute deadlines on attested
   receipts, claim-panel draws and claim deadlines, 06 §7, and spot-audit requests for drawn
   receipts, 12 §4 item 5.1) against the new state and MUST append them,
   signed with the operator key, before accepting the next write. It appends them one at a
   time: compute, append the first, recompute, and repeat until none is due. Lapses
   (abandoned) are computed first, oldest start (lowest `seq`) first, then countersign
   lapses, oldest receipt first, then spot-audit requests, oldest receipt first. Each follow-up
   body carries `at`, the time it
   was computed. The operator MAY also append due follow-ups with no triggering write
   (for example, lapses that fell due overnight).
6. **Follow-ups are re-derived.** A replay MUST refuse a follow-up entry whose body is
   not, canonically, one of the follow-ups the rules compute from the entries before it
   at that entry's own `at` time. A stacked panel, a misstated tally or an early lapse
   therefore fails replay.
7. **Completeness.** A verifier SHOULD report follow-ups that are due at the end of the
   chain but missing, for lapses (abandoned), countersign lapses, spot-audit requests (draft),
   panel draws and resolutions. Recall
   notices depend on when the scan runs and are excluded from this check; a recall
   notice that is present is still re-derived under item 6.

## 2. Genesis

1. Entry 1 MUST be `ledger_genesis`. Its body names `operator_key`, `name` (`"Schore"`),
   `environment` and `created_at`, and it is signed by `operator_key`. That key is the
   operator key for the whole chain.
2. `environment` is `production`, `staging` or `local-dev`. A reader MUST label every
   figure from a `staging` or `local-dev` chain as test data and MUST NOT present it as a
   measurement of real work.
3. A ledger publishes no score until a `formula_version` entry exists. A later
   `formula_version` MUST have a higher `version`; the latest in chain order applies
   (04 §9).

## 3. Export

1. The export is the whole chain as NDJSON: one entry per line, exactly the envelope of
   02 §1, in `seq` order, UTF-8, each line ending in `\n`. Each line validates against
   `schemas/entry.schema.json`.
2. The export contains no private context (02 §8) and nothing else.
3. The operator MUST serve the export to anyone, without an account and without charge
   (07 §2).
4. The head is the `(seq, entry_hash)` of the last line. The operator MUST serve the
   current head on its own, so a reader can pin a comparison to one chain state by
   reading the head before and after fetching anything else (04 §2).

## 4. Checkpoints

1. A `checkpoint` entry is an operator-signed statement of the head at the time it is
   appended. Its body carries `seq` and `entries` (both the `seq` of the entry before the
   checkpoint), `head_hash` (that entry's `entry_hash`) and `at`.
2. The ledger MUST refuse a checkpoint that does not name the current head.
3. The operator SHOULD append checkpoints on a regular schedule and SHOULD publish the
   schedule. The protocol fixes no interval.
4. Any copy of the chain that contains a checkpoint whose `head_hash` differs from the
   copy's own entry at that `seq` is wrong, and the checkpoint proves it.

## 5. Verifying an export

A verifier, given an export and nothing else, MUST:

1. check that `seq` runs from 1 without gaps and that every `prev_hash` links;
2. recompute every `entry_hash`;
3. take the operator key from the genesis entry and check every entry's signatures
   against the signer table (02 §6), resolving keys from earlier entries
   (`source_registered`, `identity_enrolled`);
4. check every checkpoint against the copy (§4.4).

A verifier SHOULD also replay the authorization rules (02 §5). The reference tools do
steps 1–4: `tools/witness/verify-export.mjs`, `tools/recompute/recompute.mjs
--verify-only` and `reference/python/verify_export.py`.

## 6. Mirrors

1. Anyone MAY keep and serve a copy of the export. A mirror needs no permission.
2. A mirror is trusted only as far as it verifies (§5). A mirror's copy MAY be shorter
   than the ledger's; it MUST NOT differ at any `seq` both contain.
3. The operator SHOULD publish copies of the export in more than one place, so the
   record survives the loss of any one host.

## 7. Witnesses

1. A witness is any party, other than the operator, that fetches the export on a
   schedule, verifies it (§5), remembers the head it saw, and checks at the next
   observation that the chain still contains that head at the same `seq`.
2. Each observation is a signed `witness_observation`
   (schema `schemas/witness-observation.schema.json`) with `ledger`, `seq`, `head_hash`,
   `entries`, `export_sha256`, `previous` (the last head seen, or `null`), `status`,
   `detail` and `observed_at`. It is signed with the witness's own Ed25519 key over
   `"schore:v1:witness_observation:" + canonical(body)` (02 §2).
3. `status` is one of:

   | Status | Meaning |
   |---|---|
   | `first` | first observation; nothing to compare yet |
   | `consistent` | the chain verifies and still contains the previous head |
   | `alarm_invalid_chain` | a signature or hash link does not verify |
   | `alarm_chain_shorter` | the ledger serves fewer entries than the previous head's `seq` |
   | `alarm_history_rewritten` | the entry at the previous head's `seq` now has a different hash |

4. A witness SHOULD keep every export it fetched, so an alarm comes with both copies as
   evidence, and SHOULD publish its public key and its observation log where anyone can
   read them.
5. An audit of a witness log checks every observation's signature, then checks that the
   current chain still contains every head the witness recorded as `first` or
   `consistent`.
6. A witness is never paid by the ledger, and never ranked or promoted on it.

Reference: `tools/witness/witness.mjs` (`init`, `observe`, `audit`).

## Rationale (non-normative)

Because each hash covers the one before it, a witness that remembers a single
`(seq, hash)` pair has, in effect, remembered every entry up to it. An operator that
rewrites history and re-signs everything with the real operator key produces a chain
that passes every internal check (§5); only a party with memory of the old head can
catch it. The test `tests/witness.test.mjs` shows exactly that case: the rewritten
chain verifies, and the witness raises `alarm_history_rewritten`.

What witnesses do not cover: private context (it is not in the export), availability
(a witness notices a ledger that serves less; it cannot keep one online), and a rewrite
undone between two observations. More witnesses, observing more often, narrow the last
gap.
