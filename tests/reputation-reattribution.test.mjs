// No work can move between identities (spec 02 §9.3 item 5). Each attempt
// listed there is made against the formula v2 SAMPLE ledger with valid signatures, and the reference
// core refuses it with the rule's own message. Each attempt has a valid twin that differs only
// in the point the rule is about, and the core accepts the twin: the refusal comes from that
// rule, not from some other defect in the attempt (the negative control).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sign } from 'node:crypto';

const ts = !!process.features.typescript;
const skip = !ts && 'this Node does not run .ts files (needs 22.18+ or 23.6+)';
const H = ts ? await import('../reference/js/replay.mjs') : null;
const core = ts ? await H.loadCore() : null;
const G = ts ? await import('../vectors/generate-sample-ledger-v2.mjs') : null;

const entries = ts ? H.parseNdjson(readFileSync(new URL('../vectors/sample-ledger-v2.ndjson', import.meta.url), 'utf8')) : [];
const K = (n) => G.sampleKey(n);
const agent = (n) => K(n + ':working');
const sig = (k, role, kind, body) => ({ role, key: k.pub, sig: sign(null, core.crypto.signingMessage(kind, body), k.key).toString('base64url') });
const SRC_A = 'sample-v2-source-a';
const AT = '2026-08-30T12:00:00Z'; // after the last entry of the sample chain

const state = (stopBefore) => H.replay(core, entries, stopBefore === undefined ? {} : { stopBefore }).L;
const starts = (L, who) => L.startOrder.map((h) => L.starts.get(h)).filter((s) => s.body.agent === agent(who).id);
const receiptBody = (st, who, extra = {}) => ({
  v: 2, start: st.hash, receipt_id: `sample-v2-attempt-${Math.abs(hashCode(st.hash + who + JSON.stringify(extra))) % 100000}`, source_id: SRC_A, agent: agent(who).id,
  tool: 'sample-v2-booking', tool_version: '1.0', job_type: 'booking', outcome: 'completed', duration_sec: 60, tool_calls: 3, tokens: 500,
  runtime: { software: 'sample-runtime', software_version: null, model: 'sample-model' }, proof: 'sample-v2-attempt-proof',
  finished_at: AT, source: 'production', task_id: null, terms: { profile: 'booking/v1', countersign_days: 7 }, ...extra,
});
function hashCode(s) { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0; return h; }
const asSource = (kind, b) => [sig(K('source-a'), 'source', kind, b)];
const startBody = (who, started_at, extra = {}) => ({
  v: 1, start_id: `sample-v2-attempt-start-${started_at.replace(/\D/g, '')}`, source_id: SRC_A, agent: agent(who).id, tool: 'sample-v2-booking', job_type: 'booking',
  counterparty: G.counterpartyPseudonym(SRC_A, 'sample-business-attempt'), terms: { profile: 'booking/v1', countersign_days: 7, complete_days: 7 }, started_at, ...extra,
});

const NAMES = ['steady', 'improver', 'veteran', 'lapser', 'ring-1', 'ring-2', 'control', 'predecessor', 'successor', 'org'];
const agentKeyOf = (kid) => agent(NAMES.find((n) => agent(n).id === kid));

let L;
const final = () => (L ??= state());

test('1. a v2 receipt naming another agent\'s start is refused; the same receipt for the start\'s own agent is accepted', { skip }, () => {
  const L = final();
  const open = starts(L, 'steady').find((s) => !s.receipt && !s.lapse);
  assert.ok(open, 'the sample chain ends with one open start of the steady agent');
  const bad = receiptBody(open, 'improver');
  assert.match(L.check('receipt', bad, asSource('receipt', bad), AT), /belongs to another agent/);
  const ok = receiptBody(open, 'steady');
  assert.equal(L.check('receipt', ok, asSource('receipt', ok), AT), null);
});

test('2. a second receipt on one start is refused; a first receipt on an open start is accepted', { skip }, () => {
  const L = final();
  const done = starts(L, 'steady').find((s) => s.receipt);
  const bad = receiptBody(done, 'steady', { finished_at: '2026-08-30T11:00:00Z' });
  assert.equal(L.check('receipt', bad, asSource('receipt', bad), AT), 'this job already has an outcome receipt');
  const open = starts(L, 'steady').find((s) => !s.receipt && !s.lapse);
  const ok = receiptBody(open, 'steady', { finished_at: '2026-08-30T11:00:00Z' });
  assert.equal(L.check('receipt', ok, asSource('receipt', ok), AT), null);
});

