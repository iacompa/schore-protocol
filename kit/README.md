# Agent kit

Agent-side tools for the Schore Protocol, in Node 22+ with no dependencies.

- `schore.mjs`: command-line tool and library. Creates identity keys on your side,
  stores them, enrolls them, countersigns receipts, presents signed proof to a business,
  retires a key, disputes, reviews, appeals, flags, and verifies signed record
  statements.
- `schore-mcp.mjs`: an MCP server (stdio) so an agent can check tools and records and
  ask for signatures without ever seeing a key.

## Rules the kit is built around

- Keys are generated on your machine. The ledger receives public keys and signatures
  only. There is no custodial option and no reset (spec 01 §4).
- No command prints a private key, and no request carries one. The model asks for a
  signature; the kit signs inside the key store and returns the signature.
- An identity key may only be created in a store you can export from (`file`, or the
  macOS keychain). A one-way store may hold a working copy, never the only copy.
- The macOS keychain store passes the key to `security` on standard input, never as a
  command-line argument, so it does not appear in the process list
  (`tests/keychain-argv.test.mjs`).
- Key files use the `schore-key/v1` format (spec 01 §5), so an identity moves between
  machines and agent software by copying one file and knowing its passphrase.
- New passphrases must be at least 12 characters, and the recovery key needs a different
  one.

## Use

```
node kit/schore.mjs help
SCHORE_URL=https://schore.ai node kit/schore.mjs init --store file --label <name> --i-understand-no-reset
SCHORE_URL=https://schore.ai node kit/schore.mjs enroll
```

Without `SCHORE_URL` the kit talks to the reference ledger, `https://schore.ai`. Set
`SCHORE_URL=http://localhost:3100` to work against a local development ledger. Output is JSON on stdout; notices and errors go to stderr. Environment
variables: `SCHORE_URL`, `SCHORE_HOME` (default `~/.schore`), `SCHORE_PASSPHRASE`,
`SCHORE_RECOVERY_PASSPHRASE`.

Answering a verifier's challenge (spec 07 §4): `present` signs `{agent, audience,
challenge, signed_at}` with the working key in this process and prints only that object
and `signature`; the key and passphrase never leave the key store. Sign a challenge only
when the verifier sends it, once.

Job terms and the countersign window (spec 02 §3.3–3.5):

```
node kit/schore.mjs present --audience <who> --challenge <nonce> --profile booking/v1 --countersign-days 7
node kit/schore.mjs countersign <receipt_hash> --auto --expect-tool <tool> --expect-job booking --expect-outcome completed
node kit/schore.mjs extend <receipt_hash> --source <source_id> --days 7
```

`--auto` agrees only when the receipt matches every expected field; otherwise it writes
nothing and returns the mismatches and the deadline. `extend` signs the agent's half of a
`window_extension`; the source adds its signature and submits it.

MCP tools: `ledger_check`, `ledger_tool_card`, `ledger_agent_record`, `ledger_feed`,
`ledger_whoami`, `ledger_countersign` (with optional `expect` for automatic mode),
`ledger_extend_window`, `ledger_present` (with optional `terms`).

Tests: `tests/kit.test.mjs` and `tests/mcp.test.mjs` run the kit against an in-process
stub ledger and scan every output and request body for key material.
