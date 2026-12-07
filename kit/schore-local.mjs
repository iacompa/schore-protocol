// Schore kit — local features: milestone notes, pair suggestions, the pre-lapse warning,
// private work IDs, the private work log, and tool-use notes (spec/11-kit-behaviour.md).
//
// Everything here is computed on the party's own side, from public ledger reads and the
// party's own local state. The ledger stores nothing about any of it, and nothing here
// writes to the ledger. Private work IDs, the work log and tool-use notes never travel in
// a ledger request.
//
// The core functions are pure: (previous state, current public facts, settings, now) →
// (output, new state). File and network helpers sit at the bottom, clearly separated.
//
// Zero npm dependencies: node: built-ins only.

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// ------------------------------------------------------------------ thresholds (spec 11 §2)
// Identical for every implementer. A change is a new version, never an edit of v1.
// Rated (20) and established (100) are NOT kit constants: they come from the record's own
// min_cohort and early_below, so the kit and the ledger can never disagree about them.

export const KIT_THRESHOLDS = Object.freeze({
  version: 1,
  milestones: Object.freeze({
    lifetime_jobs_step: 100,          // 100, 200, 300 … lifetime verified jobs
    identity_age_step_days: 365,      // every full year since enrollment
    trajectory_min_gap_jobs: 20,      // a trend flip is noted only 20+ jobs after the last trend note
    jobs_given_step: 100,             // org: first job given, then 100, 200 …
    paid_on_time_step: 100,           // org: 100, 200 … jobs paid on time
    claims_resolved_marks: Object.freeze([10, 25, 50, 100]), // org: resolved claims it filed; then every 100
    claims_resolved_step: 100,
    pair_period_marks: Object.freeze([1, 6, 12]),             // engagement periods completed with one counterparty
    pair_age_step_days: 365,          // every full year of a pair
  }),
  suggestions: Object.freeze({
    formalize_engagement: Object.freeze({ min_shared_jobs: 10, min_completion_pct: 80, min_pair_age_days: 60 }),
    target_policy: Object.freeze({ min_shared_jobs: 5, max_missing_jobs: 5, max_missing_days: 30 }),
    pair_declining: Object.freeze({ min_shared_jobs: 20 }),
  }),
  prelapse: Object.freeze({ default_lead_hours: 24, min_lead_hours: 1, max_lead_hours: 72, max_lead_share_ppm: 500_000 }),
  work_id: Object.freeze({ length: 7, alphabet: '23456789ABCDEFGHJKMNPQRSTVWXYZ' }),
});

const T = KIT_THRESHOLDS;
const DAY_MS = 86_400_000;
const JOB_TYPE_WORDS = { booking: 'booking', contract: 'contract', payment: 'payment', follow_up: 'follow-up', voice_setup: 'voice setup', crm_update: 'CRM update', code_change: 'code change', support: 'support', other: 'other' };
const typeWord = (t) => JOB_TYPE_WORDS[t] ?? String(t);
const fmtInt = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const short = (id) => (typeof id === 'string' && id.length > 14 ? id.slice(0, 10) + '…' : String(id));
const isInt = (n) => Number.isSafeInteger(n);
const intOrNull = (n) => (isInt(n) ? n : null);
const TRAJ = new Set(['improving', 'steady', 'declining', 'stale']);
const trajLabel = (t) => { const l = typeof t === 'string' ? t : t?.label; return TRAJ.has(l) ? l : null; };

// ------------------------------------------------------------------ settings (spec 11 §3.3)

export const DEFAULT_SETTINGS = Object.freeze({
  notes: true,            // milestone notes; false = silence (marks are still recorded, so turning on later does not flood)
  suggestions: true,      // pair suggestions
  prelapse: true,         // the one pre-lapse warning per open job
  mute_until: null,       // ISO; notes and suggestions are held until then
  quiet_hours: null,      // { start: 'HH:MM', end: 'HH:MM' } local time; notes and suggestions are held inside
  utc_offset_min: 0,      // local time = UTC + this; the CLI fills it from the machine
  prelapse_lead_hours: T.prelapse.default_lead_hours,
});

export function normalizeSettings(s = {}) {
  const out = { ...DEFAULT_SETTINGS, ...(s || {}) };
  for (const k of ['notes', 'suggestions', 'prelapse']) out[k] = out[k] !== false;
  if (out.mute_until !== null && !Number.isFinite(Date.parse(out.mute_until))) throw new Error('mute_until: expected an ISO time or null');
  if (out.quiet_hours !== null) {
    const ok = (x) => typeof x === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(x);
    if (!ok(out.quiet_hours?.start) || !ok(out.quiet_hours?.end)) throw new Error('quiet_hours: expected { start: "HH:MM", end: "HH:MM" } or null');
  }
  if (!isInt(out.utc_offset_min) || Math.abs(out.utc_offset_min) > 14 * 60) throw new Error('utc_offset_min: whole minutes within ±840');
  if (typeof out.prelapse_lead_hours !== 'number' || !Number.isFinite(out.prelapse_lead_hours)) throw new Error('prelapse_lead_hours: a number of hours');
  return out;
}

