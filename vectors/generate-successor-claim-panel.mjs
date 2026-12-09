#!/usr/bin/env node
// Builds vectors/successor-claim-panel.json: a SAMPLE chain where a retired worker's successor is left out of the
// panel drawn for a claim about the worker's job (spec 06 §7 item 3; owner decision 2026-12-09, the same rule as
// dispute panels, spec 06 §3 item 1).
//
// Story (one SAMPLE source, no audits; formula v3 with SAMPLE settings; five reviewer agents with one counted job
// each): a hirer org hires the worker on a verified link and the worker finishes the job; the worker's recovery key
// retires it, naming one of the reviewers as its successor (the successor co-signs, spec 01 §6); the hirer files an
// agent-targeted claim (`agent_failed`) about that job; the ledger draws the claim panel.
// The successor is chosen as the first reviewer that the public seeded draw WOULD put on the panel if successors were
// not excluded, so the vector fails if any implementation drops the rule.
// Expected, in the JS core, the recompute tool and the Python layer-3 follow-up state alike: the drawn panel; the
// successor is not on it; `panel_without_rule` is the draw over the same identities with the successor kept in.
// SAMPLE DATA: keys from public labels (prefix "succ-claim:"), invented names and numbers. Deterministic: same code,
// same bytes. Usage:
//   node vectors/generate-successor-claim-panel.mjs > vectors/successor-claim-panel.json
import { createHash, sign } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { sampleKey as v1SampleKey } from './generate-sample-ledger.mjs';
import { loadCore } from '../reference/js/replay.mjs';

const key = (n) => v1SampleKey('succ-claim:' + n);
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const NOGOAL = { present: false, category: null };
const REVIEWERS = ['reviewer-1', 'reviewer-2', 'reviewer-3', 'reviewer-4', 'reviewer-5'];

