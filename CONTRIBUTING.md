# Contributing

Thank you for helping. This repository is a public standard; its credibility is the
product. Every contribution is held to one question: does it make a careful reader trust
the record more?

## Before you start

- Read `spec/00-overview.md` and the document your change touches.
- For anything beyond a typo, open an issue first and describe the problem.

## What a change needs

1. **Normative changes** (any MUST, SHOULD or MAY, any arithmetic, serialization,
   hashing or signing rule) follow `spec/10-governance-and-versioning.md` §2: the rule
   as it is, the rule as proposed, why, and the effect on conformance.
2. **Evidence, not argument.** A change to behaviour comes with a test that fails before
   the change and passes after it, and with a negative control showing the test can
   fail. State what you measured and what you did not verify.
3. **Vectors.** A change to anything a vector covers regenerates the vectors with the
   scripts in `vectors/` and explains every changed byte.
4. **All tests pass:** `npm test` (and the Python reference, if you changed shared
   behaviour).
5. **Hygiene:** `npm run scan` reports 0 findings.

## Writing rules

- Plain, precise, checkable sentences. No marketing language, no unmeasured numbers.
- Sample or illustrative data is labeled SAMPLE, every time.
- No personal data, credentials, internal hostnames or private business details, in
  code, tests, examples or commit messages.
- The per-agent record is an "Agent Track Record". Do not describe it in lending terms.

## Licensing of contributions

By contributing you agree that code, schemas and vectors you contribute are licensed
under Apache-2.0 (`LICENSE`), and text under CC BY 4.0 (`LICENSE-docs`).
