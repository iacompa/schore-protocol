#!/usr/bin/env node
// Builds vectors/tool-sharing.json: a small SAMPLE chain for spec 02 §5.1 item 3 as amended by the owner decision of
// 2026-12-08 (drift row 104). Two operator-path sources report on one tool; the tool's maker then proves its domain
// and registers self-serve with the same tool id, joining them (before the amendment the chain refused this). Both
// operator sources keep reporting; the maker reports too. Then three candidate entries, each the next entry after the
// chain, that every implementation MUST refuse (each refused with the core's words):
//   new-operator-source   a new operator-path source naming the tool: it now belongs to the self-serve maker
//   second-tool-owned     a new operator-path source naming a new tool first and the maker's second tool after it
//   second-self-serve     a second self-serve source with the maker's domain: one self-serve source per domain
//   legacy-domain         a self-serve source for the domain an older operator-path source holds (any source counts)
//   other-self-serve      a self-serve source of another domain naming the tool: it belongs to the maker
//   duplicate-source-id   an operator-path source reusing the maker's source_id (it must not erase the maker)
//   reused-key            a new source signing with the maker's source key
// and a pair, entries n+1 and n+2: a refused self-serve source naming the maker's tool and a new tool, then an
// operator-path source naming that new tool, which is accepted (a refused registration is not recorded).
// SAMPLE DATA: every key is derived from a public label (sampleKey, labels prefixed "tsh:"), every name, domain and
// number is invented; the formula is formula v1 with min_cohort 5 and early_below 10 (SAMPLE settings).
// Deterministic: same code, same bytes. Usage:
//   node vectors/generate-tool-sharing.mjs > vectors/tool-sharing.json
import { createHash, sign } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { sampleKey as v1SampleKey } from './generate-sample-ledger.mjs';
import { loadCore } from '../reference/js/replay.mjs';

const core = await loadCore();
const { crypto: C, state: ST, automation: AU, formula: FO } = core;

export const sampleKey = (name) => v1SampleKey('tsh:' + name);
const sig = (k, role, kind, body) => ({ role, key: k.pub, sig: sign(null, C.signingMessage(kind, body), k.key).toString('base64url') });
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

export const AS_OF = '2026-03-01T00:00:00Z';
export const TOOL = 'sample-maker-tool';
export const DOMAIN = 'sample-maker.example';
const COMMITMENTS = createHash('sha256').update('SAMPLE commitments text (tool-sharing vector)').digest('hex');
const Q = { probation_days: 90, audit_rate_ppm: 100000, post_probation_audit_rate_ppm: 20000 };

