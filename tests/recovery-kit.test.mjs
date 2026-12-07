// Recovery kit text (schore-recovery/v1), encrypted recovery file (schore-recovery-file/v1)
// and the relay seal, against spec/01-identity-and-keys.md §8. The vector is read from the
// spec text AND kept here, so a change to either one fails. The vector is public test data:
// never use these seeds for anything real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPrivateKey, createPublicKey, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  RECOVERY_PREFIX, formatRecoveryKit, parseRecoveryKit, recoveryKitPaper,
  sealRecoveryFile, openRecoveryFile, sealKit, unsealKit, keyIdFromPub, ONBOARDING_ENROLL_STORE,
} from '../kit/schore.mjs';

const SPEC = readFileSync(fileURLToPath(new URL('../spec/01-identity-and-keys.md', import.meta.url)), 'utf8');
const VECTOR = 'SCHORE-RECOVERY-V1-AEAQEAYEAUDAOCAJBIFQYDIOB4IBCEQTCQKRMFYYDENBWHA5DYPSAIJCEMSCKJRHFAUSUKZMFUXC6MBRGIZTINJWG44DSOR3HQ6T4P2A73NBK3A';
const W = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 0x01)); // 0x01..0x20
const R = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 0x21)); // 0x21..0x40
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const section8 = SPEC.slice(SPEC.indexOf('## 8. Recovery kit'), SPEC.indexOf('## Rationale'));
const specKit = section8.split('\n').filter((l) => /^SCHORE-RECOVERY-V1-[A-Z2-7]+$/.test(l));
const specPaper = section8.split('\n').filter((l) => /^([A-Z2-7]{4} ){27}[A-Z2-7]{3}$/.test(l));
const row = (name) => { const m = new RegExp('^\\| ' + name + ' \\| `([^`]+)` \\|$', 'm').exec(section8); assert.ok(m, `spec §8.5 row "${name}"`); return m[1]; };
const pubOf = (seed) => createPublicKey(createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' })).export({ format: 'jwk' }).x;

test('the spec states exactly one vector, and it is the one this test holds', () => {
  assert.equal(specKit.length, 1);
  assert.equal(specKit[0], VECTOR);
  assert.equal(specPaper.length, 1);
});

test('formatRecoveryKit reproduces the spec vector (bytes, checksum, prefix, 111 characters)', () => {
  const text = formatRecoveryKit(W, R);
  assert.equal(text, specKit[0]);
  assert.equal(text.length - RECOVERY_PREFIX.length, 111);
  const body = Buffer.concat([Buffer.from([1]), W, R]);
  assert.equal(createHash('sha256').update(body).digest().subarray(0, 4).toString('hex'), row('checksum \\(hex\\)'));
  assert.equal(recoveryKitPaper(text), specPaper[0]);
});

test('public keys and key ids derived from the vector seeds match the spec table', () => {
  assert.equal(pubOf(W), row('working public key'));
  assert.equal(pubOf(R), row('recovery public key'));
  assert.equal(keyIdFromPub(pubOf(W)), row('working key id'));
  assert.equal(keyIdFromPub(pubOf(R)), row('recovery key id'));
});

test('parseRecoveryKit reads the canonical text, lower case, and the paper view after the prefix', () => {
  for (const t of [VECTOR, VECTOR.toLowerCase(), RECOVERY_PREFIX + specPaper[0], ' ' + RECOVERY_PREFIX + '\n' + specPaper[0].replace(/ /g, '-') + '\n']) {
    const { workingSeed, recoverySeed } = parseRecoveryKit(t);
    assert.ok(workingSeed.equals(W) && recoverySeed.equals(R));
  }
});

test('parseRecoveryKit refuses a one-character typo', () => {
  const typo = VECTOR.slice(0, 30) + (VECTOR[30] === 'Q' ? 'R' : 'Q') + VECTOR.slice(31);
  assert.notEqual(typo, VECTOR);
  assert.throws(() => parseRecoveryKit(typo), /typo or is incomplete/);
});

test('every one-character substitution after the prefix is refused, except 7 that touch only the 3 ignored bits', () => {
  const P = RECOVERY_PREFIX.length;
  let tried = 0; const accepted = [];
  for (let i = P; i < VECTOR.length; i++) {
    for (const c of ALPHABET) {
      if (c === VECTOR[i]) continue;
      tried++;
      try {
        const s = parseRecoveryKit(VECTOR.slice(0, i) + c + VECTOR.slice(i + 1));
        accepted.push({ pos: i - P, same: s.workingSeed.equals(W) && s.recoverySeed.equals(R) });
      } catch { /* refused */ }
    }
  }
  assert.equal(tried, 3441);
  assert.equal(accepted.length, 7);
  assert.ok(accepted.every((a) => a.pos === 110 && a.same), 'only the last character, same seeds');
});

test('missing prefix, wrong version, truncated, too long, or a character outside the alphabet is refused', () => {
  const bad = [
    VECTOR.slice(RECOVERY_PREFIX.length),
    VECTOR.replace('-V1-', '-V2-'),
    VECTOR.slice(0, -1),
    VECTOR + 'A',
    VECTOR.slice(0, 40) + '0' + VECTOR.slice(41),
    '',
  ];
  for (const t of bad) assert.throws(() => parseRecoveryKit(t), /typo or is incomplete/);
});

test('schore-recovery-file/v1: round trip, and refusals in the order of spec 01 §8.2', () => {
  const keyId = keyIdFromPub(pubOf(W));
  const pass = 'sample passphrase for tests';
  const file = sealRecoveryFile(VECTOR, keyId, pass, { salt: Buffer.alloc(16, 7), iv: Buffer.alloc(12, 9) });
  const f = JSON.parse(file);
  assert.deepEqual(Object.keys(f).sort(), ['cipher', 'ciphertext', 'format', 'kdf', 'key_id', 'warning']);
  assert.equal(f.format, 'schore-recovery-file/v1');
  assert.equal(f.key_id, keyId);
  assert.equal(openRecoveryFile(file, pass), VECTOR);
  // NFC: the same passphrase in another Unicode normal form opens the file.
  const nfc = 'café sample passphrase';
  assert.equal(openRecoveryFile(sealRecoveryFile(VECTOR, keyId, nfc), nfc.normalize('NFD')), VECTOR);
  const edit = (fn) => { const g = JSON.parse(file); fn(g); return JSON.stringify(g); };
  assert.throws(() => openRecoveryFile(edit((g) => { g.format = 'schore-key/v1'; }), pass), /not a schore-recovery-file\/v1 file/);
  assert.throws(() => openRecoveryFile(edit((g) => { g.kdf.iterations = 599_999; }), pass), /unsupported/);
  assert.throws(() => openRecoveryFile(edit((g) => { g.kdf.iterations = 10_000_001; }), pass), /unsupported/);
  assert.throws(() => openRecoveryFile(edit((g) => { g.cipher.iv = Buffer.alloc(11).toString('base64url'); }), pass), /unsupported/);
  assert.throws(() => openRecoveryFile(file, 'wrong passphrase here'), /wrong passphrase or damaged/);
  assert.throws(() => openRecoveryFile(edit((g) => { g.key_id = keyIdFromPub(pubOf(R)); }), pass), /wrong passphrase or damaged/, 'key_id is in the associated data');
});

test('relay seal: opens only with K and the same working key id; at most 1,024 characters', () => {
  const keyId = keyIdFromPub(pubOf(W));
  const { sealed, k } = sealKit(VECTOR, keyId);
  assert.ok(sealed.length <= 1024);
  assert.ok(!sealed.includes('=') && !k.includes('='));
  assert.equal(Buffer.from(k, 'base64url').length, 32);
  assert.equal(unsealKit(sealed, k, keyId), VECTOR);
  assert.throws(() => unsealKit(sealed, k, keyIdFromPub(pubOf(R))), /could not open/);
  assert.throws(() => unsealKit(sealed, Buffer.alloc(32).toString('base64url'), keyId), /could not open/);
});

test('spec 01 §8.3: the enrollment store must not reveal the backup outcome; one fixed value', () => {
  assert.ok(!SPEC.includes('owner-backup'), 'no outcome-dependent store name in the spec');
  assert.match(section8, /`store` MUST NOT reveal whether a backup was made/);
  assert.match(section8, /`\{"kind": "exportable", "name": "agent-onboarding"\}`/);
  assert.deepEqual({ ...ONBOARDING_ENROLL_STORE }, { kind: 'exportable', name: 'agent-onboarding' }, 'the kit enrolls with the value the spec names');
});
