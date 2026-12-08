// tool_calls null = "not reported" by the source system (DRAFT, owner decision 2026-12-07; spec 02 §3, 04 §3).
// vectors/tool-calls-null.json is a SAMPLE chain whose receipts include tool_calls null. Checks:
// the generator rebuilds it byte for byte; every entry passes the JSON schema and the core; the hand-computed
// figures hold (an average over the receipts that report tool calls, with the count shown); the recompute tool
// agrees from the export alone. Negative controls: the schema still refuses a negative, fractional, too large
// or string tool_calls, and a receipt without the field.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from '../tools/schema/validate.mjs';
import * as rc from '../tools/recompute/recompute.mjs';

const ts = !!process.features.typescript;
const skip = !ts && 'this Node does not run .ts files (needs 22.18+ or 23.6+)';
const H = ts ? await import('../reference/js/replay.mjs') : null;
const core = ts ? await H.loadCore() : null;
const G = ts ? await import('../vectors/generate-tool-calls-null.mjs') : null;
const TEXT = readFileSync(new URL('../vectors/tool-calls-null.json', import.meta.url), 'utf8');
const X = JSON.parse(TEXT);
const row = (job) => X.expected.jobs.find((j) => j.job_type === job);

test('the generator rebuilds vectors/tool-calls-null.json byte for byte', { skip }, () => {
  assert.equal(JSON.stringify(G.build(), null, 1) + '\n', TEXT);
});

test('every entry passes entry.schema.json and the reference core (schema, signatures, hash links)', { skip }, () => {
  for (const e of X.entries) assert.deepEqual(validate('entry.schema.json', e), [], `seq ${e.seq}`);
  const { problems } = H.replay(core, X.entries);
  assert.deepEqual(problems, []);
  const nulls = X.entries.filter((e) => e.kind === 'receipt' && e.body.tool_calls === null).length;
  assert.equal(nulls, 13); // 2 booking + 6 follow_up + 4 contract + 1 support
});

test('hand-computed figures: the average uses only receipts that report tool calls, and the count is shown', () => {
  // booking: reported 3,4,5,6,7 (completed) + 8,9 (partial) + 10,11,12 (blocked) = 75 over 10; two completed are null
  assert.deepEqual([row('booking').avg_tool_calls, row('booking').tool_calls_measured_jobs, row('booking').verified_jobs], ['7.5', 10, 12]);
  // follow_up: none reported -> no average, count 0, but the job type is still rated on its outcomes
  assert.deepEqual([row('follow_up').avg_tool_calls, row('follow_up').tool_calls_measured_jobs, row('follow_up').rated], [null, 0, true]);
  // payment (control, all reported): the plain average as before, 28 / 6 = 4.67 -> "4.7"
  assert.deepEqual([row('payment').avg_tool_calls, row('payment').tool_calls_measured_jobs], ['4.7', 6]);
  const p = Object.fromEntries(X.expected.patterns.map((x) => [x.job_type, x]));
  assert.deepEqual([p.booking.tool_calls_completed, p.booking.tool_calls_not_completed], ['5.0', '10.0']); // 25/5, 50/5
  assert.equal(p.follow_up.tool_calls_completed, null);
  // the count of reporting jobs sits beside each average: booking 5 of 7 completed (two null), 5 of 5 not completed
  assert.deepEqual([p.booking.tool_calls_completed_jobs, p.booking.tool_calls_not_completed_jobs], [5, 5]);
  assert.deepEqual([p.follow_up.tool_calls_completed_jobs, p.payment.tool_calls_completed_jobs, p.payment.tool_calls_not_completed_jobs], [0, 6, 0]);
  // contract: 6 not completed, but only 2 report tool calls -> no not-completed average (needs 5 reporting)
  assert.deepEqual([row('contract').avg_tool_calls, row('contract').tool_calls_measured_jobs], ['3.6', 7]); // 25 / 7
  assert.deepEqual([p.contract.tool_calls_completed, p.contract.tool_calls_completed_jobs, p.contract.tool_calls_not_completed, p.contract.tool_calls_not_completed_jobs], ['2.8', 5, null, 2]);
  // support: the boundary, exactly 4 reporting not-completed receipts -> still null (count 4)
  assert.deepEqual([p.support.tool_calls_completed, p.support.tool_calls_not_completed, p.support.tool_calls_not_completed_jobs], ['3.0', null, 4]);
});

test('the reference core reproduces the expected figures from the chain', { skip }, () => {
  const { L } = H.replay(core, X.entries);
  assert.deepEqual(core.views.toolCard(L, X.expected.tool, X.as_of).jobs, X.expected.jobs);
  assert.deepEqual(core.views.forensics(L, {}, X.as_of).patterns, X.expected.patterns);
});

test('recompute agrees from the export alone', () => {
  const { S } = rc.replay(X.entries);
  const out = rc.compute(S, X.as_of).tools[X.expected.tool];
  for (const j of X.expected.jobs)
    for (const f of ['verified_jobs', 'avg_tool_calls', 'tool_calls_measured_jobs', 'avg_tokens', 'tokens_measured_jobs', 'avg_seconds', 'completion_pct', 'score'])
      assert.deepEqual(out[j.job_type][f], j[f], `${j.job_type}.${f}`);
});

test('NEGATIVE: the schema still refuses a tool_calls that is not null and not an integer 0-100000, or a missing one', () => {
  const r = X.entries.find((e) => e.kind === 'receipt' && e.body.tool_calls === null).body;
  assert.deepEqual(validate('body/receipt.schema.json', r), []);
  assert.deepEqual(validate('body/receipt.schema.json', { ...r, tool_calls: 7 }), []);
  for (const bad of [-1, 1.5, 100001, '7']) assert.notDeepEqual(validate('body/receipt.schema.json', { ...r, tool_calls: bad }), [], String(bad));
  const { tool_calls, ...missing } = r;
  assert.notDeepEqual(validate('body/receipt.schema.json', missing), []);
});
