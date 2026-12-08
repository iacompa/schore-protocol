// Spot-audit follow-up (DRAFT, owner decisions 2026-12-07; spec 12 §4 item 5), one test per rule plus negative
// controls, on vectors/spot-audit.json (a SAMPLE chain; see vectors/generate-spot-audit.mjs for its story).
//   (a)   spot_audit_request / spot_audit_result: operator entries, public, checkable, no evidence content
//   (5.1) every receipt the public draw selects gets a request, appended by the ledger as a follow-up; a drawn
//         receipt with no request is a missing follow-up and shows as a skipped audit
//   (b)   receipts recorded while the source is flagged count toward nothing, identically in counted(), the job
//         rows, scores and rating tiers; receipts recorded before stay
//   (c)   receipts of a flagged period never count, even after a passed re-audit; only a re-audit requested at or
//         after the failure clears the flag
//   (d)   no answer within answer_days (14, a starting value) is a failed audit at the deadline
//   (5.4) a receipt whose job finished while the source was flagged never counts, whenever it is recorded
//   (5.6) a failed audit returns the source to probation (the probation rate applies again for probation_days)
//   (5.7) one dispute per audit; either the source or the operator may appeal the panel's decision once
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
const entry = (h) => X.entries.find((e) => e.entry_hash === h);
const DRAWN = ['R1', 'R2', 'R3', 'R4', 'H1', 'R5', 'R6', 'R8', 'R9'];
const NOT_DRAWN = ['R7', 'R10', 'C1', 'C2', 'C3'];

/** The chain replayed through the core up to (not including) the entry with this hash, or all of it. */
function ledgerUntil(hash) {
  const n = hash ? X.entries.findIndex((e) => e.entry_hash === hash) : X.entries.length;
  return H.replay(core, X.entries.slice(0, n)).L;
}
/** Re-links a list of signed entries into a chain (seq, prev_hash, entry_hash); signatures cover bodies only. */
function rechain(list) {
  let prev = '0'.repeat(64);
  return list.map((e, i) => {
    const env = { seq: i + 1, kind: e.kind, recorded_at: e.recorded_at, body: e.body, signatures: e.signatures };
    const out = { ...env, prev_hash: prev, entry_hash: rc.entryHashOf(prev, env) };
    prev = out.entry_hash;
    return out;
  });
}
/** The chain up to R1's countersign with R1's automatic request left out (a skipped audit). */
function withoutR1Request() {
  const cs = X.entries.findIndex((e) => e.kind === 'countersign' && e.body.receipt === E.receipts.R1.entry);
  return rechain(X.entries.slice(0, cs + 1).filter((e) => e.entry_hash !== E.audits.R1));
}
const opSig = (kind, body) => { const k = G.sampleKey('operator'); return [{ role: 'operator', key: k.pub, sig: sign(null, core.crypto.signingMessage(kind, body), k.key).toString('base64url') }]; };
const srcSig = (kind, body) => { const k = G.sampleKey('source'); return [{ role: 'source', key: k.pub, sig: sign(null, core.crypto.signingMessage(kind, body), k.key).toString('base64url') }]; };

test('the generator rebuilds vectors/spot-audit.json byte for byte', { skip }, () => {
  assert.equal(JSON.stringify(G.build(), null, 1) + '\n', TEXT);
});

