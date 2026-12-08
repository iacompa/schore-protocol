// A small SAMPLE chain builder for spot-audit scenario tests (spec 12 §4 item 5). Every key is derived from a
// public label (prefix "spa-scn:"), names and numbers are invented; nothing here is real data. Each write goes
// through the reference core's check; the ledger's own follow-ups (lapses, panels, resolutions, spot-audit
// requests) are appended after each write, as a ledger would, except requests for receipts in `skip`.
// `pythonCheck` runs the Python reference (layer 2, layer 3, the scorer) on a chain.
import { sign } from 'node:crypto';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sampleKey as v1SampleKey } from '../../vectors/generate-sample-ledger.mjs';

export const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
export const DAY = 86_400_000;
const key = (n) => v1SampleKey('spa-scn:' + n);

/**
 * A chain with one SAMPLE source "src" (source_registered v2: probation `probation` days, `rate` ppm in
 * probation, `post` ppm after), a control source "ctl" (v1), a working agent and six reviewers.
 * approvedOffsetSec moves approved_at from the registration time; srcIsOp gives the source the operator's key.
 */
export function builder(core, { probation = 10, rate = 1_000_000, post = 0, approvedOffsetSec = 0, srcIsOp = false, formula = 'v1' } = {}) {
  const { crypto: C, state: ST, automation: AU, formula: FO } = core;
  const sig = (k, role, kind, body) => ({ role, key: k.pub, sig: sign(null, C.signingMessage(kind, body), k.key).toString('base64url') });
  let clockMs = Date.parse('2026-01-05T09:00:00Z');
  const now = () => iso(clockMs);
  const tick = (sec) => { clockMs += sec * 1000; return now(); };
  const L = new ST.Ledger();
  const entries = [];
  const OP = key('operator'), SRC = srcIsOp ? OP : key('source'), CTL = key('control');
  const agent = (n) => ({ w: key(`agent:${n}:working`), r: key(`agent:${n}:recovery`) });
  const A = agent('worker'), V = [1, 2, 3, 4, 5, 6].map((i) => agent(`reviewer-${i}`));
  const B = {
    L, entries, OP, SRC, A, V, sig, now, tick, R: {}, skip: new Set(),
    to: (t) => { clockMs = Date.parse(t); },
    /** Appends one entry; with force, an entry the core refuses is still written (and not folded), for negative tests. */
    append(kind, body, signatures, { force = false } = {}) {
      const recorded_at = tick(30);
      const err = L.check(kind, body, signatures, recorded_at);
      if (err && !force) throw new Error(`core refuses ${kind}: ${err}`);
      // The chain head is the export's last entry, folded or not (a refused entry is still linked, as in a forged export).
      const last = entries.at(-1), prev = last ? last.entry_hash : C.GENESIS_PREV;
      const env = { seq: entries.length + 1, kind, recorded_at, body, signatures };
      const e = { ...env, prev_hash: prev, entry_hash: C.entryHash(prev, env) };
      if (!err) L.apply(e); else B.refused = err;
      entries.push(e);
      return e;
    },
    settle(at) {
      for (let g = 0; g <= 200; g++) {
        const [f] = AU.followUps(L, at).filter((x) => !(x.kind === 'spot_audit_request' && B.skip.has(x.body.receipt)));
        if (!f) return;
        B.append(f.kind, f.body, [sig(OP, 'operator', f.kind, f.body)]);
      }
      throw new Error('follow-ups did not settle');
    },
    write(kind, body, signatures, opts) {
      const e = B.append(kind, body, signatures, opts);
      if (kind === 'receipt' && B.skipNext) { B.skip.add(e.entry_hash); B.skipNext = false; }
      B.settle(e.recorded_at);
      return e;
    },
    op(kind, body) { return B.write(kind, body, [sig(OP, 'operator', kind, body)]); },
  };
  const g = { v: 1, operator_key: OP.pub, name: 'Schore', environment: 'local-dev', created_at: now() };
  B.write('ledger_genesis', g, [sig(OP, 'operator', 'ledger_genesis', g)]);
  B.op('formula_version', { ...FO.formulaV1(now()), min_cohort: 5, early_below: 15, reviewer_min_jobs: 2 });
  const src = { v: 2, source_id: 'src', name: 'Sample source (SAMPLE)', source_key: SRC.pub, tools: [{ id: 'tool', name: 'Sample tool', category: 'other', first_party: false }],
    environment: 'local-dev', approved_at: iso(clockMs + approvedOffsetSec * 1000),
    qualification: { path: 'operator', domain: null, probation_days: probation, audit_rate_ppm: rate, post_probation_audit_rate_ppm: post },
    commitments: C.sha256hex('sample commitments') };
  B.write('source_registered', src, [sig(OP, 'operator', 'source_registered', src), sig(SRC, 'source', 'source_registered', src)]);
  const ctl = { v: 1, source_id: 'ctl', name: 'Control source (SAMPLE)', source_key: CTL.pub, tools: [{ id: 'ctool', name: 'Control tool', category: 'other', first_party: false }], environment: 'local-dev', approved_at: now() };
  B.write('source_registered', ctl, [sig(OP, 'operator', 'source_registered', ctl), sig(CTL, 'source', 'source_registered', ctl)]);
  for (const [i, k] of [A, ...V].entries()) {
    const en = { v: 1, agent_key: k.w.pub, recovery_key: k.r.pub, label: `Sample agent ${i}`, type: 'agent', store: { kind: 'exportable', name: 'file' }, no_reset_ack: true, enrolled_at: tick(30) };
    B.write('identity_enrolled', en, [sig(k.w, 'agent', 'identity_enrolled', en), sig(k.r, 'recovery', 'identity_enrolled', en)]);
  }
  tick(3600);
  let n = 0;
  const job = (k, sid, skey, tool, label, finishedAt, extra = {}, { countersign = true } = {}) => {
    n++;
    const body = { v: 1, receipt_id: `r-${n}`, source_id: sid, agent: k.w.id, tool, tool_version: null, job_type: 'booking', outcome: 'completed', duration_sec: 40 + n, tool_calls: 3, tokens: null,
      runtime: { software: 'rt', software_version: null, model: null }, proof: `p-${n}`, finished_at: finishedAt ?? iso(clockMs - 60_000), source: 'production', task_id: null, terms: { profile: 'booking/v1', countersign_days: 7 }, ...extra };
    const r = B.write('receipt', body, [sig(skey, 'source', 'receipt', body)]);
    const cs = { v: 1, receipt: r.entry_hash, agent: k.w.id, agree: true, ratings: { usefulness: 4, ease: 4, reliability: 5 }, note: null, signed_at: tick(20) };
    if (countersign) B.write('countersign', cs, [sig(k.w, 'agent', 'countersign', cs)]);
    if (label) B.R[label] = r.entry_hash;
    tick(600);
    return r.entry_hash;
  };
  for (const k of V) for (let i = 0; i < 2; i++) job(k, 'ctl', CTL, 'ctool'); // reviewers need jobs of the type
  // formula 'v2': switched on after the reviewers' jobs (v1 receipts); from here a production receipt closes a start.
  if (formula === 'v2') B.op('formula_version', { ...FO.formulaV2(now()), min_cohort: 5, early_below: 15, reviewer_min_jobs: 2 });
  /** A receipt at the audited source; `skip` leaves its automatic request out (a writer that skipped it). */
  B.S = (label, { finishedAt, skip = false } = {}) => {
    if (formula === 'v2') { B.start(`${label}:start`); B.skipNext = skip; return B.close(label, `${label}:start`, { finishedAt }); }
    B.skipNext = skip;
    return job(A, 'src', SRC, 'tool', label, finishedAt);
  };
  let ns = 0;
  const NOGOAL = { present: false, category: null };
  /**
   * A job_started entry at the audited source (signed by the source and the agent; a cp_ pseudonym counterparty).
   * Its claimed started_at is 8 minutes before the ledger records it (the most the 10-minute rule allows, nearly),
   * so a test can tell the ledger's start time from the source's claim. v3: a version 2 start, for a version 3 receipt.
   */
  B.start = (label, { v3 = false, completeDays = 7 } = {}) => {
    ns++;
    const terms = { profile: 'booking/v1', countersign_days: 7, complete_days: completeDays, ...(v3 ? { basis: 'measured', goal: NOGOAL } : {}) };
    const b = { v: v3 ? 2 : 1, start_id: `s-${ns}`, source_id: 'src', agent: A.w.id, tool: 'tool', job_type: 'booking', counterparty: 'cp_' + 'a'.repeat(26),
      terms, started_at: iso(clockMs - 8 * 60_000) };
    B.R[label] = B.write('job_started', b, [sig(SRC, 'source', 'job_started', b), sig(A.w, 'agent', 'job_started', b)]).entry_hash;
    return B.R[label];
  };
  /** A receipt closing the start `startLabel` (version 2, or version 3 with no chain), with a claimed finish time;
   *  countersign false leaves it without a countersign (its window then lapses). */
  B.close = (label, startLabel, { finishedAt, v3 = false, countersign = true } = {}) => job(A, 'src', SRC, 'tool', label, finishedAt, v3
    ? { v: 3, start: B.R[startLabel], chain: null, terms: { profile: 'booking/v1', countersign_days: 7, basis: 'measured', goal: NOGOAL } }
    : { v: 2, start: B.R[startLabel] }, { countersign });
  B.reqOf = (label) => L.auditByReceipt.get(B.R[label]) ?? null;
  B.result = (label, res) => B.op('spot_audit_result', { v: 1, request: B.reqOf(label), result: res, at: tick(60) }).entry_hash;
  B.decide = (D, decision, corrected = null) => {
    for (const rv of D.panel) {
      if (D.status === 'resolved') break;
      const k = V.find((x) => x.w.id === rv);
      const rb = { v: 1, dispute: D.hash, round: D.round, reviewer: rv, decision, corrected_outcome: corrected, at: tick(300) };
      B.write('review_decision', rb, [sig(k.w, 'reviewer', 'review_decision', rb)]);
    }
    if (D.status !== 'resolved') throw new Error('dispute not resolved');
  };
  /** A dispute by the source on `target` (a failed audit's result or request, or a receipt), decided by its panel. */
  B.dispute = (target, n, decision, claim = 'audit_result_wrong', corrected = null) => {
    const b = { v: 1, target, by: SRC.id, claim, proposed_outcome: claim === 'outcome_wrong' ? 'blocked' : null, evidence_ref: `sample-ev-${n}`, at: tick(60) };
    const d = B.write('dispute_opened', b, [sig(SRC, 'source', 'dispute_opened', b)]);
    if (decision) B.decide(L.disputes.get(d.entry_hash), decision, corrected);
    return d.entry_hash;
  };
  B.appeal = (d, who, n, decision, opts) => {
    const [k, role] = who === 'source' ? [SRC, 'source'] : [OP, 'operator'];
    const b = { v: 1, dispute: d, by: k.id, evidence_ref: `sample-ap-${n}`, at: tick(60) };
    const e = B.write('appeal', b, [sig(k, role, 'appeal', b)], opts);
    if (decision && !(opts?.force && B.refused)) B.decide(L.disputes.get(d), decision);
    return e;
  };
  return B;
}

