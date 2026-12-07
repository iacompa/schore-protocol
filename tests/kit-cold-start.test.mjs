// The agent's two calls, cold, in both kits, against the in-process stub ledger
// (tests/helpers/stub-ledger.mjs; no hosted service): (a) check a tool in one call,
// (b) countersign a receipt, by hand and automatically (spec 02 §3.2, §3.5; 07 §3).
// The identity is made and enrolled by kit/schore.mjs in a throwaway home; the Python kit
// (kit/python/schore_kit.py) opens the same schore-key/v1 file and signs with it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sign } from 'node:crypto';
import { signingMessage, isoNow } from '../kit/schore.mjs';
import { startStubLedger } from './helpers/stub-ledger.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const X = JSON.parse(readFileSync(join(ROOT, 'vectors/sample-ledger-expected.json'), 'utf8'));
const py = spawnSync('python3', ['--version']).status === 0;
const skip = !py && 'python3 not available';
const PASS = 'kit-python-test-working-pass';
let L, home, agent;

const proc = (cmd, args, env) => new Promise((resolve) => {
  const p = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, SCHORE_HOME: home, SCHORE_URL: L.base, SCHORE_PASSPHRASE: PASS, SCHORE_RECOVERY_PASSPHRASE: 'kit-python-test-recovery-pass', ...env } });
  let out = '', err = '';
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (err += d));
  p.on('close', (code) => resolve({ code, out, err }));
});
const jsKit = (...args) => proc(process.execPath, ['kit/schore.mjs', ...args]);
const pyKit = (...args) => proc('python3', ['kit/python/schore_kit.py', ...args]);

async function fileReceipt(overrides = {}) {
  const body = { v: 1, receipt_id: 'kit-py-' + Math.random().toString(36).slice(2, 10), source_id: 'sample-source-a', agent, tool: 'sample-booking', tool_version: '1.0', job_type: 'booking', outcome: 'completed', duration_sec: 40, tool_calls: 5, tokens: null, runtime: { software: 'kit-test', software_version: null, model: null }, proof: 'kit-py-proof', finished_at: isoNow(), source: 'production', task_id: null, terms: { profile: 'booking/v1', countersign_days: 7 }, ...overrides };
  const sig = sign(null, signingMessage('receipt', body), L.source.key).toString('base64url');
  const res = await fetch(L.base + '/v1/receipts', { method: 'POST', body: JSON.stringify({ body, signatures: [{ role: 'source', key: L.source.pub, sig }], private: { workspace: 'ws_sample_0001', reviews_enabled: true, errors: { count: 0, recoverable: 0 } } }) });
  assert.equal(res.status, 201);
  return (await res.json()).entry_hash;
}

before(async () => {
  L = await startStubLedger();
  home = mkdtempSync(join(tmpdir(), 'schore-kit-py-'));
  const init = await jsKit('init', '--store', 'file', '--label', 'Kit Python Agent', '--i-understand-no-reset');
  assert.equal(init.code, 0, init.err);
  agent = JSON.parse(init.out).key_id;
  assert.equal((await jsKit('enroll')).code, 0);
});
after(() => L.close());

test('(a) check in one call: JS kit and Python kit return the ledger\'s check response', { skip }, async () => {
  const want = X.checks.find((c) => c.tool === 'sample-booking' && c.job === 'booking');
  const js = await jsKit('check', 'sample-booking', 'booking');
  assert.equal(js.code, 0, js.err);
  assert.deepEqual(JSON.parse(js.out), want);
  const p = await pyKit('check', 'sample-booking', 'booking');
  assert.equal(p.code, 0, p.err);
  assert.deepEqual(JSON.parse(p.out), want);
  // As a library: one function call. (Async spawn: the stub ledger runs in this process.)
  const lib = await proc('python3', ['-c', `import sys, json; sys.path.insert(0, "kit/python"); import schore_kit as K; print(json.dumps(K.check("sample-booking", "booking", base_url="${L.base}")))`]);
  assert.deepEqual(JSON.parse(lib.out), want, lib.err);
  const unknown = await pyKit('check', 'no-such-tool', 'booking');
  assert.equal(JSON.parse(unknown.out).rated, false);
});

