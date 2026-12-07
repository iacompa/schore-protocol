// The independent witness (spec/03-ledger-and-integrity.md §7) against a stub ledger that
// can be made to serve a rewritten, a truncated or a damaged chain.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonical, signingMessage } from '../kit/schore.mjs';
import { sampleKey } from '../vectors/generate-sample-ledger.mjs';
import { init, observe, audit } from '../tools/witness/witness.mjs';
import { verifyExport } from '../tools/witness/verify-export.mjs';
import { startStubLedger } from './helpers/stub-ledger.mjs';
import { createHash, sign } from 'node:crypto';

const real = readFileSync(new URL('../vectors/sample-ledger.ndjson', import.meta.url), 'utf8');
const lines = real.split('\n').filter(Boolean).map((l) => JSON.parse(l));
/**
 * A chain with a different history, as an operator holding only its own key could produce:
 * one recorded_at changed (it is hashed but not signed), every later hash recomputed, and
 * every checkpoint re-signed with the (sample) operator key.
 * It stays fully valid only if no later agent- or source-signed body names an entry whose
 * hash changed: the last receipt (still awaiting countersign, moved by one second) is such
 * an entry. Rewriting an early entry leaves later countersigns pointing at hashes that no
 * longer exist; replay then finds receipts never countersigned and lapses missing.
 */
const lastReceipt = lines.filter((e) => e.kind === 'receipt').pop();
const oneSecondLater = (t) => new Date(Date.parse(t) + 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
function rewritten(atSeq = lastReceipt.seq, to = oneSecondLater(lastReceipt.recorded_at)) {
  const op = sampleKey('operator');
  let prev = '0'.repeat(64);
  return lines.map((e) => {
    const x = { ...e, recorded_at: e.seq === atSeq ? to : e.recorded_at, prev_hash: prev };
    if (x.kind === 'checkpoint') {
      x.body = { ...x.body, head_hash: prev };
      x.signatures = [{ role: 'operator', key: op.pub, sig: sign(null, signingMessage('checkpoint', x.body), op.key).toString('base64url') }];
    }
    x.entry_hash = createHash('sha256').update(prev + canonical({ seq: x.seq, kind: x.kind, recorded_at: x.recorded_at, body: x.body, signatures: x.signatures })).digest('hex');
    prev = x.entry_hash;
    return canonical(x);
  }).join('\n') + '\n';
}
let serve = 'real', L;
const text = () => (serve === 'real' ? real : serve === 'truncated' ? real.split('\n').slice(0, 40).join('\n') + '\n' : serve === 'damaged' ? real.replace('"outcome":"completed"', '"outcome":"blocked"') : rewritten());
before(async () => { L = await startStubLedger({ exportText: text }); });
after(() => L.close());
const dir = mkdtempSync(join(tmpdir(), 'schore-witness-'));

test('init keeps the witness key owner-only and refuses to overwrite it', () => {
  const info = init(dir);
  assert.match(info.key_id, /^sc1/);
  assert.equal(statSync(join(dir, 'witness.pem')).mode & 0o077, 0);
  assert.throws(() => init(dir), /refusing to overwrite/);
});

test('first sight, then the same chain again, are consistent', async () => {
  assert.equal((await observe(dir, L.base)).body.status, 'first');
  assert.equal((await observe(dir, L.base)).body.status, 'consistent');
});

test('a rewritten history is caught, even though every signature in it is valid', async () => {
  const forged = rewritten();
  // The forged chain passes every internal check: links, signatures, signer roles,
  // checkpoints and operator follow-ups.
  assert.deepEqual(verifyExport(forged).problems, []);
  // An early rewrite strands every later reference, which replay alone already catches.
  assert.ok(verifyExport(rewritten(5, '2025-01-01T00:00:01Z')).problems.some((p) => /missing follow-up countersign_lapsed/.test(p)));
  assert.notEqual(forged, real);
  serve = 'rewritten';
  const o = await observe(dir, L.base);
  assert.equal(o.body.status, 'alarm_history_rewritten');
  serve = 'real';
});

test('a chain cut short, and a damaged chain, raise alarms', async () => {
  serve = 'truncated';
  assert.equal((await observe(dir, L.base)).body.status, 'alarm_chain_shorter');
  serve = 'damaged';
  assert.equal((await observe(dir, L.base)).body.status, 'alarm_invalid_chain');
  serve = 'real';
});

test('anyone can audit the ledger against the signed log; an edited log line fails its signature', async () => {
  const key = JSON.parse(readFileSync(join(dir, 'witness.pub.json'), 'utf8')).witness_key;
  const log = readFileSync(join(dir, 'observations.ndjson'), 'utf8');
  const ok = await audit(L.base, log, key);
  assert.equal(ok.ok, true);
  assert.equal(ok.still_present, 2);
  assert.equal(ok.alarms_recorded, 3);
  const ls = log.split('\n').filter(Boolean);
  const o = JSON.parse(ls[0]); o.body.seq = 1;
  assert.equal((await audit(L.base, [JSON.stringify(o), ...ls.slice(1)].join('\n'), key)).bad_signature, 1);
  serve = 'rewritten';
  assert.equal((await audit(L.base, log, key)).ok, false);
  serve = 'real';
});
