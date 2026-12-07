// Operator follow-ups (spec/03 §1.5) and the countersign window (spec/02 §3.3), checked by
// all three verifiers: the JS reference core (reference/js/replay.mjs), the independent
// recompute tool, and the independent Python verifier. Each must accept the SAMPLE ledger,
// re-derive the same follow-ups at every point, and refuse the same forged or missing ones.
// Tampered copies are signed with the SAMPLE keys, which anyone can re-derive.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonical, signingMessage } from '../kit/schore.mjs';
import { sampleKey } from '../vectors/generate-sample-ledger.mjs';
import * as rc from '../tools/recompute/recompute.mjs';

const ts = !!process.features.typescript;
const skipTs = !ts && 'this Node does not run .ts files (needs 22.18+ or 23.6+)';
const H = ts ? await import('../reference/js/replay.mjs') : null;
const core = ts ? await H.loadCore() : null;
const py = spawnSync('python3', ['--version']);
const skipPy = py.status !== 0 && 'python3 not available';
const PY_VERIFY = fileURLToPath(new URL('../reference/python/verify_export.py', import.meta.url));

const entries = rc.parseNdjson(readFileSync(new URL('../vectors/sample-ledger.ndjson', import.meta.url), 'utf8'));
const OP = sampleKey('operator');
const NAMES = ['reviewer-1', 'reviewer-2', 'reviewer-3', 'subject', 'helper', 'retiring', 'successor', 'exposed', 'org', 'test-runner'];
const agentKey = (id) => NAMES.map((n) => sampleKey(n + ':working')).find((k) => k.id === id);
const sigOf = (k, role, kind, body) => ({ role, key: k.pub, sig: sign(null, signingMessage(kind, body), k.key).toString('base64url') });
const DAY = 86_400_000;
const isoAt = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** Appends a correctly hashed entry, so only the rules (not the chain) can catch it. */
function push(es, kind, body, signatures, recorded_at = es[es.length - 1].recorded_at) {
  const prev = es[es.length - 1].entry_hash;
  const e = { seq: es.length + 1, kind, recorded_at, body, signatures, prev_hash: prev };
  e.entry_hash = createHash('sha256').update(prev + canonical({ seq: e.seq, kind, recorded_at, body, signatures })).digest('hex');
  es.push(e);
  return es;
}
const upTo = (pred) => structuredClone(entries.slice(0, entries.findIndex(pred)));
const lapse = entries.find((e) => e.kind === 'countersign_lapsed');
const firstPanel = entries.find((e) => e.kind === 'panel_drawn');
const firstResolution = entries.find((e) => e.kind === 'dispute_resolved');
const settledReceipts = new Set(entries.filter((e) => e.kind === 'countersign' || e.kind === 'countersign_lapsed').map((e) => e.body.receipt));
const awaiting = entries.filter((e) => e.kind === 'receipt' && !settledReceipts.has(e.entry_hash)).pop();
const last = entries[entries.length - 1];
const SRC_A = sampleKey('source-a');
const SOURCE_KEYS = { 'sample-source-a': SRC_A, 'sample-source-b': sampleKey('source-b') };
/** The receipt's window in days from its terms and the window_extension entries in `es` (spec/02 §3.3). */
const windowOf = (es, r) => r.body.terms.countersign_days + es.filter((e) => e.kind === 'window_extension' && e.body.receipt === r.entry_hash).reduce((a, e) => a + e.body.add_days, 0);
const deadlineOf = (es, r) => Date.parse(r.recorded_at) + windowOf(es, r) * DAY;
/** A window_extension for `r` recorded at `at`, signed by the receipt's agent and (unless `agentOnly`) its source. */
function extend(es, r, add_days, at, { agentOnly = false } = {}) {
  const b = { v: 1, receipt: r.entry_hash, agent: r.body.agent, source_id: r.body.source_id, add_days, at };
  const sigs = [sigOf(agentKey(r.body.agent), 'agent', 'window_extension', b)];
  if (!agentOnly) sigs.push(sigOf(SOURCE_KEYS[r.body.source_id], 'source', 'window_extension', b));
  return push(es, 'window_extension', b, sigs, at);
}
const after = (ms) => isoAt(Date.parse(last.recorded_at) + ms);

