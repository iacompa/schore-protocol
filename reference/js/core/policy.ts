// Entry rules a business can attach to "proof before the job" (POST /v1/verify).
// Pure function of the agent's public record, so the answer is the same anywhere.
// Completion is judged on the LOW end of the 95% range, never on the point estimate:
// a short record cannot pass a bar its evidence does not support.
import { completionRangePct, isV2, pct } from './formula.ts';
import { inlinePolicy, JOB_TYPES, validateBody, type JobType } from './schema.ts';
import type { Entry, Job, Ledger, Receipt } from './state.ts';
import { PROFILES } from './profiles.ts';
import { agentJobs, fmtInt, inWindow, JOB_TYPE_NAMES, lineageJobs, lineageOf, minusDays, NEEDS_V2, rates, tenure, trajectory, type Tenure } from './views.ts';

export interface Policy {
  job_type?: JobType;
  min_jobs?: number;
  min_completion_pct?: number;
  min_sources?: number;
  min_businesses?: number;
  max_top_business_share_pct?: number;
  established_only?: boolean;
}
const INT_RULES = ['min_jobs', 'min_completion_pct', 'min_sources', 'min_businesses', 'max_top_business_share_pct'] as const;
const PCT_RULES = new Set(['min_completion_pct', 'max_top_business_share_pct']);

/** Returns an error string, or null when the policy is well-formed. Unknown rules are refused, never ignored. */
export function policyError(p: unknown): string | null {
  if (typeof p !== 'object' || p === null || Array.isArray(p)) return 'policy must be an object';
  const o = p as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (k === 'job_type') { if (!(JOB_TYPES as readonly string[]).includes(o[k] as string)) return `policy.job_type must be one of ${JOB_TYPES.join(', ')}`; continue; }
    if (k === 'established_only') { if (typeof o[k] !== 'boolean') return 'policy.established_only must be true or false'; continue; }
    if (!(INT_RULES as readonly string[]).includes(k)) return `unknown policy rule "${k}" (known: job_type, ${INT_RULES.join(', ')}, established_only)`;
    const v = o[k];
    if (!Number.isSafeInteger(v) || (v as number) < 0 || (PCT_RULES.has(k) && (v as number) > 100)) return `policy.${k} must be a whole number${PCT_RULES.has(k) ? ' from 0 to 100' : ' ≥ 0'}`;
  }
  return null;
}

export interface PolicySubject {
  status: string;
  min_cohort: number;
  early_below: number;
  verified_jobs: number;
  by_type: { job_type: string; verified_jobs: number; completed: number; sources: number }[];
  sources: { count: number };
  businesses: { count: number; top_business_share_pct: number | null } | null;
}

export function evaluatePolicy(p: Policy, a: PolicySubject) {
  // Scoped rules judge scoped evidence: with a job_type, jobs, completion and sources are that job type's.
  const scope = p.job_type ? a.by_type.find((t) => t.job_type === p.job_type) ?? { verified_jobs: 0, completed: 0, sources: 0 } : { verified_jobs: a.verified_jobs, completed: a.by_type.reduce((x, t) => x + t.completed, 0), sources: a.sources.count };
  const range = scope.verified_jobs >= a.min_cohort ? completionRangePct(scope.completed, scope.verified_jobs) : null;
  const checks: { rule: string; required: number | boolean; actual: number | boolean | null; pass: boolean; note?: string }[] = [];
  checks.push({ rule: 'active identity', required: true, actual: a.status === 'active', pass: a.status === 'active' });
  if (p.min_jobs !== undefined) checks.push({ rule: 'min_jobs', required: p.min_jobs, actual: scope.verified_jobs, pass: scope.verified_jobs >= p.min_jobs });
  if (p.min_completion_pct !== undefined)
    checks.push({ rule: 'min_completion_pct', required: p.min_completion_pct, actual: range?.low ?? null, pass: !!range && range.low >= p.min_completion_pct,
      note: range ? `low end of the 95% range ${range.low}–${range.high}%` : `not yet rated (fewer than ${a.min_cohort} jobs)` });
  if (p.established_only) checks.push({ rule: 'established_only', required: true, actual: scope.verified_jobs >= a.early_below, pass: scope.verified_jobs >= a.early_below, note: `established from ${a.early_below} jobs` });
  if (p.min_sources !== undefined) checks.push({ rule: 'min_sources', required: p.min_sources, actual: scope.sources, pass: scope.sources >= p.min_sources });
  if (p.min_businesses !== undefined)
    checks.push({ rule: 'min_businesses', required: p.min_businesses, actual: a.businesses?.count ?? null, pass: (a.businesses?.count ?? -1) >= p.min_businesses, note: a.businesses ? 'whole record, operator-computed' : 'not shown below the minimum cohort' });
  if (p.max_top_business_share_pct !== undefined) {
    const share = a.businesses?.top_business_share_pct ?? null;
    checks.push({ rule: 'max_top_business_share_pct', required: p.max_top_business_share_pct, actual: share, pass: share !== null && share <= p.max_top_business_share_pct, note: share === null ? 'not shown below the minimum cohort' : 'whole record, operator-computed' });
  }
  return { pass: checks.every((c) => c.pass), scope: p.job_type ?? 'all job types', checks };
}

