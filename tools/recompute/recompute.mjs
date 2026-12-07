#!/usr/bin/env node
// Schore — independent recompute.
//
// Anyone can run this against the public export and get the published numbers.
// It shares NO code with the ledger server: it is written from the published
// format (canonical JSON, Ed25519, hash chain) and the formula entry inside the
// export itself. Node built-ins only.
//
// It also re-derives every operator follow-up (countersign_lapsed, panel_drawn,
// dispute_resolved, recall_notice) from the entries before it, at the follow-up's own
// `at`, and reports follow-ups that were due but are missing (spec/03 §1.5 items 6-7).
// Countersign windows (spec/02 §3.3) and job terms (§3.4) are checked at each entry's
// own recorded_at: a countersign at or after the deadline, an extension the rules refuse,
// or a receipt naming an unpublished profile is a problem, and is not folded in.
//
//   node recompute.mjs --export <url|file.ndjson> [--as-of YYYY-MM-DDT00:00:00Z]
//   node recompute.mjs --compare <base_url>        fetch export + published numbers, compare every one
//   node recompute.mjs --verify-only <url|file>    chain + signatures only
//
// Exit code 0 = everything verified and matched; 1 = any mismatch or verification failure.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// ---------- published format ----------
export function canon(v) {
  if (v === null) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') { if (!Number.isSafeInteger(v)) throw new Error('non-integer number'); return String(v); }
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (typeof v === 'object') return '{' + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  throw new Error('unsupported ' + typeof v);
}
const sha = (s) => createHash('sha256').update(s).digest();
const ALPH = 'abcdefghijklmnopqrstuvwxyz234567';
export function keyId(pub) {
  const d = sha(Buffer.from(pub, 'base64url'));
  let bits = '';
  for (const b of d) bits += b.toString(2).padStart(8, '0');
  let s = '';
  for (let i = 0; i + 5 <= bits.length && s.length < 26; i += 5) s += ALPH[parseInt(bits.slice(i, i + 5), 2)];
  return 'sc1' + s;
}
export const message = (kind, body) => Buffer.from('schore:v1:' + kind + ':' + canon(body), 'utf8');
export function sigOk(pub, kind, body, sig) {
  try { return verify(null, message(kind, body), createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: pub }, format: 'jwk' }), Buffer.from(sig, 'base64url')); }
  catch { return false; }
}
export const entryHashOf = (prev, e) => sha(prev + canon({ seq: e.seq, kind: e.kind, recorded_at: e.recorded_at, body: e.body, signatures: e.signatures })).toString('hex');

// ---------- verify chain + signatures, and fold what scores need ----------
const FOLLOW_UP_KINDS = new Set(['countersign_lapsed', 'panel_drawn', 'dispute_resolved', 'recall_notice']);
// Published completion profiles (spec/02 §3.4): profile id -> the job type it is for.
export const PROFILES = { 'booking/v1': 'booking', 'crm_update/v1': 'crm_update', 'follow_up/v1': 'follow_up', 'payment/v1': 'payment', 'contract/v1': 'contract' };
// Countersign window limits (spec/02 §3.3).
export const WINDOW = { max_extensions: 2, max_total_days: 60, skew_ms: 10 * 60_000 };
const DAY = 86400000;
/** A receipt's window in days: its terms plus every extension. */
export const windowDays = (r) => r.terms.countersign_days + r.extensions.reduce((a, x) => a + x.add_days, 0);
/** The instant a receipt's countersign window closes. */
export const deadline = (r) => isoSec(Date.parse(r.recorded_at) + windowDays(r) * DAY);
const followUpName = (f) => `${f.kind} ${f.body.receipt ? 'for receipt ' + f.body.receipt : f.body.dispute ? `for dispute ${f.body.dispute} round ${f.body.round}` : ''}`;