/** Tampered copies, each with the problem every verifier must name. */
const cases = {
  'forged panel (reviewers reordered, validly signed)': {
    es: (() => { const b = { ...firstPanel.body, reviewers: [...firstPanel.body.reviewers].reverse() }; return push(upTo((e) => e === firstPanel), 'panel_drawn', b, [sigOf(OP, 'operator', 'panel_drawn', b)], firstPanel.recorded_at); })(),
    want: new RegExp(`seq ${firstPanel.seq} \\(panel_drawn\\): not the follow-up`),
  },
  'forged resolution (a weight changed)': {
    es: (() => { const b = { ...firstResolution.body, weights_ppm: firstResolution.body.weights_ppm.map((w, i) => (i ? w : w + 1)) }; return push(upTo((e) => e === firstResolution), 'dispute_resolved', b, [sigOf(OP, 'operator', 'dispute_resolved', b)], firstResolution.recorded_at); })(),
    want: new RegExp(`seq ${firstResolution.seq} \\(dispute_resolved\\): not the follow-up`),
  },
  'early lapse (6 days into a 7-day window)': {
    es: (() => { const b = { v: 1, receipt: awaiting.entry_hash, agent: awaiting.body.agent, window_days: 7, at: isoAt(Date.parse(awaiting.recorded_at) + 6 * DAY) }; return push(structuredClone(entries), 'countersign_lapsed', b, [sigOf(OP, 'operator', 'countersign_lapsed', b)], b.at); })(),
    want: new RegExp(`seq ${entries.length + 1} \\(countersign_lapsed\\)`),
  },
  'lapse with a 6-day window (not the receipt\'s 7), at a time a 6-day window had closed': {
    es: (() => { const b = { v: 1, receipt: awaiting.entry_hash, agent: awaiting.body.agent, window_days: 6, at: isoAt(Date.parse(awaiting.recorded_at) + 6 * DAY) }; return push(structuredClone(entries), 'countersign_lapsed', b, [sigOf(OP, 'operator', 'countersign_lapsed', b)], b.at); })(),
    want: new RegExp(`seq ${entries.length + 1} \\(countersign_lapsed\\)`),
  },
  'skipped lapse (chain stops where the lapse was due)': {
    es: upTo((e) => e === lapse),
    want: new RegExp(`after seq ${lapse.seq - 1} \\(countersign\\): missing follow-up countersign_lapsed for receipt ${lapse.body.receipt}`),
  },
  'skipped panel draw (chain stops at the dispute)': {
    es: upTo((e) => e === firstPanel),
    want: new RegExp(`missing follow-up panel_drawn for dispute ${firstPanel.body.dispute} round 1`),
  },
  'skipped resolution (chain stops at the last decision)': {
    es: upTo((e) => e === firstResolution),
    want: new RegExp(`missing follow-up dispute_resolved for dispute ${firstResolution.body.dispute} round 1`),
  },
  'countersign after the window lapsed (by the receipt\'s own agent)': {
    es: (() => { const b = { v: 1, receipt: lapse.body.receipt, agent: lapse.body.agent, agree: true, ratings: null, note: null, signed_at: entries[entries.length - 1].recorded_at }; return push(structuredClone(entries), 'countersign', b, [sigOf(agentKey(lapse.body.agent), 'agent', 'countersign', b)]); })(),
    want: new RegExp(`seq ${entries.length + 1} \\(countersign\\)`),
  },
  'countersign recorded at the deadline, before any lapse is written': {
    es: (() => { const at = isoAt(deadlineOf(entries, awaiting)); const b = { v: 1, receipt: awaiting.entry_hash, agent: awaiting.body.agent, agree: true, ratings: null, note: null, signed_at: at }; return push(structuredClone(entries), 'countersign', b, [sigOf(agentKey(awaiting.body.agent), 'agent', 'countersign', b)], at); })(),
    want: new RegExp(`seq ${entries.length + 1} \\(countersign\\)`),
    py: /countersign: recorded before the receipt's deadline +pass +\d+ +fail +1/,
  },
  'third window extension (at most 2)': {
    es: (() => { let es = structuredClone(entries); for (let i = 1; i <= 3; i++) es = extend(es, awaiting, 1, after(i * 60_000)); return es; })(),
    want: new RegExp(`seq ${entries.length + 3} \\(window_extension\\)`),
    py: /window_extension: at most 2 per receipt +pass +\d+ +fail +1/,
  },
  'window extension signed by the agent only (the source must sign too)': {
    es: extend(structuredClone(entries), awaiting, 3, after(60_000), { agentOnly: true }),
    want: new RegExp(`seq ${entries.length + 1} \\(window_extension\\)`),
    py: /window_extension: source role = registered key of body.source_id +pass +\d+ +fail +1/,
  },
  'window extension past 60 days in total': {
    es: (() => { let es = extend(structuredClone(entries), awaiting, 30, after(60_000)); return extend(es, awaiting, 24, after(120_000)); })(),
    want: new RegExp(`seq ${entries.length + 2} \\(window_extension\\)`),
    py: /window_extension: window stays at most 60 days +pass +\d+ +fail +1/,
  },
  'window extension recorded after the window closed': {
    es: (() => { const at = isoAt(deadlineOf(entries, awaiting) + 1000); return extend(structuredClone(entries), awaiting, 3, at); })(),
    want: new RegExp(`seq ${entries.length + 1} \\(window_extension\\)`),
    py: /window_extension: at and recorded_at before the deadline +pass +\d+ +fail +1/,
  },
  'receipt naming a profile for another job type (crm_update/v1 on a booking job)': {
    es: (() => { const b = { ...structuredClone(awaiting.body), receipt_id: 'sample-r-wrong-profile', tool: 'sample-booking', tool_version: '1.0', job_type: 'booking', terms: { profile: 'crm_update/v1', countersign_days: 7 }, finished_at: last.recorded_at }; return push(structuredClone(entries), 'receipt', b, [sigOf(SRC_A, 'source', 'receipt', b)], after(60_000)); })(),
    want: new RegExp(`seq ${entries.length + 1} \\(receipt\\)`),
    py: /receipt: terms.profile is a published profile for its job_type +pass +\d+ +fail +1/,
  },
};