// ======================================================================================
// Acceptance policies (published `acceptance_policy` entries, or unsigned inline bodies)
// ======================================================================================
//
// An org publishes the bar an agent must meet before it is given work. The check below is a
// pure function of public entries, the formula and `asOf`: the same ledger and asOf give a
// byte-identical answer to anyone who runs it (API, MCP, kit, a person with the export).

export interface PolicyRule {
  job_type: JobType | null;
  min_jobs: number | null;
  min_completion_pct: number | null;
  completion_window: 'all' | '90d' | '30d';
  completion_basis: 'rate' | 'range_low';
  max_upheld_dispute_pct: number | null;
  max_lapsed_pct: number | null;
  trajectory: 'any' | 'not_declining' | 'improving';
  min_countersign_pct: number | null;
  min_identity_age_days: number | null;
  accept_successors: boolean;
  owner_linked: boolean;
}
export interface AcceptancePolicy {
  v?: 1; org?: string; policy_id?: string; version?: number; at?: string;
  title: string;
  rules: PolicyRule[];
  probation: null | { rules: PolicyRule[]; allowed_profiles: string[]; max_countersign_days: number };
}

/**
 * Validates a policy body sent to a check. A body with `v` is a full acceptance_policy body
 * (checked exactly as the ledger checks the entry's schema); a body without `v` is an inline
 * draft: { title, rules, probation }. Unknown fields are refused in both.
 */
export function acceptancePolicyError(body: unknown): string | null {
  if (typeof body === 'object' && body !== null && !Array.isArray(body) && 'v' in body) return validateBody('acceptance_policy', body);
  const e = inlinePolicy(body, 'policy');
  if (e) return e;
  // Same rule as the acceptance_policy entry: a probation tier may name only known profiles.
  for (const t of (body as AcceptancePolicy).probation?.allowed_profiles ?? []) if (!PROFILES[t]) return `unknown completion profile ${t}`;
  return null;
}

/** The published policy entry for (org, policy_id), at `version` or the latest. */
export function findPolicy(L: Ledger, org: string, policyId: string, version?: number): Entry | null {
  const xs = L.policies.get(`${org}/${policyId}`);
  if (!xs?.length) return null;
  return version === undefined ? xs[xs.length - 1] : xs.find((e) => e.body.version === version) ?? null;
}
/** Every published policy, latest version of each, ordered by org then policy_id (never by anything else). */
export function listPolicies(L: Ledger) {
  return [...L.policies.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, xs]) => {
    const e = xs[xs.length - 1];
    return { org: e.body.org, policy_id: e.body.policy_id, version: e.body.version, title: e.body.title, entry: e.entry_hash, at: e.body.at, versions: xs.length };
  });
}

export interface PolicyRow { job_type: string; criterion: string; required: number | string | boolean; actual: number | string | boolean | null; pass: boolean; note: string | null }
export interface PolicyMeta { published: boolean; entry?: string; example?: boolean }

const scopeName = (r: PolicyRule) => r.job_type ?? 'all job types';
const jobWord = (r: PolicyRule) => (r.job_type ? JOB_TYPE_NAMES[r.job_type] + ' ' : '');
const pctText = (x: number | null) => (x === null ? 'not rated' : `${x}%`);
/**
 * Policy rules compare EXACT fractions, never the rounded pct() shown as `actual`:
 * a minimum passes when 100·part ≥ bar·whole, a maximum when 100·part ≤ max·whole.
 */
export const meetsMinPct = (part: number, whole: number, bar: number) => 100 * part >= bar * whole;
export const meetsMaxPct = (part: number, whole: number, max: number) => 100 * part <= max * whole;
/** The exact share in tenths, rounded toward the side that fails the bar (down for a minimum, up for a maximum). */
const exactTenths = (part: number, whole: number, side: 'min' | 'max') => {
  const t = side === 'min' ? Math.floor((1000 * part) / whole) : Math.ceil((1000 * part) / whole);
  return `${Math.floor(t / 10)}.${t % 10}%`;
};
/** When rounding would flip the verdict: "89.5% shown as 90% does not meet a 90% bar". Else ''. */
const roundingNote = (part: number, whole: number, limit: number, side: 'min' | 'max') => {
  const shown = pct(part, whole);
  const exact = side === 'min' ? meetsMinPct(part, whole, limit) : meetsMaxPct(part, whole, limit);
  const rounded = side === 'min' ? shown >= limit : shown <= limit;
  if (exact === rounded) return '';
  return side === 'min' ? `; ${exactTenths(part, whole, 'min')} shown as ${shown}% does not meet a ${limit}% bar` : `; ${exactTenths(part, whole, 'max')} shown as ${shown}% is above a ${limit}% maximum`;
};

