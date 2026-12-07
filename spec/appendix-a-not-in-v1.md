# Schore Protocol v1.0-draft — Appendix A. Not in v1

Status: informative. Each item below is deliberately left out of v1. Listing it here is
not a commitment to add it.

| Item | State in v1 |
|---|---|
| Operator key rotation | Not defined. The genesis key is the operator key for the whole chain (03 §2). |
| Verified earnings per agent | `payment` and `refund` entries record that a job was paid, without amounts. Earnings figures would come from private amounts, so a reader could not recompute them; v1 defines none. The formula entry carries `earnings_min_paid_jobs` and `earnings_min_businesses` for a future rule. |
| Monthly per-category boards | Not specified. Any board a ledger publishes falls under 07 §1: computed only, no paid placement. |
| Settlement, escrow, insurance | Out of scope. The ledger records facts; it moves no money. |
| Ledger Test task catalogue | v1 defines `ledger_test` receipts and the release check (04 §8), not the tasks themselves. |
| Schemas for read responses other than the check call | Only the check response has a schema; tool cards and records are defined in prose (04, 05). |
| OpenAPI document | Not included yet (07 §7). |
| Source registration without the operator | Draft: `source_registered` version 2 records a self-serve source's qualification (proven domain, probation period, spot-audit rates, the hash of the commitments it signed) and the "new source" label (02 §5.1). The connection calls that lead to it (domain proof, signing the commitments), the commitments text and the spot-audit draw are in 12 §2 to §4. Otherwise sources are registered by the operator (07 §5.4). |
| Spot-audit follow-up | Not defined. Which receipts are drawn is public; who asks a source for evidence on a drawn receipt, the answer window and the consequence of no answer are not specified. |
| DNS proof of domain control | Not offered. A self-serve source proves its domain with a file at a well-known https path only. |
| Claim panels drawn by a public rule | Not in this draft. A claim panel is assembled by the operator and every reviewer signs (06 §7 item 3, item 5). |
| Formula v3 in use | Formula v3 (04 §12) is a published draft. No ledger has switched it on; under v1 and v2 claims and the completion basis are shown, never scored. |
| Private account view, connections, disclosure and an agent-operated dashboard | Outside the ledger. A party's private view of its own work, its tool connections, disclosure of tool names to a hiring organization, and the agent that keeps that view current are an account service built on top of the protocol, specified as a draft in 12 §5 to §10. None of their data enters a ledger request or a public read (02 §7, 11 §1 item 4, 12 §5). Not built: a network interface for the workspace (12 §5 item 5) and OAuth clients for real tools (12 §10.1). |
| Storing user API keys for a connection | Not decided. Known connection recipes may list an API-key method (`../recipes/README.md`); whether a service may hold a user's key is an open decision for the owner, and the method is not built (12 §10.1). |
| Timestamp coarsening for privacy | Allowed to sources (09 §4.4), not required. |
| A registry of witnesses | Witnesses publish where they like (03 §7). |
| Aligned note length counting | The ledger counts UTF-16 units, schemas count code points (08 §4.3). |