/** Valid twins of the window cases: every verifier must accept them. */
const positives = {
  'two extensions (both signatures, before the deadline), then a countersign the extensions made timely': (() => {
    let es = extend(structuredClone(entries), awaiting, 20, after(60_000));
    es = extend(es, awaiting, 30, after(120_000));
    // Past the receipt's own 7 days, before its 57-day extended deadline.
    const at = isoAt(Date.parse(awaiting.recorded_at) + 8 * DAY);
    const b = { v: 1, receipt: awaiting.entry_hash, agent: awaiting.body.agent, agree: true, ratings: null, note: null, signed_at: at };
    return push(es, 'countersign', b, [sigOf(agentKey(awaiting.body.agent), 'agent', 'countersign', b)], at);
  })(),
};

test('the SAMPLE ledger exercises the window: one lapse of a failed job, one countersign just inside its window', () => {
  const byHash = new Map(entries.map((e) => [e.entry_hash, e]));
  const lapses = entries.filter((e) => e.kind === 'countersign_lapsed');
  assert.equal(lapses.length, 1);
  const r = byHash.get(lapse.body.receipt);
  assert.equal(r.body.outcome, 'blocked', 'the lapsed receipt is a failed job');
  // The window is the receipt's own terms (10 days here, not the default 7), not a constant.
  assert.equal(r.body.terms.countersign_days, 10);
  assert.equal(lapse.body.window_days, windowOf(entries, r));
  assert.ok(lapse.body.at >= isoAt(deadlineOf(entries, r)), 'lapse at or after the deadline');
  assert.ok(!entries.some((e) => e.kind === 'countersign' && e.body.receipt === r.entry_hash), 'never countersigned');
  // The latest countersign relative to its receipt's window (terms plus extensions): inside it, by minutes.
  const margins = entries.filter((e) => e.kind === 'countersign').map((c) => ({ c, m: deadlineOf(entries, byHash.get(c.body.receipt)) - Date.parse(c.recorded_at) }));
  const { c: tight, m: tightest } = margins.reduce((a, x) => (x.m < a.m ? x : a));
  assert.ok(tightest > 0 && tightest < 10 * 60_000, `tightest countersign margin ${tightest} ms`);
  // That countersign is timely only because both parties extended the window.
  const tr = byHash.get(tight.body.receipt);
  const exts = entries.filter((e) => e.kind === 'window_extension' && e.body.receipt === tr.entry_hash);
  assert.equal(exts.length, 1);
  assert.deepEqual(exts[0].signatures.map((x) => x.role).sort(), ['agent', 'source']);
  assert.ok(Date.parse(tight.recorded_at) > Date.parse(tr.recorded_at) + tr.body.terms.countersign_days * DAY, 'after the unextended deadline');
  // A receipt still inside its window at the end of the chain stays awaiting countersign.
  assert.ok(Date.parse(last.recorded_at) < deadlineOf(entries, awaiting));
  console.log(`[evidence] lapse at seq ${lapse.seq} for a blocked receipt (window ${lapse.body.window_days} d); tightest countersign ${Math.round(tightest / 1000)} s before its extended deadline`);
});

