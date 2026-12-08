#!/usr/bin/env node
// Builds vectors/spot-audit.json: a SAMPLE chain exercising the spot-audit follow-up (DRAFT, owner decision
// 2026-12-07, spec 12 §4 item 5), and the figures the JS reference core computes from it.
//
// One SAMPLE source with qualification terms ("sample-sa-source", source_registered v2) whose audit rate is
// 1,000,000 ppm so the public draw selects every receipt (SAMPLE setting, not the self-serve terms), one
// control source without terms (v1), one working agent and three reviewer agents. All receipts are booking,
// completed and countersigned in agreement, so the only thing that changes whether one counts is the rule.
//   phase 1  R1..R6 recorded; audit a1 (R1) passes; audit a2 (R2) fails: the source is flagged from a2's result
//   phase 2  R7..R10 recorded while flagged: never counted
//            the source disputes a2; the panel upholds the failure
//            re-audit a3 (R7, requested after the failure) passes: the flag clears at a3's result
//   phase 3  R11..R14 recorded: counted; audit a4 (R11) gets no answer: failed at its deadline, 14 days later
//            R15, R16 recorded after that deadline: flagged; then the source disputes a4 and the panel removes
//            the failure, so R15 and R16 count again
//   phase 4  audit a5 (R17) gets no answer; R18 recorded after its deadline: not counted; flagged at as_of
//   control  C1..C3 from the control source during a2's flag: counted (a flag is per source)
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
const { crypto: C, state: ST, automation: AU, formula: FO, views: VW, schema: SC } = core;

export const sampleKey = (name) => v1SampleKey('spa:' + name);
const sig = (k, role, kind, body) => ({ role, key: k.pub, sig: sign(null, C.signingMessage(kind, body), k.key).toString('base64url') });
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const DAY = 86_400_000;

export const AS_OF = '2026-04-01T00:00:00Z';
export const SOURCE = 'sample-sa-source';
export const TOOL = 'sample-sa-tool';
export const CONTROL_TOOL = 'sample-sa-control-tool';

