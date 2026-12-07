# Schore-compatible

This page says exactly what an implementation must pass before it describes itself as
"Schore-compatible", and how anyone checks that description. The checks are the ones
in `spec/08-conformance.md`; the command that runs them is
`tools/conformance/run.mjs` (documentation: `tools/conformance/README.md`).

## The rule

1. "Schore-compatible" is used for one conformance class at a time (spec 08 §1), and
   only for a class the conformance runner fully checks against your implementation.
   Today that is one class: **Verifier**.
2. Your implementation passes when the runner, given your commands, ends with
   `RESULT: PASS` and exits 0:

   ```
   node tools/conformance/run.mjs --vectors "<your cmd>" --verifier "<your cmd>"
   ```

   What must pass: two vector sets with their answers removed, the published test
   vectors and a set generated for this run with a fresh key (key id; canonical JSON,
   signing message and signature check for each item, one item tampered; entry hashes
   of a chain); and exports: three exports that must be accepted (the SAMPLE ledger,
   the vector chain and a ledger generated for this run) and fourteen tampered copies
   that must be refused, seven kinds of tampering on each of the two ledgers. The
   command contracts are in `tools/conformance/README.md`.
3. A claim names the class and the version of the specification text that the runner
   prints on its first and last lines (spec 10 §5.2), for example
   "Schore-compatible: Verifier, text v1.0-draft". While the text is a draft its checks
   can change, so also name the commit of this repository you ran.
4. **Scorer: a partial check, not a claim.** Spec 08 §3.3 defines a Scorer as
   reproducing every value of the expected file except URL fields and `businesses`.
   The runner's `--scorer` check compares a subset of those values (the fields listed
   in `tools/conformance/README.md`), at the published `as_of` and at random ones, and
   prints on every Scorer line how many values it compared and how many it did not.
   Passing it is useful evidence, but it is not a Scorer conformance result:
   "Schore-compatible" is not used for the Scorer class until the runner compares every
   value the spec requires.
5. The Key-file reader, Ledger and Witness classes have no command contract in the
   runner yet; it checks only this repository's own implementations of them. Until it
   has one, "Schore-compatible" is not used for these classes.

## What a Verifier PASS cannot distinguish

Each run generates a fresh key, freshly signed items, a fresh chain and a fresh ledger,
so answers cannot be looked up in this repository. The checks are still finite, and a
PASS does not rule out:

- **Tampering of other kinds.** The same seven kinds of tampering are used on every
  run (listed in `tools/conformance/README.md`). An implementation that misses a kind
  of tampering not on that list can pass.
- **Entry kinds the fresh ledger does not contain.** The fresh ledger has only genesis,
  formula, source registration, enrolment, receipt, countersign and checkpoint entries.
  Rules that apply only to other kinds (disputes, appeals, lapsed countersigns,
  payments, refunds, memberships and the rest) are exercised only through the published SAMPLE ledger, which can be
  memorized. A Verifier that mishandles them can pass.
- **Authorization beyond the tampered cases.** Refusal of a wrong role and of an
  unregistered key is checked; other authorization rules of spec 03 are not checked
  one by one.
- **Behaviour on inputs it was not given.** The runner checks exit status and output on
  the inputs above, nothing else: not speed, not memory, not error messages.

## Self-run, and re-runnable by anyone

- You run the checks yourself, on your machine or in CI (snippets in
  `tools/conformance/README.md`). Nobody needs to approve the run.
- There is no certification, no fee, no sales call, no account and nothing to buy. The
  maintainers do not certify, approve or rank implementations.
- Publish the exact command line you ran. Anyone with your implementation can then
  clone this repository, run the same command, and get the same result or show that
  they did not. Fresh inputs differ on every run, so a re-run checks the implementation
  again rather than replaying the same answers.

## What does not count

- A run whose last line is not `RESULT: PASS`, or whose exit status is not 0.
- A run of a modified copy of the runner, the vectors, the sample ledger or the expected
  file.
- A run of this repository's reference adapters, claimed for another implementation.
- Tests you wrote yourself, however thorough, in place of the runner.
- Passing one class and claiming another, a pass of the partial Scorer check claimed as
  Scorer compatibility, or saying "Schore-compatible" without a class and a text version.
- A pass against one text version claimed for another.
- Words that suggest more than the run shows: "certified", "approved", "endorsed",
  "verified by Schore". A pass is a self-run check, not an endorsement.

Being compatible has no effect on any score, ranking or listing on any ledger: rankings
are never for sale, and compatibility is not a way around that. A pass also does not
show what spec 08 §6 lists: that a live ledger follows the rules, anything about private
context, or that receipts describe real work.
