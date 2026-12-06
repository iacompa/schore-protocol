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
| Source registration without the operator | Sources are registered by the operator (07 §5.4). |
| Timestamp coarsening for privacy | Allowed to sources (09 §4.4), not required. |
| A registry of witnesses | Witnesses publish where they like (03 §7). |
| Aligned note length counting | The ledger counts UTF-16 units, schemas count code points (08 §4.3). |
