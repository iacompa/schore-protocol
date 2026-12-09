// Spot-audit scenarios (DRAFT, owner decisions 2026-12-07; spec 12 §4 item 5), each run through all three
// implementations: the JS reference core (replay), the recompute tool, and the Python reference (layer 2,
// layer 3, the scorer). SAMPLE chains built by tests/helpers/spot-audit-builder.mjs. Each scenario comes from an
// independent review of the second round; each test fails when its rule is broken in any implementation.
//   1  one appeal, of a decided dispute, then final: an early or a second appeal is refused everywhere
//   2  a drawn receipt left without its request stays a visible skipped audit after the failure behind its
//      probation is voided; every missing request is reported, not only the first
//   3  a source registered with the operator's key appeals as the source, as the core reads it
//   4  the operator may appeal only a spot-audit dispute (recompute and Python, not only the core)
//   5  a receipt recorded before approved_at is inside the first probation (the probation rate applies)
//   6  a job whose on-ledger start was recorded while flagged never counts, whatever finish time it claims
//   7  a start recorded while flagged never counts for or against the agent: open, lapsed, corrected or closed
//   7b a flagged-source job is in no acceptance-policy figure (disputes, countersigns)
//   8  a pre-flag start that lapses while flagged counts as lapsed; a flag-excluded job is never contested
//   8b a job not counted because of a key exposure or a resolved remove is never contested; a receipt disputed
//      before any countersign is terminal and contested (drift row 92)
//   8c a Ledger Test receipt's job is never terminal and never open, in all three (drift row 94)
//   9  a version 3 receipt closes its start: one job keyed by the start, anchored at the start (drift row 87)
import { test } from 'node:test';
import { sign } from 'node:crypto';
import { sampleKey as sampleKeyV1 } from '../vectors/generate-sample-ledger.mjs';
import assert from 'node:assert/strict';
import * as rc from '../tools/recompute/recompute.mjs';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { builder, pythonCheck, pythonAvailable, iso, DAY } from './helpers/spot-audit-builder.mjs';

const ts = !!process.features.typescript;
const skip = !ts && 'this Node does not run .ts files (needs 22.18+ or 23.6+)';
const H = ts ? await import('../reference/js/replay.mjs') : null;
const core = ts ? await H.loadCore() : null;
const G6 = ts ? await import('../vectors/generate-spot-audit-start.mjs') : null;
const G7 = ts ? await import('../vectors/generate-spot-audit-flagged-start.mjs') : null;
const G8 = ts ? await import('../vectors/generate-spot-audit-lapse-in-flag.mjs') : null;
const G9 = ts ? await import('../vectors/generate-v3-closes-start.mjs') : null;
const G10 = ts ? await import('../vectors/generate-successor-panel.mjs') : null;
const G11 = ts ? await import('../vectors/generate-successor-claim-panel.mjs') : null;
const pySkip = skip || (!pythonAvailable && 'python3 not available');
const all = (entries) => ({ js: H.replay(core, entries).problems, rc: rc.replay(entries).problems, py: pySkip ? null : pythonCheck(entries) });
const MISSING_REQ = /missing follow-up spot_audit_request/;

/** A failed audit on R1, disputed by the source and upheld; then appeals by `first`, upheld, and a second by `second`. */
function twoAppeals(first, second) {
  const B = builder(core);
  B.S('R1');
  B.result('R1', 'failed');
  const d = B.dispute(B.L.audits.get(B.reqOf('R1')).result.hash, 1, 'uphold');
  B.appeal(d, first, 1, 'uphold');
  const clean = [...B.entries];
  B.appeal(d, second, 2, null, { force: true });
  return { B, clean, refused: B.refused };
}

test('1 one appeal, then final: a second appeal is refused by the core, recompute and Python (layers 2 and 3); control: the first is accepted', { skip: pySkip }, () => {
  for (const [first, second] of [['source', 'source'], ['operator', 'source'], ['source', 'operator']]) {
    const { B, clean, refused } = twoAppeals(first, second);
    const ok = all(clean);
    assert.deepEqual([ok.js, ok.rc, ok.py.l2, ok.py.l3], [[], [], [], []], `control ${first}`);
    assert.equal(refused, 'a dispute can be appealed once', `${first} then ${second}`);
    const r = all(B.entries);
    const seq = B.entries.at(-1).seq;
    assert.ok(r.js.some((p) => p.startsWith(`seq ${seq} (appeal): a dispute can be appealed once`)), r.js.join('\n'));
    assert.ok(r.rc.some((p) => p.startsWith(`seq ${seq} (appeal): a dispute can be appealed once`)), r.rc.join('\n'));
    assert.deepEqual(r.py.l2, ['appeal: of a resolved dispute, once; then the decision is final'], `${first} then ${second}`);
    assert.deepEqual(r.py.l3, [], 'layer 3 folds only an appeal the ledger accepts: no round-3 panel is expected');
  }
});

test('1 an appeal before the panel decides is refused everywhere; layer 3 does not fold it (no new panel is expected)', { skip: pySkip }, () => {
  const B = builder(core);
  B.S('R1');
  B.result('R1', 'failed');
  const d = B.dispute(B.L.audits.get(B.reqOf('R1')).result.hash, 1, null); // its panel is drawn, nothing decided
  assert.equal(B.L.disputes.get(d).status, 'in_review');
  B.appeal(d, 'source', 1, null, { force: true });
  assert.equal(B.refused, 'only a resolved dispute can be appealed');
  B.decide(B.L.disputes.get(d), 'uphold'); // round 1 goes on as if the appeal were not there
  const r = all(B.entries);
  const seq = B.entries.find((e) => e.kind === 'appeal').seq;
  assert.equal(r.js[0], `seq ${seq} (appeal): only a resolved dispute can be appealed`); // then the replay's seq note on the next entry
  assert.deepEqual(r.rc, [`seq ${seq} (appeal): only a resolved dispute can be appealed`]);
  assert.deepEqual(r.py.l2, ['appeal: of a resolved dispute, once; then the decision is final']);
  assert.deepEqual(r.py.l3, []);
});

test('2 a skipped audit stays visible after its probation\'s failure is voided; every missing request is reported, everywhere', { skip: pySkip }, () => {
  const B = builder(core, { probation: 3, rate: 1_000_000, post: 0 });
  const T0 = Date.parse(B.now());
  B.to(iso(T0 + 2 * DAY)); B.S('R1'); const f1 = B.result('R1', 'failed'); // F1: probation again for 3 days
  B.to(iso(T0 + 4 * DAY)); // after the first probation, inside F1's
  B.S('R2', { skip: true }); B.S('R3', { skip: true }); B.S('R4', { skip: true }); // drawn; requests left out
  const skippedNow = () => core.views.spotAudits(B.L, 'src', B.now()).skipped;
  assert.deepEqual(skippedNow(), [B.R.R2, B.R.R3, B.R.R4]); // control: drawn under F1's probation
  B.dispute(f1, 1, 'remove'); // F1 voided: judged now, R2..R4 would not be drawn
  assert.equal(B.L.auditRatePpm('src', B.L.receipts.get(B.R.R2).recorded_at), 0); // the precondition, checked
  assert.deepEqual(skippedNow(), [B.R.R2, B.R.R3, B.R.R4], 'a later void does not hide a skipped audit');
  const r = all(B.entries);
  for (const [name, ps] of [['js', r.js], ['rc', r.rc], ['py', r.py.l3]]) {
    assert.equal(ps.filter((p) => MISSING_REQ.test(p)).length, 3, `${name}: ${ps.join('\n')}`);
    for (const k of ['R2', 'R3', 'R4']) assert.ok(ps.some((p) => p.includes(B.R[k])), `${name} names ${k}`);
  }
});