/** Window length in days for a rule: null = all time; undefined = not available (formula v1 has no windows). */
function ruleDays(L: Ledger, r: PolicyRule): number | null | undefined {
  if (r.completion_window === 'all') return null;
  const f = L.formula!;
  if (!isV2(f)) return undefined;
  return r.completion_window === '90d' ? f.window_long_days : f.window_short_days;
}
const windowName = (days: number | null) => (days === null ? 'all-time record' : `${days}-day window`);

/** Every figure a rule needs, for one agent, in the rule's scope. */
/**
 * One request's index: the agent's (or its lineage's) counted jobs, job rows and receipts are read
 * from the ledger once, and each distinct (scope, job type, window) is computed once, however
 * many rules repeat it.
 */
interface PolicyIndex { scopes: Map<string, { counted: Job[]; rows: Job[]; receipts: Receipt[] }>; figures: Map<string, Figures> }
const newIndex = (): PolicyIndex => ({ scopes: new Map(), figures: new Map() });
function scopeOf(L: Ledger, id: string, lineage: boolean, idx: PolicyIndex) {
  const k = lineage ? 'lineage' : 'key';
  let sc = idx.scopes.get(k);
  if (!sc) {
    // accept_successors: every criterion is judged on the lineage (this key and its predecessors),
    // never the key alone, so rotating a key cannot shed a record while keeping its age.
    const ids = new Set(lineage ? lineageOf(L, id) : [id]);
    sc = {
      counted: lineage ? lineageJobs(L, id) : agentJobs(L, id),
      rows: L.jobs().filter((j) => ids.has(j.agent) && j.production),
      receipts: L.receiptOrder.map((h) => L.receipts.get(h)!).filter((x) => ids.has(x.body.agent) && x.body.source === 'production'),
    };
    idx.scopes.set(k, sc);
  }
  return sc;
}
type Figures = ReturnType<typeof computeFigures>;
function figures(L: Ledger, id: string, r: PolicyRule, asOf: string, ten: Tenure, idx: PolicyIndex = newIndex()): Figures {
  const k = `${r.accept_successors}|${r.job_type}|${r.completion_window}`;
  let x = idx.figures.get(k);
  if (!x) { x = computeFigures(L, id, r, asOf, ten, idx); idx.figures.set(k, x); }
  return x;
}
function computeFigures(L: Ledger, id: string, r: PolicyRule, asOf: string, ten: Tenure, idx: PolicyIndex) {
  const f = L.formula!;
  const v2 = isV2(f);
  const sc = scopeOf(L, id, r.accept_successors, idx);
  const all = sc.counted.filter((j) => r.job_type === null || j.job_type === r.job_type);
  const days = ruleDays(L, r);
  const win = days === undefined ? null : inWindow(all, asOf, days);
  const wr = win ? rates(win, f.min_cohort) : null;
  // Disputes resolved against the agent, on its production jobs in scope whose outcome time is in the window.
  // Receipt disputes: opened by the source and corrected or removed, or opened by the agent and upheld.
  // Lapse disputes: only opened by the agent and upheld.
  // A flagged-source job (spec 12 §4 item 5.4) is left out: it counts neither for nor against the agent.
  const since = days ? minusDays(asOf, days) : null;
  const disputed = sc.rows.filter((j) => (r.job_type === null || j.job_type === r.job_type) && j.at !== null && (v2 || j.receipt) && (since === null || j.at > since) && !L.jobInFlaggedPeriod(j));
  let against = 0;
  for (const j of disputed)
    for (const h of j.receipt?.disputes ?? j.lapse?.disputes ?? []) {
      const d = L.disputes.get(h)!;
      if (d.status !== 'resolved' || !d.result) continue;
      const res = d.result.result;
      if (j.receipt ? (d.byRole !== 'agent' && (res === 'correct' || res === 'remove')) || (d.byRole === 'agent' && res === 'uphold')
        : d.byRole === 'agent' && res === 'uphold') against++; // a source excusing a lapse never counts against the agent
    }
  // Countersign reliability over production receipts in scope (all time), flagged-source receipts left out.
  const rs = sc.receipts.filter((x) => (r.job_type === null || x.body.job_type === r.job_type) && !L.receiptInFlaggedPeriod(x));
  const cs = rs.filter((x) => x.countersign).length, csl = rs.filter((x) => x.lapsed).length;
  return {
    all, days, win, wr, allRates: rates(all, f.min_cohort), against,
    upheld_pct: win && win.length >= f.min_cohort ? pct(against, win.length) : null,
    countersign: { signed: cs, lapsed: csl, pct: cs + csl >= f.min_cohort ? pct(cs, cs + csl) : null },
    traj: trajectory(L, all, asOf),
    age: r.accept_successors ? ten.lineage_age_days : ten.identity_age_days,
  };
}

