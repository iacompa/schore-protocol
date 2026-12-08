// Spot-audit follow-up (DRAFT, owner decision 2026-12-07; spec 12 §4 item 5), one test per rule plus negative
// controls, on vectors/spot-audit.json (a SAMPLE chain; see vectors/generate-spot-audit.mjs for its story).
//   (a) spot_audit_request / spot_audit_result: operator entries, public, checkable, disputable, no evidence content
//   (b) receipts recorded after a failure count toward nothing while the source is flagged, identically in
//       counted(), the job rows, scores and rating tiers (labels); receipts recorded before stay
//   (c) receipts of a flagged period never count, even after a passed re-audit
//   (d) the operator requests; the source has answer_days (14, a starting value); no answer is a failed audit
// The recompute tool must agree from the export alone; the Python reference is checked by
// reference/python/test_spot_audit.py.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sign } from 'node:crypto';
import { validate } from '../tools/schema/validate.mjs';
import * as rc from '../tools/recompute/recompute.mjs';

const ts = !!process.features.typescript;
const skip = !ts && 'this Node does not run .ts files (needs 22.18+ or 23.6+)';
const H = ts ? await import('../reference/js/replay.mjs') : null;
const core = ts ? await H.loadCore() : null;
const G = ts ? await import('../vectors/generate-spot-audit.mjs') : null;
const TEXT = readFileSync(new URL('../vectors/spot-audit.json', import.meta.url), 'utf8');
const X = JSON.parse(TEXT);
const E = X.expected;
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const counted = (...ks) => ks.map((k) => E.receipts[k].counted);

/** The chain replayed through the core up to (not including) the entry with this hash, or all of it. */
function ledgerUntil(hash) {
  const n = hash ? X.entries.findIndex((e) => e.entry_hash === hash) : X.entries.length;
  return H.replay(core, X.entries.slice(0, n)).L;
}
const opSig = (kind, body) => { const k = G.sampleKey('operator'); return [{ role: 'operator', key: k.pub, sig: sign(null, core.crypto.signingMessage(kind, body), k.key).toString('base64url') }]; };
const srcSig = (kind, body) => { const k = G.sampleKey('source'); return [{ role: 'source', key: k.pub, sig: sign(null, core.crypto.signingMessage(kind, body), k.key).toString('base64url') }]; };

test('the generator rebuilds vectors/spot-audit.json byte for byte', { skip }, () => {
  assert.equal(JSON.stringify(G.build(), null, 1) + '\n', TEXT);
});

test('(a) every entry passes entry.schema.json and the reference core; both new kinds are operator-signed and carry no evidence content', { skip }, () => {
  for (const e of X.entries) assert.deepEqual(validate('entry.schema.json', e), [], `seq ${e.seq}`);
  assert.deepEqual(H.replay(core, X.entries).problems, []);
  const sa = X.entries.filter((e) => e.kind.startsWith('spot_audit_'));
  assert.deepEqual([sa.filter((e) => e.kind === 'spot_audit_request').length, sa.filter((e) => e.kind === 'spot_audit_result').length], [5, 3]);
  for (const e of sa) {
    assert.deepEqual(e.signatures.map((s) => s.role), ['operator']);
    assert.deepEqual(Object.keys(e.body).sort(), e.kind === 'spot_audit_request' ? ['answer_days', 'at', 'receipt', 'source_id', 'v'] : ['at', 'request', 'result', 'v']);
  }
  // NEGATIVE: the schema refuses an evidence field, an unknown result, an out-of-range window.
  const rq = sa.find((e) => e.kind === 'spot_audit_request').body, rs = sa.find((e) => e.kind === 'spot_audit_result').body;
  assert.notDeepEqual(validate('body/spot_audit_request.schema.json', { ...rq, evidence: 'x' }), []);
  assert.notDeepEqual(validate('body/spot_audit_request.schema.json', { ...rq, answer_days: 0 }), []);
  assert.notDeepEqual(validate('body/spot_audit_result.schema.json', { ...rs, result: 'inconclusive' }), []);
  assert.notDeepEqual(validate('body/spot_audit_result.schema.json', { ...rs, evidence_ref: 'x' }), []);
});