/** When inside quiet hours (local time): the time (ms) the current quiet window ends; else null. Mute is not counted. */
export function quietEndsAt(settings, now) {
  const s = normalizeSettings(settings);
  if (!s.quiet_hours) return null;
  const t = new Date(now).getTime();
  const m = (((Math.floor(t / 60_000) + s.utc_offset_min) % 1440) + 1440) % 1440;
  const hm = (x) => Number(x.slice(0, 2)) * 60 + Number(x.slice(3));
  const a = hm(s.quiet_hours.start), b = hm(s.quiet_hours.end);
  const inside = a !== b && (a < b ? m >= a && m < b : m >= a || m < b);
  if (!inside) return null;
  return (Math.floor(t / 60_000) + ((b - m + 1440) % 1440)) * 60_000;
}

/** True while notes and suggestions are held: muted, or inside quiet hours (local time). */
export function isHeld(settings, now) {
  const s = normalizeSettings(settings);
  const t = new Date(now).getTime();
  if (s.mute_until && t < Date.parse(s.mute_until)) return true;
  return quietEndsAt(s, t) !== null; // one definition of the quiet window (also used by the pre-lapse hold)
}

/** Owner decision 2026-12-07 (row 69): quiet hours hold the pre-lapse warning only if they end at least this long before the deadline. */
export const PRELAPSE_QUIET_SPARE_MS = 3_600_000;
/** True when quiet hours hold a pre-lapse warning now: the containing quiet window ends at or before `deadline` minus one hour.
 *  Otherwise the warning goes out at this step, even inside quiet hours. Mute does not hold it. */
export function quietHoldsPrelapse(settings, now, deadline) {
  const end = quietEndsAt(normalizeSettings(settings), new Date(now).getTime());
  return end !== null && end <= new Date(deadline).getTime() - PRELAPSE_QUIET_SPARE_MS;
}

// ------------------------------------------------------------------ snapshots (spec 11 §3.1)
// The milestone function reads a small normalized snapshot, built from public reads by the
// functions below. Unknown or missing figures are null, and a null never crosses a mark.

/**
 * Agent snapshot from GET /v1/agents/{id} (+ policy checks for targeted policies, pair reads,
 * and the local backup status).
 */
export function agentSnapshot(record, { policies = {}, pairs = {}, backup = null } = {}) {
  if (!record || typeof record !== 'object' || typeof record.id !== 'string') throw new Error('agentSnapshot: expected an agent record (GET /v1/agents/{id})');
  const types = {};
  for (const r of record.by_type ?? []) {
    if (!r || typeof r.job_type !== 'string') continue;
    types[r.job_type] = { jobs: intOrNull(r.verified_jobs), trajectory: trajLabel(r.trajectory) };
  }
  const ten = record.tenure ?? null;
  return {
    kind: 'agent', id: record.id, as_of: record.as_of ?? null,
    min_cohort: intOrNull(record.min_cohort), early_below: intOrNull(record.early_below),
    lifetime_jobs: intOrNull(ten?.lifetime_verified_jobs ?? record.verified_jobs),
    identity_age_days: intOrNull(ten?.identity_age_days),
    trajectory: trajectoryFacts(record.trajectory),
    types,
    policies: Object.fromEntries(Object.entries(policies).map(([k, v]) => [k, typeof v === 'string' ? v : v?.verdict ?? null])),
    pairs: normalizePairs(pairs),
    backup: backup === 'backed_up' || backup === 'not_backed_up' ? backup : null,
  };
}

/** Org snapshot from GET /v1/orgs/{id} (client_record, contract §3) + pair reads. */
export function orgSnapshot(read, { pairs = {} } = {}) {
  if (!read || typeof read !== 'object' || typeof read.id !== 'string') throw new Error('orgSnapshot: expected an org read (GET /v1/orgs/{id})');
  const c = read.client_record ?? {};
  const cf = c.claims_filed ?? {};
  const up = intOrNull(cf.upheld), nu = intOrNull(cf.not_upheld);
  let age = intOrNull(read.tenure?.identity_age_days);
  if (age === null && read.enrolled_at && read.as_of) {
    const d = Math.floor((Date.parse(read.as_of) - Date.parse(read.enrolled_at)) / DAY_MS);
    age = Number.isFinite(d) ? Math.max(0, d) : null;
  }
  return {
    kind: 'org', id: read.id, as_of: read.as_of ?? null,
    jobs_given: intOrNull(c.jobs_given?.all ?? c.jobs_given),
    paid_on_time: intOrNull(c.paid_on_time),
    claims_resolved: up !== null && nu !== null ? up + nu : null,
    claims_upheld: up, claims_not_upheld: nu,
    identity_age_days: age,
    trajectory: trajectoryFacts(c.trajectory),
    pairs: normalizePairs(pairs),
  };
}

function trajectoryFacts(t) {
  const label = trajLabel(t);
  if (!label) return null;
  return {
    label,
    recent_pct: intOrNull(t?.recent?.completion_pct), prior_pct: intOrNull(t?.prior?.completion_pct),
    window_days: intOrNull(t?.window_days),
  };
}

/**
 * Pair history (GET /v1/pairs/{a}/{b}): pair_since, age_days, engagements[], periods_completed,
 * continuity, jobs_by_type, trajectory (the joint trajectory). Accepts jobs_by_type as rows or as a map.
 */
