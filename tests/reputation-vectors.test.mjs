// The formula v2 SAMPLE vectors (vectors/sample-ledger-v2.ndjson and its expected file):
// the generator is deterministic, the reference core replays the chain with no problem and
// reproduces the expected file byte for byte, and the story it tells holds, checked against
// numbers written here by hand. Each rule has a negative control that fails without it.
// Spec 02 §9, 04 §1.1, §10, §11; 05 §6–§8; 06 §2.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sign } from 'node:crypto';

const ts = !!process.features.typescript;
const skip = !ts && 'this Node does not run .ts files (needs 22.18+ or 23.6+)';
const H = ts ? await import('../reference/js/replay.mjs') : null;
const core = ts ? await H.loadCore() : null;
const G = ts ? await import('../vectors/generate-sample-ledger-v2.mjs') : null;

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const TEXT = read('vectors/sample-ledger-v2.ndjson');
const RAW = read('vectors/sample-ledger-v2-expected.json');
const X = JSON.parse(RAW);
const BASE = 'https://schore.ai';
const entries = ts ? H.parseNdjson(TEXT) : [];
const replayed = () => H.replay(core, entries);
const id = (n) => G.sampleKey(n + ':working').id;

test('v2 generator is deterministic: it rebuilds the committed file byte for byte', { skip }, () => {
  assert.equal(G.build().entries.map(G.exportLine).join('\n') + '\n', TEXT);
});

test('v2 vectors: every entry passes schema, standing, signatures and hash link; every follow-up is the computed one; none is missing', { skip }, () => {
  const { L, problems } = replayed();
  assert.deepEqual(problems, []);
  assert.equal(L.head.seq, X.head.seq);
  assert.equal(L.head.hash, X.head.head_hash);
  assert.equal(L.formula.v, 2);
  console.log(`[evidence] v2 vectors: ${entries.length} entries replayed with 0 problems; head ${L.head.hash.slice(0, 12)}…`);
});

test('v2 vectors replay to the expected file byte for byte (all sections)', { skip }, () => {
  const { L } = replayed();
  const fig = H.figuresV2(core, L, X.as_of, BASE, X.subjects);
  const { about, as_of, subjects, ...want } = X;
  for (const k of Object.keys(want)) assert.deepEqual(fig[k], want[k], `section ${k}`);
  const { as_of: _a, ...rest } = fig;
  assert.equal(JSON.stringify({ about, as_of, subjects, ...rest }, null, 1) + '\n', RAW);
  console.log(`[evidence] v2 expected file rebuilt exactly: ${RAW.length} characters, ${Object.keys(want).length} sections`);
});

test('every entry kind of the core appears in the v1, v2 or v3 SAMPLE vectors, or the spot-audit SAMPLE vector', { skip }, () => {
  const v1 = H.parseNdjson(read('vectors/sample-ledger.ndjson'));
  const v3 = H.parseNdjson(read('vectors/sample-ledger-v3.ndjson'));
  const sa = JSON.parse(read('vectors/spot-audit.json')).entries; // spot_audit_request, spot_audit_result (spec 12 §4 item 5)
  const kinds = new Set([...v1, ...entries, ...v3, ...sa].map((e) => e.kind));
  assert.deepEqual([...core.schema.KINDS].filter((k) => !kinds.has(k)), []);
  for (const k of ['job_started', 'job_lapsed', 'acceptance_policy']) assert.ok(entries.some((e) => e.kind === k), k);
  assert.ok(entries.some((e) => e.kind === 'receipt' && e.body.v === 2) && entries.some((e) => e.kind === 'receipt' && e.body.v === 1));
  assert.ok(entries.some((e) => e.kind === 'formula_version' && e.body.v === 2) && entries.some((e) => e.kind === 'formula_version' && e.body.v === 1));
});

test('policy checks: full, probation and does_not_meet, as written by hand; the same check twice is byte-identical', { skip }, () => {
  const verdict = Object.fromEntries(X.policy_checks.map((c) => [c.agent, c.verdict]));
  assert.equal(verdict[id('steady')], 'full');
  assert.equal(verdict[id('improver')], 'probation');
  assert.equal(verdict[id('lapser')], 'does_not_meet');
  const pc = X.policy_checks.find((c) => c.agent === id('improver'));
  assert.deepEqual(pc.admits, { tier: 'probation', allowed_profiles: ['booking/v1'], max_countersign_days: 3 });
  assert.equal(pc.policy.version, 2);
  assert.deepEqual(pc.full[0], { job_type: 'all job types', criterion: 'active identity', required: true, actual: true, pass: true, note: 'status: active' });
  // Improver: 53 of 60 completed in the 90-day window = 88%, below the 90% bar.
  const row = pc.full.find((r) => r.criterion === 'min_completion_pct');
  assert.equal(row.actual, 88);
  assert.equal(row.pass, false);
  const { L } = replayed();
  const P = core.policy;
  const e = P.findPolicy(L, X.subjects.policy_checks[0].org, 'sample-booking-bar');
  const a = JSON.stringify(P.checkAgainstPolicy(L, id('improver'), e.body, X.as_of, { published: true, entry: e.entry_hash }));
  const b = JSON.stringify(P.checkAgainstPolicy(L, id('improver'), structuredClone(e.body), X.as_of, { published: true, entry: e.entry_hash }));
  assert.equal(a, b);
  // Negative control: version 1 has no probation tier, so the same agent does not meet it.
  const v1 = P.findPolicy(L, X.subjects.policy_checks[0].org, 'sample-booking-bar', 1);
  assert.equal(P.checkAgainstPolicy(L, id('improver'), v1.body, X.as_of, { published: true, entry: v1.entry_hash }).verdict, 'does_not_meet');
});

