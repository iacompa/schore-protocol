#!/usr/bin/env node
// Builds vectors/spot-audit.json: a SAMPLE chain exercising the spot-audit follow-up (DRAFT, owner decisions
// 2026-12-07, spec 12 §4 item 5), and the figures the JS reference core computes from it.
//
// One SAMPLE source with qualification terms ("sample-sa-source", source_registered v2): probation 10 days,
// probation audit rate 1,000,000 ppm (the public draw selects every receipt) and 0 ppm after probation (it
// selects none), so whether a receipt is drawn shows which rate applied (SAMPLE settings, not the self-serve
// terms). One control source without terms (v1), one working agent and six reviewer agents (panels of 3, and
// a fresh panel of 3 for each appeal). All receipts are booking, completed and countersigned in agreement, so
// only the spot-audit rules change whether one counts. Every drawn receipt gets its spot_audit_request as an
// operator follow-up the ledger appends on its own (5.1); the generator only records the results.
//   phase 1  in the first probation: R1 passes. R2 is requested; R3 fails (F1): the source is flagged and back
//            in probation for 10 days from F1. R2's pass (requested before F1) does not clear the flag.
//            R4 is recorded while flagged. The source disputes R3's failure (d3): upheld; it appeals: upheld
//            again, final. R4's audit (requested after F1) passes: the flag clears. H1 is recorded after the
//            flag cleared, for a job that finished while flagged: not counted (judged by finish time too).
//            R5 counts.
//   phase 2  after the first probation, inside the one F1 started: R6 is drawn (the probation rate applies
//            again). R6 gets no answer: it fails at its deadline (F2): flagged, probation again.
//            R7, recorded between the two, is not drawn (rate 0) and counts.
//            R8 is recorded after F2: flagged and drawn. The source disputes R6's silent failure (d6): the
//            panel removes it; the operator appeals: the new panel upholds it, final, so the flag and the
//            probation from F2 stand. R8's audit passes: the flag clears. R9 (still in F2's probation) is drawn
//            and passes; R10 (after every probation) is not drawn. Both count.
//   control  C1..C3 from the control source while flagged: counted (a flag is per source).
// SAMPLE DATA: every key is derived from a public label (labels prefixed "spa:"), names and numbers are
// invented, and the formula is formula v1 with min_cohort 5, early_below 15, reviewer_min_jobs 2 so the
// sample stays small (SAMPLE settings, not proposals). 14 days is the starting value of the answer window.
// Deterministic: same code, same bytes. Usage:
//   node vectors/generate-spot-audit.mjs > vectors/spot-audit.json
import { sign } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { sampleKey as v1SampleKey } from './generate-sample-ledger.mjs';
import { loadCore } from '../reference/js/replay.mjs';

const core = await loadCore();
const { crypto: C, state: ST, automation: AU, formula: FO, views: VW } = core;

export const sampleKey = (name) => v1SampleKey('spa:' + name);
const sig = (k, role, kind, body) => ({ role, key: k.pub, sig: sign(null, C.signingMessage(kind, body), k.key).toString('base64url') });
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const DAY = 86_400_000;

export const AS_OF = '2026-04-01T00:00:00Z';
export const SOURCE = 'sample-sa-source';
export const TOOL = 'sample-sa-tool';
export const CONTROL_TOOL = 'sample-sa-control-tool';
export const PROBATION_DAYS = 10;

