#!/usr/bin/env node
// Builds vectors/sample-ledger-v3.ndjson: a SAMPLE Schore chain under a formula v3 body (DRAFT:
// no running ledger uses formula v3), and vectors/formula-v3-vectors.json: the figures the JS
// reference core computes from it, plus pure-function cases, for the independent Python check
// (reference/python/test_formula_v3.py). It exercises every v3 body and entry kind:
//   source_registered v2 (operator path and self-serve domain proof, the second still in
//   probation), job_started v2 and receipt v3 with all three completion bases, chains of work
//   (one link, two links through an agency, an agent hiring an agent, an unverified link to a
//   counterparty pseudonym), an attested completion signed by the hirer, claims on both sides
//   (open, upheld, not upheld), two disputes whose outcome stands (each lowers the opener's
//   credibility), one of them then appealed (open again from the appeal), an engagement paused, resumed, summarized for one period (with a lapsed job)
//   and ended by one party on notice.
//
// SAMPLE DATA. Every key is derived from a public label (sampleKey in
// generate-sample-ledger.mjs, labels prefixed "v3:"), so anyone can re-derive them: they protect
// nothing and must never be used for anything but this vector. Every name, tool and number is
// invented. The formula is formulaV3 with min_cohort 5 and reviewer_min_jobs 3 so the sample
// stays small: SAMPLE settings, not proposals.
//
// Deterministic: fixed seeds and a controlled clock; same code, same bytes. Usage:
//   node vectors/generate-sample-ledger-v3.mjs > vectors/sample-ledger-v3.ndjson
//   node vectors/generate-sample-ledger-v3.mjs --vectors > vectors/formula-v3-vectors.json
// Every entry is checked by the JS reference core (Ledger.check at its recorded_at) before it is
// appended; operator follow-ups are the ones core/automation.ts computes (spec 03 §1.5).
import { createHash, sign } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { sampleKey as v1SampleKey } from './generate-sample-ledger.mjs';
import { loadCore } from '../reference/js/replay.mjs';

const core = await loadCore();
const { crypto: C, state: ST, automation: AU, formula: FO, views: VW } = core;

/** SAMPLE key from a public label: SHA-256("schore-sample-ledger/v1:v3:" + name) as the Ed25519 seed. */
export const sampleKey = (name) => v1SampleKey('v3:' + name);
const sig = (k, role, kind, body) => ({ role, key: k.pub, sig: sign(null, C.signingMessage(kind, body), k.key).toString('base64url') });
const rawSig = (k, role, msg) => ({ role, key: k.pub, sig: sign(null, msg, k.key).toString('base64url') });

let clockMs = 0;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const now = () => iso(clockMs);
const tick = (sec) => { clockMs += sec * 1000; return now(); };
const setClock = (s) => { const t = Date.parse(s); if (t < clockMs) throw new Error(`clock must not go back: ${s} < ${now()}`); clockMs = t; };
let rs = 0x3c2026;
const rnd = (n) => { rs ^= rs << 13; rs >>>= 0; rs ^= rs >>> 17; rs ^= rs << 5; rs >>>= 0; return rs % n; };

/** The SAMPLE as_of of the figures. */
export const AS_OF = '2026-04-01T00:00:00Z';
/** The SAMPLE formula: formulaV3 with two settings lowered so the sample stays small. */
export const sampleFormula = (at) => ({ ...FO.formulaV3(at), min_cohort: 5, reviewer_min_jobs: 3 });
const sha = (s) => createHash('sha256').update(s).digest('hex');

