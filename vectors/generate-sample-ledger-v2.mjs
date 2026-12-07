#!/usr/bin/env node
// Builds vectors/sample-ledger-v2.ndjson: a SAMPLE Schore chain for the reputation layer
// (formula v2). It starts under formula v1 with legacy (v1) receipts, then records a formula
// v2 entry, and from there exercises every reputation rule:
//   job_started with a counterparty, receipt v2, job_lapsed (lapsed (abandoned)), lapse
//   disputes resolved remove, correct and uphold, an undisputed lapse, a ring pair and a
//   control with the same outcomes over 30 counterparties, a trajectory that is improving and
//   one that is stale, a retired identity with a linked successor, organization memberships
//   (one ended), an acceptance_policy published in two versions (the second has a probation
//   tier), and one start still open at the end of the chain. Further cases: a declining
//   trajectory, an unlinked new identity, a record mixing ring and non-ring jobs (its ring
//   partner co-signs each start that names it), contested work (a disagreeing countersign
//   and an open dispute, both counted as recorded under formula v2), and a predecessor whose
//   recent work stays with its lineage under a policy that accepts successors. Exposure judged
//   at the start: a key that retires and is then exposed keeps its earlier starts, which lapse
//   after the exposure and still count; one is closed after the retirement, and its countersign
//   lapses. A ring hidden by a key rotation: one key's work for a partner and the partner's work
//   for that key's predecessor are reciprocal over lineages.
//
// SAMPLE DATA. Every key is derived from a public label (sampleKey in
// generate-sample-ledger.mjs, labels prefixed "v2:"), and every counterparty pseudonym from a
// public SAMPLE counterparty key, so anyone can re-derive them: they protect nothing and must
// never be used for anything but this vector. Every name, tool and number is invented.
//
// Deterministic: fixed seeds and a controlled clock; same code, same bytes. Usage:
//   node vectors/generate-sample-ledger-v2.mjs > vectors/sample-ledger-v2.ndjson
//   node reference/js/replay.mjs --write-expected-v2 vectors/sample-ledger-v2-expected.json
//   node vectors/generate-sample-ledger-v2.mjs --examples spec/examples/reputation
// Every entry is checked by the JS reference core (reference/js/core, Ledger.check at the
// entry's recorded_at) before it is appended, and operator follow-ups (job_lapsed,
// countersign_lapsed, panel_drawn, dispute_resolved) are the ones core/automation.ts computes,
// appended one at a time right after the entry that made them due (spec 03 §1.5). Unlike the
// v1 generator, this file uses the reference core; the independent checks of this vector are
// reference/python (verify_export.py and test_reputation_v2.py).
import { createHmac, createPrivateKey, sign } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { sampleKey as v1SampleKey } from './generate-sample-ledger.mjs';
import { loadCore } from '../reference/js/replay.mjs';

const core = await loadCore();
const { crypto: C, state: ST, automation: AU, formula: FO } = core;

/** SAMPLE key from a public label: SHA-256("schore-sample-ledger/v1:v2:" + name) as the Ed25519 seed. */
export const sampleKey = (name) => v1SampleKey('v2:' + name);
const sig = (k, role, kind, body) => ({ role, key: k.pub, sig: sign(null, C.signingMessage(kind, body), k.key).toString('base64url') });

// ---------------------------------------------------------------- counterparty pseudonyms (spec 02 §9.1 item 4)
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const base32 = (buf) => { let bits = 0, val = 0, out = ''; for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } } if (bits > 0) out += B32[(val << (5 - bits)) & 31]; return out; };
/** The SAMPLE counterparty key of a source: public, so the pseudonyms below can be re-derived. A real key is secret. */
export const sampleCounterpartyKey = (sourceId) => 'schore-sample-ledger/v2:counterparty-key:' + sourceId;
/** "cp_" + first 26 chars of lowercase base32 of HMAC-SHA256(counterparty key, business id). */
export const counterpartyPseudonym = (sourceId, businessId) => 'cp_' + base32(createHmac('sha256', sampleCounterpartyKey(sourceId)).update(businessId).digest()).slice(0, 26);

