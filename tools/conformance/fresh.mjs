// Fresh inputs for the conformance runner, made anew on every run, so that no answer can
// be looked up in this repository. SAMPLE DATA: every key is a throwaway generated here
// and discarded after the run; every id, label and number is random.
//
//   freshVectors()  a fresh key, freshly signed items (one tampered) and a small chain
//   freshLedger()   a small valid ledger: genesis, formula, two sources, four agents,
//                   receipts with countersigns, two checkpoints
//   randomAsOf()    a random as_of after a ledger's last entry
import { generateKeyPairSync, randomBytes, randomInt, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as rc from '../recompute/recompute.mjs';

const ROOT = new URL('../../', import.meta.url);
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const hex = (n) => randomBytes(n).toString('hex');
const pick = (a) => a[randomInt(a.length)];

export function freshKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'jwk' }).x;
  return { pub, id: rc.keyId(pub), sign: (kind, body) => sign(null, rc.message(kind, body), privateKey).toString('base64url') };
}
const sig = (k, role, kind, body) => ({ role, key: k.pub, sig: k.sign(kind, body) });

/** A small chain of entries, hashed, from [kind, body, [[key, role]...]] triples. */
function chain(specs, start = Date.parse('2025-01-01T00:00:00Z')) {
  let prev = '0'.repeat(64), t = start;
  return specs.map(([kind, body, signers, at], i) => {
    t = at ?? t + 60_000;
    const e = { seq: i + 1, kind, recorded_at: iso(t), body, signatures: signers.map(([k, role]) => sig(k, role, kind, body)), prev_hash: prev };
    e.entry_hash = rc.entryHashOf(prev, e);
    prev = e.entry_hash;
    return e;
  });
}

/** Bodies that exercise canonical JSON: key order by UTF-16 units, nesting, negatives, non-ASCII. */
function freshBody() {
  const k = () => pick(['a', 'B', '10', '9', 'é', 'e', 'z_' + hex(2), '\u{1F9FE}', 'Ω']);
  const scalar = () => pick([randomInt(-1_000_000, 1_000_000), 'x' + hex(3) + pick(['', ' é', ' 🧾', '\n', '"q"']), true, false, null]);
  const obj = (d) => Object.fromEntries(Array.from({ length: 2 + randomInt(4) }, () => [k(), d > 0 && randomInt(3) === 0 ? (randomInt(2) ? obj(d - 1) : [scalar(), obj(d - 1), scalar()]) : scalar()]));
  return { v: 1, ...obj(2) };
}

export function freshVectors() {
  const key = freshKey();
  const items = Array.from({ length: 4 }, () => {
    const kind = pick(['ledger_genesis', 'presentation', 'nested_example', 'record_statement']);
    const body = freshBody();
    return { kind, body, signature: key.sign(kind, body) };
  });
  const t = items[0];
  const tamperedBody = structuredClone(t.body);
  tamperedBody['tampered_' + hex(2)] = 1;
  items.push({ kind: t.kind, body: tamperedBody, signature: t.signature });
  const created = iso(Date.parse('2025-01-01T00:00:00Z') + randomInt(300) * 86_400_000);
  const g = { v: 1, operator_key: key.pub, name: 'Schore', environment: 'local-dev', created_at: created };
  const c = chain([['ledger_genesis', g, [[key, 'operator']], Date.parse(created)]]);
  for (let i = 0; i < 2; i++) {
    const head = c[c.length - 1];
    const body = { v: 1, seq: head.seq, entries: head.seq, head_hash: head.entry_hash, at: iso(Date.parse(head.recorded_at) + 30_000) };
    const e = { seq: head.seq + 1, kind: 'checkpoint', recorded_at: iso(Date.parse(head.recorded_at) + 60_000), body, signatures: [sig(key, 'operator', 'checkpoint', body)], prev_hash: head.entry_hash };
    e.entry_hash = rc.entryHashOf(head.entry_hash, e);
    c.push(e);
  }
  return {
    input: { about: 'SAMPLE DATA, generated for this run with a throwaway key (tools/conformance/README.md).', public_key: key.pub, items, chain: c.map(({ entry_hash, ...e }) => e) },
    answers: {
      key_id: key.id,
      items: items.map((it, i) => ({ canonical: rc.canon(it.body), message_hex: rc.message(it.kind, it.body).toString('hex'), signature_valid: i < items.length - 1 })),
      chain: c.map((e) => e.entry_hash),
    },
  };
}

let FORMULA = null;
function formulaBody(effective_at) {
  if (!FORMULA) {
    const line = readFileSync(new URL('vectors/sample-ledger.ndjson', ROOT), 'utf8').split('\n').find((l) => l.includes('"kind":"formula_version"'));
    FORMULA = JSON.parse(line).body;
  }
  return { ...structuredClone(FORMULA), effective_at };
}

/**
 * A small, valid, freshly keyed ledger. Every receipt is countersigned right away, so no
 * follow-up is ever due; tools get enough receipts to be rated (min_cohort of formula v1).
 */
