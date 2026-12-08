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
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as rc from '../tools/recompute/recompute.mjs';
import { builder, pythonCheck, pythonAvailable, iso, DAY } from './helpers/spot-audit-builder.mjs';

const ts = !!process.features.typescript;
const skip = !ts && 'this Node does not run .ts files (needs 22.18+ or 23.6+)';
const H = ts ? await import('../reference/js/replay.mjs') : null;
const core = ts ? await H.loadCore() : null;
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
