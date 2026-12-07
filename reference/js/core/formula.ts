// The public, versioned scoring formula. All arithmetic is integer (BigInt where
// products can grow), so any implementation in any language gets the same number.
import { FORMULA_JOB_TYPES, type Basis, type JobOutcome, type JobType, type Outcome } from './schema.ts';

export interface Formula {
  v: 1 | 2 | 3;
  version: number;
  status: 'draft' | 'approved';
  effective_at: string;
  /** v2 adds `lapsed`; a v1 formula has no lapsed outcome at all. */
  outcome_milli: Record<Outcome, number> & { lapsed?: number };
  outcome_weight_milli: number;
  rating_weight_milli: number;
  decay_unit_days: number;
  decay_table_ppm: number[];
  min_cohort: number;
  early_below: number;
  difficulty_tier: Partial<Record<JobType, number>>;
  tier_weight_tenths: { t1: number; t2: number; t3: number };
  reviewer_min_jobs: number;
  reviewer_full_weight_jobs: number;
  panel_size: number;
  recall_min_jobs: number;
  recall_score_drop_tenths: number;
  recall_completion_drop_pct: number;
  earnings_min_paid_jobs: number;
  earnings_min_businesses: number;
  // ---- formula v2 only (absent from a v1 body) ----
  /** Long window (days) for windowed rates and the trajectory's recent period. */
  window_long_days?: number;
  /** Short window (days) for windowed rates. */
  window_short_days?: number;
  /** Jobs needed in each period before a trajectory label is given. */
  trajectory_min_jobs?: number;
  /** Change in completion points that counts as improving or declining. */
  trajectory_delta_pct?: number;
  /** Weight of a ring job (reciprocal counterparty) in averages, in millionths. */
  ring_weight_ppm?: number;
  // ---- formula v3 only ----
  /** Weight of a job in score averages by its completion basis, in millionths. */
  basis_weight_ppm?: Record<Basis, number>;
  /** The credibility function's parameters (spec 04 §12). */
  credibility?: { prior: number; floor_ppm: number; window: 'all' | 'long' | 'short' };
  /** Days after a job's outcome within which a payment counts as on time (client records). */
  payment_on_time_days?: number;
}

/** A formula with every v2 parameter present. */
export type FormulaV2 = Formula & { v: 2; outcome_milli: Record<JobOutcome, number>; window_long_days: number; window_short_days: number; trajectory_min_jobs: number; trajectory_delta_pct: number; ring_weight_ppm: number };
/** True when the formula carries the v2 parameters (lapses, windows, trajectory, ring discount). v3 carries them too. */
export const isV2 = (f: Formula | null | undefined): f is FormulaV2 => !!f && f.v >= 2;
/** A formula with every v3 parameter present. */
export type FormulaV3 = Omit<FormulaV2, 'v'> & { v: 3; basis_weight_ppm: Record<Basis, number>; credibility: { prior: number; floor_ppm: number; window: 'all' | 'long' | 'short' }; payment_on_time_days: number };
/** True when the formula carries the v3 parameters (basis weights, credibility, claim effect). */
export const isV3 = (f: Formula | null | undefined): f is FormulaV3 => !!f && f.v >= 3;

/** Formula v1 — starting parameters proposed in the build plan, not measured findings. */
export function formulaV1(effectiveAt: string): Formula {
  // Half-life 180 days in 30-day steps: ppm = round(1e6 * 0.5^(m/6)), m = 0..60, published as a table
  // so recomputation never depends on a floating-point pow().
  const table = Array.from({ length: 61 }, (_, m) => Math.round(1e6 * Math.pow(0.5, m / 6)));
  return {
    v: 1, version: 1, status: 'draft', effective_at: effectiveAt,
    outcome_milli: { completed: 1000, partial: 500, blocked: 0 },
    outcome_weight_milli: 700, rating_weight_milli: 300,
    decay_unit_days: 30, decay_table_ppm: table,
    min_cohort: 20, early_below: 100,
    difficulty_tier: Object.fromEntries(FORMULA_JOB_TYPES.map((j) => [j, ({ booking: 2, voice_setup: 2, contract: 3, payment: 3 } as Record<string, number>)[j] ?? 1])) as Partial<Record<JobType, number>>,
    tier_weight_tenths: { t1: 10, t2: 15, t3: 20 },
    reviewer_min_jobs: 100, reviewer_full_weight_jobs: 500, panel_size: 3,
    recall_min_jobs: 10, recall_score_drop_tenths: 10, recall_completion_drop_pct: 20,
    earnings_min_paid_jobs: 20, earnings_min_businesses: 5,
  };
}