test('recompute: the lapsed receipt counts, unrated; the awaiting one does not', () => {
  const { S, problems } = rc.replay(entries);
  assert.deepEqual(problems, []);
  const before = rc.replay(upTo((e) => e === lapse)).S;
  const subject = lapse.body.agent;
  const after = rc.compute(S, '2026-03-01T00:00:00Z').agents[subject].verified_jobs;
  // Same chain up to the lapse: one job fewer for the subject (nothing else of theirs follows).
  assert.equal(rc.compute(before, '2026-03-01T00:00:00Z').agents[subject].verified_jobs, after - 1);
  assert.equal(S.receipts.get(lapse.body.receipt).cs, null);
  assert.equal(S.receipts.get(awaiting.entry_hash).lapsed, null);
});

test('JS core and recompute re-derive identical follow-ups at every follow-up of the SAMPLE ledger', { skip: skipTs }, () => {
  let compared = 0;
  for (const e of entries.filter((x) => ['countersign_lapsed', 'panel_drawn', 'dispute_resolved', 'recall_notice'].includes(x.kind))) {
    const L = H.replay(core, entries, { stopBefore: e.seq }).L;
    const S = rc.replay(entries.slice(0, e.seq - 1)).S;
    const a = core.automation.followUps(L, e.body.at).map((f) => canonical(f));
    const b = rc.followUps(S, e.body.at).map((f) => canonical(f));
    assert.deepEqual(b, a, `at seq ${e.seq}`);
    assert.ok(a.includes(canonical({ kind: e.kind, body: e.body })), `seq ${e.seq} is predicted`);
    compared++;
  }
  assert.ok(compared >= 10);
  console.log(`[evidence] core and recompute predicted the same follow-up lists at ${compared} points`);
});