function ruleRows(L: Ledger, id: string, r: PolicyRule, asOf: string, ten: Tenure, idx: PolicyIndex): PolicyRow[] {
  const f = L.formula!;
  const x = figures(L, id, r, asOf, ten, idx);
  const jt = scopeName(r);
  const rows: PolicyRow[] = [];
  const v2note = `the ${r.completion_window} window ${NEEDS_V2}`;
  if (r.min_jobs !== null) {
    const n = x.win ? x.win.length : null;
    rows.push({ job_type: jt, criterion: 'min_jobs', required: r.min_jobs, actual: n, pass: n !== null && n >= r.min_jobs, note: n === null ? v2note : `${n} started jobs on the ${windowName(x.days!)}` });
  }
  if (r.min_completion_pct !== null) {
    let actual: number | null = null, note: string, pass = false;
    if (!x.win) note = v2note;
    else {
      const n = x.win.length, c = x.wr!.completed;
      if (n >= f.min_cohort) actual = r.completion_basis === 'rate' ? x.wr!.completion_pct : completionRangePct(c, n)!.low;
      pass = actual !== null && (r.completion_basis === 'rate' ? meetsMinPct(c, n, r.min_completion_pct) : actual >= r.min_completion_pct);
      const figs = `${pctText(x.allRates.completion_pct)} all-time` + (x.days === null ? '' : `, ${pctText(x.wr!.completion_pct)} last ${x.days} days`) +
        (r.completion_basis === 'range_low' && actual !== null ? ` (low end of the 95% range: ${actual}%)` : '');
      note = actual === null
        ? `${figs} — not rated on the ${windowName(x.days!)}: fewer than ${f.min_cohort} started jobs`
        : `${figs} — ${pass ? 'passes' : 'does not pass'} on the ${windowName(x.days!)} this policy specifies` + (r.completion_basis === 'rate' ? roundingNote(c, n, r.min_completion_pct, 'min') : '');
    }
    rows.push({ job_type: jt, criterion: r.completion_basis === 'rate' ? 'min_completion_pct' : 'min_completion_pct (range_low)', required: r.min_completion_pct, actual, pass, note });
  }
  if (r.max_upheld_dispute_pct !== null) {
    const a = x.win ? x.upheld_pct : null;
    rows.push({ job_type: jt, criterion: 'max_upheld_dispute_pct', required: r.max_upheld_dispute_pct, actual: a, pass: a !== null && meetsMaxPct(x.against, x.win!.length, r.max_upheld_dispute_pct),
      note: !x.win ? v2note : a === null ? `not rated: fewer than ${f.min_cohort} started jobs on the ${windowName(x.days!)}` : `${x.against} disputes resolved against the agent, ${x.win.length} started jobs on the ${windowName(x.days!)}` + roundingNote(x.against, x.win.length, r.max_upheld_dispute_pct, 'max') });
  }
  if (r.max_lapsed_pct !== null) {
    const a = isV2(f) && x.wr ? x.wr.lapsed_abandoned_pct : null;
    rows.push({ job_type: jt, criterion: 'max_lapsed_pct', required: r.max_lapsed_pct, actual: a, pass: a !== null && meetsMaxPct(x.wr!.lapsed_abandoned, x.wr!.started, r.max_lapsed_pct),
      note: !isV2(f) ? `lapsed (abandoned) ${NEEDS_V2}` : a === null ? `not rated: fewer than ${f.min_cohort} started jobs on the ${windowName(x.days!)}` : `${x.wr!.lapsed_abandoned} lapsed (abandoned) of ${x.wr!.started} started on the ${windowName(x.days!)}` + roundingNote(x.wr!.lapsed_abandoned, x.wr!.started, r.max_lapsed_pct, 'max') });
  }
  if (r.trajectory !== 'any') {
    const t = x.traj;
    const a = t?.label ?? null;
    const pass = a !== null && (r.trajectory === 'improving' ? a === 'improving' : a === 'improving' || a === 'steady');
    rows.push({ job_type: jt, criterion: 'trajectory', required: r.trajectory, actual: a, pass,
      note: !t ? `trajectory ${NEEDS_V2}` : `last ${t.window_days} days ${pctText(t.recent.completion_pct)} over ${t.recent.jobs} jobs, earlier ${pctText(t.prior.completion_pct)} over ${t.prior.jobs} jobs` + (t.reason ? ` — ${t.reason}` : '') });
  }
  if (r.min_countersign_pct !== null) {
    const c = x.countersign;
    rows.push({ job_type: jt, criterion: 'min_countersign_pct', required: r.min_countersign_pct, actual: c.pct, pass: c.pct !== null && meetsMinPct(c.signed, c.signed + c.lapsed, r.min_countersign_pct),
      note: c.pct === null ? `not rated: fewer than ${f.min_cohort} production receipts countersigned or countersign lapsed` : `${c.signed} countersigned, ${c.lapsed} countersign lapsed (all time)` + roundingNote(c.signed, c.signed + c.lapsed, r.min_countersign_pct, 'min') });
  }
  if (r.min_identity_age_days !== null)
    rows.push({ job_type: jt, criterion: 'min_identity_age_days', required: r.min_identity_age_days, actual: x.age, pass: x.age >= r.min_identity_age_days,
      note: r.accept_successors ? `lineage age (${ten.lineage.length} linked identities)` : 'this identity\'s own age; successors not accepted' });
  if (r.accept_successors)
    rows.push({ job_type: jt, criterion: 'accept_successors', required: true, actual: true, pass: true, note: `tenure counted on the linked lineage: ${ten.lineage.length} identities, ${ten.lineage_age_days} days` });
  if (r.owner_linked)
    rows.push({ job_type: jt, criterion: 'owner_linked', required: true, actual: ten.owner_linked, pass: ten.owner_linked, note: ten.owner_linked ? `current member of ${ten.orgs.length} org(s)` : 'no current org membership' });
  return rows;
}