test('3 a source registered with the operator\'s key appeals as the source (audit and receipt disputes): accepted everywhere', { skip: pySkip }, () => {
  const A = builder(core, { srcIsOp: true });
  A.S('R1'); A.result('R1', 'failed');
  const da = A.dispute(A.L.audits.get(A.reqOf('R1')).result.hash, 1, 'uphold');
  A.appeal(da, 'source', 1, 'uphold');
  const B = builder(core, { srcIsOp: true, rate: 0 });
  B.S('R1');
  const db = B.dispute(B.R.R1, 1, 'uphold', 'outcome_wrong');
  B.appeal(db, 'source', 1, 'uphold');
  for (const X of [A, B]) {
    assert.equal(X.SRC, X.OP);
    const r = all(X.entries);
    assert.deepEqual([r.js, r.rc, r.py.l2, r.py.l3], [[], [], [], []]);
  }
});

test('4 the operator appealing a receipt dispute is refused by the core, recompute and Python', { skip: pySkip }, () => {
  const B = builder(core, { rate: 0 });
  B.S('R1');
  const d = B.dispute(B.R.R1, 1, 'uphold', 'outcome_wrong');
  B.appeal(d, 'operator', 1, null, { force: true });
  assert.match(B.refused, /may appeal/);
  const r = all(B.entries);
  const seq = B.entries.at(-1).seq;
  assert.ok(r.js.some((p) => p.startsWith(`seq ${seq} (appeal)`)), r.js.join('\n'));
  assert.ok(r.rc.some((p) => p === `seq ${seq} (appeal): the operator may appeal only a spot-audit dispute`), r.rc.join('\n'));
  assert.ok(r.py.l2.includes('appeal: signed by the receipt\'s agent or its source'), r.py.l2.join('\n'));
});

test('5 a receipt recorded before approved_at is in the first probation: drawn at the probation rate, the same in all three', { skip: pySkip }, () => {
  const B = builder(core, { approvedOffsetSec: 5 * 86_400, probation: 10, rate: 1_000_000, post: 0 });
  B.S('R1');
  const reg = B.entries.find((e) => e.kind === 'source_registered' && e.body.source_id === 'src');
  assert.ok(B.L.receipts.get(B.R.R1).recorded_at < reg.body.approved_at); // the precondition, checked
  assert.ok(B.reqOf('R1'), 'R1 is drawn and requested');
  const r = all(B.entries);
  assert.deepEqual([r.js, r.rc, r.py.l2, r.py.l3], [[], [], [], []]);
  const first = [reg.recorded_at, iso(Date.parse(reg.body.approved_at) + 10 * DAY)];
  assert.deepEqual(B.L.probationPeriods('src').map((p) => [p.from, p.to])[0], first);
  assert.deepEqual(rc.probationPeriods(rc.replay(B.entries).S, 'src').map((p) => [p.from, p.to])[0], first);
  assert.deepEqual(r.py.probation[0], first);
  assert.ok(r.py.audits.includes(B.reqOf('R1')), 'the Python scorer folds R1\'s request');
});

test('6 a job whose on-ledger start was recorded while flagged never counts, whatever finish time it claims; the same in all three', { skip: pySkip }, () => {
  // The chain is vectors/spot-audit-start.json (rebuilt here byte for byte), so other implementations get it too.
  const { B, vector } = G6.build(core);
  assert.equal(JSON.stringify(vector, null, 1) + '\n', readFileSync(new URL('../vectors/spot-audit-start.json', import.meta.url), 'utf8'));
  const [p] = B.L.flagPeriods('src');
  const st = (k) => B.L.starts.get(B.R[k]).recorded_at, rec = (k) => B.L.receipts.get(B.R[k]);
  // The preconditions, checked: J1 and J3 started inside the flagged period by the ledger's clock, but their own
  // claims (started_at) fall before the failure; J0 started before it; every receipt and claimed finish after it.
  for (const k of ['J1', 'J3']) assert.ok(p.from <= st(k) && st(k) < p.to && B.L.starts.get(B.R[k]).body.started_at < p.from, k);
  assert.ok(st('J0') < p.from);
  for (const k of ['J1r', 'J3r', 'J0r', 'V1']) assert.ok(rec(k).recorded_at >= p.to && rec(k).body.finished_at >= p.to, k);
  assert.deepEqual([rec('J1r').body.v, rec('J3r').body.v], [2, 3]);
  const want = { J1r: true, J3r: true, J0r: false, V1: false }; // flagged?
  const r = all(B.entries);
  assert.deepEqual([r.js, r.rc, r.py.l2, r.py.l3], [[], [], [], []]);
  const S = rc.replay(B.entries).S;
  for (const [k, flagged] of Object.entries(want)) {
    assert.equal(vector.expected.receipts[k].flagged, flagged, `vector ${k}`);
    assert.equal(B.L.receiptInFlaggedPeriod(rec(k)), flagged, `js ${k}`);
    assert.equal(B.L.counted(rec(k)), !flagged, `js counted ${k}`);
    assert.equal(B.L.standing(rec(k)) === 'source_flagged', flagged, `js standing ${k}`);
    assert.equal(rc.inFlaggedPeriod(S, S.receipts.get(B.R[k])), flagged, `recompute ${k}`);
    assert.equal(r.py.flagged[B.R[k]], flagged, `python scorer ${k}`);
    assert.equal(r.py.l3_flagged[B.R[k]], flagged, `python layer 3 ${k}`);
  }
});

