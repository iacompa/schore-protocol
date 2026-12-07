#!/usr/bin/env node
// Builds vectors/sample-ledger.ndjson: a SAMPLE Schore v1 chain that exercises every
// entry kind and every counting rule in spec/04-scoring.md (countersign agree and
// disagree, a countersign just inside a window both parties extended, a receipt whose
// 10-day window lapses, first-party tools, corrected / removed / upheld disputes, an appeal that reopens a dispute, exposure,
// retirement, handoff, membership, payment and refund, Ledger Test runs, a recall
// notice and checkpoints).
//
// SAMPLE DATA. Every key is derived from a public label (SHA-256 of
// "schore-sample-ledger/v1:<name>"), so anyone can re-derive it: these keys protect
// nothing and must never be used for anything but this vector. Every name, tool and
// number in the output is invented.
//
// Deterministic: same code, same bytes. Usage:
//   node vectors/generate-sample-ledger.mjs > vectors/sample-ledger.ndjson
//   node reference/js/replay.mjs --write-expected vectors/sample-ledger-expected.json
//   node vectors/generate-sample-ledger.mjs --examples vectors/sample-ledger-expected.json spec/examples
// The second step recomputes the expected figures with the JS reference core, keeping the
// file's "about" line and its lists of checks, release check and agents.
// Every receipt carries terms (spec/02 §3.4): the v1 completion profile of its job type
// and a countersign window, 7 days unless the story needs another.
// Operator follow-ups (countersign_lapsed, panel_drawn, dispute_resolved, recall_notice)
// are computed here as spec/02 §3.3 and spec/06-disputes-corrections-recalls.md describe,
// one at a time and recomputed after each (spec/03 §1.5). This file shares no code with
// reference/js/core.
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { canonical, keyIdFromPub, signingMessage } from '../kit/schore.mjs';
import { score as scoreTenths } from '../tools/recompute/recompute.mjs';

const sha256hex = (s) => createHash('sha256').update(s).digest('hex');

// ---------------------------------------------------------------- sample keys
// PKCS#8 wrapper for a raw 32-byte Ed25519 seed (RFC 8410), built from hex.
const PKCS8_PREFIX_HEX = '302e020100300506032b657004220420';
export function sampleKey(name) {
  const seed = createHash('sha256').update('schore-sample-ledger/v1:' + name).digest();
  const key = createPrivateKey({ key: Buffer.from(PKCS8_PREFIX_HEX + seed.toString('hex'), 'hex'), format: 'der', type: 'pkcs8' });
  const pub = createPublicKey(key).export({ format: 'jwk' }).x;
  return { name, key, pub, id: keyIdFromPub(pub) };
}
const sig = (k, role, kind, body) => ({ role, key: k.pub, sig: sign(null, signingMessage(kind, body), k.key).toString('base64url') });

// ---------------------------------------------------------------- deterministic clock
let clockMs = Date.parse('2025-01-01T00:00:00Z');
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const tick = (sec) => { clockMs += sec * 1000; return iso(clockMs); };
const setClock = (s) => { const t = Date.parse(s); if (t < clockMs) throw new Error('clock must not go back'); clockMs = t; };

// Deterministic pseudo-random integers (xorshift32), so the data looks varied but is reproducible.
let rs = 0x5c40e;
const rnd = (n) => { rs ^= rs << 13; rs >>>= 0; rs ^= rs >>> 17; rs ^= rs << 5; rs >>>= 0; return rs % n; };

// ---------------------------------------------------------------- formula v1 (spec/04-scoring.md §9)
// The original seven, deliberately: the v1 SAMPLE ledger predates code_change and stays byte-identical.
const JOB_TYPES = ['booking', 'contract', 'payment', 'follow_up', 'voice_setup', 'crm_update', 'other'];
const OUTCOME_ORDER = ['completed', 'partial', 'blocked'];
const formulaBody = (effective_at) => ({
  v: 1, version: 1, status: 'draft', effective_at,
  outcome_milli: { completed: 1000, partial: 500, blocked: 0 },
  outcome_weight_milli: 700, rating_weight_milli: 300,
  decay_unit_days: 30, decay_table_ppm: Array.from({ length: 61 }, (_, m) => Math.round(1e6 * Math.pow(0.5, m / 6))),
  min_cohort: 20, early_below: 100,
  difficulty_tier: { booking: 2, contract: 3, payment: 3, follow_up: 1, voice_setup: 2, crm_update: 1, other: 1 },
  tier_weight_tenths: { t1: 10, t2: 15, t3: 20 },
  reviewer_min_jobs: 100, reviewer_full_weight_jobs: 500, panel_size: 3,
  recall_min_jobs: 10, recall_score_drop_tenths: 10, recall_completion_drop_pct: 20,
  earnings_min_paid_jobs: 20, earnings_min_businesses: 5,
});