// ---------------------------------------------------------------- deterministic clock and choices
let clockMs = 0;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const now = () => iso(clockMs);
const tick = (sec) => { clockMs += sec * 1000; return now(); };
const setClock = (s) => { const t = Date.parse(s); if (t < clockMs) throw new Error(`clock must not go back: ${s} < ${now()}`); clockMs = t; };
let rs = 0x2c2026;
const rnd = (n) => { rs ^= rs << 13; rs >>>= 0; rs ^= rs >>> 17; rs ^= rs << 5; rs >>>= 0; return rs % n; };
/** A fixed multiset of outcomes in a deterministic shuffled order. */
const outcomes = (counts) => { const a = Object.entries(counts).flatMap(([o, n]) => Array(n).fill(o)); for (let i = a.length - 1; i > 0; i--) { const j = rnd(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };

/** The SAMPLE as_of of the expected file. */
export const AS_OF = '2026-09-01T00:00:00Z';

export function build() {
  clockMs = Date.parse('2025-06-01T00:00:00Z');
  rs = 0x2c2026;
  const L = new ST.Ledger();
  const entries = [];
  let OP;

  const append = (kind, body, signatures) => {
    const recorded_at = tick(17 + rnd(40));
    const err = L.check(kind, body, signatures, recorded_at);
    if (err) throw new Error(`generator bug: the core refuses ${kind} at ${recorded_at}: ${err}`);
    if (AU.FOLLOW_UP_KINDS.has(kind) && !AU.isExpectedFollowUp(L, kind, body)) throw new Error(`generator bug: unexpected follow-up ${kind}`);
    const seq = L.head.seq + 1, prev_hash = L.head.hash;
    const env = { seq, kind, recorded_at, body, signatures };
    const e = { ...env, prev_hash, entry_hash: C.entryHash(prev_hash, env) };
    L.apply(e);
    entries.push(e);
    return e;
  };
  /** Append an entry, then every follow-up due at its time, one at a time (spec 03 §1.5). */
  const write = (kind, body, signatures) => {
    const e = append(kind, body, signatures);
    for (let guard = 0; ; guard++) {
      if (guard > 200) throw new Error('follow-ups do not settle');
      const [f] = AU.followUps(L, e.recorded_at);
      if (!f) break;
      append(f.kind, f.body, [sig(OP, 'operator', f.kind, f.body)]);
    }
    return e;
  };

  // ---------------- genesis, formula v1, sources, identities
  OP = sampleKey('operator');
  const g = { v: 1, operator_key: OP.pub, name: 'Schore', environment: 'local-dev', created_at: now() };
  write('ledger_genesis', g, [sig(OP, 'operator', 'ledger_genesis', g)]);
  const f1 = FO.formulaV1(now());
  write('formula_version', f1, [sig(OP, 'operator', 'formula_version', f1)]);

  const SRC = { a: sampleKey('source-a'), r: sampleKey('source-r') };
  const SID = { a: 'sample-v2-source-a', r: 'sample-v2-source-r' };
  const tool = (id, name, category, first_party = false) => ({ id, name, category, first_party });
  for (const k of ['a', 'r']) {
    const b = { v: 1, source_id: SID[k], name: k === 'a' ? 'Sample V2 Source A' : 'Sample V2 Source R', source_key: SRC[k].pub, tools: [tool('sample-v2-booking', 'Sample V2 Booking', 'booking')], environment: 'local-dev', approved_at: tick(60) };
    write('source_registered', b, [sig(OP, 'operator', 'source_registered', b), sig(SRC[k], 'source', 'source_registered', b)]);
  }

  const NAMES = { steady: 'Sample V2 Steady', improver: 'Sample V2 Improver', veteran: 'Sample V2 Veteran', lapser: 'Sample V2 Lapser', 'ring-1': 'Sample V2 Ring One', 'ring-2': 'Sample V2 Ring Two', control: 'Sample V2 Control', predecessor: 'Sample V2 Predecessor', successor: 'Sample V2 Successor', org: 'Sample V2 Org', decliner: 'Sample V2 Decliner', mixer: 'Sample V2 Mixer', newcomer: 'Sample V2 Newcomer', exposed: 'Sample V2 Exposed', 'exposed-next': 'Sample V2 Exposed Next', rotor: 'Sample V2 Rotor', 'rotor-next': 'Sample V2 Rotor Next', partner: 'Sample V2 Partner' };
  const LATE = new Set(['successor', 'newcomer', 'exposed', 'exposed-next', 'rotor', 'rotor-next', 'partner']); // enrolled later in the chain
  const K = Object.fromEntries(Object.keys(NAMES).map((n) => [n, { w: sampleKey(n + ':working'), r: sampleKey(n + ':recovery') }]));
  const id = (n) => K[n].w.id;
  const enroll = (n) => {
    const b = { v: 1, agent_key: K[n].w.pub, recovery_key: K[n].r.pub, label: NAMES[n], type: n === 'org' ? 'org' : 'agent', store: { kind: 'exportable', name: 'file' }, no_reset_ack: true, enrolled_at: tick(30) };
    write('identity_enrolled', b, [sig(K[n].w, 'agent', 'identity_enrolled', b), sig(K[n].r, 'recovery', 'identity_enrolled', b)]);
  };
  for (const n of Object.keys(NAMES)) if (!LATE.has(n)) enroll(n);

  // ---------------- job helpers
  let nr = 0, ns = 0;
  const pad = (x) => String(x).padStart(4, '0');
  const rbody = (src, agent, outcome, extra) => {
    nr++;
    return {
      v: 1, receipt_id: `sample-v2-r-${pad(nr)}`, source_id: SID[src], agent: id(agent), tool: 'sample-v2-booking', tool_version: '1.0', job_type: 'booking', outcome,
      duration_sec: 25 + rnd(80), tool_calls: 2 + rnd(8), tokens: rnd(4) === 0 ? null : 400 + rnd(1200),
      runtime: { software: 'sample-runtime', software_version: null, model: 'sample-model' },
      proof: `sample-v2-proof-${pad(nr)}`, finished_at: iso(clockMs - (30 + rnd(300)) * 1000), source: 'production', task_id: null,
      terms: { profile: 'booking/v1', countersign_days: 7 }, ...extra,
    };
  };
  const countersign = (agent, receipt) => {
    tick(40 + rnd(200));
    const b = { v: 1, receipt: receipt.entry_hash, agent: id(agent), agree: true, ratings: { usefulness: 3 + rnd(3), ease: 3 + rnd(3), reliability: 3 + rnd(3) }, note: null, signed_at: now() };
    return write('countersign', b, [sig(K[agent].w, 'agent', 'countersign', b)]);
  };
  /** A legacy (v1) receipt, countersigned: a job with no start and no counterparty. */
  const legacy = (agent, outcome) => {
    const b = rbody('a', agent, outcome, {});
    countersign(agent, write('receipt', b, [sig(SRC.a, 'source', 'receipt', b)]));
  };
  const nameOf = (kid) => Object.keys(K).find((n) => id(n) === kid);
  /**
   * A job_started entry signed by the source and the agent, and by the counterparty when it is
   * an identity's key id (a cp_ pseudonym needs no third signature).
   */
  const start = (src, agent, counterparty, complete_days = 7) => {
    ns++;
    const b = { v: 1, start_id: `sample-v2-s-${pad(ns)}`, source_id: SID[src], agent: id(agent), tool: 'sample-v2-booking', job_type: 'booking', counterparty, terms: { profile: 'booking/v1', countersign_days: 7, complete_days }, started_at: now() };
    const sigs = [sig(SRC[src], 'source', 'job_started', b), sig(K[agent].w, 'agent', 'job_started', b)];
    if (counterparty.startsWith('sc1')) sigs.push(sig(K[nameOf(counterparty)].w, 'counterparty', 'job_started', b));
    return write('job_started', b, sigs);
  };
  /** A disagreeing countersign: no ratings (spec 02 §3.2). The receipt is contested. */
  const disagree = (agent, receipt) => {
    tick(40 + rnd(200));
    const b = { v: 1, receipt: receipt.entry_hash, agent: id(agent), agree: false, ratings: null, note: null, signed_at: now() };
    return write('countersign', b, [sig(K[agent].w, 'agent', 'countersign', b)]);
  };
  /** A v2 receipt closing a start, countersigned (or, with `contest`, countersigned in disagreement). */
  const finish = (st, outcome, contest = false) => {
    tick(600 + rnd(3600));
    const src = st.body.source_id === SID.a ? 'a' : 'r';
    const agent = nameOf(st.body.agent);
    const b = rbody(src, agent, outcome, { v: 2, start: st.entry_hash });
    const r = write('receipt', b, [sig(SRC[src], 'source', 'receipt', b)]);
    (contest ? disagree : countersign)(agent, r);
    return r;
  };
  const job = (src, agent, cp, outcome, contest = false) => finish(start(src, agent, cp), outcome, contest);
  const biz = (n, i) => counterpartyPseudonym(SID.a, `sample-business-${n}-${i}`);

  // ---------------- phase 1 (2025, formula v1): legacy receipts
  setClock('2025-06-05T09:00:00Z');
  const phase1 = { veteran: outcomes({ completed: 100, partial: 4, blocked: 1 }), improver: outcomes({ completed: 28, partial: 8, blocked: 4 }), steady: outcomes({ completed: 28, partial: 2 }), predecessor: outcomes({ completed: 11, partial: 1 }) };
  for (let i = 0; i < 105; i++) {
    for (const n of ['veteran', 'improver', 'steady', 'predecessor']) if (i < phase1[n].length) legacy(n, phase1[n][i]);
    tick(36 * 3600 + rnd(7200));
  }

  // ---------------- formula v2, memberships
  setClock('2026-01-05T09:00:00Z');
  const f2 = FO.formulaV2(now());
  write('formula_version', f2, [sig(OP, 'operator', 'formula_version', f2)]);
  for (const n of ['steady', 'improver', 'lapser']) {
    const b = { v: 1, org: id('org'), member: id(n), start: tick(60) };
    write('membership', b, [sig(K.org.w, 'org', 'membership', b), sig(K[n].w, 'member', 'membership', b)]);
  }

  // ---------------- phase 2 (2026-01-10 .. 2026-05-25): the steady agent's earlier v2 work
  setClock('2026-01-10T09:00:00Z');
  const steadyPrior = outcomes({ completed: 37, partial: 2, blocked: 1 });
  const declinerPrior = outcomes({ completed: 29, partial: 1 });
  for (let i = 0; i < steadyPrior.length; i++) {
    job('a', 'steady', biz('steady', i % 12), steadyPrior[i]);
    if (i < declinerPrior.length) job('a', 'decliner', biz('decliner', i % 10), declinerPrior[i]);
    setClock(iso(Date.parse('2026-01-10T09:00:00Z') + Math.floor(((i + 1) * 135) / 40) * 86_400_000)); }

  // ---------------- added cases (2026-05-26 .. 2026-06-03), in a stretch where nothing else is written. They draw
  // from their own random stream, so every entry before and after keeps its random draws and its time.
  {
    const mainRs = rs;
    rs = 0x54e2026;
    const Q0 = Date.parse('2026-05-26T08:00:00Z');
    const at = (d, h = 0) => setClock(iso(Q0 + d * 86_400_000 + h * 3_600_000));
    const retire = (n, next) => {
      const b = { v: 1, retired: id(n), successor: id(next), reason: 'rotated', effective_at: tick(60) };
      write('retirement', b, [sig(K[n].r, 'recovery', 'retirement', b), sig(K[next].w, 'successor', 'retirement', b)]);
    };
    // Exposure is judged at the start. The exposed agent takes on 3 jobs (2-day window), retires,
    // and its key is then exposed. Its 2 unclosed starts lapse after the exposure and still count
    // against it; the third is closed after the retirement and the exposure (a retired agent's open
    // start can still be closed) and, since a retired key cannot countersign, its countersign lapses.
    at(0);
    enroll('exposed'); enroll('exposed-next');
    ['completed', 'completed', 'completed', 'partial'].forEach((o, i) => job('a', 'exposed', biz('exposed', i), o));
    const taken = [0, 1, 2].map((i) => start('a', 'exposed', biz('exposed', 10 + i), 2));
    at(0, 6);
    retire('exposed', 'exposed-next');
    at(0, 8);
    const ex = { v: 1, key: id('exposed'), exposed_at: tick(60), evidence_ref: 'sample-v2-evidence-exposure' };
    write('exposure', ex, [sig(OP, 'operator', 'exposure', ex)]);
    at(0, 10);
    { const b = rbody('a', 'exposed', 'completed', { v: 2, start: taken[2].entry_hash }); write('receipt', b, [sig(SRC.a, 'source', 'receipt', b)]); }
    // A ring hidden by a key rotation. The partner works 6 times for the rotor (who co-signs each
    // start); the rotor then rotates to a new key, and the new key works 6 times for the partner.
    // No single key pair is reciprocal; over lineages it is, so all 12 jobs are ring jobs.
    at(1);
    enroll('rotor'); enroll('partner'); enroll('rotor-next');
    ['completed', 'completed', 'completed', 'completed', 'partial', 'completed'].forEach((o) => job('r', 'partner', id('rotor'), o));
    at(2);
    retire('rotor', 'rotor-next');
    at(3);
    ['completed', 'completed', 'completed', 'completed', 'completed', 'blocked'].forEach((o) => job('r', 'rotor-next', id('partner'), o));
    // A checkpoint after the countersign window of the late receipt, so its countersign lapse is written here.
    at(8);
    const cp = { v: 1, seq: L.head.seq, head_hash: L.head.hash, entries: L.head.seq, at: now() };
    write('checkpoint', cp, [sig(OP, 'operator', 'checkpoint', cp)]);
    if (taken.slice(0, 2).some((st) => !L.starts.get(st.entry_hash).lapse)) throw new Error('generator bug: the exposed agent\'s starts did not lapse');
    rs = mainRs;
  }

  // ---------------- phase 3 (2026-06-05 .. 2026-08-25): recent work, day by day
  const DAY0 = Date.parse('2026-06-05T08:00:00Z');
  const plan = new Map(); // day -> [{agent, i}]
  const sched = (agent, n, first, last) => { for (let i = 0; i < n; i++) { const d = first + Math.floor((i * (last - first + 1)) / n); plan.set(d, [...(plan.get(d) ?? []), { agent, i }]); } };
  const seqs = {
    steady: outcomes({ completed: 37, partial: 2, blocked: 1 }),
    improver: outcomes({ completed: 53, partial: 5, blocked: 2 }),
    lapser: outcomes({ completed: 19, blocked: 2, lapse: 4 }),
    'ring-1': outcomes({ completed: 27, partial: 2, blocked: 1 }),
    successor: outcomes({ completed: 23, partial: 1, blocked: 1 }),
  };
  seqs['ring-2'] = [...seqs['ring-1']];
  seqs.control = [...seqs['ring-1']];
  // Added cases (their shuffles are drawn after the ones above, so those stay as they were).
  seqs.decliner = outcomes({ completed: 23, partial: 4, blocked: 3 });
  seqs.mixer = outcomes({ completed: 18, partial: 1, blocked: 1 });
  seqs['mixer-ring'] = outcomes({ completed: 9, partial: 1 });
  seqs.newcomer = outcomes({ completed: 5 });
  seqs.predecessor = outcomes({ completed: 6, partial: 2, blocked: 2 });
  sched('steady', 40, 0, 80); sched('improver', 60, 0, 80); sched('lapser', 25, 0, 45);
  sched('ring-1', 30, 10, 79); sched('ring-2', 30, 10, 79); sched('control', 30, 10, 79); sched('successor', 25, 30, 80);
  sched('decliner', 30, 0, 80); sched('mixer', 20, 0, 50); sched('mixer-ring', 10, 61, 80); sched('newcomer', 5, 62, 78); sched('predecessor', 10, 0, 6);
  const lapseStarts = [];
  for (let d = 0; d <= 80; d++) {
    setClock(iso(DAY0 + d * 86_400_000));
    if (d === 5) enroll('successor');
    if (d === 60) enroll('newcomer'); // a new identity with no predecessor: not linked to anyone
    if (d === 7) {
      const b = { v: 1, retired: id('predecessor'), successor: id('successor'), reason: 'rotated', effective_at: tick(60) };
      write('retirement', b, [sig(K.predecessor.r, 'recovery', 'retirement', b), sig(K.successor.w, 'successor', 'retirement', b)]);
    }
    if (d === 26) {
      const b = { v: 1, org: id('org'), member: id('lapser'), by: id('org'), end: tick(60) };
      write('membership_end', b, [sig(K.org.w, 'party', 'membership_end', b)]);
    }
    for (const { agent, i } of plan.get(d) ?? []) {
      const o = seqs[agent][i];
      if (agent === 'ring-1') job('r', agent, id('ring-2'), o);
      else if (agent === 'ring-2') job('r', agent, id('ring-1'), o);
      else if (agent === 'control') job('r', agent, counterpartyPseudonym(SID.r, `sample-business-control-${i}`), o);
      // The mixer: 20 jobs for businesses (one countersigned in disagreement), then 10 for the newcomer, who works for it in turn.
      else if (agent === 'mixer') job('a', agent, biz(agent, i % 15), o, i === 3);
      else if (agent === 'mixer-ring') job('r', 'mixer', id('newcomer'), o);
      else if (agent === 'newcomer') job('r', agent, id('mixer'), o);
      else if (o === 'lapse') lapseStarts.push(start('a', agent, biz(agent, i % 8), 2));
      else job('a', agent, biz(agent, i % (agent === 'improver' ? 20 : agent === 'successor' ? 10 : 8)), o);
    }
  }

  // ---------------- lapse disputes (the lapser opens three; the fourth lapse stands undisputed)
  setClock('2026-08-26T09:00:00Z');
  const lapseOf = (st) => L.starts.get(st.entry_hash).lapse;
  if (lapseStarts.length !== 4 || lapseStarts.some((s) => !lapseOf(s))) throw new Error('generator bug: expected four recorded lapses');
  const dispute = (st, n, decision, corrected = null) => {
    const b = { v: 1, target: lapseOf(st), by: id('lapser'), claim: 'lapse_not_agent_fault', proposed_outcome: corrected, evidence_ref: `sample-v2-evidence-${n}`, at: tick(60) };
    const d = write('dispute_opened', b, [sig(K.lapser.w, 'agent', 'dispute_opened', b)]);
    const D = L.disputes.get(d.entry_hash);
    if (D.status !== 'in_review') throw new Error('generator bug: no panel drawn');
    for (const rv of D.panel) {
      if (D.status === 'resolved') break;
      const name = Object.keys(K).find((x) => id(x) === rv);
      const rb = { v: 1, dispute: d.entry_hash, round: 1, reviewer: rv, decision, corrected_outcome: corrected, at: tick(300) };
      write('review_decision', rb, [sig(K[name].w, 'reviewer', 'review_decision', rb)]);
    }
    if (D.status !== 'resolved' || D.result.result !== decision) throw new Error(`generator bug: dispute ${n} not resolved ${decision}`);
    tick(3600);
  };
  dispute(lapseStarts[0], 1, 'remove');
  dispute(lapseStarts[1], 2, 'correct', 'completed');
  dispute(lapseStarts[2], 3, 'uphold');

  // ---------------- an open dispute: the source disputes one of the mixer's receipts; no panel decides it
  {
    const r = [...L.receiptOrder].map((h) => L.receipts.get(h)).filter((x) => x.body.agent === id('mixer') && x.body.source_id === SID.a && x.body.outcome === 'completed' && x.countersign?.agree).at(-1);
    const b = { v: 1, target: r.hash, by: SRC.a.id, claim: 'outcome_wrong', proposed_outcome: 'partial', evidence_ref: 'sample-v2-evidence-open', at: tick(60) };
    write('dispute_opened', b, [sig(SRC.a, 'source', 'dispute_opened', b)]);
    tick(3600);
  }

  // ---------------- acceptance policy: version 1, then version 2 with a probation tier (SAMPLE values)
  const rule = (r) => ({ job_type: 'booking', min_jobs: null, min_completion_pct: null, completion_window: '90d', completion_basis: 'rate', max_upheld_dispute_pct: null, max_lapsed_pct: null, trajectory: 'any', min_countersign_pct: null, min_identity_age_days: null, accept_successors: false, owner_linked: false, ...r });
  const fullRule = rule({ min_jobs: 20, min_completion_pct: 90, max_upheld_dispute_pct: 5, max_lapsed_pct: 5, trajectory: 'not_declining', min_countersign_pct: 80, min_identity_age_days: 120, accept_successors: true });
  const p1 = { v: 1, org: id('org'), policy_id: 'sample-booking-bar', version: 1, title: 'Sample booking bar', rules: [fullRule], probation: null, at: tick(120) };
  write('acceptance_policy', p1, [sig(K.org.w, 'org', 'acceptance_policy', p1)]);
  setClock('2026-08-27T09:00:00Z');
  const p2 = { ...p1, version: 2, probation: { rules: [rule({ min_jobs: 20, min_completion_pct: 80, max_lapsed_pct: 10, owner_linked: true })], allowed_profiles: ['booking/v1'], max_countersign_days: 3 }, at: tick(120) };
  write('acceptance_policy', p2, [sig(K.org.w, 'org', 'acceptance_policy', p2)]);

  // ---------------- one start still open at the end of the chain, then a checkpoint
  setClock('2026-08-30T09:00:00Z');
  start('a', 'steady', biz('steady', 0), 30);
  tick(60);
  const cp = { v: 1, seq: L.head.seq, head_hash: L.head.hash, entries: L.head.seq, at: now() };
  write('checkpoint', cp, [sig(OP, 'operator', 'checkpoint', cp)]);

  return { entries, L, ids: Object.fromEntries(Object.keys(K).map((n) => [n, id(n)])), sources: { [SID.a]: SRC.a.id, [SID.r]: SRC.r.id }, policy: { org: id('org'), policy_id: 'sample-booking-bar' }, keys: { K, SRC, SID, OP } };
}

export const exportLine = (e) => C.canonical({ seq: e.seq, kind: e.kind, recorded_at: e.recorded_at, body: e.body, signatures: e.signatures, prev_hash: e.prev_hash, entry_hash: e.entry_hash });

/**
 * The skeleton of vectors/sample-ledger-v2-expected.json: the "about" line, as_of and the
 * subjects of the policy checks and gaps. `node reference/js/replay.mjs --write-expected-v2`
 * fills in every figure from the core.
 */
export function expectedSkeleton() {
  const { ids, policy } = build();
  return {
    about: 'SAMPLE DATA. Figures computed by reference/js/core from vectors/sample-ledger-v2.ndjson (formula v2). No agent, tool, source or business here is real, and no figure is a measurement. Policy values are SAMPLE, not recommendations.',
    as_of: AS_OF,
    subjects: { policy_checks: ['steady', 'improver', 'lapser', 'successor', 'decliner', 'mixer', 'newcomer'].map((n) => ({ agent: ids[n], ...policy })),
      gaps: [...['improver', 'lapser', 'successor', 'decliner'].map((n) => ({ agent: ids[n], ...policy })), ...['successor', 'newcomer'].map((n) => ({ agent: ids[n], org: null, policy_id: null }))] },
  };
}

/**
 * SAMPLE examples for spec/examples/reputation/: valid entries of each new kind taken from the
 * chain (`valid/`), and mutated bodies that a conforming ledger MUST refuse by schema
 * (`invalid/`, each with the body schema it is checked against and the reason).
 */
export function examples() {
  const { entries } = build();
  const first = (pred) => JSON.parse(exportLine(entries.find(pred)));
  const valid = {
    'entry-job_started.json': first((e) => e.kind === 'job_started'),
    'entry-receipt-v2.json': first((e) => e.kind === 'receipt' && e.body.v === 2),
    'entry-receipt-v1.json': first((e) => e.kind === 'receipt' && e.body.v === 1),
    'entry-job_lapsed.json': first((e) => e.kind === 'job_lapsed'),
    'entry-acceptance_policy.json': first((e) => e.kind === 'acceptance_policy' && e.body.probation),
    'entry-formula_version-v2.json': first((e) => e.kind === 'formula_version' && e.body.v === 2),
    'entry-formula_version-v1.json': first((e) => e.kind === 'formula_version' && e.body.v === 1),
    'entry-dispute_opened-lapse.json': first((e) => e.kind === 'dispute_opened'),
  };
  const B = (f) => structuredClone(valid[f].body);
  const drop = (o, k) => { const { [k]: _, ...rest } = o; return rest; };
  const st = B('entry-job_started.json'), r2 = B('entry-receipt-v2.json'), r1 = B('entry-receipt-v1.json'), jl = B('entry-job_lapsed.json');
  const ap = B('entry-acceptance_policy.json'), f2 = B('entry-formula_version-v2.json'), f1 = B('entry-formula_version-v1.json'), dl = B('entry-dispute_opened-lapse.json');
  const inv = (schema, why, body) => ({ schema, why, body });
  const invalid = {
    'job_started-extra-field.json': inv('job_started', 'a field the body does not list (a customer name)', { ...st, customer_name: 'x' }),
    'job_started-no-counterparty.json': inv('job_started', 'counterparty is required', drop(st, 'counterparty')),
    'job_started-counterparty-name.json': inv('job_started', 'counterparty must be a key id or a cp_ pseudonym, never a name', { ...st, counterparty: 'Sample Business' }),
    'job_started-complete-days-0.json': inv('job_started', 'terms.complete_days is 1..30', { ...st, terms: { ...st.terms, complete_days: 0 } }),
    'job_started-terms-no-complete-days.json': inv('job_started', 'terms.complete_days is required on a start', { ...st, terms: drop(st.terms, 'complete_days') }),
    'receipt-v2-no-start.json': inv('receipt', 'a v2 receipt must name its start', drop(r2, 'start')),
    'receipt-v1-with-start.json': inv('receipt', 'a v1 receipt has no start field', { ...r1, start: r2.start }),
    'receipt-v3.json': inv('receipt', 'a v3 receipt also carries chain, and its terms carry basis and goal (spec 02 §3.7, §3.8)', { ...r2, v: 3 }),
    'receipt-v2-outcome-lapsed.json': inv('receipt', 'a source never writes the lapsed outcome', { ...r2, outcome: 'lapsed' }),
    'job_lapsed-extra-field.json': inv('job_lapsed', 'a field the body does not list', { ...jl, reason: 'x' }),
    'job_lapsed-complete-days-31.json': inv('job_lapsed', 'complete_days is 1..30', { ...jl, complete_days: 31 }),
    'acceptance_policy-no-rules.json': inv('acceptance_policy', 'rules has 1..20 items', { ...ap, rules: [] }),
    'acceptance_policy-rule-extra.json': inv('acceptance_policy', 'a rule field the rule does not list', { ...ap, rules: [{ ...ap.rules[0], secret_filter: true }] }),
    'acceptance_policy-window-60d.json': inv('acceptance_policy', 'completion_window is all, 90d or 30d', { ...ap, rules: [{ ...ap.rules[0], completion_window: '60d' }] }),
    'acceptance_policy-version-0.json': inv('acceptance_policy', 'version is 1..100000', { ...ap, version: 0 }),
    'acceptance_policy-probation-no-profiles.json': inv('acceptance_policy', 'probation.allowed_profiles has 1..20 items', { ...ap, probation: { ...ap.probation, allowed_profiles: [] } }),
    'formula_version-v2-no-lapsed.json': inv('formula_version', 'a v2 outcome_milli carries lapsed', { ...f2, outcome_milli: drop(f2.outcome_milli, 'lapsed') }),
    'formula_version-v2-no-ring-weight.json': inv('formula_version', 'a v2 formula carries ring_weight_ppm', drop(f2, 'ring_weight_ppm')),
    'formula_version-v1-with-window.json': inv('formula_version', 'a v1 formula has no window_long_days', { ...f1, window_long_days: 90 }),
    'formula_version-v2-ring-over.json': inv('formula_version', 'ring_weight_ppm is 0..1000000', { ...f2, ring_weight_ppm: 1000001 }),
    'dispute_opened-unknown-claim.json': inv('dispute_opened', 'claim is one of the four listed values', { ...dl, claim: 'lapse_was_fine' }),
  };
  return { valid, invalid };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain && process.argv[2] === '--examples') {
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const dir = process.argv[3];
  const { valid, invalid } = examples();
  mkdirSync(join(dir, 'valid'), { recursive: true });
  mkdirSync(join(dir, 'invalid'), { recursive: true });
  for (const [f, v] of Object.entries(valid)) writeFileSync(join(dir, 'valid', f), JSON.stringify(v, null, 2) + '\n');
  for (const [f, v] of Object.entries(invalid)) writeFileSync(join(dir, 'invalid', f), JSON.stringify(v, null, 2) + '\n');
  process.stderr.write(`wrote ${Object.keys(valid).length} valid and ${Object.keys(invalid).length} invalid example files\n`);
} else if (isMain && process.argv[2] === '--expected-skeleton') {
  process.stdout.write(JSON.stringify(expectedSkeleton(), null, 1) + '\n');
} else if (isMain) {
  process.stdout.write(build().entries.map(exportLine).join('\n') + '\n');
}
