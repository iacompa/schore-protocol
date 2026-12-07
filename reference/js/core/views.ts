// Public projections. Every public number (feed, check call, badge, page) comes
// from these functions, so the surfaces cannot disagree with one another.
import { keyIdFromPub } from './crypto.ts';
import { avgInt, avgTenths, completionRangePct, fmtTenths, pct, scoreTenths, tierWeightTenths, type Scorable } from './formula.ts';
import { JOB_TYPES, type JobType } from './schema.ts';
import type { Identity, Ledger, Receipt } from './state.ts';

export const asOfDay = (d = new Date()) => d.toISOString().slice(0, 10) + 'T00:00:00Z';

const scorable = (L: Ledger, r: Receipt): Scorable => ({ outcome: L.outcome(r), ratings: r.countersign?.ratings ?? null, finished_at: r.body.finished_at });

export interface JobScore {
  job_type: JobType;
  rated: boolean;
  label: 'not yet rated' | 'early' | 'established';
  score: string | null;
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
  latest_note: string | null;
  recall: { version: string; previous_version: string; entry: string } | null;
}

/** THE scorecard function. Production, counted receipts only; below the minimum cohort there is no score. */
export function jobScore(L: Ledger, rs: Receipt[], job: JobType, asOf: string, tool?: string): JobScore {
  const f = L.formula!;
  const n = rs.length;
  const completed = rs.filter((r) => L.outcome(r) === 'completed');
  const tok = rs.filter((r) => r.body.tokens !== null);
  const rated = n >= f.min_cohort;
  let latest_note: string | null = null;
  for (let i = rs.length - 1; i >= 0 && !latest_note; i--) latest_note = rs[i].countersign?.note ?? null;
  const recallE = tool ? [...L.recalls].reverse().find((e) => e.body.tool === tool && e.body.job_type === job) : undefined;
  const newest = rs.length ? rs[rs.length - 1].body.tool_version : null;
  return {
    job_type: job,
    rated,
    label: !rated ? 'not yet rated' : n < f.early_below ? 'early' : 'established',
    score: rated ? fmtTenths(scoreTenths(f, rs.map((r) => scorable(L, r)), asOf)) : null,
    verified_jobs: n,
    completion_pct: rated ? pct(completed.length, n) : null,
    completion_range: rated ? completionRangePct(completed.length, n) : null,
    sources: new Set(rs.map((r) => r.body.source_id)).size,
    first_party_jobs: rs.filter((r) => L.firstParty(r)).length,
    independent: rs.filter((r) => !L.firstParty(r)).length >= f.min_cohort,
    avg_seconds: rated ? avgInt(rs.reduce((a, r) => a + r.body.duration_sec, 0), n) : null,
    avg_tool_calls: rated ? fmtTenths(avgTenths(rs.reduce((a, r) => a + r.body.tool_calls, 0), n)) : null,
    avg_tokens: rated && tok.length ? avgInt(tok.reduce((a, r) => a + (r.body.tokens ?? 0), 0), tok.length) : null,
    tokens_measured_jobs: tok.length,
    latest_note: rated ? latest_note : null,
    recall: recallE && recallE.body.version === newest ? { version: recallE.body.version, previous_version: recallE.body.previous_version, entry: recallE.entry_hash } : null,
  };
}

const prod = (L: Ledger, extra: (r: Receipt) => boolean) => L.countedReceipts((r) => r.body.source === 'production' && extra(r));

export function toolScore(L: Ledger, tool: string, job: JobType, asOf: string): JobScore {
  return jobScore(L, prod(L, (r) => r.body.tool === tool && r.body.job_type === job), job, asOf, tool);
}

export function toolCard(L: Ledger, tool: string, asOf: string) {
  const t = L.tools.get(tool);
  if (!t) return null;
  const all = prod(L, (r) => r.body.tool === tool);
  const jobs = JOB_TYPES.filter((j) => all.some((r) => r.body.job_type === j)).map((j) => toolScore(L, tool, j, asOf));
  const versions = new Map<string, Receipt[]>();
  for (const r of all) {
    const v = r.body.tool_version ?? 'unversioned';
    versions.set(v, [...(versions.get(v) ?? []), r]);
  }
  const pending = L.receiptOrder.map((h) => L.receipts.get(h)!).filter((r) => r.body.tool === tool && !L.counted(r) && r.body.source === 'production').length;
  const tests = L.countedReceipts((r) => r.body.tool === tool && r.body.source === 'ledger_test').length;
  return {
    tool: t.id, name: t.name, category: t.category, reported_by: t.sources,
    first_party_sources: t.sources.filter((sid) => L.sources.get(sid)?.tools.find((x) => x.id === t.id)?.first_party),
    verified_jobs: all.length, agents: new Set(all.map((r) => r.body.agent)).size,
    jobs,
    versions: [...versions.entries()].map(([version, rs]) => ({
      version, verified_jobs: rs.length,
      completion_pct: rs.length >= L.formula!.min_cohort ? pct(rs.filter((r) => L.outcome(r) === 'completed').length, rs.length) : null,
      score: rs.length >= L.formula!.min_cohort ? fmtTenths(scoreTenths(L.formula!, rs.map((r) => scorable(L, r)), asOf)) : null,
    })),
    not_counted: pending,
    ledger_test_runs: tests,
    as_of: asOf,
    formula_version: L.formula!.version,
    min_cohort: L.formula!.min_cohort,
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
  };
}