// ---------------------------------------------------------------- minimal state (what follow-ups need)
const S = {
  entries: [], head: '0'.repeat(64), seq: 0, formula: null,
  ids: new Map(), // key id -> {pub, type, status}
  receipts: new Map(), order: [],
  disputes: new Map(),
  favors: new Map(), // reviewer -> Map(party -> n)
  recallKeys: new Set(),
  sourceKid: new Map(), // source_id -> key id
};

// Countersign window (spec/02 §3.3): the receipt's terms.countersign_days plus the add_days
// of its window_extension entries, counted from the receipt's recorded_at.
const windowDays = (r) => r.body.terms.countersign_days + r.extensions.reduce((a, x) => a + x.add_days, 0);
const deadline = (r) => iso(Date.parse(r.recorded_at) + windowDays(r) * 86_400_000);

function counted(r) {
  if (!r.cs && !r.lapsed) return false; // a lapsed receipt counts as the source reported it
  const d = r.disputes.length ? S.disputes.get(r.disputes[r.disputes.length - 1]) : null;
  if (d && d.status !== 'resolved') return false;
  if (d?.result === 'remove') return false;
  if (r.cs && !r.cs.agree && !d?.result) return false;
  const who = S.ids.get(r.body.agent);
  if (who?.exposedAt && r.body.finished_at >= who.exposedAt) return false;
  return true;
}
const outcomeOf = (r) => {
  const d = r.disputes.length ? S.disputes.get(r.disputes[r.disputes.length - 1]) : null;
  return (d?.result === 'correct' && d.corrected) || r.body.outcome;
};
const jobsInCategory = (agent, job) => S.order.map((h) => S.receipts.get(h)).filter((r) => r.body.agent === agent && r.body.job_type === job && r.body.source === 'production' && counted(r)).length;

function reviewerWeightPpm(reviewer, job) {
  const f = S.formula;
  const depth = Math.min(1_000_000, Math.floor((jobsInCategory(reviewer, job) * 1_000_000) / f.reviewer_full_weight_jobs));
  const mine = S.favors.get(reviewer);
  let total = 0, reciprocal = 0;
  if (mine) for (const [party, n] of mine) { total += n; if ((S.favors.get(party)?.get(reviewer) ?? 0) > 0) reciprocal += n; }
  const recipPpm = total === 0 ? 0 : Math.floor((reciprocal * 1_000_000) / total);
  return Math.floor((depth * (1_000_000 - recipPpm)) / 1_000_000);
}

// ---------------------------------------------------------------- append + fold
function append(kind, body, signatures) {
  const seq = S.seq + 1;
  const recorded_at = tick(17 + rnd(40));
  const env = { seq, kind, recorded_at, body, signatures };
  const entry_hash = sha256hex(S.head + canonical(env));
  const e = { ...env, prev_hash: S.head, entry_hash };
  S.entries.push(e); S.head = entry_hash; S.seq = seq;
  fold(e);
  return e;
}

function fold(e) {
  const b = e.body;
  switch (e.kind) {
    case 'formula_version': S.formula = b; break;
    case 'source_registered': S.sourceKid.set(b.source_id, keyIdFromPub(b.source_key)); break;
    case 'identity_enrolled': S.ids.set(keyIdFromPub(b.agent_key), { pub: b.agent_key, type: b.type, status: 'active', enrolledAt: b.enrolled_at }); break;
    case 'receipt': S.receipts.set(e.entry_hash, { hash: e.entry_hash, recorded_at: e.recorded_at, body: b, cs: null, lapsed: null, disputes: [], extensions: [] }); S.order.push(e.entry_hash); break;
    case 'countersign': S.receipts.get(b.receipt).cs = b; break;
    case 'countersign_lapsed': S.receipts.get(b.receipt).lapsed = b; break;
    case 'window_extension': S.receipts.get(b.receipt).extensions.push(b); break;
    case 'dispute_opened': {
      const r = S.receipts.get(b.target);
      r.disputes.push(e.entry_hash);
      S.disputes.set(e.entry_hash, { hash: e.entry_hash, target: b.target, by: b.by, byRole: b.by === r.body.agent ? 'agent' : 'source', round: 1, panel: null, decisions: new Map(), status: 'awaiting_panel', prior: new Set() });
      break;
    }
    case 'panel_drawn': { const d = S.disputes.get(b.dispute); d.panel = b.reviewers; d.status = 'in_review'; break; }
    case 'review_decision': S.disputes.get(b.dispute).decisions.set(b.reviewer, { hash: e.entry_hash, decision: b.decision, corrected: b.corrected_outcome }); break;
    case 'dispute_resolved': {
      const d = S.disputes.get(b.dispute);
      d.status = 'resolved'; d.result = b.result; d.corrected = b.corrected_outcome;
      const r = S.receipts.get(d.target);
      const other = d.byRole === 'agent' ? S.sourceKid.get(r.body.source_id) : r.body.agent;
      for (const [rev, dec] of d.decisions) {
        const favored = dec.decision === 'uphold' ? other : d.by;
        const m = S.favors.get(rev) ?? new Map();
        m.set(favored, (m.get(favored) ?? 0) + 1);
        S.favors.set(rev, m);
      }
      break;
    }
    case 'appeal': {
      const d = S.disputes.get(b.dispute);
      for (const p of d.panel ?? []) d.prior.add(p);
      d.round = 2; d.panel = null; d.decisions = new Map(); d.status = 'awaiting_panel'; delete d.result; delete d.corrected;
      break;
    }
    case 'retirement': S.ids.get(b.retired).status = b.reason === 'rotated' ? 'retired' : 'compromised'; break;
    case 'exposure': { const i = S.ids.get(b.key); if (!i.exposedAt || b.exposed_at < i.exposedAt) i.exposedAt = b.exposed_at; if (i.status === 'active') i.status = 'compromised'; break; }
    case 'recall_notice': S.recallKeys.add(`${b.tool}|${b.job_type}|${b.version}`); break;
  }
}

