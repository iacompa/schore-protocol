#!/usr/bin/env node
// Builds vectors/v3-closes-start.json: a SAMPLE chain where version 3 receipts close their job_started entries
// outside any spot-audit flag (spec 02 §9.3; drift row 87, owner decision 2026-12-08). A v2 or v3 receipt with
// `start` closes that start, and the two are one job, keyed by the start; the job's exposure anchor is the start's
// recorded time.
//
// Story (one SAMPLE source with qualification terms and no audits drawn; formula v2): A starts and closes with an
// agreeing countersign; D starts and closes with no countersign, and the agent disputes it (the dispute stays open);
// X starts, then the agent's key is exposed, then X closes (the start was recorded before the exposure, so the job
// still counts; its countersign window then lapses).
// Expected, in the JS core, the recompute tool, the Python scorer and the Python layer-3 follow-up state alike:
// one row per start (no separate receipt rows); A terminal; D terminal and contested; X terminal (anchored at its start).
// SAMPLE DATA: keys from public labels (tests/helpers/spot-audit-builder.mjs, prefix "spa-scn:"), invented names and
// numbers, formula v2 with SAMPLE settings. Deterministic: same code, same bytes. Usage:
//   node vectors/generate-v3-closes-start.mjs > vectors/v3-closes-start.json
import { pathToFileURL } from 'node:url';
import { loadCore } from '../reference/js/replay.mjs';
import { builder, iso, DAY } from '../tests/helpers/spot-audit-builder.mjs';

export const JOBS = ['A', 'D', 'X'];

export function build(core) {
  const B = builder(core, { probation: 0, rate: 0, post: 0, formula: 'v2' });
  B.start('A', { v3: true }); B.close('Ar', 'A', { v3: true });
  B.start('D', { v3: true }); B.close('Dr', 'D', { v3: true, countersign: false });
  const d = { v: 1, target: B.R.Dr, by: B.A.w.id, claim: 'outcome_wrong', proposed_outcome: 'blocked', evidence_ref: 'sample-ev-d', at: B.tick(60) };
  B.R.Dd = B.write('dispute_opened', d, [B.sig(B.A.w, 'agent', 'dispute_opened', d)]).entry_hash; // stays open
  B.start('X', { v3: true });
  B.tick(600);
  B.R.Xe = B.op('exposure', { v: 1, key: B.A.w.id, exposed_at: B.tick(60), evidence_ref: 'sample-exposure' }).entry_hash;
  B.tick(300);
  B.close('Xr', 'X', { v3: true, countersign: false, finishedAt: B.now() }); // finished after the exposure; the start was recorded before
  B.to(iso(Date.parse(B.now()) + 8 * DAY));
  B.settle(B.now()); // X's countersign window lapses
  const L = B.L;
  const job = (k) => L.jobs().find((j) => j.key === B.R[k]);
  return {
    B,
    vector: {
      about: 'SAMPLE chain: version 3 receipts close their job_started entries outside any flag; one job per start, anchored at the start (spec 02 §9.3, spec 04 §1.1; drift row 87). Built by vectors/generate-v3-closes-start.mjs.',
      entries: B.entries,
      expected: {
        job_rows: L.jobs().filter((j) => j.agent === B.A.w.id).length,
        exposed_at: L.identities.get(B.A.w.id).exposedAt ?? null,
        jobs: Object.fromEntries(JOBS.map((k) => {
          const j = job(k);
          return [k, { key: B.R[k], receipt: B.R[`${k}r`], receipt_version: L.receipts.get(B.R[`${k}r`]).body.v, state: j.state, outcome: j.state === 'terminal' ? j.outcome : null,
            contested: j.contested, anchor: L.starts.get(B.R[k]).recorded_at, finished_at: L.receipts.get(B.R[`${k}r`]).body.finished_at }];
        })),
        open_disputes: { D: B.R.Dd },
      },
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const core = await loadCore();
  process.stdout.write(JSON.stringify(build(core).vector, null, 1) + '\n');
}