export function build() {
  let clockMs = Date.parse('2026-01-05T09:00:00Z');
  const now = () => iso(clockMs);
  const tick = (sec) => { clockMs += sec * 1000; return now(); };
  const L = new ST.Ledger();
  const entries = [];
  const OP = sampleKey('operator'), AG = { w: sampleKey('agent:working'), r: sampleKey('agent:recovery') };
  const envelope = (kind, body, signatures) => {
    const recorded_at = tick(30);
    const seq = L.head.seq + 1, prev_hash = L.head.hash;
    const env = { seq, kind, recorded_at, body, signatures };
    return { ...env, prev_hash, entry_hash: C.entryHash(prev_hash, env) };
  };
  const append = (kind, body, signatures) => {
    const e = envelope(kind, body, signatures);
    const err = L.check(kind, body, signatures, e.recorded_at);
    if (err) throw new Error(`generator bug: the core refuses ${kind} at ${e.recorded_at}: ${err}`);
    L.apply(e);
    entries.push(e);
    return e;
  };
  const write = (kind, body, signatures) => {
    const e = append(kind, body, signatures);
    for (let guard = 0; ; guard++) {
      if (guard > 100) throw new Error('follow-ups do not settle');
      const [f] = AU.followUps(L, e.recorded_at);
      if (!f) break;
      append(f.kind, f.body, [sig(OP, 'operator', f.kind, f.body)]);
    }
    return e;
  };
  /** A source_registered body for a SAMPLE source; v 2 with qualification unless v1 is asked. */
  const source = (id, key, { path = 'operator', domain = null, first_party = false, v = 2 } = {}) => {
    const base = { source_id: id, name: `SAMPLE ${id}`, source_key: key.pub, tools: [{ id: TOOL, name: 'Sample Maker Tool', category: 'booking', first_party }], environment: 'local-dev', approved_at: tick(60) };
    return v === 1 ? { v: 1, ...base } : { v: 2, ...base, qualification: { path, domain, ...Q }, commitments: COMMITMENTS };
  };
  const tool = (id, first_party = false) => ({ id, name: `SAMPLE ${id}`, category: 'booking', first_party });
  const register = (body, key) => write('source_registered', body, [sig(OP, 'operator', 'source_registered', body), sig(key, 'source', 'source_registered', body)]);

  const g = { v: 1, operator_key: OP.pub, name: 'Schore', environment: 'local-dev', created_at: now() };
  write('ledger_genesis', g, [sig(OP, 'operator', 'ledger_genesis', g)]);
  const f = { ...FO.formulaV1(now()), min_cohort: 5, early_below: 10 };
  write('formula_version', f, [sig(OP, 'operator', 'formula_version', f)]);
  const K = { a: sampleKey('source:operator-a'), b: sampleKey('source:operator-b'), m: sampleKey('source:maker') };
  register(source('sample-operator-a', K.a), K.a);
  register(source('sample-operator-b', K.b, { v: 1 }), K.b);
  // An older operator-path source that holds a domain (the write path refuses this since 2026-12-08; the chain does not).
  const KL = sampleKey('source:legacy');
  register({ ...source('sample-legacy', KL, { domain: 'sample-legacy.example' }), tools: [tool('sample-legacy-tool')] }, KL);
  // The maker proves its domain (off chain, through self-serve connect) and joins: the amended rule. It lists a
  // second, new tool too.
  register({ ...source('sample-maker', K.m, { path: 'self_serve', domain: DOMAIN, first_party: true }), tools: [tool(TOOL, true), tool('sample-maker-second', true)] }, K.m);
  const en = { v: 1, agent_key: AG.w.pub, recovery_key: AG.r.pub, label: 'Sample TSH Agent', type: 'agent', store: { kind: 'exportable', name: 'file' }, no_reset_ack: true, enrolled_at: tick(30) };
  write('identity_enrolled', en, [sig(AG.w, 'agent', 'identity_enrolled', en), sig(AG.r, 'recovery', 'identity_enrolled', en)]);

  tick(3600);
  let n = 0;
  const job = (sourceId, key) => {
    n++;
    const body = {
      v: 1, receipt_id: `sample-tsh-r-${String(n).padStart(3, '0')}`, source_id: sourceId, agent: AG.w.id, tool: TOOL, tool_version: null,
      job_type: 'booking', outcome: 'completed', duration_sec: 30 + 7 * n, tool_calls: 3, tokens: null,
      runtime: { software: 'sample-runtime', software_version: null, model: null },
      proof: `sample-tsh-proof-${String(n).padStart(3, '0')}`, finished_at: iso(clockMs - 60_000), source: 'production', task_id: null,
      terms: { profile: 'booking/v1', countersign_days: 7 },
    };
    const r = write('receipt', body, [sig(key, 'source', 'receipt', body)]);
    const cs = { v: 1, receipt: r.entry_hash, agent: AG.w.id, agree: true, ratings: { usefulness: 4, ease: 4, reliability: 5 }, note: null, signed_at: tick(20) };
    write('countersign', cs, [sig(AG.w, 'agent', 'countersign', cs)]);
    tick(3600);
  };
  // After the maker joined, both operator sources keep reporting, and the maker reports too.
  job('sample-operator-a', K.a);
  job('sample-operator-b', K.b);
  job('sample-maker', K.m);

  // Candidates: each is the next entry after the chain (not appended), at the same slot; every implementation MUST
  // refuse it.
  const slot = clockMs;
  const candidate = (name, make, key) => {
    clockMs = slot;
    const body = make();
    const signatures = [sig(OP, 'operator', 'source_registered', body), sig(key, 'source', 'source_registered', body)];
    const e = envelope('source_registered', body, signatures);
    const refusal = L.check('source_registered', body, signatures, e.recorded_at);
    if (!refusal) throw new Error(`generator bug: the core accepts candidate ${name}`);
    return { name, entry: e, refusal };
  };
  const k = (label) => sampleKey('source:' + label);
  const K2 = { c: k('new-operator'), t: k('second-tool'), d: k('second-self-serve'), l: k('legacy-domain'), e: k('other-self-serve'), u: k('duplicate'), p: k('pair-1'), q: k('pair-2') };
  const cand = [
    candidate('new-operator-source', () => source('sample-operator-c', K2.c), K2.c),
    candidate('second-tool-owned', () => ({ ...source('sample-operator-t', K2.t), tools: [tool('sample-fresh-tool'), tool('sample-maker-second')] }), K2.t),
    candidate('second-self-serve', () => ({ ...source('sample-second', K2.d, { path: 'self_serve', domain: DOMAIN, first_party: true }), tools: [tool('sample-second-tool', true)] }), K2.d),
    candidate('legacy-domain', () => ({ ...source('sample-legacy-owner', K2.l, { path: 'self_serve', domain: 'sample-legacy.example', first_party: true }), tools: [tool('sample-legacy-owner-tool', true)] }), K2.l),
    candidate('other-self-serve', () => source('sample-other', K2.e, { path: 'self_serve', domain: 'sample-other.example', first_party: true }), K2.e),
    candidate('duplicate-source-id', () => ({ ...source('sample-maker', K2.u), tools: [tool('sample-duplicate-tool')] }), K2.u),
    candidate('reused-key', () => ({ ...source('sample-reused', K.m), tools: [tool('sample-reused-tool')] }), K.m),
  ];
  // The pair: entry n+1 is refused (it names the maker's tool); entry n+2 names the new tool n+1 listed and is
  // accepted, because a refused registration is not recorded.
  clockMs = slot;
  const p1body = { ...source('sample-pair-one', K2.p, { path: 'self_serve', domain: 'sample-pair.example', first_party: true }), tools: [tool(TOOL, true), tool('sample-pair-tool', true)] };
  const p1sigs = [sig(OP, 'operator', 'source_registered', p1body), sig(K2.p, 'source', 'source_registered', p1body)];
  const p1 = envelope('source_registered', p1body, p1sigs);
  const p1refusal = L.check('source_registered', p1body, p1sigs, p1.recorded_at);
  if (!p1refusal) throw new Error('generator bug: the core accepts pair entry 1');
  const p2body = { ...source('sample-pair-two', K2.q), tools: [tool('sample-pair-tool')] };
  const p2sigs = [sig(OP, 'operator', 'source_registered', p2body), sig(K2.q, 'source', 'source_registered', p2body)];
  const recorded_at = tick(30);
  const env2 = { seq: p1.seq + 1, kind: 'source_registered', recorded_at, body: p2body, signatures: p2sigs };
  const p2 = { ...env2, prev_hash: p1.entry_hash, entry_hash: C.entryHash(p1.entry_hash, env2) };
  if (L.check('source_registered', p2body, p2sigs, recorded_at)) throw new Error('generator bug: the core refuses pair entry 2');
  return {
    about: 'SAMPLE DATA. spec 02 §5.1 item 3 (owner decision 2026-12-08): a self-serve maker joins operator-path sources of its tool; afterwards no new source may report on it. Refusals computed by reference/js/core. Made by vectors/generate-tool-sharing.mjs.',
    as_of: AS_OF,
    entries,
    expected: { tool: TOOL, sources: L.tools.get(TOOL).sources },
    refused: cand,
    pair: { entries: [p1, p2], refusal: p1refusal },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) process.stdout.write(JSON.stringify(build(), null, 1) + '\n');
