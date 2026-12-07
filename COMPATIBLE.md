# Schore-compatible

This page says exactly what an implementation must pass before it describes itself as
"Schore-compatible", and how anyone checks that description. The checks are the ones
in `spec/08-conformance.md`; the command that runs them is
`tools/conformance/run.mjs` (documentation: `tools/conformance/README.md`).

## The rule

1. "Schore-compatible" is used for one conformance class at a time (spec 08 §1), and
   only for a class the conformance runner can check against your implementation:
   **Verifier** or **Scorer**.
2. Your implementation passes when the runner, given your commands, ends with
   `RESULT: PASS` and exits 0:

   | Class | Command | What must pass |
   |---|---|---|
   | Verifier | `node tools/conformance/run.mjs --vectors "<your cmd>" --verifier "<your cmd>"` | the test vectors with their answers removed (key id; canonical JSON, signing message and signature check for each item, one of them tampered; three entry hashes), and nine exports: the SAMPLE ledger and the vector chain accepted, seven tampered exports refused |
   | Scorer | `node tools/conformance/run.mjs --scorer "<your cmd>"` | 83 values of `vectors/sample-ledger-expected.json` reproduced from the SAMPLE export at `as_of` 2026-03-01T00:00:00Z, and figures that move when `as_of` moves to 2031-03-01T00:00:00Z |

   The command contracts (arguments, input and output formats, time limit) are in
   `tools/conformance/README.md`.
3. A claim names the class and the version of the specification text that the runner
   prints on its first and last lines (spec 10 §5.2), for example
   "Schore-compatible: Verifier, text v1.0-draft". While the text is a draft its checks
   can change, so also name the commit of this repository you ran.
4. **Scorer claims say what was compared.** Spec 08 §3.3 defines a Scorer as reproducing
   every value of the expected file except URL fields and `businesses`. The runner
   compares 83 of those values; 1,481 more are not compared by any tool in this
   repository yet, and the runner prints that count on every Scorer line. A Scorer claim
   made with this runner reads "Scorer (83 compared values)", for example
   "Schore-compatible: Scorer (83 compared values), text v1.0-draft".
5. The Key-file reader, Ledger and Witness classes have no command contract in the
   runner yet; it checks only this repository's own implementations of them. Until it
   has one, "Schore-compatible" is not used for these classes.

## Self-run, and re-runnable by anyone

- You run the checks yourself, on your machine or in CI (snippets in
  `tools/conformance/README.md`). Nobody needs to approve the run.
- There is no certification, no fee, no sales call, no account and nothing to buy. The
  maintainers do not certify, approve or rank implementations.
- Publish the exact command line you ran. Anyone with your implementation can then
  clone this repository, run the same command, and get the same result or show that
  they did not.

## What does not count

- A run whose last line is not `RESULT: PASS`, or whose exit status is not 0.
- A run of a modified copy of the runner, the vectors, the sample ledger or the expected
  file.
- A run of this repository's reference adapters, claimed for another implementation.
- Tests you wrote yourself, however thorough, in place of the runner.
- Passing one class and claiming another, or saying "Schore-compatible" without a class
  and a text version.
- A pass against one text version claimed for another.
- Words that suggest more than the run shows: "certified", "approved", "endorsed",
  "verified by Schore". A pass is a self-run check, not an endorsement.

Being compatible has no effect on any score, ranking or listing on any ledger: rankings
are never for sale, and compatibility is not a way around that. A pass also does not
show what spec 08 §6 lists: that a live ledger follows the rules, anything about private
context, or that receipts describe real work.