/**
 * Formula v2 — v1's parameters plus the lapsed (abandoned) outcome, windows, trajectory and
 * the ring discount. Starting parameters, not measured findings. formulaV1 is unchanged.
 */
export function formulaV2(effectiveAt: string): FormulaV2 {
  const v1 = formulaV1(effectiveAt);
  return {
    ...v1, v: 2, version: 2,
    outcome_milli: { ...v1.outcome_milli, lapsed: 0 },
    window_long_days: 90, window_short_days: 30,
    trajectory_min_jobs: 20, trajectory_delta_pct: 5,
    ring_weight_ppm: 250_000,
  } as FormulaV2;
}

/**
 * Formula v3 — every v2 parameter plus completion-basis weights, the credibility function and
 * the payment window. Starting parameters, not measured findings. Defined here as a body
 * version only: no ledger switches to it in this build.
 */
export function formulaV3(effectiveAt: string): FormulaV3 {
  const v2 = formulaV2(effectiveAt);
  return {
    ...v2, v: 3, version: 3,
    basis_weight_ppm: { measured: 1_000_000, deliverable: 1_000_000, attested: 500_000 },
    credibility: { prior: 1, floor_ppm: 200_000, window: 'all' },
    payment_on_time_days: 30,
  };
}

/**
 * Credibility of a party in millionths (spec 04 §12.1): its resolved claims, `upheld` (U) and
 * `notUpheld` (N), smoothed by a NEUTRAL prior of `prior` claims on each side, never below the floor:
 *   c_ppm = max(floor_ppm, floor((U + prior) · 1,000,000 / (U + N + 2·prior)))
 * With no resolved claims (and prior 1) it is 500,000: a claimant with no history weighs half,
 * not as much as a panel's upheld result. Open claims count in neither U nor N.
 */
export function credibilityPpm(upheld: number, notUpheld: number, c: { prior: number; floor_ppm: number }): number {
  const v = Number((BigInt(upheld + c.prior) * 1_000_000n) / BigInt(upheld + notUpheld + 2 * c.prior));
  return Math.max(c.floor_ppm, v);
}

/** A job's score weight under v3: its weight (ring discount) times its basis weight, in millionths, floored. */
export const basisWeighted = (weightPpm: number, basisPpm: number) => Number((BigInt(weightPpm) * BigInt(basisPpm)) / 1_000_000n);

/**
 * One job in a score average. `finished_at` is the outcome time (a receipt's finished_at,
 * or a lapse's `at`). `weight_ppm` (default 1,000,000) multiplies the decay weight; formula
 * v2 gives ring jobs ring_weight_ppm. Scaling every weight by the same factor leaves the
 * score unchanged, so a list with no weights scores exactly as formula v1 always has.
 */
export interface Scorable {
  outcome: JobOutcome; ratings: { usefulness: number; ease: number; reliability: number } | null; finished_at: string; weight_ppm?: number;
  /**
   * Formula v3 claim effect, in millionths (0 or absent = none): the job's quality q becomes
   * round((q·(1e6 − w) + q_claim·w) / 1e6), q_claim = the quality of a blocked outcome with no ratings.
   */
  claim_w_ppm?: number;
}

const DAY = 86_400_000;

/** Round-half-up of a/b for non-negative BigInts. */
const divRound = (a: bigint, b: bigint) => (2n * a + b) / (2n * b);

export function decayWeight(f: Formula, finishedAt: string, asOf: string): bigint {
  const age = Math.max(0, Math.floor((Date.parse(asOf) - Date.parse(finishedAt)) / DAY));
  const idx = Math.min(Math.floor(age / f.decay_unit_days), f.decay_table_ppm.length - 1);
  return BigInt(f.decay_table_ppm[idx]);
}