export function build() {
  clockMs = Date.parse('2026-01-05T09:00:00Z');
  rs = 0x3c2026;
  const L = new ST.Ledger();
  const entries = [];
  const OP = sampleKey('operator');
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
  const write = (kind, body, signatures) => {
    const e = append(kind, body, signatures);
    const asked = [];
    for (let guard = 0; ; guard++) {
      if (guard > 200) throw new Error('follow-ups do not settle');
      const [f] = AU.followUps(L, e.recorded_at);
      if (!f) break;
      const fe = append(f.kind, f.body, [sig(OP, 'operator', f.kind, f.body)]);
      if (f.kind === 'spot_audit_request') asked.push(fe.entry_hash);
    }
    // Every drawn receipt of a qualified source gets a spot-audit request (spec 12 §4 item 5.1). In this SAMPLE
    // the source answers each at once and the audit passes, so the chain stays about formula v3, not audits.
    for (const request of asked) {
      const r = { v: 1, request, result: 'passed', at: now() };
      write('spot_audit_result', r, [sig(OP, 'operator', 'spot_audit_result', r)]);
    }
    return e;
  };

  // ---------------- genesis, formula v3 (SAMPLE settings), sources v2
  const g = { v: 1, operator_key: OP.pub, name: 'Schore', environment: 'local-dev', created_at: now() };
  write('ledger_genesis', g, [sig(OP, 'operator', 'ledger_genesis', g)]);
  const f3 = sampleFormula(now());
  write('formula_version', f3, [sig(OP, 'operator', 'formula_version', f3)]);
  const SRC = { a: sampleKey('source-a'), b: sampleKey('source-b') };
  const SID = { a: 'sample-v3-source-a', b: 'sample-v3-source-b' };
  // A self-serve source registers new tool ids only, so each source reports on its own tool.
  const TOOL = { a: 'sample-v3-booking-a', b: 'sample-v3-booking-b' };
  const QUAL = {
    a: { path: 'operator', domain: null, probation_days: 0, audit_rate_ppm: 50_000, post_probation_audit_rate_ppm: 50_000 },
    b: { path: 'self_serve', domain: 'sample-v3-source-b.example', probation_days: 180, audit_rate_ppm: 200_000, post_probation_audit_rate_ppm: 50_000 },
  };
  for (const k of ['a', 'b']) {
    const b = { v: 2, source_id: SID[k], name: `Sample V3 Source ${k.toUpperCase()}`, source_key: SRC[k].pub, tools: [{ id: TOOL[k], name: `Sample V3 Booking ${k.toUpperCase()}`, category: 'booking', first_party: false }], environment: 'local-dev', approved_at: tick(60), qualification: QUAL[k], commitments: sha(`SAMPLE commitments of source ${k}`) };
    write('source_registered', b, [sig(OP, 'operator', 'source_registered', b), sig(SRC[k], 'source', 'source_registered', b)]);
  }

  // ---------------- identities
  const NAMES = { hirer: ['Sample V3 Hirer Org', 'org'], agency: ['Sample V3 Agency Org', 'org'], worker: ['Sample V3 Worker', 'agent'], lead: ['Sample V3 Lead Agent', 'agent'], helper: ['Sample V3 Helper', 'agent'], 'reviewer-1': ['Sample V3 Reviewer One', 'agent'], 'reviewer-2': ['Sample V3 Reviewer Two', 'agent'], 'reviewer-3': ['Sample V3 Reviewer Three', 'agent'] };
  const K = Object.fromEntries(Object.keys(NAMES).map((n) => [n, { w: sampleKey(n + ':working'), r: sampleKey(n + ':recovery') }]));
  const id = (n) => K[n].w.id;
  const nameOf = (kid) => Object.keys(K).find((n) => id(n) === kid);
  for (const [n, [label, type]] of Object.entries(NAMES)) {
    const b = { v: 1, agent_key: K[n].w.pub, recovery_key: K[n].r.pub, label, type, store: { kind: 'exportable', name: 'file' }, no_reset_ack: true, enrolled_at: tick(30) };
    write('identity_enrolled', b, [sig(K[n].w, 'agent', 'identity_enrolled', b), sig(K[n].r, 'recovery', 'identity_enrolled', b)]);
  }

  // ---------------- job helpers
  let nr = 0, ns = 0;
  const pad = (x) => String(x).padStart(4, '0');
  const NOGOAL = { present: false, category: null };
  const start = (src, agent, counterparty, basis, goal = NOGOAL, complete_days = 7) => {
    ns++;
    const b = { v: 2, start_id: `sample-v3-s-${pad(ns)}`, source_id: SID[src], agent: id(agent), tool: TOOL[src], job_type: 'booking', counterparty, terms: { profile: 'booking/v1', countersign_days: 7, complete_days, basis, goal }, started_at: now() };
    const sigs = [sig(SRC[src], 'source', 'job_started', b), sig(K[agent].w, 'agent', 'job_started', b)];
    if (counterparty.startsWith('sc1')) sigs.push(sig(K[nameOf(counterparty)].w, 'counterparty', 'job_started', b));
    return write('job_started', b, sigs);
  };
  /** A chain whose links are [hirer name or cp_ pseudonym, hired name, relation, verified]. */
  const chainFor = (rb, links) => {
    const pid = (x) => (x.startsWith('cp_') ? x : id(x));
    const out = links.map(([h, d, relation, verified], i) => {
      const link = { hirer: pid(h), hired: pid(d), relation };
      const msg = ST.chainLinkMessage(rb, i, link);
      return { ...link, hirer_sig: verified ? rawSig(K[h].w, 'hirer', msg) : null, source_sig: verified ? rawSig(SRC[rb.source_id === SID.a ? 'a' : 'b'], 'source', msg) : null, verified };
    });
    return { originator: out[0].hirer, responsible: out[0].hired, links: out };
  };
  const countersign = (agent, receipt, agree = true) => {
    tick(40 + rnd(200));
    const b = { v: 1, receipt: receipt.entry_hash, agent: id(agent), agree, ratings: agree ? { usefulness: 3 + rnd(3), ease: 3 + rnd(3), reliability: 3 + rnd(3) } : null, note: null, signed_at: now() };
    return write('countersign', b, [sig(K[agent].w, 'agent', 'countersign', b)]);
  };
  /** One whole job: start v2, receipt v3 (with an optional chain and attester), countersign. */
  const job = (src, agent, cp, outcome, { basis = 'measured', goal = NOGOAL, links = null, attester = null, agree = true } = {}) => {
    const st = start(src, agent, cp, basis, goal);
    tick(600 + rnd(3600));
    nr++;
    const b = {
      v: 3, receipt_id: `sample-v3-r-${pad(nr)}`, source_id: SID[src], agent: id(agent), tool: TOOL[src], tool_version: '1.0', job_type: 'booking', outcome,
      duration_sec: 25 + rnd(80), tool_calls: 2 + rnd(8), tokens: 400 + rnd(1200), runtime: { software: 'sample-runtime', software_version: null, model: 'sample-model' },
      proof: `sample-v3-proof-${pad(nr)}`, finished_at: iso(clockMs - (30 + rnd(300)) * 1000), source: 'production', task_id: null,
      terms: { profile: 'booking/v1', countersign_days: 7, basis, goal }, start: st.entry_hash, chain: null,
    };
    if (links) b.chain = chainFor(b, links);
    const sigs = [sig(SRC[src], 'source', 'receipt', b)];
    if (attester) sigs.push(sig(K[attester].w, 'attester', 'receipt', b));
    const r = write('receipt', b, sigs);
    countersign(agent, r, agree);
    return r;
  };
  const cp = (n) => 'cp_' + C.base32(createHash('sha256').update('SAMPLE v3 business ' + n).digest()).slice(0, 26);
  const claim = (by, against, target, kind) => {
    const b = { v: 1, target: target.entry_hash, by: id(by), against: id(against), claim: kind, evidence_ref: `sample-v3-evidence-${pad(entries.length)}`, at: tick(30) };
    return write('claim_filed', b, [sig(K[by].w, 'claimant', 'claim_filed', b)]);
  };
  const PANEL = ['reviewer-1', 'reviewer-2', 'reviewer-3'];
  // The panel is the one the seeded rule drew (claim_panel_drawn, appended as a follow-up of the claim).
  const resolve = (c, result) => {
    const panel = L.claims.get(c.entry_hash).panel;
    if (!panel) throw new Error('generator bug: no claim panel drawn');
    const b = { v: 1, claim: c.entry_hash, reviewers: panel, result, at: tick(600) };
    return write('claim_resolved', b, [sig(OP, 'operator', 'claim_resolved', b), ...panel.map((p, i) => sig(K[nameOf(p)].w, `reviewer_${i + 1}`, 'claim_resolved', b))]);
  };

  // ---------------- reviewers: three counted booking jobs each (reviewer_min_jobs 3)
  for (let i = 0; i < 3; i++) for (const p of PANEL) { job('a', p, cp(`${p}-${i}`), 'completed'); tick(3600); }

  // ---------------- an engagement between the hirer org and the worker
  setClock('2026-02-01T09:00:00Z');
  const engBody = { v: 1, engagement_id: 'sample-v3-engagement-1', parties: [id('hirer'), id('worker')], pair_kind: 'agent_org', job_types: ['booking'], cadence: 'monthly', notice_days: 30, basis: 'measured', start: now(), at: now() };
  const eng = write('engagement', engBody, [sig(K.hirer.w, 'party_a', 'engagement', engBody), sig(K.worker.w, 'party_b', 'engagement', engBody)]);
  const engState = (state, by = null, effective_at = null) => {
    const at = tick(60);
    const b = { v: 1, engagement: eng.entry_hash, state, by: by ? id(by) : null, effective_at: effective_at ?? at, at };
    const sigs = by ? [sig(K[by].w, 'party', 'engagement_state', b)] : [sig(K.hirer.w, 'party_a', 'engagement_state', b), sig(K.worker.w, 'party_b', 'engagement_state', b)];
    return write('engagement_state', b, sigs);
  };

  // ---------------- the worker's jobs (February), every basis and chain shape
  setClock('2026-02-02T09:00:00Z');
  const J = {};
  J.direct = job('a', 'worker', id('hirer'), 'completed', { links: [['hirer', 'worker', 'org_hires_agent', true]], goal: { present: true, category: 'bookings' } });
  tick(7200);
  J.agency = job('a', 'worker', id('hirer'), 'completed', { basis: 'deliverable', links: [['hirer', 'agency', 'org_hires_org', true], ['agency', 'worker', 'org_hires_agent', true]] });
  tick(7200);
  J.attested = job('a', 'worker', id('hirer'), 'completed', { basis: 'attested', links: [['hirer', 'worker', 'org_hires_agent', true]], attester: 'hirer' });
  tick(7200);
  J.unverified = job('a', 'worker', cp('walk-in'), 'completed', { links: [[cp('walk-in'), 'worker', 'org_hires_agent', false]] });
  tick(7200);
  J.partial = job('a', 'worker', id('hirer'), 'partial', { links: [['hirer', 'worker', 'org_hires_agent', true]] });
  tick(7200);
  J.subcontract = job('a', 'worker', id('hirer'), 'completed', { links: [['hirer', 'lead', 'org_hires_agent', true], ['lead', 'worker', 'agent_hires_agent', true]] });
  tick(7200);
  J.newSource = job('b', 'worker', cp('new-source-client'), 'completed');
  tick(7200);
  // A start for the hirer that is never closed: it lapses (abandoned) after complete_days 1.
  start('a', 'worker', id('hirer'), 'measured', NOGOAL, 1);
  // The helper works for the hirer twice; one of those is claimed and upheld.
  J.helper1 = job('a', 'helper', id('hirer'), 'completed', { links: [['hirer', 'helper', 'org_hires_agent', true]] });
  tick(3600);
  J.helper2 = job('a', 'helper', id('hirer'), 'completed', { links: [['hirer', 'helper', 'org_hires_agent', true]] });

  // ---------------- pause and resume (both parties), then claims on both sides
  setClock('2026-02-10T09:00:00Z');
  engState('paused');
  setClock('2026-02-12T09:00:00Z');
  engState('resumed');
  const C1 = claim('hirer', 'worker', J.partial, 'agent_failed'); // stays open: weighed by the hirer's credibility
  const C2 = claim('hirer', 'worker', J.direct, 'not_delivered');
  resolve(C2, 'not_upheld');
  const C3 = claim('hirer', 'helper', J.helper1, 'agent_failed');
  resolve(C3, 'upheld');
  const C4 = claim('worker', 'agency', J.agency, 'hirer_non_payment'); // open, org side
  const C5 = claim('worker', 'hirer', J.direct, 'hirer_blocked_work');
  resolve(C5, 'not_upheld');

  // ---------------- two disputes by the worker whose outcome stands (each counts as not upheld for the opener);
  // the second is then appealed, which reopens it: as of a later date it counts in neither (06 §5 item 2).
  const disputeUpheld = (target, ev) => {
    const body = { v: 1, target: target.entry_hash, by: id('worker'), claim: 'outcome_wrong', proposed_outcome: 'completed', evidence_ref: ev, at: now() };
    const d = write('dispute_opened', body, [sig(K.worker.w, 'agent', 'dispute_opened', body)]);
    const drawn = entries.find((e) => e.kind === 'panel_drawn' && e.body.dispute === d.entry_hash);
    if (!drawn) throw new Error('generator bug: no panel drawn');
    for (const rv of drawn.body.reviewers) {
      if (L.disputes.get(d.entry_hash).status === 'resolved') break; // a majority already decided
      const b = { v: 1, dispute: d.entry_hash, round: 1, reviewer: rv, decision: 'uphold', corrected_outcome: null, at: tick(120) };
      write('review_decision', b, [sig(K[nameOf(rv)].w, 'reviewer', 'review_decision', b)]);
    }
    return d;
  };
  setClock('2026-02-14T09:00:00Z');
  disputeUpheld(J.partial, 'sample-v3-dispute-evidence-1');
  setClock('2026-02-15T09:00:00Z');
  const d2 = disputeUpheld(J.subcontract, 'sample-v3-dispute-evidence-2');
  // Appealed on 2026-02-20: round 2 waits for a panel (every eligible reviewer sat on round 1).
  setClock('2026-02-20T09:00:00Z');
  const ap = { v: 1, dispute: d2.entry_hash, by: id('worker'), evidence_ref: 'sample-v3-appeal-evidence-1', at: now() };
  write('appeal', ap, [sig(K.worker.w, 'agent', 'appeal', ap)]);

  // ---------------- period 1 summarized, then the worker ends the engagement on notice
  setClock('2026-03-01T09:00:00Z');
  // Exactly the pair's counted jobs of the period (spec 02 §9.7): the core's own list.
  const periodJobs = L.pairJobsIn(engBody.parties, engBody.job_types, engBody.start, '2026-03-01T00:00:00Z')
    .map((h) => ({ h, outcome: L.receipts.has(h) ? [...L.jobs()].find((j) => j.receipt?.hash === h).outcome : 'lapsed' }));
  const counts = { jobs: periodJobs.length, completed: 0, partial: 0, blocked: 0, lapsed_abandoned: 0 };
  for (const x of periodJobs) counts[x.outcome === 'lapsed' ? 'lapsed_abandoned' : x.outcome]++;
  const ps = { v: 1, engagement: eng.entry_hash, period: 1, from: engBody.start, to: '2026-03-01T00:00:00Z', jobs: periodJobs.map((x) => x.h), counts, outcome: 'partly_met', at: tick(60) };
  write('period_summary', ps, [sig(K.hirer.w, 'party_a', 'period_summary', ps), sig(K.worker.w, 'party_b', 'period_summary', ps)]);
  const endAt = tick(60);
  engState('ended', 'worker', iso(Date.parse(endAt) + 31 * 86_400_000));

  // ---------------- a contested attested job, taken to a panel by the hirer who attested it, and a claim
  // filed in March; both are still open at AS_OF, and close unresolved at their 30-day deadlines (spec 06 §7, §7.1).
  setClock('2026-03-02T09:00:00Z');
  J.contested = job('a', 'worker', id('hirer'), 'blocked', { basis: 'attested', goal: { present: true, category: 'bookings' }, links: [['hirer', 'worker', 'org_hires_agent', true]], attester: 'hirer', agree: false });
  setClock('2026-03-03T09:00:00Z');
  const da = { v: 1, target: J.contested.entry_hash, by: id('hirer'), claim: 'outcome_wrong', proposed_outcome: 'blocked', evidence_ref: 'sample-v3-attested-evidence-1', at: now() };
  write('dispute_opened', da, [sig(K.hirer.w, 'attester', 'dispute_opened', da)]);
  const C6 = claim('hirer', 'helper', J.helper2, 'not_delivered');
  // A later write (after AS_OF) is the first after the deadlines: the operator closes C1, C4, C6 and the dispute.
  setClock('2026-04-03T09:00:00Z');
  const sub = { v: 1, agent: id('reviewer-1'), tools: [], at: now() };
  write('subscription', sub, [sig(K['reviewer-1'].w, 'agent', 'subscription', sub)]);
  return { entries, L, K, id, J, claims: { C1, C2, C3, C4, C5, C6 } };
}