/** The `active identity` row: first in every tier, in the check and in gaps. */
function activeRow(L: Ledger, agentId: string): PolicyRow {
  const status = L.identities.get(agentId)!.status;
  return { job_type: 'all job types', criterion: 'active identity', required: true, actual: status === 'active', pass: status === 'active', note: `status: ${status}` };
}
/**
 * Checks an agent against an acceptance policy. `meta.published` with `meta.entry` names a
 * published policy entry; otherwise the result says `"published": false`. Null when the
 * agent is not enrolled.
 */
export function checkAgainstPolicy(L: Ledger, agentId: string, policy: AcceptancePolicy, asOf: string, meta: PolicyMeta = { published: false }) {
  if (!L.identities.has(agentId)) return null;
  const ten = tenure(L, agentId, agentJobs(L, agentId), asOf);
  // Always the first row of each tier: a retired or compromised key can never be admitted.
  // A linked successor is checked under its own key.
  const active = activeRow(L, agentId);
  const idx = newIndex();
  const full = [active, ...policy.rules.flatMap((r) => ruleRows(L, agentId, r, asOf, ten, idx))];
  const probation = policy.probation ? [active, ...policy.probation.rules.flatMap((r) => ruleRows(L, agentId, r, asOf, ten, idx))] : null;
  const verdict: 'full' | 'probation' | 'does_not_meet' = full.every((x) => x.pass) ? 'full' : probation && probation.every((x) => x.pass) ? 'probation' : 'does_not_meet';
  return {
    agent: agentId, as_of: asOf, formula_version: L.formula!.version,
    policy: {
      published: meta.published,
      ...(meta.published ? { org: policy.org, policy_id: policy.policy_id, version: policy.version, entry: meta.entry } : {}),
      title: policy.title,
      ...(meta.example ? { example: true } : {}),
    },
    verdict,
    full, probation,
    admits: verdict === 'full' ? { tier: 'full' as const } : verdict === 'probation' ? { tier: 'probation' as const, allowed_profiles: policy.probation!.allowed_profiles, max_countersign_days: policy.probation!.max_countersign_days } : null,
  };
}

// ---------------- templates ----------------

const rule = (r: Partial<PolicyRule>): PolicyRule => ({
  job_type: null, min_jobs: null, min_completion_pct: null, completion_window: 'all', completion_basis: 'rate',
  max_upheld_dispute_pct: null, max_lapsed_pct: null, trajectory: 'any', min_countersign_pct: null,
  min_identity_age_days: null, accept_successors: false, owner_linked: false, ...r,
});
/**
 * Three EXAMPLE inline policies. Their numbers are starting points to copy and adjust, not
 * recommendations measured on real work.
 */
export const POLICY_TEMPLATES: { id: string; example: true; note: string; policy: AcceptancePolicy }[] = [
  {
    id: 'standard-service-bar', example: true, note: 'EXAMPLE — copy and adjust',
    policy: { title: 'Standard service bar', probation: null, rules: [rule({ min_jobs: 20, min_completion_pct: 90, completion_window: '90d', max_upheld_dispute_pct: 5, max_lapsed_pct: 5, trajectory: 'not_declining', min_countersign_pct: 80, accept_successors: true })] },
  },
  {
    id: 'high-value-work-bar', example: true, note: 'EXAMPLE — copy and adjust',
    policy: { title: 'High-value work bar', probation: null, rules: [rule({ min_jobs: 100, min_completion_pct: 95, completion_basis: 'range_low', max_upheld_dispute_pct: 2, max_lapsed_pct: 2, trajectory: 'not_declining', min_countersign_pct: 90, min_identity_age_days: 180, accept_successors: true, owner_linked: true })] },
  },
  {
    id: 'new-agent-friendly-bar', example: true, note: 'EXAMPLE — copy and adjust',
    policy: {
      title: 'New-agent friendly bar',
      rules: [rule({ min_jobs: 20, min_completion_pct: 85, completion_window: '90d', max_lapsed_pct: 10, accept_successors: true })],
      probation: { rules: [rule({ owner_linked: true })], allowed_profiles: ['booking/v1', 'crm_update/v1', 'follow_up/v1'], max_countersign_days: 3 },
    },
  },
];

// ---------------- gaps ----------------

