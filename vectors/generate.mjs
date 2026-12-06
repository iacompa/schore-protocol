// Regenerates vectors/test-vectors.json with a fresh throwaway key whose private part
// exists only in this process's memory and is discarded on exit (never written anywhere).
// Usage: node vectors/generate.mjs > vectors/test-vectors.json
// Note: regenerating changes every key and signature (fresh random keys). The committed file
// is the published vector set; regenerate only for a new vector version.
import { generateKeyPairSync, sign, createHash, createPrivateKey, createPublicKey } from 'node:crypto';
const publicKeyOf = (der) => createPublicKey(createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })).export({ format: 'jwk' }).x;
import { canonical, keyIdFromPub, signingMessage, sealKeyFile } from '../kit/schore.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const pub = publicKey.export({ format: 'jwk' }).x;
const sig = (kind, body) => sign(null, signingMessage(kind, body), privateKey).toString('base64url');

const bodies = [
  { kind: 'ledger_genesis', body: { v: 1, operator_key: pub, name: 'Schore', environment: 'local-dev', created_at: '2026-01-01T00:00:00Z' } },
  { kind: 'presentation', body: { agent: keyIdFromPub(pub), audience: 'Sample Business — café ☕ / naïve "quotes" \\ backslash', challenge: 'c2FtcGxlLWNoYWxsZW5nZS0wMDAx', signed_at: '2026-01-01T00:00:00Z' } },
  { kind: 'nested_example', body: { z: [3, 2, 1, { b: null, a: true }], a: { é: 1, e: 2, E: 3, '10': 'x', '9': 'y' }, emoji: '🧾', neg: -7, zero: 0 } },
];
const items = bodies.map(({ kind, body }) => ({
  kind, body, canonical: canonical(body), message_hex: signingMessage(kind, body).toString('hex'), signature: sig(kind, body),
}));

// A three-entry chain. entry_hash = SHA-256( prev_hash_hex || canonical({seq,kind,recorded_at,body,signatures}) )
let prev = '0'.repeat(64);
const chain = [];
const g = items[0];
const chainBodies = [
  { kind: 'ledger_genesis', body: g.body, role: 'operator' },
  { kind: 'checkpoint', body: { v: 1, seq: 1, head_hash: null, entries: 1, at: '2026-01-01T00:00:01Z' }, role: 'operator' },
  { kind: 'checkpoint', body: { v: 1, seq: 2, head_hash: null, entries: 2, at: '2026-01-01T00:00:02Z' }, role: 'operator' },
];
chainBodies.forEach((c, i) => {
  if (c.kind === 'checkpoint') c.body.head_hash = prev;
  const env = { seq: i + 1, kind: c.kind, recorded_at: `2026-01-01T00:00:0${i}Z`, body: c.body, signatures: [{ role: c.role, key: pub, sig: sig(c.kind, c.body) }] };
  const entry_hash = createHash('sha256').update(prev + canonical(env)).digest('hex');
  chain.push({ ...env, prev_hash: prev, entry_hash });
  prev = entry_hash;
});

// Key file vectors (spec/01-identity-and-keys.md §5; the vector file still names the
// earlier document title, spec/key-file.md). A SEPARATE sample key: its private half is
// deliberately recoverable from this vector (the passphrase is published), so it must
// never be used for anything. Implementations must open the valid file and refuse each variant.
const kfDer = generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' });
const kfId = keyIdFromPub(publicKeyOf(kfDer));
const kfPass = 'sample passphrase · café'; // NFC "é" (U+00E9); its NFD form must open the same file
const kfValid = sealKeyFile(kfDer, { role: 'working', identity: kfId }, kfPass);
const v = JSON.parse(kfValid);
const otherPub = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x;
const key_file = {
  about: 'SAMPLE key file. Its private key is recoverable from this vector by design: never use it.',
  file: kfValid, passphrase: kfPass, passphrase_nfd_hex: Buffer.from(kfPass.normalize('NFD'), 'utf8').toString('hex'),
  expect: { key_id: v.key_id, public_key: v.public_key, role: 'working' },
  must_refuse: [
    { why: 'wrong passphrase', file: kfValid, passphrase: 'sample passphrase · cafe' },
    { why: 'header edited (role changed)', file: JSON.stringify({ ...v, role: 'recovery' }), passphrase: kfPass },
    { why: 'header edited (public key and key id swapped to another key)', file: JSON.stringify({ ...v, public_key: otherPub, key_id: keyIdFromPub(otherPub) }), passphrase: kfPass },
    { why: 'iterations below 600000', file: sealKeyFile(kfDer, { role: 'working', identity: kfId }, kfPass, { iterations: 100_000 }), passphrase: kfPass },
    { why: 'ciphertext damaged', file: JSON.stringify({ ...v, ciphertext: (v.ciphertext[0] === 'A' ? 'B' : 'A') + v.ciphertext.slice(1) }), passphrase: kfPass },
  ],
};

process.stdout.write(JSON.stringify({
  about: 'Schore v1 test vectors. SAMPLE DATA. Signatures use a throwaway key whose private half was never stored; the key_file section uses a separate sample key that is recoverable by design. Implementations must reproduce every canonical string, message, key id and hash byte for byte, and verify every signature.',
  formats: {
    canonical: 'RFC 8785 JSON Canonicalization Scheme, integers only',
    message: 'UTF-8("schore:v1:" + kind + ":" + canonical(body))',
    signature: 'Ed25519 over message, 64 bytes, base64url without padding',
    public_key: 'Ed25519 raw 32 bytes, base64url without padding (JWK x)',
    key_id: '"sc1" + first 26 chars of lowercase RFC 4648 base32 of SHA-256(raw public key)',
    entry_hash: 'hex SHA-256 of prev_hash_hex + canonical({seq,kind,recorded_at,body,signatures}); genesis prev_hash = 64 zeros',
    key_file: 'schore-key/v1 — see spec/key-file.md',
  },
  public_key: pub, key_id: keyIdFromPub(pub), items, chain, key_file,
}, null, 1) + '\n');
