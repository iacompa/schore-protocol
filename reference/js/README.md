# JS reference core

This is the protocol logic of the reference ledger server, published so that anyone can
check the specification and the paper against the code that runs. The files in `core/`
are byte-for-byte copies of the server's core modules (TypeScript, Node standard library
only, no dependencies). The server's storage, HTTP routes, web pages and product
directory are not here; they are not part of the protocol.

The repository's other implementations, `tools/recompute/recompute.mjs` and
`reference/python/`, were written separately from the specification and share no code
with this one. This folder is the other side of that comparison: it is the code that
produced `vectors/sample-ledger-expected.json`.

Licence: Apache-2.0 (`../../LICENSE`, `../../NOTICE`).

## Modules

| File | Does | Implements |
|---|---|---|
| `core/crypto.ts` | Canonical JSON (integers only), SHA-256, key ids, signing messages, Ed25519 verification, entry hashes | spec 01 §2; 02 §2, §4; 03 §1 |
| `core/schema.ts` | Strict allow-list schemas for all 27 entry bodies (receipt and formula_version each in versions 1 and 2) and the 3 private contexts; the note screen | spec 02 §3, §3.1, §7, §7.3, §8 |
| `core/formula.ts` | Formula v1 parameters, decay, entry quality, score in tenths, the 95% completion range rounded outward, tier weights. All arithmetic is integer | spec 04 §2, §4, §5, §6.2, §9 |
| `core/state.ts` | The ledger state machine: who must sign each kind, what must already exist, and how each entry folds into state; which receipts count; reviewer weight | spec 01 §3, §6, §7; 02 §5, §6; 04 §1; 06 §2–§5 |
| `core/automation.ts` | Operator follow-ups the ledger appends itself: panel draws, dispute resolutions, recall notices | spec 06 §3, §4, §6 |
| `core/views.ts` | Every public figure: tool cards, the check call, Agent Track Records and statement lines, receipt sources, the Ledger Test release check | spec 04 §3, §6, §6.1, §7, §8; 05 §1, §2; 07 §3 |
| `core/policy.ts` | Entry rules for proof before the job; completion judged on the low end of the 95% range | spec 07 §4 |
| `replay.mjs` | Replays an export through the core, checking every entry, and prints the figures in the shape of the expected file | spec 03 §5; 08 §3 |

`core/views.ts` also holds views that v1 does not specify: `board` (monthly boards),
`forensics` (failure breakdowns) and `runtimes` (agent software and models). A ledger
may serve such views (spec 07 §2); they are not conformance
requirements. `earnings` needs private payment amounts, so no reader can recompute it;
v1 defines no earnings figure (Appendix A). They are kept so the file stays identical to
the server's.

## Left out

- The server's product directory of tools and agent software (`catalog.ts` and its
  JSON data). It lists products for the website and is not protocol. No module here
  imports it, so nothing was cut from the files that are here.
- Storage, HTTP, web pages, and the deployment and integrity tooling around them.

## Running

Node 22.18+ or 23.6+ runs `.ts` files directly by stripping types; nothing to install.
From the repository root:

```
node reference/js/replay.mjs                  # the SAMPLE ledger in vectors/
node reference/js/replay.mjs --export FILE --as-of 2026-03-01T00:00:00Z [--base URL]
npm test                                      # includes tests/js-reference.test.mjs
```

`replay.mjs` exits non-zero and lists each problem if any entry fails its schema, its
standing, a signature or its hash link, or if an operator follow-up is not the one
`core/automation.ts` computes at that point in the chain.

## What the tests show

`tests/js-reference.test.mjs`:

- the core matches every item and chain hash in `vectors/test-vectors.json`, and its
  canonical JSON matches the kit's and the recompute tool's;
- all 895 SAMPLE ledger entries pass every check, and the head matches;
- the core rebuilds `vectors/sample-ledger-expected.json` exactly: every section but
  the `about` text, and with that text added back, the same bytes as the file;
- negative controls: an edited receipt is caught by its hash and its signature; a
  forged recall notice is not what `automation.ts` computes; swapped weights, a
  different minimum cohort and a later `as_of` all move the figures;
- schemas refuse unknown fields; the note screen refuses contact details, links and
  amounts; policies refuse unknown rules and judge completion on the low end of the
  range.

The expected file's URL fields use `https://schore.ai` as a placeholder base; the tests
pass the same base.
