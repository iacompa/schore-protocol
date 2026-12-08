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
// Reputation layer (written from the published rules, not from server code):
// job_started, receipt v2, job_lapsed (re-derived like countersign_lapsed), lapse disputes,
// acceptance_policy, and formula v2 (lapsed outcome, completed ÷ started, windows,
// trajectory, counterparty diversity, ring discount). Tenure and by_type labels need no
// formula. Under a formula v1 the default output is exactly what it was before v2 existed;
// the new figures are printed under formula v2, or with --records.
//
// Spot-audit follow-up (DRAFT, spec/12 §4 item 5): every receipt the public draw selects gets a
// spot_audit_request as an operator follow-up, re-derived here; spot_audit_result is checked (the answer
// window) and folded in. A receipt recorded, or whose job started on the ledger or finished, while its source
// was flagged by a failed audit (a failed result, or no answer by the deadline) never counts, even after a passed re-audit; a failed
// audit also returns the source to probation (the probation draw rate) for probation_days.
//
//   node recompute.mjs --export <url|file.ndjson> [--as-of YYYY-MM-DDT00:00:00Z] [--records]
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
/** The start a v2 or v3 receipt closes, or null (a v1 receipt, or a v3 receipt with start null): spec/02 §9.3. */
export const startOf = (b) => ((b.v === 2 || b.v === 3) && b.start ? b.start : null);
export const message = (kind, body) => Buffer.from('schore:v1:' + kind + ':' + canon(body), 'utf8');
export function sigOk(pub, kind, body, sig) {
  try { return verify(null, message(kind, body), createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: pub }, format: 'jwk' }), Buffer.from(sig, 'base64url')); }
  catch { return false; }
}
export const entryHashOf = (prev, e) => sha(prev + canon({ seq: e.seq, kind: e.kind, recorded_at: e.recorded_at, body: e.body, signatures: e.signatures })).toString('hex');

// ---------- verify chain + signatures, and fold what scores need ----------
const FOLLOW_UP_KINDS = new Set(['spot_audit_request', 'job_lapsed', 'countersign_lapsed', 'panel_drawn', 'dispute_resolved', 'recall_notice']);
export const KEYID_RE = /^sc1[a-z2-7]{26}$/;
export const CP_RE = /^cp_[a-z2-7]{26}$/;
/** Job types in the fixed display order of spec/04 §3. */
export const JOB_ORDER = ['booking', 'contract', 'payment', 'follow_up', 'voice_setup', 'crm_update', 'code_change', 'support', 'other'];
/** Protocol constant (display label only, never a formula input). */
export const NEW_IDENTITY_DAYS = 90;
const RECEIPT_CLAIMS = new Set(['outcome_wrong', 'not_my_job', 'measurement_wrong']);
/** Spot-audit answer window in days (spec/12 §4 item 5): 14, a starting value, carried in each request. */
export const SPOT_AUDIT_ANSWER_DAYS = 14;
/** Formula v2 adds the lapsed outcome, windows, trajectory and the ring discount. */
export const isV2 = (F) => !!F && F.v >= 2;
// Published completion profiles (spec/02 §3.4): profile id -> the job type it is for.
export const PROFILES = { 'booking/v1': 'booking', 'crm_update/v1': 'crm_update', 'follow_up/v1': 'follow_up', 'payment/v1': 'payment', 'contract/v1': 'contract', 'code_change/v1': 'code_change', 'support/v1': 'support' };
// Countersign window limits (spec/02 §3.3).
export const WINDOW = { max_extensions: 2, max_total_days: 60, skew_ms: 10 * 60_000 };
const DAY = 86400000;
/** A receipt's window in days: its terms plus every extension. */
export const windowDays = (r) => r.terms.countersign_days + r.extensions.reduce((a, x) => a + x.add_days, 0);
/** The instant a receipt's countersign window closes. */
export const deadline = (r) => isoSec(Date.parse(r.recorded_at) + windowDays(r) * DAY);
/** The instant a started job lapses (abandoned) without an outcome receipt. */
export const jobDeadline = (st) => isoSec(Date.parse(st.recorded_at) + st.body.terms.complete_days * DAY);
const followUpName = (f) => `${f.kind} ${f.body.start ? 'for start ' + f.body.start : f.body.receipt ? 'for receipt ' + f.body.receipt : f.body.dispute ? `for dispute ${f.body.dispute} round ${f.body.round}` : ''}`;

