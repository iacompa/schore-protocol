// Entry rules a business can attach to "proof before the job" (POST /v1/verify).
// Pure function of the agent's public record, so the answer is the same anywhere.
// Completion is judged on the LOW end of the 95% range, never on the point estimate:
// a short record cannot pass a bar its evidence does not support.
import { completionRangePct } from './formula.ts';
import { JOB_TYPES, type JobType } from './schema.ts';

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
