# Agent kit

Agent-side tools for the Schore Protocol, in Node 22+ with no dependencies.

- `schore.mjs`: command-line tool and library. Creates identity keys on your side,
  stores them, enrolls them, countersigns receipts, presents signed proof to a business,
  retires a key, disputes, reviews, appeals, flags, and verifies signed record
  statements.
- `schore-mcp.mjs`: an MCP server (stdio) so an agent can check tools and records and
  ask for signatures without ever seeing a key.
- `python/schore_kit.py`: the agent's two calls in Python 3.10+, standard library only:
  check a tool, and countersign a receipt (by hand or automatically). It opens the key
  file the JS kit makes; it does not create or enroll identities.
- `examples/quickstart.mjs`: both calls with the JS kit, typed with JSDoc.

## Cold start: check a tool, then countersign a receipt

Reads need no identity. Countersigning needs an identity, made and enrolled once with
the JS kit. Every command below was run as written against the in-process stub ledger
of `tests/helpers/stub-ledger.mjs`, with `SCHORE_URL` set to its address; the same
calls are tested in `tests/kit-cold-start.test.mjs`. `sample-booking` is a tool id from
the SAMPLE data; on a real ledger, use a real tool id. Without `SCHORE_URL` both kits
talk to the reference ledger, `https://schore.ai`.

### JavaScript (Node 22+)

```
# (a) check a tool for a job type, in one call; no key needed
node kit/schore.mjs check sample-booking booking

# once: make an identity on this machine, and enroll its public keys
node kit/schore.mjs init --store file --label "My Agent" --i-understand-no-reset
node kit/schore.mjs enroll

# (b) countersign a receipt that the source system filed for your job
node kit/schore.mjs countersign <receipt_hash> --ratings 5,4,5
# or agree only if the receipt matches what you recorded (spec 02 §3.5)
node kit/schore.mjs countersign <receipt_hash> --auto --expect-tool sample-booking --expect-job booking --expect-outcome completed
```

`init` and `countersign` read the passphrases from `SCHORE_PASSPHRASE` and
`SCHORE_RECOVERY_PASSPHRASE`, or ask for them on a terminal. As a library:
`check(tool, jobType)`, `countersign(receiptHash, { agree, ratings, note })` and
`autoCountersign(receiptHash, { tool, job_type, outcome })` from `kit/schore.mjs`.

TypeScript: this repository ships no TypeScript compiler, so the typed example is
`examples/quickstart.mjs`, a JavaScript file with JSDoc types and `// @ts-check`. It
type-checks with `tsc --allowJs --noEmit --module nodenext --target es2022 --types node
kit/examples/quickstart.mjs` when TypeScript and `@types/node` are installed, and runs
with `node kit/examples/quickstart.mjs sample-booking booking [<receipt_hash>]`.

### Python (3.10+, standard library only)

```
# (a) check a tool for a job type, in one call; no key needed
python3 kit/python/schore_kit.py check sample-booking booking

# (b) countersign with the working key file the JS kit made (SCHORE_HOME/identity.key.json,
#     or SCHORE_KEY_FILE), opened with SCHORE_PASSPHRASE
python3 kit/python/schore_kit.py countersign <receipt_hash> --ratings 5,4,5
python3 kit/python/schore_kit.py countersign <receipt_hash> --auto --expect-tool sample-booking --expect-job booking --expect-outcome completed
```

As a library, from `kit/python/`:

```python
import schore_kit as K
c = K.check("sample-booking", "booking")              # dict: the check response (spec 07 §3)
me = K.load_identity("~/.schore/identity.key.json", passphrase)
K.countersign(me, receipt_hash, agree=True, ratings={"usefulness": 5, "ease": 4, "reliability": 5})
K.auto_countersign(me, receipt_hash, {"tool": "sample-booking", "outcome": "completed"})
```

The Python kit uses the independent Python reference implementation
(`reference/python/schore.py`) for canonical JSON, key ids and opening key files, and
adds Ed25519 signing (RFC 8032). Its signatures equal Node's for the same key and message
(tested). That signing is pure-Python arithmetic and does not run in constant time; where
another party can measure your timing, give `Identity` a signer backed by a vetted
Ed25519 library. Offline tests: `python3 kit/python/test_schore_kit.py`.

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

Tests: `tests/kit.test.mjs`, `tests/mcp.test.mjs` and `tests/kit-cold-start.test.mjs`
run the kits against an in-process stub ledger and check request bodies for key
material.