export function build() {
  let clockMs = Date.parse('2026-01-05T09:00:00Z');
  const now = () => iso(clockMs);
  const tick = (sec) => { clockMs += sec * 1000; return now(); };
  const L = new ST.Ledger();
  const entries = [];
  const OP = sampleKey('operator'), SRC = sampleKey('source'), CTL = sampleKey('control-source');
  const agent = (n) => ({ w: sampleKey(`agent:${n}:working`), r: sampleKey(`agent:${n}:recovery`) });
  const A = agent('worker'), V = [agent('reviewer-1'), agent('reviewer-2'), agent('reviewer-3')];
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
    qualification: { path: 'operator', domain: null, probation_days: 90, audit_rate_ppm: 1_000_000, post_probation_audit_rate_ppm: 1_000_000 },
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
  const job = (k, sid, skey, tool, label) => {
    n++;
    const body = {
      v: 1, receipt_id: `sample-sa-r-${String(n).padStart(3, '0')}`, source_id: sid, agent: k.w.id, tool, tool_version: null,
      job_type: 'booking', outcome: 'completed', duration_sec: 40 + n, tool_calls: 3, tokens: null,
      runtime: { software: 'sample-runtime', software_version: null, model: null },
      proof: `sample-sa-proof-${String(n).padStart(3, '0')}`, finished_at: iso(clockMs - 60_000), source: 'production', task_id: null,
      terms: { profile: 'booking/v1', countersign_days: 7 },
    };
    const r = write('receipt', body, [sig(skey, 'source', 'receipt', body)]);
    const cs = { v: 1, receipt: r.entry_hash, agent: k.w.id, agree: true, ratings: { usefulness: 4, ease: 4, reliability: 5 }, note: null, signed_at: tick(20) };
    write('countersign', cs, [sig(k.w, 'agent', 'countersign', cs)]);
    if (label) R[label] = r.entry_hash;
    tick(3600);
    return r.entry_hash;
  };
  const S = (label) => job(A, SOURCE, SRC, TOOL, label);
  const request = (label) => op('spot_audit_request', { v: 1, receipt: R[label], source_id: SOURCE, answer_days: SC.SPOT_AUDIT.answer_days, at: tick(60) }).entry_hash;
  const result = (req, res) => op('spot_audit_result', { v: 1, request: req, result: res, at: tick(60) }).entry_hash;
  const dispute = (target, n, decision) => {
    const b = { v: 1, target, by: SRC.id, claim: 'audit_result_wrong', proposed_outcome: null, evidence_ref: `sample-sa-evidence-${n}`, at: tick(60) };
    const d = write('dispute_opened', b, [sig(SRC, 'source', 'dispute_opened', b)]);
    const D = L.disputes.get(d.entry_hash);
    if (D.status !== 'in_review') throw new Error('generator bug: no panel drawn');
    for (const rv of D.panel) {
      if (D.status === 'resolved') break;
      const k = V.find((x) => x.w.id === rv);
      const rb = { v: 1, dispute: d.entry_hash, round: 1, reviewer: rv, decision, corrected_outcome: null, at: tick(300) };
      write('review_decision', rb, [sig(k.w, 'reviewer', 'review_decision', rb)]);
    }
    if (D.status !== 'resolved' || D.result.result !== decision) throw new Error(`generator bug: dispute ${n} not resolved ${decision}`);
    tick(3600);
    return d.entry_hash;
  };

  // Reviewers: two counted booking jobs each at the control source (reviewer_min_jobs 2).
  for (const k of V) for (let i = 0; i < 2; i++) job(k, ctl.source_id, CTL, CONTROL_TOOL);

  // phase 1
  for (let i = 1; i <= 6; i++) S(`R${i}`);
  const a1 = request('R1'); result(a1, 'passed');
  const a2 = request('R2'); tick(86_400); const a2r = result(a2, 'failed');
  // phase 2: flagged
  for (let i = 7; i <= 10; i++) S(`R${i}`);
  for (let i = 1; i <= 3; i++) R[`C${i}`] = job(A, ctl.source_id, CTL, CONTROL_TOOL);
  const d2 = dispute(a2r, 2, 'uphold');
  const a3 = request('R7'); tick(86_400); result(a3, 'passed');
  // phase 3
  for (let i = 11; i <= 14; i++) S(`R${i}`);
  const a4 = request('R11');
  clockMs = Date.parse(L.audits.get(a4).recorded_at) + 14 * DAY + 60_000; // past a4's deadline: no answer
  S('R15'); S('R16');
  const d4 = dispute(a4, 4, 'remove');
  // phase 4
  S('R17');
  const a5 = request('R17');
  clockMs = Date.parse(L.audits.get(a5).recorded_at) + 14 * DAY + 60_000;
  S('R18');

  const receipts = Object.fromEntries(Object.entries(R).map(([k, h]) => {
    const r = L.receipts.get(h);
    return [k, { entry: h, recorded_at: r.recorded_at, counted: L.counted(r), standing: L.standing(r) }];
  }));
  const jobs = Object.fromEntries(Object.entries(R).map(([k, h]) => [k, L.jobs().find((j) => j.receipt?.hash === h).state]));
  return {
    about: 'SAMPLE DATA. Spot-audit follow-up (DRAFT, spec 12 §4 item 5): requests, results, silence, disputes, flagged periods. Figures computed by reference/js/core at as_of. Made by vectors/generate-spot-audit.mjs.',
    as_of: AS_OF,
    entries,
    expected: {
      source: SOURCE, tool: TOOL, control_tool: CONTROL_TOOL,
      audits: { a1, a2, a3, a4, a5 }, disputes: { d2, d4 },
      receipts, jobs,
      spot_audits: VW.spotAudits(L, SOURCE, AS_OF),
      tool_card: VW.toolCard(L, TOOL, AS_OF).jobs,
      control_card: VW.toolCard(L, CONTROL_TOOL, AS_OF).jobs,
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) process.stdout.write(JSON.stringify(build(), null, 1) + '\n');