test('(a) every entry passes entry.schema.json and the reference core; both kinds are operator-signed and carry no evidence content', { skip }, () => {
  for (const e of X.entries) assert.deepEqual(validate('entry.schema.json', e), [], `seq ${e.seq}`);
  assert.deepEqual(H.replay(core, X.entries).problems, []);
  const sa = X.entries.filter((e) => e.kind.startsWith('spot_audit_'));
  assert.deepEqual([sa.filter((e) => e.kind === 'spot_audit_request').length, sa.filter((e) => e.kind === 'spot_audit_result').length], [9, 8]);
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

test('(5.1) every drawn receipt gets its request as an operator follow-up, right after the receipt; receipts the draw does not select get none', { skip }, () => {
  for (const k of DRAWN) {
    const i = X.entries.findIndex((e) => e.entry_hash === E.receipts[k].entry);
    assert.equal(E.receipts[k].requested, E.audits[k], k);
    assert.deepEqual([X.entries[i + 1].kind, X.entries[i + 1].body.receipt], ['spot_audit_request', E.receipts[k].entry], `${k}: the request follows its receipt`);
  }
  for (const k of NOT_DRAWN) assert.equal(E.receipts[k].requested, null, k);
  assert.ok(core.automation.FOLLOW_UP_KINDS.has('spot_audit_request'));
  assert.deepEqual(E.spot_audits.skipped, []);
  // Each request is exactly the follow-up the rules compute just before it (so the operator cannot pick).
  for (const k of DRAWN) {
    const L = ledgerUntil(E.audits[k]);
    assert.equal(core.automation.isExpectedFollowUp(L, 'spot_audit_request', entry(E.audits[k]).body), true, k);
  }
});

test('(5.1) NEGATIVE: a drawn receipt with no request is a missing follow-up (core and recompute) and a skipped audit in the reads', { skip }, () => {
  const chain = withoutR1Request();
  assert.ok(H.replay(core, chain).problems.some((p) => /missing follow-up spot_audit_request/.test(p)), 'core');
  assert.ok(rc.replay(chain).problems.some((p) => /missing follow-up spot_audit_request/.test(p)), 'recompute');
  const L = H.replay(core, chain).L;
  const sa = core.views.spotAudits(L, E.source, chain.at(-1).recorded_at);
  assert.deepEqual(sa.skipped, [E.receipts.R1.entry]);
  // control: the full chain has none of these problems and nothing skipped
  assert.deepEqual(rc.replay(X.entries).problems, []);
});

test('(5.1) the core refuses a request the rules do not compute, and a non-operator signature', { skip }, () => {
  const chain = withoutR1Request();
  const L = H.replay(core, chain).L;
  const at = iso(Date.parse(chain.at(-1).recorded_at) + 60_000);
  const req = (receipt, extra = {}) => ({ v: 1, receipt, source_id: E.source, answer_days: 14, at, ...extra });
  const fresh = E.receipts.R1.entry;
  assert.equal(L.check('spot_audit_request', req(fresh), opSig('spot_audit_request', req(fresh)), at), null); // control
  assert.match(L.check('spot_audit_request', req(fresh, { answer_days: 30 }), opSig('spot_audit_request', req(fresh, { answer_days: 30 })), at), /answer window is 14 days/);
  assert.ok(L.check('spot_audit_request', req(fresh), srcSig('spot_audit_request', req(fresh)), at));
  const F = ledgerUntil();
  const t = iso(Date.parse(X.entries.at(-1).recorded_at) + 60_000);
  const r = (receipt, extra = {}) => ({ v: 1, receipt, source_id: E.source, answer_days: 14, at: t, ...extra });
  assert.match(F.check('spot_audit_request', r(E.receipts.R1.entry), opSig('spot_audit_request', r(E.receipts.R1.entry)), t), /already has a spot-audit request/);
  assert.match(F.check('spot_audit_request', r(E.receipts.R7.entry), opSig('spot_audit_request', r(E.receipts.R7.entry)), t), /not selected by the public spot-audit draw/);
  const c = r(E.receipts.C1.entry, { source_id: 'sample-sa-control' });
  assert.match(F.check('spot_audit_request', c, opSig('spot_audit_request', c), t), /qualification terms/);
  assert.match(F.check('spot_audit_request', r(E.receipts.C1.entry), opSig('spot_audit_request', r(E.receipts.C1.entry)), t), /source_id must be the receipt's source/);
  assert.equal(core.state.spotAuditSelected('0'.repeat(63) + '7', 100_000), true); // the docs' worked example: 83,348
  assert.equal(core.state.spotAuditSelected('0'.repeat(63) + '7', 20_000), false);
});

test('(b) receipts recorded while flagged never count; receipts recorded before stay counted; a flag is per source', () => {
  assert.deepEqual(counted('R1', 'R2', 'R3'), [true, true, true]); // R3 is the failed audit's own receipt
  assert.deepEqual(counted('R4', 'R8'), [false, false]);
  for (const k of ['R4', 'R8']) assert.equal(E.receipts[k].standing, 'source_flagged');
  assert.deepEqual(counted('C1', 'C2', 'C3'), [true, true, true]);
  assert.equal(E.tool_card[0].verified_jobs, 8);
});

test('(b) "not counted" is identical in counted(), the job rows, the tool score; NEGATIVE control without the rule', { skip }, () => {
  const L = ledgerUntil();
  for (const [k, r] of Object.entries(E.receipts)) {
    const rec = L.receipts.get(r.entry);
    const job = L.jobs().find((j) => j.receipt?.hash === r.entry);
    assert.equal(L.counted(rec), r.counted, k);
    assert.equal(job.state, r.counted ? 'terminal' : 'not_counted', k);
    assert.equal(L.countedReceipts().includes(rec), r.counted, k);
  }
  const card = core.views.toolCard(L, E.tool, X.as_of).jobs[0];
  assert.deepEqual([card.verified_jobs, card.score, card.label], [8, '4.8', 'early']);
  const off = ledgerUntil();
  off.receiptInFlaggedPeriod = () => false;
  assert.equal(core.views.toolCard(off, E.tool, X.as_of).jobs[0].verified_jobs, 11); // R4, H1 and R8 would count
});

test('(b) the same chain read under formula v2 (contested work counts as recorded): flagged receipts are still not counted', { skip }, () => {
  const L = ledgerUntil();
  L.formula = { ...L.formula, v: 2 }; // only the v2 branches of counted() and the job rows are read here
  L.jobsCache = null;
  for (const [k, r] of Object.entries(E.receipts)) {
    assert.equal(L.counted(L.receipts.get(r.entry)), r.counted, `counted ${k}`);
    assert.equal(L.jobs().find((j) => j.receipt?.hash === r.entry).state, r.counted ? 'terminal' : 'not_counted', `job row ${k}`);
  }
  assert.equal(core.views.countedJobs(L, (j) => j.tool === E.tool).length, 8);
});

test('(c) a pass clears the flag only for a re-audit requested at or after the failure; NEGATIVE: an earlier request\'s pass does not', { skip }, () => {
  const [p1] = E.spot_audits.flagged_periods;
  assert.deepEqual([p1.from, p1.failed_audits, p1.cleared_by], [E.failures.F1, [E.audits.R3], E.audits.R4]);
  const L = ledgerUntil();
  const a2 = L.audits.get(E.audits.R2), a4 = L.audits.get(E.audits.R4);
  assert.ok(a2.recorded_at < E.failures.F1 && a2.result.recorded_at > E.failures.F1, 'R2 was requested before F1 and passed after it');
  assert.ok(a4.recorded_at >= E.failures.F1);
  assert.deepEqual(counted('R5'), [true]);
  // Mutate: R4's re-audit requested before the failure. Then nothing clears the flag before F2 and R5 stops counting.
  a4.recorded_at = iso(Date.parse(E.failures.F1) - 1000);
  L.flagCache = null;
  assert.equal(L.counted(L.receipts.get(E.receipts.R5.entry)), false);
});

test('(c) a failure and a pass at the same second: the failure comes first, so the pass (requested before it) does not end the flag; core and recompute', { skip }, () => {
  const L = ledgerUntil();
  const a1 = L.audits.get(E.audits.R1), a4 = L.audits.get(E.audits.R4);
  a1.result = { ...a1.result, result: 'failed', recorded_at: a4.result.recorded_at };
  L.flagCache = null; L.probationCache = null;
  const p = L.flagPeriods(E.source);
  assert.equal(p[0].from, E.failures.F1);
  assert.ok(p[0].to > a4.result.recorded_at, 'F1\'s flag does not clear at R4\'s pass'); // a later re-audit clears it
  const { S } = rc.replay(X.entries);
  const r1 = S.audits.get(E.audits.R1), r4 = S.audits.get(E.audits.R4);
  r1.result = { ...r1.result, result: 'failed', recorded_at: r4.result.recorded_at };
  assert.deepEqual(rc.flagPeriods(S, E.source).map((x) => [x.from, x.to]), p.map((x) => [x.from, x.to]));
});

test('(d) no answer within answer_days (14, a starting value) is a failed audit at the deadline', { skip }, () => {
  assert.equal(core.schema.SPOT_AUDIT.answer_days, 14);
  const a6 = E.spot_audits.audits.find((a) => a.request === E.audits.R6);
  assert.deepEqual([a6.result, a6.state, a6.answer_days], [null, 'failed_no_answer', 14]);
  assert.equal(a6.deadline, iso(Date.parse(a6.requested_at) + 14 * DAY));
  assert.deepEqual([E.failures.F2, E.spot_audits.flagged_periods[1].from], [a6.deadline, a6.deadline]);
  assert.ok(E.receipts.R7.recorded_at < a6.deadline && E.receipts.R8.recorded_at >= a6.deadline);
  assert.deepEqual(counted('R7', 'R8'), [true, false]);
  assert.match(E.spot_audits.rule, /14 as a starting value/);
  // NEGATIVE: the core refuses a result at the deadline (the audit has already failed), and accepts one a second before.
  const L = ledgerUntil();
  const a = L.audits.get(E.audits.R6);
  const dl = core.state.auditDeadline(a);
  const body = (t) => ({ v: 1, request: a.hash, result: 'passed', at: t });
  assert.match(L.check('spot_audit_result', body(dl), opSig('spot_audit_result', body(dl)), dl), /answer window closed/);
  const before = iso(Date.parse(dl) - 1000);
  const L2 = ledgerUntil(E.receipts.R8.entry);
  assert.equal(L2.check('spot_audit_result', body(before), opSig('spot_audit_result', body(before)), before), null);
});

test('(5.4) a job that finished while the source was flagged never counts, even recorded after the flag cleared; NEGATIVE without the finish-time rule', { skip }, () => {
  const [p1] = E.spot_audits.flagged_periods;
  const h1 = E.receipts.H1;
  assert.ok(h1.recorded_at >= p1.to, 'H1 is recorded after the flag cleared');
  assert.ok(h1.finished_at >= p1.from && h1.finished_at < p1.to, 'its job finished while flagged');
  assert.deepEqual([h1.counted, h1.standing, E.jobs.H1], [false, 'source_flagged', 'not_counted']);
  assert.deepEqual(counted('R5'), [true]); // recorded and finished after the flag cleared
  const L = ledgerUntil();
  assert.deepEqual([L.counted(L.receipts.get(h1.entry)), L.standing(L.receipts.get(h1.entry))], [false, 'source_flagged']);
  assert.equal(rc.jobs(rc.replay(X.entries).S).find((j) => j.key === h1.entry).state, 'not_counted');
  L.receiptInFlaggedPeriod = (r) => L.sourceFlaggedAt(r.body.source_id, r.recorded_at); // recorded time only
  assert.equal(L.counted(L.receipts.get(h1.entry)), true, 'judged by recorded time alone, H1 would count');
});

test('(5.6) a failed audit returns the source to probation: the probation rate applies again for probation_days', { skip }, () => {
  const pp = E.spot_audits.probation_periods;
  assert.deepEqual(pp.map((p) => [p.reason, p.audit]), [['approval', null], ['failed_audit', E.audits.R3], ['failed_audit', E.audits.R6]]);
  assert.deepEqual([pp[1].from, pp[2].from], [E.failures.F1, E.failures.F2]);
  for (const p of pp) assert.equal(Date.parse(p.to) - Date.parse(p.from), E.probation_days * DAY);
  // R6: after the first probation, inside F1's: drawn. R7: between F1's and F2's: not drawn. R8, R9: inside F2's. R10: after all.
  const inP = (t) => pp.some((p) => p.from <= t && t < p.to);
  assert.deepEqual(['R6', 'R7', 'R8', 'R9', 'R10'].map((k) => inP(E.receipts[k].recorded_at)), [true, false, true, true, false]);
  assert.ok(E.receipts.R6.recorded_at >= pp[0].to);
  assert.deepEqual(['R6', 'R7', 'R8', 'R9', 'R10'].map((k) => E.receipts[k].requested !== null), [true, false, true, true, false]);
  assert.deepEqual(E.source_status.probation, { reason: 'failed_audit', until: pp[2].to });
  // NEGATIVE: with only the first probation, R6 is not drawn: its request is refused and not computed.
  const L = ledgerUntil(E.audits.R6);
  const first = L.probationPeriods(E.source).slice(0, 1);
  L.probationPeriods = () => first;
  const b = entry(E.audits.R6).body;
  assert.match(L.check('spot_audit_request', b, opSig('spot_audit_request', b), entry(E.audits.R6).recorded_at), /not selected by the public spot-audit draw/);
  assert.equal(core.automation.followUps(L, b.at).some((f) => f.kind === 'spot_audit_request'), false);
});

test('(5.6) a removed failure restarts no probation; the operator\'s appeal that restores it restores the probation', { skip }, () => {
  const ap = X.entries.find((e) => e.kind === 'appeal' && e.body.dispute === E.disputes.d6);
  const L = ledgerUntil(ap.entry_hash); // d6 resolved remove, not yet appealed
  assert.equal(L.disputes.get(E.disputes.d6).result.result, 'remove');
  // (An unanswered request's deadline lies ahead of this point; only periods begun by now are read.)
  const begun = (ps) => ps.filter((p) => p.from <= ap.recorded_at);
  assert.deepEqual(begun(L.probationPeriods(E.source)).map((p) => p.audit), [null, E.audits.R3]);
  assert.equal(begun(L.flagPeriods(E.source)).length, 1);
  // A decision stands until the appeal's panel decides: right after the operator's appeal, and with its panel
  // drawn but undecided, the failure is still void (an appeal alone cannot flag a source again).
  const r2 = X.entries.find((e) => e.kind === 'dispute_resolved' && e.body.dispute === E.disputes.d6 && e.body.round === 2);
  for (const L2 of [ledgerUntil(X.entries[X.entries.indexOf(ap) + 1].entry_hash), ledgerUntil(r2.entry_hash)]) {
    assert.notEqual(L2.disputes.get(E.disputes.d6).status, 'resolved');
    assert.deepEqual(begun(L2.probationPeriods(E.source)).map((p) => p.audit), [null, E.audits.R3]);
    assert.equal(L2.auditFailedAt(L2.audits.get(E.audits.R6)), null);
  }
  const { S: S2 } = rc.replay(X.entries.slice(0, X.entries.indexOf(r2)));
  assert.deepEqual(rc.probationPeriods(S2, E.source).filter((p) => p.from <= r2.recorded_at).map((p) => p.from), [E.spot_audits.probation_periods[0].from, E.failures.F1], 'recompute: still void while round 2 is undecided');
  assert.deepEqual(ledgerUntil().probationPeriods(E.source).map((p) => p.audit), [null, E.audits.R3, E.audits.R6]);
  const { S } = rc.replay(X.entries);
  assert.deepEqual(rc.probationPeriods(S, E.source).map((p) => [p.from, p.to]), E.spot_audits.probation_periods.map((p) => [p.from, p.to]));
});

test('(5.7) one dispute per audit: a second dispute is refused, appeal the decision instead; control: the first is accepted', { skip }, () => {
  const d3e = entry(E.disputes.d3);
  const L0 = ledgerUntil(E.disputes.d3);
  const srcId = L0.sources.get(E.source).keyId;
  const d = (target, at) => ({ v: 1, target, by: srcId, claim: 'audit_result_wrong', proposed_outcome: null, evidence_ref: 'sample-x', at });
  assert.equal(L0.check('dispute_opened', d3e.body, d3e.signatures, d3e.recorded_at), null); // control
  const L = ledgerUntil();
  const at = iso(Date.parse(X.entries.at(-1).recorded_at) + 60_000);
  for (const target of [E.results.a3r, E.audits.R6]) {
    assert.match(L.check('dispute_opened', d(target, at), srcSig('dispute_opened', d(target, at)), at), /a spot audit can be disputed once/, target);
  }
  // NEGATIVE (recompute, from the export alone): the same dispute opened again 30 seconds later.
  const bad = structuredClone(X.entries);
  const i = bad.findIndex((e) => e.entry_hash === E.disputes.d3);
  bad.splice(i + 1, 0, { ...structuredClone(bad[i]), recorded_at: iso(Date.parse(bad[i].recorded_at) + 30_000) });
  assert.ok(rc.replay(rechain(bad)).problems.some((p) => p.startsWith(`seq ${i + 2} (dispute_opened): a spot audit can be disputed once`)));
  // Standing still holds: the agent may not dispute; a passed audit cannot be disputed.
  const agent = L.receipts.get(E.receipts.R1.entry).body.agent;
  assert.match(L0.check('dispute_opened', { ...d3e.body, by: agent }, [], d3e.recorded_at), /only the audited source/);
  const a1r = L.audits.get(E.audits.R1).result.hash;
  assert.match(L.check('dispute_opened', d(a1r, at), srcSig('dispute_opened', d(a1r, at)), at), /only a failed spot audit/);
});

test('(5.7) either side appeals once: the source (d3) and the operator (d6); a second appeal and an agent appeal are refused', { skip }, () => {
  const [ap3, ap6] = X.entries.filter((e) => e.kind === 'appeal');
  assert.deepEqual([ap3.body.dispute, ap3.signatures.map((s) => s.role)], [E.disputes.d3, ['source']]);
  assert.deepEqual([ap6.body.dispute, ap6.signatures.map((s) => s.role)], [E.disputes.d6, ['operator']]);
  const a3 = E.spot_audits.audits.find((a) => a.request === E.audits.R3), a6 = E.spot_audits.audits.find((a) => a.request === E.audits.R6);
  assert.deepEqual([a3.state, a3.dispute.result, a6.state, a6.dispute.result], ['failed', 'uphold', 'failed_no_answer', 'uphold']);
  // control: each appeal is accepted just before it was recorded
  for (const ap of [ap3, ap6]) assert.equal(ledgerUntil(ap.entry_hash).check('appeal', ap.body, ap.signatures, ap.recorded_at), null);
  const L = ledgerUntil();
  const at = iso(Date.parse(X.entries.at(-1).recorded_at) + 60_000);
  const opId = core.crypto.keyIdFromPub(G.sampleKey('operator').pub);
  const srcId = L.sources.get(E.source).keyId;
  // NEGATIVE: round 2 is final, whoever asks.
  for (const [dis, by, sigf] of [[E.disputes.d3, opId, opSig], [E.disputes.d6, srcId, srcSig]]) {
    const b = { v: 1, dispute: dis, by, evidence_ref: 'sample-x', at };
    assert.match(L.check('appeal', b, sigf('appeal', b), at), /appealed once/);
  }
  // NEGATIVE: the receipt's agent is not a party to a spot-audit dispute.
  const L6 = ledgerUntil(ap6.entry_hash);
  const agent = L6.receipts.get(E.receipts.R6.entry).body.agent;
  assert.match(L6.check('appeal', { ...ap6.body, by: agent }, [], ap6.recorded_at), /only the audited source or the operator/);
  // NEGATIVE (recompute, from the export alone): an appeal whose body names the source but only the operator signed.
  const bad = structuredClone(X.entries);
  const i = bad.findIndex((e) => e.entry_hash === ap6.entry_hash);
  bad[i].body.by = srcId;
  assert.ok(rc.replay(rechain(bad)).problems.some((p) => p.startsWith(`seq ${i + 1} (appeal)`)));
});

test('disputes: reviewers on a spot-audit dispute never favor the receipt\'s agent; a remove decision favors the source', { skip }, () => {
  const L = ledgerUntil();
  const { S } = rc.replay(X.entries);
  const agent = L.receipts.get(E.receipts.R1.entry).body.agent;
  const srcId = L.sources.get(E.source).keyId;
  const ap6 = X.entries.find((e) => e.kind === 'appeal' && e.body.dispute === E.disputes.d6);
  const round1 = X.entries.filter((e) => e.kind === 'review_decision' && e.body.dispute === E.disputes.d6 && e.seq < ap6.seq).map((e) => e.body.reviewer);
  assert.equal(round1.length, 2); // two of three remove decisions resolve it
  for (const favors of [L.favors, S.favors]) {
    for (const [, m] of favors) assert.equal(m.get(agent) ?? 0, 0, 'no reviewer favored the audited receipt\'s agent');
    for (const rev of round1) assert.equal(favors.get(rev)?.get(srcId) ?? 0, 1, 'a round-1 remove favored the source');
  }
});

test('recompute agrees from the export alone: the same figures, flagged and probation periods and job states', () => {
  const { S, problems } = rc.replay(X.entries);
  assert.deepEqual(problems, []);
  const out = rc.compute(S, X.as_of).tools[E.tool].booking;
  for (const f of ['verified_jobs', 'score', 'completion_pct', 'avg_seconds']) assert.deepEqual(out[f], E.tool_card[0][f], f);
  assert.deepEqual(rc.flagPeriods(S, E.source).map((p) => [p.from, p.to]), E.spot_audits.flagged_periods.map((p) => [p.from, p.to]));
  assert.deepEqual(rc.probationPeriods(S, E.source).map((p) => [p.from, p.to]), E.spot_audits.probation_periods.map((p) => [p.from, p.to]));
  const js = rc.jobs(S);
  for (const [k, r] of Object.entries(E.receipts)) assert.equal(js.find((j) => j.key === r.entry).state, E.jobs[k], k);
  // NEGATIVE: an export with a spot_audit_result moved past its deadline is reported.
  const bad = structuredClone(X.entries);
  const i = bad.findIndex((e) => e.kind === 'spot_audit_result');
  bad[i].recorded_at = '2027-01-01T00:00:00Z';
  assert.ok(rc.replay(bad).problems.some((p) => /spot_audit_result\): recorded at or after the answer deadline/.test(p)));
});