test('started means counted: the lapser has 24 started, 20 completed, 2 lapsed (abandoned); negative control: counting finished jobs only gives another rate', { skip }, () => {
  const w = X.agents[id('lapser')].windows.all;
  assert.deepEqual([w.started, w.completed, w.blocked, w.lapsed_abandoned, w.completion_pct, w.lapsed_abandoned_pct], [24, 20, 2, 2, 83, 8]);
  // completed ÷ (started − lapsed) = 20 / 22 = 91%, not 83%.
  assert.notEqual(core.formula.pct(20, 22), w.completion_pct);
});

test('lapse disputes: remove takes the job off the record, correct counts it as completed, uphold keeps it lapsed (abandoned)', { skip }, () => {
  const { L } = replayed();
  const results = [...L.disputes.values()].filter((d) => L.lapses.has(d.target)).map((d) => ({ result: d.result.result, job: L.jobs().find((j) => j.lapse?.hash === d.target) }));
  assert.equal(results.length, 3);
  const by = Object.fromEntries(results.map((r) => [r.result, r.job]));
  assert.deepEqual([by.remove.state, by.remove.outcome], ['not_counted', 'lapsed']);
  assert.deepEqual([by.correct.state, by.correct.outcome], ['terminal', 'completed']);
  assert.deepEqual([by.uphold.state, by.uphold.outcome], ['terminal', 'lapsed']);
  // A corrected lapse has no receipt, so it never enters an average.
  assert.equal(by.correct.receipt, undefined);
  // The one dispute the agent lost counts against it (04 §11 item 4).
  const upheld = X.policy_checks.find((c) => c.agent === id('lapser')).full.find((r) => r.criterion === 'max_upheld_dispute_pct');
  assert.equal(upheld.actual, core.formula.pct(1, 24));
});

test('ring: the ring pair shows 1 counterparty at 100%, the control 30; raw completion equal, effective_jobs and weighted_points lower; negative control: ring weight 1,000,000 makes them equal', { skip }, () => {
  const r1 = X.agents[id('ring-1')], k = X.agents[id('control')];
  assert.deepEqual(r1.windows.all.counterparties, { distinct: 1, top_share_pct: 100, unstated: 0 });
  assert.equal(k.windows.all.counterparties.distinct, 30);
  assert.equal(r1.completion_pct, k.completion_pct);
  assert.deepEqual([r1.windows.all.ring_jobs, r1.windows.all.effective_jobs, k.windows.all.effective_jobs], [30, 7, 30]);
  assert.ok(r1.weighted_points < k.weighted_points);
  const { L } = replayed();
  const f0 = L.formula;
  try {
    L.formula = { ...f0, ring_weight_ppm: 1_000_000 };
    const a = core.views.agentRecord(L, id('ring-1'), X.as_of, BASE), b = core.views.agentRecord(L, id('control'), X.as_of, BASE);
    assert.equal(a.windows.all.effective_jobs, b.windows.all.effective_jobs);
    assert.equal(a.weighted_points, b.weighted_points);
  } finally { L.formula = f0; }
});