export const exportLine = (e) => C.canonical({ seq: e.seq, kind: e.kind, recorded_at: e.recorded_at, body: e.body, signatures: e.signatures, prev_hash: e.prev_hash, entry_hash: e.entry_hash });

/**
 * The figures of formula v3 that the Python reference recomputes independently: pure-function
 * cases, and per-job and per-party figures from the v3 SAMPLE chain at AS_OF.
 */
export function vectors() {
  const { L, id } = build();
  const f = L.formula;
  const credCases = [];
  for (const [u, n] of [[0, 0], [0, 1], [1, 1], [0, 2], [0, 12], [0, 13], [0, 1000], [5, 0], [5, 5], [2, 9]]) {
    for (const c of [f.credibility, { prior: 1, floor_ppm: 1 }, { prior: 3, floor_ppm: 100_000 }]) credCases.push({ upheld: u, not_upheld: n, prior: c.prior, floor_ppm: c.floor_ppm, credibility_ppm: FO.credibilityPpm(u, n, c) });
  }
  const basisCases = [];
  for (const w of [1_000_000, 250_000, 333_333, 0]) for (const b of [1_000_000, 500_000, 333_333, 0]) basisCases.push({ weight_ppm: w, basis_ppm: b, weighted_ppm: FO.basisWeighted(w, b) });
  const claimCases = [];
  const R = [null, { usefulness: 5, ease: 5, reliability: 5 }, { usefulness: 3, ease: 4, reliability: 4 }];
  for (const outcome of ['completed', 'partial', 'blocked']) for (const ratings of R) for (const w of [0, 1, 200_000, 600_000, 750_000, 999_999, 1_000_000]) {
    const s = { outcome, ratings, finished_at: AS_OF, claim_w_ppm: w };
    claimCases.push({ outcome, ratings, claim_w_ppm: w, quality_micro: Number(FO.qualityMicro(f, s)), adjusted_micro: Number(FO.claimAdjusted(f, s)) });
  }
  const parties = [...L.identities.keys()];
  const credibility = Object.fromEntries(parties.map((p) => [p, { ...VW.claimRecord(L, p, AS_OF), credibility_ppm: VW.credibility(L, p, AS_OF) }]));
  // As-of reads around the appeal: before it the appealed dispute counts as not upheld, after it in neither.
  const credibility_at = ['2026-02-14T12:00:00Z', '2026-02-18T00:00:00Z', '2026-02-21T00:00:00Z'].map((t) => ({ as_of: t, parties: Object.fromEntries(parties.map((p) => [p, { ...VW.claimRecord(L, p, t), credibility_ppm: VW.credibility(L, p, t) }])) }));
  const jobs = [];
  for (const j of L.jobs()) {
    if (j.state !== 'terminal' || !j.production) continue;
    jobs.push({
      job: j.receipt ? j.receipt.hash : j.lapse.hash, agent: j.agent, outcome: j.outcome, basis: j.basis,
      ring_weight_ppm: VW.jobWeightPpm(L, j), basis_weight_ppm: f.basis_weight_ppm[j.basis],
      claim_w_ppm: VW.jobClaimWeightPpm(L, j, AS_OF),
    });
  }
  const scores = Object.fromEntries(parties.filter((p) => L.identities.get(p).type === 'agent').map((p) => [p, VW.agentRecord(L, p, AS_OF, 'https://schore.ai')?.score ?? null]));
  return {
    about: 'SAMPLE figures of formula v3 (DRAFT; no running ledger uses it), computed by the JS reference core from vectors/sample-ledger-v3.ndjson at as_of, plus pure-function cases. Recomputed independently by reference/python/test_formula_v3.py. Spec 04 §12.',
    as_of: AS_OF, formula: { basis_weight_ppm: f.basis_weight_ppm, credibility: f.credibility, outcome_milli: f.outcome_milli, outcome_weight_milli: f.outcome_weight_milli, rating_weight_milli: f.rating_weight_milli },
    credibility_cases: credCases, basis_cases: basisCases, claim_cases: claimCases,
    ledger: { head: L.head.hash, entries: L.head.seq, credibility, credibility_at, jobs, scores },
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain && process.argv[2] === '--vectors') process.stdout.write(JSON.stringify(vectors(), null, 1) + '\n');
else if (isMain) process.stdout.write(build().entries.map(exportLine).join('\n') + '\n');
