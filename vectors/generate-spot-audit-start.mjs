#!/usr/bin/env node
// Builds vectors/spot-audit-start.json: a SAMPLE chain for one spot-audit rule (DRAFT, owner decision 2026-12-07,
// spec 12 §4 item 5.4): for a job with an on-ledger start, the receipt never counts if the start was recorded
// while its source was flagged, whatever finish time it claims. Jobs without a start keep the finish-time rule.
//
// Story (one SAMPLE source with qualification terms; every receipt in probation is drawn, so each gets its
// automatic request): J0 starts; R1's audit fails (the source is flagged); J1 (version 2 start) and J3 (version 2
// start for a version 3 receipt) start while flagged, each claiming a started_at 8 minutes earlier, before the
// failure; R2's audit, requested after the failure, passes (the flag clears). Then J1, J3 and J0 are closed, and
// V1 (no start) is recorded, all claiming to have finished after the flag cleared. Expected: J1r and J3r are
// flagged and never count; J0r and V1 count. R2 (recorded while flagged) does not count.
// SAMPLE DATA: keys from public labels (tests/helpers/spot-audit-builder.mjs, prefix "spa-scn:"), invented names
// and numbers, formula v1 with SAMPLE settings. Deterministic: same code, same bytes. Usage:
//   node vectors/generate-spot-audit-start.mjs > vectors/spot-audit-start.json
import { pathToFileURL } from 'node:url';
import { loadCore } from '../reference/js/replay.mjs';
import { builder } from '../tests/helpers/spot-audit-builder.mjs';

export const LABELS = ['R1', 'R2', 'J1r', 'J3r', 'J0r', 'V1'];

export function build(core) {
  const B = builder(core, { probation: 10, rate: 1_000_000, post: 0 });
  B.start('J0'); // control: started before the failure
  B.S('R1'); B.result('R1', 'failed'); // flagged from here
  B.start('J1'); // started while flagged (its claimed started_at is before the failure)
  B.start('J3', { v3: true }); // started while flagged, for a version 3 receipt
  B.S('R2'); B.result('R2', 'passed'); // R2's request came after the failure: the flag clears
  B.tick(600);
  const after = B.now();
  B.close('J1r', 'J1', { finishedAt: after });
  B.close('J3r', 'J3', { finishedAt: after, v3: true });
  B.close('J0r', 'J0', { finishedAt: after });
  B.S('V1', { finishedAt: after }); // no start: only its claimed finish time is known (a stated limit)
  const L = B.L;
  const rec = (k) => L.receipts.get(B.R[k]);
  return {
    B,
    vector: {
      about: 'SAMPLE chain: a job whose on-ledger start was recorded while its source was flagged never counts, whatever finish time it claims (spec 12 §4 item 5.4, draft). Built by vectors/generate-spot-audit-start.mjs.',
      entries: B.entries,
      expected: {
        source: 'src',
        starts: Object.fromEntries(['J0', 'J1', 'J3'].map((k) => [k, B.R[k]])),
        flagged_periods: L.flagPeriods('src').map((p) => ({ from: p.from, to: p.to })),
        receipts: Object.fromEntries(LABELS.map((k) => [k, { entry: B.R[k], v: rec(k).body.v, flagged: L.receiptInFlaggedPeriod(rec(k)), counted: L.counted(rec(k)), standing: L.standing(rec(k)) }])),
      },
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const core = await loadCore();
  process.stdout.write(JSON.stringify(build(core).vector, null, 1) + '\n');
}
