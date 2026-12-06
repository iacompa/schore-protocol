#!/usr/bin/env node
// Independent witness. Run by someone who is NOT the ledger operator, on their own machine
// and schedule. It pulls the public export, verifies it, and checks that the chain still
// contains the exact head it saw last time. Because every entry hashes the one before it,
// one matching head proves the whole earlier history is unchanged; a mismatch proves a
// rewrite. Each observation is signed with the witness's own key, so the witness can
// publish its log anywhere and anyone can audit the ledger against it.
//
//   node tools/witness/witness.mjs init    --dir <dir>
//   node tools/witness/witness.mjs observe --dir <dir> --url <ledger>     (exit 1 on an alarm)
//   node tools/witness/witness.mjs audit   --url <ledger> --log <observations.ndjson> --key <witness public key>
//
// Specification: spec/03-ledger-and-integrity.md §7.
//
// The witness needs no account, no credentials and nothing from the operator: only the
// public export. Its private key stays in <dir> (file mode 0600) and is never sent anywhere.
import { generateKeyPairSync, createPrivateKey, sign, createHash } from 'node:crypto';
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { signingMessage, keyIdFromPub, verify } from '../../kit/schore.mjs';
import { verifyExport } from './verify-export.mjs';
import { parseNdjson } from '../recompute/recompute.mjs';

const KIND = 'witness_observation';
const iso = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

export function init(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyPath = join(dir, 'witness.pem');
  if (existsSync(keyPath)) throw new Error(`a witness key already exists in ${dir}; refusing to overwrite it`);
  const { privateKey } = generateKeyPairSync('ed25519');
  writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const pub = privateKey.export({ format: 'jwk' }).x;
  const info = { witness_key: pub, key_id: keyIdFromPub(pub), created_at: iso() };
  writeFileSync(join(dir, 'witness.pub.json'), JSON.stringify(info, null, 1) + '\n');
  return info;
}

function lastObservation(dir) {
  const p = join(dir, 'observations.ndjson');
  if (!existsSync(p)) return null;
  const good = parseNdjson(readFileSync(p, 'utf8')).filter((o) => o.body.status === 'consistent' || o.body.status === 'first');
  return good.length ? good[good.length - 1].body : null;
}

/** One observation. Returns the signed record; status is an alarm when the chain is invalid, shorter, or rewritten. */
export async function observe(dir, url, fetchImpl = fetch) {
  const key = createPrivateKey(readFileSync(join(dir, 'witness.pem'), 'utf8'));
  const pub = key.export({ format: 'jwk' }).x;
  const base = url.replace(/\/$/, '');
  const res = await fetchImpl(base + '/v1/export');
  if (!res.ok) throw new Error(`export answered HTTP ${res.status}`);
  const text = await res.text();
  const v = verifyExport(text);
  const entries = parseNdjson(text);
  const prev = lastObservation(dir);
  let status = prev ? 'consistent' : 'first', detail = null;
  if (!v.ok) { status = 'alarm_invalid_chain'; detail = v.problems.slice(0, 5); }
  else if (prev && entries.length < prev.seq) { status = 'alarm_chain_shorter'; detail = `observed seq ${prev.seq} before; the ledger now serves ${entries.length} entries`; }
  else if (prev && entries[prev.seq - 1]?.entry_hash !== prev.head_hash) {
    status = 'alarm_history_rewritten';
    detail = `entry ${prev.seq} was ${prev.head_hash} when last observed; it is now ${entries[prev.seq - 1]?.entry_hash}`;
  }
  const head = entries[entries.length - 1];
  const body = {
    v: 1, ledger: base, seq: head?.seq ?? 0, head_hash: head?.entry_hash ?? null, entries: entries.length,
    export_sha256: createHash('sha256').update(text).digest('hex'),
    previous: prev ? { seq: prev.seq, head_hash: prev.head_hash } : null,
    status, detail, observed_at: iso(),
  };
  // Keep every snapshot: an alarm is only as good as the evidence kept with it.
  mkdirSync(join(dir, 'exports'), { recursive: true });
  writeFileSync(join(dir, 'exports', `${String(body.seq).padStart(10, '0')}-${body.export_sha256.slice(0, 16)}.ndjson`), text);
  const rec = { kind: KIND, body, signature: { key: pub, sig: sign(null, signingMessage(KIND, body), key).toString('base64url') } };
  appendFileSync(join(dir, 'observations.ndjson'), JSON.stringify(rec) + '\n');
  return rec;
}

/** Anyone: does the ledger still contain every head this witness signed? */
export async function audit(url, logText, witnessKey, fetchImpl = fetch) {
  const res = await fetchImpl(url.replace(/\/$/, '') + '/v1/export');
  const entries = parseNdjson(await res.text());
  const out = { ok: false, observations: 0, bad_signature: 0, alarms_recorded: 0, still_present: 0, missing_or_changed: /** @type {any[]} */ ([]) };
  for (const o of parseNdjson(logText)) {
    out.observations++;
    if (o.signature?.key !== witnessKey || !verify(witnessKey, KIND, o.body, o.signature.sig)) { out.bad_signature++; continue; }
    if (o.body.status.startsWith('alarm')) { out.alarms_recorded++; continue; }
    if (o.body.seq === 0) { out.still_present++; continue; }
    if (entries[o.body.seq - 1]?.entry_hash === o.body.head_hash) out.still_present++;
    else out.missing_or_changed.push({ seq: o.body.seq, observed: o.body.head_hash, now: entries[o.body.seq - 1]?.entry_hash ?? null, observed_at: o.body.observed_at });
  }
  out.ok = out.bad_signature === 0 && out.missing_or_changed.length === 0;
  return out;
}

async function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const cmd = argv[2];
  if (cmd === 'init') { console.log(JSON.stringify(init(arg('--dir') ?? 'witness'), null, 1)); return 0; }
  if (cmd === 'observe') {
    if (!arg('--url')) { console.log('observe needs --url <ledger base URL>, e.g. https://schore.ai'); return 2; }
    const r = await observe(arg('--dir') ?? 'witness', arg('--url'));
    console.log(`${r.body.status}: seq ${r.body.seq} head ${String(r.body.head_hash).slice(0, 16)}…${r.body.detail ? ' — ' + JSON.stringify(r.body.detail) : ''}`);
    return r.body.status.startsWith('alarm') ? 1 : 0;
  }
  if (cmd === 'audit') {
    if (!arg('--url') || !arg('--log') || !arg('--key')) { console.log('audit needs --url <ledger> --log <observations.ndjson> --key <witness public key>'); return 2; }
    const r = await audit(arg('--url'), readFileSync(arg('--log'), 'utf8'), arg('--key'));
    console.log(JSON.stringify(r, null, 1));
    return r.ok ? 0 : 1;
  }
  console.log('usage: witness.mjs init --dir <dir> | observe --dir <dir> --url <ledger> | audit --url <ledger> --log <file> --key <witness public key>');
  return 2;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv).then((c) => process.exit(c), (e) => { console.error('witness error: ' + e.message); process.exit(3); });