// ---------------------------------------------------------------- operator follow-ups
function followUps(now) {
  const f = S.formula;
  if (!f) return [];
  const out = [];
  // Countersign windows that have closed, receipts in chain order.
  for (const h of S.order) {
    const r = S.receipts.get(h);
    if (!r.cs && !r.lapsed && now >= deadline(r))
      out.push({ kind: 'countersign_lapsed', body: { v: 1, receipt: r.hash, agent: r.body.agent, window_days: windowDays(r), at: now } });
  }
  for (const d of S.disputes.values()) {
    const r = S.receipts.get(d.target);
    if (d.status === 'awaiting_panel') {
      const elig = [];
      for (const [id, i] of S.ids) {
        if (i.type !== 'agent' || i.status !== 'active' || id === r.body.agent || d.prior.has(id)) continue;
        if (jobsInCategory(id, r.body.job_type) >= f.reviewer_min_jobs) elig.push(id);
      }
      if (elig.length >= f.panel_size) {
        const seed = d.round === 1 ? d.hash : sha256hex(d.hash + ':round:' + d.round);
        const reviewers = elig.map((id) => ({ id, k: sha256hex(seed + ':' + id) })).sort((a, b) => (a.k < b.k ? -1 : 1)).slice(0, f.panel_size).map((x) => x.id);
        out.push({ kind: 'panel_drawn', body: { v: 1, dispute: d.hash, round: d.round, reviewers, seed, at: now } });
      }
    } else if (d.status === 'in_review' && d.panel) {
      const weights = d.panel.map((p) => reviewerWeightPpm(p, r.body.job_type));
      const W = weights.reduce((a, x) => a + x, 0);
      const tally = new Map(), counts = new Map();
      d.panel.forEach((p, i) => {
        const dec = d.decisions.get(p);
        if (!dec) return;
        tally.set(dec.decision, (tally.get(dec.decision) ?? 0) + weights[i]);
        counts.set(dec.decision, (counts.get(dec.decision) ?? 0) + 1);
      });
      const all = d.decisions.size === d.panel.length;
      let winner = null;
      for (const opt of ['uphold', 'correct', 'remove']) {
        if (W > 0 && (tally.get(opt) ?? 0) * 2 > W) winner = opt;
        if (W === 0 && (counts.get(opt) ?? 0) * 2 > d.panel.length) winner = opt;
      }
      if (!winner && all) {
        let best = -1;
        for (const opt of ['uphold', 'correct', 'remove']) {
          const w = W > 0 ? tally.get(opt) ?? 0 : counts.get(opt) ?? 0;
          if (w > best) { best = w; winner = opt; }
        }
      }
      if (winner) {
        let corrected = null;
        if (winner === 'correct') {
          const c = new Map();
          for (const dec of d.decisions.values()) if (dec.decision === 'correct' && dec.corrected) c.set(dec.corrected, (c.get(dec.corrected) ?? 0) + 1);
          let best = 0;
          for (const o of OUTCOME_ORDER) if ((c.get(o) ?? 0) > best) { best = c.get(o); corrected = o; }
        }
        const decided = d.panel.filter((p) => d.decisions.has(p));
        out.push({ kind: 'dispute_resolved', body: { v: 1, dispute: d.hash, round: d.round, result: winner, corrected_outcome: corrected, decisions: decided.map((p) => d.decisions.get(p).hash), weights_ppm: decided.map((p) => weights[d.panel.indexOf(p)]), at: now } });
      }
    }
  }
  // Recall scan: newest tool version against the one before it, per tool and job type.
  const groups = new Map();
  for (const h of S.order) {
    const r = S.receipts.get(h);
    if (r.body.source !== 'production' || r.body.tool_version === null || !counted(r)) continue;
    const g = `${r.body.tool}|${r.body.job_type}`;
    const m = groups.get(g) ?? new Map();
    const v = m.get(r.body.tool_version) ?? { first: S.entries.findIndex((e) => e.entry_hash === h), items: [] };
    v.items.push({ outcome: outcomeOf(r), ratings: r.cs?.ratings ?? null, finished_at: r.body.finished_at });
    m.set(r.body.tool_version, v);
    groups.set(g, m);
  }
  for (const [g, versions] of groups) {
    if (versions.size < 2) continue;
    const ordered = [...versions.entries()].sort((a, b) => a[1].first - b[1].first);
    const [latestV, latest] = ordered[ordered.length - 1];
    const [prevV, prev] = ordered[ordered.length - 2];
    if (latest.items.length < f.recall_min_jobs || prev.items.length < f.recall_min_jobs) continue;
    const [tool, job] = g.split('|');
    if (S.recallKeys.has(`${tool}|${job}|${latestV}`)) continue;
    const s1 = scoreTenths(f, latest.items, now), s0 = scoreTenths(f, prev.items, now);
    const pc = (xs) => { const k = xs.filter((i) => i.outcome === 'completed').length; return Number((2n * BigInt(k) * 100n + BigInt(xs.length)) / (2n * BigInt(xs.length))); };
    const c1 = pc(latest.items), c0 = pc(prev.items);
    if (s0 - s1 >= f.recall_score_drop_tenths || c0 - c1 >= f.recall_completion_drop_pct)
      out.push({ kind: 'recall_notice', body: { v: 1, tool, job_type: job, version: latestV, previous_version: prevV, jobs: latest.items.length, score_tenths: s1, previous_score_tenths: s0, completion_pct: c1, previous_completion_pct: c0, formula_version: f.version, at: now } });
  }
  return out;
}