test('7 a start recorded while flagged never counts, for or against the agent: open, lapsed, corrected or closed; the same in all three', { skip: pySkip }, () => {
  // The chain is vectors/spot-audit-flagged-start.json (rebuilt here byte for byte), so other implementations get it too.
  const { B, vector } = G7.build(core);
  assert.equal(JSON.stringify(vector, null, 1) + '\n', readFileSync(new URL('../vectors/spot-audit-flagged-start.json', import.meta.url), 'utf8'));
  const L = B.L;
  const [p, ...more] = L.flagPeriods('src');
  assert.deepEqual(more, [], 'one flagged period');
  const st = (k) => L.starts.get(B.R[k]);
  // The preconditions, checked: the formula is v2 (a lapse is an outcome); K1, K2, K3 and K5 were recorded inside the
  // flagged period, K0 before it and K4 after it; K0, K2 and K3 lapsed; K3's lapse was corrected to completed; K1 was closed.
  assert.equal(L.formula.v, 2);
  for (const k of ['K1', 'K2', 'K3', 'K5']) assert.ok(p.from <= st(k).recorded_at && st(k).recorded_at < p.to, k);
  assert.ok(st('K0').recorded_at < p.from && st('K4').recorded_at >= p.to);
  assert.deepEqual(['K0', 'K2', 'K3'].map((k) => !!st(k).lapse), [true, true, true]);
  const d = L.disputes.get(L.lapses.get(st('K3').lapse).disputes.at(-1));
  assert.deepEqual([d.status, d.result.result, d.result.corrected], ['resolved', 'correct', 'completed']);
  assert.ok(st('K1').receipt && !st('K1').lapse && !st('K4').lapse && !st('K5').lapse);
  const want = { K0: 'terminal', K1: 'not_counted', K2: 'not_counted', K3: 'not_counted', K4: 'open', K5: 'not_counted' };
  const r = all(B.entries);
  assert.deepEqual([r.js, r.rc, r.py.l2, r.py.l3], [[], [], [], []]);
  assert.equal(r.py.scorer_refused, null);
  const S = rc.replay(B.entries).S;
  const rcJobs = new Map(rc.jobs(S).map((j) => [j.key, j]));
  const jsJobs = new Map(L.jobs().map((j) => [j.key, j]));
  for (const [k, state] of Object.entries(want)) {
    assert.equal(vector.expected.jobs[k].state, state, `vector ${k}`);
    assert.equal(vector.expected.jobs[k].start_flagged, ['K1', 'K2', 'K3', 'K5'].includes(k), `vector start_flagged ${k}`);
    assert.equal(jsJobs.get(B.R[k]).state, state, `js ${k}`);
    assert.equal(rcJobs.get(B.R[k]).state, state, `recompute ${k}`);
    assert.equal(r.py.jobs[B.R[k]], state, `python scorer ${k}`);
  }
  assert.equal(jsJobs.get(B.R.K0).outcome, 'lapsed');
  // Not for, not against: the agent's record has one lapse (K0) and no completed job from K1 or K3.
  const bk = core.views.agentRecord(L, B.A.w.id, B.now(), 'https://example.test').by_type.find((t) => t.job_type === 'booking');
  // Terminal: R1 (recorded before the failure), K0's lapse and the five controls of the policy case (C1 corrected to
  // blocked, so four of them completed). R1:start and R2 were recorded while flagged.
  assert.deepEqual([bk.verified_jobs, bk.completed, bk.lapsed_abandoned], [7, 5, 1]);
  assert.equal(L.jobs(B.A.w.id).filter((j) => j.state === 'terminal' && [B.R.K1, B.R.K3].includes(j.key)).length, 0);
});

test('7b a flagged-source job is in no acceptance-policy figure: its disputes and countersign count neither way (JS and Python)', { skip: pySkip }, () => {
  // Owner decision 2026-12-07 ("leave them too"); spec 04 §11 items 3 and 4. Same SAMPLE chain as scenario 7.
  const { B, vector } = G7.build(core);
  const L = B.L, X = vector.expected.policy;
  // Preconditions: the source's panel corrected all five disputed receipts (against the agent). Each flagged one is
  // flagged for a different reason: R2 on all three times, K1r by its start only, P1r by its recorded time only
  // (its start and claimed finish are before the flag), P2r by its claimed finish time only. C1 is outside the flag.
  for (const k of G7.DISPUTED) {
    const d = L.disputes.get(L.receipts.get(B.R[k]).disputes.at(-1));
    assert.deepEqual([d.status, d.result.result, d.byRole], ['resolved', 'correct', 'source'], k);
  }
  const why = (k) => { const x = X.disputed_against_agent[k]; return [x.flagged, x.recorded_in_flag, x.finished_in_flag, x.start_in_flag, x.countersigned]; };
  assert.deepEqual(G7.DISPUTED.map(why), [[false, false, false, false, true], [true, true, true, true, true], [true, false, false, true, true],
    [true, true, false, false, false], [true, false, true, false, false]]);
  // P1r and P2r were never countersigned: their windows lapsed.
  assert.ok(L.receipts.get(B.R.P1r).lapsed && L.receipts.get(B.R.P2r).lapsed);
  // K2's lapse (start recorded while flagged): disputed by the agent, upheld (against the agent).
  const dl = L.disputes.get(L.lapses.get(B.R.K2l).disputes.at(-1));
  assert.deepEqual([dl.status, dl.result.result, dl.byRole, X.disputed_against_agent.K2.flagged], ['resolved', 'uphold', 'agent', true]);
  const rows = (res) => Object.fromEntries(res.full.filter((r) => ['max_upheld_dispute_pct', 'min_countersign_pct'].includes(r.criterion)).map((r) => [r.criterion, r]));
  const js = rows(core.policy.checkAgainstPolicy(L, X.agent, X.policy, X.as_of));
  assert.deepEqual([js.max_upheld_dispute_pct.actual, js.max_upheld_dispute_pct.pass], [14, true]); // 1 of 7 (C1 only)
  assert.match(js.max_upheld_dispute_pct.note, /^1 disputes resolved against the agent, 7 started jobs/);
  assert.match(js.min_countersign_pct.note, /^6 countersigned, 0 countersign lapsed/); // R2 and K1r left out
  assert.deepEqual(X.rows.map((r) => [r.actual, r.pass]), [[14, true], [100, true]]);
  // Python agrees on the same chain.
  const py = JSON.parse(spawnSync('python3', ['-I', '-c', `
import json, sys
sys.path.insert(0, ${JSON.stringify(fileURLToPath(new URL('../reference/python/', import.meta.url)))})
import scores as C
X = json.load(open(sys.argv[1]))
R = C.Reputation(C.Ledger(X["entries"]))
p = X["expected"]["policy"]
res = R.check_against_policy(p["agent"], p["policy"], C.ts_ms(p["as_of"]))
print(json.dumps({"rows": {r["criterion"]: [r["actual"], r["pass"]] for r in res["full"]}, "u": R.upheld_disputes(p["agent"], "booking"), "cs": list(R.countersign_pct(p["agent"], "booking"))}))
`, fileURLToPath(new URL('../vectors/spot-audit-flagged-start.json', import.meta.url))], { encoding: 'utf8' }).stdout);
  assert.deepEqual([py.rows.max_upheld_dispute_pct, py.rows.min_countersign_pct, py.u, py.cs], [[14, true], [100, true], 1, [100, 6, 0]]);
  // Negative control (countersign): without the receipt rule in the countersign figure, R2, K1r (countersigned) and
  // P1r, P2r (lapsed) count: 8 of 10 = 80%, below the 85% bar.
  const orig2 = L.receiptInFlaggedPeriod.bind(L);
  const jobsBefore = JSON.stringify(L.jobs().map((j) => j.state));
  L.receiptInFlaggedPeriod = () => false;
  const csOff = rows(core.policy.checkAgainstPolicy(L, X.agent, X.policy, X.as_of)).min_countersign_pct;
  L.receiptInFlaggedPeriod = orig2;
  assert.deepEqual([csOff.actual, csOff.pass], [80, false]);
  assert.match(csOff.note, /^8 countersigned, 2 countersign lapsed/);
  assert.equal(JSON.stringify(L.jobs().map((j) => j.state)), jobsBefore);
  // Negative controls: without the job rule, R2's, K1r's, P1r's, P2r's and K2's disputes would count against the
  // agent (6 of 7); without its start branch alone, K2's would (2 of 7). Both fail the 20% bar.
  const orig = L.jobInFlaggedPeriod.bind(L);
  L.jobInFlaggedPeriod = (j) => (j.receipt ? orig(j) : false);
  const noStart = rows(core.policy.checkAgainstPolicy(L, X.agent, X.policy, X.as_of));
  assert.deepEqual([noStart.max_upheld_dispute_pct.actual, noStart.max_upheld_dispute_pct.pass], [29, false]);
  L.jobInFlaggedPeriod = () => false;
  const off = rows(core.policy.checkAgainstPolicy(L, X.agent, X.policy, X.as_of));
  assert.deepEqual([off.max_upheld_dispute_pct.actual, off.max_upheld_dispute_pct.pass], [86, false]);
});

