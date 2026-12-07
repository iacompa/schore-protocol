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
- `schore-local.mjs`: what the kit computes on your side only (spec 11): milestone
  notes, pair suggestions, the pre-lapse warning, private work IDs, the private work log
  and tool-use notes. `python/schore_local.py` is the same logic in Python for the
  thresholds, milestones, suggestions, pre-lapse warning and work IDs; both pass
  `vectors/local-v1.json`.
- `examples/quickstart.mjs`: both calls with the JS kit, typed with JSDoc.

## Cold start: check a tool, then countersign a receipt

Reads need no identity. Countersigning needs an identity, made and enrolled once with
the JS kit, and a receipt that a source system filed for your job.

### Try it on your machine, against a stub ledger

`tools/stub-ledger/stub.mjs` runs a stub ledger locally. It serves SAMPLE DATA, checks
every write against the schemas and signatures, and is not a conforming ledger (no hash
chain, no scoring); it stands in for one so that every command below can run as written.
`tests/kit-readme.test.mjs` runs the blocks of this section, in order, exactly as they
are written here.

```sh
# terminal 1, from the repository root: the stub ledger, until Ctrl-C
node tools/stub-ledger/stub.mjs serve --port 3187
```

```sh
# terminal 2, from the repository root. SAMPLE passphrases, for this throwaway identity only.
export SCHORE_URL=http://127.0.0.1:3187
export SCHORE_HOME="$(mktemp -d)"
export SCHORE_PASSPHRASE='sample-working-passphrase'
export SCHORE_RECOVERY_PASSPHRASE='sample-recovery-passphrase'
```

JavaScript (Node 22+):

```sh
# (a) check a tool for a job type, in one call; no key needed
node kit/schore.mjs check sample-booking booking

# once: make an identity on this machine, and enroll its public keys
node kit/schore.mjs init --store file --label "Sample Agent" --i-understand-no-reset
node kit/schore.mjs enroll

# (b) countersign a receipt; on the stub, file a SAMPLE one first
RECEIPT=$(node tools/stub-ledger/stub.mjs file-receipt)
node kit/schore.mjs countersign "$RECEIPT" --ratings 5,4,5

# or agree only if the receipt matches what you recorded (spec 02 §3.5)
RECEIPT=$(node tools/stub-ledger/stub.mjs file-receipt)
node kit/schore.mjs countersign "$RECEIPT" --auto --expect-tool sample-booking --expect-job booking --expect-outcome completed

# both calls from code: the typed example
RECEIPT=$(node tools/stub-ledger/stub.mjs file-receipt)
node kit/examples/quickstart.mjs sample-booking booking "$RECEIPT"
```

Python (3.10+, standard library only), with the identity the JS kit made above:

```sh
# (a) check a tool for a job type, in one call; no key needed
python3 kit/python/schore_kit.py check sample-booking booking

# (b) countersign with the working key file in SCHORE_HOME (or SCHORE_KEY_FILE),
#     opened with SCHORE_PASSPHRASE
RECEIPT=$(node tools/stub-ledger/stub.mjs file-receipt)
python3 kit/python/schore_kit.py countersign "$RECEIPT" --ratings 5,4,5
RECEIPT=$(node tools/stub-ledger/stub.mjs file-receipt)
python3 kit/python/schore_kit.py countersign "$RECEIPT" --auto --expect-tool sample-booking --expect-job booking --expect-outcome completed
```

As a library, from `kit/python/` (run in the same shell, after filing one more receipt
with `export RECEIPT=$(node tools/stub-ledger/stub.mjs file-receipt)`):

```python
import os
import schore_kit as K
c = K.check("sample-booking", "booking")              # dict: the check response (spec 07 §3)
me = K.load_identity(os.path.join(os.environ["SCHORE_HOME"], "identity.key.json"), os.environ["SCHORE_PASSPHRASE"])
print(K.auto_countersign(me, os.environ["RECEIPT"], {"tool": "sample-booking", "outcome": "completed"}))
```

### On a real ledger

The calls are the same; three things change:

- `SCHORE_URL` is the ledger's base URL. Unset, both kits use the reference ledger,
  `https://schore.ai`.
- `SCHORE_HOME` is a lasting directory (default `~/.schore`), and the passphrases are
  your own. Leave `SCHORE_PASSPHRASE` and `SCHORE_RECOVERY_PASSPHRASE` unset on a
  terminal and the JS kit asks for them; do not keep them in shell history.
- Receipts are filed by the source system where the job ran, never by the agent; the
  receipt hash comes from that system. Tool ids are the ledger's real ones.

As a library in JS: `check(tool, jobType)`, `countersign(receiptHash, { agree, ratings,
note })` and `autoCountersign(receiptHash, { tool, job_type, outcome })` from
`kit/schore.mjs`; in Python, `check`, `countersign` and `auto_countersign` from
`kit/python/schore_kit.py`.

TypeScript: this repository ships no TypeScript compiler, so the typed example is
`examples/quickstart.mjs`, a JavaScript file with JSDoc types and `// @ts-check`. It
type-checks with `tsc --allowJs --noEmit --module nodenext --target es2022 --types node
kit/examples/quickstart.mjs` when TypeScript and `@types/node` are installed.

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
  macOS keychain). A one-way store may hold a working copy, never the only copy. With
  `onboard run`, the keys are made in memory and no key is written until the owner's
  backup has an outcome (spec 01 §8.3).
- The macOS keychain store passes the key to `security` on standard input, never as a
  command-line argument, so it does not appear in the process list
  (`tests/keychain-argv.test.mjs`).