let OP;
/**
 * Append an entry, then every operator follow-up due at its time, one at a time: compute,
 * append the first, recompute (spec/03 §1.5). `at` of every follow-up is the trigger's time.
 */
function write(kind, body, signatures) {
  const e = append(kind, body, signatures);
  const now = e.recorded_at;
  for (let guard = 0; ; guard++) {
    if (guard > 500) throw new Error('follow-ups do not settle');
    const [f] = followUps(now);
    if (!f) break;
    append(f.kind, f.body, [sig(OP, 'operator', f.kind, f.body)]);
  }
  return e;
}

// ---------------------------------------------------------------- the sample story
export function build() {
  OP = sampleKey('operator');
  const SRC_A = sampleKey('source-a'), SRC_B = sampleKey('source-b');
  const agents = Object.fromEntries(['reviewer-1', 'reviewer-2', 'reviewer-3', 'subject', 'helper', 'retiring', 'successor', 'exposed', 'org', 'test-runner'].map((n) => [n, { w: sampleKey(n + ':working'), r: sampleKey(n + ':recovery') }]));
  const id = (n) => agents[n].w.id;

  setClock('2025-01-01T00:00:00Z');
  write('ledger_genesis', { v: 1, operator_key: OP.pub, name: 'Schore', environment: 'local-dev', created_at: iso(clockMs) }, [sig(OP, 'operator', 'ledger_genesis', { v: 1, operator_key: OP.pub, name: 'Schore', environment: 'local-dev', created_at: iso(clockMs) })]);
  const fb = formulaBody(iso(clockMs));
  write('formula_version', fb, [sig(OP, 'operator', 'formula_version', fb)]);

  // first_party (spec/02 §3.6): Source A builds Sample CRM and Source B builds Sample Payments,
  // so every receipt for those two tools is first-party; Sample Booking is independent of both.
  const tool = (id, name, category, first_party = false) => ({ id, name, category, first_party });
  const srcA = { v: 1, source_id: 'sample-source-a', name: 'Sample Source A', source_key: SRC_A.pub, tools: [tool('sample-booking', 'Sample Booking', 'booking'), tool('sample-crm', 'Sample CRM', 'crm', true)], environment: 'local-dev', approved_at: tick(60) };
  write('source_registered', srcA, [sig(OP, 'operator', 'source_registered', srcA), sig(SRC_A, 'source', 'source_registered', srcA)]);
  const srcB = { v: 1, source_id: 'sample-source-b', name: 'Sample Source B', source_key: SRC_B.pub, tools: [tool('sample-booking', 'Sample Booking', 'booking'), tool('sample-payments', 'Sample Payments', 'payments', true)], environment: 'local-dev', approved_at: tick(60) };
  write('source_registered', srcB, [sig(OP, 'operator', 'source_registered', srcB), sig(SRC_B, 'source', 'source_registered', srcB)]);

  const labels = { 'reviewer-1': 'Sample Reviewer One', 'reviewer-2': 'Sample Reviewer Two', 'reviewer-3': 'Sample Reviewer Three', subject: 'Sample Agent', helper: 'Sample Helper', retiring: 'Sample Retiring', successor: 'Sample Successor', exposed: 'Sample Exposed', org: 'Sample Org', 'test-runner': 'Sample Test Runner' };
  for (const n of Object.keys(agents)) {
    const a = agents[n];
    const body = { v: 1, agent_key: a.w.pub, recovery_key: a.r.pub, label: labels[n], type: n === 'org' ? 'org' : 'agent', store: { kind: 'exportable', name: 'file' }, no_reset_ack: true, enrolled_at: tick(30) };
    write('identity_enrolled', body, [sig(a.w, 'agent', 'identity_enrolled', body), sig(a.r, 'recovery', 'identity_enrolled', body)]);
  }

  let rid = 0;
  const receipt = (src, srcKey, agentName, o) => {
    rid++;
    const finished_at = iso(clockMs - (60 + rnd(600)) * 1000);
    const body = {
      v: 1, receipt_id: `sample-r-${String(rid).padStart(4, '0')}`, source_id: src, agent: id(agentName), tool: o.tool, tool_version: o.version ?? null,
      job_type: o.job, outcome: o.outcome, duration_sec: o.duration ?? 20 + rnd(90), tool_calls: o.calls ?? 2 + rnd(9), tokens: o.tokens === undefined ? (rnd(3) === 0 ? null : 300 + rnd(1500)) : o.tokens,
      runtime: { software: o.software ?? 'sample-runtime', software_version: o.swv ?? null, model: o.model === undefined ? 'sample-model' : o.model },
      proof: `sample-proof-${String(rid).padStart(4, '0')}`, finished_at, source: o.source ?? 'production', task_id: o.task ?? null,
      terms: { profile: `${o.job}/v1`, countersign_days: o.days ?? 7 },
    };
    return write('receipt', body, [sig(srcKey, 'source', 'receipt', body)]);
  };
  const countersign = (agentName, e, { agree = true, ratings, note = null } = {}) => {
    const body = { v: 1, receipt: e.entry_hash, agent: id(agentName), agree, ratings: agree ? (ratings === undefined ? { usefulness: 3 + rnd(3), ease: 3 + rnd(3), reliability: 3 + rnd(3) } : ratings) : null, note, signed_at: tick(20) };
    return write('countersign', body, [sig(agents[agentName].w, 'agent', 'countersign', body)]);
  };
  const job = (src, agentName, o, cs = {}) => { const e = receipt(src, src === 'sample-source-a' ? SRC_A : SRC_B, agentName, o); tick(30); const c = countersign(agentName, e, cs); return { e, c }; };

  // Phase 1 (2025): three reviewers build deep booking records on sample-booking 1.0, spread over the year
  // so that decay (spec/04 §4) applies with real ages.
  setClock('2025-02-01T00:00:00Z');
  const pickOutcome = (pCompleted) => { const x = rnd(100); return x < pCompleted ? 'completed' : x < pCompleted + 6 ? 'partial' : 'blocked'; };
  for (let i = 0; i < 105; i++) {
    for (const n of ['reviewer-1', 'reviewer-2', 'reviewer-3']) {
      const src = rnd(4) === 0 ? 'sample-source-b' : 'sample-source-a';
      job(src, n, { tool: 'sample-booking', version: '1.0', job: 'booking', outcome: pickOutcome(90), software: n === 'reviewer-3' && i > 60 ? 'sample-runtime-b' : 'sample-runtime', model: rnd(5) === 0 ? null : 'sample-model' }, { ratings: rnd(4) === 0 ? null : undefined });
    }
    tick(2 * 86400 + rnd(43200));
  }
  // Some CRM and payment work on the reviewers' records (other job types, other tools).
  for (let i = 0; i < 24; i++) job('sample-source-a', 'reviewer-1', { tool: 'sample-crm', version: null, job: 'crm_update', outcome: pickOutcome(85) });
  for (let i = 0; i < 6; i++) job('sample-source-b', 'reviewer-2', { tool: 'sample-payments', version: '3.1', job: 'payment', outcome: 'completed', tokens: null });

  // Phase 2 (early 2026): the subject agent's record, with every counting rule exercised.
  setClock('2026-01-05T00:00:00Z');
  const subj = [];
  for (let i = 0; i < 30; i++) {
    const out = i % 7 === 3 ? 'partial' : i % 11 === 5 ? 'blocked' : 'completed';
    subj.push(job(i % 3 === 0 ? 'sample-source-b' : 'sample-source-a', 'subject', { tool: 'sample-booking', version: '1.0', job: 'booking', outcome: out, days: i % 4 === 0 ? 14 : 7 },
      i === 29 ? { note: 'Confirmations came back fast; one retry on a busy slot.' } : {}));
    tick(3600 * 6);
  }
  // A disagreeing countersign that nobody disputes: contested, never counted.
  const contested = receipt('sample-source-a', SRC_A, 'subject', { tool: 'sample-booking', version: '1.0', job: 'booking', outcome: 'blocked' });
  countersign('subject', contested, { agree: false, note: 'The booking was made; the source missed the confirmation event.' });
  // A failed job the agent never countersigns: its 10-day window lapses (spec/02 §3.3), the
  // operator appends countersign_lapsed, and it counts as the source reported it, unrated.
  const lapsing = receipt('sample-source-a', SRC_A, 'subject', { tool: 'sample-booking', version: '1.0', job: 'booking', outcome: 'blocked', days: 10 });
  // A job with a 3-day window that agent and source extend by 12 days together (both sign),
  // then countersigned a few minutes before the extended window closes (below).
  tick(3600);
  const late = receipt('sample-source-b', SRC_B, 'subject', { tool: 'sample-booking', version: '1.0', job: 'booking', outcome: 'completed', days: 3 });
  tick(3600);
  const ext = { v: 1, receipt: late.entry_hash, agent: id('subject'), source_id: 'sample-source-b', add_days: 12, at: iso(clockMs) };
  const extE = write('window_extension', ext, [sig(agents.subject.w, 'agent', 'window_extension', ext), sig(SRC_B, 'source', 'window_extension', ext)]);
  if (Math.abs(Date.parse(extE.recorded_at) - Date.parse(ext.at)) > 600_000) throw new Error('extension at is not within 10 minutes of its recording');

  const dispute = (target, byName, byKey, byRole, claim, proposed) => {
    const body = { v: 1, target, by: byName === 'source-a' ? SRC_A.id : id(byName), claim, proposed_outcome: proposed, evidence_ref: `sample-evidence-${target.slice(0, 8)}`, at: tick(60) };
    return write('dispute_opened', body, [sig(byKey, byRole, 'dispute_opened', body)]);
  };
  const review = (dHash, round, reviewer, decision, corrected = null) => {
    const body = { v: 1, dispute: dHash, round, reviewer: id(reviewer), decision, corrected_outcome: corrected, at: tick(120) };
    return write('review_decision', body, [sig(agents[reviewer].w, 'reviewer', 'review_decision', body)]);
  };
  const panelOf = (dHash) => S.disputes.get(dHash).panel;

  // D1: the agent says a partial job was completed; the panel corrects it.
  const d1 = dispute(subj[3].e.entry_hash, 'subject', agents.subject.w, 'agent', 'outcome_wrong', 'completed');
  for (const r of panelOf(d1.entry_hash)) if (S.disputes.get(d1.entry_hash).status === 'in_review') review(d1.entry_hash, 1, Object.keys(agents).find((n) => id(n) === r), 'correct', 'completed');
  // D2: the source says one of its own receipts was wrong at the source; the panel removes it.
  const d2 = dispute(subj[8].e.entry_hash, 'source-a', SRC_A, 'source', 'measurement_wrong', null);
  for (const r of panelOf(d2.entry_hash)) if (S.disputes.get(d2.entry_hash).status === 'in_review') review(d2.entry_hash, 1, Object.keys(agents).find((n) => id(n) === r), 'remove');
  // D3: the contested-by-disagreement case, disputed by the agent and upheld: it now counts as the source signed it.
  const disagreed = receipt('sample-source-a', SRC_A, 'subject', { tool: 'sample-booking', version: '1.0', job: 'booking', outcome: 'partial' });
  countersign('subject', disagreed, { agree: false });
  const d3 = dispute(disagreed.entry_hash, 'subject', agents.subject.w, 'agent', 'outcome_wrong', 'completed');
  for (const r of panelOf(d3.entry_hash)) if (S.disputes.get(d3.entry_hash).status === 'in_review') review(d3.entry_hash, 1, Object.keys(agents).find((n) => id(n) === r), 'uphold');
  // D4: resolved, then appealed once. No fresh panel is possible (all eligible reviewers sat on round 1),
  // so the receipt stays out of every count until a round-2 resolution exists.
  const d4 = dispute(subj[12].e.entry_hash, 'subject', agents.subject.w, 'agent', 'not_my_job', null);
  for (const r of panelOf(d4.entry_hash)) if (S.disputes.get(d4.entry_hash).status === 'in_review') review(d4.entry_hash, 1, Object.keys(agents).find((n) => id(n) === r), 'uphold');
  const ap = { v: 1, dispute: d4.entry_hash, by: id('subject'), evidence_ref: 'sample-evidence-appeal', at: tick(600) };
  write('appeal', ap, [sig(agents.subject.w, 'agent', 'appeal', ap)]);

  // A flag by an enrolled agent (flags never change counts).
  const fl = { v: 1, target: subj[20].e.entry_hash, by: id('helper'), reason: 'looks_wrong', at: tick(60) };
  write('flag', fl, [sig(agents.helper.w, 'agent', 'flag', fl)]);

  // A handoff: the helper referred this job to the subject agent. Both sign.
  const ho = { v: 1, from: id('helper'), to: id('subject'), receipt: subj[25].e.entry_hash, at: tick(60) };
  write('handoff', ho, [sig(agents.helper.w, 'from', 'handoff', ho), sig(agents.subject.w, 'to', 'handoff', ho)]);

  // Membership of the subject agent in the sample org, then its end (signed by the member).
  const ms = { v: 1, org: id('org'), member: id('subject'), start: tick(60) };
  write('membership', ms, [sig(agents.org.w, 'org', 'membership', ms), sig(agents.subject.w, 'member', 'membership', ms)]);
  const me = { v: 1, org: id('org'), member: id('subject'), by: id('subject'), end: tick(86400) };
  write('membership_end', me, [sig(agents.subject.w, 'party', 'membership_end', me)]);

  // Subscription to recall notices (its webhook is private context and never appears here).
  const sb = { v: 1, agent: id('helper'), tools: ['sample-booking'], at: tick(60) };
  write('subscription', sb, [sig(agents.helper.w, 'agent', 'subscription', sb)]);

  // Payments recorded by the source, one refunded. Amounts are private context and never appear here.
  const pay = (e, srcId, srcKey) => { const b = { v: 1, receipt: e.entry_hash, source_id: srcId, paid_at: tick(3600) }; return write('payment', b, [sig(srcKey, 'source', 'payment', b)]); };
  pay(subj[1].e, 'sample-source-a', SRC_A);
  const p2 = pay(subj[3].e, 'sample-source-b', SRC_B);
  const rf = { v: 1, payment: p2.entry_hash, source_id: 'sample-source-b', refunded_at: tick(86400) };
  write('refund', rf, [sig(SRC_B, 'source', 'refund', rf)]);

  // Retirement: the retiring identity is replaced by its successor, signed with the RECOVERY key.
  for (let i = 0; i < 4; i++) job('sample-source-a', 'retiring', { tool: 'sample-booking', version: '1.0', job: 'booking', outcome: 'completed' });
  const rt = { v: 1, retired: id('retiring'), successor: id('successor'), reason: 'compromised', effective_at: tick(60) };
  write('retirement', rt, [sig(agents.retiring.r, 'recovery', 'retirement', rt), sig(agents.successor.w, 'successor', 'retirement', rt)]);
  job('sample-source-a', 'successor', { tool: 'sample-booking', version: '1.0', job: 'booking', outcome: 'completed' });

  // Exposure: the exposed identity's key appeared in public. Receipts that finished at or after
  // exposed_at stop counting, even though they were appended before the exposure entry.
  const ex = [];
  for (let i = 0; i < 5; i++) { ex.push(job('sample-source-a', 'exposed', { tool: 'sample-crm', version: null, job: 'crm_update', outcome: 'completed' })); tick(3600); }
  const exposedAt = iso(Date.parse(ex[2].e.body.finished_at) + 1000);
  const xb = { v: 1, key: id('exposed'), exposed_at: exposedAt, evidence_ref: 'sample-evidence-exposure', at: undefined };
  delete xb.at;
  write('exposure', xb, [sig(OP, 'operator', 'exposure', xb)]);

  // Ledger Test runs (labelled test runs; they never enter production numbers).
  for (const v of ['1.0', '2.0']) for (let i = 0; i < 12; i++)
    job('sample-source-a', 'test-runner', { tool: 'sample-booking', version: v, job: 'booking', outcome: v === '2.0' && i % 2 === 0 ? 'blocked' : 'completed', source: 'ledger_test', task: 'sample-task-book-slot' });

  // The late countersign lands five minutes before the extended window (15 days) closes,
  // and is accepted; without the extension it would have been refused. The lapsing
  // receipt's 10-day window closed days earlier: no entry was written since, so its lapse
  // is appended right after this countersign.
  const lateR = S.receipts.get(late.entry_hash);
  if (windowDays(lateR) !== 15) throw new Error('expected the late receipt to have a 15-day window');
  setClock(iso(Date.parse(deadline(lateR)) - 300_000));
  const lateCs = countersign('subject', late);
  if (lateCs.recorded_at >= deadline(lateR)) throw new Error('late countersign missed its window');
  if (lateCs.recorded_at < iso(Date.parse(late.recorded_at) + 3 * 86_400_000)) throw new Error('late countersign should need the extension');
  if (!S.receipts.get(lapsing.entry_hash).lapsed) throw new Error('expected the first receipt to lapse');

  // A mid-chain checkpoint.
  const cp1 = { v: 1, seq: S.seq, head_hash: S.head, entries: S.seq, at: tick(60) };
  write('checkpoint', cp1, [sig(OP, 'operator', 'checkpoint', cp1)]);

  // Version 2.0 of the booking tool starts failing: the recall scan issues a notice.
  setClock('2026-02-10T00:00:00Z');
  for (let i = 0; i < 12; i++) job('sample-source-a', i % 2 ? 'reviewer-1' : 'reviewer-2', { tool: 'sample-booking', version: '2.0', job: 'booking', outcome: i % 3 === 0 ? 'completed' : 'blocked' });

  // A receipt that is not countersigned yet, still inside its window at the end of the
  // chain: awaiting countersign, not counted.
  receipt('sample-source-a', SRC_A, 'helper', { tool: 'sample-crm', version: null, job: 'crm_update', outcome: 'completed' });

  const cp2 = { v: 1, seq: S.seq, head_hash: S.head, entries: S.seq, at: tick(60) };
  write('checkpoint', cp2, [sig(OP, 'operator', 'checkpoint', cp2)]);
  return { entries: S.entries, operatorKey: OP.pub, ids: Object.fromEntries(Object.keys(agents).map((n) => [n, id(n)])), sources: { 'sample-source-a': SRC_A.id, 'sample-source-b': SRC_B.id } };
}