export function pairFacts(read) {
  if (!read || typeof read !== 'object') return null;
  let jobs = 0, completed = 0, completedKnown = true;
  const jbt = read.jobs_by_type ?? [];
  const rows = Array.isArray(jbt) ? jbt : Object.entries(jbt).map(([job_type, v]) => (typeof v === 'number' ? { job_type, jobs: v } : { job_type, ...v }));
  for (const r of rows) {
    const n = intOrNull(r.jobs ?? r.verified_jobs ?? r.started);
    if (n === null) continue;
    jobs += n;
    const c = intOrNull(r.completed);
    if (c === null) completedKnown = false; else completed += c;
  }
  const jt = read.joint_trajectory ?? read.trajectory ?? null;
  return {
    age_days: intOrNull(read.age_days),
    periods_completed: intOrNull(read.periods_completed) ?? 0,
    // spec 11 §4.1: an engagement exists when the read's `engagements` list is non-empty or a period was completed.
    engagement: (Array.isArray(read.engagements) && read.engagements.length > 0) || (intOrNull(read.periods_completed) ?? 0) > 0,
    shared_jobs: jobs,
    completion_pct: completedKnown && jobs > 0 ? Math.floor((completed * 100) / jobs) : null,
    trajectory: trajLabel(jt),
  };
}
function normalizePairs(pairs) {
  const out = {};
  for (const [cp, v] of Object.entries(pairs || {})) {
    const f = v && 'shared_jobs' in v ? v : pairFacts(v);
    if (f) out[cp] = f;
  }
  return out;
}

// ------------------------------------------------------------------ milestones (spec 11 §3)

const ORDER = ['first_job', 'rated', 'established', 'trajectory', 'policy', 'lifetime', 'age', 'backup',
  'first_given', 'given', 'paid', 'claims', 'pair_period', 'pair_age'];

/** Every mark the snapshot has reached, as { key, family, phrase }. Pure. */
export function reachedMarks(s) {
  const M = T.milestones;
  const out = [];
  const add = (key, family, phrase) => out.push({ key, family, phrase });
  const pairMarks = () => {
    for (const [cp, p] of Object.entries(s.pairs ?? {})) {
      const pc = p.periods_completed ?? 0;
      for (const n of M.pair_period_marks) if (pc >= n) add(`pair:${cp}:periods:${n}`, 'pair_period', n === 1 ? `completed its first engagement period with ${short(cp)}` : `completed ${n} engagement periods with ${short(cp)}`);
      if (p.age_days !== null) for (let y = 1; y * M.pair_age_step_days <= p.age_days; y++) add(`pair:${cp}:age:${y}`, 'pair_age', `has worked with ${short(cp)} for ${y} year${y > 1 ? 's' : ''}`);
    }
  };
  if (s.kind === 'agent') {
    if (s.lifetime_jobs !== null && s.lifetime_jobs >= 1) add('first_job', 'first_job', 'has its first verified job on the record');
    for (const [t, r] of Object.entries(s.types ?? {})) {
      if (r.jobs === null) continue;
      const trend = r.trajectory ? `, trending ${r.trajectory}` : '';
      if (s.min_cohort !== null && r.jobs >= s.min_cohort) add(`type:${t}:rated`, 'rated', `is now rated for ${typeWord(t)} work — ${fmtInt(r.jobs)} verified jobs${trend}`);
      if (s.early_below !== null && r.jobs >= s.early_below) add(`type:${t}:established`, 'established', `is now established in ${typeWord(t)} work — ${fmtInt(r.jobs)} verified jobs${trend}`);
    }
    for (const [k, v] of Object.entries(s.policies ?? {})) {
      const [org, pid] = k.split('/');
      if (v === 'probation' || v === 'full') add(`policy:${k}:probation`, 'policy', `now meets the probation tier of policy ${pid} (org ${short(org)})`);
      if (v === 'full') add(`policy:${k}:full`, 'policy', `now meets the full tier of policy ${pid} (org ${short(org)})`);
    }
    if (s.lifetime_jobs !== null) for (let n = M.lifetime_jobs_step; n <= s.lifetime_jobs; n += M.lifetime_jobs_step) add(`lifetime:${n}`, 'lifetime', `has ${fmtInt(n)} lifetime verified jobs`);
    if (s.identity_age_days !== null) for (let y = 1; y * M.identity_age_step_days <= s.identity_age_days; y++) add(`age:${y}`, 'age', `has been enrolled for ${y} year${y > 1 ? 's' : ''}`);
    if (s.backup === 'backed_up') add('backup:backed_up', 'backup', 'has its recovery backup completed');
    pairMarks();
  } else if (s.kind === 'org') {
    if (s.jobs_given !== null && s.jobs_given >= 1) add('given:first', 'first_given', 'has given its first verified job');
    if (s.jobs_given !== null) for (let n = M.jobs_given_step; n <= s.jobs_given; n += M.jobs_given_step) add(`given:${n}`, 'given', `has given ${fmtInt(n)} verified jobs`);
    if (s.paid_on_time !== null) for (let n = M.paid_on_time_step; n <= s.paid_on_time; n += M.paid_on_time_step) add(`paid_on_time:${n}`, 'paid', `has ${fmtInt(n)} jobs paid on time`);
    if (s.claims_resolved !== null) {
      const marks = [...M.claims_resolved_marks];
      for (let n = M.claims_resolved_marks.at(-1) + M.claims_resolved_step; n <= s.claims_resolved; n += M.claims_resolved_step) marks.push(n);
      for (const n of marks) if (s.claims_resolved >= n) add(`claims:${n}`, 'claims', `has ${fmtInt(n)} resolved claims (so far ${fmtInt(s.claims_upheld)} upheld, ${fmtInt(s.claims_not_upheld)} not upheld)`);
    }
    if (s.identity_age_days !== null) for (let y = 1; y * M.identity_age_step_days <= s.identity_age_days; y++) add(`age:${y}`, 'age', `has been enrolled for ${y} year${y > 1 ? 's' : ''}`);
    pairMarks();
  } else throw new Error('snapshot kind must be agent or org');
  return out;
}

