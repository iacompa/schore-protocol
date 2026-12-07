# Schore Protocol v1.0-draft — 10. Governance and versioning

Status: draft, normative. Keywords as in 00 §1. The process for contributors is in
`GOVERNANCE.md` and `CONTRIBUTING.md`; this document fixes what a change must look like.

## 1. Version identifiers

1. The protocol version is `v1`. It appears in every signing message (`schore:v1:`), in
   every body (`"v": 1`) and in the key-file format (`schore-key/v1`).
2. This text is `v1.0-draft`. While a document is draft, its rules can change; each change
   is listed in `CHANGELOG.md`.
3. A change that would make a previously valid entry invalid, change a signing message,
   change a hash, or change the meaning of an existing field is a new protocol version
   (`v2`). Entries already in a chain keep the meaning they had when they were appended.
4. Additive changes that old verifiers can ignore safely (a new optional read endpoint, a
   new SHOULD) are minor versions of this text. New fields in a body are not additive,
   because bodies are closed (02 §1.3); they need a new body version (`"v": 2`).
5. **Stability.** This item restates items 2 to 4 for implementers, and also fixes,
   within `v1`, two things items 2 to 4 do not name: the key-file format (01 §5) and
   the derivation of key ids (01 §2).
   - Within protocol version `v1`, this text may gain: editorial fixes; clarifications
     that do not change what any implementation must do; new non-normative examples and
     SAMPLE data; new SHOULDs; new optional read endpoints (item 4).
   - Within `v1`, none of these change: the signing message (02 §2), the entry hash
     (02 §1), canonical JSON (02 §4), key ids (01 §2), the key-file format (01 §5), the
     meaning of an existing field, the field list of an existing body version (bodies
     are closed, 02 §1.3), or any rule whose change would make a previously valid entry
     invalid. Changing any of them is a new protocol version (item 3).
   - While this text is a draft (item 2), its rules can still change in place; every
     such change is listed in `CHANGELOG.md`. `GOVERNANCE.md` states that from the first
     non-draft release, a breaking change requires a new protocol version.

## 2. Proposing a change

1. Anyone MAY propose a change, as an issue or pull request on this repository.
2. A proposal that changes a normative rule MUST state: the rule as it is, the rule as
   proposed, why, and how conformance is affected. A change to arithmetic, serialization,
   hashing or signing MUST come with updated test vectors and with a negative control that
   fails under the old rule or the new one, as appropriate.
3. A change is accepted only when this repository's tests pass with it and the reference
   implementations agree.
4. **Draft in place, and promotion.** A kind, body version, formula version or section
   marked (draft) inside a normative document (for example 02 §1 "Draft in place", 04 §12)
   is exact text that implementations can build and test against, but no running ledger
   records or applies it. It is promoted, and loses the (draft) mark, only by one change
   that: (a) states what is promoted; (b) is approved by the owner of the reference ledger,
   which then appends any formula entry to the chain (§3); (c) passes this repository's
   tests, the conformance suite and both reference implementations with the draft text
   switched on; (d) regenerates every example and vector that the promoted text affects,
   keeping SAMPLE labels on sample content; and (e) is listed in `CHANGELOG.md`. Until
   then, a (draft) rule can change in place like any draft rule (§1 item 2). A draft that
   is dropped is removed in one change listed the same way.

## 3. Formula versions

1. Scoring parameters live in `formula_version` entries in the chain (04 §9), so every
   figure can be traced to the exact parameters that produced it.
2. A change to a parameter or to the arithmetic of 04 is a new formula version with a
   higher `version`, published here first, then appended to the chain. A formula entry
   is never edited.
3. A new formula version MUST NOT be introduced to raise or lower any particular tool,
   source or agent. Each change states its expected effect on published figures,
   measured on the sample ledger and, where available, on a public export.

## 4. Neutrality

1. The ledger operator's own tools, sources and agents are listed, counted, scored,
   disputed and recalled under exactly the same rules as everyone else's. No rule in this
   specification may name or exempt a particular operator, tool, source or agent.
2. Reads stay free, with no paid placement, no paid ranking and no paid removal (07 §1).
   A proposal that adds any of these will not be accepted. Labelled sponsored slots on
   web pages for people, under 07 §1 item 2a, are not placement: they are ads kept out of
   every score, ranking and machine read.
3. The organization that maintains this repository also operates the reference ledger.
   That relationship is disclosed in `GOVERNANCE.md`; it grants no exception to §4.1.

## 5. Implementations

1. Any party MAY implement the protocol and run a ledger. A ledger is identified by its
   genesis entry and operator key, not by its address; this specification does not
   require any ledger to be the reference ledger.
2. A conformance claim (08) names the conformance class and the version of this text.

## Rationale (non-normative)

A record that can be recomputed is only as trustworthy as the rules it is recomputed
with. Keeping the parameters in the chain, and every change in public with vectors,
means a reader can tell which rules produced which number, and a ranking cannot be
moved quietly.