test('trajectory: improving and stale, recomputed here from the job rows', { skip }, () => {
  const imp = X.agents[id('improver')].trajectory, vet = X.agents[id('veteran')].trajectory;
  assert.equal(imp.label, 'improving');
  assert.equal(vet.label, 'stale');
  assert.equal(vet.recent.jobs, 0);
  // Independent recompute: split the improver's terminal production jobs at as_of − 90 days.
  const cut = new Date(Date.parse(X.as_of) - 90 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const mine = X.jobs.filter((j) => j.agent === id('improver') && j.state === 'terminal' && j.production);
  const half = (xs) => ({ jobs: xs.length, completion_pct: Math.floor((200 * xs.filter((j) => j.outcome === 'completed').length + xs.length) / (2 * xs.length)) });
  assert.deepEqual(imp.recent, half(mine.filter((j) => j.at > cut)));
  assert.deepEqual(imp.prior, half(mine.filter((j) => j.at <= cut)));
  assert.equal(imp.delta_points, imp.recent.completion_pct - imp.prior.completion_pct);
});

test('tenure: the linked successor keeps lineage age but not the predecessor\'s jobs; negative control: age never adds points', { skip }, () => {
  const s = X.agents[id('successor')];
  assert.deepEqual(s.tenure.lineage, [id('predecessor'), id('successor')]);
  assert.ok(s.tenure.identity_age_days < 90 && s.tenure.lineage_age_days >= 90 && s.tenure.new_identity === false);
  assert.equal(s.verified_jobs, 25);
  assert.equal(s.tenure.lifetime_verified_jobs, 25);
  // Set every enrolled_at to as_of: tenure moves, every other figure stays.
  const { L } = replayed();
  const strip = (r) => { const { tenure, ...rest } = r; return JSON.stringify(rest); };
  const before = Object.keys(X.agents).map((a) => strip(X.agents[a]));
  for (const i of L.identities.values()) i.enrolledAt = X.as_of;
  const after = Object.keys(X.agents).map((a) => core.views.agentRecord(L, a, X.as_of, BASE));
  assert.deepEqual(after.map((r) => strip(JSON.parse(JSON.stringify(r)))).map((s) => s.replace(/"enrolled_at":"[^"]*"/, '')), before.map((s) => s.replace(/"enrolled_at":"[^"]*"/, '')));
  assert.notDeepEqual(after.map((r) => r.tenure.lineage_age_days), Object.values(X.agents).map((r) => r.tenure.lineage_age_days));
});

test('open: the last start has no outcome; it is counted as open and in no rate', { skip }, () => {
  const s = X.agents[id('steady')];
  assert.equal(s.open, 1);
  assert.equal(X.jobs.filter((j) => j.state === 'open').length, 1);
  assert.equal(s.windows.all.started, 110);
});

test('negative controls: a forged lapse, a missing lapse and an edited start are all caught on replay', { skip }, () => {
  const lapse = entries.find((e) => e.kind === 'job_lapsed');
  // Removing the lapse: the next entry no longer links, and the lapse is reported missing.
  const removed = entries.filter((e) => e !== lapse).map((e, i) => ({ ...e }));
  assert.ok(H.replay(core, removed).problems.some((p) => /missing follow-up job_lapsed/.test(p)));
  // A lapse naming another agent is refused even when re-hashed.
  const forged = structuredClone(entries);
  const f = forged.find((e) => e.seq === lapse.seq);
  f.body.agent = id('steady');
  assert.ok(H.replay(core, forged).problems.some((p) => p.startsWith(`seq ${lapse.seq} `) && /start's agent/.test(p)));
  // An edited start breaks its hash and both signatures.
  const st = entries.find((e) => e.kind === 'job_started' && e.body.counterparty.startsWith('cp_'));
  const edited = structuredClone(entries);
  edited.find((e) => e.seq === st.seq).body.counterparty = 'cp_' + 'a'.repeat(26);
  const p = H.replay(core, edited).problems;
  assert.ok(p.some((x) => x.startsWith(`seq ${st.seq} `) && /entry_hash/.test(x)));
  assert.ok(p.some((x) => x.startsWith(`seq ${st.seq} `) && /signature does not verify/.test(x)));
});

test('formula v1 SAMPLE vectors: every v2-only figure is null with the reason "needs formula v2"', { skip }, () => {
  const X1 = JSON.parse(read('vectors/sample-ledger-expected.json'));
  assert.equal(X1.formula_version, 1);
  for (const a of Object.values(X1.agents)) {
    assert.equal(a.windows, null);
    assert.equal(a.trajectory, null);
    assert.deepEqual(a.unavailable, { windows: 'needs formula v2', trajectory: 'needs formula v2' });
    for (const t of a.by_type) assert.deepEqual([t.lapsed_abandoned, t.windows, t.trajectory], [null, null, null]);
    assert.ok(a.tenure && typeof a.tenure.identity_age_days === 'number', 'tenure needs no formula');
  }
  for (const c of Object.values(X1.tools)) for (const j of c.jobs) assert.deepEqual([j.lapsed_abandoned, j.lapsed_abandoned_pct, j.windows], [null, null, null]);
});

test('gaps: every number equals a value computed here by hand with exact fractions (04 §11, 05 §8)', { skip }, () => {
  // The first gaps entry of an agent is against the policy; the no-policy entries come last.
  const rows = (who, policy = true) => X.gaps.find((g) => g.agent === id(who) && (g.policy !== null) === policy).rows;
  const row = (who, c) => rows(who).find((r) => r.criterion === c);
  // Improver, 90-day window: 53 completed of 60, bar 90: k = ceil((90·60 − 100·53) / 10) = 10.
  assert.deepEqual(row('improver', 'min_completion_pct').missing, { amount: 10, unit: 'completed jobs' });
  // Lapser: 20 completed of 24, bar 90: ceil((2160 − 2000) / 10) = 16. 2 lapsed (abandoned) of 24, max 5: ceil((200 − 120) / 5) = 16.
  assert.deepEqual(row('lapser', 'min_completion_pct').missing, { amount: 16, unit: 'completed jobs' });
  assert.deepEqual(row('lapser', 'max_lapsed_pct').missing, { amount: 16, unit: 'jobs without a lapse' });
  assert.equal(row('lapser', 'max_lapsed_pct').actual, 8);
  // Successor, no policy: 25 booking jobs, early_below 100: 75 more to be established; it is rated (min_cohort 20).
  assert.deepEqual(rows('successor', false).map((r) => [r.criterion, r.missing, r.pass]), [['established', { amount: 75, unit: 'jobs' }, false]]);
  // The worked examples of 05 §8, and the exact-fraction negative control: at k = 71 the rounded
  // rate already reads 90 (pct(171, 191) = 90) but 100·171 < 90·191, so the gap is 80, not 71.
  const P = core.policy;
  assert.equal(P.completionGapK(100, 120, 90, 'rate'), 80);
  assert.equal(core.formula.pct(171, 191), 90);
  assert.ok(100 * 171 < 90 * 191);
  assert.equal(P.lapseGapK(10, 50, 5), 150);
  assert.equal(P.completionGapK(7, 10, 100, 'rate'), null);
  assert.equal(P.lapseGapK(2, 10, 0), null);
});

test('open counts production jobs only and excludes a start recorded at or after its key\'s exposure (04 §1.1 items 3 and 7); an exposure dated after the start leaves it open (exposure is judged at the start)', { skip }, () => {
  const { L } = replayed();
  const steady = id('steady');
  const openRows = () => L.jobs(steady).filter((j) => j.production && j.state === 'open');
  const pending = L.jobs(steady).find((j) => j.state === 'open');
  assert.ok(pending && !pending.receipt, 'the steady agent has one open start');
  const startAt = entries.find((e) => e.entry_hash === pending.key).recorded_at;
  // Before any exposure the start is open, on the record and on its tool card.
  assert.equal(openRows().length, 1);
  assert.equal(core.views.agentRecord(L, steady, X.as_of, BASE).open, 1);
  const cardBefore = core.views.toolCard(L, pending.tool, X.as_of).open;
  assert.ok(cardBefore >= 1);
  // Every row counted in `open` is production: a Ledger Test job is never in it.
  assert.ok(L.jobs().filter((j) => j.state === 'open').every((j) => j.production));
  // Expose the steady agent's key with valid operator-signed entries, both recorded after the start.
  const opKey = G.sampleKey('operator');
  const expose = (exposed_at, recorded_at) => {
    const body = { v: 1, key: steady, exposed_at, evidence_ref: 'sample-v2-exposure-evidence' };
    const sigs = [{ role: 'operator', key: opKey.pub, sig: sign(null, core.crypto.signingMessage('exposure', body), opKey.key).toString('base64url') }];
    assert.equal(L.check('exposure', body, sigs, recorded_at), null);
    const env = { seq: L.head.seq + 1, kind: 'exposure', recorded_at, body, signatures: sigs };
    L.apply({ ...env, prev_hash: L.head.hash, entry_hash: core.crypto.entryHash(L.head.hash, env) });
  };
  // 1. Exposed after the start was recorded: the agent signed the start while the key was its own, so it stays open.
  expose('2026-08-31T00:00:00Z', '2026-08-31T00:00:00Z');
  assert.ok('2026-08-31T00:00:00Z' > startAt);
  assert.equal(L.jobs().find((j) => j.key === pending.key).state, 'open');
  assert.equal(openRows().length, 1);
  assert.equal(core.views.toolCard(L, pending.tool, X.as_of).open, cardBefore);
  // 2. A later exposure entry dates the exposure before the start (the earliest exposed_at counts): the start is
  //    excluded, it is not counted and not open, on the record and on the tool card.
  const before = new Date(Date.parse(startAt) - 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  expose(before, '2026-08-31T00:05:00Z');
  assert.equal(L.jobs().find((j) => j.key === pending.key).state, 'not_counted');
  assert.equal(openRows().length, 0);
  assert.equal(core.views.agentRecord(L, steady, X.as_of, BASE).open, 0);
  assert.equal(core.views.toolCard(L, pending.tool, X.as_of).open, cardBefore - 1);
});