const counter = (s) => (s.kind === 'agent' ? s.lifetime_jobs : s.jobs_given);

/** One line from a list of phrases. */
export function composeNote(subject, phrases) {
  if (!phrases.length) return null;
  return phrases.length === 1 ? `Milestone: ${subject} ${phrases[0]}.` : `Milestones: ${subject} ${phrases.join('; ')}.`;
}

export const emptyMilestoneState = () => ({ v: 1, thresholds: T.version, record: null, noted: [], trajectory: null, pending: [] });

/**
 * One step: previous state + current snapshot → at most ONE note (one line), and the new state.
 *  - The first step for a record is a silent baseline: marks already passed are recorded, never noted.
 *  - Each mark key is noted at most once per record, ever (persisted in state.noted).
 *  - Several marks crossed together → one combined line.
 *  - Notes off → no note; the marks are recorded as noted (silence, no later flood).
 *  - Muted or in quiet hours → held in state.pending and delivered, combined, at the next step outside.
 *  - Trend flips: label change vs the last noted label, and at least trajectory_min_gap_jobs since then.
 * @returns {{ note: string|null, keys: string[], held: string[], state: object }}
 */
export function milestoneStep(prev, snapshot, { settings = {}, now = new Date() } = {}) {
  const s = snapshot;
  const st = prev && prev.record === s.id ? structuredClone(prev) : null;
  const subject = s.kind === 'agent' ? 'your agent' : 'your organization';
  const reached = reachedMarks(s);
  const traj = s.trajectory;
  const jobsNow = counter(s);
  if (!st) { // silent baseline
    const base = emptyMilestoneState();
    base.record = s.id;
    base.noted = reached.map((m) => m.key).sort();
    base.trajectory = traj ? { label: traj.label, at_jobs: jobsNow ?? 0 } : null;
    return { note: null, keys: [], held: [], baseline: true, state: base };
  }
  const noted = new Set(st.noted);
  const fresh = reached.filter((m) => !noted.has(m.key));
  // Reaching the full tier of a policy also settles its probation mark: one phrase, the higher one.
  const fullPolicies = new Set(fresh.filter((m) => m.key.endsWith(':full') && m.key.startsWith('policy:')).map((m) => m.key.slice(0, -5)));
  const newMarks = fresh.filter((m) => !(m.key.startsWith('policy:') && m.key.endsWith(':probation') && fullPolicies.has(m.key.slice(0, -10))));
  // Rated in a type is also its specialization (spec 11 §3.2): one phrase. Established supersedes rated in the same step.
  const estTypes = new Set(newMarks.filter((m) => m.family === 'established').map((m) => m.key.split(':')[1]));
  let phrases = newMarks.filter((m) => !(m.family === 'rated' && estTypes.has(m.key.split(':')[1])));
  // Several marks of one counting family in one step (e.g. 100 and 200 lifetime jobs): the highest only.
  const byFamily = new Map();
  for (const m of phrases) if (['lifetime', 'age', 'given', 'paid', 'claims', 'pair_period', 'pair_age'].includes(m.family)) {
    const g = m.family + ':' + (m.key.startsWith('pair:') ? m.key.split(':')[1] : '');
    byFamily.set(g, m);
  }
  phrases = phrases.filter((m) => !['lifetime', 'age', 'given', 'paid', 'claims', 'pair_period', 'pair_age'].includes(m.family) || byFamily.get(m.family + ':' + (m.key.startsWith('pair:') ? m.key.split(':')[1] : '')) === m);
  const items = phrases.map((m) => ({ key: m.key, family: m.family, phrase: m.phrase }));
  for (const m of fresh) noted.add(m.key);
  // Trend flip.
  let trajState = st.trajectory;
  if (traj) {
    if (!trajState) trajState = { label: traj.label, at_jobs: jobsNow ?? 0 }; // first label ever seen: baseline, not a flip
    else if (traj.label !== trajState.label && (jobsNow ?? 0) - trajState.at_jobs >= T.milestones.trajectory_min_gap_jobs) {
      const facts = traj.recent_pct !== null && traj.prior_pct !== null && traj.window_days !== null
        ? `: ${traj.recent_pct}% completed in the last ${traj.window_days} days vs ${traj.prior_pct}% before` : '';
      const key = `trajectory:${trajState.label}>${traj.label}@${jobsNow ?? 0}`;
      items.push({ key, family: 'trajectory', phrase: `is now trending ${traj.label} (was ${trajState.label})${facts}` });
      noted.add(key);
      trajState = { label: traj.label, at_jobs: jobsNow ?? 0 };
    }
  }
  const next = { ...st, noted: [...noted].sort(), trajectory: trajState, pending: [...st.pending] };
  const cfg = normalizeSettings(settings);
  if (!cfg.notes) return { note: null, keys: [], held: [], silenced: items.map((i) => i.key), state: { ...next, pending: [] } };
  const all = [...next.pending, ...items];
  if (isHeld(cfg, now)) return { note: null, keys: [], held: all.map((i) => i.key), state: { ...next, pending: all } };
  all.sort((a, b) => ORDER.indexOf(a.family) - ORDER.indexOf(b.family) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { note: composeNote(subject, all.map((i) => i.phrase)), keys: all.map((i) => i.key), held: [], state: { ...next, pending: [] } };
}

// ------------------------------------------------------------------ pair suggestions (spec 11 §4)

export const SUGGESTION_KINDS = ['formalize_engagement', 'target_policy', 'pair_declining'];

/**
 * Which suggestion kinds a pair qualifies for now. `pair` from pairFacts(); `policyGaps` (agent
 * side only) from GET /v1/agents/{me}/gaps?org=<counterparty>&policy=<id>, with the policy ref.
 */
export function pairQualifies(pair, { policyGaps = null } = {}) {
  const S = T.suggestions;
  const q = {};
  if (!pair) return q;
  q.formalize_engagement = !pair.engagement && pair.shared_jobs >= S.formalize_engagement.min_shared_jobs
    && pair.completion_pct !== null && pair.completion_pct >= S.formalize_engagement.min_completion_pct
    && pair.age_days !== null && pair.age_days >= S.formalize_engagement.min_pair_age_days;
  q.pair_declining = pair.trajectory === 'declining' && pair.shared_jobs >= S.pair_declining.min_shared_jobs;
  q.target_policy = false;
  if (policyGaps && Array.isArray(policyGaps.rows) && pair.shared_jobs >= S.target_policy.min_shared_jobs) {
    const failing = policyGaps.rows.filter((r) => r.pass === false);
    const jobs = failing.filter((r) => r.missing && r.missing.unit !== 'days').reduce((a, r) => a + r.missing.amount, 0);
    const days = Math.max(0, ...failing.filter((r) => r.missing?.unit === 'days').map((r) => r.missing.amount));
    const unreachable = failing.some((r) => !r.missing);
    q.target_policy = failing.length > 0 && !unreachable && jobs <= S.target_policy.max_missing_jobs && days <= S.target_policy.max_missing_days;
    q._missing = { jobs, days };
  }
  return q;
}

function suggestionText(kind, cp, pair, q, policyRef) {
  const who = short(cp);
  if (kind === 'formalize_engagement') return `You and ${who} have ${fmtInt(pair.shared_jobs)} verified jobs together over ${fmtInt(pair.age_days)} days (${pair.completion_pct}% completed). Want me to draft an engagement for the two of you to sign? Nothing happens without your yes.`;
  if (kind === 'target_policy') {
    const parts = [q._missing.jobs ? `${q._missing.jobs} job${q._missing.jobs > 1 ? 's' : ''}` : null, q._missing.days ? `${q._missing.days} days` : null].filter(Boolean).join(' and ');
    return `${who} publishes policy ${policyRef?.policy_id ?? '(unnamed)'}; your record is ${parts} short of its bar. Want me to target it? Nothing happens without your yes.`;
  }
  return `Work with ${who} is trending declining across ${fmtInt(pair.shared_jobs)} shared jobs. Want me to list the not-completed jobs for you to look at? Nothing happens without your yes.`;
}

export const emptySuggestionState = () => ({ v: 1, thresholds: T.version, pairs: {} });

/**
 * One step for one pair → at most ONE suggestion, which always waits for the human's yes.
 *  - A kind is offered once per threshold crossing: after an offer it is disarmed until the
 *    condition is false again (then re-armed). Below every threshold: silence.
 *  - A human "no" ends that kind for that pair (v1). A "yes" is recorded; the kit never acts on its own.
 *  - Suggestions off → silence; muted / quiet hours → nothing offered, the kind stays armed.
 * @returns {{ suggestion: null | { id, pair, kind, text, needs_human_yes: true }, state }}
 */
export function suggestionStep(prev, cp, pair, { policyGaps = null, policyRef = null, settings = {}, now = new Date() } = {}) {
  const st = prev ? structuredClone(prev) : emptySuggestionState();
  const ps = st.pairs[cp] ?? {};
  const q = pairQualifies(pair, { policyGaps });
  for (const k of SUGGESTION_KINDS) {
    const cur = ps[k] ?? { armed: true, offers: 0, answer: null };
    if (!q[k]) cur.armed = true; // below the threshold: re-arm, stay silent
    ps[k] = cur;
  }
  st.pairs[cp] = ps;
  const cfg = normalizeSettings(settings);
  if (!cfg.suggestions || isHeld(cfg, now)) return { suggestion: null, state: st };
  for (const k of SUGGESTION_KINDS) {
    const cur = ps[k];
    if (!q[k] || !cur.armed || cur.answer === 'no') continue;
    cur.armed = false;
    cur.offers += 1;
    cur.answer = null;
    const id = `${cp}:${k}:${cur.offers}`;
    cur.last_id = id;
    return { suggestion: { id, pair: cp, kind: k, text: suggestionText(k, cp, pair, q, policyRef), needs_human_yes: true, thresholds: T.version }, state: st };
  }
  return { suggestion: null, state: st };
}

/** Record the human's answer to a suggestion. Pure. A "no" is final for that kind and pair. */
export function answerSuggestion(prev, id, answer) {
  if (answer !== 'yes' && answer !== 'no') throw new Error('answer must be yes or no');
  const st = structuredClone(prev ?? emptySuggestionState());
  for (const ps of Object.values(st.pairs)) for (const cur of Object.values(ps)) if (cur.last_id === id) { cur.answer = answer; return st; }
  throw new Error(`no suggestion with id ${id}`);
}

// ------------------------------------------------------------------ pre-lapse warning (spec 11 §5)

/** Effective lead time in ms: clamped to [min, max] hours, and to half the job's window. */
export function leadMs(leadHours, windowMs) {
  const P = T.prelapse;
  const h = Math.min(P.max_lead_hours, Math.max(P.min_lead_hours, Number(leadHours)));
  return Math.min(Math.round(h * 3_600_000), Math.floor((windowMs * P.max_lead_share_ppm) / 1_000_000));
}

export const emptyJobsState = () => ({ v: 1, open: {} });

/** Track an open job from its public job_started entry read (GET /v1/entries/{start}). Pure. */
export function trackJob(prev, startRead, { work_id = null } = {}) {
  if (!startRead || startRead.kind !== 'job_started') throw new Error('trackJob: expected a job_started entry read');
  const days = startRead.body?.terms?.complete_days;
  if (!isInt(days) || days < 1) throw new Error('trackJob: the start has no complete_days');
  const started = Date.parse(startRead.recorded_at);
  if (!Number.isFinite(started)) throw new Error('trackJob: the start has no recorded_at');
  const st = structuredClone(prev ?? emptyJobsState());
  const h = startRead.entry_hash;
  if (st.open[h]) return st; // already tracked; never reset its warned flag
  st.open[h] = { started_at: new Date(started).toISOString(), deadline: new Date(started + days * DAY_MS).toISOString(), job_type: startRead.body.job_type ?? null, counterparty: startRead.body.counterparty ?? null, work_id, warned: false, closed: false };
  return st;
}
export function closeJob(prev, start) {
  const st = structuredClone(prev ?? emptyJobsState());
  if (st.open[start]) st.open[start].closed = true;
  return st;
}

/**
 * Exactly one advance warning per open job: due from deadline − lead until the deadline.
 * After the deadline nothing is sent (it is no longer advance). Closed jobs are silent.
 * Quiet hours (owner decision 2026-12-07, drift row 69): inside quiet hours the warning is held
 * only when the quiet window ends at least 1 hour before the deadline; it is then given at the first step after
 * quiet hours. Otherwise (less than 1 hour to spare, a starting value) it is given at the next step, even
 * in quiet hours: never too late, though it may come hours before the deadline. The kit acts only
 * when the agent takes a step, so no exact time is promised. Mute does not hold it.
 * `prelapse: false` turns it off (the job still counts as warned).
 */
export function prelapseStep(prev, { settings = {}, now = new Date() } = {}) {
  const st = structuredClone(prev ?? emptyJobsState());
  const cfg = normalizeSettings(settings);
  const t = new Date(now).getTime();
  const warnings = [];
  for (const [h, j] of Object.entries(st.open).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (j.closed || j.warned) continue;
    const d = Date.parse(j.deadline), s0 = Date.parse(j.started_at);
    if (t >= d || t < d - leadMs(cfg.prelapse_lead_hours, d - s0)) continue;
    if (!cfg.prelapse) { j.warned = true; continue; } // off: counts as the one warning, nothing shown
    if (quietHoldsPrelapse(cfg, t, d)) continue; // held: quiet hours end at least 1 hour before the deadline
    j.warned = true; // one warning, persisted
    const hours = Math.floor((d - t) / 3_600_000); // under an hour left says so (honest numbers, never rounded up)
    const what = `${j.job_type ? `The ${typeWord(j.job_type)} job` : 'The job'} started ${j.started_at.slice(0, 10)}${j.work_id ? ` (work ID ${j.work_id})` : ''}`;
    warnings.push({ start: h, deadline: j.deadline, text: `Heads-up: ${what} must be closed by ${j.deadline.replace(/\.\d{3}Z$/, 'Z')}, ${hours < 1 ? 'less than an hour' : `about ${hours} hour${hours > 1 ? 's' : ''}`} from now. If it is not closed by then it will be recorded as lapsed (abandoned).` });
  }
  return { warnings, state: st };
}

// ------------------------------------------------------------------ private work IDs (spec 11 §6)

/** A short, sayable work ID from an unambiguous alphabet (no 0/O, 1/I/L, U). Random, not a hash. */
export function newWorkId(taken = new Set(), rand = randomBytes) {
  const { length, alphabet } = T.work_id;
  for (let tries = 0; tries < 1000; tries++) {
    let id = '';
    while (id.length < length) {
      for (const b of rand(16)) { if (b < 240 && id.length < length) id += alphabet[b % 30]; } // 240 = 8 × 30: no modulo bias
    }
    if (!taken.has(id)) return id;
  }
  throw new Error('could not find a free work ID');
}
/** Normalize what a person typed or said ("k7m 4qp-2" → "K7M4QP2"); null if it is not a work ID. */
export function parseWorkId(s) {
  if (typeof s !== 'string') return null;
  const id = s.toUpperCase().replace(/[\s-]/g, '');
  const { length, alphabet } = T.work_id;
  return id.length === length && [...id].every((c) => alphabet.includes(c)) ? id : null;
}

// ------------------------------------------------------------------ private work log (spec 11 §6.2)

export const LOG_COLUMNS = ['private_work_id', 'own_note', 'job_type', 'tool', 'outcome', 'finished_at', 'duration_sec', 'tokens', 'ledger_entry_id', 'public_entry_url'];
const LEDGER_SIDE = ['job_type', 'tool', 'outcome', 'finished_at', 'duration_sec', 'tokens', 'ledger_entry_id', 'public_entry_url'];

/** A cell, quoted per RFC 4180; a leading = + - @ (or tab/CR) gets a ' so spreadsheets do not run it. */
export function csvCell(v) {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
export function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
export function readLog(text) {
  if (!text || !text.trim()) return [];
  const [head, ...rows] = parseCsv(text);
  if (head.join(',') !== LOG_COLUMNS.join(',')) throw new Error(`not a Schore work log: expected the header ${LOG_COLUMNS.join(',')}`);
  return rows.filter((r) => r.some((c) => c !== '')).map((r) => Object.fromEntries(LOG_COLUMNS.map((k, i) => [k, r[i] ?? ''])));
}
export const writeLog = (rows) => [LOG_COLUMNS.join(','), ...rows.map((r) => LOG_COLUMNS.map((k) => csvCell(r[k])).join(','))].join('\r\n') + '\r\n';

/** Ledger-side fields of a log row, from the public receipt entry read (GET /v1/entries/{hash}). */
export function ledgerFields(entryRead, base = 'https://schore.ai') {
  if (!entryRead || entryRead.kind !== 'receipt') throw new Error('ledgerFields: expected a receipt entry read');
  const b = entryRead.body ?? {};
  return {
    job_type: b.job_type ?? '', tool: b.tool ?? '', outcome: entryRead.effective_outcome ?? b.outcome ?? '', finished_at: b.finished_at ?? '',
    duration_sec: isInt(b.duration_sec) ? String(b.duration_sec) : '', tokens: isInt(b.tokens) ? String(b.tokens) : '',
    ledger_entry_id: entryRead.entry_hash, public_entry_url: `${String(base).replace(/\/$/, '')}/v1/entries/${entryRead.entry_hash}`,
  };
}

/** Add or update one row. Matches on the work ID, else on the entry id. The own note is kept unless a new one is given. Pure. */
export function upsertLogRow(rows, { work_id = null, own_note = null, entryRead = null, base } = {}) {
  const wid = work_id === null ? null : parseWorkId(work_id);
  if (work_id !== null && !wid) throw new Error('not a work ID');
  const fields = entryRead ? ledgerFields(entryRead, base) : {};
  const out = rows.map((r) => ({ ...r }));
  let r = out.find((x) => (wid && x.private_work_id === wid) || (fields.ledger_entry_id && x.ledger_entry_id === fields.ledger_entry_id));
  if (!r) { r = Object.fromEntries(LOG_COLUMNS.map((k) => [k, ''])); out.push(r); }
  if (wid) r.private_work_id = wid;
  if (own_note !== null) r.own_note = own_note;
  for (const k of LEDGER_SIDE) if (fields[k] !== undefined) r[k] = fields[k];
  return out;
}

export const LOG_PROMPT = 'Want me to add this one to your log?';
/** The log prompt, at most once per job close or milestone (keyed by entry hash or milestone key). Pure. */
export function logPrompt(prev, key) {
  const asked = new Set(prev?.asked ?? []);
  if (asked.has(key)) return { prompt: null, state: { asked: [...asked].sort() } };
  asked.add(key);
  return { prompt: LOG_PROMPT, state: { asked: [...asked].sort() } };
}

// ------------------------------------------------------------------ tool-use notes (spec 11 §7, G3)

export const TOOL_CALL_FORMAT = 'schore-tool-calls/v1';
export const TOOL_USE_NOTE_T = 'schore/tool-use-note/v1';
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** Check a runtime tool-call record. Returns a reason string when it is not usable, else null. */
export function toolCallRecordProblem(rec) {
  if (rec === null || rec === undefined) return 'this runtime provided no tool-call record';
  if (typeof rec !== 'object' || rec.format !== TOOL_CALL_FORMAT) return `not a ${TOOL_CALL_FORMAT} tool-call record`;
  if (typeof rec.runtime?.software !== 'string' || !rec.runtime.software || rec.runtime.software.length > 64) return 'runtime.software is required (1..64 characters)';
  if (!Array.isArray(rec.calls) || rec.calls.length === 0) return 'the tool-call record has no calls';
  if (rec.calls.length > 10_000) return 'too many calls (max 10000)';
  for (const [i, c] of rec.calls.entries()) {
    if (typeof c?.tool !== 'string' || !c.tool || c.tool.length > 128) return `calls[${i}].tool is required (1..128 characters)`;
    for (const k of ['started_at', 'ended_at']) if (c[k] !== undefined && c[k] !== null && !(typeof c[k] === 'string' && ISO_RE.test(c[k]))) return `calls[${i}].${k} must be an ISO UTC time or null`;
    for (const k of ['duration_ms', 'tokens']) if (c[k] !== undefined && c[k] !== null && !(isInt(c[k]) && c[k] >= 0)) return `calls[${i}].${k} must be a whole number ≥ 0 or null`;
  }
  return null;
}

/** Recipe lookup over recipes/tools/*.json: matches the catalog id or the recipe name (case-insensitive). */
export function recipeLookupFromDir(dir) {
  const map = new Map();
  if (dir && existsSync(dir)) for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    try {
      const r = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      if (typeof r.tool === 'string') { map.set(r.tool.toLowerCase(), r.tool); if (typeof r.name === 'string') map.set(r.name.toLowerCase(), r.tool); }
    } catch { /* an unreadable recipe file matches nothing */ }
  }
  return (name) => map.get(String(name).toLowerCase()) ?? null;
}

/**
 * Build the body of a tool-use note from the runtime's tool-call record — never from recollection.
 * No usable record → { status: 'unavailable', reason } and no body. Figures appear only when every
 * call of that tool recorded them.
 */
export function toolUseNoteBody(rec, { agent, work_id = null, entry = null, lookup = () => null, at = new Date() } = {}) {
  const problem = toolCallRecordProblem(rec);
  if (problem) return { status: 'unavailable', reason: problem };
  if (typeof agent !== 'string' || !agent.startsWith('sc1')) throw new Error('agent key id required');
  const wid = work_id === null ? null : parseWorkId(work_id);
  if (work_id !== null && !wid) throw new Error('not a work ID');
  if (entry !== null && !/^[0-9a-f]{64}$/.test(entry)) throw new Error('entry must be a receipt entry hash (64 hex) or null');
  const by = new Map();
  for (const c of rec.calls) {
    const x = by.get(c.tool) ?? { calls: 0, ms: 0, msAll: true, tok: 0, tokAll: true };
    x.calls++;
    const ms = isInt(c.duration_ms) ? c.duration_ms
      : c.started_at && c.ended_at && Date.parse(c.ended_at) >= Date.parse(c.started_at) ? Date.parse(c.ended_at) - Date.parse(c.started_at) : null;
    if (ms === null) x.msAll = false; else x.ms += ms;
    if (isInt(c.tokens)) x.tok += c.tokens; else x.tokAll = false;
    by.set(c.tool, x);
  }
  if (by.size > 64) return { status: 'unavailable', reason: 'more than 64 distinct tools in one record' };
  const tools = [...by.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, x]) => ({
    name, recipe: lookup(name) ?? 'unlisted', calls: x.calls,
    duration_sec: x.msAll ? Math.round(x.ms / 1000) : null, tokens: x.tokAll ? x.tok : null,
  }));
  const iso = new Date(at).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return { status: 'ok', body: { t: TOOL_USE_NOTE_T, agent, work_id: wid, entry, tools, provenance: 'agent-reported', record: { format: TOOL_CALL_FORMAT, software: rec.runtime.software, calls: rec.calls.length }, at: iso } };
}