test('JS core: after a lapse a dispute is still accepted (to contest it, open a dispute)', { skip: skipTs }, () => {
  const { L } = H.replay(core, entries);
  const k = agentKey(lapse.body.agent);
  const b = { v: 1, target: lapse.body.receipt, by: k.id, claim: 'outcome_wrong', proposed_outcome: 'completed', evidence_ref: 'sample-evidence-after-lapse', at: entries[entries.length - 1].recorded_at };
  assert.equal(L.check('dispute_opened', b, [sigOf(k, 'agent', 'dispute_opened', b)]), null);
  const cs = { v: 1, receipt: lapse.body.receipt, agent: k.id, agree: false, ratings: null, note: null, signed_at: b.at };
  assert.match(L.check('countersign', cs, [sigOf(k, 'agent', 'countersign', cs)]), /countersign window closed/);
});

test('positive twins: the same prefixes with the follow-up in place verify clean (JS core and recompute)', { skip: skipTs }, () => {
  for (const f of [lapse, firstPanel, firstResolution]) {
    const prefix = entries.slice(0, f.seq);
    assert.deepEqual(H.replay(core, prefix).problems, [], `core, through seq ${f.seq}`);
    assert.deepEqual(rc.replay(prefix).problems, [], `recompute, through seq ${f.seq}`);
  }
  for (const [name, es] of Object.entries(positives)) {
    assert.deepEqual(H.replay(core, es).problems, [], `core: ${name}`);
    assert.deepEqual(rc.replay(es).problems, [], `recompute: ${name}`);
  }
});

test('independence (spec 04 §3): a rated tool whose receipts are all first-party is not independent', () => {
  const { S } = rc.replay(entries);
  const t = rc.compute(S, '2026-03-01T00:00:00Z').tools;
  const crm = t['sample-crm'].crm_update, booking = t['sample-booking'].booking;
  assert.ok(crm.verified_jobs >= 20 && crm.score !== null, 'sample-crm is rated');
  assert.equal(crm.first_party_jobs, crm.verified_jobs);
  assert.equal(crm.independent, false);
  assert.equal(booking.first_party_jobs, 0);
  assert.equal(booking.independent, true);
  console.log(`[evidence] sample-crm: ${crm.verified_jobs} jobs, all first-party, independent=false; sample-booking: ${booking.verified_jobs} jobs, independent=true`);
});

for (const [name, c] of Object.entries(cases)) {
  test(`negative control, JS core replay: ${name}`, { skip: skipTs }, () => {
    const p = H.replay(core, c.es).problems;
    assert.ok(p.some((x) => c.want.test(x)), p.join('\n') || 'no problems reported');
  });
  test(`negative control, recompute: ${name}`, () => {
    const p = rc.replay(c.es).problems;
    assert.ok(p.some((x) => c.want.test(x)), p.join('\n') || 'no problems reported');
  });
}

test('negative controls, Python verify_export.py: every tampered copy is NOT VERIFIED; the sample is VERIFIED', { skip: skipPy, timeout: 600000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'schore-followups-'));
  try {
    const run = (es) => {
      const f = join(dir, 'x.ndjson');
      writeFileSync(f, es.map((e) => canonical(e)).join('\n') + '\n');
      return spawnSync('python3', [PY_VERIFY, f], { encoding: 'utf8' });
    };
    const ok = run(entries);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    for (const [name, es] of Object.entries(positives)) {
      const r = run(es);
      assert.equal(r.status, 0, `${name}\n${r.stdout}`);
    }
    let refused = 0;
    for (const [name, c] of Object.entries(cases)) {
      const r = run(c.es);
      assert.equal(r.status, 1, `${name}\n${r.stdout}`);
      assert.match(r.stdout, /RESULT: NOT VERIFIED/, name);
      // Same wording as the JS tools for follow-up problems; rule failures are named in layer 2
      // (case.py), and the older window cases are judged on NOT VERIFIED alone.
      const pyWant = c.py ?? (/countersign after|6-day|early/.test(name) ? null : c.want);
      if (pyWant) assert.match(r.stdout, pyWant, name);
      refused++;
    }
    console.log(`[evidence] python verify_export.py: sample VERIFIED; ${refused}/${Object.keys(cases).length} tampered copies NOT VERIFIED`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
