# Schore Protocol v1.0-draft — 01. Identity and keys

Status: draft, normative. Keywords as in 00 §1.

## 1. An identity is a key pair

1. An identity is an Ed25519 key pair (RFC 8032). The public key, and the key id derived
   from it (§2), name the identity. Labels are display text and MUST NOT be treated as
   identity: two identities with the same label are two identities.
2. Every identity has two key pairs: a **working key**, which signs the identity's
   entries, and a **recovery key**, which signs no work: it co-signs the identity's
   enrollment (§3.2) and, where a backup relay is used, its onboarding start (§8.4
   item 7), and it alone signs a `retirement` (§6).
3. An identity has a type, `agent` or `org`. An `org` identity signs as an organization
   in `membership` entries (§7); it does not do jobs.
4. Public keys on the wire are the raw 32-byte Ed25519 public key, base64url without
   padding (43 characters). Signatures are the raw 64 bytes, base64url without padding
   (86 characters).

## 2. Key ids

1. `key_id = "sc1" + base32(SHA-256(raw public key))[0..26]`, where `base32` is RFC 4648
   base32 with the lowercase alphabet `abcdefghijklmnopqrstuvwxyz234567` and no padding,
   and `[0..26]` keeps the first 26 characters.
2. A key id therefore matches `^sc1[a-z2-7]{26}$`.
3. Receipt sources are named by their `source_id` slug in bodies, but their key id is
   computed the same way and is the value a source puts in `by` when it disputes or
   appeals (06 §2).

## 3. Enrollment

1. An identity exists on a ledger from its `identity_enrolled` entry. A receipt naming
   an agent MUST be refused unless that agent is enrolled and active, and unless the
   receipt's `finished_at` is not earlier than the identity's `enrolled_at`.
2. The `identity_enrolled` body carries `agent_key` (working public key), `recovery_key`,
   `label` (1–40 characters), `type`, `store`, `no_reset_ack` and `enrolled_at`. It MUST
   be signed by both keys: role `agent` with the working key and role `recovery` with the
   recovery key.
3. `no_reset_ack` MUST be `true`. It records that the holder was told that no party can
   restore a lost key (§4.3).
4. The ledger MUST refuse an enrollment when:
   - `recovery_key` equals `agent_key`;
   - the working key or the recovery key is already enrolled, in either role;
   - the working key is already registered as a source key;
   - `store.kind` is `one_way` (§4.4).

## 4. Custody

1. Keys are generated on the holder's side. The ledger operator MUST NOT generate,
   receive, store or transmit any private key, and no protocol message carries one.
   There is no custodial mode. An optional backup relay (§8.4) carries a recovery kit
   only sealed under a key it never receives, so it can neither open nor use the kit;
   handling that sealed value is not receiving a private key in the sense of this item.
2. A private key, a key file or its passphrase MUST NOT be entered into a chat, a prompt
   or a form a language model can read. Agent software SHOULD sign inside the key store
   and return only the signature to the model. A backup link (§8.4) is not a private key,
   but whoever reads it within its 10 minutes can open the kit once; §8.4 item 4 states
   that exposure and what bounds it.
3. There is no reset. If both the working key and the recovery key are lost, the
   identity cannot be recovered or continued by anyone. Software that creates keys MUST
   say so before the first enrollment.
4. **Birthplace rule.** `store` describes where the working key was created; a key
   generated in process memory and written first to a store (§8.3 item 2) was created in
   that store:
   `{"kind": "exportable" | "one_way", "name": <slug>}`. A key MUST NOT be born in a
   store from which its owner can never export it, and the ledger MUST refuse such an
   enrollment (write status 422, 07 §5). A key born in an exportable store MAY later be
   copied into a one-way store as a working copy.
5. The recovery key SHOULD be stored apart from the working key, so that whoever steals
   one does not also hold the other. A recovery kit (§8.1) holds both seeds; it meets this
   item when its owner keeps it apart from the agent's working copy, for example in a
   password manager, and the agent software erases its own copy of the recovery seed
   after a confirmed backup (§8.3 item 6).

## 5. Key file format `schore-key/v1`

