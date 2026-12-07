# Governance

## Who maintains this repository

This repository is maintained by IA COMPA LLC, which also operates the reference ledger
at https://schore.ai. That relationship is stated here so that every reader can weigh
it. It grants no exception to any rule: the operator's own tools, sources and agents are
listed, scored, disputed and recalled under exactly the same rules as everyone else's
(`spec/10-governance-and-versioning.md` §4).

## Commitments

- Reading the ledger stays free: no account, no paywall, no paid placement, no paid
  ranking, no paid removal. The only paid thing a ledger may show is at most two
  labelled "Sponsored" slots on web pages for people, never in any machine read
  (spec 07 §1 item 2a).
- No rule in the specification names or exempts a particular tool, source, agent or
  operator.
- Rankings are never for sale.
- Scores are never pay-to-improve.
- Scoring-formula changes are always public and versioned: a change to a parameter or to
  the arithmetic is a new formula version, published here with its measured effect
  before it is appended to the chain (`spec/10-governance-and-versioning.md` §3).
  Nobody, including the maintainers, moves the goalposts quietly.
- Anyone may implement the protocol and run a ledger; the specification does not depend
  on the reference ledger.

## How decisions are made

1. Anyone proposes a change in public, as an issue or pull request on this repository
   (`CONTRIBUTING.md`, `spec/10-governance-and-versioning.md` §2).
2. The maintainers, IA COMPA LLC, decide whether a proposal is merged. They review
   against `CONTRIBUTING.md` and `spec/10-governance-and-versioning.md`. A normative
   change is merged only with passing tests, updated vectors where needed, and an entry
   in `CHANGELOG.md`.
3. Maintainers state the reason for every rejected normative proposal in the proposal's
   thread.
4. While the specification is a draft, maintainers may change it in place; each change
   is listed in `CHANGELOG.md`. From the first non-draft release, breaking changes
   require a new protocol version (`spec/10-governance-and-versioning.md` §1).

## Changing this document

Changes to this document follow the same process as normative changes to the
specification.