export interface GapRow {
  job_type: string; criterion: string; required: number | string | boolean | null; actual: number | string | boolean | null;
  missing: { amount: number; unit: 'jobs' | 'completed jobs' | 'jobs without a lapse' | 'days' } | null;
  /** Whether this criterion passes now, judged exactly as checkAgainstPolicy judges it. */
  pass: boolean;
  text: string;
  decay?: { window_days: number; expiring_30: number; days_until_below: number | null; hold_jobs: number };
}
/** Gap searches stop here: no k above it is ever stated. */
export const GAP_SEARCH_MAX = 10000;
/**
 * Smallest k in 0..10000 such that k more completed jobs make the rule pass, judged exactly as
 * the check judges it. Rate: 100·(c+k) ≥ bar·(n+k), i.e.
 * k = ceil((bar·n − 100·c) / (100 − bar)), and no k when bar = 100 and c < n. range_low: the
 * smallest k with completionRangePct(c+k, n+k).low ≥ bar. Null when no k ≤ 10000 works.
 */
export function completionGapK(c: number, n: number, bar: number, basis: 'rate' | 'range_low'): number | null {
  if (basis === 'rate') {
    const k = bar === 100 ? (c < n ? null : 0) : ceilDiv(bar * n - 100 * c, 100 - bar);
    return k !== null && k <= GAP_SEARCH_MAX ? k : null;
  }
  // The low end is floor(100·(base − root)/den) with base < den, so it is at most 99: a bar of 100 is never reached.
  if (bar >= 100) return null;
  for (let k = 0; k <= GAP_SEARCH_MAX; k++) if ((completionRangePct(c + k, n + k)?.low ?? -1) >= bar) return k;
  return null;
}
/**
 * Smallest k in 0..10000 with 100·l ≤ max·(n+k): k more jobs that do not lapse (abandoned).
 * k = ceil((100·l − max·n) / max); no k when max = 0 and l > 0. Null when no k ≤ 10000 works.
 */
export function lapseGapK(l: number, n: number, max: number): number | null {
  const k = max === 0 ? (l > 0 ? null : 0) : ceilDiv(100 * l - max * n, max);
  return k !== null && k <= GAP_SEARCH_MAX ? k : null;
}
/**
 * Days d in 1..D after which the window count (jobs with at > asOf − (D − d) days) first drops
 * below min with no new jobs, or null if it never does within D days. Sort once: the count
 * drops below min once the m = n − min + 1 oldest jobs have left, i.e. when the m-th oldest
 * timestamp t satisfies t ≤ asOf − (D − d) days, so d = max(1, ceil((t − asOf)/day + D)).
 */
export function daysUntilBelow(ats: string[], asOf: string, D: number, min: number): number | null {
  const n = ats.length;
  if (n < min) return 1;
  const sorted = [...ats].sort();
  const t = Date.parse(sorted[n - min]);
  const d = Math.max(1, Math.ceil((t - Date.parse(asOf) + D * 86_400_000) / 86_400_000));
  return d > D ? null : d;
}
/** ceil(a / b) for b > 0, and 0 when a ≤ 0. */
const ceilDiv = (a: number, b: number) => (a <= 0 ? 0 : Math.floor((a + b - 1) / b));