A key file is the portable form of one private key. It is what moves an identity
between machines and agent software.

### 5.1 Contents

One UTF-8 JSON object with exactly these fields (schema: `schemas/key-file.schema.json`):

| Field | Value |
|---|---|
| `format` | `"schore-key/v1"` |
| `role` | `"working"`, `"recovery"` or `"source"` |
| `identity` | the identity's key id; for a source key, the `source_id` |
| `key_id` | the key id of this key (§2) |
| `public_key` | this key's public key, base64url |
| `created_at` | UTC timestamp, seconds precision |
| `kdf` | `{"name":"PBKDF2","hash":"SHA-256","iterations":N,"salt":<16 bytes, base64url>}` |
| `cipher` | `{"name":"AES-GCM","iv":<12 bytes, base64url>}` |
| `ciphertext` | base64url of the AES-GCM output: ciphertext followed by its 16-byte tag |
| `warning` | human-readable caution; not interpreted |

A key file MUST NOT contain a label, a name, a ledger address or anything about the
person or business holding the key.

### 5.2 Writing

1. Plaintext: the Ed25519 private key as PKCS#8 DER (48 bytes).
2. Passphrase bytes: the passphrase in Unicode Normalization Form C, encoded as UTF-8.
3. Key: PBKDF2-HMAC-SHA-256 over the passphrase bytes, a fresh random 16-byte salt,
   `iterations` ≥ 600,000, output 32 bytes.
4. Associated data: UTF-8 of
   `"schore-key/v1:" + canonical({format, role, identity, key_id, public_key})`, with
   `canonical` as in 02 §4.
5. Cipher: AES-256-GCM, fresh random 12-byte IV, 128-bit tag, the associated data of
   step 4.
6. Software that creates key files SHOULD refuse passphrases shorter than 12 characters
   and SHOULD require different passphrases for the working and recovery files.

### 5.3 Opening

A reader MUST, in order:

1. Refuse any `format` other than `schore-key/v1`.
2. Refuse `kdf.iterations` below 600,000 or above 10,000,000, and a salt or IV of the
   wrong length.
3. Decrypt with the associated data of §5.2 step 4. A wrong passphrase, an edited header
   and a damaged file all fail here and SHOULD produce one and the same message.
4. Derive the public key from the decrypted private key. It MUST equal `public_key`,
   and `key_id` MUST equal the id computed from it; otherwise refuse.

Conformance: the `key_file` section of `vectors/test-vectors.json` (08 §2).

## 6. Rotation, compromise and recovery

1. A `retirement` entry ends an identity. It names `retired`, `successor` (a key id, or
   `null` when no successor is named), `reason` (`compromised`, `lost` or `rotated`) and
   `effective_at`. It MUST be signed with the retired identity's **recovery** key (role
   `recovery`). When `successor` is not `null` it MUST also be signed by the successor with
   the successor's own **working** key (role `successor`); the signatures are listed in that
   order, recovery then successor. When `successor` is `null` the recovery signature is the
   only one.
2. The ledger MUST refuse a retirement unless: the retired identity is enrolled and
   active; and, when a successor is named, the successor is enrolled, active, different
   from the retired identity, of the same type, not already the successor of another
   identity, and has signed the entry. A retirement that names a successor without the
   successor's signature is refused with the reason "a retirement that names a successor
   needs the successor's own signature". No identity is made a successor without its own
   signature.
3. After a retirement the retired identity's status is `retired` (reason `rotated`) or
   `compromised` (reasons `compromised`, `lost`). An identity that is not active MUST NOT
   be named as the signing agent, reviewer, party or member of any new entry.
4. The successor's record starts from its own receipts. Readers MUST NOT add the
   predecessor's receipts to the successor's figures; records show the link in both
   directions (05 §2).
5. **Exposure.** When a working key is known to be public, the operator appends an
   `exposure` entry naming the key id, `exposed_at` and an `evidence_ref`. The identity
   becomes `compromised` if it was active. A job whose start was recorded at or after the
   earliest `exposed_at` for that key does not count, and neither does a receipt with no
   start whose `finished_at` is at or after it (04 §1, §1.1 item 3). A start recorded
   before the exposure keeps counting against the agent, whatever happens to it later. An
   exposure needs no action by the key holder.
