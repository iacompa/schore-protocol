// Formula v2 write rules and the added SAMPLE cases of vectors/sample-ledger-v2.ndjson: each
// rule is tried against the reference core with valid signatures, next to a twin that differs
// only in the point the rule is about and is accepted (the negative control). Spec 02 §9,
// 04 §1.1, §9, §10, §11; 05 §6.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sign } from 'node:crypto';
import { validate } from '../tools/schema/validate.mjs';

const ts = !!process.features.typescript;
const skip = !ts && 'this Node does not run .ts files (needs 22.18+ or 23.6+)';
const H = ts ? await import('../reference/js/replay.mjs') : null;
const core = ts ? await H.loadCore() : null;
const G = ts ? await import('../vectors/generate-sample-ledger-v2.mjs') : null;
const entries = ts ? H.parseNdjson(readFileSync(new URL('../vectors/sample-ledger-v2.ndjson', import.meta.url), 'utf8')) : [];
const X = JSON.parse(readFileSync(new URL('../vectors/sample-ledger-v2-expected.json', import.meta.url), 'utf8'));
const BASE = 'https://schore.ai';
const AT = '2026-08-30T12:00:00Z';
const id = (n) => G.sampleKey(n + ':working').id;
const sig = (k, role, kind, body) => ({ role, key: k.pub, sig: sign(null, core.crypto.signingMessage(kind, body), k.key).toString('base64url') });
const shift = (t, s) => new Date(Date.parse(t) + s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const state = () => H.replay(core, entries).L;
const src = (kind, b) => [sig(G.sampleKey('source-a'), 'source', kind, b)];
const op = (kind, b) => [sig(G.sampleKey('operator'), 'operator', kind, b)];
const openStart = (L) => L.startOrder.map((h) => L.starts.get(h)).find((s) => !s.receipt && !s.lapse);
const receipt = (st, extra = {}) => ({
  v: 2, start: st.hash, receipt_id: 'sample-v2-rule-receipt', source_id: st.body.source_id, agent: st.body.agent, tool: st.body.tool, tool_version: '1.0', job_type: st.body.job_type,
  outcome: 'completed', duration_sec: 60, tool_calls: 3, tokens: 500, runtime: { software: 'sample-runtime', software_version: null, model: 'sample-model' }, proof: 'sample-v2-rule-proof',
  finished_at: AT, source: 'production', task_id: null, terms: { profile: st.body.terms.profile, countersign_days: st.body.terms.countersign_days }, ...extra,
});

test('under formula v2 a production receipt must close a start (v1 production receipt refused); a v2 receipt is never ledger_test', { skip }, () => {
  const L = state();
  const st = openStart(L);
  const { start: _s, ...v1 } = receipt(st, { v: 1 });
  assert.equal(L.check('receipt', v1, src('receipt', v1), AT), 'under formula v2 a production receipt must close a job_started (receipt v2)');
  const test2 = receipt(st, { source: 'ledger_test', task_id: 'sample-task' });
  assert.equal(L.check('receipt', test2, src('receipt', test2), AT), 'a v2 receipt closes a production job_started; ledger_test receipts are v1');
  const ok = receipt(st);
  assert.equal(L.check('receipt', ok, src('receipt', ok), AT), null);
});

test('a v2 receipt may finish at most 10 minutes after it is recorded', { skip }, () => {
  const L = state();
  const st = openStart(L);
  const late = receipt(st, { finished_at: shift(AT, 601) });
  assert.equal(L.check('receipt', late, src('receipt', late), AT), 'finished_at may be at most 10 minutes after the receipt is recorded');
  const edge = receipt(st, { finished_at: shift(AT, 600) });
  assert.equal(L.check('receipt', edge, src('receipt', edge), AT), null);
});

test('a job_lapsed `at` must be within 10 minutes of when it is recorded', { skip }, () => {
  const L = state();
  const st = openStart(L);
  const at = core.state.jobDeadline(st);
  const b = { v: 1, start: st.hash, agent: st.body.agent, complete_days: st.body.terms.complete_days, at };
  assert.equal(L.check('job_lapsed', b, op('job_lapsed', b), shift(at, 601)), 'lapse `at` must be within 10 minutes of when it is recorded');
  assert.equal(L.check('job_lapsed', b, op('job_lapsed', b), shift(at, 600)), null);
});

test('a formula body version cannot step back from 2 to 1; a later v2 formula is accepted', { skip }, () => {
  const L = state();
  const back = { ...core.formula.formulaV1(AT), version: 3 };
  assert.equal(L.check('formula_version', back, op('formula_version', back), AT), 'formula body version cannot step back');
  const fwd = { ...core.formula.formulaV2(AT), version: 3 };
  assert.equal(L.check('formula_version', fwd, op('formula_version', fwd), AT), null);
});

test('contested work stays counted under formula v2, as recorded; negative control: under formula v1 the same receipts do not count', { skip }, () => {
  const m = X.agents[id('mixer')];
  assert.equal(m.windows.all.contested, 2);
  assert.equal(m.windows.all.started, 30);
  const L = state();
  const contested = L.jobs(id('mixer')).filter((j) => j.contested);
  assert.equal(contested.length, 2);
  for (const j of contested) assert.deepEqual([j.state, j.outcome], ['terminal', j.receipt.body.outcome]);
  // One has a disagreeing countersign, one an open dispute with no result.
  assert.ok(contested.some((j) => j.receipt.countersign?.agree === false));
  assert.ok(contested.some((j) => j.receipt.disputes.length && L.disputes.get(j.receipt.disputes.at(-1)).status !== 'resolved'));
  assert.ok(contested.every((j) => ['contested'].includes(L.standing(j.receipt))));
  const f0 = L.formula;
  try {
    L.formula = core.formula.formulaV1(f0.effective_at);
    assert.ok(contested.every((j) => !L.counted(j.receipt)));
    assert.equal(L.jobs(id('mixer')).filter((j) => j.state === 'terminal').length, 28);
  } finally { L.formula = f0; }
});

test('under formula v2 "counted" includes contested work for reviewer eligibility and the counted-receipt count; negative control: under formula v1 the same two receipts drop out', { skip }, () => {
  const L = state();
  const mixer = id('mixer');
  const contested = L.jobs(mixer).filter((j) => j.contested).map((j) => j.receipt);
  assert.equal(contested.length, 2);
  const type = contested[0].body.job_type;
  const v2Jobs = L.jobsInCategory(mixer, type);
  const v2Counted = L.countedReceipts().length;
  assert.equal(v2Counted, X.stats.counted_receipts);
  // A dispute the mixer is not a party to, with the bar set exactly at the mixer's v2 count.
  const d = [...L.disputes.values()].find((x) => L.disputeTarget(x.target).agent !== mixer && L.disputeTarget(x.target).job_type === type);
  assert.ok(d, 'a dispute of the same job type exists');
  const f0 = L.formula;
  try {
    L.formula = { ...f0, reviewer_min_jobs: v2Jobs };
    assert.ok(L.eligibleReviewers(d).includes(mixer), 'eligible under v2 with its contested work counted');
    L.formula = { ...core.formula.formulaV1(f0.effective_at), reviewer_min_jobs: v2Jobs };
    assert.equal(L.jobsInCategory(mixer, type), v2Jobs - 2);
    assert.equal(L.countedReceipts().length, v2Counted - 2);
    assert.ok(!L.eligibleReviewers(d).includes(mixer), 'not eligible under v1: the two contested receipts do not count');
  } finally { L.formula = f0; }
});

test('exposure is judged at the start: a retired, then exposed key keeps its earlier starts, which lapse after the exposure and still count; negative control: with the exposure moved before those starts, they drop out', { skip }, () => {
  const L = state();
  const ex = id('exposed');
  const I = L.identities.get(ex);
  assert.equal(I.status, 'retired');
  const E = I.exposedAt;
  assert.ok(E);
  const jobs = L.jobs(ex);
  const late = jobs.filter((j) => j.started_at && (j.lapse || j.receipt) && (j.lapse ? j.at : j.receipt.body.finished_at) >= E);
  // Two lapses and one receipt are dated after the exposure; each start was recorded before it.
  assert.equal(late.filter((j) => j.outcome === 'lapsed').length, 2);
  assert.equal(late.filter((j) => j.receipt).length, 1);
  for (const j of late) {
    assert.ok(entries.find((e) => e.entry_hash === j.key).recorded_at < E);
    assert.equal(j.state, 'terminal');
  }
  // The late receipt closed a retired agent's start; a retired key cannot countersign, so its countersign lapsed.
  const lr = late.find((j) => j.receipt).receipt;
  assert.ok(lr.lapsed && !lr.countersign && L.counted(lr));
  const r = X.agents[ex];
  assert.deepEqual([r.windows.all.started, r.windows.all.lapsed_abandoned, r.verified_jobs], [7, 2, 7]);
  // Negative control: an exposure before the three starts excludes exactly those three jobs.
  const first = Math.min(...late.map((j) => Date.parse(entries.find((e) => e.entry_hash === j.key).recorded_at)));
  const E0 = I.exposedAt;
  try {
    I.exposedAt = new Date(first - 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    L.jobsCache = null;
    const after = L.jobs(ex);
    assert.equal(after.filter((j) => j.state === 'terminal').length, 4);
    assert.ok(late.every((j) => after.find((k) => k.key === j.key).state === 'not_counted'));
    assert.ok(!L.counted(lr));
  } finally { I.exposedAt = E0; L.jobsCache = null; }
});

test('a ring hidden by a key rotation is still detected: reciprocity is judged over lineages; negative control: with the rotation link cut, no job is a ring job', { skip }, () => {
  const L = state();
  const [rotor, next, partner] = [id('rotor'), id('rotor-next'), id('partner')];
  // No key pair is reciprocal: the partner works only for the old key, the new key only for the partner.
  assert.ok(L.jobs(partner).every((j) => j.counterparty === rotor));
  assert.ok(L.jobs(next).every((j) => j.counterparty === partner));
  assert.equal(L.jobs(rotor).length, 0);
  assert.equal(L.identities.get(next).predecessor, rotor);
  assert.deepEqual([X.agents[partner].windows.all.ring_jobs, X.agents[next].windows.all.ring_jobs], [6, 6]);
  assert.deepEqual([X.agents[partner].windows.all.effective_jobs, X.agents[next].windows.all.effective_jobs], [1, 1]);
  const N = L.identities.get(next), P0 = N.predecessor;
  try {
    N.predecessor = null;
    L.jobsCache = null;
    const a = core.views.agentRecord(L, partner, X.as_of, BASE), b = core.views.agentRecord(L, next, X.as_of, BASE);
    assert.deepEqual([a.windows.all.ring_jobs, b.windows.all.ring_jobs], [0, 0]);
    assert.deepEqual([a.windows.all.effective_jobs, b.windows.all.effective_jobs], [6, 6]);
  } finally { N.predecessor = P0; L.jobsCache = null; }
});

test('declining trajectory: the decliner\'s recent rate is at least 5 points below its earlier rate, recomputed here from the job rows', { skip }, () => {
  const t = X.agents[id('decliner')].trajectory;
  assert.equal(t.label, 'declining');
  const cut = shift(X.as_of, -90 * 86400);
  const jobs = X.jobs.filter((j) => j.agent === id('decliner') && j.state === 'terminal');
  const recent = jobs.filter((j) => j.at > cut), prior = jobs.filter((j) => j.at <= cut);
  const pc = (xs) => core.formula.pct(xs.filter((j) => j.outcome === 'completed').length, xs.length);
  assert.deepEqual([recent.length, prior.length, pc(recent), pc(prior)], [30, 30, 77, 97]);
  assert.equal(t.delta_points, pc(recent) - pc(prior));
  assert.ok(t.delta_points <= -5);
});

test('an unlinked new identity: labelled new, its lineage is itself, no lineage record, and no age is borrowed', { skip }, () => {
  const n = X.agents[id('newcomer')];
  assert.equal(n.predecessor, null);
  assert.deepEqual(n.tenure.lineage, [id('newcomer')]);
  assert.equal(n.tenure.new_identity, true);
  assert.equal(n.tenure.identity_age_days, n.tenure.lineage_age_days);
  assert.ok(n.tenure.lineage_age_days < n.tenure.new_identity_days);
  assert.deepEqual([n.tenure.lineage_record, n.tenure.lineage_record_reason], [null, null]);
  assert.equal(n.windows.all.completion_pct, null, 'below the minimum cohort: no rate');
});

test('a record mixing ring and non-ring jobs: 10 of 30 are ring jobs, effective_jobs = floor((20·1e6 + 10·250,000) / 1e6) = 22; negative control: with ring weight 1,000,000 the score and points change', { skip }, () => {
  const w = X.agents[id('mixer')].windows.all;
  assert.deepEqual([w.started, w.ring_jobs, w.effective_jobs], [30, 10, 22]);
  assert.equal(Math.floor((20 * 1_000_000 + 10 * 250_000) / 1_000_000), 22);
  const L = state();
  const f0 = L.formula;
  const before = core.views.agentRecord(L, id('mixer'), X.as_of, BASE);
  try {
    L.formula = { ...f0, ring_weight_ppm: 1_000_000 };
    const after = core.views.agentRecord(L, id('mixer'), X.as_of, BASE);
    assert.equal(after.windows.all.effective_jobs, 30);
    assert.ok(after.weighted_points > before.weighted_points);
  } finally { L.formula = f0; }
});

test('a lineage case: under accept_successors the successor is judged on its own and its predecessor\'s jobs with the lineage age; negative control: judged alone it shows only its own jobs', { skip }, () => {
  const s = X.agents[id('successor')], p = X.agents[id('predecessor')];
  assert.deepEqual(s.tenure.lineage, [id('predecessor'), id('successor')]);
  assert.equal(s.tenure.lineage_record.started, s.windows.all.started + p.windows.all.started);
  assert.equal(s.windows.all.started, 25, 'the record itself never merges');
  const pc = X.policy_checks.find((c) => c.agent === id('successor'));
  const row = (c) => pc.full.find((r) => r.criterion === c);
  // 90-day window: 25 own jobs plus the predecessor's 10 recent v2 jobs.
  assert.equal(row('min_jobs').actual, 35);
  assert.equal(row('min_identity_age_days').actual, s.tenure.lineage_age_days);
  const L = state();
  const pol = structuredClone(core.policy.findPolicy(L, id('org'), 'sample-booking-bar').body);
  pol.rules[0].accept_successors = false;
  const alone = core.policy.checkAgainstPolicy(L, id('successor'), pol, X.as_of);
  assert.equal(alone.full.find((r) => r.criterion === 'min_jobs').actual, 25);
  assert.equal(alone.full.find((r) => r.criterion === 'min_identity_age_days').actual, s.tenure.identity_age_days);
});

test('gaps carry pass on every row, the active identity row first, and probation rows when the policy has a probation tier', { skip }, () => {
  for (const g of X.gaps.filter((x) => x.policy !== null)) {
    assert.equal(g.rows[0].criterion, 'active identity');
    assert.ok(g.rows.every((r) => typeof r.pass === 'boolean'));
    assert.ok(Array.isArray(g.probation) && g.probation[0].criterion === 'active identity');
  }
  for (const g of X.gaps.filter((x) => x.policy === null)) assert.equal(g.probation, null);
  // The newcomer is below the minimum cohort: rated gap 20 − 5 = 15 jobs.
  const nc = X.gaps.find((g) => g.agent === id('newcomer'));
  assert.deepEqual(nc.rows.find((r) => r.criterion === 'rated').missing, { amount: 15, unit: 'jobs' });
});

test('schemas: a job_started carries 2 or 3 signatures (the third with role counterparty); every other kind at most 2', () => {
  const ok = JSON.parse(readFileSync(new URL('../spec/examples/reputation/valid/entry-job_started.json', import.meta.url), 'utf8'));
  const third = { role: 'counterparty', key: ok.signatures[1].key, sig: ok.signatures[1].sig };
  assert.deepEqual(validate('entry.schema.json', { ...ok, signatures: [...ok.signatures, third] }), []);
  assert.notDeepEqual(validate('entry.schema.json', { ...ok, signatures: [...ok.signatures, third, third] }), []);
  assert.notDeepEqual(validate('entry.schema.json', { ...ok, signatures: [ok.signatures[0]] }), []);
  const r = JSON.parse(readFileSync(new URL('../spec/examples/reputation/valid/entry-receipt-v2.json', import.meta.url), 'utf8'));
  assert.deepEqual(validate('entry.schema.json', r), []);
  assert.notDeepEqual(validate('entry.schema.json', { ...r, signatures: [...r.signatures, third, third] }), []);
});
