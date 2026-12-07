// The agent kit end to end against a stub ledger (tests/helpers/stub-ledger.mjs):
// key custody rules of spec/01-identity-and-keys.md and the write formats of spec/02.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signingMessage, isoNow, verify, checkStatement } from '../kit/schore.mjs';
import { sign } from 'node:crypto';
import { startStubLedger } from './helpers/stub-ledger.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PKCS8_ED25519_PREFIX_B64 = 'MC4CAQAwBQYDK2VwBCIEI'; // DER header of an unencrypted Ed25519 PKCS8 key — scan-allow
const leaks = (s) => s.includes('PRIVATE KEY') /* scan-allow */ || s.includes(PKCS8_ED25519_PREFIX_B64) || s.includes(Buffer.from(PKCS8_ED25519_PREFIX_B64, 'base64').toString('base64url'));
const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
const outputs = [];
let L;
before(async () => { L = await startStubLedger(); });
after(() => L.close());

function kit(home, args, extra = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [join(ROOT, 'kit/schore.mjs'), ...args], { env: { ...process.env, SCHORE_HOME: home, SCHORE_URL: L.base, SCHORE_PASSPHRASE: 'kit-test-working-pass', SCHORE_RECOVERY_PASSPHRASE: 'kit-test-recovery-pass', ...extra } });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => { outputs.push(out, err); resolve({ code, out, err }); });
  });
}
async function fileReceipt(agent) {
  const body = { v: 1, receipt_id: 'kit-test-' + Math.random().toString(36).slice(2, 10), source_id: 'sample-source-a', agent, tool: 'sample-booking', tool_version: '1.0', job_type: 'booking', outcome: 'completed', duration_sec: 40, tool_calls: 5, tokens: null, runtime: { software: 'kit-test', software_version: null, model: null }, proof: 'kit-test-proof', finished_at: isoNow(), source: 'production', task_id: null, terms: { profile: 'booking/v1', countersign_days: 7 } };
  const sig = sign(null, signingMessage('receipt', body), L.source.key).toString('base64url');
  const res = await fetch(L.base + '/v1/receipts', { method: 'POST', body: JSON.stringify({ body, signatures: [{ role: 'source', key: L.source.pub, sig }], private: { workspace: 'ws_sample_0001', reviews_enabled: true, errors: { count: 0, recoverable: 0 } } }) });
  assert.equal(res.status, 201);
  return (await res.json()).entry_hash;
}

const homeA = mkdtempSync(join(tmpdir(), 'schore-kit-a-'));

test('a key may not be BORN in a one-way store: refused with the reason, nothing written', async () => {
  const r = await kit(homeA, ['init', '--store', 'one-way-demo', '--label', 'One Way Born', '--i-understand-no-reset']);
  assert.equal(r.code, 2);
  assert.match(r.err, /may not be born in a one-way store/);
  assert.deepEqual(walk(homeA), []);
});

test('a failed init (missing recovery passphrase) writes nothing; weak or equal passphrases are refused', async () => {
  const h = mkdtempSync(join(tmpdir(), 'schore-kit-f-'));
  const bad = await kit(h, ['init', '--label', 'No Leftovers', '--i-understand-no-reset'], { SCHORE_RECOVERY_PASSPHRASE: '' });
  assert.notEqual(bad.code, 0);
  assert.deepEqual(walk(h), []);
  const short = await kit(h, ['init', '--label', 'Short Pass', '--i-understand-no-reset'], { SCHORE_PASSPHRASE: 'short', SCHORE_RECOVERY_PASSPHRASE: 'recovery-pass-long' });
  assert.match(short.err, /at least 12 characters/);
  const same = await kit(h, ['init', '--label', 'Same Pass', '--i-understand-no-reset'], { SCHORE_PASSPHRASE: 'same-passphrase-x', SCHORE_RECOVERY_PASSPHRASE: 'same-passphrase-x' });
  assert.match(same.err, /different passphrase for the recovery key/);
  const noAck = await kit(h, ['init', '--label', 'No Ack']);
  assert.match(noAck.err, /i-understand-no-reset/);
  assert.deepEqual(walk(h), []);
});

let agentA = '';
test('init → enroll → countersign: the ledger stub accepts schema-valid, correctly signed writes', async () => {
  const init = await kit(homeA, ['init', '--store', 'file', '--label', 'Kit Agent', '--i-understand-no-reset']);
  assert.equal(init.code, 0, init.err);
  agentA = JSON.parse(init.out).key_id;
  assert.match(agentA, /^sc1[a-z2-7]{26}$/);
  assert.equal((await kit(homeA, ['enroll'])).code, 0);
  assert.ok(L.ids.has(agentA));
  const h = await fileReceipt(agentA);
  const cs = await kit(homeA, ['countersign', h, '--ratings', '5,4,5', '--note', 'Clear errors, quick confirmations.']);
  assert.equal(cs.code, 0, cs.err);
  assert.equal(L.receipts.get(h).countersigned, true);
  const again = await kit(homeA, ['countersign', h]);
  assert.match(again.err, /409/);
});

test('a working copy in a one-way store signs, and the original stays exportable', async () => {
  const c = await kit(homeA, ['copy-to', 'one-way-demo']);
  assert.equal(c.code, 0, c.err);
  assert.equal(JSON.parse(c.out).exportable, false);
  const h = await fileReceipt(agentA);
  assert.equal((await kit(homeA, ['countersign', h])).code, 0);
});

