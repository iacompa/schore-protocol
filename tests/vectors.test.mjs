// The published vectors must hold for the agent kit AND the independent recompute tool:
// agreement between separately written code is the evidence (spec/08-conformance.md §3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as kit from '../kit/schore.mjs';
import * as rc from '../tools/recompute/recompute.mjs';

const V = JSON.parse(readFileSync(new URL('../vectors/test-vectors.json', import.meta.url), 'utf8'));
const impls = {
  kit: { canonical: kit.canonical, keyId: kit.keyIdFromPub, message: kit.signingMessage, verify: kit.verify, hash: null },
  recompute: { canonical: rc.canon, keyId: rc.keyId, message: rc.message, verify: rc.sigOk, hash: rc.entryHashOf },
};

for (const [name, im] of Object.entries(impls)) {
  test(`${name}: derives the published key id`, () => assert.equal(im.keyId(V.public_key), V.key_id));
  for (const item of V.items) {
    test(`${name}: ${item.kind}: canonical form, signing message and signature`, () => {
      assert.equal(im.canonical(item.body), item.canonical);
      assert.equal(Buffer.from(im.message(item.kind, item.body)).toString('hex'), item.message_hex);
      assert.equal(im.verify(V.public_key, item.kind, item.body, item.signature), true);
      // Negative controls: any change to the body, or the kind, breaks the signature.
      assert.equal(im.verify(V.public_key, item.kind, { ...item.body, _x: 1 }, item.signature), false);
      assert.equal(im.verify(V.public_key, item.kind + 'x', item.body, item.signature), false);
    });
  }
  if (im.hash) test(`${name}: reproduces the chain hashes`, () => {
    let prev = '0'.repeat(64);
    for (const e of V.chain) {
      assert.equal(e.prev_hash, prev);
      assert.equal(im.hash(prev, e), e.entry_hash);
      prev = e.entry_hash;
    }
  });
}

test('canonical form refuses non-integer numbers (bodies carry integers only)', () => {
  assert.throws(() => kit.canonical({ a: 1.5 }));
  assert.throws(() => rc.canon({ a: 1.5 }));
  assert.throws(() => kit.canonical({ a: 2 ** 53 }));
});

test('recompute replays the vector chain with zero problems, and names an altered entry', () => {
  assert.deepEqual(rc.replay(V.chain).problems, []);
  const bad = structuredClone(V.chain);
  bad[1].body.entries = 99;
  assert.ok(rc.replay(bad).problems.some((x) => x.startsWith('seq 2')));
});

test('key file vector: the kit opens it with the NFC and the NFD passphrase and refuses all 5 tampered variants', () => {
  const kf = V.key_file;
  const der = kit.openKeyFile(kf.file, kf.passphrase);
  assert.equal(kit.keyFileHeader(kf.file).key_id, kf.expect.key_id);
  der.fill(0);
  kit.openKeyFile(kf.file, Buffer.from(kf.passphrase_nfd_hex, 'hex').toString('utf8')).fill(0);
  assert.equal(kf.must_refuse.length, 5);
  for (const r of kf.must_refuse) assert.throws(() => kit.openKeyFile(r.file, r.passphrase), undefined, r.why);
});
