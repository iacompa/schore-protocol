#!/usr/bin/env node
// Builds vectors/spot-audit-flagged-start.json: a SAMPLE chain for one spot-audit rule (DRAFT, owner decision
// 2026-12-07, "Exclude both ways", spec 12 §4 item 5.4): a job_started recorded while its source was flagged never
// counts, for or against its agent: not while open, not as a lapse (abandoned), not as a corrected lapse, and not
// through a receipt that closes it.
//
// Story (one SAMPLE source with qualification terms; formula v2, so a lapse is an outcome that counts against the
// agent; every receipt in probation is drawn, so each gets its automatic request): K0 starts (control); R1's audit
// fails (the source is flagged); K1, K2, K3 and K5 start while flagged; R2's audit, requested after the failure,
// passes (the flag clears); K1 is closed by a version 2 receipt, whose own audit passes; K4 starts after the flag
// cleared (control). Eight days later K0, K2 and K3 lapse (their 7-day completion window closed); K3's lapse is
// disputed by the source and corrected to completed. K4 and K5 (30-day windows) are still open. Expected: K1, K2, K3
// and K5 never count (not counted); K0 counts as lapsed (terminal); K4 is open.
// Policy case (owner decision 2026-12-07, "leave them too", spec 04 §11 items 3 and 4): P1 and P2 start before the
// failure; P1r closes P1 while flagged (claiming a finish time before the flag); P2r closes P2 after the flag cleared but claims a finish time inside it; neither
// is ever countersigned (their windows lapse). Five control jobs C1-C5 follow the flag. The source's disputes on C1,
// R2, K1r, P1r and P2r are corrected (against the agent), and the agent's dispute of K2's lapse is upheld (against the
// agent). Expected under the SAMPLE policy: one dispute against the agent (C1) of seven jobs, six countersigned and
// none lapsed (R2, K1r, P1r and P2r left out). Without the rule: six disputes, eight countersigned and two lapsed.
// SAMPLE DATA: keys from public labels (tests/helpers/spot-audit-builder.mjs, prefix "spa-scn:"), invented names
// and numbers, formula v2 with SAMPLE settings. Deterministic: same code, same bytes. Usage:
//   node vectors/generate-spot-audit-flagged-start.mjs > vectors/spot-audit-flagged-start.json
import { pathToFileURL } from 'node:url';
import { loadCore } from '../reference/js/replay.mjs';
import { builder, iso, DAY } from '../tests/helpers/spot-audit-builder.mjs';

export const STARTS = ['K0', 'K1', 'K2', 'K3', 'K4', 'K5'];
export const CONTROLS = ['C1', 'C2', 'C3', 'C4', 'C5'];
/** Receipts the source disputes and the panel corrects (against the agent). Only C1 is outside the flagged period. */
export const DISPUTED = ['C1', 'R2', 'K1r', 'P1r', 'P2r'];
/** SAMPLE acceptance policy: all-time window; at most 20% disputes against the agent, at least 85% countersigned. */
export const POLICY = { v: 1, title: 'Sample flagged-source policy (SAMPLE)', probation: null, rules: [{ job_type: 'booking', min_jobs: null, min_completion_pct: null,
  completion_window: 'all', completion_basis: 'rate', max_upheld_dispute_pct: 20, max_lapsed_pct: null, trajectory: 'any', min_countersign_pct: 85,
  min_identity_age_days: null, accept_successors: false, owner_linked: false }] };