test('(a) the core refuses a request the rules do not allow, and a non-operator signature', { skip }, () => {
  const L = ledgerUntil();
  const at = iso(Date.parse(X.entries.at(-1).recorded_at) + 60_000);
  const req = (receipt, extra = {}) => ({ v: 1, receipt, source_id: E.source, answer_days: 14, at, ...extra });
  // control: a drawn receipt with no request is accepted
  const fresh = E.receipts.R18.entry;
  assert.equal(L.check('spot_audit_request', req(fresh), opSig('spot_audit_request', req(fresh)), at), null);
  assert.match(L.check('spot_audit_request', req(E.receipts.R1.entry), opSig('spot_audit_request', req(E.receipts.R1.entry)), at), /already has a spot-audit request/);
  assert.match(L.check('spot_audit_request', req(fresh, { answer_days: 30 }), opSig('spot_audit_request', req(fresh, { answer_days: 30 })), at), /answer window is 14 days/);
  const c = req(E.receipts.C1.entry, { source_id: 'sample-sa-control' });
  assert.match(L.check('spot_audit_request', c, opSig('spot_audit_request', c), at), /qualification terms/);
  assert.match(L.check('spot_audit_request', req(E.receipts.C1.entry), opSig('spot_audit_request', req(E.receipts.C1.entry)), at), /source_id must be the receipt's source/);
  assert.ok(L.check('spot_audit_request', req(fresh), srcSig('spot_audit_request', req(fresh)), at));
  // not drawn: with the rate at 0 the same receipt is refused (the draw is the published function)
  L.sources.get(E.source).qualification = { ...L.sources.get(E.source).qualification, audit_rate_ppm: 0, post_probation_audit_rate_ppm: 0 };
  assert.match(L.check('spot_audit_request', req(fresh), opSig('spot_audit_request', req(fresh)), at), /not selected by the public spot-audit draw/);
  assert.equal(core.state.spotAuditSelected('0'.repeat(63) + '7', 100_000), true); // the docs' worked example: 83,348
  assert.equal(core.state.spotAuditSelected('0'.repeat(63) + '7', 20_000), false);
});

test('(b) receipts recorded after a failure never count while flagged; receipts recorded before stay counted', () => {
  assert.deepEqual(counted('R1', 'R2', 'R3', 'R4', 'R5', 'R6'), [true, true, true, true, true, true]); // R2 is the failed audit's own receipt
  assert.deepEqual(counted('R7', 'R8', 'R9', 'R10'), [false, false, false, false]);
  for (const k of ['R7', 'R8', 'R9', 'R10']) assert.equal(E.receipts[k].standing, 'source_flagged');
  // a flag is per source: the control source's receipts recorded in the same period count
  assert.deepEqual(counted('C1', 'C2', 'C3'), [true, true, true]);
  assert.equal(E.tool_card[0].verified_jobs, 13);
});

test('(b) "not counted" is identical in counted(), the job rows, the tool score and the rating label; NEGATIVE control without the rule', { skip }, () => {
  const L = ledgerUntil();
  for (const [k, r] of Object.entries(E.receipts)) {
    const rec = L.receipts.get(r.entry);
    const job = L.jobs().find((j) => j.receipt?.hash === r.entry);
    assert.equal(L.counted(rec), r.counted, k);
    assert.equal(job.state, r.counted ? 'terminal' : 'not_counted', k);
    assert.equal(L.countedReceipts().includes(rec), r.counted, k);
  }
  const card = core.views.toolCard(L, E.tool, X.as_of).jobs[0];
  assert.deepEqual([card.verified_jobs, card.score, card.label], [13, '4.8', 'early']);
  const rec = core.views.agentRecord(L, L.receipts.get(E.receipts.R1.entry).body.agent, X.as_of, 'https://x.test');
  assert.equal(rec.by_type.find((t) => t.job_type === 'booking').verified_jobs, 16); // 13 at the audited source + 3 control
  // NEGATIVE: the same chain with the rule switched off counts every receipt and changes the tier.
  const off = ledgerUntil();
  off.receiptInFlaggedPeriod = () => false;
  const c2 = core.views.toolCard(off, E.tool, X.as_of).jobs[0];
  assert.deepEqual([c2.verified_jobs, c2.label === card.label], [18, false]);
});

test('(b) the same chain read under formula v2 (contested work counts as recorded): flagged receipts are still not counted, in counted() and the job rows', { skip }, () => {
  const L = ledgerUntil();
  L.formula = { ...L.formula, v: 2 }; // only the v2 branches of counted() and the job rows are read here
  L.jobsCache = null;
  for (const [k, r] of Object.entries(E.receipts)) {
    assert.equal(L.counted(L.receipts.get(r.entry)), r.counted, `counted ${k}`);
    assert.equal(L.jobs().find((j) => j.receipt?.hash === r.entry).state, r.counted ? 'terminal' : 'not_counted', `job row ${k}`);
  }
  assert.equal(core.views.countedJobs(L, (j) => j.tool === E.tool).length, 13);
});

test('(c) receipts from a flagged period never count, even after a passed re-audit clears the flag', () => {
  const [p1, p2] = E.spot_audits.flagged_periods;
  assert.deepEqual([p1.failed_audits, p1.cleared_by], [[E.audits.a2], E.audits.a3]);
  assert.ok(E.receipts.R7.recorded_at >= p1.from && E.receipts.R10.recorded_at < p1.to);
  assert.deepEqual(counted('R7', 'R8', 'R9', 'R10'), [false, false, false, false]); // a3 (on R7 itself) passed
  assert.deepEqual(counted('R11', 'R12', 'R13', 'R14'), [true, true, true, true]); // recorded after the flag cleared
  assert.equal(p2.to, null);
});

test('(c) a pass clears the flag only for a re-audit requested at or after the failure; NEGATIVE: an earlier request\'s pass does not', { skip }, () => {
  // a1 was requested before a2 failed; its pass (recorded before the failure) never cleared anything.
  const L = ledgerUntil();
  const a1 = L.audits.get(E.audits.a1), a2 = L.audits.get(E.audits.a2), a3 = L.audits.get(E.audits.a3);
  assert.ok(a1.recorded_at < a2.result.recorded_at && a3.recorded_at >= a2.result.recorded_at);
  // Mutate: pretend a3 was requested before the failure. Then nothing clears the flag and R11..R14 stop counting.
  L.audits.get(E.audits.a3).recorded_at = iso(Date.parse(a2.result.recorded_at) - 1000);
  L.flagCache = null;
  assert.equal(L.counted(L.receipts.get(E.receipts.R11.entry)), false);
});

test('(c) a failure and a pass at the same second: the failure comes first, so the pass (requested before it) does not end the flag; core and recompute', { skip }, () => {
  // Mutate a1 into a failure recorded at the very second a3's pass is recorded. Failure first: the latest failure
  // is then that second, a3 was requested before it, so the flag that a2 started never clears. Pass first would
  // instead end a2's flag at that second and start a new one there.
  const L = ledgerUntil();
  const a1 = L.audits.get(E.audits.a1), a3 = L.audits.get(E.audits.a3);
  a1.result = { ...a1.result, result: 'failed', recorded_at: a3.result.recorded_at };
  L.flagCache = null;
  const p = L.flagPeriods(E.source);
  assert.equal(p.length, 1);
  assert.equal(p[0].to, null);
  const { S } = rc.replay(X.entries);
  const r1 = S.audits.get(E.audits.a1), r3 = S.audits.get(E.audits.a3);
  r1.result = { ...r1.result, result: 'failed', recorded_at: r3.result.recorded_at };
  const q = rc.flagPeriods(S, E.source);
  assert.deepEqual(q.map((x) => [x.from, x.to]), p.map((x) => [x.from, x.to]));
});

test('(d) no answer within answer_days (14, a starting value) is a failed audit at the deadline', { skip }, () => {
  assert.equal(core.schema.SPOT_AUDIT.answer_days, 14);
  const a5 = E.spot_audits.audits.find((a) => a.request === E.audits.a5);
  assert.deepEqual([a5.result, a5.state, a5.answer_days], [null, 'failed_no_answer', 14]);
  assert.equal(a5.deadline, iso(Date.parse(a5.requested_at) + 14 * DAY));
  assert.equal(E.spot_audits.flagged_periods[1].from, a5.deadline);
  assert.ok(E.receipts.R17.recorded_at < a5.deadline && E.receipts.R18.recorded_at >= a5.deadline);
  assert.deepEqual(counted('R17', 'R18'), [true, false]);
  assert.equal(E.spot_audits.flagged, true);
  assert.match(E.spot_audits.rule, /14 as a starting value/);
  // NEGATIVE: the core refuses a result at the deadline (the audit has already failed), and accepts one a second before.
  const L = ledgerUntil();
  const a = L.audits.get(E.audits.a5);
  const dl = core.state.auditDeadline(a);
  const body = (t) => ({ v: 1, request: a.hash, result: 'passed', at: t });
  assert.match(L.check('spot_audit_result', body(dl), opSig('spot_audit_result', body(dl)), dl), /answer window closed/);
  const before = iso(Date.parse(dl) - 1000);
  const L2 = ledgerUntil(E.receipts.R18.entry);
  assert.equal(L2.check('spot_audit_result', body(before), opSig('spot_audit_result', body(before)), before), null);
});

test('disputes: only the audited source disputes a failed audit; upheld keeps the flag, removed voids it', { skip }, () => {
  const a2 = E.spot_audits.audits.find((a) => a.request === E.audits.a2);
  const a4 = E.spot_audits.audits.find((a) => a.request === E.audits.a4);
  assert.deepEqual([a2.state, a2.dispute.result], ['failed', 'uphold']);
  assert.deepEqual([a4.state, a4.dispute.result], ['failure_removed', 'remove']);
  assert.deepEqual(counted('R15', 'R16'), [true, true]); // recorded after a4's deadline; its failure was removed
  // NEGATIVE: the same chain without the removal (stop before the dispute) leaves R15 and R16 not counted.
  const before = ledgerUntil(E.disputes.d4);
  assert.deepEqual([E.receipts.R15.entry, E.receipts.R16.entry].map((h) => before.counted(before.receipts.get(h))), [false, false]);
  // Standing: the agent may not dispute; a passed audit and an audit still in its window cannot be disputed.
  const L = ledgerUntil(E.disputes.d4);
  const at = iso(Date.parse(X.entries.find((e) => e.entry_hash === E.disputes.d4).recorded_at));
  const agent = L.receipts.get(E.receipts.R11.entry).body.agent;
  const d = (target, by, extra = {}) => ({ v: 1, target, by, claim: 'audit_result_wrong', proposed_outcome: null, evidence_ref: 'sample-x', at, ...extra });
  const srcId = L.sources.get(E.source).keyId;
  assert.match(L.check('dispute_opened', d(E.audits.a4, agent), [], at), /only the audited source/);
  const a1r = L.audits.get(E.audits.a1).result.hash;
  assert.match(L.check('dispute_opened', d(a1r, srcId), srcSig('dispute_opened', d(a1r, srcId)), at), /only a failed spot audit/);
  assert.match(L.check('dispute_opened', d(E.audits.a4, srcId, { claim: 'outcome_wrong' }), srcSig('dispute_opened', d(E.audits.a4, srcId, { claim: 'outcome_wrong' })), at), /audit_result_wrong/);
  assert.equal(L.check('dispute_opened', d(E.audits.a4, srcId), srcSig('dispute_opened', d(E.audits.a4, srcId)), at), null); // control
  const early = ledgerUntil(E.receipts.R15.entry); // a4 requested, deadline not reached
  const t0 = L.audits.get(E.audits.a4).recorded_at;
  assert.match(early.check('dispute_opened', d(E.audits.a4, srcId, { at: t0 }), srcSig('dispute_opened', d(E.audits.a4, srcId, { at: t0 })), t0), /answer window is still open/);
});

test('disputes: reviewers on a spot-audit dispute are not recorded as favoring the receipt\'s agent (an uphold favors the operator, no party); a remove favors the source', { skip }, () => {
  const L = ledgerUntil(null);
  const { S } = rc.replay(X.entries);
  const agent = L.receipts.get(E.receipts.R11.entry).body.agent;
  const srcId = L.sources.get(E.source).keyId;
  const d2 = L.disputes.get(E.disputes.d2), d4 = L.disputes.get(E.disputes.d4);
  assert.equal(d2.result.result, 'uphold'); assert.equal(d4.result.result, 'remove');
  for (const favors of [L.favors, S.favors]) {
    for (const [, m] of favors) assert.equal(m.get(agent) ?? 0, 0, 'no reviewer favored the audited receipt\'s agent');
    for (const rev of d4.decisions.keys()) assert.equal(favors.get(rev)?.get(srcId) ?? 0, 1, 'a remove decision favored the source');
  }
});

test('recompute agrees from the export alone: the same figures, flagged periods and job states', () => {
  const { S, problems } = rc.replay(X.entries);
  assert.deepEqual(problems, []);
  const out = rc.compute(S, X.as_of).tools[E.tool].booking;
  for (const f of ['verified_jobs', 'score', 'completion_pct', 'avg_seconds']) assert.deepEqual(out[f], E.tool_card[0][f], f);
  assert.deepEqual(rc.flagPeriods(S, E.source).map((p) => [p.from, p.to]), E.spot_audits.flagged_periods.map((p) => [p.from, p.to]));
  const js = rc.jobs(S);
  for (const [k, r] of Object.entries(E.receipts)) assert.equal(js.find((j) => j.key === r.entry).state, E.jobs[k], k);
  // A pass clears the flag only for a re-audit requested at or after the failure: with a3 requested earlier, one open period.
  const S2 = rc.replay(X.entries).S;
  S2.audits.get(E.audits.a3).recorded_at = iso(Date.parse(E.spot_audits.flagged_periods[0].from) - 1000);
  assert.deepEqual(rc.flagPeriods(S2, E.source).map((p) => [p.from, p.to]), [[E.spot_audits.flagged_periods[0].from, null]]);
  // NEGATIVE: an export with a spot_audit_result moved past its deadline is reported.
  const bad = structuredClone(X.entries);
  const i = bad.findIndex((e) => e.kind === 'spot_audit_result');
  bad[i].recorded_at = '2027-01-01T00:00:00Z';
  assert.ok(rc.replay(bad).problems.some((p) => /spot_audit_result\): recorded at or after the answer deadline/.test(p)));
});