test('3. a receipt on a lapsed (abandoned) start is refused, and so is one recorded after the completion deadline before the lapse is appended; the same receipt before the deadline is accepted', { skip }, () => {
  const L = final();
  const lapsed = starts(L, 'lapser').find((s) => s.lapse && !L.lapses.get(s.lapse).disputes.length);
  const lapse = L.lapses.get(lapsed.lapse);
  const deadline = core.state.jobDeadline(lapsed);
  const shift = (t, s) => new Date(Date.parse(t) + s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const late = receiptBody(lapsed, 'lapser', { finished_at: lapse.at });
  assert.equal(L.check('receipt', late, asSource('receipt', late), AT), `job lapsed (abandoned) at ${lapse.at}; to contest it, dispute the lapse with evidence`);
  // Before the lapse entry exists, the deadline alone refuses it (02 §9.3).
  const before = state(lapse.seq);
  assert.equal(before.check('receipt', late, asSource('receipt', late), deadline), `job's completion window closed at ${deadline}; it is lapsed (abandoned). To contest it, dispute the lapse with evidence.`);
  // The twin: finished and recorded one minute before the deadline.
  const ok = receiptBody(lapsed, 'lapser', { finished_at: shift(deadline, -120) });
  assert.equal(before.check('receipt', ok, asSource('receipt', ok), shift(deadline, -60)), null);
});

test('4. a job_started whose agent signature is another agent\'s key is refused; signed by the named agent it is accepted', { skip }, () => {
  const L = final();
  const b = startBody('steady', AT);
  assert.equal(L.check('job_started', b, [...asSource('job_started', b), sig(agent('improver'), 'agent', 'job_started', b)], AT), 'agent signature names the wrong key');
  // A source alone cannot start a job in the agent's name.
  assert.equal(L.check('job_started', b, asSource('job_started', b), AT), 'expected 2 signature(s): source, agent');
  assert.equal(L.check('job_started', b, [...asSource('job_started', b), sig(agent('steady'), 'agent', 'job_started', b)], AT), null);
});

test('5. a handoff cannot move a start or a receipt to another agent; a handoff that links a receipt to its own agent is accepted', { skip }, () => {
  const L = final();
  const signHandoff = (b) => [sig(agentKeyOf(b.from), 'from', 'handoff', b), sig(agentKeyOf(b.to), 'to', 'handoff', b)];
  const open = starts(L, 'steady').find((s) => !s.receipt && !s.lapse);
  const startMove = { v: 1, from: agent('steady').id, to: agent('improver').id, receipt: open.hash, at: AT };
  assert.equal(L.check('handoff', startMove, signHandoff(startMove), AT), 'handoff receipt must belong to the receiving agent');
  const r = L.receipts.get(starts(L, 'steady').find((s) => s.receipt).receipt);
  const receiptMove = { v: 1, from: agent('steady').id, to: agent('improver').id, receipt: r.hash, at: AT };
  assert.equal(L.check('handoff', receiptMove, signHandoff(receiptMove), AT), 'handoff receipt must belong to the receiving agent');
  // The twin: the receipt stays the steady agent's; the improver is recorded as the referrer.
  const link = { v: 1, from: agent('improver').id, to: agent('steady').id, receipt: r.hash, at: AT };
  assert.equal(L.check('handoff', link, signHandoff(link), AT), null);
});

test('6. a job_lapsed naming another agent is refused; naming the start\'s agent it is the computed follow-up and is accepted', { skip }, () => {
  const L = final();
  const open = starts(L, 'steady').find((s) => !s.receipt && !s.lapse);
  const at = core.state.jobDeadline(open);
  const bad = { v: 1, start: open.hash, agent: agent('improver').id, complete_days: open.body.terms.complete_days, at };
  const op = (b) => [sig(K('operator'), 'operator', 'job_lapsed', b)];
  assert.equal(L.check('job_lapsed', bad, op(bad), at), 'a lapse must name the start\'s agent');
  const ok = { ...bad, agent: agent('steady').id };
  assert.equal(L.check('job_lapsed', ok, op(ok), at), null);
  assert.equal(core.automation.isExpectedFollowUp(L, 'job_lapsed', ok), true);
  assert.equal(core.automation.isExpectedFollowUp(L, 'job_lapsed', bad), false);
});

test('7. a back-dated (or forward-dated) job_started is refused; one started within 10 minutes of recording is accepted', { skip }, () => {
  const L = final();
  const signed = (b) => [...asSource('job_started', b), sig(agent('steady'), 'agent', 'job_started', b)];
  const minus = (s) => new Date(Date.parse(AT) - s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  for (const off of [3600, 601, -601]) {
    const b = startBody('steady', minus(off));
    assert.equal(L.check('job_started', b, signed(b), AT), 'started_at must be within 10 minutes of when the start is recorded', `offset ${off}s`);
  }
  for (const off of [600, 0, -600]) {
    const b = startBody('steady', minus(off));
    assert.equal(L.check('job_started', b, signed(b), AT), null, `offset ${off}s`);
  }
});

test('8. a job_started naming the agent itself as counterparty is refused; another identity is accepted only with its own signature', { skip }, () => {
  const L = final();
  const signed = (b) => [...asSource('job_started', b), sig(agent('steady'), 'agent', 'job_started', b)];
  const self = startBody('steady', AT, { counterparty: agent('steady').id });
  assert.equal(L.check('job_started', self, [...signed(self), sig(agent('steady'), 'counterparty', 'job_started', self)], AT), 'counterparty may not be the agent itself');
  const other = startBody('steady', AT, { counterparty: agent('control').id });
  // An identity cannot be named as counterparty without its consent (02 §9.1).
  assert.equal(L.check('job_started', other, signed(other), AT), 'expected 3 signature(s): source, agent, counterparty');
  assert.notEqual(L.check('job_started', other, [...signed(other), sig(agent('improver'), 'counterparty', 'job_started', other)], AT), null);
  assert.equal(L.check('job_started', other, [...signed(other), sig(agent('control'), 'counterparty', 'job_started', other)], AT), null);
  // A cp_ pseudonym needs no third signature.
  const pseud = startBody('steady', AT);
  assert.equal(L.check('job_started', pseud, signed(pseud), AT), null);
});
