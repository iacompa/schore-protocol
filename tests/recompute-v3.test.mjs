// The recompute tool on formula v3 features (drift row 93): the attested basis, claims, engagements and their
// follow-ups, re-derived independently of the JS reference core. On the SAMPLE chain vectors/sample-ledger-v3.ndjson
// recompute reports no problem and its job rows agree with the core's on state and contested. For each version 3
// kind it supports, a forced-bad entry (signed with the right keys, so only the rule can refuse it) is refused by the
// core and by recompute with the same first problem text. Every key and value here is SAMPLE data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sign } from 'node:crypto';
import * as rc from '../tools/recompute/recompute.mjs';
import { builder, pythonCheck, pythonAvailable } from './helpers/spot-audit-builder.mjs';

const ts = !!process.features.typescript;
const skip = !ts && 'this Node does not run .ts files (needs 22.18+ or 23.6+)';
const H = ts ? await import('../reference/js/replay.mjs') : null;
const core = ts ? await H.loadCore() : null;
const G = ts ? await import('../vectors/generate-sample-ledger-v3.mjs') : null;
const chain = () => H.parseNdjson(readFileSync(new URL('../vectors/sample-ledger-v3.ndjson', import.meta.url), 'utf8'));

test('sample-ledger-v3: recompute reports 0 problems and agrees with the core on every job row (state, contested)', { skip }, () => {
  const es = chain();
  const J = H.replay(core, es), R = rc.replay(es);
  assert.deepEqual(J.problems, [], 'the core accepts the SAMPLE chain');
  assert.deepEqual(R.problems, [], 'recompute accepts the SAMPLE chain');
  const js = J.L.jobs(), rcj = new Map(rc.jobs(R.S).map((j) => [j.key, j]));
  assert.equal(js.length, 20);
  assert.equal(rcj.size, js.length, 'the same number of rows');
  for (const j of js) assert.deepEqual([rcj.get(j.key)?.state, rcj.get(j.key)?.contested], [j.state, j.contested], `row ${j.key.slice(0, 10)}`);
  // The two attested jobs: one the worker agreed with (counted), one contested and closed unresolved at its deadline.
  const att = js.filter((j) => j.basis === 'attested').map((j) => [j.state, j.contested, rcj.get(j.key).state, rcj.get(j.key).contested]);
  assert.deepEqual(att, [['terminal', false, 'terminal', false], ['not_counted', true, 'not_counted', true]]);
});

