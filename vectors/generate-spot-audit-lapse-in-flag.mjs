#!/usr/bin/env node
// Builds vectors/spot-audit-lapse-in-flag.json: a SAMPLE chain for two spot-audit details (DRAFT, owner decisions
// 2026-12-07, spec 12 §4 item 5.4 and spec 04 §1.1 item 3):
// 1. A job whose start was recorded before the failure and that lapses while its source is flagged counts as lapsed,
//    as usual: the start was recorded in good standing, and the lapse is the ledger's own follow-up.
// 2. A job that is not counted because of its source's flag has contested: false, whatever disputes are open on it;
//    a counted job with an open dispute is contested (control).
//
// Story (one SAMPLE source with qualification terms; formula v2; every receipt in probation is drawn): L0 starts
// (before the failure); R1's audit fails (the source is flagged); K2 starts while flagged; F1 is recorded while
// flagged. Eight days later, still flagged, L0 and K2 lapse. The agent disputes K2's lapse and the source disputes F1;
// both disputes stay open. F1's own audit then passes (requested after the failure): the flag clears. C1 is recorded
// after that and the source disputes it; that dispute stays open too.
// Expected: L0 terminal, lapsed, not contested; K2 and F1 not counted, not contested; C1 terminal, contested.
// SAMPLE DATA: keys from public labels (tests/helpers/spot-audit-builder.mjs, prefix "spa-scn:"), invented names
// and numbers, formula v2 with SAMPLE settings. Deterministic: same code, same bytes. Usage:
//   node vectors/generate-spot-audit-lapse-in-flag.mjs > vectors/spot-audit-lapse-in-flag.json
import { pathToFileURL } from 'node:url';
import { loadCore } from '../reference/js/replay.mjs';
import { builder, iso, DAY } from '../tests/helpers/spot-audit-builder.mjs';

export const JOBS = ['L0', 'K2', 'F1', 'C1'];

export function build(core) {
  const B = builder(core, { probation: 30, rate: 1_000_000, post: 0, formula: 'v2' });
  B.start('L0'); // started before the failure; lapses while flagged
  B.S('R1'); B.result('R1', 'failed'); // flagged from here
  B.start('K2'); // started while flagged; lapses
  B.S('F1'); // recorded while flagged (its own start too)
  B.to(iso(Date.parse(B.now()) + 8 * DAY));
  B.settle(B.now()); // still flagged: L0 and K2 lapse
  const L = B.L;
  for (const k of ['L0', 'K2']) B.R[`${k}l`] = L.starts.get(B.R[k]).lapse;
  const ad = { v: 1, target: B.R.K2l, by: B.A.w.id, claim: 'lapse_not_agent_fault', proposed_outcome: 'completed', evidence_ref: 'sample-ev-1', at: B.tick(60) };
  B.R.K2d = B.write('dispute_opened', ad, [B.sig(B.A.w, 'agent', 'dispute_opened', ad)]).entry_hash; // stays open
  B.R.F1d = B.dispute(B.R.F1, 2, null, 'outcome_wrong'); // stays open
  B.result('F1', 'passed'); // F1's request came after the failure: the flag clears
  B.tick(3600); // C1 starts, finishes and is recorded well after the flag cleared
  B.S('C1'); B.result('C1', 'passed'); // control: recorded after the flag cleared
  B.R.C1d = B.dispute(B.R.C1, 3, null, 'outcome_wrong'); // stays open
  const key = (k) => (k === 'L0' || k === 'K2' ? B.R[k] : L.receipts.get(B.R[k]).body.start);
  const job = (k) => L.jobs().find((j) => j.key === key(k));
  const [p] = L.flagPeriods('src');
  const inFlag = (t) => p.from <= t && (p.to === null || t < p.to);
  const rec = (h) => B.entries.find((e) => e.entry_hash === h).recorded_at;
  return {
    B,
    vector: {
      about: 'SAMPLE chain: a job started before its source was flagged that lapses while flagged counts as lapsed; a job not counted because of the flag is never contested, whatever disputes are open on it (spec 12 §4 item 5.4, spec 04 §1.1 item 3, draft). Built by vectors/generate-spot-audit-lapse-in-flag.mjs.',
      entries: B.entries,
      expected: {
        source: 'src',
        flagged_periods: L.flagPeriods('src').map((x) => ({ from: x.from, to: x.to })),
        jobs: Object.fromEntries(JOBS.map((k) => {
          const j = job(k);
          return [k, { key: key(k), state: j.state, outcome: j.state === 'terminal' ? j.outcome : null, contested: j.contested,
            start_in_flag: inFlag(L.starts.get(key(k)).recorded_at),
            lapse_in_flag: j.lapse ? { at: inFlag(j.lapse.at), recorded_at: inFlag(rec(j.lapse.hash)) } : null }];
        })),
        open_disputes: { K2: B.R.K2d, F1: B.R.F1d, C1: B.R.C1d },
      },
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const core = await loadCore();
  process.stdout.write(JSON.stringify(build(core).vector, null, 1) + '\n');
}