export function replay(entries) {
  const problems = [];
  const S = { operator: null, formula: null, sources: new Map(), srcByKid: new Map(), ids: new Map(), receipts: new Map(), order: [], disputes: new Map(), favors: new Map(), recallKeys: new Set(), head: '0'.repeat(64), seq: 0 };
  let prev = '0'.repeat(64);
  // Completeness: after an entry and the follow-ups right after it, no lapse, panel draw or
  // resolution may still be due at that entry's recorded_at. Each is reported once.
  let trigger = null;
  const reported = new Set();
  const settle = () => {
    if (!trigger) return;
    for (const f of followUps(S, trigger.recorded_at)) {
      if (f.kind === 'recall_notice' || reported.has(followUpName(f))) continue;
      reported.add(followUpName(f));
      problems.push(`after seq ${trigger.seq} (${trigger.kind}): missing follow-up ${followUpName(f)}`);
    }
    trigger = null;
  };
  for (const e of entries) {
    const isFollowUp = FOLLOW_UP_KINDS.has(e.kind);
    if (!isFollowUp) settle();
    if (e.seq !== S.seq + 1) problems.push(`seq ${e.seq}: expected ${S.seq + 1}`);
    if (e.prev_hash !== prev) problems.push(`seq ${e.seq}: prev_hash does not match previous entry`);
    const h = entryHashOf(prev, e);
    if (h !== e.entry_hash) problems.push(`seq ${e.seq}: entry_hash mismatch (content altered)`);
    const b = e.body;
    // Who must have signed this entry.
    const idPub = (kid) => S.ids.get(kid)?.pub ?? S.srcByKid.get(kid)?.pub;
    const need = {
      ledger_genesis: [['operator', b.operator_key]],
      source_registered: [['operator', S.operator], ['source', b.source_key]],
      identity_enrolled: [['agent', b.agent_key], ['recovery', b.recovery_key]],
      receipt: [['source', S.sources.get(b.source_id)?.pub]],
      countersign: [['agent', S.ids.get(b.agent)?.pub]],
      window_extension: [['agent', S.ids.get(b.agent)?.pub], ['source', S.sources.get(b.source_id)?.pub]],
      flag: [['agent', S.ids.get(b.by)?.pub]],
      dispute_opened: [[S.ids.has(b.by) ? 'agent' : 'source', idPub(b.by)]],
      appeal: [[S.ids.has(b.by) ? 'agent' : 'source', idPub(b.by)]],
      review_decision: [['reviewer', S.ids.get(b.reviewer)?.pub]],
      handoff: [['from', S.ids.get(b.from)?.pub], ['to', S.ids.get(b.to)?.pub]],
      subscription: [['agent', S.ids.get(b.agent)?.pub]],
      retirement: [['recovery', S.ids.get(b.retired)?.recovery]],
      membership: [['org', S.ids.get(b.org)?.pub], ['member', S.ids.get(b.member)?.pub]],
      membership_end: [['party', S.ids.get(b.by)?.pub]],
      payment: [['source', S.sources.get(b.source_id)?.pub]],
      refund: [['source', S.sources.get(b.source_id)?.pub]],
    }[e.kind] ?? [['operator', S.operator]];
    if (e.signatures.length !== need.length) problems.push(`seq ${e.seq} (${e.kind}): expected ${need.length} signature(s)`);
    for (const [role, pub] of need) {
      const s = e.signatures.find((x) => x.role === role);
      if (!pub || !s || s.key !== pub || !sigOk(pub, e.kind, b, s.sig)) problems.push(`seq ${e.seq} (${e.kind}): ${role} signature missing or invalid`);
    }
    // Operator follow-ups: the body must be one the rules compute from the entries before it.
    if (isFollowUp && S.formula && !followUps(S, b.at).some((f) => f.kind === e.kind && canon(f.body) === canon(b)))
      problems.push(`seq ${e.seq} (${e.kind}): not the follow-up the rules compute at this point`);
    // Standing rules that depend on terms and the clock. A refused entry is not folded in.
    const refused = standing(S, e);
    if (refused) problems.push(`seq ${e.seq} (${e.kind}): ${refused}`);
    if (!refused) switch (e.kind) {
      case 'ledger_genesis': S.operator = b.operator_key; break;
      case 'formula_version': S.formula = b; break;
      case 'source_registered': S.sources.set(b.source_id, { pub: b.source_key, kid: keyId(b.source_key), firstParty: new Set(b.tools.filter((t) => t.first_party === true).map((t) => t.id)) }); S.srcByKid.set(keyId(b.source_key), { pub: b.source_key }); break;
      case 'identity_enrolled': S.ids.set(keyId(b.agent_key), { pub: b.agent_key, recovery: b.recovery_key, exposedAt: null, label: b.label, type: b.type, active: true }); break;
      case 'receipt': S.receipts.set(e.entry_hash, { ...b, hash: e.entry_hash, seq: e.seq, recorded_at: e.recorded_at, cs: null, lapsed: null, disputes: [], extensions: [] }); S.order.push(e.entry_hash); break;
      case 'countersign': { const r = S.receipts.get(b.receipt); if (r && !r.lapsed) r.cs = b; break; }
      case 'countersign_lapsed': { const r = S.receipts.get(b.receipt); if (r && !r.cs) r.lapsed = b; break; }
      case 'window_extension': S.receipts.get(b.receipt).extensions.push(b); break;
      case 'dispute_opened': {
        const r = S.receipts.get(b.target);
        if (!r) { problems.push(`seq ${e.seq} (dispute_opened): target is not a receipt in this chain`); break; }
        S.disputes.set(e.entry_hash, { hash: e.entry_hash, target: b.target, by: b.by, byAgent: r.agent === b.by, open: true, status: 'awaiting_panel', round: 1, panel: null, decisions: new Map(), prior: new Set(), result: null, corrected: null });
        r.disputes.push(e.entry_hash);
        break;
      }
      case 'panel_drawn': { const d = S.disputes.get(b.dispute); if (d) { d.panel = b.reviewers; d.status = 'in_review'; } break; }
      case 'review_decision': S.disputes.get(b.dispute)?.decisions.set(b.reviewer, { hash: e.entry_hash, decision: b.decision, corrected: b.corrected_outcome }); break;
      case 'dispute_resolved': {
        const d = S.disputes.get(b.dispute);
        if (!d) break;
        d.open = false; d.status = 'resolved'; d.result = b.result; d.corrected = b.corrected_outcome;
        // Each reviewer's decision favored one party: the other side when upholding, the disputer otherwise.
        const r = S.receipts.get(d.target);
        const other = d.byAgent ? S.sources.get(r.source_id).kid : r.agent;
        for (const [rev, dec] of d.decisions) {
          const m = S.favors.get(rev) ?? new Map();
          const favored = dec.decision === 'uphold' ? other : d.by;
          m.set(favored, (m.get(favored) ?? 0) + 1);
          S.favors.set(rev, m);
        }
        break;
      }
      case 'appeal': {
        const d = S.disputes.get(b.dispute);
        if (d) { for (const p of d.panel ?? []) d.prior.add(p); d.open = true; d.status = 'awaiting_panel'; d.round = 2; d.panel = null; d.decisions = new Map(); d.result = null; d.corrected = null; }
        break;
      }
      case 'retirement': { const i = S.ids.get(b.retired); if (i) i.active = false; break; }
      case 'exposure': { const i = S.ids.get(b.key); if (i) { if (!i.exposedAt || b.exposed_at < i.exposedAt) i.exposedAt = b.exposed_at; i.active = false; } break; }
      case 'recall_notice': S.recallKeys.add(`${b.tool}|${b.job_type}|${b.version}`); break;
    }
    if (!isFollowUp) trigger = e;
    prev = e.entry_hash; S.head = prev; S.seq = e.seq;
  }
  settle();
  return { S, problems };
}