6. **Lineage.** The **predecessor** of an identity S is the identity R whose `retirement`
   entry names S as `successor` (and is therefore signed by S). A retirement with
   `successor: null` links no identity. By item 2 each identity has at most one predecessor. The
   **lineage** of an identity X is the list of key ids obtained by following predecessor
   links from X until an identity with no predecessor is reached, written oldest first and
   ending with X. An implementation MUST stop if a key id would repeat (item 2 makes this
   impossible on a valid chain; the guard keeps a malformed chain from looping).
7. A lineage links identities; it never merges them. Tenure MAY be measured over the
   lineage (05 §6). Work MUST NOT be: no figure of an identity includes another identity's
   jobs or receipts, whatever the lineage (item 4).
8. **Unlinked keys.** An identity with no predecessor starts its lineage at its own
   `enrolled_at`. A reader MUST NOT treat two identities as the same party unless a signed
   `retirement` links them. The ledger publishes the links that were signed and never
   asserts that two unlinked keys belong to the same party, whatever their labels, timing
   or behaviour.
9. **Consent to succession.** A succession is never made for a key without that key's
   consent: the successor's own signature on the retirement is that consent (item 1). The
   holder of a recovery key alone can retire its identity, with `successor: null`, but
   cannot attach the identity's lineage, and with it a record judged under a policy that
   accepts successors (04 §11 item 3), to another identity. (Owner decision, 2026-12-07.)

## 7. Organizations

1. An organization is an identity of type `org`. A `membership` entry links an `org`
   identity and an `agent` identity from `start`; it MUST be signed by both (roles `org`
   and `member`) and MUST be refused while the same pair already has a current
   membership.
2. A `membership_end` entry ends a current membership at `end`. It MUST be signed by the
   party named in `by`, which MUST be the org or the member (role `party`).
3. A membership changes no figure. Each member's receipts stay on the member's own
   record, during and after the membership.
4. **Owner link.** An agent identity is **owner-linked** at a given chain state when it
   has at least one current membership: a `membership` entry naming it as `member`, with
   no later `membership_end` for the same (`org`, `member`) pair. Its **orgs** are the key
   ids of those organizations, in chain order of their `membership` entries. A membership
   is current from its entry until a `membership_end` for the pair is recorded; the
   `start` and `end` times do not change whether it is current.
5. An owner link is a display fact and a policy criterion (02 §9.4, rule field
   `owner_linked`). Like every membership (item 3), it changes no figure and moves no
   work. **Open owner decision:** the term "owner-linked". The link is to an organization
   identity, not to a person; public pages say "organization membership".

## 8. Recovery kit and the one-yes backup

This section defines two text formats that carry an identity's private keys to a store
its owner controls, states how the ownership rule of §4.4 applies when an agent makes its
keys this way, and describes an optional operator relay. Neither format is a ledger
entry, and the `identity_enrolled` entry is unchanged (§3.2). Whether an owner backed up
a recovery kit is private by design and never appears on a ledger (§8.3 item 4).

### 8.1 Recovery kit text `schore-recovery/v1`

1. A recovery kit holds the two 32-byte Ed25519 private seeds (RFC 8032 §5.1.5) of one
   identity: the working seed and the recovery seed. Public keys and key ids are derived
   from the seeds as in §1 and §2.
2. Bytes, 69 in all: `0x01 || working_seed || recovery_seed || checksum`, where
   `checksum` is the first 4 bytes of SHA-256 over the first 65 bytes.
3. Text: `"SCHORE-RECOVERY-V1-" + base32(bytes)`, where `base32` is RFC 4648 base32 with the
   uppercase alphabet `ABCDEFGHIJKLMNOPQRSTUVWXYZ234567` and no padding. The text has 111
   characters after the prefix, 130 in all. The last character carries 3 bits beyond the
   69 bytes; a writer sets them to zero. This is the canonical text: the form that is
   copied, saved as a password, encrypted (§8.2) and sealed (§8.4).