// ---------------- agents ----------------

export function statement(L: Ledger, i: Identity): string {
  const rs = L.countedReceipts((r) => r.body.agent === i.id && r.body.source === 'production');
  if (rs.length < L.formula!.min_cohort) return `${i.label} — new on Schore — not enough verified work yet`;
  const done = rs.filter((r) => L.outcome(r) === 'completed').length;
  return `${i.label} — ${rs.length.toLocaleString('en-US')} verified jobs · ${pct(done, rs.length)}% completed · on Schore`;
}

/** Plain, factual strengths line: where the record is rated, with the range; where it is not yet. */
export function summaryLine(byType: { job_type: string; verified_jobs: number; completed: number }[], minCohort: number): string {
  const fmt = (n: number) => n.toLocaleString('en-US');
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
  const all = L.receiptOrder.map((h) => L.receipts.get(h)!).filter((r) => r.body.agent === id);
  const rs = all.filter((r) => L.counted(r) && r.body.source === 'production');
  const rated = rs.length >= f.min_cohort;
  const done = rs.filter((r) => L.outcome(r) === 'completed');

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
    const x = rs.filter((r) => r.body.job_type === j);
    return { job_type: j, verified_jobs: x.length, completed: x.filter((r) => L.outcome(r) === 'completed').length, sources: new Set(x.map((r) => r.body.source_id)).size, difficulty_tier: f.difficulty_tier[j] };
  }).filter((x) => x.verified_jobs > 0);
  const tools = new Map<string, { jobs: number; completed: number }>();
  for (const r of rs) {
    const t = tools.get(r.body.tool) ?? { jobs: 0, completed: 0 };
    t.jobs++;
    if (L.outcome(r) === 'completed') t.completed++;
    tools.set(r.body.tool, t);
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
    label_quality: !rated ? 'not yet rated' : rs.length < f.early_below ? 'early' : 'established',
    // Thresholds stated with the record, so a reader can see why it is (not yet) rated.
    min_cohort: f.min_cohort, early_below: f.early_below,
    verified_jobs: rs.length,
    completion_pct: rated ? pct(done.length, rs.length) : null,
    completion_range: rated ? completionRangePct(done.length, rs.length) : null,
    score: rated ? fmtTenths(scoreTenths(f, rs.map((r) => scorable(L, r)), asOf)) : null,
    // How many independent systems reported this work. One source behind everything is weaker evidence.
    sources: { count: new Set(rs.map((r) => r.body.source_id)).size, ids: [...new Set(rs.map((r) => r.body.source_id))].sort() },
    summary_line: summaryLine(byType, f.min_cohort),
    weighted_points: rs.reduce((a, r) => a + (L.outcome(r) === 'completed' ? tierWeightTenths(f, r.body.job_type) : 0), 0) / 10,
    // Averages are aggregates: none below the minimum cohort (spec 05 §1.2).
    avg_seconds_completed: rated ? avgInt(done.reduce((a, r) => a + r.body.duration_sec, 0), done.length) : null,
    avg_tokens_completed: !rated ? null : avgInt(done.filter((r) => r.body.tokens !== null).reduce((a, r) => a + (r.body.tokens ?? 0), 0), done.filter((r) => r.body.tokens !== null).length),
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
    countersign: countersignHabits(all),
    memberships: orgs,
    members,
    recent: all.slice(-10).reverse().map((r) => ({ entry: r.hash, tool: r.body.tool, job_type: r.body.job_type, outcome: L.outcome(r), standing: L.standing(r), finished_at: r.body.finished_at, runtime: r.body.runtime.software })),
    as_of: asOf,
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
    const m = new Map<string, { jobs: number; completed: number; identities: Set<string>; tokens: number; tokenJobs: number; tools: Set<string> }>();
    for (const r of rs) {
      const k = key(r);
      const x = m.get(k) ?? { jobs: 0, completed: 0, identities: new Set(), tokens: 0, tokenJobs: 0, tools: new Set() };
      x.jobs++;
      if (L.outcome(r) === 'completed') x.completed++;
      x.identities.add(r.body.agent);
      x.tools.add(r.body.tool);
      if (r.body.tokens !== null) { x.tokens += r.body.tokens; x.tokenJobs++; }
      m.set(k, x);
    }
    return [...m.entries()]
      .map(([name, x]) => ({
        name, verified_jobs: x.jobs, identities: x.identities.size, tools: x.tools.size,
        completion_pct: x.jobs >= L.formula!.min_cohort ? pct(x.completed, x.jobs) : null,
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
      const all = prod(L, (r) => r.body.tool === t.id);
      return {
        tool: t.id, name: t.name, category: t.category, verified_jobs: all.length,
        jobs: JOB_TYPES.filter((j) => all.some((r) => r.body.job_type === j)).map((j) => {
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
  const rs = L.countedReceipts((r) => r.body.source === 'production' && r.body.finished_at.startsWith(month) && (job === 'overall' || r.body.job_type === job));
  const by = new Map<string, Receipt[]>();
  for (const r of rs) by.set(r.body.agent, [...(by.get(r.body.agent) ?? []), r]);
  const rows = [...by.entries()]
    .filter(([, x]) => x.length >= f.min_cohort)
    .map(([agent, x]) => {
      const done = x.filter((r) => L.outcome(r) === 'completed');
      return {
        agent, label: L.identities.get(agent)?.label ?? agent, verified_jobs: x.length,
        completion_pct: pct(done.length, x.length),
        score_tenths: scoreTenths(f, x.map((r) => scorable(L, r)), asOf)!,
        points_tenths: done.reduce((a, r) => a + tierWeightTenths(f, r.body.job_type), 0),
        avg_seconds: avgInt(x.reduce((a, r) => a + r.body.duration_sec, 0), x.length),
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
  const rate = (k: number, n: number) => (n >= f.min_cohort ? pct(k, n) : null);
  const label = (n: number) => (n < f.min_cohort ? 'below cohort' : n < f.early_below ? 'early' : 'established');
  const count = (x: Receipt[], o: string) => x.filter((r) => L.outcome(r) === o).length;

  // 1) Per job type, across tools (the original view).
  const patterns: { job_type: JobType; jobs: number; blocked_pct: number; partial_pct: number; tool_calls_completed: string | null; tool_calls_not_completed: string | null; slow_share_pct: number }[] = [];
  for (const j of JOB_TYPES) {
    const x = rs.filter((r) => r.body.job_type === j);
    if (x.length < f.min_cohort) continue;
    const done = x.filter((r) => !failed(r));
    const notDone = x.filter(failed);
    const sorted = x.map((r) => r.body.duration_sec).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    patterns.push({
      job_type: j, jobs: x.length,
      blocked_pct: pct(count(x, 'blocked'), x.length),
      partial_pct: pct(count(x, 'partial'), x.length),
      tool_calls_completed: fmtTenths(avgTenths(done.reduce((a, r) => a + r.body.tool_calls, 0), done.length)),
      tool_calls_not_completed: notDone.length >= 5 ? fmtTenths(avgTenths(notDone.reduce((a, r) => a + r.body.tool_calls, 0), notDone.length)) : null,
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
      not_completed_pct: rate(notDone.length, x.length),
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
    totals: { jobs: rs.length, completed: rs.length - nf, partial: count(rs, 'partial'), blocked: count(rs, 'blocked'), not_completed_pct: rate(nf, rs.length), not_counted: notCounted },
    patterns, groups,
    failures_total: nf, failures,
    note: 'Aggregates over counted production receipts. Opted-out workspaces never send receipts, so they are absent by construction.',
  };
}

export function ledgerTestResults(L: Ledger) {
  const rs = L.countedReceipts((r) => r.body.source === 'ledger_test');
  const m = new Map<string, { task: string; tool: string; runs: number; completed: number; secs: number }>();
  for (const r of rs) {
    const k = `${r.body.task_id}|${r.body.tool}`;
    const x = m.get(k) ?? { task: r.body.task_id!, tool: r.body.tool, runs: 0, completed: 0, secs: 0 };
    x.runs++;
    if (L.outcome(r) === 'completed') x.completed++;
    x.secs += r.body.duration_sec;
    m.set(k, x);
  }
  return [...m.values()].map((x) => ({ task: x.task, tool: x.tool, runs: x.runs, completion_pct: pct(x.completed, x.runs), avg_seconds: avgInt(x.secs, x.runs), label: 'test run' }));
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
  const lastRun = (v: string) => Math.max(...rs.filter((r) => (r.body.tool_version ?? 'unversioned') === v).map((r) => r.seq));
  const base = against ?? versions.filter((v) => v !== version).sort((a, b) => lastRun(b) - lastRun(a))[0] ?? null;
  const tasks = [...new Set(rs.map((r) => r.body.task_id!))].sort();
  const side = (task: string, v: string | null) => {
    const x = v === null ? [] : rs.filter((r) => r.body.task_id === task && (r.body.tool_version ?? 'unversioned') === v);
    const done = x.filter((r) => L.outcome(r) === 'completed').length;
    return { runs: x.length, completed: done, completion_pct: x.length ? pct(done, x.length) : null };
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