/** Why the rules refuse this receipt, countersign or window_extension at its recorded_at; null if they do not. */
function standing(S, e) {
  const b = e.body;
  if (e.kind === 'receipt') {
    const job = PROFILES[b.terms?.profile];
    if (!job) return `unknown completion profile ${b.terms?.profile}`;
    if (job !== b.job_type) return `profile ${b.terms.profile} is for ${job} jobs, not ${b.job_type}`;
    const d = b.terms.countersign_days;
    if (!Number.isInteger(d) || d < 1 || d > 30) return 'terms.countersign_days must be 1-30';
    return null;
  }
  if (e.kind === 'countersign') {
    const r = S.receipts.get(b.receipt);
    if (!r) return 'receipt not found';
    if (r.lapsed) return "the receipt's countersign window already lapsed";
    if (e.recorded_at >= deadline(r)) return `recorded at or after the countersign deadline ${deadline(r)}`;
    return null;
  }
  if (e.kind === 'window_extension') {
    const r = S.receipts.get(b.receipt);
    if (!r) return 'receipt not found';
    if (r.agent !== b.agent) return "an extension must name the receipt's agent";
    if (r.source_id !== b.source_id) return "an extension must name the receipt's source";
    if (r.cs) return 'receipt already countersigned';
    if (r.lapsed) return 'countersign window already closed';
    if (r.extensions.length >= WINDOW.max_extensions) return `a window can be extended at most ${WINDOW.max_extensions} times`;
    if (windowDays(r) + b.add_days > WINDOW.max_total_days) return `a window can last at most ${WINDOW.max_total_days} days in total`;
    if (b.at >= deadline(r) || e.recorded_at >= deadline(r)) return 'an extension must be recorded before the window closes';
    if (Math.abs(Date.parse(e.recorded_at) - Date.parse(b.at)) > WINDOW.skew_ms) return 'extension `at` must be within 10 minutes of when it is recorded';
    return null;
  }
  return null;
}

