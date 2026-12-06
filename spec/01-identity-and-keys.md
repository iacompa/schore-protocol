# Schore Protocol v1.0-draft — 01. Identity and keys

Status: draft, normative. Keywords as in 00 §1.

## 1. An identity is a key pair

1. An identity is an Ed25519 key pair (RFC 8032). The public key, and the key id derived
   from it (§2), name the identity. Labels are display text and MUST NOT be treated as
   identity: two identities with the same label are two identities.
2. Every identity has two key pairs: a **working key**, which signs the identity's
   entries, and a **recovery key**, whose only use is signing a `retirement` (§6).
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
   There is no custodial mode.
2. A private key, a key file or its passphrase MUST NOT be entered into a chat, a prompt
   or a form a language model can read. Agent software SHOULD sign inside the key store
   and return only the signature to the model.
3. There is no reset. If both the working key and the recovery key are lost, the
   identity cannot be recovered or continued by anyone. Software that creates keys MUST
   say so before the first enrollment.
4. **Birthplace rule.** `store` describes where the working key was created:
   `{"kind": "exportable" | "one_way", "name": <slug>}`. A key MUST NOT be born in a
   store from which its owner can never export it, and the ledger MUST refuse such an
   enrollment (write status 422, 07 §5). A key born in an exportable store MAY later be
   copied into a one-way store as a working copy.
5. The recovery key SHOULD be stored apart from the working key, so that whoever steals
   one does not also hold the other.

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

1. A `retirement` entry ends an identity. It names `retired`, `successor`, `reason`
   (`compromised`, `lost` or `rotated`) and `effective_at`, and MUST be signed with the
   retired identity's **recovery** key (role `recovery`).
2. The ledger MUST refuse a retirement unless: the retired identity is enrolled and
   active; the successor is enrolled, active, different from the retired identity, of
   the same type, and not already the successor of another identity.
3. After a retirement the retired identity's status is `retired` (reason `rotated`) or
   `compromised` (reasons `compromised`, `lost`). An identity that is not active MUST NOT
   be named as the signing agent, reviewer, party or member of any new entry.
4. The successor's record starts from its own receipts. Readers MUST NOT add the
   predecessor's receipts to the successor's figures; records show the link in both
   directions (05 §2).
5. **Exposure.** When a working key is known to be public, the operator appends an
   `exposure` entry naming the key id, `exposed_at` and an `evidence_ref`. The identity
   becomes `compromised` if it was active, and receipts with `finished_at` at or after
   the earliest `exposed_at` for that key do not count (04 §1). An exposure needs no
   action by the key holder.

## 7. Organizations

1. An organization is an identity of type `org`. A `membership` entry links an `org`
   identity and an `agent` identity from `start`; it MUST be signed by both (roles `org`
   and `member`) and MUST be refused while the same pair already has a current
   membership.
2. A `membership_end` entry ends a current membership at `end`. It MUST be signed by the
   party named in `by`, which MUST be the org or the member (role `party`).
3. A membership changes no figure. Each member's receipts stay on the member's own
   record, during and after the membership.

## Rationale (non-normative)

The working/recovery split exists because keys leak. A thief of the working key can sign
new work but cannot retire the identity or name a successor; the owner, holding the
recovery key, can. The birthplace rule exists because some secure stores never release
a key: an identity born there is stranded the day the device or vendor changes.
PBKDF2-SHA-256 was chosen over scrypt or Argon2 because it is available in every browser
and mainstream standard library, so one file opens everywhere; the passphrase remains
the main protection.
