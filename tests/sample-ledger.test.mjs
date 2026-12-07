// The sample ledger (SAMPLE DATA) is the offline conformance fixture for scoring:
// spec/08-conformance.md §3. Its expected values were computed by the reference ledger
// implementation; the recompute tool here must reproduce them from the export alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonical } from '../kit/schore.mjs';
import { build } from '../vectors/generate-sample-ledger.mjs';
import * as rc from '../tools/recompute/recompute.mjs';

const text = readFileSync(new URL('../vectors/sample-ledger.ndjson', import.meta.url), 'utf8');
const X = JSON.parse(readFileSync(new URL('../vectors/sample-ledger-expected.json', import.meta.url), 'utf8'));
const entries = rc.parseNdjson(text);

test('the generator is deterministic: it rebuilds the committed file byte for byte', () => {
  const { entries: again } = build();
  const regenerated = again.map((e) => canonical({ seq: e.seq, kind: e.kind, recorded_at: e.recorded_at, body: e.body, signatures: e.signatures, prev_hash: e.prev_hash, entry_hash: e.entry_hash })).join('\n') + '\n';
  assert.equal(regenerated, text);
});

test('every entry kind of spec/02 except the three job lifecycle kinds (job_started, job_lapsed, acceptance_policy, in sample-ledger-v2) appears at least once', () => {
  const kinds = new Set(entries.map((e) => e.kind));
  assert.equal(kinds.size, 24);
  assert.ok(kinds.has('window_extension'));
  assert.ok(kinds.has('countersign_lapsed'));
});

test('the chain verifies: every hash link, signature and signer role; head matches the expected head', () => {
  const { S, problems } = rc.replay(entries);
  assert.deepEqual(problems, []);
  assert.equal(S.head, X.head.head_hash);
  assert.equal(S.seq, X.head.seq);
});

const fields = ['verified_jobs', 'score', 'completion_pct', 'completion_range', 'sources', 'avg_seconds', 'avg_tool_calls', 'avg_tokens', 'tokens_measured_jobs', 'tool_calls_measured_jobs'];
function compare(mine) {
  let checked = 0;
  const bad = [];
  for (const [tool, card] of Object.entries(X.tools)) {
    for (const j of card.jobs) for (const f of fields) {
      checked++;
      const ours = mine.tools[tool]?.[j.job_type]?.[f];
      if (JSON.stringify(ours) !== JSON.stringify(j[f])) bad.push(`${tool}/${j.job_type}.${f}: expected ${JSON.stringify(j[f])}, got ${JSON.stringify(ours)}`);
    }
  }
  for (const [id, a] of Object.entries(X.agents)) for (const f of ['verified_jobs', 'completion_pct', 'completion_range', 'score']) {
    checked++;
    const ours = mine.agents[id]?.[f] ?? null;
    if (JSON.stringify(ours) !== JSON.stringify(a[f])) bad.push(`${id}.${f}: expected ${JSON.stringify(a[f])}, got ${JSON.stringify(ours)}`);
  }
  for (const [id, a] of Object.entries(X.agents)) { checked++; if (mine.agents[id]?.sources !== a.sources.count) bad.push(`${id}.sources`); }
  return { checked, bad };
}

test('recompute reproduces every expected tool and agent number from the export alone', () => {
  const { S } = rc.replay(entries);
  const { checked, bad } = compare(rc.compute(S, X.as_of));
  assert.deepEqual(bad, []);
  assert.ok(checked >= 60, `only ${checked} numbers compared`);
  console.log(`[evidence] recompute matched ${checked}/${checked} expected numbers at as_of ${X.as_of}`);
});

test('negative controls: deliberately wrong formulas do NOT match', () => {
  const { S } = rc.replay(entries);
  const variants = {
    'ignore ratings': (F) => ({ ...F, rating_weight_milli: 0, outcome_weight_milli: 1000 }),
    'swap 700/300 weights': (F) => ({ ...F, rating_weight_milli: 700, outcome_weight_milli: 300 }),
    'no decay': (F) => ({ ...F, decay_table_ppm: F.decay_table_ppm.map(() => 1000000) }),
    'min cohort 30': (F) => ({ ...F, min_cohort: 30 }),
  };
  for (const [name, f] of Object.entries(variants)) {
    const S2 = { ...S, formula: f(S.formula) };
    assert.ok(compare(rc.compute(S2, X.as_of)).bad.length > 0, `${name} should produce mismatches`);
  }
  // A much later as_of moves the scores. (Halving decay is shift-invariant: moving as_of by
  // a year scales every weight by about the same factor, so the one-decimal scores of this
  // sample barely move. Past the end of the decay table every job weighs the same, which
  // changes the mix; 2031 puts every sample job there.)
  assert.ok(compare(rc.compute(S, '2031-03-01T00:00:00Z')).bad.length > 0, 'a different as_of should move scores');
});

test('negative controls: tampering is detected', () => {
  const edited = structuredClone(entries);
  const r = edited.find((e) => e.kind === 'receipt');
  r.body.outcome = r.body.outcome === 'completed' ? 'blocked' : 'completed';
  assert.ok(rc.replay(edited).problems.length > 0, 'edited receipt');
  const dropped = entries.filter((e) => e.seq !== 400);
  assert.ok(rc.replay(dropped).problems.length > 0, 'deleted entry');
  const wrongRole = structuredClone(entries);
  const cs = wrongRole.find((e) => e.kind === 'countersign');
  cs.signatures[0].role = 'reviewer';
  assert.ok(rc.replay(wrongRole).problems.some((p) => p.includes('countersign')), 'wrong role');
});