// ---------- operator follow-ups, re-derived (spec/02 §3.3, spec/06) ----------
const isoSec = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const hex = (s) => createHash('sha256').update(s).digest('hex');
const jobsIn = (S, agent, job) => S.order.reduce((n, h) => { const r = S.receipts.get(h); return n + (r.agent === agent && r.job_type === job && r.source === 'production' && counted(S, r) ? 1 : 0); }, 0);
function weightPpm(S, reviewer, job) {
  const F = S.formula;
  const depth = Math.min(1_000_000, Math.floor((jobsIn(S, reviewer, job) * 1_000_000) / F.reviewer_full_weight_jobs));
  let total = 0, recip = 0;
  for (const [party, n] of S.favors.get(reviewer) ?? []) { total += n; if ((S.favors.get(party)?.get(reviewer) ?? 0) > 0) recip += n; }
  const recipPpm = total === 0 ? 0 : Math.floor((recip * 1_000_000) / total);
  return Math.floor((depth * (1_000_000 - recipPpm)) / 1_000_000);
}

/** Every follow-up the rules make due at `now`, in the order the operator appends them. */
export function followUps(S, now) {
  const F = S.formula;
  if (!F || !S.operator) return [];
  const out = [];
  for (const h of S.order) {
    const r = S.receipts.get(h);
    if (!r.cs && !r.lapsed && now >= deadline(r))
      out.push({ kind: 'countersign_lapsed', body: { v: 1, receipt: h, agent: r.agent, window_days: windowDays(r), at: now } });
  }
  for (const d of S.disputes.values()) {
    const r = S.receipts.get(d.target);
    if (d.status === 'awaiting_panel') {
      const elig = [...S.ids].filter(([id, i]) => i.type === 'agent' && i.active && id !== r.agent && !d.prior.has(id) && jobsIn(S, id, r.job_type) >= F.reviewer_min_jobs).map(([id]) => id);
      if (elig.length < F.panel_size) continue;
      const seed = d.round === 1 ? d.hash : hex(d.hash + ':round:' + d.round);
      const reviewers = elig.map((id) => [hex(seed + ':' + id), id]).sort((a, b) => (a[0] < b[0] ? -1 : 1)).slice(0, F.panel_size).map((x) => x[1]);
      out.push({ kind: 'panel_drawn', body: { v: 1, dispute: d.hash, round: d.round, reviewers, seed, at: now } });
    } else if (d.status === 'in_review' && d.panel) {
      const w = d.panel.map((p) => weightPpm(S, p, r.job_type));
      const W = w.reduce((a, x) => a + x, 0);
      const opts = ['uphold', 'correct', 'remove'];
      const weight = Object.fromEntries(opts.map((o) => [o, 0])), votes = Object.fromEntries(opts.map((o) => [o, 0]));
      d.panel.forEach((p, i) => { const dec = d.decisions.get(p); if (dec) { weight[dec.decision] += w[i]; votes[dec.decision]++; } });
      let result = opts.filter((o) => (W > 0 ? weight[o] * 2 > W : votes[o] * 2 > d.panel.length)).pop() ?? null;
      if (!result && d.decisions.size === d.panel.length) {
        // No majority with every decision in: the heaviest option wins; a tie goes to the first (uphold).
        const by = W > 0 ? weight : votes;
        result = opts.reduce((best, o) => (by[o] > by[best] ? o : best), opts[0]);
      }
      if (!result) continue;
      let corrected = null;
      if (result === 'correct') {
        const c = { completed: 0, partial: 0, blocked: 0 };
        for (const dec of d.decisions.values()) if (dec.decision === 'correct' && dec.corrected) c[dec.corrected]++;
        let best = 0;
        for (const o of ['completed', 'partial', 'blocked']) if (c[o] > best) { best = c[o]; corrected = o; }
      }
      const decided = d.panel.filter((p) => d.decisions.has(p));
      out.push({ kind: 'dispute_resolved', body: { v: 1, dispute: d.hash, round: d.round, result, corrected_outcome: corrected, decisions: decided.map((p) => d.decisions.get(p).hash), weights_ppm: decided.map((p) => w[d.panel.indexOf(p)]), at: now } });
    }
  }
  // Recall scan: per tool and job type, the newest version (by first counted receipt) against the one before it.
  const groups = new Map();
  for (const h of S.order) {
    const r = S.receipts.get(h);
    if (r.source !== 'production' || r.tool_version === null || !counted(S, r)) continue;
    const g = r.tool + '|' + r.job_type;
    if (!groups.has(g)) groups.set(g, new Map());
    const vs = groups.get(g);
    if (!vs.has(r.tool_version)) vs.set(r.tool_version, []);
    vs.get(r.tool_version).push({ outcome: outcomeOf(S, r), ratings: r.cs?.ratings ?? null, finished_at: r.finished_at });
  }
  for (const [g, vs] of groups) {
    if (vs.size < 2) continue;
    const order = [...vs.keys()];
    const latestV = order[order.length - 1], prevV = order[order.length - 2];
    const latest = vs.get(latestV), prevItems = vs.get(prevV);
    if (latest.length < F.recall_min_jobs || prevItems.length < F.recall_min_jobs) continue;
    const [tool, job_type] = g.split('|');
    if (S.recallKeys.has(`${g}|${latestV}`)) continue;
    const s1 = score(F, latest, now), s0 = score(F, prevItems, now);
    const c1 = pct(latest.filter((i) => i.outcome === 'completed').length, latest.length), c0 = pct(prevItems.filter((i) => i.outcome === 'completed').length, prevItems.length);
    if (s0 - s1 >= F.recall_score_drop_tenths || c0 - c1 >= F.recall_completion_drop_pct)
      out.push({ kind: 'recall_notice', body: { v: 1, tool, job_type, version: latestV, previous_version: prevV, jobs: latest.length, score_tenths: s1, previous_score_tenths: s0, completion_pct: c1, previous_completion_pct: c0, formula_version: F.version, at: now } });
  }
  return out;
}