test('presentation: the signature verifies under the identity key and the stub /v1/verify accepts it', async () => {
  const p = await kit(homeA, ['present', '--audience', 'Sample Business', '--challenge', 'sample-challenge-0001']);
  const pres = JSON.parse(p.out);
  const { signature, ...body } = pres;
  assert.equal(verify(L.ids.get(agentA).pub, 'presentation', body, signature), true);
  const v = await (await fetch(L.base + '/v1/verify', { method: 'POST', body: p.out })).json();
  assert.equal(v.valid, true);
});

test('retirement is signed with the RECOVERY key and by the successor; the old identity then fails verification', async () => {
  const homeB = mkdtempSync(join(tmpdir(), 'schore-kit-b-'));
  const s = await kit(homeB, ['init', '--store', 'file', '--label', 'Kit Successor', '--i-understand-no-reset']);
  const successor = JSON.parse(s.out).key_id;
  assert.equal((await kit(homeB, ['enroll'])).code, 0);
  // Naming a successor without its signature is refused before anything is sent (drift row 84).
  const bare = await kit(homeA, ['retire', '--successor', successor, '--reason', 'compromised']);
  assert.notEqual(bare.code, 0);
  assert.match(bare.err, /a retirement that names a successor needs the successor's own signature: ask the successor to run "schore accept-succession/); // the kit's own refusal, before anything is sent
  assert.equal(L.ids.get(agentA).status, 'active');
  const prop = await kit(homeB, ['accept-succession', '--retired', agentA, '--reason', 'compromised']);
  assert.equal(prop.code, 0, prop.err);
  const proposal = JSON.parse(prop.out);
  assert.deepEqual(proposal.signatures.map((x) => x.role), ['successor']);
  const file = join(mkdtempSync(join(tmpdir(), 'schore-kit-p-')), 'proposal.json');
  writeFileSync(file, prop.out);
  const noReason = await kit(homeA, ['retire', '--proposal', file]);
  assert.notEqual(noReason.code, 0);
  assert.match(noReason.err, /state --reason to confirm the proposal \(it says compromised\)/);
  const r = await kit(homeA, ['retire', '--proposal', file, '--reason', 'compromised']);
  assert.equal(r.code, 0, r.err);
  assert.equal(L.ids.get(agentA).status, 'compromised');
  const p = await kit(homeA, ['present', '--audience', 'Sample Business', '--challenge', 'sample-challenge-0002']);
  const v = await (await fetch(L.base + '/v1/verify', { method: 'POST', body: p.out })).json();
  assert.equal(v.valid, false);
});

test('export then import on another machine: the file is copied as is and keeps signing for the same identity', async () => {
  const env = { SCHORE_PASSPHRASE: 'moving-working-pass', SCHORE_RECOVERY_PASSPHRASE: 'moving-recovery-pass' };
  const homeK = mkdtempSync(join(tmpdir(), 'schore-kit-k-')), homeM = mkdtempSync(join(tmpdir(), 'schore-kit-m-'));
  const id = JSON.parse((await kit(homeK, ['init', '--label', 'Kit Born', '--i-understand-no-reset'], env)).out).key_id;
  assert.equal((await kit(homeK, ['enroll'], env)).code, 0);
  const out = join(mkdtempSync(join(tmpdir(), 'schore-kit-x-')), 'working.json');
  assert.equal((await kit(homeK, ['export', '--to', out], env)).code, 0);
  assert.match((await kit(homeK, ['export', '--to', out], env)).err, /refusing to overwrite/);
  assert.equal(statSync(out).mode & 0o077, 0);
  const wrong = await kit(homeM, ['import', out], { ...env, SCHORE_PASSPHRASE: 'not-the-passphrase' });
  assert.notEqual(wrong.code, 0);
  assert.deepEqual(walk(homeM), [], 'a failed import writes nothing');
  const imp = await kit(homeM, ['import', out], env);
  assert.equal(imp.code, 0, imp.err);
  assert.equal(JSON.parse(imp.out).key_id, id);
  assert.equal(readFileSync(join(homeM, 'identity.key.json'), 'utf8'), readFileSync(out, 'utf8'));
  const p = await kit(homeM, ['present', '--audience', 'Sample Business', '--challenge', 'moved-machine-0001'], env);
  assert.equal((await (await fetch(L.base + '/v1/verify', { method: 'POST', body: p.out })).json()).valid, true);
});

test('record statement: the sample statement checks offline against the operator key; an edited one does not', async () => {
  const st = readFileSync(new URL('../spec/examples/record-statement.json', import.meta.url), 'utf8');
  const op = JSON.parse(readFileSync(new URL('../spec/examples/entry-ledger_genesis.json', import.meta.url), 'utf8')).body.operator_key;
  const now = new Date('2026-03-02T00:00:00Z');
  assert.equal((await checkStatement(st, { operatorKey: op, now })).valid, true);
  const edited = JSON.parse(st); edited.body.verified_jobs += 1;
  assert.equal((await checkStatement(JSON.stringify(edited), { operatorKey: op, now })).valid, false);
  assert.equal((await checkStatement(st, { operatorKey: op, now: new Date('2026-04-01T00:00:00Z') })).valid, false, 'expired');
});

test('no key material in any output, request body or plain file; key files are owner-only', () => {
  assert.ok(outputs.length > 10);
  assert.deepEqual(outputs.filter(leaks), []);
  assert.ok(L.requests.length > 5);
  assert.deepEqual(L.requests.filter(leaks), []);
  const files = walk(homeA);
  for (const f of files) assert.equal(leaks(readFileSync(f, 'utf8')), false, f);
  for (const f of files) assert.equal(statSync(f).mode & 0o077, 0, `${f} must be owner-only`);
  console.log(`[evidence] scanned ${outputs.length} outputs, ${L.requests.length} request bodies, ${files.length} files: 0 contain key material`);
});