test('(b) countersign: the Python kit opens the JS kit\'s key file and the stub ledger accepts its signature', { skip }, async () => {
  const h = await fileReceipt();
  const r = await pyKit('countersign', h, '--ratings', '5,4,5', '--note', 'Clear errors, quick confirmations.');
  assert.equal(r.code, 0, r.err);
  assert.equal(L.receipts.get(h).countersigned, true);
  const again = await pyKit('countersign', h);
  assert.equal(again.code, 1);
  assert.match(again.err, /409/);
  const wrong = await pyKit('countersign', await fileReceipt(), '--disagree');
  assert.equal(wrong.code, 0, wrong.err);
  const badPass = await proc('python3', ['kit/python/schore_kit.py', 'countersign', await fileReceipt()], { SCHORE_PASSPHRASE: 'not-the-passphrase' });
  assert.equal(badPass.code, 1);
  assert.match(badPass.err, /cannot open/);
});

test('(b) automatic countersign, both kits: a match is signed, a mismatch writes nothing and says why', { skip }, async () => {
  const shapes = [];
  for (const kit of [jsKit, pyKit]) {
    const h = await fileReceipt({ outcome: 'blocked' });
    const miss = await kit('countersign', h, '--auto', '--expect-tool', 'sample-booking', '--expect-outcome', 'completed');
    assert.equal(miss.code, 0, miss.err);
    const m = JSON.parse(miss.out);
    assert.equal(m.countersigned, false);
    assert.deepEqual(m.mismatches, [{ field: 'outcome', expected: 'completed', got: 'blocked' }]);
    assert.equal(L.receipts.get(h).countersigned, false, 'nothing was written');
    const ok = JSON.parse((await kit('countersign', h, '--auto', '--expect-tool', 'sample-booking', '--expect-outcome', 'blocked')).out);
    assert.equal(ok.countersigned, true);
    assert.equal(L.receipts.get(h).countersigned, true);
    shapes.push({ miss: m, ok: { ...ok, entry_hash: typeof ok.entry_hash, seq: typeof ok.seq } });
  }
  // The two kits return the same shape: same keys, no key set to null where the other leaves it out.
  assert.deepEqual(shapes[1], shapes[0]);
  console.log(`[evidence] auto countersign, JS and Python: same result shape ${JSON.stringify(shapes[0])}`);
});

test('no request the kits sent carries key material', { skip }, () => {
  const kf = JSON.parse(readFileSync(join(home, 'identity.key.json'), 'utf8'));
  for (const body of L.requests) {
    assert.ok(!body.includes('PRIVATE KEY'), 'no PEM'); // scan-allow
    assert.ok(!body.includes(kf.ciphertext), 'no key-file ciphertext');
    assert.ok(!body.includes(PASS), 'no passphrase');
  }
  console.log(`[evidence] ${L.requests.length} request bodies checked: no key material, no passphrase`);
});

test('the Python kit\'s offline tests pass (kit/python/test_schore_kit.py)', { skip }, () => {
  const r = spawnSync('python3', ['kit/python/test_schore_kit.py'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  console.log(`[evidence] ${r.stdout.trim().split('\n').at(-1)}`);
});

test('Python signatures equal Node\'s for the same seed and message (Ed25519 is deterministic)', { skip }, async () => {
  const { createPrivateKey, randomBytes } = await import('node:crypto');
  for (let i = 0; i < 5; i++) {
    const seed = randomBytes(32), msg = randomBytes(1 + i * 40);
    const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
    const node = sign(null, msg, createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })).toString('hex');
    const r = spawnSync('python3', ['-c', `import sys; sys.path.insert(0, "kit/python"); import schore_kit as K; print(K.ed25519_sign(bytes.fromhex("${seed.toString('hex')}"), bytes.fromhex("${msg.toString('hex')}")).hex())`], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(r.stdout.trim(), node);
  }
});

test('kit/examples/quickstart.mjs (JSDoc-typed) runs both calls: check, then automatic countersign', async () => {
  const h = await fileReceipt();
  const r = await proc(process.execPath, ['kit/examples/quickstart.mjs', 'sample-booking', 'booking', h]);
  assert.equal(r.code, 0, r.err);
  const [line, json] = r.out.trim().split('\n');
  assert.equal(line, 'sample-booking / booking: score 4.2 over 363 verified jobs, completion 81-89%');
  assert.equal(JSON.parse(json).countersigned, true);
  assert.equal(L.receipts.get(h).countersigned, true);
  const unrated = await proc(process.execPath, ['kit/examples/quickstart.mjs', 'no-such-tool', 'booking']);
  assert.equal(unrated.out.trim(), 'no-such-tool / booking: not rated (unknown tool)');
});