export function freshLedger() {
  const op = freshKey();
  const tag = hex(3);
  const srcKeys = [freshKey(), freshKey()];
  const tools = [
    { id: `fresh-${tag}-a`, name: `Fresh Tool ${tag} A`, category: 'booking', first_party: false, job: 'booking' },
    { id: `fresh-${tag}-b`, name: `Fresh Tool ${tag} B`, category: 'crm', first_party: randomInt(2) === 1, job: 'crm_update' },
  ];
  const agents = Array.from({ length: 4 }, (_, i) => ({ w: freshKey(), r: freshKey(), label: `Fresh Agent ${tag} ${i + 1}` }));
  let t = Date.parse('2025-01-01T00:00:00Z') + randomInt(200) * 86_400_000;
  const step = (sec) => (t += sec * 1000);
  const specs = [];
  const add = (kind, body, signers) => specs.push([kind, body, signers, step(30 + randomInt(90))]);
  add('ledger_genesis', { v: 1, operator_key: op.pub, name: 'Schore', environment: 'local-dev', created_at: iso(t) }, [[op, 'operator']]);
  add('formula_version', formulaBody(iso(t)), [[op, 'operator']]);
  const sources = srcKeys.map((k, i) => ({ v: 1, source_id: `fresh-${tag}-src-${i + 1}`, name: `Fresh Source ${tag} ${i + 1}`, source_key: k.pub, tools: tools.map(({ job, ...x }) => x), environment: 'local-dev', approved_at: iso(t) }));
  for (const [i, s] of sources.entries()) add('source_registered', s, [[op, 'operator'], [srcKeys[i], 'source']]);
  for (const a of agents) {
    const body = { v: 1, agent_key: a.w.pub, recovery_key: a.r.pub, label: a.label, type: 'agent', store: { kind: 'exportable', name: 'file' }, no_reset_ack: true, enrolled_at: iso(t) };
    add('identity_enrolled', body, [[a.w, 'agent'], [a.r, 'recovery']]);
  }
  let n = 0;
  const counts = [24 + randomInt(10), 22 + randomInt(10), 6 + randomInt(8), 3 + randomInt(5)];
  const jobs = agents.flatMap((a, i) => Array.from({ length: counts[i] }, () => a)).sort(() => randomInt(3) - 1);
  for (const a of jobs) {
    step(3600 + randomInt(5 * 86400));
    const tool = randomInt(4) === 0 ? tools[1] : tools[0];
    const si = randomInt(2);
    n++;
    const body = {
      v: 1, receipt_id: `fresh-${tag}-r${n}`, source_id: sources[si].source_id, agent: a.w.id, tool: tool.id, tool_version: '1.0', job_type: tool.job,
      outcome: pick(['completed', 'completed', 'completed', 'completed', 'partial', 'blocked']), duration_sec: 5 + randomInt(600), tool_calls: randomInt(6) === 0 ? null : randomInt(40),
      tokens: randomInt(3) === 0 ? null : 100 + randomInt(4000), runtime: { software: 'fresh-runtime', software_version: null, model: randomInt(2) ? 'fresh-model' : null },
      proof: `fresh-${tag}-p${n}`, finished_at: iso(t - (10 + randomInt(50)) * 1000), source: 'production', task_id: null,
      terms: { profile: `${tool.job}/v1`, countersign_days: 1 + randomInt(30) },
    };
    add('receipt', body, [[srcKeys[si], 'source']]);
    const r = randomInt(10);
    const agree = r !== 0;
    const cs = { v: 1, receipt: null, agent: a.w.id, agree, ratings: agree && r > 2 ? { usefulness: 1 + randomInt(5), ease: 1 + randomInt(5), reliability: 1 + randomInt(5) } : null, note: null, signed_at: iso(t + 20_000) };
    specs.push(['countersign', cs, [[a.w, 'agent']], step(40)]);
    if (n === 20) specs.push(['checkpoint', null, [[op, 'operator']], step(60)]);
  }
  specs.push(['checkpoint', null, [[op, 'operator']], step(60)]);
  // Hash in order, filling the fields that depend on earlier hashes (receipt links, checkpoints).
  const out = [];
  let prev = '0'.repeat(64);
  for (const [kind, body0, signers, at] of specs) {
    const body = body0 ?? {};
    if (kind === 'countersign') body.receipt = out[out.length - 1].entry_hash;
    if (kind === 'checkpoint') Object.assign(body, { v: 1, seq: out.length, entries: out.length, head_hash: prev, at: iso(at - 30_000) });
    const e = { seq: out.length + 1, kind, recorded_at: iso(at), body, signatures: signers.map(([k, role]) => sig(k, role, kind, body)), prev_hash: prev };
    e.entry_hash = rc.entryHashOf(prev, e);
    prev = e.entry_hash;
    out.push(e);
  }
  return out;
}

/** A random as_of, at midnight UTC, from 1 to 1,500 days after the last entry. */
export function randomAsOf(entries) {
  const last = Date.parse(entries[entries.length - 1].recorded_at);
  return new Date(last + (1 + randomInt(1500)) * 86_400_000).toISOString().slice(0, 10) + 'T00:00:00Z';
}