const PY_DIR = fileURLToPath(new URL('../../reference/python/', import.meta.url));
const PY = `
import json, sys
sys.dont_write_bytecode = True
sys.path.insert(0, ${JSON.stringify(PY_DIR)})
import scores as C, verify_export as V
es = json.load(open(sys.argv[1]))
b, _ = V.layer2(es)
_, l3 = V.layer3(es)
out = {"l2": sorted({r for r, v in b.rules.items() if v[2] and not v[0].startswith("no rule")}), "l3": l3}
fs = V.FollowUpState()
for e in es:
    fs.apply(e)
out["l3_flagged"] = {h: fs.flagged(r) for h, r in fs.receipts.items()}
out["l3_counted"] = {h: fs.counted(r) for h, r in fs.receipts.items()}
out["l3_start_receipt"] = {h: s["receipt"] for h, s in fs.starts.items()}
try:
    L = C.Ledger(es)
    out.update(flagged={e["entry_hash"]: L.flagged(e) for e in es if e["kind"] == "receipt"},
               probation=L.probation.get("src"), audits=list(L.audits), scorer_refused=None,
               jobs={j["key"]: j["state"] for j in C.Reputation(L).jobs()},
               jobs_contested={j["key"]: j["contested"] for j in C.Reputation(L).jobs()},
               jobs_rated={j["key"]: (j["row"] or {}).get("ratings") is not None for j in C.Reputation(L).jobs()})
except C.S.SchoreError as err:  # the scorer verifies the export first and refuses one that does not verify
    out.update(scorer_refused=str(err))
print(json.dumps(out))
`;
export const pythonAvailable = spawnSync('python3', ['--version']).status === 0;
/** The Python reference on a chain: layer-2 rules that failed, layer-3 problems, the scorer's flags, probation,
 *  audits (or scorer_refused: the scorer's refusal of an export that does not verify). */
export function pythonCheck(entries) {
  const f = join(mkdtempSync(join(tmpdir(), 'schore-spa-')), 'chain.json');
  writeFileSync(f, JSON.stringify(entries));
  const r = spawnSync('python3', ['-I', '-c', PY, f], { encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}