/** The chain with reviewer `k` named as the worker's successor. */
export function chainWith(core, k) {
  const { crypto: C, state: ST, automation: AU, formula: FO } = core;
  const sig = (kk, role, kind, body) => ({ role, key: kk.pub, sig: sign(null, C.signingMessage(kind, body), kk.key).toString('base64url') });
  const rawSig = (kk, role, msg) => ({ role, key: kk.pub, sig: sign(null, msg, kk.key).toString('base64url') });
  let clockMs = Date.parse('2026-01-05T09:00:00Z');
  const now = () => iso(clockMs);
  const tick = (sec) => { clockMs += sec * 1000; return now(); };
  const L = new ST.Ledger(), entries = [];
  const OP = key('operator'), SRC = key('source');
  const append = (kind, body, signatures) => {
    const recorded_at = tick(30);
    const err = L.check(kind, body, signatures, recorded_at);
    if (err) throw new Error(`generator bug: the core refuses ${kind}: ${err}`);
    const env = { seq: L.head.seq + 1, kind, recorded_at, body, signatures };
    const e = { ...env, prev_hash: L.head.hash, entry_hash: C.entryHash(L.head.hash, env) };
    L.apply(e); entries.push(e);
    return e;
  };
  const write = (kind, body, signatures) => {
    const e = append(kind, body, signatures);
    for (let g = 0; ; g++) {
      if (g > 200) throw new Error('follow-ups do not settle');
      const [f] = AU.followUps(L, e.recorded_at);
      if (!f) break;
      append(f.kind, f.body, [sig(OP, 'operator', f.kind, f.body)]);
    }
    return e;
  };
  const g = { v: 1, operator_key: OP.pub, name: 'Schore', environment: 'local-dev', created_at: now() };
  write('ledger_genesis', g, [sig(OP, 'operator', 'ledger_genesis', g)]);
  const f3 = { ...FO.formulaV3(now()), min_cohort: 5, reviewer_min_jobs: 1 };
  write('formula_version', f3, [sig(OP, 'operator', 'formula_version', f3)]);
  const SID = 'sample-succ-claim-source', TOOL = 'sample-succ-claim-booking';
  const src = { v: 2, source_id: SID, name: 'Sample Successor Claim Source', source_key: SRC.pub, tools: [{ id: TOOL, name: 'Sample Booking', category: 'booking', first_party: false }],
    environment: 'local-dev', approved_at: now(), qualification: { path: 'operator', domain: null, probation_days: 0, audit_rate_ppm: 0, post_probation_audit_rate_ppm: 0 },
    commitments: C.sha256hex('sample commitments') };
  write('source_registered', src, [sig(OP, 'operator', 'source_registered', src), sig(SRC, 'source', 'source_registered', src)]);
  const NAMES = { hirer: 'org', worker: 'agent', ...Object.fromEntries(REVIEWERS.map((r) => [r, 'agent'])) };
  const K = Object.fromEntries(Object.keys(NAMES).map((n) => [n, { w: key(n + ':working'), r: key(n + ':recovery') }]));
  for (const [n, type] of Object.entries(NAMES)) {
    const b = { v: 1, agent_key: K[n].w.pub, recovery_key: K[n].r.pub, label: `Sample ${n}`, type, store: { kind: 'exportable', name: 'file' }, no_reset_ack: true, enrolled_at: tick(30) };
    write('identity_enrolled', b, [sig(K[n].w, 'agent', 'identity_enrolled', b), sig(K[n].r, 'recovery', 'identity_enrolled', b)]);
  }
  let n = 0;
  /** One whole job: start v2, receipt v3 (optionally hired by the hirer on a verified link), countersign. */
  const job = (agent, hiredByHirer) => {
    n++;
    const cp = hiredByHirer ? K.hirer.w.id : 'cp_' + C.base32(createHash('sha256').update('sample succ-claim business ' + n).digest()).slice(0, 26);
    const sb = { v: 2, start_id: `sample-succ-claim-s-${n}`, source_id: SID, agent: K[agent].w.id, tool: TOOL, job_type: 'booking', counterparty: cp,
      terms: { profile: 'booking/v1', countersign_days: 7, complete_days: 7, basis: 'measured', goal: NOGOAL }, started_at: now() };
    const ss = [sig(SRC, 'source', 'job_started', sb), sig(K[agent].w, 'agent', 'job_started', sb)];
    if (hiredByHirer) ss.push(sig(K.hirer.w, 'counterparty', 'job_started', sb));
    const st = write('job_started', sb, ss);
    tick(900);
    const b = { v: 3, receipt_id: `sample-succ-claim-r-${n}`, source_id: SID, agent: K[agent].w.id, tool: TOOL, tool_version: '1.0', job_type: 'booking', outcome: 'completed',
      duration_sec: 40 + n, tool_calls: 3, tokens: 800, runtime: { software: 'sample-runtime', software_version: null, model: null }, proof: `sample-succ-claim-proof-${n}`,
      finished_at: iso(clockMs - 60_000), source: 'production', task_id: null, terms: { profile: 'booking/v1', countersign_days: 7, basis: 'measured', goal: NOGOAL }, start: st.entry_hash, chain: null };
    if (hiredByHirer) {
      const link = { hirer: K.hirer.w.id, hired: K[agent].w.id, relation: 'org_hires_agent' };
      const msg = ST.chainLinkMessage(b, 0, link);
      b.chain = { originator: link.hirer, responsible: link.hired, links: [{ ...link, hirer_sig: rawSig(K.hirer.w, 'hirer', msg), source_sig: rawSig(SRC, 'source', msg), verified: true }] };
    }
    const r = write('receipt', b, [sig(SRC, 'source', 'receipt', b)]);
    const cs = { v: 1, receipt: r.entry_hash, agent: K[agent].w.id, agree: true, ratings: { usefulness: 4, ease: 4, reliability: 5 }, note: null, signed_at: tick(60) };
    write('countersign', cs, [sig(K[agent].w, 'agent', 'countersign', cs)]);
    tick(600);
    return r.entry_hash;
  };
  for (const r of REVIEWERS) job(r, false); // each reviewer candidate: one counted booking job
  const receipt = job('worker', true);
  const S = K[REVIEWERS[k]];
  const rb = { v: 1, retired: K.worker.w.id, successor: S.w.id, reason: 'rotated', effective_at: tick(60) };
  write('retirement', rb, [sig(K.worker.r, 'recovery', 'retirement', rb), sig(S.w, 'successor', 'retirement', rb)]);
  const cb = { v: 1, target: receipt, by: K.hirer.w.id, against: K.worker.w.id, claim: 'agent_failed', evidence_ref: 'sample-succ-claim-evidence', at: tick(30) };
  const claim = write('claim_filed', cb, [sig(K.hirer.w, 'claimant', 'claim_filed', cb)]).entry_hash;
  return { L, entries, K, S, receipt, claim };
}

export function build(core) {
  const { drawPanel } = core.automation;
  for (let k = 0; k < REVIEWERS.length; k++) {
    const { L, entries, K, S, receipt, claim } = chainWith(core, k);
    const c = L.claims.get(claim);
    if (!c.panel) throw new Error('generator bug: no claim panel drawn');
    const withSucc = REVIEWERS.map((r) => K[r].w.id); // every reviewer is eligible when the successor is kept in
    const without = drawPanel(claim, withSucc, L.formula.panel_size);
    if (!without.includes(S.w.id)) continue; // the draw would not pick this successor anyway: no test of the rule
    return {
      L, K, S,
      vector: {
        about: 'SAMPLE chain: a retired worker\'s successor is never drawn for a claim about the worker\'s job (spec 06 §7 item 3; owner decision 2026-12-09). Built by vectors/generate-successor-claim-panel.mjs.',
        entries,
        expected: { receipt, retired: K.worker.w.id, successor: S.w.id, claim, panel: c.panel, panel_without_rule: without },
      },
    };
  }
  throw new Error('no reviewer would be drawn: change the story');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const core = await loadCore();
  process.stdout.write(JSON.stringify(build(core).vector, null, 1) + '\n');
}