/** Entry quality in millionths: 0.7 × outcome + 0.3 × rating (outcome alone without ratings). */
export function qualityMicro(f: Formula, s: Scorable): bigint {
  const m = f.outcome_milli[s.outcome as Outcome];
  if (m === undefined) throw new Error(`formula v${f.version} has no value for outcome ${s.outcome}`);
  const o = BigInt(m);
  if (!s.ratings) return 1000n * o;
  const sum = BigInt(s.ratings.usefulness + s.ratings.ease + s.ratings.reliability);
  const ratingMilli = divRound(sum * 1000n, 15n);
  return BigInt(f.outcome_weight_milli) * o + BigInt(f.rating_weight_milli) * ratingMilli;
}

/** Quality after the v3 claim effect (spec 04 §12.3). Without a claim weight it is qualityMicro. */
export function claimAdjusted(f: Formula, s: Scorable): bigint {
  const q = qualityMicro(f, s);
  const w = BigInt(s.claim_w_ppm ?? 0);
  if (w === 0n) return q;
  const qc = qualityMicro(f, { outcome: 'blocked', ratings: null, finished_at: s.finished_at });
  return divRound(q * (1_000_000n - w) + qc * w, 1_000_000n);
}

/** Score in tenths (0..50): 5 × Σ(w·q) / Σw, rounded half up to one decimal. */
export function scoreTenths(f: Formula, items: Scorable[], asOf: string): number | null {
  let num = 0n, den = 0n;
  for (const s of items) {
    const w = decayWeight(f, s.finished_at, asOf) * BigInt(s.weight_ppm ?? 1_000_000);
    num += w * claimAdjusted(f, s);
    den += w;
  }
  if (den === 0n) return null;
  return Number(divRound(50n * num, den * 1_000_000n));
}

export const pct = (part: number, whole: number) => (whole === 0 ? 0 : Number(divRound(BigInt(part) * 100n, BigInt(whole))));
export const avgInt = (sum: number, n: number) => (n === 0 ? null : Number(divRound(BigInt(sum), BigInt(n))));
export const avgTenths = (sum: number, n: number) => (n === 0 ? null : Number(divRound(BigInt(sum) * 10n, BigInt(n))));

/** Integer square root, rounded up (ceil(√x)) for non-negative BigInts. */
export function isqrtCeil(x: bigint): bigint {
  if (x < 2n) return x;
  let r = BigInt(Math.floor(Math.sqrt(Number(x))));
  while (r * r > x) r--;
  while ((r + 1n) * (r + 1n) <= x) r++;
  return r * r === x ? r : r + 1n;
}

/**
 * 95% Wilson interval for k completed out of n, in whole percent, rounded OUTWARD
 * (low floored, high ceiled, √ rounded up), so the range can only overstate doubt.
 * z = 1.96 exactly (z² = 38416/10000); all arithmetic is integer:
 *   bound = (20000·k·n + 38416·n ∓ 196·⌈√(A·n)⌉) / (n·(20000·n + 76832)),  A = 38416·n + 40000·k·(n−k)
 */
export function completionRangePct(k: number, n: number): { low: number; high: number } | null {
  if (n <= 0 || k < 0 || k > n) return null;
  const K = BigInt(k), N = BigInt(n);
  const A = 38416n * N + 40000n * K * (N - K);
  const root = 196n * isqrtCeil(A * N);
  const base = 20000n * K * N + 38416n * N;
  const den = N * (20000n * N + 76832n);
  const lowNum = base - root;
  const low = lowNum <= 0n ? 0n : (100n * lowNum) / den;
  const high = (100n * (base + root) + den - 1n) / den;
  return { low: Number(low), high: Number(high > 100n ? 100n : high) };
}

export function tierWeightTenths(f: Formula, job: JobType): number {
  const t = f.difficulty_tier[job] ?? 1; // a job type newer than the formula body reads tier 1
  return t === 3 ? f.tier_weight_tenths.t3 : t === 2 ? f.tier_weight_tenths.t2 : f.tier_weight_tenths.t1;
}

export const fmtTenths = (t: number | null) => (t === null ? null : (t / 10).toFixed(1));
