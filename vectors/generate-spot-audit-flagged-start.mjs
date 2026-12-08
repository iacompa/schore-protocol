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
// SAMPLE DATA: keys from public labels (tests/helpers/spot-audit-builder.mjs, prefix "spa-scn:"), invented names
// and numbers, formula v2 with SAMPLE settings. Deterministic: same code, same bytes. Usage:
//   node vectors/generate-spot-audit-flagged-start.mjs > vectors/spot-audit-flagged-start.json
import { pathToFileURL } from 'node:url';
import { loadCore } from '../reference/js/replay.mjs';
import { builder, iso, DAY } from '../tests/helpers/spot-audit-builder.mjs';

export const STARTS = ['K0', 'K1', 'K2', 'K3', 'K4', 'K5'];

export function build(core) {
  const B = builder(core, { probation: 30, rate: 1_000_000, post: 0, formula: 'v2' });
  B.start('K0'); // control: started before the failure; it lapses and counts against the agent
  B.S('R1'); B.result('R1', 'failed'); // flagged from here
  B.start('K1'); // started while flagged; closed by a receipt after the flag clears
  B.start('K2'); // started while flagged; lapses
  B.start('K3'); // started while flagged; lapses, then the lapse is corrected to completed
  B.start('K5', { completeDays: 30 }); // started while flagged; still open at the end
  B.S('R2'); B.result('R2', 'passed'); // R2's request came after the failure: the flag clears
  B.close('K1r', 'K1'); B.result('K1r', 'passed'); // K1r is drawn too; its audit passes (no new flag)
  B.start('K4', { completeDays: 30 }); // control: started after the flag cleared; still open at the end
  B.to(iso(Date.parse(B.now()) + 8 * DAY));
  B.settle(B.now()); // the ledger's follow-ups: K0, K2 and K3 lapse
  const L = B.L;
  for (const k of ['K0', 'K2', 'K3']) B.R[`${k}l`] = L.starts.get(B.R[k]).lapse;
  B.dispute(B.R.K3l, 1, 'correct', 'lapse_not_agent_fault', 'completed');
  const job = (k) => L.jobs().find((j) => j.key === B.R[k]);
  return {
    B,
    vector: {
      about: 'SAMPLE chain: a job_started recorded while its source was flagged never counts, for or against its agent: open, lapsed, corrected or closed (spec 12 §4 item 5.4, draft). Built by vectors/generate-spot-audit-flagged-start.mjs.',
      entries: B.entries,
      expected: {
        source: 'src',
        flagged_periods: L.flagPeriods('src').map((p) => ({ from: p.from, to: p.to })),
        jobs: Object.fromEntries(STARTS.map((k) => {
          const j = job(k);
          return [k, { start: B.R[k], start_flagged: L.startInFlaggedPeriod(L.starts.get(B.R[k])), state: j.state, outcome: j.state === 'terminal' ? j.outcome : null,
            receipt: j.receipt ? j.receipt.hash : null, lapse: j.lapse ? j.lapse.hash : null }];
        })),
      },
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const core = await loadCore();
  process.stdout.write(JSON.stringify(build(core).vector, null, 1) + '\n');
}