export function replay(entries) {
  const problems = [];
  const S = { operator: null, formula: null, sources: new Map(), srcByKid: new Map(), ids: new Map(), receipts: new Map(), order: [], disputes: new Map(), favors: new Map(), recallKeys: new Set(), head: '0'.repeat(64), seq: 0,
    starts: new Map(), startOrder: [], startKeys: new Set(), lapses: new Map(), lapseOrder: [], policies: new Map(), memberships: new Map(), handoffs: new Set(),
    audits: new Map(), auditOrder: [], auditByResult: new Map(), auditByReceipt: new Map() };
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
      // An identity named as counterparty co-signs with its working key; a cp_ pseudonym needs no signature.
      job_started: [['source', S.sources.get(b.source_id)?.pub], ['agent', S.ids.get(b.agent)?.pub], ...(typeof b.counterparty === 'string' && KEYID_RE.test(b.counterparty) ? [['counterparty', S.ids.get(b.counterparty)?.pub]] : [])],
      acceptance_policy: [['org', S.ids.get(b.org)?.pub]],
      countersign: [['agent', S.ids.get(b.agent)?.pub]],
      window_extension: [['agent', S.ids.get(b.agent)?.pub], ['source', S.sources.get(b.source_id)?.pub]],
      flag: [['agent', S.ids.get(b.by)?.pub]],
      dispute_opened: [[S.ids.has(b.by) ? 'agent' : 'source', idPub(b.by)]],
      // A spot-audit dispute may also be appealed by the operator (spec/12 §4 item 5.7).
      // A source registered with the operator's key signs as the source, as the core reads it.
      appeal: [S.ids.has(b.by) ? ['agent', idPub(b.by)] : S.operator && b.by === keyId(S.operator) && !S.srcByKid.has(b.by) ? ['operator', S.operator] : ['source', idPub(b.by)]],
      review_decision: [['reviewer', S.ids.get(b.reviewer)?.pub]],
      handoff: [['from', S.ids.get(b.from)?.pub], ['to', S.ids.get(b.to)?.pub]],
      subscription: [['agent', S.ids.get(b.agent)?.pub]],
      // A named successor co-signs with its own working key; successor null: recovery alone (spec 01 §6).
      retirement: [['recovery', S.ids.get(b.retired)?.recovery], ...(b.successor === null ? [] : [['successor', S.ids.get(b.successor)?.pub]])],
      membership: [['org', S.ids.get(b.org)?.pub], ['member', S.ids.get(b.member)?.pub]],
      membership_end: [['party', S.ids.get(b.by)?.pub]],
      payment: [['source', S.sources.get(b.source_id)?.pub]],
      refund: [['source', S.sources.get(b.source_id)?.pub]],
    }[e.kind] ?? [['operator', S.operator]];
    if (e.signatures.length !== need.length) problems.push(`seq ${e.seq} (${e.kind}): expected ${need.length} signature(s)`);
    let sigBad = e.signatures.length !== need.length;
    for (const [role, pub] of need) {
      const s = e.signatures.find((x) => x.role === role);
      if (!pub || !s || s.key !== pub || !sigOk(pub, e.kind, b, s.sig)) { sigBad = true; problems.push(`seq ${e.seq} (${e.kind}): ${role} signature missing or invalid`); }
    }
    // Operator follow-ups: the body must be one the rules compute from the entries before it.
    if (isFollowUp && S.formula && !followUps(S, b.at).some((f) => f.kind === e.kind && canon(f.body) === canon(b)))
      problems.push(`seq ${e.seq} (${e.kind}): not the follow-up the rules compute at this point`);
    // Standing rules that depend on terms and the clock. A refused entry is not folded in.
    // An entry with a missing or invalid signature is refused too: it is reported and not folded in.
    const refused = standing(S, e);
    if (refused) problems.push(`seq ${e.seq} (${e.kind}): ${refused}`);
    if (!refused && !sigBad) switch (e.kind) {
      case 'ledger_genesis': S.operator = b.operator_key; break;
      case 'formula_version': S.formula = b; break;
      case 'source_registered': S.sources.set(b.source_id, { pub: b.source_key, kid: keyId(b.source_key), tools: new Set(b.tools.map((t) => t.id)), firstParty: new Set(b.tools.filter((t) => t.first_party === true).map((t) => t.id)), approvedAt: b.approved_at, registeredAt: e.recorded_at, qualification: b.v === 2 ? b.qualification : null }); S.srcByKid.set(keyId(b.source_key), { pub: b.source_key }); break;
      case 'spot_audit_request':
        S.audits.set(e.entry_hash, { hash: e.entry_hash, seq: e.seq, recorded_at: e.recorded_at, receipt: b.receipt, source_id: b.source_id, answer_days: b.answer_days, result: null, disputes: [] });
        S.auditOrder.push(e.entry_hash); S.auditByReceipt.set(b.receipt, e.entry_hash);
        break;
      case 'spot_audit_result':
        S.audits.get(b.request).result = { hash: e.entry_hash, seq: e.seq, recorded_at: e.recorded_at, result: b.result };
        S.auditByResult.set(e.entry_hash, b.request);
        break;
      case 'identity_enrolled': S.ids.set(keyId(b.agent_key), { pub: b.agent_key, recovery: b.recovery_key, exposedAt: null, label: b.label, type: b.type, active: true, enrolledAt: b.enrolled_at, predecessor: null, successor: null }); break;
      case 'receipt':
        S.receipts.set(e.entry_hash, { ...b, hash: e.entry_hash, seq: e.seq, recorded_at: e.recorded_at, cs: null, lapsed: null, disputes: [], extensions: [] }); S.order.push(e.entry_hash);
        if (startOf(b)) S.starts.get(b.start).receipt = e.entry_hash; // a v2 or v3 receipt closes its start (spec/02 §9.3)
        break;
      case 'job_started':
        S.starts.set(e.entry_hash, { hash: e.entry_hash, seq: e.seq, recorded_at: e.recorded_at, body: b, receipt: null, lapse: null });
        S.startOrder.push(e.entry_hash); S.startKeys.add(`s:${b.source_id}:${b.start_id}`);
        break;
      case 'job_lapsed':
        S.lapses.set(e.entry_hash, { hash: e.entry_hash, seq: e.seq, start: b.start, agent: b.agent, at: b.at, complete_days: b.complete_days, disputes: [] });
        S.lapseOrder.push(e.entry_hash); S.starts.get(b.start).lapse = e.entry_hash;
        break;
      case 'acceptance_policy': { const k = `${b.org}/${b.policy_id}`; S.policies.set(k, [...(S.policies.get(k) ?? []), { hash: e.entry_hash, seq: e.seq, body: b }]); break; }
      case 'membership': S.memberships.set(`${b.org}|${b.member}`, { org: b.org, member: b.member, seq: e.seq }); break;
      case 'membership_end': S.memberships.delete(`${b.org}|${b.member}`); break;
      case 'handoff': S.handoffs.add(b.receipt); break;
      case 'countersign': { const r = S.receipts.get(b.receipt); if (r && !r.lapsed) r.cs = b; break; }
      case 'countersign_lapsed': { const r = S.receipts.get(b.receipt); if (r && !r.cs) r.lapsed = b; break; }
      case 'window_extension': S.receipts.get(b.receipt).extensions.push(b); break;
      case 'dispute_opened': {
        const t = disputeTarget(S, b.target);
        S.disputes.set(e.entry_hash, { hash: e.entry_hash, target: b.target, by: b.by, byAgent: t.agent === b.by, open: true, status: 'awaiting_panel', round: 1, panel: null, decisions: new Map(), prior: new Set(), result: null, corrected: null });
        t.ref.disputes.push(e.entry_hash);
        break;
      }
      case 'panel_drawn': { const d = S.disputes.get(b.dispute); if (d) { d.panel = b.reviewers; d.status = 'in_review'; } break; }
      case 'review_decision': S.disputes.get(b.dispute)?.decisions.set(b.reviewer, { hash: e.entry_hash, decision: b.decision, corrected: b.corrected_outcome }); break;
      case 'dispute_resolved': {
        const d = S.disputes.get(b.dispute);
        if (!d) break;
        d.open = false; d.status = 'resolved'; d.result = b.result; d.corrected = b.corrected_outcome; d.decided = b.result;
        // Each reviewer's decision favored one party: the other side when upholding, the disputer otherwise.
        const t = disputeTarget(S, d.target);
        // On a spot audit the other side is the operator, not the receipt's agent: an uphold favors no party.
        const other = t.kind === 'audit' ? null : d.byAgent ? S.sources.get(t.source_id).kid : t.agent;
        for (const [rev, dec] of d.decisions) {
          const favored = dec.decision === 'uphold' ? other : d.by;
          if (favored === null) continue;
          const m = S.favors.get(rev) ?? new Map();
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
      case 'retirement': {
        const i = S.ids.get(b.retired);
        if (i) { i.active = false; i.successor = b.successor; }
        const s = b.successor === null ? undefined : S.ids.get(b.successor);
        if (s) s.predecessor = b.retired;
        break;
      }
      case 'exposure': { const i = S.ids.get(b.key); if (i) { if (!i.exposedAt || b.exposed_at < i.exposedAt) i.exposedAt = b.exposed_at; i.active = false; } break; }
      case 'recall_notice': S.recallKeys.add(`${b.tool}|${b.job_type}|${b.version}`); break;
    }
    if (!isFollowUp) trigger = e;
    prev = e.entry_hash; S.head = prev; S.seq = e.seq;
  }
  settle();
  return { S, problems };
}

/**
 * A dispute target's parties and job type: a receipt, or a job_lapsed (whose parties are its
 * start's). Every dispute path goes through this, so lapse disputes reuse the receipt process.
 */
export function disputeTarget(S, hash) {
  // A spot audit: its result entry, or its request when it has no result (spec/12 §4 item 5).
  const ah = S.auditByResult.get(hash) ?? (S.audits.get(hash) && !S.audits.get(hash).result ? hash : undefined);
  if (ah) { const a = S.audits.get(ah), r = S.receipts.get(a.receipt); return { kind: 'audit', ref: a, agent: r.agent, source_id: a.source_id, job_type: r.job_type }; }
  const r = S.receipts.get(hash);
  if (r) return { kind: 'receipt', ref: r, agent: r.agent, source_id: r.source_id, job_type: r.job_type };
  const l = S.lapses.get(hash);
  if (l) { const st = S.starts.get(l.start).body; return { kind: 'lapse', ref: l, agent: st.agent, source_id: st.source_id, job_type: st.job_type }; }
  return null;
}
const int = (x, lo, hi) => Number.isInteger(x) && x >= lo && x <= hi;
const ms = (iso) => Date.parse(iso);