test('8 a pre-flag start that lapses while flagged counts as lapsed; a flag-excluded job is never contested; the same in all three', { skip: pySkip }, () => {
  // Owner decisions 2026-12-07 (drift rows 90 and 88). The chain is vectors/spot-audit-lapse-in-flag.json, rebuilt byte for byte.
  const { B, vector } = G8.build(core);
  assert.equal(JSON.stringify(vector, null, 1) + '\n', readFileSync(new URL('../vectors/spot-audit-lapse-in-flag.json', import.meta.url), 'utf8'));
  const L = B.L, X = vector.expected.jobs;
  // Preconditions: one flagged period; L0's start before it, its lapse recorded inside it; K2's start and lapse inside
  // it; F1 recorded inside it; C1 after it. K2's, F1's and C1's disputes are still open; formula v2.
  assert.equal(L.flagPeriods('src').length, 1);
  assert.equal(L.formula.v, 2);
  assert.deepEqual([X.L0.start_in_flag, X.L0.lapse_in_flag, X.K2.start_in_flag, X.K2.lapse_in_flag, X.F1.start_in_flag, X.C1.start_in_flag],
    [false, { at: true, recorded_at: true }, true, { at: true, recorded_at: true }, true, false]);
  for (const d of Object.values(vector.expected.open_disputes)) assert.notEqual(L.disputes.get(d).status, 'resolved');
  const want = { L0: ['terminal', false], K2: ['not_counted', false], F1: ['not_counted', false], C1: ['terminal', true] };
  const r = all(B.entries);
  assert.deepEqual([r.js, r.rc, r.py.l2, r.py.l3, r.py.scorer_refused], [[], [], [], [], null]);
  const rcJobs = new Map(rc.jobs(rc.replay(B.entries).S).map((j) => [j.key, j]));
  const jsJobs = new Map(L.jobs().map((j) => [j.key, j]));
  for (const [k, [state, contested]] of Object.entries(want)) {
    const key = X[k].key;
    assert.deepEqual([X[k].state, X[k].contested], [state, contested], `vector ${k}`);
    assert.deepEqual([jsJobs.get(key).state, jsJobs.get(key).contested], [state, contested], `js ${k}`);
    assert.deepEqual([rcJobs.get(key).state, rcJobs.get(key).contested], [state, contested], `recompute ${k}`);
    assert.deepEqual([r.py.jobs[key], r.py.jobs_contested[key]], [state, contested], `python ${k}`);
  }
  assert.equal(jsJobs.get(X.L0.key).outcome, 'lapsed');
  // The agent's record: L0's lapse counts against it; K2 does not.
  const bk = core.views.agentRecord(L, B.A.w.id, B.now(), 'https://example.test').by_type.find((t) => t.job_type === 'booking');
  assert.equal(bk.lapsed_abandoned, 1);
});