export function build() {
  let clockMs = Date.parse('2026-01-05T09:00:00Z');
  const now = () => iso(clockMs);
  const tick = (sec) => { clockMs += sec * 1000; return now(); };
  const to = (isoTime) => { clockMs = Date.parse(isoTime); };
  const L = new ST.Ledger();
  const entries = [];
  const OP = sampleKey('operator'), SRC = sampleKey('source'), CTL = sampleKey('control-source');
  const agent = (n) => ({ w: sampleKey(`agent:${n}:working`), r: sampleKey(`agent:${n}:recovery`) });
  const A = agent('worker'), V = [1, 2, 3, 4, 5, 6].map((i) => agent(`reviewer-${i}`));
  const append = (kind, body, signatures) => {
    const recorded_at = tick(30);
    const err = L.check(kind, body, signatures, recorded_at);
    if (err) throw new Error(`generator bug: the core refuses ${kind} at ${recorded_at}: ${err}`);
    const seq = L.head.seq + 1, prev_hash = L.head.hash;
    const env = { seq, kind, recorded_at, body, signatures };
    const e = { ...env, prev_hash, entry_hash: C.entryHash(prev_hash, env) };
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
  const op = (kind, body) => write(kind, body, [sig(OP, 'operator', kind, body)]);

  const g = { v: 1, operator_key: OP.pub, name: 'Schore', environment: 'local-dev', created_at: now() };
  write('ledger_genesis', g, [sig(OP, 'operator', 'ledger_genesis', g)]);
  const f = { ...FO.formulaV1(now()), min_cohort: 5, early_below: 15, reviewer_min_jobs: 2 };
  op('formula_version', f);
  const src = {
    v: 2, source_id: SOURCE, name: 'Sample SA Source', source_key: SRC.pub, tools: [{ id: TOOL, name: 'Sample SA Tool', category: 'other', first_party: false }],
    environment: 'local-dev', approved_at: tick(60),
    qualification: { path: 'operator', domain: null, probation_days: PROBATION_DAYS, audit_rate_ppm: 1_000_000, post_probation_audit_rate_ppm: 0 },
    commitments: C.sha256hex('SAMPLE commitments text (not the published commitments)'),
  };
  write('source_registered', src, [sig(OP, 'operator', 'source_registered', src), sig(SRC, 'source', 'source_registered', src)]);
  const ctl = { v: 1, source_id: 'sample-sa-control', name: 'Sample SA Control Source', source_key: CTL.pub, tools: [{ id: CONTROL_TOOL, name: 'Sample SA Control Tool', category: 'other', first_party: false }], environment: 'local-dev', approved_at: tick(60) };
  write('source_registered', ctl, [sig(OP, 'operator', 'source_registered', ctl), sig(CTL, 'source', 'source_registered', ctl)]);
  for (const [i, k] of [A, ...V].entries()) {
    const en = { v: 1, agent_key: k.w.pub, recovery_key: k.r.pub, label: i ? `Sample SA Reviewer ${i}` : 'Sample SA Agent', type: 'agent', store: { kind: 'exportable', name: 'file' }, no_reset_ack: true, enrolled_at: tick(30) };
    write('identity_enrolled', en, [sig(k.w, 'agent', 'identity_enrolled', en), sig(k.r, 'recovery', 'identity_enrolled', en)]);
  }

  tick(3600);
  let n = 0;
  const R = {};
  const job = (k, sid, skey, tool, label, finishedAt) => {
    n++;
    const body = {
      v: 1, receipt_id: `sample-sa-r-${String(n).padStart(3, '0')}`, source_id: sid, agent: k.w.id, tool, tool_version: null,
      job_type: 'booking', outcome: 'completed', duration_sec: 40 + n, tool_calls: 3, tokens: null,
      runtime: { software: 'sample-runtime', software_version: null, model: null },
      proof: `sample-sa-proof-${String(n).padStart(3, '0')}`, finished_at: finishedAt ?? iso(clockMs - 60_000), source: 'production', task_id: null,
      terms: { profile: 'booking/v1', countersign_days: 7 },
    };
    const r = write('receipt', body, [sig(skey, 'source', 'receipt', body)]);
    const cs = { v: 1, receipt: r.entry_hash, agent: k.w.id, agree: true, ratings: { usefulness: 4, ease: 4, reliability: 5 }, note: null, signed_at: tick(20) };
    write('countersign', cs, [sig(k.w, 'agent', 'countersign', cs)]);
    if (label) R[label] = r.entry_hash;
    tick(3600);
    return r.entry_hash;
  };
  const S = (label, finishedAt) => job(A, SOURCE, SRC, TOOL, label, finishedAt);
  const reqOf = (label) => L.auditByReceipt.get(R[label]) ?? null;
  const result = (label, res) => op('spot_audit_result', { v: 1, request: reqOf(label), result: res, at: tick(60) }).entry_hash;
  const decide = (D, decision) => {
    if (D.status !== 'in_review') throw new Error('generator bug: no panel drawn');
    for (const rv of D.panel) {
      if (D.status === 'resolved') break;
      const k = V.find((x) => x.w.id === rv);
      const rb = { v: 1, dispute: D.hash, round: D.round, reviewer: rv, decision, corrected_outcome: null, at: tick(300) };
      write('review_decision', rb, [sig(k.w, 'reviewer', 'review_decision', rb)]);
    }
    if (D.status !== 'resolved' || D.result.result !== decision) throw new Error(`generator bug: dispute not resolved ${decision}`);
    tick(3600);
  };
  const dispute = (target, n, decision) => {
    const b = { v: 1, target, by: SRC.id, claim: 'audit_result_wrong', proposed_outcome: null, evidence_ref: `sample-sa-evidence-${n}`, at: tick(60) };
    const d = write('dispute_opened', b, [sig(SRC, 'source', 'dispute_opened', b)]);
    decide(L.disputes.get(d.entry_hash), decision);
    return d.entry_hash;
  };
  const appeal = (d, who, n, decision) => {
    const [k, role] = who === 'source' ? [SRC, 'source'] : [OP, 'operator'];
    const b = { v: 1, dispute: d, by: k.id, evidence_ref: `sample-sa-appeal-${n}`, at: tick(60) };
    write('appeal', b, [sig(k, role, 'appeal', b)]);
    decide(L.disputes.get(d), decision);
  };

  // Reviewers: two counted booking jobs each at the control source (reviewer_min_jobs 2).
  for (const k of V) for (let i = 0; i < 2; i++) job(k, ctl.source_id, CTL, CONTROL_TOOL);

  // phase 1: the first probation (10 days from approved_at)
  S('R1'); result('R1', 'passed');
  S('R2');
  to('2026-01-12T09:00:00Z');
  S('R3'); const a3r = result('R3', 'failed'); // F1: flagged, probation again from here
  const F1 = L.byHash.get(a3r).recorded_at;
  result('R2', 'passed'); // requested before F1: does not clear the flag
  S('R4'); // recorded while flagged
  for (let i = 1; i <= 3; i++) R[`C${i}`] = job(A, ctl.source_id, CTL, CONTROL_TOOL);
  const finishedWhileFlagged = iso(clockMs - 60_000);
  const d3 = dispute(a3r, 3, 'uphold');
  appeal(d3, 'source', 3, 'uphold');
  const a4r = result('R4', 'passed'); // requested after F1: the flag clears here
  S('H1', finishedWhileFlagged); result('H1', 'passed'); // held back: finished while flagged
  S('R5'); result('R5', 'passed');
  // phase 2: after the first probation, inside the one F1 started
  to('2026-01-17T09:00:00Z');
  S('R6'); // drawn again: no answer
  const a6 = reqOf('R6');
  to(iso(Date.parse(L.audits.get(a6).recorded_at) - 7 * DAY + 14 * DAY)); // a week before R6's deadline
  S('R7'); // F1's probation is over and F2 has not happened: not drawn
  to(iso(Date.parse(L.audits.get(a6).recorded_at) + 14 * DAY + 60_000)); // F2 at R6's deadline, passed
  S('R8'); // flagged, and drawn (probation from F2)
  const d6 = dispute(a6, 6, 'remove');
  appeal(d6, 'operator', 6, 'uphold');
  result('R8', 'passed'); // clears the flag
  tick(3600); S('R9'); result('R9', 'passed');
  to('2026-03-01T09:00:00Z');
  S('R10');

  const receipts = Object.fromEntries(Object.entries(R).map(([k, h]) => {
    const r = L.receipts.get(h);
    return [k, { entry: h, recorded_at: r.recorded_at, finished_at: r.body.finished_at, requested: L.auditByReceipt.get(h) ?? null, counted: L.counted(r), standing: L.standing(r) }];
  }));
  const jobs = Object.fromEntries(Object.entries(R).map(([k, h]) => [k, L.jobs().find((j) => j.receipt?.hash === h).state]));
  return {
    about: 'SAMPLE DATA. Spot-audit follow-up (DRAFT, spec 12 §4 item 5): automatic requests, results, silence, flags judged by recording and finish time, the return to probation, one dispute per audit with one appeal by either side. Figures computed by reference/js/core at as_of. Made by vectors/generate-spot-audit.mjs.',
    as_of: AS_OF,
    entries,
    expected: {
      source: SOURCE, tool: TOOL, control_tool: CONTROL_TOOL, probation_days: PROBATION_DAYS,
      failures: { F1, F2: L.audits.get(a6) ? ST.auditDeadline(L.audits.get(a6)) : null },
      audits: Object.fromEntries(Object.keys(R).filter((k) => L.auditByReceipt.has(R[k])).map((k) => [k, L.auditByReceipt.get(R[k])])),
      results: { a3r, a4r }, disputes: { d3, d6 },
      receipts, jobs,
      spot_audits: VW.spotAudits(L, SOURCE, AS_OF),
      source_status: VW.sourceStatus(L, SOURCE, '2026-02-05T00:00:00Z'),
      tool_card: VW.toolCard(L, TOOL, AS_OF).jobs,
      control_card: VW.toolCard(L, CONTROL_TOOL, AS_OF).jobs,
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) process.stdout.write(JSON.stringify(build(), null, 1) + '\n');