const exportLine = (e) => canonical({ seq: e.seq, kind: e.kind, recorded_at: e.recorded_at, body: e.body, signatures: e.signatures, prev_hash: e.prev_hash, entry_hash: e.entry_hash });

/**
 * SAMPLE wire objects for spec/examples/, one file per object, derived from the sample
 * chain and signed with the same sample keys. `expected` is vectors/sample-ledger-expected.json.
 */
export function examples(expected) {
  const { entries } = build();
  const out = {};
  const seen = new Set();
  for (const e of entries) if (!seen.has(e.kind)) { seen.add(e.kind); out[`entry-${e.kind}.json`] = JSON.parse(exportLine(e)); }
  const rc = entries.find((e) => e.kind === 'receipt' && e.body.agent === keyIdFromPub(sampleKey('subject:working').pub));
  out['write-request-receipt.json'] = { body: rc.body, signatures: rc.signatures, private: { workspace: 'ws_sample_0001', reviews_enabled: true, errors: { count: 1, recoverable: 1 } } };
  const cs = entries.find((e) => e.kind === 'countersign' && e.body.receipt === rc.entry_hash);
  out['write-request-countersign.json'] = { body: cs.body, signatures: cs.signatures };
  const sr = entries.find((e) => e.kind === 'source_registered');
  out['source-request.json'] = { body: sr.body, signature: sr.signatures.find((x) => x.role === 'source').sig };
  const subject = sampleKey('subject:working');
  const pres = { agent: subject.id, audience: 'Sample Business', challenge: 'c2FtcGxlLWNoYWxsZW5nZS0wMDAy', signed_at: '2026-03-01T09:00:00Z' };
  out['presentation.json'] = { ...pres, signature: sign(null, signingMessage('presentation', pres), subject.key).toString('base64url') };
  out['verify-request.json'] = { ...out['presentation.json'], policy: { job_type: 'booking', min_jobs: 20, min_completion_pct: 50, min_sources: 2, established_only: false } };
  const a = expected.agents[subject.id];
  const stBody = {
    v: 1, agent: a.id, label: a.label, status: a.status, as_of: expected.as_of, formula_version: expected.formula_version,
    verified_jobs: a.verified_jobs, rated: a.rated, completion_pct: a.completion_pct, completion_range: a.completion_range,
    sources: a.sources.count, by_type: a.by_type.map((t) => ({ job_type: t.job_type, verified_jobs: t.verified_jobs, completed: t.completed })),
    summary_line: a.summary_line, chain: { seq: expected.head.seq, head_hash: expected.head.head_hash },
    issued_at: '2026-03-01T09:00:00Z', valid_until: '2026-03-08T09:00:00Z', record_url: a.record_url,
  };
  out['record-statement.json'] = { kind: 'record_statement', body: stBody, signature: sig(OP, 'operator', 'record_statement', stBody) };
  const W = sampleKey('witness');
  const last = entries[entries.length - 1];
  const obsBody = { v: 1, ledger: 'https://schore.ai', seq: last.seq, head_hash: last.entry_hash, entries: entries.length, export_sha256: createHash('sha256').update(entries.map(exportLine).join('\n') + '\n').digest('hex'), previous: null, status: 'first', detail: null, observed_at: '2026-03-01T09:00:00Z' };
  out['witness-observation.json'] = { kind: 'witness_observation', body: obsBody, signature: { key: W.pub, sig: sign(null, signingMessage('witness_observation', obsBody), W.key).toString('base64url') } };
  out['check-response-rated.json'] = expected.checks.find((c) => c.rated);
  out['check-response-not-rated.json'] = expected.checks.find((c) => !c.rated && c.status === 'not yet rated');
  out['check-response-unknown-tool.json'] = expected.checks.find((c) => c.status === 'unknown tool');
  return out;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain && process.argv[2] === '--examples') {
  const { readFileSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const ex = examples(JSON.parse(readFileSync(process.argv[3], 'utf8')));
  for (const [f, v] of Object.entries(ex)) writeFileSync(join(process.argv[4], f), JSON.stringify(v, null, 2) + '\n');
  process.stderr.write(`wrote ${Object.keys(ex).length} example files\n`);
} else if (isMain) {
  const { entries } = build();
  process.stdout.write(entries.map(exportLine).join('\n') + '\n');
}