// ---------- forced-bad entries ----------
const SAMPLE = ts ? G.build() : null;
const K = SAMPLE?.K, id = SAMPLE?.id;
const OP = ts ? G.sampleKey('operator') : null;
const sig = (k, role, kind, body) => ({ role, key: k.pub, sig: sign(null, core.crypto.signingMessage(kind, body), k.key).toString('base64url') });
const plus = (t, sec) => new Date(Date.parse(t) + sec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const bySeq = (es, n) => es.find((e) => e.seq === n);

/**
 * The SAMPLE chain up to seq `upTo` (all of it by default), then one entry linked to it, `sec` seconds after the last
 * entry. `make(t, es)` gives [kind, body, signatures]; t is the new entry's recorded_at.
 */
function forced(upTo, make, sec = 30) {
  const es = chain().filter((e) => upTo === undefined || e.seq <= upTo);
  const last = es.at(-1), t = plus(last.recorded_at, sec);
  const [kind, body, signatures] = make(t, es);
  const env = { seq: last.seq + 1, kind, recorded_at: t, body, signatures };
  es.push({ ...env, prev_hash: last.entry_hash, entry_hash: core.crypto.entryHash(last.entry_hash, env) });
  return es;
}
const op = (kind, body) => [kind, body, [sig(OP, 'operator', kind, body)]];
const both = (kind, body) => [kind, body, [sig(K.hirer.w, 'party_a', kind, body), sig(K.worker.w, 'party_b', kind, body)]];
/**
 * The SAMPLE chain up to seq `upTo`, then several entries, each [kind, body, signatures, recorded_at?] (default: 30
 * seconds after the entry before). Every entry but the last must be accepted by the core; the last is the one tested.
 */
function forcedSeq(upTo, steps) {
  const es = chain().filter((e) => upTo === undefined || e.seq <= upTo);
  for (const [kind, body, signatures, t] of steps(es)) {
    const last = es.at(-1), env = { seq: last.seq + 1, kind, recorded_at: t ?? plus(last.recorded_at, 30), body, signatures };
    es.push({ ...env, prev_hash: last.entry_hash, entry_hash: core.crypto.entryHash(last.entry_hash, env) });
  }
  const before = H.replay(core, es.slice(0, -1)).problems;
  assert.deepEqual(before, [], 'the entries before the tested one are accepted');
  return es;
}
const t0 = (n) => bySeq(chain(), n).recorded_at;
/** A retirement of a SAMPLE identity (successor null, signed by its recovery key), recorded at t. */
const retire = (name, t) => { const b = { v: 1, retired: id(name), successor: null, reason: 'rotated', effective_at: t }; return ['retirement', b, [sig(K[name].r, 'recovery', 'retirement', b)], t]; };

// [name, entries, expected first problem text of the forced entry]
const cases = ts ? [
  // ---- attested basis (spec 02 §3.7)
  // Recorded when the real seq 50 receipt was, so every rule before the attested one passes.
  ['receipt: attested basis with no chain', forced(49, () => {
    const r = { ...bySeq(chain(), 50).body, chain: null };
    return ['receipt', r, [sig(G.sampleKey('source-a'), 'source', 'receipt', r)]];
  }, (Date.parse(bySeq(chain(), 50).recorded_at) - Date.parse(bySeq(chain(), 49).recorded_at)) / 1000), 'attested basis needs a chain whose last link names the hirer who signs the completion statement'],
  ['dispute_opened: a second dispute on an attested receipt whose dispute closed unresolved', forced(undefined, (t, es) => {
    const b = { v: 1, target: bySeq(es, 105).body.target, by: id('hirer'), claim: 'outcome_wrong', proposed_outcome: 'blocked', evidence_ref: 'sample-v3-forced-1', at: t };
    return ['dispute_opened', b, [sig(K.hirer.w, 'attester', 'dispute_opened', b)]];
  }), 'a dispute on this receipt closed unresolved at its deadline; no further dispute may be opened'],
  ['dispute_expired: before the 30-day deadline', forced(106, (t, es) => op('dispute_expired', { v: 1, dispute: bySeq(es, 106).body.dispute, round: 1, at: t })),
    'a dispute closes unresolved only at its 30-day deadline'],
  ['dispute_expired: a dispute on a receipt that is not attested', forced(106, (t, es) => op('dispute_expired', { v: 1, dispute: bySeq(es, 88).body.dispute, round: 1, at: t })),
    'dispute is not open in that round'],
  ['dispute_resolved: an attested dispute after its deadline', forced(109, (t, es) => op('dispute_resolved', { v: 1, dispute: bySeq(es, 106).body.dispute, round: 1, result: 'uphold', corrected_outcome: null, decisions: [], weights_ppm: [], at: t })),
    "the dispute's 30-day deadline has passed"],
  // ---- claims (spec 06 §7)
  ['claim_filed: the same party again on the same receipt (its claim closed unresolved)', forced(undefined, (t, es) => {
    const b = { ...bySeq(es, 74).body, evidence_ref: 'sample-v3-forced-2', at: t };
    return ['claim_filed', b, [sig(K.hirer.w, 'claimant', 'claim_filed', b)]];
  }), 'this party already filed a claim on this receipt and it was resolved; a claim cannot be re-filed'],
  ['claim_filed: an agent-targeted claim against someone other than the worker', forced(undefined, (t, es) => {
    const b = { ...bySeq(es, 74).body, against: id('helper'), evidence_ref: 'sample-v3-forced-3', at: t };
    return ['claim_filed', b, [sig(K.hirer.w, 'claimant', 'claim_filed', b)]];
  }), 'an agent-targeted claim is against the worker named on the receipt'],
  ['claim_panel_drawn: a second panel', forced(108, (t, es) => op('claim_panel_drawn', { ...bySeq(es, 108).body, at: t })), 'claim already has a panel'],
  ['claim_expired: before the 30-day deadline', forced(108, (t, es) => op('claim_expired', { v: 1, claim: bySeq(es, 108).body.claim, at: t })),
    'a claim closes unresolved only at its 30-day deadline'],
  ['claim_resolved: reviewers not in drawn order', forced(108, (t, es) => {
    const p = bySeq(es, 108).body.reviewers, rv = [p[1], p[0], p[2]];
    const name = (x) => Object.keys(K).find((n) => id(n) === x);
    const b = { v: 1, claim: bySeq(es, 108).body.claim, reviewers: rv, result: 'upheld', at: t };
    return ['claim_resolved', b, [sig(OP, 'operator', 'claim_resolved', b), ...rv.map((x, k) => sig(K[name(x)].w, `reviewer_${k + 1}`, 'claim_resolved', b))]];
  }, 600), 'reviewers must be the drawn panel, in drawn order'],
  // ---- engagements (spec 05 §10)
  ['engagement: a duplicate engagement_id for the pair', forced(undefined, (t, es) => both('engagement', { ...bySeq(es, 40).body, start: t, at: t })),
    'duplicate engagement_id for this pair'],
  ['engagement: pair_kind does not match the parties', forced(undefined, (t, es) => both('engagement', { ...bySeq(es, 40).body, engagement_id: 'sample-v3-forced-e', pair_kind: 'agent_agent', start: t, at: t })),
    'pair_kind agent_agent does not match the parties (org and agent)'],
  ['engagement_state: pausing a paused engagement', forced(72, (t, es) => both('engagement_state', { v: 1, engagement: bySeq(es, 71).body.engagement, state: 'paused', by: null, effective_at: t, at: t })),
    'only an active engagement can be paused'],
  ['engagement_state: one party pausing alone', forced(73, (t, es) => {
    const b = { v: 1, engagement: bySeq(es, 71).body.engagement, state: 'paused', by: id('worker'), effective_at: t, at: t };
    return ['engagement_state', b, [sig(K.worker.w, 'party', 'engagement_state', b)]];
  }), 'pausing and resuming need both parties (by: null)'],
  // Recorded when the real seq 98 summary was (after the period ended), so only the counts are wrong.
  ['period_summary: counts that do not recompute', forced(97, (t, es) => {
    const s = bySeq(chain(), 98).body;
    return both('period_summary', { ...s, counts: { ...s.counts, completed: s.counts.completed + 1 }, at: t });
  }, (Date.parse(bySeq(chain(), 98).recorded_at) - Date.parse(bySeq(chain(), 97).recorded_at)) / 1000),
  'counts do not recompute from the referenced entries: expected {"blocked":0,"completed":4,"jobs":6,"lapsed_abandoned":1,"partial":1}'],
  ['period_summary: a period number out of order', forced(undefined, (t, es) => both('period_summary', { ...bySeq(es, 98).body, at: t })), 'period must be 2'],
  // ---- subscription: the signer rule (an active agent)
  ['subscription: a key that is not enrolled', forced(undefined, (t) => {
    const k = G.sampleKey('forced:not-enrolled');
    const b = { v: 1, agent: k.id, tools: [], at: t };
    return ['subscription', b, [sig(k, 'agent', 'subscription', b)]];
  }), `agent ${G.sampleKey('forced:not-enrolled').id} is not enrolled`],
  // ---- review findings (row 93, second pass)
  // The hirer retires before the receipt it would attest (an unverified link, so the core's chain checks pass).
  ['receipt: the attesting hirer is not active', ts && forcedSeq(49, () => {
    const r50 = bySeq(chain(), 50).body;
    const b = { ...r50, chain: { ...r50.chain, links: [{ ...r50.chain.links[0], verified: false, hirer_sig: null, source_sig: null }] } };
    return [retire('hirer', plus(t0(49), 10)), ['receipt', b, [sig(G.sampleKey('source-a'), 'source', 'receipt', b), sig(K.hirer.w, 'attester', 'receipt', b)], t0(50)]];
  }), `attested basis: attesting hirer ${id('hirer')} is retired and accepts no new entries`],
  ['appeal: by an agent that is no party to the dispute', forced(undefined, (t, es) => {
    const b = { v: 1, dispute: bySeq(es, 87).entry_hash, by: id('helper'), evidence_ref: 'sample-v3-forced-ap1', at: t };
    return ['appeal', b, [sig(K.helper.w, 'agent', 'appeal', b)]];
  }), 'only a party to the dispute may appeal'],
  ['appeal: by an org that is no party to the dispute', forced(undefined, (t, es) => {
    const b = { v: 1, dispute: bySeq(es, 87).entry_hash, by: id('agency'), evidence_ref: 'sample-v3-forced-ap2', at: t };
    return ['appeal', b, [sig(K.agency.w, 'agent', 'appeal', b)]];
  }), 'only a party to the dispute may appeal'],
  ['dispute_opened: a chain party that is not the attester', forced(undefined, (t, es) => {
    const b = { v: 1, target: bySeq(es, 47).entry_hash, by: id('agency'), claim: 'outcome_wrong', proposed_outcome: 'blocked', evidence_ref: 'sample-v3-forced-d1', at: t };
    return ['dispute_opened', b, [sig(K.agency.w, 'agent', 'dispute_opened', b)]];
  }), 'standing to dispute: only the agent on the receipt or its source system (anyone else may flag)'],
  ['period_summary: a counted job of the pair left out', forced(97, (t, es) => {
    const s = bySeq(chain(), 98).body, lapse = s.jobs.find((h) => bySeq(chain(), 72).entry_hash === h);
    return both('period_summary', { ...s, jobs: s.jobs.filter((h) => h !== lapse), counts: { ...s.counts, jobs: s.counts.jobs - 1, lapsed_abandoned: s.counts.lapsed_abandoned - 1 }, at: t });
  }, (Date.parse(t0(98)) - Date.parse(t0(97))) / 1000), `the summary must list exactly the pair's counted jobs of the period: missing ${bySeq(chain(), 72).entry_hash}`],
  ['period_summary: a job that is not between the pair', forced(97, (t, es) => {
    const s = bySeq(chain(), 98).body, other = bySeq(chain(), 66).entry_hash; // the helper's job for the hirer
    return both('period_summary', { ...s, jobs: [...s.jobs, other], counts: { ...s.counts, jobs: s.counts.jobs + 1, completed: s.counts.completed + 1 }, at: t });
  }, (Date.parse(t0(98)) - Date.parse(t0(97))) / 1000), `job ${bySeq(chain(), 66).entry_hash} is not between the engagement's parties`],
  ['engagement: a second engagement of the pair over the same dates and job type', forced(40, (t, es) => both('engagement', { ...bySeq(es, 40).body, engagement_id: 'sample-v3-forced-e2', start: t, at: t })),
    "the pair already has an engagement covering booking over these dates (sample-v3-engagement-1); end it first"],
  ['engagement_state: ending alone without the notice period', forced(98, (t, es) => {
    const b = { v: 1, engagement: bySeq(es, 71).body.engagement, state: 'ended', by: id('worker'), effective_at: plus(t, 86400), at: t };
    return ['engagement_state', b, [sig(K.worker.w, 'party', 'engagement_state', b)]];
  }), `ending alone needs notice: effective_at at least 30 days after at (${plus(plus(t0(98), 30), 30 * 86400)})`],
  ['engagement_state: ended by someone who is no party', forced(98, (t, es) => {
    const b = { v: 1, engagement: bySeq(es, 71).body.engagement, state: 'ended', by: id('helper'), effective_at: plus(t, 31 * 86400), at: t };
    return ['engagement_state', b, [sig(K.helper.w, 'party', 'engagement_state', b)]];
  }), 'only a party may end an engagement'],
  // The hirer (a verified hirer of the agency job, seq 47, with no claim of its own there) files after it retired.
  ['claim_filed: the claimant is not active', ts && forcedSeq(undefined, (es) => {
    const t = plus(es.at(-1).recorded_at, 30), t2 = plus(t, 30);
    const b = { v: 1, target: bySeq(es, 47).entry_hash, by: id('hirer'), against: id('worker'), claim: 'agent_failed', evidence_ref: 'sample-v3-forced-c1', at: t2 };
    return [retire('hirer', t), ['claim_filed', b, [sig(K.hirer.w, 'claimant', 'claim_filed', b)], t2]];
  }), `claimant ${id('hirer')} is retired and accepts no new entries`],
  ['claim_filed: `at` an hour before it is recorded', forced(undefined, (t, es) => {
    const b = { v: 1, target: bySeq(es, 47).entry_hash, by: id('hirer'), against: id('worker'), claim: 'agent_failed', evidence_ref: 'sample-v3-forced-c2', at: plus(t, -3600) };
    return ['claim_filed', b, [sig(K.hirer.w, 'claimant', 'claim_filed', b)]];
  }), 'claim `at` must be within 10 minutes of when it is recorded'],
] : [];

for (const [name, es, want] of cases) {
  test(`forced-bad ${name}: refused by the core and recompute with the same first problem`, { skip }, () => {
    const e = es.at(-1), at = `seq ${e.seq} (${e.kind}): `;
    const js = H.replay(core, es).problems.filter((p) => p.startsWith(at));
    const rcp = rc.replay(es).problems.filter((p) => p.startsWith(at));
    assert.ok(js.length, `the core refuses it\n${H.replay(core, es).problems.join('\n')}`);
    assert.ok(rcp.length, `recompute refuses it\n${rc.replay(es).problems.join('\n')}`);
    assert.equal(js[0], at + want, 'the core text');
    assert.equal(rcp[0], js[0], 'recompute: the same first problem as the core');
  });
}

test('control: the unchanged SAMPLE chain re-linked through the same helper still has no problem', { skip }, () => {
  // The helper's own linking is sound: re-appending the last real entry at its own place gives an identical chain.
  const es = chain(), last = es.at(-1);
  const re = forced(last.seq - 1, () => [last.kind, last.body, last.signatures], (Date.parse(last.recorded_at) - Date.parse(es.at(-2).recorded_at)) / 1000);
  assert.equal(re.at(-1).entry_hash, last.entry_hash);
  assert.deepEqual(rc.replay(re).problems, []);
});

// The core names no claim in a missing claim follow-up (so several read as one); recompute names each claim.
const norm = (ps) => [...new Set(ps.map((p) => p.replace(/ for claim [0-9a-f]{64}$/, ' ')))];
test('every prefix of sample-ledger-v3: recompute agrees with the core on every row and on every problem', { skip }, () => {
  // A prefix stops before the follow-ups that the chain appends later, so some prefixes have missing follow-ups:
  // both tools must report the same ones. Rows include open attested jobs (no countersign yet, or a disagreement).
  const es = chain();
  let open = 0;
  for (let n = 1; n <= es.length; n++) {
    const p = es.slice(0, n), J = H.replay(core, p), R = rc.replay(p);
    assert.deepEqual(norm(R.problems), norm(J.problems), `prefix ${n}`);
    const rcj = new Map(rc.jobs(R.S).map((j) => [j.key, j]));
    for (const j of J.L.jobs()) {
      assert.deepEqual([rcj.get(j.key)?.state, rcj.get(j.key)?.contested], [j.state, j.contested], `prefix ${n} row ${j.key.slice(0, 10)}`);
      if (j.basis === 'attested' && j.state === 'open') open++;
    }
  }
  assert.ok(open >= 3, `open attested rows were compared (${open})`);
});

/**
 * An attested job in a small SAMPLE chain (spot-audit builder, no audits): the hirer is a reviewer agent (V[0]) on an
 * unverified chain link, so it is a chain party and the attester. Returns the builder and the start hash.
 */
function attestedJob(formula) {
  const B = builder(core, { probation: 0, rate: 0, post: 0, formula });
  const { A, V, SRC, sig: s } = B;
  const NOGOAL = { present: false, category: null };
  const terms = { profile: 'booking/v1', countersign_days: 7, basis: 'attested', goal: NOGOAL };
  const st = { v: 2, start_id: 's-att', source_id: 'src', agent: A.w.id, tool: 'tool', job_type: 'booking', counterparty: 'cp_' + 'b'.repeat(26),
    terms: { ...terms, complete_days: 7 }, started_at: plus(B.now(), -60) };
  const sh = B.write('job_started', st, [s(SRC, 'source', 'job_started', st), s(A.w, 'agent', 'job_started', st)]).entry_hash;
  const chainOfWork = { originator: V[0].w.id, responsible: A.w.id, links: [{ hirer: V[0].w.id, hired: A.w.id, relation: 'agent_hires_agent', hirer_sig: null, source_sig: null, verified: false }] };
  const r = { v: 3, receipt_id: 'r-att', source_id: 'src', agent: A.w.id, tool: 'tool', tool_version: null, job_type: 'booking', outcome: 'completed', duration_sec: 40, tool_calls: 3, tokens: null,
    runtime: { software: 'rt', software_version: null, model: null }, proof: 'p-att', finished_at: B.now(), source: 'production', task_id: null, terms, start: sh, chain: chainOfWork };
  B.R.receipt = B.write('receipt', r, [s(SRC, 'source', 'receipt', r), s(V[0].w, 'attester', 'receipt', r)]).entry_hash;
  return { B, sh };
}
/** The attested row in the core and in recompute, and both problem lists. */
function attestedRow(B, sh) {
  const J = H.replay(core, B.entries), R = rc.replay(B.entries);
  const a = J.L.jobs().find((j) => j.key === sh), b = rc.jobs(R.S).find((j) => j.key === sh);
  if (pythonAvailable && J.problems.length === 0) {
    // The Python reference on the same chain: the scorer's row, layer 2 and layer 3 (follow-ups and panels re-derived).
    const py = pythonCheck(B.entries);
    assert.deepEqual([py.l2, py.l3, py.scorer_refused], [[], [], null], 'Python layers 2 and 3 and the scorer accept the chain');
    assert.deepEqual([py.jobs[sh], py.jobs_contested[sh]], [a.state, a.contested], 'the Python scorer has the core\'s row');
  }
  return { js: [a.state, a.contested], rc: [b.state, b.contested], jp: J.problems, rp: R.problems };
}
const later = (B, days) => { B.to(plus(B.now(), days * 86400)); B.settle(B.now()); };

for (const formula of ['v1', 'v2']) {
  test(`attested job under formula ${formula}: open, disagreed, lapsed window; the same row in the core and recompute`, { skip }, () => {
    const want = formula === 'v1'
      ? { open: ['open', false], disagreed: ['not_counted', false], lapsed: ['not_counted', false] }
      : { open: ['open', false], disagreed: ['open', true], lapsed: ['open', true] };
    // Open: no countersign yet.
    let { B, sh } = attestedJob(formula);
    let x = attestedRow(B, sh);
    assert.deepEqual([x.jp, x.rp], [[], []], 'no problem');
    assert.deepEqual([x.js, x.rc], [want.open, want.open], 'open');
    // The worker disagrees.
    const cs = { v: 1, receipt: B.R.receipt, agent: B.A.w.id, agree: false, ratings: null, note: null, signed_at: B.now() };
    B.write('countersign', cs, [B.sig(B.A.w, 'agent', 'countersign', cs)]);
    x = attestedRow(B, sh);
    assert.deepEqual([x.jp, x.rp], [[], []], 'no problem');
    assert.deepEqual([x.js, x.rc], [want.disagreed, want.disagreed], 'disagreed');
    // The worker never answers: the countersign window lapses.
    ({ B, sh } = attestedJob(formula));
    later(B, 8);
    assert.ok(B.entries.some((e) => e.kind === 'countersign_lapsed'), 'the window lapsed');
    x = attestedRow(B, sh);
    assert.deepEqual([x.jp, x.rp], [[], []], 'no problem');
    assert.deepEqual([x.js, x.rc], [want.lapsed, want.lapsed], 'lapsed');
  });
}

test('a dispute on an attested job: the panel leaves out every party of its chain; unresolved at 30 days it expires; the same in the core and recompute', { skip }, () => {
  // Formula v2. The worker disputes its own attested job; the attester V[0] is a reviewer agent with enough jobs, but a chain party.
  const { B, sh } = attestedJob('v2');
  const cs = { v: 1, receipt: B.R.receipt, agent: B.A.w.id, agree: false, ratings: null, note: null, signed_at: B.now() };
  B.write('countersign', cs, [B.sig(B.A.w, 'agent', 'countersign', cs)]);
  const db = { v: 1, target: B.R.receipt, by: B.A.w.id, claim: 'outcome_wrong', proposed_outcome: 'completed', evidence_ref: 'sample-att-ev', at: B.now() };
  const d = B.write('dispute_opened', db, [B.sig(B.A.w, 'agent', 'dispute_opened', db)]).entry_hash;
  const drawn = B.entries.find((e) => e.kind === 'panel_drawn' && e.body.dispute === d);
  assert.ok(drawn && !drawn.body.reviewers.includes(B.V[0].w.id), 'a panel without the attester');
  // Control: the same draw with the attester eligible would have picked it (so leaving it out is observable).
  const elig = B.V.map((v) => v.w.id);
  const hex = (t) => core.crypto.sha256hex(t);
  const withAttester = elig.map((i) => [hex(drawn.body.seed + ':' + i), i]).sort((a, b) => (a[0] < b[0] ? -1 : 1)).slice(0, 3).map((x) => x[1]);
  let x = attestedRow(B, sh);
  assert.deepEqual([x.jp, x.rp], [[], []], 'recompute derives the same panel');
  assert.deepEqual([x.js, x.rc], [['open', true], ['open', true]], 'in dispute');
  later(B, 31);
  assert.ok(B.entries.some((e) => e.kind === 'dispute_expired'), 'the dispute expired');
  x = attestedRow(B, sh);
  assert.deepEqual([x.jp, x.rp], [[], []], 'recompute derives dispute_expired');
  assert.deepEqual([x.js, x.rc], [['not_counted', true], ['not_counted', true]], 'unresolved');
  if (!withAttester.includes(B.V[0].w.id)) assert.fail(`the SAMPLE draw does not reach the attester (${withAttester}); pick another seed`);
});

test('an expired attested job no longer counts toward reviewer eligibility: later panels agree in the core and recompute', { skip }, () => {
  // Formula v2, reviewer_min_jobs 2. The worker has one other counted job and the attested one (counted while disputed),
  // so it is eligible; once the dispute expires the attested job leaves its count and it is not. Then each reviewer
  // disputes one of its own jobs: every panel the core draws must be the one recompute derives.
  const { B, sh } = attestedJob('v2');
  B.S('extra');
  const cs = { v: 1, receipt: B.R.receipt, agent: B.A.w.id, agree: false, ratings: null, note: null, signed_at: B.now() };
  B.write('countersign', cs, [B.sig(B.A.w, 'agent', 'countersign', cs)]);
  const W = B.A.w.id;
  assert.equal(B.L.jobsInCategory(W, 'booking'), 2, 'the worker counts two jobs while the attested one is disputed');
  const db = { v: 1, target: B.R.receipt, by: W, claim: 'outcome_wrong', proposed_outcome: 'completed', evidence_ref: 'sample-att-ev-2', at: B.now() };
  B.write('dispute_opened', db, [B.sig(B.A.w, 'agent', 'dispute_opened', db)]);
  later(B, 31);
  assert.ok(B.entries.some((e) => e.kind === 'dispute_expired'), 'the dispute expired');
  assert.equal(B.L.jobsInCategory(W, 'booking'), 1, 'the worker counts one job after the dispute expired');
  let reachable = 0;
  for (const [k, v] of B.V.entries()) {
    if (k === 0) continue;
    const target = B.entries.find((e) => e.kind === 'receipt' && e.body.agent === v.w.id).entry_hash;
    const b = { v: 1, target, by: v.w.id, claim: 'outcome_wrong', proposed_outcome: 'blocked', evidence_ref: `sample-rv-${k}`, at: B.now() };
    const d = B.write('dispute_opened', b, [B.sig(v.w, 'agent', 'dispute_opened', b)]).entry_hash;
    const drawn = B.entries.find((e) => e.kind === 'panel_drawn' && e.body.dispute === d);
    assert.ok(drawn && !drawn.body.reviewers.includes(W), `panel ${k} leaves the worker out`);
    // Control: would this draw have picked the worker had it stayed eligible?
    const elig = [...B.V.map((x) => x.w.id).filter((x) => x !== v.w.id), W];
    const top = elig.map((i) => [core.crypto.sha256hex(drawn.body.seed + ':' + i), i]).sort((a, c) => (a[0] < c[0] ? -1 : 1)).slice(0, 3).map((x) => x[1]);
    if (top.includes(W)) reachable++;
  }
  assert.ok(reachable > 0, 'at least one draw would have picked the worker');
  const x = attestedRow(B, sh);
  assert.deepEqual([x.jp, x.rp], [[], []], 'recompute derives every panel the core drew');
});

test('a malformed attested receipt (chain links empty or missing, or no body) is a problem in recompute, never a crash', { skip }, () => {
  const r50 = ts && bySeq(chain(), 50).body;
  for (const [name, body] of [['links empty', { ...r50, chain: { ...r50.chain, links: [] } }], ['links missing', { ...r50, chain: { originator: r50.chain.originator, responsible: r50.chain.responsible } }], ['body null', null]]) {
    const es = forced(49, () => ['receipt', body, [sig(G.sampleKey('source-a'), 'source', 'receipt', body ?? {})]], (Date.parse(t0(50)) - Date.parse(t0(49))) / 1000);
    const at = `seq 50 (receipt): `;
    let R;
    assert.doesNotThrow(() => { R = rc.replay(es); }, name);
    assert.ok(H.replay(core, es).problems.some((p) => p.startsWith(at)), `${name}: the core refuses it`);
    assert.ok(R.problems.some((p) => p.startsWith(at)), `${name}: recompute refuses it\n${R.problems.join('\n')}`);
  }
});

/**
 * A version 3 job of the builder's worker with a chain of work: `hirers` are builder agents, first the originator; each
 * hires the next, the last hires the worker (agent_hires_agent). `verified` signs every link (hirer and source). With
 * basis attested the last hirer attests the receipt.
 */
function chainJob(B, { basis = 'measured', hirers, verified = false, label = 'cj' }) {
  const { A, SRC, sig: s } = B;
  const NOGOAL = { present: false, category: null };
  const terms = { profile: 'booking/v1', countersign_days: 7, basis, goal: NOGOAL };
  const st = { v: 2, start_id: `s-${label}`, source_id: 'src', agent: A.w.id, tool: 'tool', job_type: 'booking', counterparty: 'cp_' + 'c'.repeat(26), terms: { ...terms, complete_days: 7 }, started_at: plus(B.now(), -60) };
  const sh = B.write('job_started', st, [s(SRC, 'source', 'job_started', st), s(A.w, 'agent', 'job_started', st)]).entry_hash;
  const parties = [...hirers, A];
  const r = { v: 3, receipt_id: `r-${label}`, source_id: 'src', agent: A.w.id, tool: 'tool', tool_version: null, job_type: 'booking', outcome: 'completed', duration_sec: 40, tool_calls: 3, tokens: null,
    runtime: { software: 'rt', software_version: null, model: null }, proof: `p-${label}`, finished_at: B.now(), source: 'production', task_id: null, terms, start: sh, chain: null };
  const links = hirers.map((h, i) => {
    const l = { hirer: h.w.id, hired: parties[i + 1].w.id, relation: 'agent_hires_agent' };
    const msg = core.state.chainLinkMessage(r, i, l);
    const raw = (k, role) => ({ role, key: k.pub, sig: sign(null, msg, k.key).toString('base64url') });
    return { ...l, hirer_sig: verified ? raw(h.w, 'hirer') : null, source_sig: verified ? raw(SRC, 'source') : null, verified };
  });
  r.chain = { originator: hirers[0].w.id, responsible: parties[1].w.id, links };
  const sigs = [s(SRC, 'source', 'receipt', r), ...(basis === 'attested' ? [s(hirers.at(-1).w, 'attester', 'receipt', r)] : [])];
  B.R[label] = B.write('receipt', r, sigs).entry_hash;
  return sh;
}
/** Both problem lists of a builder chain, and both rows of the job `key`. */
function both2(B, key) {
  const J = H.replay(core, B.entries), R = rc.replay(B.entries);
  const a = J.L.jobs().find((j) => j.key === key), b = rc.jobs(R.S).find((j) => j.key === key);
  return { jp: J.problems, rp: R.problems, js: a && [a.state, a.contested], rc: b && [b.state, b.contested] };
}

test('an open attested job of a key exposed before its start never counts: not_counted in the core and recompute', { skip }, () => {
  const { B, sh } = attestedJob('v2');
  const st = B.entries.find((e) => e.entry_hash === sh);
  B.op('exposure', { v: 1, key: B.A.w.id, exposed_at: plus(st.recorded_at, -3600), evidence_ref: 'sample-exposure-1' });
  const x = both2(B, sh);
  assert.deepEqual([x.jp, x.rp], [[], []], 'no problem');
  assert.deepEqual([x.js, x.rc], [['not_counted', false], ['not_counted', false]], 'not counted, not open');
});

test('an attested dispute appealed by the attester: round 2 has its own 30-day deadline, from the appeal; the same in the core and recompute', { skip }, () => {
  const { B, sh } = attestedJob('v2');
  const cs = { v: 1, receipt: B.R.receipt, agent: B.A.w.id, agree: false, ratings: null, note: null, signed_at: B.now() };
  B.write('countersign', cs, [B.sig(B.A.w, 'agent', 'countersign', cs)]);
  const db = { v: 1, target: B.R.receipt, by: B.A.w.id, claim: 'outcome_wrong', proposed_outcome: 'completed', evidence_ref: 'sample-r2-ev', at: B.now() };
  const d = B.write('dispute_opened', db, [B.sig(B.A.w, 'agent', 'dispute_opened', db)]).entry_hash;
  B.decide(B.L.disputes.get(d), 'uphold');
  // Ten days later the attester (V[0]) appeals, signing as the attester. Round 2 finds too few new reviewers.
  B.to(plus(B.now(), 10 * 86400));
  const ap = { v: 1, dispute: d, by: B.V[0].w.id, evidence_ref: 'sample-r2-ap', at: B.now() };
  B.write('appeal', ap, [B.sig(B.V[0].w, 'attester', 'appeal', ap)]);
  assert.equal(B.L.disputes.get(d).round, 2);
  let x = both2(B, sh);
  assert.deepEqual([x.jp, x.rp], [[], []], 'the appeal is accepted by both');
  // 25 days after the appeal: past round 1's deadline (35 days after the dispute), before round 2's (30 after the appeal).
  B.to(plus(B.now(), 25 * 86400));
  const sub = { v: 1, agent: B.V[1].w.id, tools: [], at: B.now() };
  B.write('subscription', sub, [B.sig(B.V[1].w, 'agent', 'subscription', sub)]);
  assert.ok(!B.entries.some((e) => e.kind === 'dispute_expired'), 'round 2 has not expired yet');
  x = both2(B, sh);
  assert.deepEqual([x.jp, x.rp], [[], []], 'nothing is due in either tool');
  later(B, 6);
  const ex = B.entries.find((e) => e.kind === 'dispute_expired');
  assert.ok(ex && ex.body.round === 2, 'round 2 expired at its own deadline');
  x = both2(B, sh);
  assert.deepEqual([x.jp, x.rp], [[], []], 'recompute derives the round 2 expiry');
  assert.deepEqual([x.js, x.rc], [['not_counted', true], ['not_counted', true]]);
});

test('claims: the claim panel leaves out every chain party; a reviewer whose jobs fall below the minimum cannot resolve it', { skip }, () => {
  // Formula v2. Chain V[1] -> V[0] -> worker, both links verified; V[1] files an agent-targeted claim against the worker.
  const B = builder(core, { probation: 0, rate: 0, post: 0, formula: 'v2' });
  const { V, A } = B;
  chainJob(B, { hirers: [V[1], V[0]], verified: true, label: 'cl' });
  const cs = { v: 1, receipt: B.R.cl, agent: A.w.id, agree: true, ratings: { usefulness: 4, ease: 4, reliability: 4 }, note: null, signed_at: B.now() };
  B.write('countersign', cs, [B.sig(A.w, 'agent', 'countersign', cs)]);
  const cb = { v: 1, target: B.R.cl, by: V[1].w.id, against: A.w.id, claim: 'agent_failed', evidence_ref: 'sample-claim-1', at: B.now() };
  const c = B.write('claim_filed', cb, [B.sig(V[1].w, 'claimant', 'claim_filed', cb)]).entry_hash;
  const drawn = B.entries.find((e) => e.kind === 'claim_panel_drawn' && e.body.claim === c);
  assert.ok(drawn && !drawn.body.reviewers.includes(V[0].w.id), 'a claim panel without the chain party V[0]');
  // Control: had V[0] been eligible, this seed would have drawn it.
  const elig = [V[0], ...V.slice(2)].map((v) => v.w.id);
  const top = elig.map((i) => [core.crypto.sha256hex(drawn.body.seed + ':' + i), i]).sort((a, b) => (a[0] < b[0] ? -1 : 1)).slice(0, 3).map((x) => x[1]);
  assert.ok(top.includes(V[0].w.id), `the draw would reach V[0] (${top})`);
  let x = both2(B, B.L.receipts.get(B.R.cl).body.start);
  assert.deepEqual([x.jp, x.rp], [[], []], 'recompute derives the same claim panel');
  // A panel reviewer's own job is removed by a dispute, so it drops below reviewer_min_jobs (2).
  const P = V.find((v) => v.w.id === drawn.body.reviewers[0]);
  const target = B.entries.find((e) => e.kind === 'receipt' && e.body.agent === P.w.id).entry_hash;
  const db = { v: 1, target, by: P.w.id, claim: 'outcome_wrong', proposed_outcome: 'blocked', evidence_ref: 'sample-claim-d', at: B.now() };
  const d = B.write('dispute_opened', db, [B.sig(P.w, 'agent', 'dispute_opened', db)]).entry_hash;
  B.decide(B.L.disputes.get(d), 'remove');
  assert.equal(B.L.jobsInCategory(P.w.id, 'booking'), 1);
  const rb = { v: 1, claim: c, reviewers: drawn.body.reviewers, result: 'upheld', at: B.now() };
  const e = B.write('claim_resolved', rb, [B.sig(B.OP, 'operator', 'claim_resolved', rb), ...drawn.body.reviewers.map((r, k) => B.sig(V.find((v) => v.w.id === r).w, `reviewer_${k + 1}`, 'claim_resolved', rb))], { force: true });
  const want = `seq ${e.seq} (claim_resolved): reviewer ${P.w.id} has fewer than 2 counted booking jobs`;
  x = both2(B, B.L.receipts.get(B.R.cl).body.start);
  assert.equal(x.jp.find((p) => p.startsWith(`seq ${e.seq} `)), want, 'the core');
  assert.equal(x.rp.find((p) => p.startsWith(`seq ${e.seq} `)), want, 'recompute');
});