/** Facts about the jobs in a window that did not complete. No cause is ever guessed. */
function failureFacts(jobs: Job[], label: string): string | null {
  const bad = jobs.filter((j) => j.outcome !== 'completed');
  if (!bad.length) return null;
  const n = (o: string) => bad.filter((j) => j.outcome === o).length;
  const parts = [['partial', 'partial'], ['blocked', 'blocked'], ['lapsed', 'lapsed (abandoned)']].filter(([o]) => n(o) > 0).map(([o, w]) => `${n(o)} ${w}`);
  const per = new Map<string, number>();
  for (const j of bad) per.set(j.tool, (per.get(j.tool) ?? 0) + 1);
  const [tool, k] = [...per.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
  return `Not completed ${label}: ${parts.join(', ')}; ${k} of ${bad.length} on tool ${tool}.`;
}

/**
 * What an agent lacks against a policy (or, with no policy, against the rating thresholds),
 * in exact integer arithmetic. Facts only: no ranking and no advice.
 */
export function gaps(L: Ledger, agentId: string, asOf: string, policy?: AcceptancePolicy | null) {
  if (!L.identities.has(agentId)) return null;
  const f = L.formula!;
  const jobs = agentJobs(L, agentId);
  const ten = tenure(L, agentId, jobs, asOf);
  const rows: GapRow[] = [];
  const notes: string[] = [];

  if (!policy) {
    for (const j of JOB_TYPES) {
      const n = jobs.filter((x) => x.job_type === j).length;
      if (n === 0) continue;
      const w = JOB_TYPE_NAMES[j];
      if (n < f.min_cohort) rows.push({ job_type: j, criterion: 'rated', required: f.min_cohort, actual: n, missing: { amount: f.min_cohort - n, unit: 'jobs' }, pass: false, text: `${f.min_cohort - n} more ${w} jobs to be rated (the ${f.min_cohort}-job minimum cohort).` });
      if (n < f.early_below) rows.push({ job_type: j, criterion: 'established', required: f.early_below, actual: n, missing: { amount: f.early_below - n, unit: 'jobs' }, pass: false, text: `${f.early_below - n} more ${w} jobs to be established (${f.early_below} jobs).` });
    }
    const fact = failureFacts(jobs, 'in the whole record');
    if (fact) notes.push(fact);
    return { agent: agentId, as_of: asOf, formula_version: f.version, policy: null, rows, probation: null, notes };
  }

  const seen = new Set<string>();
  const idx = newIndex();
  // Each tier is measured on its own rows; the active identity row comes first.
  const tier = (rules: PolicyRule[]): GapRow[] => {
    const st = activeRow(L, agentId);
    const rows: GapRow[] = [{ job_type: st.job_type, criterion: st.criterion, required: true, actual: st.actual, missing: null, pass: st.pass,
      text: st.pass ? 'The identity is active.' : `The identity is ${st.note!.slice(8)}; only an active identity can be admitted.` }];
    for (const r of rules) {
      const x = figures(L, agentId, r, asOf, ten, idx);
      // pass on every row is the check's own verdict for that criterion.
      const verdict = new Map(ruleRows(L, agentId, r, asOf, ten, idx).map((y) => [y.criterion, y.pass]));
      const passOf = (c: string) => verdict.get(c) ?? false;
      const jt = scopeName(r), jw = jobWord(r);
      const where = x.days === undefined ? null : x.days === null ? 'on the all-time record' : `on the ${x.days}-day window`;
      const needV2 = (criterion: string, required: number | string) => rows.push({ job_type: jt, criterion, required, actual: null, missing: null, pass: false, text: `The policy's ${r.completion_window} window ${NEEDS_V2}.` });

      if (r.min_jobs !== null) {
        if (!x.win) needV2('min_jobs', r.min_jobs);
        else {
          const n = x.win.length, m = r.min_jobs - n;
          rows.push({ job_type: jt, criterion: 'min_jobs', required: r.min_jobs, actual: n, missing: m > 0 ? { amount: m, unit: 'jobs' } : null, pass: passOf('min_jobs'),
            text: m > 0 ? `${m} more ${jw}jobs to reach the policy's ${r.min_jobs}-job minimum${x.days === null ? '' : ` (${x.days}-day window)`}.` : `Meets the policy's ${r.min_jobs}-job minimum ${where}: ${n} ${jw}jobs.` });
          // Window decay: how the window count moves with no new jobs.
          if (x.days !== null && n >= r.min_jobs) {
            const D = x.days!;
            const expiring = x.win.filter((j) => j.at! <= minusDays(asOf, D - 30)).length;
            const below = daysUntilBelow(x.win.map((j) => j.at!), asOf, D, r.min_jobs);
            const hold = Math.max(0, r.min_jobs - (n - expiring));
            const head = `${r.job_type ? JOB_TYPE_NAMES[r.job_type] : 'All job types'} ${D}-day window`;
            rows.push({ job_type: jt, criterion: 'window_decay', required: r.min_jobs, actual: n, missing: hold > 0 ? { amount: hold, unit: 'jobs' } : null, pass: true,
              decay: { window_days: D, expiring_30: expiring, days_until_below: below, hold_jobs: hold },
              text: below === null
                ? `${head} stays at or above ${r.min_jobs} jobs for the next ${D} days with no new jobs.`
                : `${head} falls below ${r.min_jobs} jobs in ${below} days with no new jobs` + (hold > 0 ? `; ${hold} more jobs in the next 30 days hold it.` : '.') });
          }
        }
      }
      if (r.min_completion_pct !== null) {
        const bar = r.min_completion_pct;
        const crit = r.completion_basis === 'rate' ? 'min_completion_pct' : 'min_completion_pct (range_low)';
        if (!x.win) needV2(crit, bar);
        else {
          const n = x.win.length, c = x.wr!.completed;
          if (n < f.min_cohort) {
            // Rate gaps are given only on a rated window; the job count comes first.
            rows.push({ job_type: jt, criterion: crit, required: bar, actual: null, missing: { amount: f.min_cohort - n, unit: 'jobs' }, pass: false, text: `Not rated ${where}: ${n} of ${f.min_cohort} started ${jw}jobs. The job count comes first.` });
          } else {
            const actual = r.completion_basis === 'rate' ? x.wr!.completion_pct! : completionRangePct(c, n)!.low;
            const met = r.completion_basis === 'rate' ? meetsMinPct(c, n, bar) : actual >= bar;
            const k = met ? 0 : completionGapK(c, n, bar, r.completion_basis);
            const what = r.completion_basis === 'rate' ? `reach the policy's ${bar}% completion bar` : `lift the low end of the 95% range to the policy's ${bar}% bar`;
            rows.push({ job_type: jt, criterion: crit, required: bar, actual, missing: k ? { amount: k, unit: 'completed jobs' } : null, pass: passOf(crit),
              text: k === 0 ? `Meets the policy's ${bar}% completion bar ${where}: ${actual}%.`
                : k === null && r.completion_basis === 'range_low' && bar >= 100 ? `The low end of the 95% range is always below 100%: this bar cannot be reached on the range basis.`
                : k === null ? `No run of up to ${fmtInt(GAP_SEARCH_MAX)} completed jobs would ${what} ${where}; the window must roll past the jobs that did not complete.`
                : `${k} more completed ${jw}jobs in a row ${what} ${where}.` });
          }
        }
      }
      if (r.max_lapsed_pct !== null) {
        const max = r.max_lapsed_pct;
        if (!isV2(f) || !x.win) rows.push({ job_type: jt, criterion: 'max_lapsed_pct', required: max, actual: null, missing: null, pass: false, text: `Lapsed (abandoned) ${NEEDS_V2}.` });
        else {
          const n = x.win.length, l = x.wr!.lapsed_abandoned;
          const actual = x.wr!.lapsed_abandoned_pct;
          if (actual === null) rows.push({ job_type: jt, criterion: 'max_lapsed_pct', required: max, actual, missing: { amount: f.min_cohort - n, unit: 'jobs' }, pass: false, text: `Not rated ${where}: ${n} of ${f.min_cohort} started ${jw}jobs. The job count comes first.` });
          else {
            const k = meetsMaxPct(l, n, max) ? 0 : lapseGapK(l, n, max);
            rows.push({ job_type: jt, criterion: 'max_lapsed_pct', required: max, actual, missing: k ? { amount: k, unit: 'jobs without a lapse' } : null, pass: passOf('max_lapsed_pct'),
              text: k === 0 ? `Within the policy's ${max}% lapsed (abandoned) maximum ${where}: ${actual}%.`
                : k === null ? `No run of up to ${fmtInt(GAP_SEARCH_MAX)} more jobs brings lapsed (abandoned) to ${max}% ${where}; the window must roll past the lapsed (abandoned) jobs.`
                : `${k} more ${jw}jobs that do not lapse (abandoned) bring lapsed (abandoned) to the policy's ${max}% maximum ${where}.` });
          }
        }
      }
      if (r.min_identity_age_days !== null) {
        const m = r.min_identity_age_days - x.age;
        rows.push({ job_type: jt, criterion: 'min_identity_age_days', required: r.min_identity_age_days, actual: x.age, missing: m > 0 ? { amount: m, unit: 'days' } : null, pass: passOf('min_identity_age_days'),
          text: m > 0 ? `${m} more days to reach the policy's ${r.min_identity_age_days}-day ${r.accept_successors ? 'lineage' : 'identity'} age.` : `Meets the policy's ${r.min_identity_age_days}-day ${r.accept_successors ? 'lineage' : 'identity'} age: ${x.age} days.` });
      }
      if (r.max_upheld_dispute_pct !== null)
        rows.push({ job_type: jt, criterion: 'max_upheld_dispute_pct', required: r.max_upheld_dispute_pct, actual: x.win ? x.upheld_pct : null, missing: null, pass: passOf('max_upheld_dispute_pct'),
          text: !x.win ? `The policy's ${r.completion_window} window ${NEEDS_V2}.` : `${x.against} disputes resolved against the agent, ${x.win.length} started ${jw}jobs ${where}; the policy's maximum is ${r.max_upheld_dispute_pct}%.` });
      if (r.min_countersign_pct !== null)
        rows.push({ job_type: jt, criterion: 'min_countersign_pct', required: r.min_countersign_pct, actual: x.countersign.pct, missing: null, pass: passOf('min_countersign_pct'),
          text: `${x.countersign.signed} countersigned, ${x.countersign.lapsed} countersign lapsed (${pctText(x.countersign.pct)}); the policy's minimum is ${r.min_countersign_pct}%.` });
      if (r.trajectory !== 'any')
        rows.push({ job_type: jt, criterion: 'trajectory', required: r.trajectory, actual: x.traj?.label ?? null, missing: null, pass: passOf('trajectory'),
          text: !x.traj ? `Trajectory ${NEEDS_V2}.` : `Trajectory: ${x.traj.label ?? x.traj.reason}; the policy requires ${r.trajectory.replace('_', ' ')}.` });
      if (r.owner_linked)
        rows.push({ job_type: jt, criterion: 'owner_linked', required: true, actual: ten.owner_linked, missing: null, pass: ten.owner_linked,
          text: ten.owner_linked ? `Current member of ${ten.orgs.length} org(s).` : 'No current org membership is recorded; the policy requires one.' });

      const key = `${jt}|${r.completion_window}|${r.accept_successors}`;
      if (x.win && !seen.has(key)) {
        seen.add(key);
        const fact = failureFacts(x.win, `${r.job_type ? `(${JOB_TYPE_NAMES[r.job_type]}) ` : ''}${x.days === null ? 'in the whole record' : `in the last ${x.days} days`}`);
        if (fact) notes.push(fact);
      }
    }
    return rows;
  };
  const full = tier(policy.rules);
  const probation = policy.probation ? tier(policy.probation.rules) : null;
  return { agent: agentId, as_of: asOf, formula_version: f.version, policy: policy.title, rows: full, probation, notes };
}