- Key files use the `schore-key/v1` format (spec 01 §5), so an identity moves between
  machines and agent software by copying one file and knowing its passphrase.
- New passphrases must be at least 12 characters, and the recovery key needs a different
  one.

## Use

Blocks from here on show syntax: replace each `<...>` before running a line.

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

## One-yes onboarding, backup and restore

These commands use the recovery kit and recovery file formats of spec 01 §8 and the
backup relay of spec 01 §8.4, which is an optional operator service. On a ledger without
the relay, `onboard run` stops at the first request; `init` and `enroll` still work.

```
node kit/schore.mjs onboard offer        # may the agent offer now? Prints the exact offer and consent lines, and records the offer
node kit/schore.mjs onboard decline      # record a no
node kit/schore.mjs onboard run --label "My Agent" [--store agent-file|macos-keychain|one-way-demo] [--timeout <s>]
node kit/schore.mjs onboard status       # backed_up or not_backed_up
node kit/schore.mjs backup-link          # a fresh link, also while "onboard run" is still waiting
node kit/schore.mjs restore - < kit.txt  # rebuild the identity on a new device from the kit text on standard input
SCHORE_RECOVERY_PASSPHRASE=... node kit/schore.mjs restore --file <schore-recovery-file/v1>
```

`onboard run` makes both keys in memory, asks the relay for a single-use backup link
(open within 10 minutes), prints it, and prints each backup event as one JSON line. It
writes no key to disk until the owner's backup has an outcome. After a confirmed backup
it keeps only the working key; after a skip or an expired link it keeps the whole kit in
its own exportable store, and `backup-link` can offer the backup again. Either way it
enrolls with the same store value, `{"kind": "exportable", "name": "agent-onboarding"}`,
so the public ledger does not show whether a backup was made (spec 01 §8.3 item 4).
`agent-file` keeps keys in an unencrypted file readable only by your user (mode 0600).
`one-way-demo` is accepted as the working store only after a confirmed backup.

An offer that gets no yes counts as asked: after it, the kit allows no new offer for 90
days, at most two offers ever, and a second no is final. `backup-link` asks a running
`onboard run` for a fresh link (only that run holds the keys), or, after the run has
ended, issues one for an identity whose kit is not backed up; once the owner saves it,
the local copy of the kit is erased. The running `onboard run` answers a request only
while it is under 90 seconds old and its `backup-link` process is still alive, and it
seals the reply to a one-time X25519 key of that process, so nothing else on the machine
can read the link from the loopback port.

`restore` reads the kit text from standard input with `-`, or a recovery file with
`--file`. A kit given as a command-line argument is refused, because other processes on
the machine can see arguments. Never paste a recovery kit into a chat.

Verifying another agent before a job (spec 07 §4), as the verifier:

```
node kit/schore.mjs challenge            # a fresh one-time challenge from the ledger
node kit/schore.mjs verify presentation.json --audience <your audience> --challenge <the challenge you issued>
```

`verify` checks the presentation against your own audience and challenge, never the ones
the presentation carries.

## Local features: notes, suggestions, private records (spec 11)

Everything here is computed on your machine from public reads and the kit's own state in
`<SCHORE_HOME>/private/`. The ledger stores nothing about it, and none of it is ever part
of a ledger request.

```
node kit/schore.mjs notes run [--receipt <hash>]   # at a job boundary: at most one milestone line, suggestions, pre-lapse warnings
node kit/schore.mjs notes settings --quiet 22:00-07:00 --lead-hours 24   # or --off, --mute-until <iso>, --suggestions off, --prelapse off
node kit/schore.mjs notes target <org key id> <policy_id>               # a policy you aim for (tier milestones)
node kit/schore.mjs notes watch-pair <counterparty key id>              # follow a pair's shared history
node kit/schore.mjs suggestion <id> yes|no                              # the human's answer; the kit never acts by itself
node kit/schore.mjs job track <start_hash> [--work-id <ID>]             # for the one pre-lapse warning
node kit/schore.mjs work-id new --entry <receipt_hash>                  # a short private work ID, kept only here
node kit/schore.mjs log add <receipt_hash> --work-id <ID> --note "..." [--file <csv>]
node kit/schore.mjs tool-use-note --record calls.json [--work-id <ID>] [--entry <hash>] [--recipes <dir>]
```

Milestone notes follow hard anti-spam rules: the first look at a record is a silent
baseline; each mark is noted once, ever; marks crossed together make one line; notes off
is silence; quiet hours and mute hold notes and deliver them in one line afterwards; an
ordinary job, a single failure or a wiggle that crosses nothing never makes a note.
Thresholds are versioned (`KIT_THRESHOLDS`, version 1) and identical for every
implementer. `tool-use-note` builds a signed note only from the runtime's tool-call
record (`schore-tool-calls/v1`); without one it prints `"status": "unavailable"`, exits 3,
and reconstructs nothing.

MCP tools: `ledger_check`, `ledger_tool_card`, `ledger_agent_record`, `ledger_feed`,
`ledger_whoami`, `ledger_countersign` (with optional `expect` for automatic mode),
`ledger_extend_window`, `ledger_present` (with optional `terms`).

Tests: `tests/kit-local.test.mjs` runs the JS and Python kits against the shared local
vectors. `tests/kit.test.mjs`, `tests/mcp.test.mjs` and `tests/kit-cold-start.test.mjs`
run the kits against an in-process stub ledger and check request bodies for key
material; `tests/kit-readme.test.mjs` runs the cold-start commands of this file as
written.