test('8b a job not counted because of a key exposure or a resolved remove is never contested; the same in all three', { skip: pySkip }, () => {
  // Owner decision 2026-12-07 (drift row 88), spec 04 §1.1 item 3. Controls: the same disputes on a counted job are contested.
  const agentDispute = (B, target, claim) => {
    const b = { v: 1, target, by: B.A.w.id, claim, proposed_outcome: claim === 'outcome_wrong' ? 'blocked' : null, evidence_ref: 'sample-ev-a', at: B.tick(60) };
    return B.write('dispute_opened', b, [B.sig(B.A.w, 'agent', 'dispute_opened', b)]).entry_hash;
  };
  const disagree = (B, rh) => {
    const b = { v: 1, receipt: rh, agent: B.A.w.id, agree: false, ratings: null, note: null, signed_at: B.tick(20) };
    B.write('countersign', b, [B.sig(B.A.w, 'agent', 'countersign', b)]);
  };
  const lapseOf = (B, label) => { B.start(label, { completeDays: 1 }); B.to(iso(Date.parse(B.now()) + 2 * DAY)); B.settle(B.now()); return B.L.starts.get(B.R[label]).lapse; };
  const cases = {
    'disagreeing countersign': [(B) => { B.start('s'); disagree(B, B.close('R', 's', { countersign: false })); }, 'R'],
    'open receipt dispute': [(B) => { B.start('s'); agentDispute(B, B.close('R', 's'), 'outcome_wrong'); }, 'R'],
    'open lapse dispute': [(B) => { agentDispute(B, lapseOf(B, 's'), 'lapse_not_agent_fault'); }, null],
    // Owner decision 2026-12-08 (drift row 92): an open dispute ends "awaiting countersign" (04 §1.1 item 3).
    'open dispute before any countersign': [(B) => { B.start('s'); agentDispute(B, B.close('R', 's', { countersign: false }), 'outcome_wrong'); }, 'R'],
  };
  const rows = [];
  for (const [name, [make, rLabel]] of Object.entries(cases))
    for (const exposed of [false, true]) {
      const B = builder(core, { formula: 'v2', probation: 0, rate: 0, post: 0 });
      const t0 = B.now();
      make(B);
      // The agent's key exposed, backdated before the start: the job can never count.
      if (exposed) B.op('exposure', { v: 1, key: B.A.w.id, exposed_at: t0, evidence_ref: 'sample-exposure' });
      const key = B.R.s;
      const r = all(B.entries);
      assert.deepEqual([r.js, r.rc, r.py.l2, r.py.l3, r.py.scorer_refused], [[], [], [], [], null], name);
      const js = B.L.jobs().find((j) => j.key === key), rcj = rc.jobs(rc.replay(B.entries).S).find((j) => j.key === key);
      const got = [[js.state, js.contested], [rcj.state, rcj.contested], [r.py.jobs[key], r.py.jobs_contested[key]]];
      const want = exposed ? ['not_counted', false] : ['terminal', true];
      assert.deepEqual(got, [want, want, want], `${name}${exposed ? ' + exposure' : ''}`);
      rows.push(name);
    }
  // A resolved remove: not counted, not contested in all three. A new dispute opened after it becomes the latest
  // dispute, so the job is terminal and contested again, in all three alike (the latest dispute governs).
  const B = builder(core, { formula: 'v2', probation: 0, rate: 0, post: 0 });
  B.start('s'); const R = B.close('R', 's');
  B.dispute(R, 1, 'remove', 'outcome_wrong');
  const three = () => {
    const r = all(B.entries);
    assert.deepEqual([r.js, r.rc, r.py.l2, r.py.l3], [[], [], [], []]);
    const js = B.L.jobs().find((j) => j.key === B.R.s), rcj = rc.jobs(rc.replay(B.entries).S).find((j) => j.key === B.R.s);
    return [[js.state, js.contested], [rcj.state, rcj.contested], [r.py.jobs[B.R.s], r.py.jobs_contested[B.R.s]]];
  };
  assert.deepEqual(three(), [['not_counted', false], ['not_counted', false], ['not_counted', false]], 'removed');
  agentDispute(B, R, 'outcome_wrong');
  assert.deepEqual(three(), [['terminal', true], ['terminal', true], ['terminal', true]], 'removed, then a new open dispute');
  assert.equal(rows.length, 8);
  // Control for row 92: the same receipt with no dispute is open (awaiting countersign) in all three.
  const C = builder(core, { formula: 'v2', probation: 0, rate: 0, post: 0 });
  C.start('s'); C.close('R', 's', { countersign: false });
  const rc0 = all(C.entries), jc = C.L.jobs().find((j) => j.key === C.R.s), rcc = rc.jobs(rc.replay(C.entries).S).find((j) => j.key === C.R.s);
  assert.deepEqual([[jc.state, jc.contested], [rcc.state, rcc.contested], [rc0.py.jobs[C.R.s], rc0.py.jobs_contested[C.R.s]]],
    [['open', false], ['open', false], ['open', false]], 'awaiting countersign, no dispute');
  // And a dispute opened before the countersign and resolved (upheld) while the window is still open: no open dispute,
  // no countersign, so the job is awaiting countersign again, open in all three.
  const U = builder(core, { formula: 'v2', probation: 0, rate: 0, post: 0 });
  U.start('s'); const UR = U.close('R', 's', { countersign: false });
  U.dispute(UR, 1, 'uphold', 'outcome_wrong');
  const ru = all(U.entries), ju = U.L.jobs().find((j) => j.key === U.R.s), rcu = rc.jobs(rc.replay(U.entries).S).find((j) => j.key === U.R.s);
  assert.deepEqual([ru.js, ru.rc, ru.py.l2, ru.py.l3], [[], [], [], []], 'resolved before countersign: a valid chain');
  assert.equal(U.L.receipts.get(UR).countersign ?? U.L.receipts.get(UR).lapsed ?? null, null, 'still no countersign or lapse');
  assert.deepEqual([[ju.state, ju.contested], [rcu.state, rcu.contested], [ru.py.jobs[U.R.s], ru.py.jobs_contested[U.R.s]]],
    [['open', false], ['open', false], ['open', false]], 'a dispute resolved before any countersign');
  // A dispute resolved `remove` before any countersign: not counted (04 §1.1 item 3 lists remove before the open
  // rule), in all three; the agent's open count is 0 in JS and Python alike.
  const M = builder(core, { formula: 'v2', probation: 0, rate: 0, post: 0 });
  M.start('s'); const MR = M.close('R', 's', { countersign: false });
  M.dispute(MR, 1, 'remove', 'outcome_wrong');
  const rm = all(M.entries), jm = M.L.jobs().find((j) => j.key === M.R.s), rcm = rc.jobs(rc.replay(M.entries).S).find((j) => j.key === M.R.s);
  assert.deepEqual([rm.js, rm.rc, rm.py.l2, rm.py.l3], [[], [], [], []], 'removed before countersign: a valid chain');
  assert.deepEqual([[jm.state, jm.contested], [rcm.state, rcm.contested], [rm.py.jobs[M.R.s], rm.py.jobs_contested[M.R.s]]],
    [['not_counted', false], ['not_counted', false], ['not_counted', false]], 'a dispute resolved remove before any countersign');
  // The row 92 job is counted unrated (no countersign gave ratings) in recompute and Python.
  {
    const Q = builder(core, { formula: 'v2', probation: 0, rate: 0, post: 0 });
    Q.start('s'); agentDispute(Q, Q.close('R', 's', { countersign: false }), 'outcome_wrong');
    const rq = all(Q.entries), rcq = rc.jobs(rc.replay(Q.entries).S).find((j) => j.key === Q.R.s);
    assert.deepEqual([rcq.ratings, rq.py.jobs_rated[Q.R.s]], [null, false], 'counted, unrated');
  }
  // Formula v1 control: the same open dispute before any countersign leaves the receipt open in all three (v1 rule).
  {
    const V = builder(core, { formula: 'v1', probation: 0, rate: 0, post: 0 });
    V.start('s'); agentDispute(V, V.close('R', 's', { countersign: false }), 'outcome_wrong');
    const rv = all(V.entries), jv = V.L.jobs().find((j) => j.key === V.R.s), rcv = rc.jobs(rc.replay(V.entries).S).find((j) => j.key === V.R.s);
    assert.deepEqual([rv.js, rv.rc, rv.py.l2, rv.py.l3], [[], [], [], []], 'v1 chain valid');
    assert.deepEqual([[jv.state, jv.contested], [rcv.state, rcv.contested], [rv.py.jobs[V.R.s], rv.py.jobs_contested[V.R.s]]],
      [['open', false], ['open', false], ['open', false]], 'formula v1: open dispute before countersign stays open');
    // And under v1 a dispute resolved remove before any countersign leaves it awaiting countersign (v1 rule), in all three.
    const W = builder(core, { formula: 'v1', probation: 0, rate: 0, post: 0 });
    W.start('s'); const WR = W.close('R', 's', { countersign: false }); W.dispute(WR, 1, 'remove', 'outcome_wrong');
    const rw = all(W.entries), jw = W.L.jobs().find((j) => j.key === W.R.s), rcw = rc.jobs(rc.replay(W.entries).S).find((j) => j.key === W.R.s);
    assert.deepEqual([rw.js, rw.rc, rw.py.l2, rw.py.l3], [[], [], [], []], 'v1 remove chain valid');
    assert.deepEqual([jw.state, rcw.state, rw.py.jobs[W.R.s]], ['open', 'open', 'open'], 'formula v1: removed before countersign');
    // Drift row 99 (04 §1.1 item 3, formula v1 paragraph): the key exposure rule still applies under v1. The same
    // open dispute before any countersign, with the agent's key exposed before the start: not counted in all three.
    const X = builder(core, { formula: 'v1', probation: 0, rate: 0, post: 0 });
    const tx = X.now();
    X.start('s'); agentDispute(X, X.close('R', 's', { countersign: false }), 'outcome_wrong');
    X.op('exposure', { v: 1, key: X.A.w.id, exposed_at: tx, evidence_ref: 'sample-exposure' });
    const rx = all(X.entries), jx = X.L.jobs().find((j) => j.key === X.R.s), rcx = rc.jobs(rc.replay(X.entries).S).find((j) => j.key === X.R.s);
    assert.deepEqual([rx.js, rx.rc, rx.py.l2, rx.py.l3], [[], [], [], []], 'v1 exposure chain valid');
    assert.deepEqual([jx.state, rcx.state, rx.py.jobs[X.R.s]], ['not_counted', 'not_counted', 'not_counted'], 'formula v1: exposed key, no countersign');
  }
  // Reviewer eligibility counts the row 92 job too: an agent with one countersigned job and one disputed before
  // countersign has two jobs in the category and can sit on a panel; JS, recompute and Python layer 3 agree.
  {
    const P = builder(core, { formula: 'v2', probation: 0, rate: 0, post: 0 });
    P.start('s1'); P.close('R1', 's1');
    P.start('s2'); agentDispute(P, P.close('R2', 's2', { countersign: false }), 'outcome_wrong');
    assert.equal(P.L.jobsInCategory(P.A.w.id, 'booking'), 2);
    let drawn = 0;
    for (const k of P.V) {
      const rh = P.entries.find((e) => e.kind === 'receipt' && e.body.source_id === 'ctl' && e.body.agent === k.w.id).entry_hash;
      const b = { v: 1, target: rh, by: k.w.id, claim: 'outcome_wrong', proposed_outcome: 'blocked', evidence_ref: 'sample-ev-p', at: P.tick(60) };
      const d = P.write('dispute_opened', b, [P.sig(k.w, 'agent', 'dispute_opened', b)]).entry_hash;
      if (P.L.disputes.get(d).panel?.includes(P.A.w.id)) drawn++;
    }
    assert.ok(drawn >= 1, 'the agent is drawn at least once');
    const rp = all(P.entries);
    assert.deepEqual([rp.js, rp.rc, rp.py.l2, rp.py.l3], [[], [], [], []], 'panels re-derive the same in all three');
  }
});