export function build(core) {
  const B = builder(core, { probation: 30, rate: 1_000_000, post: 0, formula: 'v2' });
  B.start('K0'); // control: started before the failure; it lapses and counts against the agent
  B.start('P1'); B.start('P2'); // policy case: started before the failure, closed later
  const beforeFlag = B.now();
  B.S('R1'); B.result('R1', 'failed'); // flagged from here
  const inFlag = B.now();
  B.start('K1'); // started while flagged; closed by a receipt after the flag clears
  B.start('K2'); // started while flagged; lapses
  B.start('K3'); // started while flagged; lapses, then the lapse is corrected to completed
  B.start('K5', { completeDays: 30 }); // started while flagged; still open at the end
  // Recorded while flagged; its start and its claimed finish time are before the flag; never countersigned.
  B.close('P1r', 'P1', { finishedAt: beforeFlag, countersign: false });
  B.S('R2'); B.result('R2', 'passed'); // R2's request came after the failure: the flag clears
  B.result('P1r', 'passed');
  // Recorded after the flag cleared, start before it, but its claimed finish time is inside it; never countersigned.
  B.close('P2r', 'P2', { finishedAt: inFlag, countersign: false }); B.result('P2r', 'passed');
  B.close('K1r', 'K1'); B.result('K1r', 'passed'); // K1r is drawn too; its audit passes (no new flag)
  B.start('K4', { completeDays: 30 }); // control: started after the flag cleared; still open at the end
  B.to(iso(Date.parse(B.now()) + 8 * DAY));
  B.settle(B.now()); // the ledger's follow-ups: K0, K2 and K3 lapse; P1r's and P2r's countersign windows lapse
  const L = B.L;
  for (const k of ['K0', 'K2', 'K3']) B.R[`${k}l`] = L.starts.get(B.R[k]).lapse;
  B.dispute(B.R.K3l, 1, 'correct', 'lapse_not_agent_fault', 'completed');
  for (const c of CONTROLS) { B.S(c); B.result(c, 'passed'); }
  for (const [i, k] of DISPUTED.entries()) B.dispute(B.R[k], 10 + i, 'correct', 'outcome_wrong', 'blocked');
  // The agent disputes K2's lapse (its start recorded while flagged); the panel upholds the lapse: against the agent.
  const ad = { v: 1, target: B.R.K2l, by: B.A.w.id, claim: 'lapse_not_agent_fault', proposed_outcome: 'completed', evidence_ref: 'sample-ev-20', at: B.tick(60) };
  B.decide(L.disputes.get(B.write('dispute_opened', ad, [B.sig(B.A.w, 'agent', 'dispute_opened', ad)]).entry_hash), 'uphold');
  const asOf = B.now();
  const check = core.policy.checkAgainstPolicy(L, B.A.w.id, POLICY, asOf);
  const row = (c) => check.full.find((r) => r.criterion === c);
  const job = (k) => L.jobs().find((j) => j.key === B.R[k]);
  return {
    B,
    vector: {
      about: 'SAMPLE chain: a job_started recorded while its source was flagged never counts, for or against its agent: open, lapsed, corrected or closed (spec 12 §4 item 5.4, draft); a flagged-source job is in no acceptance-policy figure (spec 04 §11 items 3 and 4). Built by vectors/generate-spot-audit-flagged-start.mjs.',
      entries: B.entries,
      expected: {
        source: 'src',
        flagged_periods: L.flagPeriods('src').map((p) => ({ from: p.from, to: p.to })),
        jobs: Object.fromEntries(STARTS.map((k) => {
          const j = job(k);
          return [k, { start: B.R[k], start_flagged: L.startInFlaggedPeriod(L.starts.get(B.R[k])), state: j.state, outcome: j.state === 'terminal' ? j.outcome : null,
            receipt: j.receipt ? j.receipt.hash : null, lapse: j.lapse ? j.lapse.hash : null }];
        })),
        policy: { agent: B.A.w.id, as_of: asOf, policy: POLICY,
          // Why each receipt is flagged: its recorded time, its claimed finish time, its start's recorded time.
          disputed_against_agent: { ...Object.fromEntries(DISPUTED.map((k) => { const r = L.receipts.get(B.R[k]), st = L.starts.get(r.body.start);
            return [k, { receipt: B.R[k], flagged: L.receiptInFlaggedPeriod(r), recorded_in_flag: L.sourceFlaggedAt('src', r.recorded_at),
              finished_in_flag: L.sourceFlaggedAt('src', r.body.finished_at), start_in_flag: L.sourceFlaggedAt('src', st.recorded_at), countersigned: !!r.countersign }]; })),
            K2: { lapse: B.R.K2l, flagged: L.startInFlaggedPeriod(L.starts.get(B.R.K2)) } },
          verdict: check.verdict,
          rows: ['max_upheld_dispute_pct', 'min_countersign_pct'].map((c) => { const r = row(c); return { criterion: c, actual: r.actual, pass: r.pass, note: r.note }; }) },
      },
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const core = await loadCore();
  process.stdout.write(JSON.stringify(build(core).vector, null, 1) + '\n');
}
