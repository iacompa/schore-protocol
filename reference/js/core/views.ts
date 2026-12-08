// Public projections. Every public number (feed, check call, badge, page) comes
// from these functions, so the surfaces cannot disagree with one another.
//
// Every completion rate goes through one function, rates(), over the normalized job rows
// of Ledger.jobs(). Under formula v1 those rows are exactly the counted receipts, so every
// v1 number is what it always was. Under formula v2 a job counts from the moment its terms
// are signed: completion = completed ÷ started, and a lapsed (abandoned) job is an outcome.
import { keyIdFromPub } from './crypto.ts';
import { avgInt, avgTenths, basisWeighted, completionRangePct, credibilityPpm, fmtTenths, isV2, isV3, pct, scoreTenths, tierWeightTenths, type Formula, type FormulaV2, type Scorable } from './formula.ts';
import { JOB_TYPES, SPOT_AUDIT, type JobOutcome, type JobType } from './schema.ts';
import { auditDeadline, spotAuditSelected, claimDeadline, startOf, verifiedHirers, verifiedParties, type Chain, type Dispute, type Identity, type Job, type Ledger, type Receipt } from './state.ts';

export const asOfDay = (d = new Date()) => d.toISOString().slice(0, 10) + 'T00:00:00Z';

const DAY_MS = 86_400_000;
/** asOf minus d days, in the ledger's timestamp form (YYYY-MM-DDTHH:MM:SSZ), so it compares as a string. */
export const minusDays = (asOf: string, d: number) => new Date(Date.parse(asOf) - d * DAY_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');
/** Stated where a v2-only figure is null under formula v1. */
export const NEEDS_V2 = 'needs formula v2';
/** Protocol constant (spec 05): an identity whose lineage is younger than this is labeled new. A display label only. */
export const NEW_IDENTITY_DAYS = 90;
/** Comma thousands, by hand so no runtime locale data is involved: 12000 -> "12,000". */
export const fmtInt = (n: number): string => {
  const s = String(Math.abs(Math.trunc(n)));
  let out = '';
  for (let i = 0; i < s.length; i++) out += (i > 0 && (s.length - i) % 3 === 0 ? ',' : '') + s[i];
  return (n < 0 ? '-' : '') + out;
};

// ---------------- jobs and rates ----------------

/**
 * Jobs that enter public numbers: terminal rows of Ledger.jobs(). Under formula v1 only
 * rows backed by a receipt (a v1 formula has no lapsed outcome), which makes them exactly
 * the counted receipts. Production or test is left to the caller.
 */
export function countedJobs(L: Ledger, filter?: (j: Job) => boolean): Job[] {
  const v2 = isV2(L.formula);
  return L.jobs().filter((j) => j.state === 'terminal' && (v2 || !!j.receipt) && (!filter || filter(j)));
}
const prodJobs = (L: Ledger, extra: (j: Job) => boolean) => countedJobs(L, (j) => j.production && extra(j));
/** The receipts behind job rows (averages use receipts only: never lapses or corrected lapses). */
const receiptsOf = (jobs: Job[]) => jobs.filter((j) => j.receipt).map((j) => j.receipt!);

export interface Rates {
  started: number; completed: number; partial: number; blocked: number; lapsed_abandoned: number;
  /** completed ÷ started, whole percent; null below the cohort. */
  completion_pct: number | null;
  /** lapsed (abandoned) ÷ started; null below the cohort. */
  lapsed_abandoned_pct: number | null;
  /** (started − completed) ÷ started; null below the cohort. */
  not_completed_pct: number | null;
}
/**
 * THE completion-rate function. `jobs` are terminal jobs in one scope (the caller filters);
 * started = their count. Rates are null below `minCohort` started (honest small numbers);
 * the counts are always given. pct() rounds half up.
 */
export function rates(jobs: { outcome: JobOutcome | null }[], minCohort: number): Rates {
  let completed = 0, partial = 0, blocked = 0, lapsed = 0;
  for (const j of jobs) {
    if (j.outcome === 'completed') completed++;
    else if (j.outcome === 'partial') partial++;
    else if (j.outcome === 'blocked') blocked++;
    else if (j.outcome === 'lapsed') lapsed++;
  }
  const n = jobs.length, ok = n > 0 && n >= minCohort;
  return {
    started: n, completed, partial, blocked, lapsed_abandoned: lapsed,
    completion_pct: ok ? pct(completed, n) : null,
    lapsed_abandoned_pct: ok ? pct(lapsed, n) : null,
    not_completed_pct: ok ? pct(n - completed, n) : null,
  };
}
const receiptRows = (L: Ledger, rs: Receipt[]) => rs.map((r) => ({ outcome: L.outcome(r) as JobOutcome }));

// ---------------- the ring discount ----------------

const ringCache = new WeakMap<Ledger, { head: string; pairs: Set<string>; root: (id: string) => string }>();
/**
 * Ring (exact). A terminal job of agent X with counterparty C is a ring job when C === X, or
 * when C is an enrolled identity and at least one terminal production job of agent C has counterparty X.
 * Reciprocity is checked over all time, as of the ledger's current state.
 */
export function isRingJob(L: Ledger, j: Pick<Job, 'agent' | 'counterparty'>): boolean {
  const c = j.counterparty;
  if (c === null) return false;
  if (c === j.agent) return true;
  if (!L.identities.has(c)) return false;
  let cache = ringCache.get(L);
  if (!cache || cache.head !== L.head.hash) {
    // Reciprocity is tested between lineages: every key maps to the first key of its predecessor
    // chain, so rotating a key between the two legs of a ring does not hide it. (Rings of three or
    // more parties are out of scope.)
    const roots = new Map<string, string>();
    const root = (id: string) => { let r = roots.get(id); if (r === undefined) { r = L.identities.has(id) ? lineageOf(L, id)[0] : id; roots.set(id, r); } return r; };
    const pairs = new Set<string>();
    for (const x of L.jobs()) if (x.state === 'terminal' && x.production && x.counterparty !== null) pairs.add(`${root(x.agent)}>${root(x.counterparty)}`);
    cache = { head: L.head.hash, pairs, root };
    ringCache.set(L, cache);
  }
  const ra = cache.root(j.agent), rc = cache.root(c);
  return ra === rc || cache.pairs.has(`${rc}>${ra}`);
}
/** A job's weight in averages, in millionths: ring_weight_ppm for a ring job under v2, else 1,000,000. */
export const jobWeightPpm = (L: Ledger, j: Job): number => (isV2(L.formula) && isRingJob(L, j) ? L.formula.ring_weight_ppm : 1_000_000);

/**
 * A job in a score average. Formula v3 adds two things, both computed at as_of and neither
 * touching an entry: the basis weight multiplies the job's weight (ring discount included), and
 * an agent-targeted claim on the job pulls its quality toward a blocked outcome (spec 04 §12).
 */
const scorable = (L: Ledger, j: Job, asOf: string): Scorable => {
  const f = L.formula!;
  if (!isV3(f)) return { outcome: j.outcome!, ratings: j.receipt?.countersign?.ratings ?? null, finished_at: j.at!, weight_ppm: jobWeightPpm(L, j) };
  return { outcome: j.outcome!, ratings: j.receipt?.countersign?.ratings ?? null, finished_at: j.at!, weight_ppm: basisWeighted(jobWeightPpm(L, j), f.basis_weight_ppm[j.basis]), claim_w_ppm: jobClaimWeightPpm(L, j, asOf) };
};
const score = (L: Ledger, jobs: Job[], asOf: string) => fmtTenths(scoreTenths(L.formula!, jobs.map((j) => scorable(L, j, asOf)), asOf));

// ---------------- claims and credibility (formula v3, spec 04 §12, spec 06 §7) ----------------

const resolvedAt = (L: Ledger, entryHash: string) => L.byHash.get(entryHash)!.body.at as string;
/**
 * A dispute's result as of `asOf`, from entries dated at or before it only: round 2's result if it
 * is resolved by then; open if it was appealed by then (06 §5 item 2); else round 1's result if
 * resolved by then; else open (null).
 */
export function disputeResultAsOf(L: Ledger, d: Dispute, asOf: string): { result: string; hash: string } | null {
  const by = (round: number) => d.history.find((x) => x.round === round && resolvedAt(L, x.hash) <= asOf);
  const r2 = by(2);
  if (r2) return r2;
  if (d.appealAt !== undefined && d.appealAt <= asOf) return null;
  return by(1) ?? null;
}
/**
 * A claim's result as of `asOf` (spec 06 §7 items 4-5): a panel's result if recorded by then (always
 * before the deadline); otherwise, from its 30-day deadline on, closed unresolved, whether or not the
 * operator has appended `claim_expired` yet; otherwise open (null).
 */
export function claimResultAsOf(c: { at: string; resolved?: { result: string; at: string } }, asOf: string): { result: string; at: string } | null {
  if (c.resolved && c.resolved.result !== 'unresolved' && c.resolved.at <= asOf) return c.resolved;
  const dl = claimDeadline(c);
  return dl <= asOf ? { result: 'unresolved', at: dl } : null;
}
/**
 * A party's resolved claims as of `asOf`: claim_filed entries it filed (upheld / not upheld by a
 * panel) plus disputes it opened (a dispute result `uphold` means the claim was NOT upheld;
 * `correct` or `remove` means it was). Open items count in neither. `days` null = all time;
 * otherwise only resolutions in (asOf − days, asOf].
 */
export function claimRecord(L: Ledger, party: string, asOf: string, days: number | null = null): { upheld: number; not_upheld: number } {
  const lo = days === null ? null : minusDays(asOf, days);
  const inside = (t: string) => t <= asOf && (lo === null || t > lo);
  let upheld = 0, not = 0;
  for (const h of L.claimOrder) {
    const c = L.claims.get(h)!;
    if (c.by !== party) continue;
    // A claim closed unresolved at its deadline counts in neither (spec 06 §7 item 5).
    const res = claimResultAsOf(c, asOf);
    if (!res || res.result === 'unresolved' || !inside(res.at)) continue;
    if (res.result === 'upheld') upheld++; else not++;
  }
  for (const d of L.disputes.values()) {
    if (d.by !== party) continue;
    const r = disputeResultAsOf(L, d, asOf);
    if (!r || !inside(resolvedAt(L, r.hash))) continue;
    if (r.result === 'uphold') not++; else upheld++;
  }
  return { upheld, not_upheld: not };
}
/** Credibility of a party at asOf, in millionths, under formula v3; null under v1 and v2. */
export function credibility(L: Ledger, party: string, asOf: string): number | null {
  const f = L.formula!;
  if (!isV3(f)) return null;
  const days = f.credibility.window === 'all' ? null : f.credibility.window === 'long' ? f.window_long_days : f.window_short_days;
  const r = claimRecord(L, party, asOf, days);
  return credibilityPpm(r.upheld, r.not_upheld, f.credibility);
}
/** The weight of one claim at asOf: upheld 1,000,000; not upheld or closed unresolved 0; open = the claimant's credibility (never below the floor). */
export function claimWeightPpm(L: Ledger, c: { by: string; at: string; resolved?: { result: string; at: string } }, asOf: string): number {
  const res = claimResultAsOf(c, asOf);
  if (res) return res.result === 'upheld' ? 1_000_000 : 0;
  return credibility(L, c.by, asOf) ?? 0;
}
/** Formula v3: the largest weight among agent-targeted claims filed (by asOf) on this job's receipt against its worker. */
export function jobClaimWeightPpm(L: Ledger, j: Job, asOf: string): number {
  if (!j.receipt || !isV3(L.formula)) return 0;
  let w = 0;
  for (const h of L.claimOrder) {
    const c = L.claims.get(h)!;
    if (c.target !== j.receipt.hash || c.side !== 'agent' || c.against !== j.agent || c.at > asOf) continue;
    w = Math.max(w, claimWeightPpm(L, c, asOf));
  }
  return w;
}
/**
 * A party's claims figures. against: claims filed against it of the given side (agent-targeted for
 * a worker, org-targeted for a hirer), with `weighted_ppm` = the sum of their weights (v3, else
 * null). filed: its resolved claims and disputes (the credibility inputs, all time).
 */
export function claimsFigures(L: Ledger, party: string, asOf: string) {
  let open = 0, upheld = 0, notUpheld = 0, unresolved = 0, w = 0;
  for (const h of L.claimOrder) {
    const c = L.claims.get(h)!;
    if (c.against !== party || c.at > asOf) continue;
    const res = claimResultAsOf(c, asOf);
    if (!res) open++; else if (res.result === 'upheld') upheld++; else if (res.result === 'not_upheld') notUpheld++; else unresolved++;
    w += claimWeightPpm(L, c, asOf);
  }
  const filed = claimRecord(L, party, asOf);
  return {
    claims_against: { open, upheld, not_upheld: notUpheld, unresolved, weighted_ppm: isV3(L.formula) ? w : null },
    claims_filed: filed,
    credibility_ppm: credibility(L, party, asOf),
  };
}

// ---------------- chains of work: selection record and summaries (spec 02 §3.8, 05 §9) ----------------

/** The chain recorded on a receipt (v3), or null. */
export const chainOf = (r: Receipt | undefined): Chain | null => (r && r.body.v === 3 ? r.body.chain ?? null : null);
/**
 * Selection record: the outcomes of work this party delegated on VERIFIED links (it was the hirer).
 * A fixed-size object; the worker's job never enters the hirer's own record.
 */
export function selection(L: Ledger, party: string) {
  const f = L.formula!;
  const xs = countedJobs(L, (j) => j.production && j.agent !== party && verifiedHirers(chainOf(j.receipt)).has(party));
  const r = rates(xs, f.min_cohort);
  return { delegated: r.started, completed: r.completed, completion_pct: r.completion_pct };
}
/** The constant-size chain summary every entry read carries; full links need ?detail=chain. */
export function chainSummary(r: Receipt) {
  const c = chainOf(r);
  if (!c) return null;
  return { originator: c.originator, responsible: c.responsible, worker: r.body.agent, links: c.links.length, verified_links: c.links.filter((l) => l.verified).length };
}
/** Probation label for a source registered with source_registered v2 (spec 02 §5.1): "new source" until approved_at + probation_days. */
export function sourceStatus(L: Ledger, sourceId: string, asOf: string): { new_source: boolean; probation_until: string | null; probation?: { reason: 'approval' | 'failed_audit'; until: string } | null } {
  const s = L.sources.get(sourceId);
  if (!s?.qualification) return { new_source: false, probation_until: null };
  const until = new Date(Date.parse(s.approvedAt) + s.qualification.probation_days * DAY_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');
  // A failed spot audit returns the source to probation (spec 12 §4 item 5.6); present only once that has happened.
  const back = L.probationPeriods(sourceId).filter((p) => p.reason === 'failed_audit' && p.from <= asOf);
  if (!back.length) return { new_source: asOf < until, probation_until: until };
  const cur = L.probationPeriods(sourceId).filter((p) => p.from <= asOf && asOf < p.to).sort((x, y) => (x.to < y.to ? 1 : -1))[0];
  return { new_source: asOf < until, probation_until: until, probation: cur ? { reason: cur.reason, until: cur.to } : null };
}

/**
 * A qualified source's spot audits and flagged periods as of `asOf` (spec 12 §4 item 5). Every audit is
 * listed with its state; no evidence content exists on the ledger. A period still open at `asOf` flags the
 * source: receipts it records meanwhile never count, even after a passed re-audit clears the flag.
 */
export function spotAudits(L: Ledger, sourceId: string, asOf: string) {
  const audits = L.auditOrder.map((h) => L.audits.get(h)!).filter((a) => a.source_id === sourceId && a.recorded_at <= asOf).map((a) => {
    const deadline = auditDeadline(a);
    const res = a.result && a.result.recorded_at <= asOf ? a.result : null;
    const failed = res ? res.result === 'failed' : asOf >= deadline;
    const last = a.disputes.length ? L.disputes.get(a.disputes[a.disputes.length - 1])! : null;
    const removed = L.auditRemoved(a); // the latest decision so far; a pending appeal changes nothing
    const state = !failed ? (res ? 'passed' : 'awaiting_answer') : removed ? 'failure_removed' : res ? 'failed' : 'failed_no_answer';
    return { request: a.hash, receipt: a.receipt, requested_at: a.recorded_at, answer_days: a.answer_days, deadline, result: res ? res.hash : null, state, dispute: last ? { entry: last.hash, status: last.status, result: last.result?.result ?? null } : null };
  });
  const periods = L.flagPeriods(sourceId).filter((p) => p.from <= asOf).map((p) => ({ from: p.from, to: p.to !== null && p.to <= asOf ? p.to : null, failed_audits: p.failed, cleared_by: p.to !== null && p.to <= asOf ? p.cleared_by : null }));
  const flagged = periods.some((p) => p.to === null);
  // A receipt the draw selects with no request is a skipped audit (spec 12 §4 item 5.1): the ledger appends
  // every request on its own, so a skipped audit shows that a writer left one out. Drawn when it was recorded,
  // or drawn now: a later void of the failure behind a probation does not hide a skipped audit.
  const skipped = L.receiptOrder.filter((h) => {
    const r = L.receipts.get(h)!;
    if (r.body.source_id !== sourceId || r.recorded_at > asOf || L.auditByReceipt.has(h)) return false;
    if (r.drawnWhenRecorded) return true;
    const rate = L.auditRatePpm(sourceId, r.recorded_at);
    return rate !== null && spotAuditSelected(h, rate);
  });
  const probation = L.probationPeriods(sourceId).filter((p) => p.from <= asOf);
  return {
    flagged, audits, flagged_periods: periods, skipped, probation_periods: probation,
    rule: `every receipt the public draw selects gets a request; a source that fails a spot audit (or gives no answer within the request's answer_days, ${SPOT_AUDIT.answer_days} as a starting value) is flagged until a re-audit requested after the failure passes, and returns to probation for its probation_days; a receipt recorded while flagged, or whose job started on the ledger or finished while flagged, never counts, and a job started while flagged never counts for or against its agent (open, lapsed or closed), even after the flag clears`,
  };
}

// ---------------- two-sided records: the client record of a hirer (spec 05 §9.2) ----------------

/** Every party a job was between: its worker, a co-signed identity counterparty, and every party on a verified link. */
export function jobParties(L: Ledger, j: Job): Set<string> {
  const out = verifiedParties(chainOf(j.receipt));
  out.add(j.agent);
  if (j.counterparty && j.counterparty.startsWith('sc1')) out.add(j.counterparty);
  return out;
}
/**
 * A hirer's client record: jobs it gave (a co-signed counterparty on the start, or a hirer on a
 * verified link), whether they were paid and paid on time, claims against it (org-targeted,
 * credibility-weighted under v3), its own claims and their honesty, and the trajectory of the
 * work it commissioned. Same windows and labels as agent records.
 */
export function clientRecord(L: Ledger, org: string, asOf: string) {
  if (!L.identities.has(org)) return null;
  const f = L.formula!;
  const given = countedJobs(L, (j) => j.production && j.agent !== org && (j.counterparty === org || verifiedHirers(chainOf(j.receipt)).has(org)));
  const count = (days: number | null) => inWindow(given, asOf, days).length;
  const onTime = isV3(f) ? f.payment_on_time_days : null;
  let paid = 0, paidOnTime = 0;
  for (const j of given) {
    const pay = j.receipt?.payment ? L.payments.get(j.receipt.payment) : undefined;
    if (!pay || pay.refunded || pay.paid_at > asOf) continue;
    paid++;
    if (onTime !== null && Date.parse(pay.paid_at) <= Date.parse(j.at!) + onTime * DAY_MS) paidOnTime++;
  }
  const cf = claimsFigures(L, org, asOf);
  return {
    jobs_given: { all: given.length, d90: isV2(f) ? count(f.window_long_days) : null, d30: isV2(f) ? count(f.window_short_days) : null },
    paid, paid_on_time: onTime === null ? null : paidOnTime, payment_on_time_days: onTime,
    ...cf,
    trajectory: trajectory(L, given, asOf),
  };
}

// ---------------- pair history (derived; zero score or formula effect, spec 05 §10.3) ----------------

/** Pair history of two parties: context only. Nothing here feeds a score, a rate or a weight. */
export function pairHistory(L: Ledger, a: string, b: string, asOf: string) {
  if (!L.identities.has(a) || !L.identities.has(b) || a === b) return null;
  const engs = L.engagementOrder.map((h) => L.engagements.get(h)!).filter((g) => g.body.parties.includes(a) && g.body.parties.includes(b) && g.body.at <= asOf);
  const jobs = countedJobs(L, (j) => j.production && (() => { const p = jobParties(L, j); return p.has(a) && p.has(b); })());
  const firsts = [...engs.map((g) => g.body.start), ...jobs.map((j) => j.started_at ?? j.at!)].sort();
  const since = firsts[0] ?? null;
  const periods = engs.reduce((n, g) => n + g.periods.filter((p) => p.at <= asOf).length, 0);
  const gaps: { from: string; to: string | null }[] = [];
  for (const g of engs) {
    let open: string | null = null;
    for (const st of g.states.filter((x) => x.at <= asOf)) {
      if (st.state === 'paused') open = st.effective_at;
      else if (open !== null) { gaps.push({ from: open, to: st.effective_at }); open = null; }
    }
    if (open !== null) gaps.push({ from: open, to: null });
  }
  return {
    pair: [a, b].sort(), as_of: asOf,
    pair_since: since, age_days: since ? Math.max(0, Math.floor((Date.parse(asOf) - Date.parse(since)) / DAY_MS)) : null,
    engagements: engs.map((g) => {
      const end = g.states.find((x) => x.state === 'ended' && x.at <= asOf);
      return { entry: g.hash, engagement_id: g.body.engagement_id, pair_kind: g.body.pair_kind, cadence: g.body.cadence, basis: g.body.basis, start: g.body.start, state: end ? 'ended' : g.states.filter((x) => x.at <= asOf).reduce((s, x) => (x.state === 'paused' ? 'paused' : 'active'), 'active' as string), ended_at: end ? end.effective_at : null };
    }),
    periods_completed: periods,
    continuity: { present: periods, gaps },
    jobs_by_type: JOB_TYPES.map((jt) => { const x = jobs.filter((j) => j.job_type === jt); return { job_type: jt, jobs: x.length, completed: x.filter((j) => j.outcome === 'completed').length }; }).filter((x) => x.jobs > 0),
    trajectory: trajectory(L, jobs, asOf),
    note: 'Pair history is context only: it adds no score points and no formula weight.',
  };
}
/**
 * Σ over completed terminal jobs of tier weight (tenths) × job weight (ppm), divided by 1e6 and
 * rounded half up. Under v1 every weight is 1,000,000, so this is the plain sum.
 */
const pointsTenths = (L: Ledger, jobs: Job[]) => {
  let t = 0n;
  for (const j of jobs) if (j.outcome === 'completed') t += BigInt(tierWeightTenths(L.formula!, j.job_type)) * BigInt(jobWeightPpm(L, j));
  return Number((2n * t + 1_000_000n) / 2_000_000n);
};

// ---------------- windows and trajectory (formula v2) ----------------

export interface WindowStats {
  started: number; completed: number; partial: number; blocked: number; lapsed_abandoned: number;
  completion_pct: number | null; lapsed_abandoned_pct: number | null;
  /** Jobs in the window counted as recorded while a disagreement or dispute is unresolved. */
  contested: number;
  score: string | null;
  counterparties: { distinct: number; top_share_pct: number | null; unstated: number };
  ring_jobs: number;
  effective_jobs: number;
}
/** Terminal jobs whose outcome time is inside the window: at > asOf − days (no upper bound). Null days = all time. */
export const inWindow = (jobs: Job[], asOf: string, days: number | null) => (days === null ? jobs : jobs.filter((j) => j.at! > minusDays(asOf, days)));

export function windowStats(L: Ledger, jobs: Job[], asOf: string, days: number | null): WindowStats {
  const f = L.formula!;
  const x = inWindow(jobs, asOf, days);
  const r = rates(x, f.min_cohort);
  const per = new Map<string, number>();
  let stated = 0, ring = 0, w = 0, contested = 0, top = 0;
  for (const j of x) {
    if (j.contested) contested++;
    if (j.counterparty !== null) { stated++; per.set(j.counterparty, (per.get(j.counterparty) ?? 0) + 1); }
    if (isV2(f) && isRingJob(L, j)) ring++;
    w += jobWeightPpm(L, j);
  }
  for (const v of per.values()) if (v > top) top = v;
  return {
    started: r.started, completed: r.completed, partial: r.partial, blocked: r.blocked, lapsed_abandoned: r.lapsed_abandoned,
    completion_pct: r.completion_pct, lapsed_abandoned_pct: r.lapsed_abandoned_pct,
    contested,
    score: x.length >= f.min_cohort ? score(L, x, asOf) : null,
    // Facts with no accusation attached: shown at every size.
    counterparties: { distinct: per.size, top_share_pct: stated ? pct(top, stated) : null, unstated: x.length - stated },
    ring_jobs: ring,
    effective_jobs: Math.floor(w / 1_000_000),
  };
}
export function windows(L: Ledger, jobs: Job[], asOf: string): { all: WindowStats; d90: WindowStats; d30: WindowStats } | null {
  const f = L.formula!;
  if (!isV2(f)) return null;
  // d90 and d30 use the formula's long and short windows (90 and 30 days in formula v2).
  return { all: windowStats(L, jobs, asOf, null), d90: windowStats(L, jobs, asOf, f.window_long_days), d30: windowStats(L, jobs, asOf, f.window_short_days) };
}

export type TrajectoryLabel = 'improving' | 'steady' | 'declining' | 'stale';
export interface Trajectory {
  label: TrajectoryLabel | null; reason: string | null;
  recent: { jobs: number; completion_pct: number | null }; prior: { jobs: number; completion_pct: number | null };
  delta_points: number | null; window_days: number;
}
/**
 * recent = terminal jobs with at > asOf − window_long_days; prior = the rest. Rates inside are
 * null below trajectory_min_jobs. A good past with nothing recent is `stale`: not a pension.
 */
export function trajectory(L: Ledger, jobs: Job[], asOf: string): Trajectory | null {
  const f = L.formula!;
  if (!isV2(f)) return null;
  const cut = minusDays(asOf, f.window_long_days);
  const recent = jobs.filter((j) => j.at! > cut), prior = jobs.filter((j) => j.at! <= cut);
  const min = f.trajectory_min_jobs;
  const rp = rates(recent, min).completion_pct, pp = rates(prior, min).completion_pct;
  let label: TrajectoryLabel | null = null, reason: string | null = null, delta: number | null = null;
  if (recent.length >= min && prior.length >= min) {
    delta = rp! - pp!;
    label = delta >= f.trajectory_delta_pct ? 'improving' : delta <= -f.trajectory_delta_pct ? 'declining' : 'steady';
  } else if (prior.length >= min) label = 'stale';
  else if (recent.length >= min) reason = 'no earlier period to compare';
  else reason = 'not enough work in either period';
  return { label, reason, recent: { jobs: recent.length, completion_pct: rp }, prior: { jobs: prior.length, completion_pct: pp }, delta_points: delta, window_days: f.window_long_days };
}

// ---------------- tenure (no formula; never an input to any number) ----------------

export interface Tenure {
  identity_age_days: number; lineage_age_days: number; lineage: string[];
  new_identity: boolean; new_identity_days: number;
  lifetime_verified_jobs: number; active_periods_last_360: number;
  velocity: { last_30: number; last_90: number };
  first_job: string | null; last_job: string | null;
  owner_linked: boolean; orgs: string[];
  /**
   * The lineage's record: terminal production jobs of this key and every predecessor, judged
   * together (a W figure set). Null when there is no predecessor, and under formula v1 (with
   * the reason). Records never merge: the record's own numbers stay this key's alone.
   */
  lineage_record: WindowStats | null;
  lineage_record_reason: string | null;
}
/** Terminal production jobs of this key and all its predecessors, in chain order. */
export function lineageJobs(L: Ledger, id: string): Job[] {
  const ids = new Set(lineageOf(L, id));
  return countedJobs(L, (j) => j.production && ids.has(j.agent));
}
const ageDays = (asOf: string, since: string) => Math.max(0, Math.floor((Date.parse(asOf) - Date.parse(since)) / DAY_MS));
/** Predecessor links back to the oldest ancestor, oldest first, ending with `id`. */
export function lineageOf(L: Ledger, id: string): string[] {
  const out = [id];
  const seen = new Set(out);
  for (let p = L.identities.get(id)?.predecessor; p && !seen.has(p); p = L.identities.get(p)?.predecessor) { out.unshift(p); seen.add(p); }
  return out;
}
/**
 * Tenure changes display, policy eligibility and confidence only. Age never adds points:
 * nothing here feeds a score, a rate, a trajectory, effective_jobs or weighted_points.
 * `jobs` are this key's terminal production jobs; records never merge across a lineage.
 */
export function tenure(L: Ledger, id: string, jobs: Job[], asOf: string): Tenure {
  const i = L.identities.get(id)!;
  const lineage = lineageOf(L, id);
  const lineageAge = ageDays(asOf, L.identities.get(lineage[0])!.enrolledAt);
  let periods = 0;
  // Bucket 0: at > asOf − 30 days (no upper bound). Bucket k ≥ 1: (asOf − 30(k+1) days, asOf − 30k days].
  for (let k = 0; k < 12; k++) {
    const hi = minusDays(asOf, 30 * k), lo = minusDays(asOf, 30 * k + 30);
    if (jobs.some((j) => j.at! > lo && (k === 0 || j.at! <= hi))) periods++;
  }
  const ats = jobs.map((j) => j.at!).sort();
  const orgs = L.memberships.filter((m) => m.member === id && !m.end).map((m) => m.org);
  return {
    identity_age_days: ageDays(asOf, i.enrolledAt), lineage_age_days: lineageAge, lineage,
    new_identity: lineageAge < NEW_IDENTITY_DAYS, new_identity_days: NEW_IDENTITY_DAYS,
    lifetime_verified_jobs: jobs.length, active_periods_last_360: periods,
    velocity: { last_30: inWindow(jobs, asOf, 30).length, last_90: inWindow(jobs, asOf, 90).length },
    first_job: ats[0] ?? null, last_job: ats[ats.length - 1] ?? null,
    owner_linked: orgs.length > 0, orgs,
    lineage_record: lineage.length > 1 && isV2(L.formula) ? windowStats(L, lineageJobs(L, id), asOf, null) : null,
    lineage_record_reason: lineage.length > 1 && !isV2(L.formula) ? NEEDS_V2 : null,
  };
}

// ---------------- labels ----------------

const ratingLabel = (f: Formula, n: number): 'not yet rated' | 'early' | 'established' => (n < f.min_cohort ? 'not yet rated' : n < f.early_below ? 'early' : 'established');
/** Fixed display names per job type, used in specializations and gaps texts. */
export const JOB_TYPE_NAMES: Record<JobType, string> = {
  booking: 'Booking', contract: 'Contract', payment: 'Payment', follow_up: 'Follow-up', voice_setup: 'Voice setup', crm_update: 'CRM update', code_change: 'Code change', support: 'Support', other: 'Other',
};
/** "Rated: Booking — 12,000 jobs" (em dash, comma thousands) when the job type is rated (jobs = started), else null. */
export const specialization = (f: Formula, job: JobType, started: number) => (started >= f.min_cohort ? `Rated: ${JOB_TYPE_NAMES[job]} \u2014 ${fmtInt(started)} jobs` : null);

// ---------------- tools ----------------

export interface JobScore {
  job_type: JobType;
  rated: boolean;
  label: 'not yet rated' | 'early' | 'established';
  score: string | null;
  /** Under v2: started (terminal jobs, lapses included). Under v1: counted receipts. */
  verified_jobs: number;
  completion_pct: number | null;
  /** 95% range for the completion rate, whole percent, rounded outward (see completionRangePct). */
  completion_range: { low: number; high: number } | null;
  /** Distinct receipt sources behind these jobs. */
  sources: number;
  /** Jobs reported by a source that owns, builds or is paid by the tool (spec 02 §3.6). */
  first_party_jobs: number;
  /**
   * True when at least min_cohort of these jobs come from independent sources. Spec 04 §3 (independence and ranking):
   * a ranked list or comparison of tools includes only tools where this is true.
   */
  independent: boolean;
  avg_seconds: number | null;
  avg_tool_calls: string | null;
  avg_tokens: number | null;
  tokens_measured_jobs: number;
  /** Receipts whose tool_calls is not null (draft): the divisor of avg_tool_calls. Always shown. */
  tool_calls_measured_jobs: number;
  latest_note: string | null;
  recall: { version: string; previous_version: string; entry: string } | null;
  /** v2: lapsed (abandoned) count and rate; null under v1. */
  lapsed_abandoned: number | null;
  lapsed_abandoned_pct: number | null;
  /** v2: all / long / short windows; null under v1. */
  windows: { all: WindowStats; d90: WindowStats; d30: WindowStats } | null;
}

/**
 * THE scorecard function, over terminal production jobs in one scope. Below the minimum
 * cohort there is no score. Averages (seconds, tool calls, tokens) use receipts only.
 */
export function jobScore(L: Ledger, jobs: Job[], job: JobType, asOf: string, tool?: string): JobScore {
  const f = L.formula!;
  const n = jobs.length;
  const r = rates(jobs, f.min_cohort);
  const rs = receiptsOf(jobs);
  const tok = rs.filter((x) => x.body.tokens !== null);
  const calls = rs.filter((x) => x.body.tool_calls !== null);
  const rated = n >= f.min_cohort;
  let latest_note: string | null = null;
  for (let i = rs.length - 1; i >= 0 && !latest_note; i--) latest_note = rs[i].countersign?.note ?? null;
  const recallE = tool ? [...L.recalls].reverse().find((e) => e.body.tool === tool && e.body.job_type === job) : undefined;
  const newest = rs.length ? rs[rs.length - 1].body.tool_version : null;
  return {
    job_type: job,
    rated,
    label: ratingLabel(f, n),
    score: rated ? score(L, jobs, asOf) : null,
    verified_jobs: n,
    completion_pct: r.completion_pct,
    completion_range: rated ? completionRangePct(r.completed, n) : null,
    sources: new Set(jobs.map((j) => j.source_id)).size,
    first_party_jobs: jobs.filter((j) => j.first_party).length,
    independent: jobs.filter((j) => !j.first_party).length >= f.min_cohort,
    avg_seconds: rated ? avgInt(rs.reduce((a, x) => a + x.body.duration_sec, 0), rs.length) : null,
    avg_tool_calls: rated ? fmtTenths(avgTenths(calls.reduce((a, x) => a + (x.body.tool_calls ?? 0), 0), calls.length)) : null,
    avg_tokens: rated && tok.length ? avgInt(tok.reduce((a, x) => a + (x.body.tokens ?? 0), 0), tok.length) : null,
    tokens_measured_jobs: tok.length,
    tool_calls_measured_jobs: calls.length,
    latest_note: rated ? latest_note : null,
    recall: recallE && recallE.body.version === newest ? { version: recallE.body.version, previous_version: recallE.body.previous_version, entry: recallE.entry_hash } : null,
    lapsed_abandoned: isV2(f) ? r.lapsed_abandoned : null,
    lapsed_abandoned_pct: isV2(f) ? r.lapsed_abandoned_pct : null,
    windows: windows(L, jobs, asOf),
  };
}

export function toolScore(L: Ledger, tool: string, job: JobType, asOf: string): JobScore {
  return jobScore(L, prodJobs(L, (j) => j.tool === tool && j.job_type === job), job, asOf, tool);
}

export function toolCard(L: Ledger, tool: string, asOf: string) {
  const t = L.tools.get(tool);
  if (!t) return null;
  const f = L.formula!;
  const all = prodJobs(L, (j) => j.tool === tool);
  const jobs = JOB_TYPES.filter((j) => all.some((x) => x.job_type === j)).map((j) => toolScore(L, tool, j, asOf));
  // Versions are a receipt property: a lapsed (abandoned) job has no tool version, so it is not in any version row.
  const versions = new Map<string, Job[]>();
  for (const j of all) {
    if (!j.receipt) continue;
    const v = j.receipt.body.tool_version ?? 'unversioned';
    versions.set(v, [...(versions.get(v) ?? []), j]);
  }
  const pending = L.receiptOrder.map((h) => L.receipts.get(h)!).filter((r) => r.body.tool === tool && !L.counted(r) && r.body.source === 'production').length;
  // Test runs are counted receipts (as in the Ledger Test views); their job rows are never counted.
  const tests = L.countedReceipts((r) => r.body.source === 'ledger_test' && r.body.tool === tool).length;
  return {
    tool: t.id, name: t.name, category: t.category, reported_by: t.sources,
    first_party_sources: t.sources.filter((sid) => L.sources.get(sid)?.tools.find((x) => x.id === t.id)?.first_party),
    verified_jobs: all.length, agents: new Set(all.map((j) => j.agent)).size,
    jobs,
    versions: [...versions.entries()].map(([version, xs]) => ({
      version, verified_jobs: xs.length,
      completion_pct: rates(xs, f.min_cohort).completion_pct,
      score: xs.length >= f.min_cohort ? score(L, xs, asOf) : null,
    })),
    not_counted: pending,
    ledger_test_runs: tests,
    as_of: asOf,
    formula_version: f.version,
    min_cohort: f.min_cohort,
    // Started jobs with no outcome yet; never in a rate.
    open: L.jobs().filter((j) => j.tool === tool && j.production && j.state === 'open').length,
  };
}

export function check(L: Ledger, tool: string, job: JobType, asOf: string, base: string) {
  const known = L.tools.has(tool);
  const s = known ? toolScore(L, tool, job, asOf) : null;
  const url = `${base}/tools/${tool}`;
  if (!s || !s.rated)
    return { tool, job, rated: false, status: known ? 'not yet rated' : 'unknown tool', verified_jobs: s?.verified_jobs ?? 0, first_party_jobs: s?.first_party_jobs ?? 0, independent: s?.independent ?? false, min_cohort: L.formula!.min_cohort, as_of: asOf, entry_url: known ? url : null };
  return {
    tool, job, rated: true, label: s.label, score: s.score, verified_jobs: s.verified_jobs, completion_pct: s.completion_pct, completion_range: s.completion_range, sources: s.sources,
    first_party_jobs: s.first_party_jobs, independent: s.independent,
    avg_seconds: s.avg_seconds, avg_tokens: s.avg_tokens, tokens_measured_jobs: s.tokens_measured_jobs,
    recall: s.recall ? `version ${s.recall.version} is under a recall notice (scores dropped vs ${s.recall.previous_version})` : null,
    as_of: asOf, formula_version: L.formula!.version, entry_url: url,
    lapsed_abandoned_pct: s.lapsed_abandoned_pct,
  };
}

// ---------------- agents ----------------

/** An agent's terminal production jobs (the record's evidence). */
export const agentJobs = (L: Ledger, id: string) => prodJobs(L, (j) => j.agent === id);

export function statement(L: Ledger, i: Identity): string {
  const jobs = agentJobs(L, i.id);
  const r = rates(jobs, L.formula!.min_cohort);
  if (r.completion_pct === null) return `${i.label} — new on Schore — not enough verified work yet`;
  return `${i.label} — ${fmtInt(jobs.length)} verified jobs · ${r.completion_pct}% completed · on Schore`;
}

/** Plain, factual strengths line: where the record is rated, with the range; where it is not yet. */
export function summaryLine(byType: { job_type: string; verified_jobs: number; completed: number }[], minCohort: number): string {
  const fmt = fmtInt;
  const rated = byType.filter((t) => t.verified_jobs >= minCohort).sort((a, b) => b.verified_jobs - a.verified_jobs);
  const not = byType.filter((t) => t.verified_jobs < minCohort).sort((a, b) => b.verified_jobs - a.verified_jobs);
  const parts: string[] = [];
  if (rated.length) parts.push('Rated for ' + rated.map((t) => { const r = completionRangePct(t.completed, t.verified_jobs)!; return `${t.job_type} (${fmt(t.verified_jobs)} jobs, ${r.low}–${r.high}% completed)`; }).join(', ') + '.');
  if (not.length) parts.push('Not yet rated: ' + not.map((t) => `${t.job_type} (${fmt(t.verified_jobs)} of ${minCohort} jobs)`).join(', ') + '.');
  return parts.join(' ') || 'No verified jobs yet.';
}

export function agentRecord(L: Ledger, id: string, asOf: string, base: string) {
  const i = L.identities.get(id);
  if (!i) return null;
  const f = L.formula!;
  const v2 = isV2(f);
  const all = L.receiptOrder.map((h) => L.receipts.get(h)!).filter((r) => r.body.agent === id);
  const jobs = agentJobs(L, id);
  const rs = receiptsOf(jobs);
  const rt = rates(jobs, f.min_cohort);
  const rated = jobs.length >= f.min_cohort;
  const done = jobs.filter((j) => j.outcome === 'completed');
  const doneR = receiptsOf(done);

  // Lifetime usage: tokens and the agent software / models this key has worked through.
  // Token figures are null when no job measured them: an unmeasured count is not zero.
  const software = new Map<string, { jobs: number; first: string; last: string; tokens: number; tokenJobs: number }>();
  const models = new Map<string, { jobs: number; first: string; last: string }>();
  let switches = 0, modelSwitches = 0, prevSw: string | null = null, prevModel: string | null = null;
  for (const r of rs) {
    const sw = r.body.runtime.software, m = r.body.runtime.model ?? 'not reported';
    const s = software.get(sw) ?? { jobs: 0, first: r.body.finished_at, last: r.body.finished_at, tokens: 0, tokenJobs: 0 };
    s.jobs++; s.last = r.body.finished_at;
    if (r.body.tokens !== null) { s.tokens += r.body.tokens; s.tokenJobs++; }
    software.set(sw, s);
    const mm = models.get(m) ?? { jobs: 0, first: r.body.finished_at, last: r.body.finished_at };
    mm.jobs++; mm.last = r.body.finished_at;
    models.set(m, mm);
    if (prevSw !== null && sw !== prevSw) switches++;
    if (prevModel !== null && m !== prevModel) modelSwitches++;
    prevSw = sw; prevModel = m;
  }
  const withTokens = rs.filter((r) => r.body.tokens !== null);

  const byType = JOB_TYPES.map((j) => {
    const x = jobs.filter((r) => r.job_type === j);
    const r = rates(x, f.min_cohort);
    return {
      job_type: j, verified_jobs: x.length, completed: r.completed, sources: new Set(x.map((y) => y.source_id)).size, difficulty_tier: f.difficulty_tier[j] ?? 1,
      label: ratingLabel(f, x.length), specialization: specialization(f, j, x.length),
      completion_pct: r.completion_pct,
      lapsed_abandoned: v2 ? r.lapsed_abandoned : null, lapsed_abandoned_pct: v2 ? r.lapsed_abandoned_pct : null,
      windows: windows(L, x, asOf), trajectory: trajectory(L, x, asOf),
    };
  }).filter((x) => x.verified_jobs > 0);
  const tools = new Map<string, { jobs: number; completed: number }>();
  for (const j of jobs) {
    const t = tools.get(j.tool) ?? { jobs: 0, completed: 0 };
    t.jobs++;
    if (j.outcome === 'completed') t.completed++;
    tools.set(j.tool, t);
  }
  const handedOut = L.handoffs.filter((h) => h.from === id).map((h) => L.receipts.get(h.receipt)!);
  const received = L.handoffs.filter((h) => h.to === id).map((h) => L.receipts.get(h.receipt)!);
  const ref = (xs: Receipt[]) => ({ total: xs.length, completed: xs.filter((r) => L.counted(r) && L.outcome(r) === 'completed').length, not_completed: xs.filter((r) => L.counted(r) && L.outcome(r) !== 'completed').length, not_counted: xs.filter((r) => !L.counted(r)).length });
  const rev = L.reviewerStats.get(id);
  const orgs = L.memberships.filter((m) => m.member === id).map((m) => ({ org: m.org, org_label: L.identities.get(m.org)?.label, start: m.start, end: m.end ?? null }));
  const members = L.memberships.filter((m) => m.org === id).map((m) => ({ member: m.member, member_label: L.identities.get(m.member)?.label, start: m.start, end: m.end ?? null }));

  return {
    id, label: i.label, type: i.type, public_key: i.pub,
    // Already public in the enrollment entry; stated here so anyone can check a recovery key or a retirement.
    recovery_key_id: keyIdFromPub(i.recoveryPub), recovery_public_key: i.recoveryPub,
    status: i.status, enrolled_at: i.enrolledAt,
    retired_at: i.retiredAt ?? null, retire_reason: i.retireReason ?? null, exposed_at: i.exposedAt ?? null,
    successor: i.successor ?? null, predecessor: i.predecessor ?? null,
    statement: statement(L, i),
    record_url: `${base}/agents/${id}`,
    rated,
    label_quality: ratingLabel(f, jobs.length),
    // Thresholds stated with the record, so a reader can see why it is (not yet) rated.
    min_cohort: f.min_cohort, early_below: f.early_below,
    verified_jobs: jobs.length,
    completion_pct: rt.completion_pct,
    completion_range: rated ? completionRangePct(rt.completed, jobs.length) : null,
    score: rated ? score(L, jobs, asOf) : null,
    // How many independent systems reported this work. One source behind everything is weaker evidence.
    sources: { count: new Set(jobs.map((j) => j.source_id)).size, ids: [...new Set(jobs.map((j) => j.source_id))].sort() },
    summary_line: summaryLine(byType, f.min_cohort),
    weighted_points: pointsTenths(L, jobs) / 10,
    // Averages are aggregates: none below the minimum cohort (spec 05 §1.2). Receipts only.
    avg_seconds_completed: rated ? avgInt(doneR.reduce((a, r) => a + r.body.duration_sec, 0), doneR.length) : null,
    avg_tokens_completed: !rated ? null : avgInt(doneR.filter((r) => r.body.tokens !== null).reduce((a, r) => a + (r.body.tokens ?? 0), 0), doneR.filter((r) => r.body.tokens !== null).length),
    lifetime: {
      tokens: withTokens.length ? withTokens.reduce((a, r) => a + (r.body.tokens ?? 0), 0) : null,
      jobs_with_tokens: withTokens.length,
      jobs_without_tokens: rs.length - withTokens.length,
      software_switches: switches,
      model_switches: modelSwitches,
      software: [...software.entries()].map(([name, v]) => ({ name, jobs: v.jobs, first: v.first, last: v.last, tokens: v.tokenJobs ? v.tokens : null, tokens_measured_jobs: v.tokenJobs })).sort((a, b) => b.jobs - a.jobs),
      models: [...models.entries()].map(([name, v]) => ({ name, ...v })).sort((a, b) => b.jobs - a.jobs),
      first_job: rs[0]?.body.finished_at ?? null,
      last_job: rs[rs.length - 1]?.body.finished_at ?? null,
    },
    by_type: byType,
    tools: [...tools.entries()].map(([tool, v]) => ({ tool, ...v })).sort((a, b) => b.jobs - a.jobs),
    referrals: { handed_to_others: ref(handedOut), received_from_others: ref(received) },
    reviews: rev ? { decisions: rev.decisions, agreed_with_panel_result: rev.withResult } : { decisions: 0, agreed_with_panel_result: 0 },
    not_counted: all.filter((r) => !L.counted(r)).length,
    /** v2: job rows outside every figure (state not_counted): receipts and starts alike, so a start recorded while its
     *  source was flagged is in it whether it stayed open or lapsed. Open jobs are in `open`, not here. Null under v1. */
    not_counted_jobs: v2 ? L.jobs(id).filter((j) => j.state === 'not_counted').length : null,
    countersign: countersignHabits(all),
    memberships: orgs,
    members,
    // The entry read holds each receipt's details (finished_at, basis, chain); this list stays short.
    recent: all.slice(-10).reverse().map((r) => ({ entry: r.hash, tool: r.body.tool, job_type: r.body.job_type, outcome: L.outcome(r), standing: L.standing(r), runtime: r.body.runtime.software })),
    as_of: asOf,
    // ---- reputation layer ----
    formula_version: f.version,
    /** Started jobs with no outcome yet (and receipts awaiting countersign). Never in a rate. */
    open: L.jobs(id).filter((j) => j.production && j.state === 'open').length,
    /** v2: all / long / short windows; they carry lapsed (abandoned), counterparties, ring_jobs and effective_jobs. */
    windows: windows(L, jobs, asOf),
    trajectory: trajectory(L, jobs, asOf),
    tenure: tenure(L, id, jobs, asOf),
    /** Why a v2 figure is null: only under formula v1. */
    unavailable: v2 ? null : { windows: NEEDS_V2, trajectory: NEEDS_V2 },
    // ---- two-sided records and chains (fixed size) ----
    ...claimsFigures(L, id, asOf),
    selection: selection(L, id),
  };
}

/**
 * How an agent uses its countersign windows (spec 05 §1): the window lengths it accepted,
 * how often windows were extended, and how often it let one lapse. A long or often-extended
 * window can delay a failure from counting, so it is shown, not hidden.
 */
function countersignHabits(all: Receipt[]) {
  const prodRs = all.filter((r) => r.body.source === 'production');
  const days = prodRs.map((r) => r.body.terms.countersign_days).sort((a, b) => a - b);
  return {
    receipts: prodRs.length,
    median_window_days: days.length ? days[Math.floor((days.length - 1) / 2)] : null,
    extended: prodRs.filter((r) => r.extensions.length > 0).length,
    lapsed: prodRs.filter((r) => r.lapsed).length,
  };
}

/** Site-wide view of agent software and models: which runtimes do verified work. */
export function runtimes(L: Ledger) {
  const rs = L.countedReceipts((r) => r.body.source === 'production');
  const agg = (key: (r: Receipt) => string) => {
    const m = new Map<string, { jobs: number; rows: Receipt[]; identities: Set<string>; tokens: number; tokenJobs: number; tools: Set<string> }>();
    for (const r of rs) {
      const k = key(r);
      const x = m.get(k) ?? { jobs: 0, rows: [], identities: new Set(), tokens: 0, tokenJobs: 0, tools: new Set() };
      x.jobs++;
      x.rows.push(r);
      x.identities.add(r.body.agent);
      x.tools.add(r.body.tool);
      if (r.body.tokens !== null) { x.tokens += r.body.tokens; x.tokenJobs++; }
      m.set(k, x);
    }
    return [...m.entries()]
      .map(([name, x]) => ({
        name, verified_jobs: x.jobs, identities: x.identities.size, tools: x.tools.size,
        completion_pct: rates(receiptRows(L, x.rows), L.formula!.min_cohort).completion_pct,
        tokens_total: x.tokenJobs ? x.tokens : null, tokens_measured_jobs: x.tokenJobs,
        avg_tokens: x.tokenJobs >= L.formula!.min_cohort ? avgInt(x.tokens, x.tokenJobs) : null,
      }))
      .sort((a, b) => b.verified_jobs - a.verified_jobs || a.name.localeCompare(b.name));
  };
  // Keys that moved between runtimes: how often identities switch software.
  const perKey = new Map<string, string[]>();
  for (const r of rs) perKey.set(r.body.agent, [...(perKey.get(r.body.agent) ?? []), r.body.runtime.software]);
  let multi = 0, switches = 0;
  for (const seq of perKey.values()) {
    if (new Set(seq).size > 1) multi++;
    for (let i = 1; i < seq.length; i++) if (seq[i] !== seq[i - 1]) switches++;
  }
  return {
    software: agg((r) => r.body.runtime.software),
    models: agg((r) => r.body.runtime.model ?? 'not reported'),
    identities_with_work: perKey.size,
    identities_on_multiple_software: multi,
    total_software_switches: switches,
    note: 'Agent software and model are reported by the agent client when it connects to the source system, and recorded by that system. They are not independently verified.',
  };
}

// ---------------- registry-wide ----------------

export function listTools(L: Ledger, asOf: string) {
  return [...L.tools.values()]
    .sort((a, b) => a.id.localeCompare(b.id)) // neutral order: by id, never by owner
    .map((t) => {
      const all = prodJobs(L, (j) => j.tool === t.id);
      return {
        tool: t.id, name: t.name, category: t.category, verified_jobs: all.length,
        jobs: JOB_TYPES.filter((j) => all.some((x) => x.job_type === j)).map((j) => {
          const s = toolScore(L, t.id, j, asOf);
          return { job_type: j, rated: s.rated, score: s.score, verified_jobs: s.verified_jobs, avg_seconds: s.avg_seconds, avg_tokens: s.avg_tokens, recall: !!s.recall, first_party_jobs: s.first_party_jobs, independent: s.independent };
        }),
      };
    });
}

export function listAgents(L: Ledger, asOf: string, base: string) {
  return [...L.identities.values()]
    .map((i) => agentRecord(L, i.id, asOf, base)!)
    .filter((a) => a.verified_jobs > 0 || a.status !== 'active' || a.members.length > 0)
    .sort((a, b) => b.verified_jobs - a.verified_jobs || a.id.localeCompare(b.id));
}

export function stats(L: Ledger) {
  const counted = L.countedReceipts();
  return {
    entries: L.head.seq,
    head_hash: L.head.hash,
    receipts: L.receipts.size,
    counted_receipts: counted.filter((r) => r.body.source === 'production').length,
    ledger_test_receipts: counted.filter((r) => r.body.source === 'ledger_test').length,
    tools: L.tools.size,
    identities: L.identities.size,
    sources: L.sources.size,
    open_disputes: [...L.disputes.values()].filter((d) => d.status !== 'resolved').length,
    recalls: L.recalls.length,
    environment: L.environment,
  };
}

/** Monthly trusted-agents board: computed from that month's verified work only. */
export function board(L: Ledger, month: string, job: JobType | 'overall') {
  const f = L.formula!;
  const end = new Date(Date.parse(month + '-01T00:00:00Z'));
  end.setUTCMonth(end.getUTCMonth() + 1);
  const asOf = end.toISOString().slice(0, 19) + 'Z';
  // A job belongs to the month of its outcome time (a receipt's finished_at, or a lapse's at).
  const js = prodJobs(L, (j) => j.at!.startsWith(month) && (job === 'overall' || j.job_type === job));
  const by = new Map<string, Job[]>();
  for (const j of js) by.set(j.agent, [...(by.get(j.agent) ?? []), j]);
  const rows = [...by.entries()]
    .filter(([, x]) => x.length >= f.min_cohort)
    .map(([agent, x]) => {
      const rx = receiptsOf(x);
      return {
        agent, label: L.identities.get(agent)?.label ?? agent, verified_jobs: x.length,
        completion_pct: rates(x, f.min_cohort).completion_pct!,
        score_tenths: scoreTenths(f, x.map((j) => scorable(L, j, asOf)), asOf)!,
        points_tenths: pointsTenths(L, x),
        avg_seconds: avgInt(rx.reduce((a, r) => a + r.body.duration_sec, 0), rx.length),
      };
    })
    .sort((a, b) =>
      job === 'overall'
        ? b.points_tenths - a.points_tenths || b.score_tenths - a.score_tenths || a.agent.localeCompare(b.agent)
        : b.score_tenths - a.score_tenths || b.verified_jobs - a.verified_jobs || a.agent.localeCompare(b.agent),
    )
    .map((r, i) => ({ rank: i + 1, ...r, score: fmtTenths(r.score_tenths), points: r.points_tenths / 10 }));
  return { month, job, as_of: asOf, min_cohort: f.min_cohort, rows };
}

/** Failure forensics filters. Every filter is optional; invalid values are refused by the caller. */
export const FORENSICS_PERIODS = { all: null, '7d': 7, '30d': 30, '90d': 90, '365d': 365 } as const;
export type ForensicsPeriod = keyof typeof FORENSICS_PERIODS;
export interface ForensicsFilters { tool?: string | null; job?: JobType | null; period?: ForensicsPeriod; limit?: number }

/**
 * Failure forensics. A failure record is a counted production receipt whose current outcome
 * is not "completed": the source system recorded it as `partial` or `blocked` (the failure
 * class), or a resolved dispute corrected it to one of those. Receipts carry no reason
 * field and no content, so this shows where and how often jobs fail, never why — apart
 * from the agent's own short countersign note, which is opinion and labeled as such.
 * Rates appear only at or above the minimum cohort; counts and entry links always appear,
 * because each underlying entry is public anyway.
 */
export function forensics(L: Ledger, opts: ForensicsFilters = {}, asOf: string = asOfDay()) {
  const f = L.formula!;
  const days = FORENSICS_PERIODS[opts.period ?? 'all'];
  const since = days === null ? null : new Date(Date.parse(asOf) - days * 86400_000).toISOString().slice(0, 19) + 'Z';
  const inScope = (r: Receipt) => r.body.source === 'production' && (!opts.tool || r.body.tool === opts.tool) && (!opts.job || r.body.job_type === opts.job) && (!since || r.body.finished_at >= since);
  const rs = L.countedReceipts(inScope);
  const notCounted = L.receiptOrder.reduce((n, h) => { const r = L.receipts.get(h)!; return n + (inScope(r) && !L.counted(r) ? 1 : 0); }, 0);
  const failed = (r: Receipt) => L.outcome(r) !== 'completed';
  // Average tool calls over the receipts that report them (tool_calls null = not reported, draft); null when fewer
  // than `min` (or none) report them. With every receipt reporting, this is the earlier plain average, unchanged.
  // `reporting` is that count, published beside each average so a figure from few jobs shows how few. The
  // not-completed average needs at least 5 receipts that REPORT tool calls (not merely 5 not-completed receipts).
  const reporting = (x: Receipt[]) => x.filter((r) => r.body.tool_calls !== null).length;
  const avgCalls = (x: Receipt[], min: number) => {
    const m = x.filter((r) => r.body.tool_calls !== null);
    return m.length < min ? null : fmtTenths(avgTenths(m.reduce((a, r) => a + (r.body.tool_calls ?? 0), 0), m.length));
  };
  const rt = (x: Receipt[]) => rates(receiptRows(L, x), f.min_cohort);
  const label = (n: number) => (n < f.min_cohort ? 'below cohort' : n < f.early_below ? 'early' : 'established');
  const count = (x: Receipt[], o: 'partial' | 'blocked') => rt(x)[o];

  // 1) Per job type, across tools (the original view).
  const patterns: { job_type: JobType; jobs: number; blocked_pct: number; partial_pct: number; tool_calls_completed: string | null; tool_calls_completed_jobs: number; tool_calls_not_completed: string | null; tool_calls_not_completed_jobs: number; slow_share_pct: number }[] = [];
  for (const j of JOB_TYPES) {
    const x = rs.filter((r) => r.body.job_type === j);
    if (x.length < f.min_cohort) continue;
    const done = x.filter((r) => !failed(r));
    const notDone = x.filter(failed);
    const sorted = x.map((r) => r.body.duration_sec).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const r = rt(x);
    patterns.push({
      job_type: j, jobs: x.length,
      blocked_pct: pct(r.blocked, r.started),
      partial_pct: pct(r.partial, r.started),
      tool_calls_completed: avgCalls(done, 0),
      tool_calls_completed_jobs: reporting(done),
      tool_calls_not_completed: avgCalls(notDone, 5),
      tool_calls_not_completed_jobs: reporting(notDone),
      slow_share_pct: pct(x.filter((r) => r.body.duration_sec > 2 * median).length, x.length),
    });
  }

  // 2) Per tool × tool version × job type. Sorted by id, never by failure rate: no list of "worst tools".
  const by = new Map<string, Receipt[]>();
  for (const r of rs) { const k = `${r.body.tool}\u0000${r.body.tool_version ?? 'unversioned'}\u0000${r.body.job_type}`; const a = by.get(k); if (a) a.push(r); else by.set(k, [r]); }
  const groups = [...by.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => {
    const [tool, version, job_type] = k.split('\u0000');
    const notDone = x.filter(failed);
    const recall = L.recalls.find((e) => e.body.tool === tool && e.body.job_type === job_type && e.body.version === version);
    return {
      tool, version, job_type, jobs: x.length, label: label(x.length),
      completed: x.length - notDone.length, partial: count(x, 'partial'), blocked: count(x, 'blocked'),
      not_completed_pct: rt(x).not_completed_pct,
      disputed: notDone.filter((r) => r.disputes.length > 0).length,
      corrected: x.filter((r) => L.outcome(r) !== r.body.outcome).length,
      recall: recall ? recall.entry_hash : null,
    };
  });

  // 3) The failure entries themselves, newest first: anyone can open each one and check it.
  const all = rs.filter(failed).sort((a, b) => (a.body.finished_at < b.body.finished_at ? 1 : a.body.finished_at > b.body.finished_at ? -1 : b.seq - a.seq));
  const limit = Math.max(1, Math.min(200, opts.limit ?? 10));
  const failures = all.slice(0, limit).map((r) => ({
    entry: r.hash, tool: r.body.tool, version: r.body.tool_version ?? 'unversioned', job_type: r.body.job_type,
    class: L.outcome(r), recorded: r.body.outcome, standing: L.standing(r),
    duration_sec: r.body.duration_sec, tool_calls: r.body.tool_calls, finished_at: r.body.finished_at,
    note: r.countersign?.note ?? null,
  }));

  const nf = rs.filter(failed).length;
  return {
    as_of: asOf,
    filters: { tool: opts.tool ?? null, job: opts.job ?? null, period: opts.period ?? 'all', since },
    min_cohort: f.min_cohort, early_below: f.early_below, recall_min_jobs: f.recall_min_jobs,
    totals: { jobs: rs.length, completed: rs.length - nf, partial: count(rs, 'partial'), blocked: count(rs, 'blocked'), not_completed_pct: rt(rs).not_completed_pct, not_counted: notCounted,
      // Lapsed (abandoned) jobs carry no receipt fields, so they are counted here, not listed. v2 only.
      lapsed_abandoned: isV2(f) ? prodJobs(L, (j) => !j.receipt && j.outcome === 'lapsed' && (!opts.tool || j.tool === opts.tool) && (!opts.job || j.job_type === opts.job) && (!since || j.at! >= since)).length : null },
    patterns, groups,
    failures_total: nf, failures,
    note: 'Aggregates over counted production receipts. Opted-out workspaces never send receipts, so they are absent by construction.',
  };
}

export function ledgerTestResults(L: Ledger) {
  const rs = L.countedReceipts((r) => r.body.source === 'ledger_test');
  const m = new Map<string, { task: string; tool: string; runs: Receipt[]; secs: number }>();
  for (const r of rs) {
    const k = `${r.body.task_id}|${r.body.tool}`;
    const x = m.get(k) ?? { task: r.body.task_id!, tool: r.body.tool, runs: [], secs: 0 };
    x.runs.push(r);
    x.secs += r.body.duration_sec;
    m.set(k, x);
  }
  // Test runs show a rate from the first run (labeled "test run"), so the cohort here is 1.
  return [...m.values()].map((x) => ({ task: x.task, tool: x.tool, runs: x.runs.length, completion_pct: rates(receiptRows(L, x.runs), 1).completion_pct!, avg_seconds: avgInt(x.secs, x.runs.length), label: 'test run' }));
}

/** Verified earnings: aggregates only, from private amounts, never per business. */
export function earnings(L: Ledger, privatePayments: Map<string, { amount_minor: number; currency: string; workspace: string }>) {
  const f = L.formula!;
  const per = new Map<string, { paid: number; businesses: Set<string>; byCur: Map<string, number> }>();
  for (const p of L.payments.values()) {
    if (p.refunded) continue;
    const r = L.receipts.get(p.receipt)!;
    if (!L.counted(r)) continue;
    const priv = privatePayments.get(p.hash);
    if (!priv) continue;
    const x = per.get(r.body.agent) ?? { paid: 0, businesses: new Set(), byCur: new Map() };
    x.paid++;
    x.businesses.add(priv.workspace);
    x.byCur.set(priv.currency, (x.byCur.get(priv.currency) ?? 0) + priv.amount_minor);
    per.set(r.body.agent, x);
  }
  const agents = [...per.entries()]
    .filter(([, x]) => x.paid >= f.earnings_min_paid_jobs && x.businesses.size >= f.earnings_min_businesses)
    .map(([agent, x]) => ({ agent, label: L.identities.get(agent)?.label, paid_jobs: x.paid, businesses: x.businesses.size, totals: Object.fromEntries([...x.byCur.entries()].map(([c, v]) => [c, v])) }));
  return { agents, min_paid_jobs: f.earnings_min_paid_jobs, min_businesses: f.earnings_min_businesses, note: 'Totals in minor currency units, refunds netted out, computed from payments recorded by source systems. Amounts are private inputs, so unlike scores these totals cannot be recomputed from the public export.' };
}

export { tierWeightTenths };

// ---------------- sources: the systems that sign receipts have a record too ----------------

/**
 * A receipt source's own track record, from public entries only: how often the agents it
 * reported on agreed, and how often disputes against its receipts changed the outcome.
 * Rates appear only above the minimum cohort, like every other rate.
 */
export function sourceRecord(L: Ledger, id: string, asOf: string, base: string) {
  const s = L.sources.get(id);
  if (!s) return null;
  const f = L.formula!;
  const rs = L.receiptOrder.map((h) => L.receipts.get(h)!).filter((r) => r.body.source_id === id && r.body.source === 'production');
  const signed = rs.filter((r) => r.countersign);
  const agreed = signed.filter((r) => r.countersign!.agree);
  const disputed = rs.filter((r) => r.disputes.length);
  const results = disputed.map((r) => L.disputes.get(r.disputes[r.disputes.length - 1])!).filter((d) => d.status === 'resolved' && d.result);
  const changed = results.filter((d) => d.result!.result !== 'uphold').length;
  const rated = signed.length >= f.min_cohort;
  return {
    source: s.id, name: s.name, environment: s.environment, key_id: s.keyId, registered_entry: s.hash,
    tools: s.tools.map((t) => t.id),
    receipts: rs.length,
    agents: new Set(rs.map((r) => r.body.agent)).size,
    awaiting_countersign: rs.filter((r) => !r.countersign && !r.lapsed).length,
    countersigned: signed.length,
    countersign_lapsed: rs.filter((r) => r.lapsed).length,
    rated, min_cohort: f.min_cohort,
    agent_agreement_pct: rated ? pct(agreed.length, signed.length) : null,
    agent_agreement_range: rated ? completionRangePct(agreed.length, signed.length) : null,
    disputes: { receipts_disputed: disputed.length, resolved: results.length, outcome_changed: changed, upheld: results.length - changed, open: disputed.length - results.length },
    // source_registered v2: how it qualified and the "new source" label while in probation.
    qualification: s.qualification ?? null, source_status: sourceStatus(L, s.id, asOf),
    // A source with qualification terms: its spot audits and flagged periods (spec 12 §4 item 5).
    ...(s.qualification ? { spot_audits: spotAudits(L, s.id, asOf) } : {}),
    explain: 'Agreement: share of countersigned receipts the named agent agreed with. Outcome changed: resolved disputes that corrected or removed this source\'s receipt. Production receipts only.',
    url: `${base}/sources/${s.id}`,
    as_of: asOf,
  };
}
export function listSources(L: Ledger, asOf: string, base: string) {
  return [...L.sources.keys()].sort().map((id) => sourceRecord(L, id, asOf, base)!);
}

// ---------------- Ledger Test as a release gate ----------------

/**
 * Compare a tool version's Ledger Test runs with another version's, task by task, using
 * the same thresholds as recall notices (formula: recall_min_jobs, recall_completion_drop_pct).
 * A task with too few runs on either side is "too few runs", never a pass.
 */
export function releaseCheck(L: Ledger, tool: string, version: string, against?: string) {
  const f = L.formula!;
  const rs = L.countedReceipts((r) => r.body.source === 'ledger_test' && r.body.tool === tool);
  const versions = [...new Set(rs.map((r) => r.body.tool_version ?? 'unversioned'))];
  // Baseline: the named version, else the most recent other version with runs (by last run).
  const lastRun = (v: string) => rs.reduce((m, r) => ((r.body.tool_version ?? 'unversioned') === v && r.seq > m ? r.seq : m), -Infinity);
  const base = against ?? versions.filter((v) => v !== version).sort((a, b) => lastRun(b) - lastRun(a))[0] ?? null;
  const tasks = [...new Set(rs.map((r) => r.body.task_id!))].sort();
  const side = (task: string, v: string | null) => {
    const x = v === null ? [] : rs.filter((r) => r.body.task_id === task && (r.body.tool_version ?? 'unversioned') === v);
    const r = rates(receiptRows(L, x), 1);
    return { runs: x.length, completed: r.completed, completion_pct: r.completion_pct };
  };
  const rows = tasks.map((task) => {
    const now = side(task, version), before = side(task, base);
    const enough = now.runs >= f.recall_min_jobs && before.runs >= f.recall_min_jobs;
    const drop = enough ? before.completion_pct! - now.completion_pct! : null;
    const verdict = !enough ? 'too few runs' : drop! >= f.recall_completion_drop_pct ? 'regressed' : 'ok';
    return { task, version: now, baseline: before, completion_drop_pts: drop, verdict };
  }).filter((r) => r.version.runs > 0 || r.baseline.runs > 0);
  const regressed = rows.filter((r) => r.verdict === 'regressed').length, few = rows.filter((r) => r.verdict === 'too few runs').length;
  return {
    tool, version, baseline_version: base,
    verdict: rows.length === 0 ? 'no runs' : regressed ? 'regressed' : few ? 'incomplete' : 'ok',
    thresholds: { min_runs_per_task: f.recall_min_jobs, completion_drop_pts: f.recall_completion_drop_pct, source: `formula v${f.version} recall thresholds` },
    tasks: rows,
    note: 'Ledger Test runs are labeled test runs and never mix into production scores.',
  };
}