test('8c a Ledger Test receipt\'s job is not counted, never terminal or open, in all three (sample ledger, formula v1)', { skip: pySkip }, () => {
  // Owner decision 2026-12-08 (drift row 94), spec 04 §1.1 item 2.
  const es = H.parseNdjson(readFileSync(fileURLToPath(new URL('../vectors/sample-ledger.ndjson', import.meta.url)), 'utf8'));
  const L = H.replay(core, es).L, r = all(es);
  const tests = es.filter((e) => e.kind === 'receipt' && e.body.source === 'ledger_test').map((e) => e.entry_hash);
  assert.ok(tests.length >= 24, `ledger_test receipts: ${tests.length}`);
  const js = new Map(L.jobs().map((j) => [j.key, j.state])), rcj = new Map(rc.jobs(rc.replay(es).S).map((j) => [j.key, j.state]));
  for (const h of tests) assert.deepEqual([js.get(h), rcj.get(h), r.py.jobs[h]], ['not_counted', 'not_counted', 'not_counted'], h.slice(0, 12));
  // Every other row agrees too.
  const diff = [...js].filter(([k, st]) => rcj.get(k) !== st || r.py.jobs[k] !== st);
  assert.deepEqual(diff, []);
});

test('9 a version 3 receipt closes its start: one job, keyed by the start, anchored at the start; the same in JS, recompute, the Python scorer and layer 3', { skip: pySkip }, () => {
  // Owner decision 2026-12-08 (drift row 87), spec 02 §9.3. The committed vector is exactly what the generator builds.
  const { B, vector } = G9.build(core);
  const file = readFileSync(fileURLToPath(new URL('../vectors/v3-closes-start.json', import.meta.url)), 'utf8');
  assert.equal(file, JSON.stringify(vector, null, 1) + '\n', 'vectors/v3-closes-start.json is, byte for byte, what the generator writes');
  for (const [k, x] of Object.entries(vector.expected.jobs)) assert.equal(x.receipt_version, 3, `${k} is closed by a version 3 receipt`);
  const es = vector.entries, r = all(es);
  assert.deepEqual([r.js, r.rc, r.py.l2, r.py.l3, r.py.scorer_refused], [[], [], [], [], null], 'a valid chain in all three and both Python layers');
  const L = H.replay(core, es).L, A = B.A.w.id;
  const js = L.jobs().filter((j) => j.agent === A), rcj = rc.jobs(rc.replay(es).S).filter((j) => j.agent === A);
  const pyKeys = Object.keys(r.py.jobs).filter((k) => js.some((j) => j.key === k) || es.some((e) => e.entry_hash === k && e.kind === 'receipt' && e.body.agent === A));
  // One row per start, and no row keyed by any of the version 3 receipts.
  assert.equal(vector.expected.job_rows, 3);
  assert.deepEqual([js.length, rcj.length, pyKeys.length], [3, 3, 3], 'rows for the agent');
  for (const [k, x] of Object.entries(vector.expected.jobs)) {
    const a = js.find((j) => j.key === x.key), b = rcj.find((j) => j.key === x.key);
    assert.deepEqual([[a.state, a.contested], [b.state, b.contested], [r.py.jobs[x.key], r.py.jobs_contested[x.key]]],
      [[x.state, x.contested], [x.state, x.contested], [x.state, x.contested]], k);
    assert.equal(r.py.jobs[x.receipt], undefined, `${k}: no separate receipt row in Python`);
    assert.equal(b.receipt.hash, x.receipt, `${k}: recompute links the receipt`);
    assert.equal(r.py.l3_start_receipt[x.key], x.receipt, `${k}: layer 3 links the receipt`);
  }
  assert.deepEqual(Object.fromEntries(Object.entries(vector.expected.jobs).map(([k, x]) => [k, [x.state, x.contested]])),
    { A: ['terminal', false], D: ['terminal', true], X: ['terminal', false] });
  // X finished after the key's exposure but started before it: counted, judged at the start, in all three and layer 3.
  const X = vector.expected.jobs.X;
  assert.ok(X.finished_at >= vector.expected.exposed_at && X.anchor < vector.expected.exposed_at, 'X straddles the exposure');
  assert.equal(r.py.l3_counted[X.receipt], true, 'layer 3 counts X (anchored at its start)');
});


test('9c a version 3 receipt with start null is a job of its own, keyed by the receipt, in JS, recompute, the Python scorer and layer 3 (formula v1)', { skip: pySkip }, () => {
  const B = builder(core, { probation: 0, rate: 0, post: 0 });
  const NOGOAL = { present: false, category: null };
  const write = (id, extra, countersign) => {
    const body = { v: 3, receipt_id: id, source_id: 'src', agent: B.A.w.id, tool: 'tool', tool_version: null, job_type: 'booking', outcome: 'completed', duration_sec: 40, tool_calls: 3, tokens: null,
      runtime: { software: 'rt', software_version: null, model: null }, proof: `p-${id}`, finished_at: B.now(), source: 'production', task_id: null,
      start: null, chain: null, terms: { profile: 'booking/v1', countersign_days: 7, basis: 'measured', goal: NOGOAL }, ...extra };
    const r = B.write('receipt', body, [B.sig(B.SRC, 'source', 'receipt', body)]);
    assert.equal(B.refused ?? null, null, `${id}: accepted`);
    if (countersign) { const cs = { v: 1, receipt: r.entry_hash, agent: B.A.w.id, agree: true, ratings: { usefulness: 4, ease: 4, reliability: 5 }, note: null, signed_at: B.tick(20) };
      B.write('countersign', cs, [B.sig(B.A.w, 'agent', 'countersign', cs)]); }
    B.tick(600);
    return r.entry_hash;
  };
  const P = write('r-v3-prod', {}, true), T = write('r-v3-test', { source: 'ledger_test', task_id: 'sample-task' }, true), O = write('r-v3-open', {}, false);
  const r = all(B.entries);
  assert.deepEqual([r.js, r.rc, r.py.l2, r.py.l3, r.py.scorer_refused], [[], [], [], [], null], 'a valid chain everywhere');
  const L = H.replay(core, B.entries).L, rcS = rc.replay(B.entries).S;
  const want = { [P]: 'terminal', [T]: 'not_counted', [O]: 'open' };
  for (const [h, st] of Object.entries(want)) {
    const a = L.jobs().find((j) => j.key === h), b = rc.jobs(rcS).find((j) => j.key === h);
    assert.deepEqual([a?.state, b?.state, r.py.jobs[h]], [st, st, st], `receipt ${h.slice(0, 8)} is its own job, ${st}`);
  }
  // Layer 3's counted() is the core's per-receipt predicate (callers filter on source "production"): countersigned counts, open does not.
  assert.deepEqual([P, T, O].map((h) => r.py.l3_counted[h]), [P, T, O].map((h) => L.counted(L.receipts.get(h))));
  assert.deepEqual([r.py.l3_counted[P], r.py.l3_counted[T], r.py.l3_counted[O]], [true, true, false]);
  assert.equal(r.py.l3_start_receipt[P], undefined, 'no start links it');
});