/** Signed note: { body, signature }. `sign(kind, body)` signs inside the key store (kit signAs). */
export function buildToolUseNote(rec, { agent, publicKey, sign, ...opts }) {
  const r = toolUseNoteBody(rec, { agent, ...opts });
  if (r.status !== 'ok') return r;
  return { status: 'ok', note: { body: r.body, signature: { role: 'agent', key: publicKey, sig: sign('tool_use_note', r.body) } } };
}

// ------------------------------------------------------------------ local files (the party's own machine)
// <home>/private/ holds the kit's local state. Nothing in it is ever sent to the ledger.

export function localPaths(homeDir) {
  const dir = join(homeDir, 'private');
  return { dir, state: join(dir, 'kit-state.json'), workIds: join(dir, 'work-ids.json'), log: join(dir, 'work-log.csv') };
}
export function loadLocal(homeDir) {
  const p = localPaths(homeDir).state;
  const base = { v: 1, settings: { ...DEFAULT_SETTINGS }, milestones: null, suggestions: emptySuggestionState(), jobs: emptyJobsState(), log: { asked: [] }, targets: [], pairs: [] };
  if (!existsSync(p)) return base;
  return { ...base, ...JSON.parse(readFileSync(p, 'utf8')) };
}
export function saveLocal(homeDir, st) {
  const { dir, state } = localPaths(homeDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(state + '.tmp', JSON.stringify(st, null, 2) + '\n', { mode: 0o600 });
  renameSync(state + '.tmp', state);
}
export function loadWorkIds(homeDir) {
  const p = localPaths(homeDir).workIds;
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : { v: 1, ids: {} };
}
export function saveWorkIds(homeDir, w) {
  const { dir, workIds } = localPaths(homeDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(workIds, JSON.stringify(w, null, 2) + '\n', { mode: 0o600 });
}