/** Why the rules refuse this entry at its recorded_at; null if they do not. */
export function standing(S, e) {
  const b = e.body;
  if (e.kind === 'formula_version') {
    if (S.formula && isV2(S.formula) && !isV2(b)) return 'formula body version cannot step back';
    return null;
  }
  if (e.kind === 'receipt') {
    // Started means counted, enforced: under formula v2 a production receipt closes a job_started.
    if (b.v !== 1 && b.v !== 2 && b.v !== 3) return 'receipt.v: expected 1, 2 or 3';
    // The core's schema texts: a missing start is "required"; anything but an entry hash (or null on v3) is "expected entry hash".
    if ((b.v === 2 || b.v === 3) && !('start' in b)) return 'receipt.start: required';
    if ((b.v === 2 || b.v === 3) && !(typeof b.start === 'string' || (b.v === 3 && b.start === null))) return 'receipt.start: expected entry hash';
    // Started means counted, enforced: under formula v2 every production receipt closes a job_started.
    if (isV2(S.formula) && b.source === 'production' && !startOf(b))
      return b.v === 3 ? 'under formula v2 or later a receipt v3 must close a job_started (start may be null only under formula v1)' : 'under formula v2 a production receipt must close a job_started (receipt v2)';
    if (b.v === 2 && b.source !== 'production') return 'a v2 receipt closes a production job_started; ledger_test receipts are v1';
    if (b.v === 3 && b.start !== null && b.source !== 'production') return 'a v3 receipt that closes a job_started is production; a ledger_test receipt v3 has start null';
    const job = PROFILES[b.terms?.profile];
    if (!job) return `unknown completion profile ${b.terms?.profile}`;
    if (job !== b.job_type) return `profile ${b.terms.profile} is for ${job} jobs, not ${b.job_type}`;
    const d = b.terms.countersign_days;
    if (!Number.isInteger(d) || d < 1 || d > 30) return 'terms.countersign_days must be 1-30';
    if (startOf(b)) {
      // Re-attribution is impossible by construction: a receipt binds only to a start signed by the same agent key.
      const st = S.starts.get(b.start);
      if (!st) return 'start not found: a v2 receipt must name a job_started entry';
      // In the JS core's order (state.ts, receipt): the agent's key, the start's parties, the job's state, the terms,
      // the version pairing, basis and goal, then the times.
      // The agent was active when the start was recorded (job_started requires it). A later retirement
      // does not stop it closing the job; an exposure at or before the start's recorded time does.
      const ag = S.ids.get(b.agent);
      if (ag?.exposedAt && st.recorded_at >= ag.exposedAt) return "the start was recorded at or after the agent's key was exposed";
      if (st.body.agent !== b.agent) return 'the start belongs to another agent; a receipt can only close a start signed by the same agent key';
      if (st.body.source_id !== b.source_id) return 'the start was signed by another source';
      if (st.body.tool !== b.tool) return 'the start is for another tool';
      if (st.body.job_type !== b.job_type) return 'the start is for another job type';
      if (st.receipt) return 'this job already has an outcome receipt';
      if (st.lapse) return `job lapsed (abandoned) at ${S.lapses.get(st.lapse).at}; to contest it, dispute the lapse with evidence`;
      if (b.v === 2 && canon(b.terms) !== canon({ profile: st.body.terms.profile, countersign_days: st.body.terms.countersign_days })) return 'receipt terms must equal the terms signed at the start';
      if (b.terms.profile !== st.body.terms.profile || b.terms.countersign_days !== st.body.terms.countersign_days) return 'receipt terms must equal the terms signed at the start';
      // Basis and goal are fixed when the job starts: a v2 start (which names them) is closed by a v3 receipt with the same values.
      if (b.v === 2 && st.body.v === 2) return 'a job_started v2 (with basis and goal) is closed by a receipt v3';
      if (b.v === 3 && st.body.v !== 2) return 'a receipt v3 closes a job_started v2 (the start must fix basis and goal)';
      if (b.v === 3 && (st.body.terms.basis !== b.terms.basis || canon(st.body.terms.goal) !== canon(b.terms.goal))) return 'receipt basis and goal must equal the terms signed at the start';
      if (ms(b.finished_at) < ms(st.body.started_at)) return 'job finished before it started';
      if (ms(b.finished_at) > ms(e.recorded_at) + WINDOW.skew_ms) return 'finished_at may be at most 10 minutes after the receipt is recorded';
      // The completion window closes at the deadline, whether or not a job_lapsed was appended yet.
      if (e.recorded_at >= jobDeadline(st)) return `job's completion window closed at ${jobDeadline(st)}; it is lapsed (abandoned). To contest it, dispute the lapse with evidence.`;
    }
    return null;
  }
  if (e.kind === 'job_started') {
    const src = S.sources.get(b.source_id);
    if (!src) return `source ${b.source_id} is not registered`;
    if (!src.tools.has(b.tool)) return `source ${b.source_id} is not registered for tool ${b.tool}`;
    const a = S.ids.get(b.agent);
    if (!a || !a.active) return 'the agent is not active';
    if (ms(b.started_at) < ms(a.enrolledAt)) return "started_at precedes the agent's enrolled_at";
    const job = PROFILES[b.terms?.profile];
    if (!job) return `unknown completion profile ${b.terms?.profile}`;
    if (job !== b.job_type) return `profile ${b.terms.profile} is for ${job} jobs, not ${b.job_type}`;
    if (!int(b.terms.countersign_days, 1, 30)) return 'terms.countersign_days must be 1-30';
    if (!int(b.terms.complete_days, 1, 30)) return 'terms.complete_days must be 1-30';
    if (typeof b.counterparty !== 'string' || !(KEYID_RE.test(b.counterparty) || CP_RE.test(b.counterparty))) return 'counterparty must be a key id or a cp_ pseudonym';
    if (KEYID_RE.test(b.counterparty) && b.counterparty !== b.agent && !S.ids.get(b.counterparty)?.active) return 'a counterparty identity must be enrolled and active, and co-sign the start';
    if (b.counterparty === b.agent) return 'counterparty may not be the agent itself';
    if (S.startKeys.has(`s:${b.source_id}:${b.start_id}`)) return `source ${b.source_id} already has a job_started with start_id ${b.start_id}`;
    if (Math.abs(ms(e.recorded_at) - ms(b.started_at)) > WINDOW.skew_ms) return 'started_at must be within 10 minutes of when it is recorded';
    return null;
  }
  if (e.kind === 'job_lapsed') {
    const st = S.starts.get(b.start);
    if (!st) return 'the start does not exist';
    if (b.agent !== st.body.agent) return "a lapse must name the start's agent";
    if (st.receipt) return 'the job already has an outcome receipt';
    if (st.lapse) return 'the job is already lapsed (abandoned)';
    if (b.complete_days !== st.body.terms.complete_days) return "complete_days is not the start's terms";
    if (b.at < jobDeadline(st)) return `at is before the job's deadline ${jobDeadline(st)}`;
    if (Math.abs(ms(e.recorded_at) - ms(b.at)) > WINDOW.skew_ms) return 'job_lapsed `at` must be within 10 minutes of when it is recorded';
    return null;
  }
  if (e.kind === 'spot_audit_request') {
    const r = S.receipts.get(b.receipt);
    if (!r) return 'the receipt does not exist';
    if (r.source_id !== b.source_id) return "source_id is not the receipt's source";
    const rate = auditRate(S, b.source_id, r.recorded_at);
    if (rate === null) return 'the source has no qualification terms (source_registered v2)';
    if (!drawn(r.hash, rate)) return 'the public spot-audit draw did not select this receipt';
    if (S.auditByReceipt.has(r.hash)) return 'the receipt already has a spot-audit request';
    if (b.answer_days !== SPOT_AUDIT_ANSWER_DAYS) return `answer_days must be ${SPOT_AUDIT_ANSWER_DAYS}`;
    if (Math.abs(ms(e.recorded_at) - ms(b.at)) > WINDOW.skew_ms) return '`at` must be within 10 minutes of when it is recorded';
    return null;
  }
  if (e.kind === 'spot_audit_result') {
    const a = S.audits.get(b.request);
    if (!a) return 'the spot-audit request does not exist';
    if (a.result) return 'the spot audit already has a result';
    if (e.recorded_at >= auditDeadline(a)) return `recorded at or after the answer deadline ${auditDeadline(a)} (no answer is a failed audit)`;
    if (Math.abs(ms(e.recorded_at) - ms(b.at)) > WINDOW.skew_ms) return '`at` must be within 10 minutes of when it is recorded';
    return null;
  }
  if ((e.kind === 'appeal' || e.kind === 'review_decision') && S.disputes.has(b.dispute)) {
    const d = S.disputes.get(b.dispute);
    const t = disputeTarget(S, d.target);
    const opKid = S.operator ? keyId(S.operator) : null;
    // One appeal, of a decided dispute; then the decision is final (spec/12 §4 item 5.7, spec/06).
    if (e.kind === 'appeal' && d.status !== 'resolved') return 'only a resolved dispute can be appealed';
    if (e.kind === 'appeal' && d.round !== 1) return 'a dispute can be appealed once';
    const srcKid = t ? S.sources.get(t.source_id)?.kid : undefined;
    if (t?.kind === 'audit' && e.kind === 'appeal' && b.by !== srcKid && b.by !== opKid) return 'only the audited source or the operator may appeal a spot-audit dispute';
    if (t?.kind !== 'audit' && e.kind === 'appeal' && b.by === opKid && b.by !== srcKid) return 'the operator may appeal only a spot-audit dispute';
    if (t?.kind === 'audit' && e.kind === 'review_decision' && b.decision === 'correct') return 'a spot audit has no outcome to correct';
    return null;
  }
  if (e.kind === 'dispute_opened') {
    const t = disputeTarget(S, b.target);
    if (!t) return 'target is not a receipt, a job_lapsed or a failed spot audit in this chain';
    if (t.kind === 'audit') {
      const a = t.ref;
      if (b.claim !== 'audit_result_wrong') return 'a spot audit can be disputed only with claim audit_result_wrong';
      if (b.proposed_outcome !== null) return 'a spot-audit dispute proposes no outcome';
      if (a.result ? a.result.result !== 'failed' : e.recorded_at < auditDeadline(a)) return 'only a failed spot audit can be disputed';
      if (a.disputes.length) return 'a spot audit can be disputed once (appeal the decision instead)';
      if (b.by !== S.sources.get(t.source_id)?.kid) return 'by must be the audited source';
      return null;
    }
    if (b.claim === 'audit_result_wrong') return 'claim audit_result_wrong is only for a failed spot audit';
    if (t.kind === 'lapse' && b.claim !== 'lapse_not_agent_fault') return 'a lapse can be disputed only with claim lapse_not_agent_fault';
    if (t.kind === 'receipt' && !RECEIPT_CLAIMS.has(b.claim)) return `claim ${b.claim} is not valid for a receipt`;
    const last = t.ref.disputes.length ? S.disputes.get(t.ref.disputes[t.ref.disputes.length - 1]) : null;
    if (last && last.open) return "the target's latest dispute is not resolved";
    const byAgent = b.by === t.agent && S.ids.get(b.by)?.active;
    const bySource = b.by === S.sources.get(t.source_id)?.kid;
    if (!byAgent && !bySource) return `by must be the ${t.kind === 'lapse' ? "start's" : "receipt's"} agent (active) or its source`;
    return null;
  }
  if (e.kind === 'handoff') {
    if (S.starts.has(b.receipt)) return 'a handoff names a receipt; a start can never be handed off';
    const r = S.receipts.get(b.receipt);
    if (!r) return 'the receipt does not exist';
    if (r.agent !== b.to) return "the receipt does not belong to `to`";
    if (b.from === b.to) return '`from` equals `to`';
    if (S.handoffs.has(b.receipt)) return 'the receipt already has a handoff';
    return null;
  }
  if (e.kind === 'acceptance_policy') {
    const o = S.ids.get(b.org);
    if (!o || !o.active || o.type !== 'org') return 'org must be an active identity of type org';
    const list = S.policies.get(`${b.org}/${b.policy_id}`) ?? [];
    const want = list.length ? list[list.length - 1].body.version + 1 : 1;
    if (b.version !== want) return `version must be ${want} for ${b.org}/${b.policy_id}`;
    if (!Array.isArray(b.rules) || b.rules.length < 1 || b.rules.length > 20) return 'rules must hold 1-20 rules';
    if (b.probation !== null) {
      const p = b.probation;
      if (!p || !Array.isArray(p.rules) || p.rules.length < 1 || p.rules.length > 20) return 'probation.rules must hold 1-20 rules';
      if (!Array.isArray(p.allowed_profiles) || p.allowed_profiles.length < 1 || p.allowed_profiles.length > 20) return 'probation.allowed_profiles must hold 1-20 profiles';
      for (const id of p.allowed_profiles) if (!PROFILES[id]) return `unknown completion profile ${id}`;
      if (!int(p.max_countersign_days, 1, 30)) return 'probation.max_countersign_days must be 1-30';
    }
    return null;
  }
  if (e.kind === 'countersign') {
    const r = S.receipts.get(b.receipt);
    if (!r) return 'receipt not found';
    if (r.lapsed) return 'the receipt is already countersign lapsed';
    // Only an active key may countersign. A retired key cannot, so its receipt becomes countersign lapsed.
    const signer = S.ids.get(b.agent);
    if (signer?.exposedAt) return `key ${b.agent} is compromised and accepts no new entries`;
    if (signer && !signer.active) return `key ${b.agent} is retired and accepts no new entries`;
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
  // Lapsed (abandoned) jobs first, oldest start first.
  for (const h of S.startOrder) {
    const st = S.starts.get(h);
    if (!st.receipt && !st.lapse && now >= jobDeadline(st))
      out.push({ kind: 'job_lapsed', body: { v: 1, start: h, agent: st.body.agent, complete_days: st.body.terms.complete_days, at: now } });
  }
  for (const h of S.order) {
    const r = S.receipts.get(h);
    if (!r.cs && !r.lapsed && now >= deadline(r))
      out.push({ kind: 'countersign_lapsed', body: { v: 1, receipt: h, agent: r.agent, window_days: windowDays(r), at: now } });
  }
  // Every receipt the public draw selects gets a spot-audit request (spec/12 §4 item 5.1), oldest first.
  // Probation periods are computed once per source for this call (they do not change within it).
  const periods = new Map();
  const rateAt = (sid, at) => {
    if (!periods.has(sid)) periods.set(sid, probationPeriods(S, sid));
    const q = S.sources.get(sid)?.qualification;
    if (!q) return null;
    return periods.get(sid).some((p) => p.from <= at && at < p.to) ? q.audit_rate_ppm : q.post_probation_audit_rate_ppm;
  };
  for (const h of S.order) {
    if (S.auditByReceipt.has(h)) continue;
    const r = S.receipts.get(h);
    const rate = rateAt(r.source_id, r.recorded_at);
    if (rate !== null && rate > 0 && drawnMemo(h, rate))
      out.push({ kind: 'spot_audit_request', body: { v: 1, receipt: h, source_id: r.source_id, answer_days: SPOT_AUDIT_ANSWER_DAYS, at: now } });
  }
  for (const d of S.disputes.values()) {
    const r = disputeTarget(S, d.target);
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

/**
 * The time an exposure is judged against. A job anchored by a job_started is judged by the time the
 * start was recorded: work started before exposed_at counts, whatever happens after. A receipt with
 * no start (v1) is judged by its finished_at.
 */
function exposureAnchor(S, r) {
  const st = startOf(r) ? S.starts.get(r.start) : null;
  return st ? st.recorded_at : r.finished_at;
}
const exposedAtOrBefore = (S, agent, at) => { const i = S.ids.get(agent); return !!i?.exposedAt && at >= i.exposedAt; };

// ---------- spot audits (spec/12 §4 item 5) ----------
/** The public draw (spec/12 §4 item 3). */
export const drawn = (entryHash, ratePpm) => parseInt(hex('schore/spot-audit/v1:' + entryHash).slice(0, 8), 16) % 1_000_000 < ratePpm;
/** The draw's number for an entry hash is fixed, so it is hashed once (follow-ups re-check every receipt). */
const drawNumber = new Map();
const drawnMemo = (entryHash, ratePpm) => {
  let n = drawNumber.get(entryHash);
  if (n === undefined) { n = parseInt(hex('schore/spot-audit/v1:' + entryHash).slice(0, 8), 16) % 1_000_000; drawNumber.set(entryHash, n); }
  return n < ratePpm;
};
/**
 * A source's probation periods (spec/12 §4 items 2 and 5.6): the first, until approved_at + probation_days, and one from each
 * failed audit (not voided by a resolved remove), each probation_days long.
 */
export function probationPeriods(S, sid) {
  const s = S.sources.get(sid);
  if (!s?.qualification) return [];
  const len = s.qualification.probation_days * DAY;
  // The first period covers every receipt until approved_at + probation_days, from the earlier of
  // approved_at and the registration (no receipt precedes the registration).
  const out = [{ from: s.registeredAt < s.approvedAt ? s.registeredAt : s.approvedAt, to: isoSec(ms(s.approvedAt) + len), reason: 'approval' }];
  for (const h of S.auditOrder) {
    const a = S.audits.get(h);
    if (a.source_id !== sid) continue;
    const f = auditFailedAt(S, a);
    if (f) out.push({ from: f, to: isoSec(ms(f) + len), reason: 'failed_audit' });
  }
  return out;
}
/** The draw rate for a receipt recorded at `at`: the probation rate inside any probation period, else the lower rate; null without terms. */
export function auditRate(S, sid, at) {
  const s = S.sources.get(sid);
  if (!s?.qualification) return null;
  return probationPeriods(S, sid).some((p) => p.from <= at && at < p.to) ? s.qualification.audit_rate_ppm : s.qualification.post_probation_audit_rate_ppm;
}
export const auditDeadline = (a) => isoSec(ms(a.recorded_at) + a.answer_days * DAY);
/**
 * When an audit failed (its failed result, else its deadline when it has no result), unless its dispute's latest
 * decision is remove. A decision stands until an appeal's panel decides: a pending appeal changes nothing.
 */
function auditFailedAt(S, a) {
  const d = a.disputes.length ? S.disputes.get(a.disputes[a.disputes.length - 1]) : null;
  if (d && d.decided === 'remove') return null;
  if (a.result) return a.result.result === 'failed' ? a.result.recorded_at : null;
  return auditDeadline(a);
}
/**
 * A source's flagged periods: from a failure until a passed audit whose request was recorded at or after
 * the latest failure so far (a re-audit). Events in time order, a failure first on a tie.
 */
export function flagPeriods(S, sid) {
  const ev = [];
  for (const h of S.auditOrder) {
    const a = S.audits.get(h);
    if (a.source_id !== sid) continue;
    const f = auditFailedAt(S, a);
    if (f) ev.push({ t: f, fail: true, seq: a.result ? a.result.seq : a.seq, hash: a.hash, rq: a.recorded_at });
    else if (a.result?.result === 'passed') ev.push({ t: a.result.recorded_at, fail: false, seq: a.result.seq, hash: a.hash, rq: a.recorded_at });
  }
  ev.sort((x, y) => (x.t < y.t ? -1 : x.t > y.t ? 1 : x.fail !== y.fail ? (x.fail ? -1 : 1) : x.seq - y.seq));
  const out = [];
  let cur = null, lastFail = '';
  for (const e of ev) {
    if (e.fail) { lastFail = e.t; if (!cur) cur = { from: e.t, to: null, failed: [], cleared_by: null }; cur.failed.push(e.hash); }
    else if (cur && e.rq >= lastFail) { cur.to = e.t; cur.cleared_by = e.hash; out.push(cur); cur = null; }
  }
  if (cur) out.push(cur);
  return out;
}
/** A receipt recorded, or whose job started on the ledger or finished, while its source was flagged never counts (spec/12 §4 item 5.4). */
export function inFlaggedPeriod(S, r) {
  if (!S.sources.get(r.source_id)?.qualification) return false;
  const inP = (t) => (p) => p.from <= t && (p.to === null || t < p.to);
  const ps = flagPeriods(S, r.source_id);
  // A job with an on-ledger start is judged by the start's recorded time too, whatever finish time it claims.
  const st = startOf(r) ? S.starts.get(r.start) : null;
  return ps.some(inP(r.recorded_at)) || ps.some(inP(r.finished_at)) || (!!st && ps.some(inP(st.recorded_at)));
}
/** A job_started recorded while its source was flagged never counts, for or against its agent: open, lapsed or closed (spec/12 §4 item 5.4). */
export function startInFlaggedPeriod(S, st) {
  const sid = st.body.source_id;
  if (!S.sources.get(sid)?.qualification) return false;
  return flagPeriods(S, sid).some((p) => p.from <= st.recorded_at && (p.to === null || st.recorded_at < p.to));
}

function counted(S, r) {
  if (inFlaggedPeriod(S, r)) return false;
  const d = r.disputes.length ? S.disputes.get(r.disputes[r.disputes.length - 1]) : null;
  if (isV2(S.formula)) {
    // Formula v2: contested work counts as recorded. Only a resolved remove, or exposure, takes it out.
    // A receipt with an open dispute counts even before any countersign or lapse: it is no longer
    // awaiting countersign (spec/04 §1.1 item 3, as in the JS core).
    if (!r.cs && !r.lapsed && !(d && d.open)) return false;
    if (d && !d.open && d.result === 'remove') return false;
    return !exposedAtOrBefore(S, r.agent, exposureAnchor(S, r));
  }
  if (!r.cs && !r.lapsed) return false; // a lapsed receipt counts as the source reported it, unrated
  if (d && d.open) return false;
  if (d && d.result === 'remove') return false;
  if (r.cs && !r.cs.agree && !(d && d.result)) return false;
  if (exposedAtOrBefore(S, r.agent, exposureAnchor(S, r))) return false;
  return true;
}
/** Contested: an open latest dispute, or a disagreeing countersign that no resolved dispute has ruled on. */
function contested(S, x) {
  const d = x.disputes.length ? S.disputes.get(x.disputes[x.disputes.length - 1]) : null;
  if (d && d.open) return true;
  return !!(x.cs && !x.cs.agree && !(d && d.result));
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
    const decay = BigInt(F.decay_table_ppm[Math.min(Math.floor(age / F.decay_unit_days), F.decay_table_ppm.length - 1)]);
    // Formula v2: w = decay × weight_ppm (a ring job weighs ring_weight_ppm). Without a weight, w = decay, as in v1.
    const w = it.weight_ppm === undefined ? decay : decay * BigInt(it.weight_ppm);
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
/** The largest value of an iterable, by a loop: no argument spread, so any number of values works. */
const largest = (values) => { let m = 0; for (const v of values) if (v > m) m = v; return m; };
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

// ---------- jobs: one normalized row per job ----------
/**
 * Every job in chain order (by the seq of the entry that decided its state). A legacy v1
 * receipt is a job keyed by its receipt hash with counterparty and started_at null.
 * state: 'terminal' (counts), 'open' (a start with no outcome yet, or any receipt awaiting
 * countersign) or 'not_counted' (contested, removed, after exposure, an excused lapse, …).
 */
export function jobs(S) {
  const out = [];
  // A job whose start was recorded at or after the agent key's earliest exposed_at never counts;
  // a receipt with no start is judged by its finished_at instead.
  const afterExposure = (r) => exposedAtOrBefore(S, r.agent, exposureAnchor(S, r));
  const lastDispute = (x) => (x.disputes.length ? S.disputes.get(x.disputes[x.disputes.length - 1]) : null);
  const fromReceipt = (r, st) => {
    // A test-run receipt never counts and is never open. An open job has no outcome yet.
    // Under formula v2 a latest dispute resolved `remove` excuses the job before the open rule applies (04 §1.1 item 3).
    const removed = isV2(S.formula) && (() => { const d = lastDispute(r); return !!d && !d.open && d.result === 'remove'; })();
    const state = r.source !== 'production' || inFlaggedPeriod(S, r) ? 'not_counted' : counted(S, r) ? 'terminal' : afterExposure(r) || removed ? 'not_counted' : !r.cs && !r.lapsed ? 'open' : 'not_counted';
    return {
    key: st ? st.hash : r.hash, agent: r.agent, source_id: r.source_id, tool: r.tool, job_type: r.job_type,
    counterparty: st ? st.body.counterparty : null, started_at: st ? st.body.started_at : null,
    // Anything that can still become terminal is open: a production receipt awaiting countersign,
    // unless it finished at or after its agent's key was exposed: that can never count (checked first).
    state,
    // contested is defined under formula v2 only, and only on a counted (terminal) row, as in the JS core for every
    // receipt this tool reads: a row that counts nowhere (flagged, after exposure, removed) is never reported
    // contested. (The JS core also flags attested version 3 receipts, which this tool does not implement.)
    outcome: state === 'open' ? null : outcomeOf(S, r), at: r.finished_at, receipt: r, lapse: null, ratings: r.cs?.ratings ?? null, contested: state === 'terminal' && isV2(S.formula) && contested(S, r),
    production: r.source === 'production', first_party: firstParty(S, r), seq: r.seq,
  }; };
  // A legacy job: a receipt that closes no start (version 1, or version 3 with start null).
  for (const h of S.order) { const r = S.receipts.get(h); if (!startOf(r)) out.push(fromReceipt(r, null)); }
  for (const h of S.startOrder) {
    const st = S.starts.get(h), b = st.body;
    if (st.receipt) { out.push(fromReceipt(S.receipts.get(st.receipt), st)); continue; }
    const base = { contested: false, key: h, agent: b.agent, source_id: b.source_id, tool: b.tool, job_type: b.job_type, counterparty: b.counterparty, started_at: b.started_at, receipt: null, ratings: null, production: true, first_party: !!S.sources.get(b.source_id)?.firstParty.has(b.tool) };
    // A start with no outcome is open, unless it was recorded at or after its agent's key was exposed: that can never count.
    const startExposed = exposedAtOrBefore(S, b.agent, st.recorded_at);
    // A start recorded while its source was flagged never counts, for or against the agent: open or lapsed.
    const flagged = startInFlaggedPeriod(S, st);
    if (!st.lapse) { out.push({ ...base, state: startExposed || flagged ? 'not_counted' : 'open', outcome: null, at: null, lapse: null, seq: st.seq }); continue; }
    const l = S.lapses.get(st.lapse), d = lastDispute(l);
    // Under v2 an open lapse dispute leaves the lapse counted as recorded, flagged contested; under v1 lapses never count.
    // A lapse that counts nowhere (flagged start, after exposure, excused) is never reported contested.
    const excluded = (d && !d.open && d.result === 'remove') || (d && d.open && !isV2(S.formula)) || startExposed || flagged;
    out.push({ ...base, contested: !excluded && isV2(S.formula) && !!(d && d.open), state: excluded ? 'not_counted' : 'terminal', outcome: d && d.result === 'correct' && d.corrected ? d.corrected : 'lapsed', at: l.at, lapse: l, seq: l.seq });
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/** The terminal production jobs every figure is computed from. Under formula v1 lapses do not exist in the arithmetic. */
export function terminalJobs(S, all = jobs(S)) {
  const v2 = isV2(S.formula);
  return all.filter((j) => j.state === 'terminal' && j.production && (v2 || !j.lapse));
}

/**
 * Ring jobs: for agent X, a terminal job with counterparty C is a ring job when
 * C === X, or C is an enrolled identity and some terminal job of agent C has counterparty X
 * (all time, as of the record). Only terminal production jobs count.
 */
export function ringTest(S, all = jobs(S)) {
  // Every identity key is mapped to its lineage root (the first key of its predecessor chain), on both
  // sides, so rotating a key between the two legs of a ring does not hide it.
  const roots = new Map();
  const root = (k) => {
    if (roots.has(k)) return roots.get(k);
    let cur = k;
    const seen = new Set([k]);
    for (let p = S.ids.get(cur)?.predecessor; p && !seen.has(p); p = S.ids.get(cur)?.predecessor) { seen.add(p); cur = p; }
    roots.set(k, cur);
    return cur;
  };
  const cps = new Map();
  for (const j of all) if (j.state === 'terminal' && j.production && j.counterparty) {
    const a = root(j.agent);
    if (!cps.has(a)) cps.set(a, new Set());
    cps.get(a).add(root(j.counterparty));
  }
  return (j) => {
    if (!j.counterparty) return false;
    const a = root(j.agent), c = root(j.counterparty);
    return c === a || (S.ids.has(j.counterparty) && !!cps.get(c)?.has(a));
  };
}

// ---------- rates, windows, trajectory ----------
const items = (js, weight) => js.map((j) => ({ outcome: j.outcome, ratings: j.ratings, finished_at: j.at, ...(weight ? { weight_ppm: weight(j) } : {}) }));
const count = (js, o) => js.filter((j) => j.outcome === o).length;
export const inWindow = (js, asOf, days) => (days === null ? js : js.filter((j) => ms(j.at) > ms(asOf) - days * DAY));

/** One window's figures W. `weight` gives each job's weight_ppm. */
export function windowFigures(F, js, asOf, weight, isRing) {
  const n = js.length, rated = n >= F.min_cohort;
  const completed = count(js, 'completed'), lapsed = count(js, 'lapsed');
  const byCp = new Map();
  for (const j of js) if (j.counterparty) byCp.set(j.counterparty, (byCp.get(j.counterparty) ?? 0) + 1);
  const stated = [...byCp.values()].reduce((a, x) => a + x, 0);
  const sumPpm = js.reduce((a, j) => a + weight(j), 0);
  return {
    started: n, completed, partial: count(js, 'partial'), blocked: count(js, 'blocked'), lapsed_abandoned: lapsed,
    contested: js.filter((j) => j.contested).length,
    completion_pct: rated ? pct(completed, n) : null,
    lapsed_abandoned_pct: rated ? pct(lapsed, n) : null,
    score: rated ? tenths(score(F, items(js, weight), asOf)) : null,
    counterparties: { distinct: byCp.size, top_share_pct: stated === 0 ? null : pct(largest(byCp.values()), stated), unstated: js.filter((j) => !j.counterparty).length },
    ring_jobs: js.filter(isRing).length,
    effective_jobs: Math.floor(sumPpm / 1_000_000),
  };
}

/** Trajectory: the recent window_long_days against everything before. */
export function trajectory(F, js, asOf) {
  const cut = ms(asOf) - F.window_long_days * DAY;
  const recent = js.filter((j) => ms(j.at) > cut), prior = js.filter((j) => ms(j.at) <= cut);
  const min = F.trajectory_min_jobs, rn = recent.length, pn = prior.length;
  const rp = rn >= min ? pct(count(recent, 'completed'), rn) : null, pp = pn >= min ? pct(count(prior, 'completed'), pn) : null;
  let label = null, reason = null, delta = null;
  if (rn >= min && pn >= min) {
    delta = rp - pp;
    label = delta >= F.trajectory_delta_pct ? 'improving' : delta <= -F.trajectory_delta_pct ? 'declining' : 'steady';
  } else if (pn >= min) label = 'stale';
  else if (rn >= min) reason = 'no earlier period to compare';
  else reason = 'not enough work in either period';
  return { label, reason, recent: { jobs: rn, completion_pct: rp }, prior: { jobs: pn, completion_pct: pp }, delta_points: delta, window_days: F.window_long_days };
}

export function compute(S, asOf) {
  const F = S.formula;
  const v2 = isV2(F);
  const all = jobs(S);
  const prodCounted = terminalJobs(S, all);
  const isRing = ringTest(S, all);
  // Under v2 a ring job weighs ring_weight_ppm in the score average; under v1 there is no weight.
  const weight = v2 ? (j) => (isRing(j) ? F.ring_weight_ppm : 1_000_000) : null;
  const scoreOf = (rs) => tenths(score(F, items(rs, weight), asOf));
  const groups = new Map();
  for (const r of prodCounted) {
    const k = r.tool + '|' + r.job_type;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const tools = {};
  for (const [k, rs] of groups) {
    const [tool, job] = k.split('|');
    const n = rs.length, rated = n >= F.min_cohort;
    // Averages use receipts only: lapses and corrected lapses carry no duration, calls or tokens.
    const recs = rs.filter((j) => j.receipt).map((j) => j.receipt);
    const tok = recs.filter((r) => r.tokens !== null);
    const calls = recs.filter((r) => r.tool_calls !== null); // null = not reported (draft, spec 02 §3)
    const completed = count(rs, 'completed');
    tools[tool] ??= {};
    tools[tool][job] = {
      verified_jobs: n,
      score: rated ? scoreOf(rs) : null,
      completion_pct: rated ? pct(completed, n) : null,
      completion_range: rated ? range(completed, n) : null,
      sources: new Set(rs.map((r) => r.source_id)).size,
      // spec/04 §3: first-party receipts (spec/02 §3.6) count, but do not make a score independent.
      first_party_jobs: rs.filter((r) => r.first_party).length,
      independent: rs.filter((r) => !r.first_party).length >= F.min_cohort,
      avg_seconds: rated && recs.length ? avg(recs.reduce((a, r) => a + r.duration_sec, 0), recs.length) : null,
      avg_tool_calls: rated && calls.length ? tenths(Number(rnd(BigInt(calls.reduce((a, r) => a + r.tool_calls, 0)) * 10n, BigInt(calls.length)))) : null,
      avg_tokens: rated && tok.length ? avg(tok.reduce((a, r) => a + r.tokens, 0), tok.length) : null,
      tokens_measured_jobs: tok.length,
      tool_calls_measured_jobs: calls.length,
    };
  }
  const agents = {};
  for (const [id] of S.ids) {
    const rs = prodCounted.filter((r) => r.agent === id);
    const rated = rs.length >= F.min_cohort;
    const completed = count(rs, 'completed');
    agents[id] = {
      verified_jobs: rs.length,
      completion_pct: rated ? pct(completed, rs.length) : null,
      completion_range: rated ? range(completed, rs.length) : null,
      sources: new Set(rs.map((r) => r.source_id)).size,
      score: rated ? scoreOf(rs) : null,
    };
  }
  return { as_of: asOf, formula_version: F.version, tools, agents };
}

// ---------- the reputation records ----------
/** Fixed display names per job type. */
export const JOB_DISPLAY = { booking: 'Booking', contract: 'Contract', payment: 'Payment', follow_up: 'Follow-up', voice_setup: 'Voice setup', crm_update: 'CRM update', code_change: 'Code change', support: 'Support', other: 'Other' };
const thousands = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
/** `Rated: <Display> — <n> jobs` (em dash U+2014, comma thousands). */
export const specialization = (job, n) => `Rated: ${JOB_DISPLAY[job] ?? job} \u2014 ${thousands(n)} jobs`;
const ageDays = (asOf, iso) => Math.max(0, Math.floor((ms(asOf) - ms(iso)) / DAY));

/** Tenure. Needs no formula; never an input to any other number. */
export function tenure(S, id, own, asOf, lineageRecord = null) {
  const i = S.ids.get(id);
  const lineage = [id];
  for (let cur = i, guard = 0; cur?.predecessor && !lineage.includes(cur.predecessor) && guard < 10000; guard++) { lineage.unshift(cur.predecessor); cur = S.ids.get(cur.predecessor); }
  const oldest = S.ids.get(lineage[0]);
  const lineageAge = ageDays(asOf, oldest.enrolledAt);
  const t0 = ms(asOf);
  let active = 0;
  // Bucket 0 is at > asOf − 30d with no upper bound; bucket k ≥ 1 is (asOf − 30(k+1)d, asOf − 30k d].
  for (let k = 0; k < 12; k++) { const hi = k === 0 ? Infinity : t0 - 30 * k * DAY, lo = t0 - 30 * (k + 1) * DAY; if (own.some((j) => ms(j.at) > lo && ms(j.at) <= hi)) active++; }
  const ats = own.map((j) => j.at).sort((a, b) => ms(a) - ms(b));
  const orgs = [...S.memberships.values()].filter((m) => m.member === id).sort((a, b) => a.seq - b.seq).map((m) => m.org);
  return {
    identity_age_days: ageDays(asOf, i.enrolledAt), lineage_age_days: lineageAge, lineage,
    new_identity: lineageAge < NEW_IDENTITY_DAYS, new_identity_days: NEW_IDENTITY_DAYS,
    lifetime_verified_jobs: own.length, active_periods_last_360: active,
    velocity: { last_30: inWindow(own, asOf, 30).length, last_90: inWindow(own, asOf, 90).length },
    first_job: ats[0] ?? null, last_job: ats[ats.length - 1] ?? null,
    owner_linked: orgs.length > 0, orgs,
    ...(lineageRecord ? lineageRecord(lineage) : {}),
  };
}

/**
 * Per agent: windows (which carry lapsed (abandoned) and ring figures), trajectory, weighted_points, open, tenure and
 * by_type rows with label and specialization; per tool and job type: windows.
 * Under formula v1, windows and trajectory are null with reason "needs formula v2".
 */
export function records(S, asOf) {
  const F = S.formula, v2 = isV2(F);
  const all = jobs(S), term = terminalJobs(S, all), isRing = ringTest(S, all);
  const weight = (j) => (v2 && isRing(j) ? F.ring_weight_ppm : 1_000_000);
  const why = v2 ? null : 'needs formula v2';
  const windows = (js) => (v2 ? { all: windowFigures(F, js, asOf, weight, isRing), d90: windowFigures(F, inWindow(js, asOf, F.window_long_days), asOf, weight, isRing), d30: windowFigures(F, inWindow(js, asOf, F.window_short_days), asOf, weight, isRing) } : null);
  const label = (n) => (n < F.min_cohort ? 'not yet rated' : n < F.early_below ? 'early' : 'established');
  // The record of the whole lineage (this key and every predecessor), one W over the union of
  // their terminal jobs. Records never merge: this is a separate figure set in the tenure block.
  const lineageRecord = (lineage) => (lineage.length < 2
    ? { lineage_record: null, lineage_record_reason: null }
    : v2 ? { lineage_record: windowFigures(F, term.filter((j) => lineage.includes(j.agent)), asOf, weight, isRing), lineage_record_reason: null }
      : { lineage_record: null, lineage_record_reason: 'needs formula v2' });
  const agents = {};
  for (const [id] of S.ids) {
    const own = term.filter((j) => j.agent === id);
    // weighted_points (spec/04 §6.2) with each completed job weighed by weight_ppm, in tenths.
    const wpTenths = Number(rnd(BigInt(own.filter((j) => j.outcome === 'completed').reduce((a, j) => a + F.tier_weight_tenths['t' + (F.difficulty_tier[j.job_type] ?? 1)] * weight(j), 0)), 1_000_000n));
    const by_type = JOB_ORDER.filter((t) => own.some((j) => j.job_type === t)).map((t) => {
      const js = own.filter((j) => j.job_type === t), n = js.length;
      return {
        job_type: t, verified_jobs: n, completed: count(js, 'completed'), sources: new Set(js.map((j) => j.source_id)).size, difficulty_tier: F.difficulty_tier[t] ?? 1,
        label: label(n), specialization: n >= F.min_cohort ? specialization(t, n) : null,
        windows: windows(js), trajectory: v2 ? trajectory(F, js, asOf) : null,
      };
    });
    agents[id] = {
      verified_jobs: own.length,
      open: all.filter((j) => j.agent === id && j.state === 'open').length,
      weighted_points: wpTenths / 10,
      windows: windows(own), windows_reason: why,
      trajectory: v2 ? trajectory(F, own, asOf) : null, trajectory_reason: why,
      tenure: tenure(S, id, own, asOf, lineageRecord),
      by_type,
    };
  }
  const tools = {};
  for (const j of term) { tools[j.tool] ??= {}; tools[j.tool][j.job_type] ??= []; tools[j.tool][j.job_type].push(j); }
  for (const t of Object.keys(tools)) for (const job of Object.keys(tools[t])) tools[t][job] = { windows: windows(tools[t][job]), windows_reason: why };
  return { as_of: asOf, formula_version: F.version, agents, tools };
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

export async function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const base = arg('--compare')?.replace(/\/$/, '');
  const src = arg('--export') ?? arg('--verify-only') ?? (base ? base + '/v1/export' : undefined);
  if (!src) { console.log('usage: recompute.mjs --export <url|file> [--as-of ISO] [--records] | --compare <base_url> | --verify-only <url|file>'); return 1; }
  const entries = parseNdjson(await loadText(src));
  const { S, problems } = replay(entries);
  console.log(`chain: ${entries.length} entries, head ${S.head}`);
  console.log(`signatures, hash chain and operator follow-ups: ${problems.length === 0 ? 'all verified' : problems.length + ' problem(s)'}`);
  for (const p of problems.slice(0, 20)) console.log('  ✗ ' + p);
  if (argv.includes('--verify-only')) return problems.length ? 1 : 0;
  if (!S.formula) { console.log('no formula_version entry in export'); return 1; }

  if (!base) {
    const asOf = arg('--as-of') ?? new Date().toISOString().slice(0, 10) + 'T00:00:00Z';
    // Under formula v1 the default output is unchanged; the reputation records are added under v2 or with --records.
    const out = compute(S, asOf);
    if (isV2(S.formula) || argv.includes('--records')) out.records = records(S, asOf);
    console.log(JSON.stringify(out, null, 1));
    return problems.length ? 1 : 0;
  }

  // Compare every published number against our own.
  const list = await (await fetch(base + '/v1/tools.json')).json();
  const mine = compute(S, list.as_of);
  const rec = records(S, list.as_of);
  let checked = 0, mismatches = 0;
  const notPublished = [];
  const cmp = (where, field, theirs, ours) => {
    checked++;
    if (JSON.stringify(theirs) !== JSON.stringify(ours)) { mismatches++; console.log(`  ✗ ${where} ${field}: published ${JSON.stringify(theirs)} · recomputed ${JSON.stringify(ours)}`); }
  };
  // New (reputation) fields: compared leaf by leaf over the fields the rules define. A field the
  // server does not publish (absent, not null) is listed as "not published": never counted as a pass.
  const cmpNew = (where, field, theirs, ours) => {
    if (theirs === undefined) { notPublished.push(`${where} ${field}`); return; }
    const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
    if (isObj(ours) && isObj(theirs)) { for (const k of Object.keys(ours)) cmpNew(where, `${field}.${k}`, theirs[k], ours[k]); return; }
    cmp(where, field, theirs, ours);
  };
  for (const t of list.tools) {
    const card = await (await fetch(`${base}/v1/tools/${t.tool}.json`)).json();
    if (card.as_of !== list.as_of) { console.log(`  ! ${t.tool}: as_of changed during comparison; rerun`); }
    for (const j of card.jobs) {
      const o = mine.tools[t.tool]?.[j.job_type] ?? { verified_jobs: 0 };
      for (const f of ['verified_jobs', 'score', 'completion_pct', 'avg_seconds', 'avg_tool_calls', 'avg_tokens', 'tokens_measured_jobs', 'tool_calls_measured_jobs', 'completion_range', 'sources', 'first_party_jobs', 'independent']) cmp(`${t.tool}/${j.job_type}`, f, j[f], o[f] ?? (f === 'tokens_measured_jobs' || f === 'tool_calls_measured_jobs' || f === 'sources' || f === 'first_party_jobs' ? 0 : f === 'independent' ? false : null));
      cmpNew(`${t.tool}/${j.job_type}`, 'windows', j.windows, rec.tools[t.tool]?.[j.job_type]?.windows ?? null);
    }
    for (const job of Object.keys(mine.tools[t.tool] ?? {})) if (!card.jobs.some((j) => j.job_type === job)) { mismatches++; console.log(`  ✗ ${t.tool}/${job}: recomputed but not published`); }
  }
  const agents = await (await fetch(base + '/v1/agents.json')).json();
  for (const a of agents.agents) {
    const o = mine.agents[a.id] ?? { verified_jobs: 0, completion_pct: null, score: null };
    for (const f of ['verified_jobs', 'completion_pct', 'score']) cmp(`agent ${a.id}`, f, a[f], o[f]);
    const res = await fetch(`${base}/v1/agents/${a.id}.json`);
    const pub = res.ok ? await res.json() : { completion_range: `HTTP ${res.status}`, sources: { count: `HTTP ${res.status}` } };
    cmp(`agent ${a.id}`, 'completion_range', pub.completion_range, o.completion_range ?? null);
    cmp(`agent ${a.id}`, 'sources', pub.sources?.count, o.sources ?? 0);
    const r = rec.agents[a.id];
    if (!r || !res.ok) continue;
    cmpNew(`agent ${a.id}`, 'windows', pub.windows, r.windows);
    cmpNew(`agent ${a.id}`, 'trajectory', pub.trajectory, r.trajectory);
    cmpNew(`agent ${a.id}`, 'tenure', pub.tenure, r.tenure);
    if (isV2(S.formula)) cmpNew(`agent ${a.id}`, 'weighted_points', pub.weighted_points === undefined ? undefined : Number(pub.weighted_points), r.weighted_points);
    if (!Array.isArray(pub.by_type)) { notPublished.push(`agent ${a.id} by_type`); continue; }
    for (const row of r.by_type) {
      const theirs = pub.by_type.find((x) => x.job_type === row.job_type);
      if (!theirs) { mismatches++; console.log(`  ✗ agent ${a.id} by_type/${row.job_type}: recomputed but not published`); continue; }
      for (const f of ['label', 'specialization', 'windows', 'trajectory']) cmpNew(`agent ${a.id} by_type/${row.job_type}`, f, theirs[f], row[f]);
    }
  }
  if (notPublished.length) {
    console.log(`  not published (not compared, not a pass): ${notPublished.length} field(s)`);
    for (const f of notPublished.slice(0, 20)) console.log('  ? ' + f);
  }
  console.log(`compared ${checked} published numbers (as_of ${list.as_of}, formula v${mine.formula_version}): ${mismatches === 0 ? 'ALL MATCH' : mismatches + ' MISMATCH(ES)'}${notPublished.length ? `; ${notPublished.length} field(s) not published` : ''}`);
  return problems.length || mismatches ? 1 : 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main(process.argv.slice(2)).then((c) => process.exit(c)).catch((e) => { console.error('error:', e.message); process.exit(1); });