function counted(S, r) {
  if (!r.cs && !r.lapsed) return false; // a lapsed receipt counts as the source reported it, unrated
  const d = r.disputes.length ? S.disputes.get(r.disputes[r.disputes.length - 1]) : null;
  if (d && d.open) return false;
  if (d && d.result === 'remove') return false;
  if (r.cs && !r.cs.agree && !(d && d.result)) return false;
  const i = S.ids.get(r.agent);
  if (i?.exposedAt && r.finished_at >= i.exposedAt) return false;
  return true;
}
/** The receipt's source declared it owns, builds or is paid by the receipt's tool (spec/02 §3.6). */
const firstParty = (S, r) => !!S.sources.get(r.source_id)?.firstParty.has(r.tool);
function outcomeOf(S, r) {
  const d = r.disputes.length ? S.disputes.get(r.disputes[r.disputes.length - 1]) : null;
  return d && d.result === 'correct' && d.corrected ? d.corrected : r.outcome;
}

// ---------- the formula, from the published formula entry ----------
const rnd = (a, b) => (2n * a + b) / (2n * b); // round half up, non-negative BigInts
export function score(F, items, asOf) {
  let num = 0n, den = 0n;
  for (const it of items) {
    const age = Math.max(0, Math.floor((Date.parse(asOf) - Date.parse(it.finished_at)) / 86400000));
    const w = BigInt(F.decay_table_ppm[Math.min(Math.floor(age / F.decay_unit_days), F.decay_table_ppm.length - 1)]);
    const o = BigInt(F.outcome_milli[it.outcome]);
    let q = 1000n * o;
    if (it.ratings) {
      const sum = BigInt(it.ratings.usefulness + it.ratings.ease + it.ratings.reliability);
      q = BigInt(F.outcome_weight_milli) * o + BigInt(F.rating_weight_milli) * rnd(sum * 1000n, 15n);
    }
    num += w * q; den += w;
  }
  return den === 0n ? null : Number(rnd(50n * num, den * 1000000n));
}
const pct = (p, n) => (n === 0 ? 0 : Number(rnd(BigInt(p) * 100n, BigInt(n))));
const avg = (s, n) => (n === 0 ? null : Number(rnd(BigInt(s), BigInt(n))));
const tenths = (t) => (t === null ? null : (t / 10).toFixed(1));
// 95% Wilson range in whole percent, rounded outward; integer method from spec/04-scoring.md §5.
function ceilSqrt(x) {
  if (x < 2n) return x;
  let r = BigInt(Math.floor(Math.sqrt(Number(x))));
  while (r * r > x) r--;
  while ((r + 1n) * (r + 1n) <= x) r++;
  return r * r === x ? r : r + 1n;
}
export function range(k, n) {
  const K = BigInt(k), N = BigInt(n);
  const t = 196n * ceilSqrt((38416n * N + 40000n * K * (N - K)) * N);
  const c = 20000n * K * N + 38416n * N, d = N * (20000n * N + 76832n);
  const hi = (100n * (c + t) + d - 1n) / d;
  return { low: c - t <= 0n ? 0 : Number((100n * (c - t)) / d), high: Number(hi > 100n ? 100n : hi) };
}

