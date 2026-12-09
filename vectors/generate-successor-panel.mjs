#!/usr/bin/env node
// Builds vectors/successor-panel.json: a SAMPLE chain where a retired agent's successor is left out of the panel
// drawn for a dispute on its predecessor's job (spec 06 §3 item 1; owner decision 2026-12-09).
//
// Story (one SAMPLE source, no audits; formula v1; six reviewers with two jobs each): the worker finishes a job at
// the source; the worker's recovery key retires it, naming one of the reviewers as its successor (the successor
// co-signs, spec 01 §6); the source disputes the worker's receipt; the ledger draws the panel.
// The successor is chosen as the first reviewer that the public seeded draw WOULD put on the panel if successors were
// not excluded, so the vector fails if any implementation drops the rule.
// Expected, in the JS core, the recompute tool and the Python layer-3 follow-up state alike: the drawn panel; the
// successor is not on it; `panel_without_rule` is the draw over the same identities with the successor kept in.
// SAMPLE DATA: keys from public labels (tests/helpers/spot-audit-builder.mjs, prefix "spa-scn:"), invented names and
// numbers. Deterministic: same code, same bytes. Usage:
//   node vectors/generate-successor-panel.mjs > vectors/successor-panel.json
import { pathToFileURL } from 'node:url';
import { loadCore } from '../reference/js/replay.mjs';
import { builder } from '../tests/helpers/spot-audit-builder.mjs';

/** The chain with reviewer `k` named as the worker's successor. */
export function chainWith(core, k) {
  const B = builder(core, { probation: 0, rate: 0, post: 0 });
  const r = B.S('W');
  const S = B.V[k];
  const rb = { v: 1, retired: B.A.w.id, successor: S.w.id, reason: 'rotated', effective_at: B.tick(60) };
  B.write('retirement', rb, [B.sig(B.A.r, 'recovery', 'retirement', rb), B.sig(S.w, 'successor', 'retirement', rb)]);
  const d = { v: 1, target: r, by: B.SRC.id, claim: 'outcome_wrong', proposed_outcome: 'blocked', evidence_ref: 'sample-ev-successor', at: B.tick(60) };
  B.R.D = B.write('dispute_opened', d, [B.sig(B.SRC, 'source', 'dispute_opened', d)]).entry_hash;
  return { B, S, r };
}

export function build(core) {
  const { drawPanel } = core.automation;
  for (let k = 0; k < 6; k++) {
    const { B, S, r } = chainWith(core, k);
    const D = B.L.disputes.get(B.R.D);
    const elig = B.L.eligibleReviewers({ ...D, priorReviewers: new Set() });
    const withSucc = B.V.map((v) => v.w.id).filter((id) => elig.includes(id) || id === S.w.id);
    const without = drawPanel(D.hash, withSucc, B.L.formula.panel_size);
    if (!without.includes(S.w.id)) continue; // the draw would not pick this successor anyway: no test of the rule
    return {
      B, S,
      vector: {
        about: 'SAMPLE chain: a retired agent\'s successor is never drawn for a dispute on its predecessor\'s job (spec 06 §3 item 1; owner decision 2026-12-09). Built by vectors/generate-successor-panel.mjs.',
        entries: B.entries,
        expected: {
          receipt: r,
          retired: B.A.w.id,
          successor: S.w.id,
          dispute: B.R.D,
          panel: D.panel,
          panel_without_rule: without,
        },
      },
    };
  }
  throw new Error('no reviewer would be drawn: change the story');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const core = await loadCore();
  process.stdout.write(JSON.stringify(build(core).vector, null, 1) + '\n');
}