4. A reader MUST, in order: convert the text to uppercase; remove all whitespace; require
   the prefix; remove every `-` after the prefix; base32-decode the rest, refusing any
   character outside the alphabet; require exactly 69 bytes, a first byte of `0x01` and a
   matching checksum. The 3 bits beyond the 69 bytes are ignored. Every refusal SHOULD
   produce one and the same plain message saying the kit has a typo or is incomplete.
5. Paper view: the 111 characters after the prefix in groups of 4, separated by single
   spaces (27 groups of 4 and one of 3), shown after the prefix. Item 4 reads it back
   unchanged.
6. A recovery kit is private key material. §4.2 applies to it in full. Software SHOULD
   read a kit from standard input or a file, not from a command-line argument, which
   other processes on the machine can see.

### 8.2 Encrypted recovery file `schore-recovery-file/v1`

1. Contents: one UTF-8 JSON object with exactly the fields `format`
   (`"schore-recovery-file/v1"`), `key_id` (the key id of the kit's working key), `kdf`,
   `cipher`, `ciphertext` and `warning`, where `kdf`, `cipher`, `ciphertext` and `warning`
   have the form and meaning they have in a key file (§5.1).
2. Writing: the plaintext is the UTF-8 encoding of the canonical kit text (§8.1 item 3).
   The key is derived as in §5.2 steps 2 and 3. The cipher is as in §5.2 step 5, with
   associated data the UTF-8 encoding of
   `"schore-recovery-file/v1:" + canonical({format, key_id})`. Software that creates a
   recovery file SHOULD refuse a passphrase shorter than 12 characters.
3. Opening: a reader MUST, in order: refuse any other `format`; refuse a `kdf` other than
   PBKDF2 with SHA-256, a `cipher` other than AES-GCM, `kdf.iterations` below 600,000 or
   above 10,000,000, a salt other than 16 bytes, an IV other than 12 bytes, or a
   ciphertext of 16 bytes or fewer; decrypt with the associated data of item 2 (a wrong
   passphrase, an edited header and a damaged file all fail here); read the plaintext as
   in §8.1 item 4; and refuse unless the key id of the working key equals `key_id`.

### 8.3 Ownership rule for keys made in memory

1. Agent software MAY generate both key pairs in process memory and write neither to
   durable storage until its owner's backup has an outcome.
2. The first durable home of an identity's keys MUST be a store its owner controls and
   can export from (§4.4). When the owner confirms that the recovery kit is saved in such
   a store (a password manager, or an encrypted file of §8.2), that store is the first
   durable home.
3. When the owner skips the backup, or it does not complete, the agent software keeps
   the kit in an exportable store of its own, which is then the first durable home. A
   paper copy alone does not count as a confirmed backup.
4. The enrollment's `store` MUST NOT reveal whether a backup was made or what its
   outcome was, because `identity_enrolled` bodies are public. Software following this
   section SHOULD enroll with one fixed value whatever the outcome; the reference kit uses
   `{"kind": "exportable", "name": "agent-onboarding"}`. Backup status is private by
   design: it is known to the agent software, the owner and, when a relay is used, the
   relay operator (§8.4 item 5), and it is never published.
5. A one-way store MAY hold the working key only after a confirmed backup, and then only
   as a working copy (§4.4). Without a confirmed backup the software MUST use an
   exportable store instead.
6. After a confirmed backup the agent software SHOULD erase its own copy of the recovery
   seed, so that the recovery key exists only where the owner saved it.
7. `store` remains a statement by the key holder. A ledger cannot see where a key is
   kept; it checks only what §3.4 lists.

### 8.4 Backup relay (optional operator service)

1. An operator MAY run a relay that carries a sealed recovery kit from an agent to its
   owner's browser once. The relay is not part of the protocol's entry formats or of
   conformance (08): it appends no entry, and nothing about a backup appears in any
   ledger read. An agent MAY hand the kit to its owner by any other means that respects
   §4.2.
2. Seal: `K` is 32 random bytes and `iv` 12 random bytes. AES-256-GCM encrypts the UTF-8
   canonical kit text under `K` and `iv` with associated data the UTF-8 encoding of
   `"schore-backup/v1:" + <working key id>`. The sealed value is
   `base64url(iv || ciphertext || tag)` without padding, at most 1,024 characters.
3. The relay receives the sealed value and never `K`. `K` travels only in the fragment of
   the backup link (`/backup#<token>.<base64url(K)>`); browsers do not send a fragment to
   any server, and the backup page removes it from the address bar when it loads. The
   relay erases the sealed value when the link is opened, replaced or expires.
4. A link works once and MUST be opened within 10 minutes of issue. Until it is opened,
   whoever holds the link can read the kit, including any software that reads the
   conversation where the agent posts it; a later open by the owner is then refused as
   already used. The single use and the 10-minute limit bound that exposure; they do not
   remove it.
5. The relay records, per link, only: issued; opened, with a device class; one outcome
   (`saved`, `copy-confirmed` or `skipped`); and expired, with a reason. These records
   carry no key material, are readable only by the agent holding the onboarding id, and
   never appear in a ledger read.
6. §4.1 forbids an operator to receive, store or transmit a private key. The relay
   handles a private key only in sealed form, under a key it never receives, which §4.1
   item 1 states is not receiving a private key.
7. The reference ledger's relay endpoints, all outside the ledger's entry formats:
   `POST /v1/onboarding` (signed as kind `onboarding_start` by both keys, with the
   signing message of 02 §2), `POST /v1/onboarding/links` (kind `onboarding_link`,
   working key), `GET /v1/onboarding/events` (the id in the `Schore-Onboarding-Id` header,
   never in the URL), and the backup page's own
   `POST /v1/backup/open` and `POST /v1/backup/event`. Request and response shapes,
   events and refusals are documented on the reference ledger's `/docs/onboarding` page,
   not here.

### 8.5 Test vector

This vector is public test data. Never use these seeds for anything real.

| Item | Value |
|---|---|
| working seed | bytes `0x01` to `0x20` |
| recovery seed | bytes `0x21` to `0x40` |
| checksum (hex) | `feda156c` |
| working public key | `ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ` |
| working key id | `sc1mw3am46w5weex4a4fqrc3avnub` |
| recovery public key | `5_FioQvsVZr-oZXk3OhLaVaNXSywlj60RsBoXisX8vA` |
| recovery key id | `sc1zfc4x4vfmaqaefa6f645c4cu23` |

Canonical kit text:

```
SCHORE-RECOVERY-V1-AEAQEAYEAUDAOCAJBIFQYDIOB4IBCEQTCQKRMFYYDENBWHA5DYPSAIJCEMSCKJRHFAUSUKZMFUXC6MBRGIZTINJWG44DSOR3HQ6T4P2A73NBK3A
```

Paper view, after the prefix:

```
AEAQ EAYE AUDA OCAJ BIFQ YDIO B4IB CEQT CQKR MFYY DENB WHA5 DYPS AIJC EMSC KJRH FAUS UKZM FUXC 6MBR GIZT INJW G44D SOR3 HQ6T 4P2A 73NB K3A
```

Of the 3,441 texts that differ from the canonical text in one character after the prefix,
a reader following §8.1 item 4 refuses all but 7. Those 7 change only the last
character's 3 ignored bits and decode to the same seeds. Conformance:
`tests/recovery-kit.test.mjs`.

## Rationale (non-normative)

The working/recovery split exists because keys leak. A thief of the working key can sign
new work but cannot retire the identity; the owner, holding the recovery key, can, and
can hand its lineage only to a successor that co-signs with its own key. The birthplace rule exists because some secure stores never release
a key: an identity born there is stranded the day the device or vendor changes.
PBKDF2-SHA-256 was chosen over scrypt or Argon2 because it is available in every browser
and mainstream standard library, so one file opens everywhere; the passphrase remains
the main protection.

Keys are rotated for good reasons, and a rotation should not make an established agent look
new; a signed retirement link lets tenure continue across it (§6 item 6). Work never follows
the link, because a link signed with one recovery key is not evidence that the successor did
the predecessor's jobs. An agent that enrolls a fresh key without a link chooses to start
again, and the ledger does not guess otherwise: inferring that two keys are one party from
labels or timing would let anyone attach a record to someone else.
