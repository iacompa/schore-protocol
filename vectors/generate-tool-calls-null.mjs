#!/usr/bin/env node
// Builds vectors/tool-calls-null.json: a small SAMPLE chain whose receipts include `tool_calls: null`
// ("not reported" by the source system; DRAFT, owner decision 2026-12-07, spec 02 §3 and 04 §3), and the
// figures the JS reference core computes from it. Three job types of one SAMPLE tool:
//   booking    12 receipts: 7 completed (2 of them with tool_calls null), 2 partial, 3 blocked (all reported)
//   follow_up   6 receipts, every one with tool_calls null: avg_tool_calls is null, tool_calls_measured_jobs 0
//   payment     6 receipts, every one reported: the control, a plain average as before
//   contract   11 receipts: 5 completed (reported), 6 blocked of which only 2 report tool calls, so the
//              not-completed average needs 5 reporting jobs and is null (count 2), though 6 did not complete
//   support    10 receipts: 5 completed, 5 blocked of which exactly 4 report tool calls: the boundary,
//              still null (count 4); a threshold of 4 or less would publish an average
// SAMPLE DATA: every key is derived from a public label (sampleKey, labels prefixed "tcn:"), every name
// and number is invented, and the formula is formula v1 with min_cohort 5 and early_below 10 so the
// sample stays small (SAMPLE settings, not proposals).
// Deterministic: same code, same bytes. Usage:
//   node vectors/generate-tool-calls-null.mjs > vectors/tool-calls-null.json
import { sign } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { sampleKey as v1SampleKey } from './generate-sample-ledger.mjs';
import { loadCore } from '../reference/js/replay.mjs';

const core = await loadCore();
const { crypto: C, state: ST, automation: AU, formula: FO, views: VW } = core;

export const sampleKey = (name) => v1SampleKey('tcn:' + name);
const sig = (k, role, kind, body) => ({ role, key: k.pub, sig: sign(null, C.signingMessage(kind, body), k.key).toString('base64url') });
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

export const AS_OF = '2026-03-01T00:00:00Z';
export const TOOL = 'sample-tcn-tool';

export function build() {
  let clockMs = Date.parse('2026-01-05T09:00:00Z');
  const now = () => iso(clockMs);
  const tick = (sec) => { clockMs += sec * 1000; return now(); };
  const L = new ST.Ledger();
  const entries = [];
  const OP = sampleKey('operator'), SRC = sampleKey('source'), AG = { w: sampleKey('agent:working'), r: sampleKey('agent:recovery') };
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

  const g = { v: 1, operator_key: OP.pub, name: 'Schore', environment: 'local-dev', created_at: now() };
  write('ledger_genesis', g, [sig(OP, 'operator', 'ledger_genesis', g)]);
  const f = { ...FO.formulaV1(now()), min_cohort: 5, early_below: 10 };
  write('formula_version', f, [sig(OP, 'operator', 'formula_version', f)]);
  const src = { v: 1, source_id: 'sample-tcn-source', name: 'Sample TCN Source', source_key: SRC.pub, tools: [{ id: TOOL, name: 'Sample TCN Tool', category: 'other', first_party: false }], environment: 'local-dev', approved_at: tick(60) };
  write('source_registered', src, [sig(OP, 'operator', 'source_registered', src), sig(SRC, 'source', 'source_registered', src)]);
  const en = { v: 1, agent_key: AG.w.pub, recovery_key: AG.r.pub, label: 'Sample TCN Agent', type: 'agent', store: { kind: 'exportable', name: 'file' }, no_reset_ack: true, enrolled_at: tick(30) };
  write('identity_enrolled', en, [sig(AG.w, 'agent', 'identity_enrolled', en), sig(AG.r, 'recovery', 'identity_enrolled', en)]);

  tick(3600); // the first job finishes after the agent enrolled
  let n = 0;
  const job = (job_type, outcome, tool_calls) => {
    n++;
    const body = {
      v: 1, receipt_id: `sample-tcn-r-${String(n).padStart(3, '0')}`, source_id: src.source_id, agent: AG.w.id, tool: TOOL, tool_version: null,
      job_type, outcome, duration_sec: 30 + 7 * n, tool_calls, tokens: null,
      runtime: { software: 'sample-runtime', software_version: null, model: null },
      proof: `sample-tcn-proof-${String(n).padStart(3, '0')}`, finished_at: iso(clockMs - 60_000), source: 'production', task_id: null,
      terms: { profile: `${job_type}/v1`, countersign_days: 7 },
    };
    const r = write('receipt', body, [sig(SRC, 'source', 'receipt', body)]);
    const cs = { v: 1, receipt: r.entry_hash, agent: AG.w.id, agree: true, ratings: { usefulness: 4, ease: 4, reliability: 5 }, note: null, signed_at: tick(20) };
    write('countersign', cs, [sig(AG.w, 'agent', 'countersign', cs)]);
    tick(3600);
  };
  // booking: completed 3, 4, null, 5, null, 6, 7; partial 8, 9; blocked 10, 11, 12
  for (const c of [3, 4, null, 5, null, 6, 7]) job('booking', 'completed', c);
  for (const c of [8, 9]) job('booking', 'partial', c);
  for (const c of [10, 11, 12]) job('booking', 'blocked', c);
  for (let i = 0; i < 6; i++) job('follow_up', 'completed', null);
  for (const c of [2, 3, 4, 5, 6, 8]) job('payment', 'completed', c);
  for (const c of [2, 2, 3, 3, 4]) job('contract', 'completed', c);
  for (const c of [5, 6, null, null, null, null]) job('contract', 'blocked', c);
  for (const c of [1, 2, 3, 4, 5]) job('support', 'completed', c);
  for (const c of [6, 7, 8, 9, null]) job('support', 'blocked', c);

  const card = VW.toolCard(L, TOOL, AS_OF);
  const patterns = VW.forensics(L, {}, AS_OF).patterns;
  return {
    about: 'SAMPLE DATA. Receipts with tool_calls null ("not reported", DRAFT). Figures computed by reference/js/core at as_of. Made by vectors/generate-tool-calls-null.mjs.',
    as_of: AS_OF,
    entries,
    expected: { tool: TOOL, jobs: card.jobs, patterns },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) process.stdout.write(JSON.stringify(build(), null, 1) + '\n');