export function compute(S, asOf) {
  const F = S.formula;
  const prodCounted = S.order.map((h) => S.receipts.get(h)).filter((r) => r.source === 'production' && counted(S, r));
  const groups = new Map();
  for (const r of prodCounted) {
    const k = r.tool + '|' + r.job_type;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const tools = {};
  for (const [k, rs] of groups) {
    const [tool, job] = k.split('|');
    const n = rs.length, rated = n >= F.min_cohort;
    const tok = rs.filter((r) => r.tokens !== null);
    tools[tool] ??= {};
    tools[tool][job] = {
      verified_jobs: n,
      score: rated ? tenths(score(F, rs.map((r) => ({ outcome: outcomeOf(S, r), ratings: r.cs?.ratings ?? null, finished_at: r.finished_at })), asOf)) : null,
      completion_pct: rated ? pct(rs.filter((r) => outcomeOf(S, r) === 'completed').length, n) : null,
      completion_range: rated ? range(rs.filter((r) => outcomeOf(S, r) === 'completed').length, n) : null,
      sources: new Set(rs.map((r) => r.source_id)).size,
      // spec/04 §3: first-party receipts (spec/02 §3.6) count, but do not make a score independent.
      first_party_jobs: rs.filter((r) => firstParty(S, r)).length,
      independent: rs.filter((r) => !firstParty(S, r)).length >= F.min_cohort,
      avg_seconds: rated ? avg(rs.reduce((a, r) => a + r.duration_sec, 0), n) : null,
      avg_tool_calls: rated ? tenths(Number(rnd(BigInt(rs.reduce((a, r) => a + r.tool_calls, 0)) * 10n, BigInt(n)))) : null,
      avg_tokens: rated && tok.length ? avg(tok.reduce((a, r) => a + r.tokens, 0), tok.length) : null,
      tokens_measured_jobs: tok.length,
    };
  }
  const agents = {};
  for (const [id, i] of S.ids) {
    const rs = prodCounted.filter((r) => r.agent === id);
    const rated = rs.length >= F.min_cohort;
    agents[id] = {
      verified_jobs: rs.length,
      completion_pct: rated ? pct(rs.filter((r) => outcomeOf(S, r) === 'completed').length, rs.length) : null,
      completion_range: rated ? range(rs.filter((r) => outcomeOf(S, r) === 'completed').length, rs.length) : null,
      sources: new Set(rs.map((r) => r.source_id)).size,
      score: rated ? tenths(score(F, rs.map((r) => ({ outcome: outcomeOf(S, r), ratings: r.cs?.ratings ?? null, finished_at: r.finished_at })), asOf)) : null,
    };
  }
  return { as_of: asOf, formula_version: F.version, tools, agents };
}

// ---------- I/O ----------
async function loadText(src) {
  if (/^https?:\/\//.test(src)) {
    const res = await fetch(src);
    if (!res.ok) throw new Error(`${src}: HTTP ${res.status}`);
    return res.text();
  }
  return readFileSync(src, 'utf8');
}
export const parseNdjson = (t) => t.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

async function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const base = arg('--compare')?.replace(/\/$/, '');
  const src = arg('--export') ?? arg('--verify-only') ?? (base ? base + '/v1/export' : undefined);
  if (!src) { console.log('usage: recompute.mjs --export <url|file> [--as-of ISO] | --compare <base_url> | --verify-only <url|file>'); return 1; }
  const entries = parseNdjson(await loadText(src));
  const { S, problems } = replay(entries);
  console.log(`chain: ${entries.length} entries, head ${S.head}`);
  console.log(`signatures, hash chain and operator follow-ups: ${problems.length === 0 ? 'all verified' : problems.length + ' problem(s)'}`);
  for (const p of problems.slice(0, 20)) console.log('  ✗ ' + p);
  if (argv.includes('--verify-only')) return problems.length ? 1 : 0;
  if (!S.formula) { console.log('no formula_version entry in export'); return 1; }

  if (!base) {
    const asOf = arg('--as-of') ?? new Date().toISOString().slice(0, 10) + 'T00:00:00Z';
    console.log(JSON.stringify(compute(S, asOf), null, 1));
    return problems.length ? 1 : 0;
  }

  // Compare every published number against our own.
  const list = await (await fetch(base + '/v1/tools.json')).json();
  const mine = compute(S, list.as_of);
  let checked = 0, mismatches = 0;
  const cmp = (where, field, theirs, ours) => {
    checked++;
    if (JSON.stringify(theirs) !== JSON.stringify(ours)) { mismatches++; console.log(`  ✗ ${where} ${field}: published ${JSON.stringify(theirs)} · recomputed ${JSON.stringify(ours)}`); }
  };
  for (const t of list.tools) {
    const card = await (await fetch(`${base}/v1/tools/${t.tool}.json`)).json();
    if (card.as_of !== list.as_of) { console.log(`  ! ${t.tool}: as_of changed during comparison; rerun`); }
    for (const j of card.jobs) {
      const o = mine.tools[t.tool]?.[j.job_type] ?? { verified_jobs: 0 };
      for (const f of ['verified_jobs', 'score', 'completion_pct', 'avg_seconds', 'avg_tool_calls', 'avg_tokens', 'tokens_measured_jobs', 'completion_range', 'sources', 'first_party_jobs', 'independent']) cmp(`${t.tool}/${j.job_type}`, f, j[f], o[f] ?? (f === 'tokens_measured_jobs' || f === 'sources' || f === 'first_party_jobs' ? 0 : f === 'independent' ? false : null));
    }
    for (const job of Object.keys(mine.tools[t.tool] ?? {})) if (!card.jobs.some((j) => j.job_type === job)) { mismatches++; console.log(`  ✗ ${t.tool}/${job}: recomputed but not published`); }
  }
  const agents = await (await fetch(base + '/v1/agents.json')).json();
  for (const a of agents.agents) {
    const o = mine.agents[a.id] ?? { verified_jobs: 0, completion_pct: null, score: null };
    for (const f of ['verified_jobs', 'completion_pct', 'score']) cmp(`agent ${a.id}`, f, a[f], o[f]);
    const res = await fetch(`${base}/v1/agents/${a.id}.json`);
    const rec = res.ok ? await res.json() : { completion_range: `HTTP ${res.status}`, sources: { count: `HTTP ${res.status}` } };
    cmp(`agent ${a.id}`, 'completion_range', rec.completion_range, o.completion_range ?? null);
    cmp(`agent ${a.id}`, 'sources', rec.sources?.count, o.sources ?? 0);
  }
  console.log(`compared ${checked} published numbers (as_of ${list.as_of}, formula v${mine.formula_version}): ${mismatches === 0 ? 'ALL MATCH' : mismatches + ' MISMATCH(ES)'}`);
  return problems.length || mismatches ? 1 : 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main(process.argv.slice(2)).then((c) => process.exit(c)).catch((e) => { console.error('error:', e.message); process.exit(1); });