test('9d formula version 3 is "version 2 or later" everywhere: on the v3 sample ledger JS, recompute, the Python scorer and layers 2 and 3 agree on every row (drift rows 86, 87, 93)', { skip: pySkip }, () => {
  const es = H.parseNdjson(readFileSync(fileURLToPath(new URL('../vectors/sample-ledger-v3.ndjson', import.meta.url)), 'utf8'));
  assert.ok(es.some((e) => e.kind === 'formula_version' && e.body.v === 3), 'the chain runs under formula version 3');
  const r = all(es), L = H.replay(core, es).L, rcj = new Map(rc.jobs(rc.replay(es).S).map((j) => [j.key, j]));
  assert.deepEqual([r.js, r.rc, r.py.l2, r.py.l3, r.py.scorer_refused], [[], [], [], [], null], 'a valid chain in every checker');
  const rows = L.jobs();
  assert.equal(rows.length, 20);
  assert.equal(rows.filter((j) => j.basis === 'attested').length, 2, 'the two attested-basis jobs are compared too');
  const diff = rows.filter((j) => rcj.get(j.key)?.state !== j.state || rcj.get(j.key)?.contested !== j.contested
    || r.py.jobs[j.key] !== j.state || r.py.jobs_contested[j.key] !== j.contested).map((j) => j.key.slice(0, 10));
  assert.deepEqual(diff, [], 'every row agrees on state and contested');
  // Layer 3's counted() agrees with the core's on every receipt.
  const cdiff = [...L.receipts.values()].filter((x) => r.py.l3_counted[x.hash] !== L.counted(x)).map((x) => x.hash.slice(0, 10));
  assert.deepEqual(cdiff, [], 'layer 3 counted() agrees with the core');
});

test('9b a receipt that does not fit its start is refused by the JS core and recompute alike, with the same first problem (spec 02 §9.3)', { skip }, () => {
  const NOGOAL = { present: false, category: null };
  const T3 = (o = {}) => ({ profile: 'booking/v1', countersign_days: 7, basis: 'measured', goal: NOGOAL, ...o });
  // [name, extra body fields, expected first problem]. Recompute checks the receipt-to-start rules, not every schema field,
  // so a case whose first fault is schema-only ('schema') is asserted refused by both, not word for word.
  const cases = [
    ['basis differs from the start', (B) => { B.start('s', { v3: true }); return { v: 3, start: B.R.s, chain: null, terms: T3({ basis: 'attested' }) }; },
      'receipt basis and goal must equal the terms signed at the start'],
    ['goal differs from the start', (B) => { B.start('s', { v3: true }); return { v: 3, start: B.R.s, chain: null, terms: T3({ goal: { present: true, category: 'bookings' } }) }; },
      'receipt basis and goal must equal the terms signed at the start'],
    ['countersign_days differs from the start', (B) => { B.start('s', { v3: true }); return { v: 3, start: B.R.s, chain: null, terms: T3({ countersign_days: 8 }) }; },
      'receipt terms must equal the terms signed at the start'],
    ['a v3 receipt closing a version 1 start', (B) => { B.start('s'); return { v: 3, start: B.R.s, chain: null, terms: T3() }; },
      'a receipt v3 closes a job_started v2 (the start must fix basis and goal)'],
    ['a v2 receipt closing a version 2 start', (B) => { B.start('s', { v3: true }); return { v: 2, start: B.R.s }; },
      'a job_started v2 (with basis and goal) is closed by a receipt v3'],
    ['a production v3 receipt with start null under formula v2', () => ({ v: 3, start: null, chain: null, terms: T3() }),
      'under formula v2 or later a receipt v3 must close a job_started (start may be null only under formula v1)'],
    ['a production v1 receipt under formula v2', () => ({}),
      'under formula v2 a production receipt must close a job_started (receipt v2)'],
    ['a v3 receipt with no start field', (B) => { B.start('s', { v3: true }); return { v: 3, start: undefined, chain: null, terms: T3() }; },
      'receipt.start: required'],
    ['a v2 receipt with no start field', (B) => { B.start('s'); return { v: 2, start: undefined }; },
      'receipt.start: required'],
    ['a v3 receipt with start false', (B) => { B.start('s', { v3: true }); return { v: 3, start: false, chain: null, terms: T3() }; },
      'receipt.start: expected entry hash'],
    ['a ledger_test v3 receipt that names a start', (B) => { B.start('s', { v3: true }); return { v: 3, start: B.R.s, chain: null, terms: T3(), source: 'ledger_test', task_id: 'sample-task' }; },
      'a v3 receipt that closes a job_started is production; a ledger_test receipt v3 has start null'],
    ['two faults: a v3 receipt on a version 1 start of another agent (the agent check comes first)', (B) => { B.start('s'); return { v: 3, start: B.R.s, chain: null, terms: T3(), agent: B.V[0].w.id }; },
      'the start belongs to another agent; a receipt can only close a start signed by the same agent key'],
    ['two faults: countersign_days and basis both differ (the terms check comes first)', (B) => { B.start('s', { v3: true }); return { v: 3, start: B.R.s, chain: null, terms: T3({ countersign_days: 8, basis: 'attested' }) }; },
      'receipt terms must equal the terms signed at the start'],
    ['receipt version 4', (B) => { B.start('s', { v3: true }); return { v: 4, start: B.R.s, chain: null, terms: T3() }; }, 'schema'],
    ['receipt version "1" (a string)', () => ({ v: '1' }), 'schema'],
  ];
  for (const [name, make, want] of cases) {
    const B = builder(core, { probation: 0, rate: 0, post: 0, formula: 'v2' });
    const extra = make(B);
    const body = { v: 1, receipt_id: 'r-bad', source_id: 'src', agent: B.A.w.id, tool: 'tool', tool_version: null, job_type: 'booking', outcome: 'completed', duration_sec: 40, tool_calls: 3, tokens: null,
      runtime: { software: 'rt', software_version: null, model: null }, proof: 'p-bad', finished_at: B.now(), source: 'production', task_id: null, terms: { profile: 'booking/v1', countersign_days: 7 }, ...extra };
    for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
    const e = B.write('receipt', body, [B.sig(B.SRC, 'source', 'receipt', body)], { force: true });
    assert.ok(B.refused, `${name}: the core refuses it`);
    const r = all(B.entries), at = `seq ${e.seq} (receipt): `;
    const js = r.js.filter((p) => p.startsWith(at)), rcp = r.rc.filter((p) => p.startsWith(at));
    assert.ok(js.length && rcp.length, `${name}: refused by both\nJS: ${r.js.join('\n')}\nrecompute: ${r.rc.join('\n')}`);
    if (want === 'schema') continue;
    assert.equal(B.refused, want, `${name}: the core's text`);
    assert.equal(js[0], at + want, `${name}: JS replay`);
    assert.equal(rcp[0], at + want, `${name}: recompute`);
  }
});

