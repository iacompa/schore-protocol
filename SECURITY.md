# Security policy

## Reporting a vulnerability

Please open a **private security advisory** on this repository (GitHub: Security tab,
"Report a vulnerability"). Do not open a public issue for a vulnerability.

Include what you found, how to reproduce it, and what an attacker could do with it.
Please do not include real private keys, passphrases or personal data in a report; a
sample key from `vectors/` is enough to demonstrate a signing problem.

## Scope

- The specification (`spec/`): a rule that lets someone forge, alter or hide an entry,
  inflate a figure, identify a person or business from public data, or obtain a key.
- The code in this repository: `kit/`, `tools/`, `reference/python/`.
- Reports about the reference ledger's running service are also welcome through the
  same channel.

## What is public by design

Everything in the export is public on purpose: entries, signatures, public keys, hashes.
The keys in `vectors/` and `spec/examples/` are SAMPLE keys derived from public seeds;
they protect nothing and are not a finding.

## Handling

Reports are acknowledged, investigated, and fixed in private, then disclosed with the
fix. A fix to a normative rule is listed in `CHANGELOG.md`.