test('10 a retired agent\'s successor is never drawn for a dispute on its predecessor\'s job; the same in JS, recompute and Python layer 3', { skip: pySkip }, () => {
  // Owner decision 2026-12-09, spec 06 §3 item 1. The committed vector is exactly what the generator builds.
  const { B, S, vector } = G10.build(core);
  const file = readFileSync(fileURLToPath(new URL('../vectors/successor-panel.json', import.meta.url)), 'utf8');
  assert.equal(file, JSON.stringify(vector, null, 1) + '\n', 'vectors/successor-panel.json is, byte for byte, what the generator writes');
  const x = vector.expected, es = vector.entries, r = all(es);
  // A valid chain everywhere: recompute and Python re-derive the same panel (layer 3), so each excludes the successor too.
  assert.deepEqual([r.js, r.rc, r.py.l2, r.py.l3, r.py.scorer_refused], [[], [], [], [], null], 'a valid chain in all three and both Python layers');
  const drawn = es.filter((e) => e.kind === 'panel_drawn' && e.body.dispute === x.dispute);
  assert.equal(drawn.length, 1);
  assert.deepEqual(drawn[0].body.reviewers, x.panel);
  assert.ok(!x.panel.includes(x.successor), 'the successor is not on the panel');
  assert.ok(x.panel_without_rule.includes(x.successor), 'without the rule the seeded draw would have picked it (the vector tests the rule)');
  assert.equal(new Set(x.panel).size, B.L.formula.panel_size);
  // Recompute's own follow-up list on the chain up to the dispute gives the same draw.
  const upTo = es.slice(0, es.findIndex((e) => e.entry_hash === x.dispute) + 1);
  const due = rc.followUps(rc.replay(upTo).S, drawn[0].body.at).filter((f) => f.kind === 'panel_drawn');
  assert.deepEqual(due.map((f) => f.body.reviewers), [x.panel]);
  // Control: the same successor stays eligible for a dispute on anyone else's job.
  const other = es.find((e) => e.kind === 'receipt' && e.body.agent !== x.retired && e.body.agent !== x.successor);
  const L = H.replay(core, es).L;
  const fake = { hash: 'f'.repeat(64), target: other.entry_hash, by: B.SRC.id, priorReviewers: new Set() };
  assert.ok(L.eligibleReviewers(fake).includes(S.w.id), 'control: eligible on a job that is not its predecessor\'s');
});

test('11 a retired worker\'s successor is never drawn for a claim about the worker\'s job; the same in JS, recompute and Python layer 3', { skip: pySkip }, () => {
  // Owner decision 2026-12-09, spec 06 §7 item 3. The committed vector is exactly what the generator builds.
  const { L, K, S, vector } = G11.build(core);
  const file = readFileSync(fileURLToPath(new URL('../vectors/successor-claim-panel.json', import.meta.url)), 'utf8');
  assert.equal(file, JSON.stringify(vector, null, 1) + '\n', 'vectors/successor-claim-panel.json is, byte for byte, what the generator writes');
  const x = vector.expected, es = vector.entries, r = all(es);
  assert.deepEqual([r.js, r.rc, r.py.l2, r.py.l3, r.py.scorer_refused], [[], [], [], [], null], 'a valid chain in all three and both Python layers');
  const drawn = es.filter((e) => e.kind === 'claim_panel_drawn' && e.body.claim === x.claim);
  assert.equal(drawn.length, 1);
  assert.deepEqual(drawn[0].body.reviewers, x.panel);
  assert.ok(!x.panel.includes(x.successor), 'the successor is not on the panel');
  assert.ok(x.panel_without_rule.includes(x.successor), 'without the rule the seeded draw would have picked it (the vector tests the rule)');
  // Recompute's own follow-up list on the chain up to the claim gives the same draw.
  const upTo = es.slice(0, es.findIndex((e) => e.entry_hash === x.claim) + 1);
  const due = rc.followUps(rc.replay(upTo).S, drawn[0].body.at).filter((f) => f.kind === 'claim_panel_drawn');
  assert.deepEqual(due.map((f) => f.body.reviewers), [x.panel]);
  // Only the successor is left out: every other reviewer candidate stays eligible.
  const c = L.claims.get(x.claim);
  const others = ['reviewer-1', 'reviewer-2', 'reviewer-3', 'reviewer-4', 'reviewer-5'].map((n) => K[n].w.id).filter((id) => id !== x.successor);
  assert.deepEqual([...L.eligibleClaimReviewers(c)].sort(), [...others].sort());
  // Defence in depth: had a panel with the successor been recorded, the core refuses the resolution by name.
  const saved = c.panel;
  c.panel = x.panel_without_rule;
  const rb = { v: 1, claim: x.claim, reviewers: x.panel_without_rule, result: 'upheld', at: drawn[0].recorded_at };
  assert.equal(L.check('claim_resolved', rb, [], drawn[0].recorded_at), `reviewer ${x.successor} is the successor of the claim's worker`);
  c.panel = saved;
  // A forged chain, validly signed: a panel with the successor on it, then its resolution. Recompute refuses both.
  const C = core.crypto, OP = sampleKeyV1('succ-claim:operator');
  const sg = (k, role, kind, body) => ({ role, key: k.pub, sig: sign(null, C.signingMessage(kind, body), k.key).toString('base64url') });
  const i = es.indexOf(drawn[0]), f = es.slice(0, i);
  const add = (kind, body, sigs) => { const last = f.at(-1); const env = { seq: last.seq + 1, kind, recorded_at: last.recorded_at, body, signatures: sigs }; f.push({ ...env, prev_hash: last.entry_hash, entry_hash: C.entryHash(last.entry_hash, env) }); };
  const pd = { ...drawn[0].body, reviewers: x.panel_without_rule };
  add('claim_panel_drawn', pd, [sg(OP, 'operator', 'claim_panel_drawn', pd)]);
  const byId = Object.fromEntries(Object.values(K).map((k) => [k.w.id, k.w]));
  const fr = { v: 1, claim: x.claim, reviewers: x.panel_without_rule, result: 'upheld', at: f.at(-1).recorded_at };
  add('claim_resolved', fr, [sg(OP, 'operator', 'claim_resolved', fr), ...fr.reviewers.map((p, k) => sg(byId[p], `reviewer_${k + 1}`, 'claim_resolved', fr))]);
  assert.deepEqual(rc.replay(f).problems, [
    `seq ${i + 1} (claim_panel_drawn): not the follow-up the rules compute at this point`,
    `seq ${i + 2} (claim_resolved): reviewer ${x.successor} is the successor of the claim's worker`,
  ]);
});
