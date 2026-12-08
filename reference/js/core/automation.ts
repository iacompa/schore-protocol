// Operator follow-ups the ledger appends on its own: panel draws, dispute resolutions
// and recall notices. Each is a signed entry, so readers can check them instead of
// trusting the server's internal state.
import { canonical, sha256hex } from './crypto.ts';
import { pct, scoreTenths } from './formula.ts';
import { SPOT_AUDIT, type JobType, type Outcome } from './schema.ts';
import { OUTCOME_ORDER, claimDeadline, countersignDeadline, jobDeadline, spotAuditSelected, windowDays, type Ledger } from './state.ts';

export interface FollowUp { kind: string; body: Record<string, unknown> }

/** The public seeded draw (spec 06 §3 item 2): sort eligible ids by SHA-256(seed + ":" + id) hex, take the first n. */
export function drawPanel(seed: string, eligible: string[], n: number): string[] {
  return eligible.map((id) => ({ id, k: sha256hex(seed + ':' + id) })).sort((a, b) => (a.k < b.k ? -1 : 1)).slice(0, n).map((x) => x.id);
}

export function followUps(L: Ledger, now: string): FollowUp[] {
  const f = L.formula;
  if (!f || !L.operatorPub) return [];
  const out: FollowUp[] = [];

  // Started jobs whose completion window closed with no outcome receipt: lapsed (abandoned).
  // Oldest start first, before any countersign lapse.
  for (const h of L.startOrder) {
    const st = L.starts.get(h)!;
    if (!st.receipt && !st.lapse && now >= jobDeadline(st))
      out.push({ kind: 'job_lapsed', body: { v: 1, start: st.hash, agent: st.body.agent, complete_days: st.body.terms.complete_days, at: now } });
  }

  // Countersign windows that have closed, oldest receipt first (spec 02 §3.3).
  for (const h of L.receiptOrder) {
    const r = L.receipts.get(h)!;
    if (!r.countersign && !r.lapsed && now >= countersignDeadline(r))
      out.push({ kind: 'countersign_lapsed', body: { v: 1, receipt: r.hash, agent: r.body.agent, window_days: windowDays(r), at: now } });
  }

  // Every receipt the public draw selects gets a spot-audit request, so the operator cannot choose which
  // sources or jobs are audited (spec 12 §4 item 5.1). Oldest receipt first.
  for (const h of L.receiptOrder) {
    const r = L.receipts.get(h)!;
    if (L.auditByReceipt.has(h)) continue;
    const rate = L.auditRatePpm(r.body.source_id, r.recorded_at);
    if (rate !== null && rate > 0 && spotAuditSelected(h, rate))
      out.push({ kind: 'spot_audit_request', body: { v: 1, receipt: h, source_id: r.body.source_id, answer_days: SPOT_AUDIT.answer_days, at: now } });
  }

  for (const d of L.disputes.values()) {
    // The target is a receipt or a job lapse; panel weights use its job type either way.
    const t = L.disputeTarget(d.target)!;
    if (d.status === 'expired') continue;
    // A dispute on an attested receipt unresolved 30 days into its round closes as unresolved (spec 06 §7.1).
    if (d.status !== 'resolved' && L.disputeExpires(d) && now >= L.disputeDeadline(d)) {
      out.push({ kind: 'dispute_expired', body: { v: 1, dispute: d.hash, round: d.round, at: now } });
      continue;
    }
    if (d.status === 'awaiting_panel') {
      const elig = L.eligibleReviewers(d);
      if (elig.length >= f.panel_size) {
        const seed = d.round === 1 ? d.hash : sha256hex(d.hash + ':round:' + d.round);
        out.push({ kind: 'panel_drawn', body: { v: 1, dispute: d.hash, round: d.round, reviewers: drawPanel(seed, elig, f.panel_size), seed, at: now } });
      }
    } else if (d.status === 'in_review' && d.panel) {
      const weights = d.panel.map((p) => L.reviewerWeightPpm(p, t.job_type));
      const W = weights.reduce((a, b) => a + b, 0);
      const tally = new Map<string, number>();
      const counts = new Map<string, number>();
      d.panel.forEach((p, i) => {
        const dec = d.decisions.get(p);
        if (!dec) return;
        tally.set(dec.decision, (tally.get(dec.decision) ?? 0) + weights[i]);
        counts.set(dec.decision, (counts.get(dec.decision) ?? 0) + 1);
      });
      const all = d.decisions.size === d.panel.length;
      let winner: string | null = null;
      for (const opt of ['uphold', 'correct', 'remove']) {
        if (W > 0 && (tally.get(opt) ?? 0) * 2 > W) winner = opt;
        if (W === 0 && (counts.get(opt) ?? 0) * 2 > d.panel.length) winner = opt;
      }
      if (!winner && all) {
        // No weighted majority: highest weight wins; ties keep the entry as recorded (uphold).
        let best = -1;
        for (const opt of ['uphold', 'correct', 'remove']) {
          const w = W > 0 ? tally.get(opt) ?? 0 : counts.get(opt) ?? 0;
          if (w > best) { best = w; winner = opt; }
        }
      }
      if (winner) {
        let corrected: Outcome | null = null;
        if (winner === 'correct') {
          const c = new Map<Outcome, number>();
          for (const dec of d.decisions.values()) if (dec.decision === 'correct' && dec.corrected) c.set(dec.corrected, (c.get(dec.corrected) ?? 0) + 1);
          let best = 0;
          for (const o of OUTCOME_ORDER) if ((c.get(o) ?? 0) > best) { best = c.get(o)!; corrected = o; }
        }
        const decided = d.panel.filter((p) => d.decisions.has(p));
        out.push({
          kind: 'dispute_resolved',
          body: { v: 1, dispute: d.hash, round: d.round, result: winner, corrected_outcome: corrected, decisions: decided.map((p) => d.decisions.get(p)!.hash), weights_ppm: decided.map((p) => weights[d.panel!.indexOf(p)]), at: now },
        });
      }
    }
  }

  // Claims (spec 06 §7): a 30-day deadline, and a panel drawn by the same public seeded rule as disputes.
  for (const h of L.claimOrder) {
    const c = L.claims.get(h)!;
    if (c.resolved) continue;
    if (now >= claimDeadline(c)) {
      out.push({ kind: 'claim_expired', body: { v: 1, claim: c.hash, at: now } });
      continue;
    }
    if (c.panel) continue;
    const elig = L.eligibleClaimReviewers(c);
    if (elig.length >= f.panel_size) {
      const seed = c.hash;
      out.push({ kind: 'claim_panel_drawn', body: { v: 1, claim: c.hash, reviewers: drawPanel(seed, elig, f.panel_size), seed, at: now } });
    }
  }

  // Recall scan: the newest tool version against the one before it, per job type.
  const groups = new Map<string, Map<string, { first: number; items: { outcome: Outcome; ratings: any; finished_at: string }[] }>>();
  for (const r of L.countedReceipts((x) => x.body.source === 'production' && x.body.tool_version !== null)) {
    const g = `${r.body.tool}|${r.body.job_type}`;
    const m = groups.get(g) ?? new Map();
    const v = m.get(r.body.tool_version!) ?? { first: r.seq, items: [] };
    v.items.push({ outcome: L.outcome(r), ratings: r.countersign?.ratings ?? null, finished_at: r.body.finished_at });
    m.set(r.body.tool_version!, v);
    groups.set(g, m);
  }
  for (const [g, versions] of groups) {
    if (versions.size < 2) continue;
    const ordered = [...versions.entries()].sort((a, b) => a[1].first - b[1].first);
    const [latestV, latest] = ordered[ordered.length - 1];
    const [prevV, prev] = ordered[ordered.length - 2];
    if (latest.items.length < f.recall_min_jobs || prev.items.length < f.recall_min_jobs) continue;
    const [tool, job] = g.split('|');
    if (L.recallKeys.has(`${tool}|${job}|${latestV}`)) continue;
    const s1 = scoreTenths(f, latest.items, now)!, s0 = scoreTenths(f, prev.items, now)!;
    const c1 = pct(latest.items.filter((i) => i.outcome === 'completed').length, latest.items.length);
    const c0 = pct(prev.items.filter((i) => i.outcome === 'completed').length, prev.items.length);
    if (s0 - s1 >= f.recall_score_drop_tenths || c0 - c1 >= f.recall_completion_drop_pct) {
      out.push({
        kind: 'recall_notice',
        body: { v: 1, tool, job_type: job as JobType, version: latestV, previous_version: prevV, jobs: latest.items.length, score_tenths: s1, previous_score_tenths: s0, completion_pct: c1, previous_completion_pct: c0, formula_version: f.version, at: now },
      });
    }
  }
  return out;
}

/** Entries the operator appends on its own; every reader can re-derive each one (spec 03 §3.4). */
export const FOLLOW_UP_KINDS = new Set(['spot_audit_request', 'panel_drawn', 'dispute_resolved', 'recall_notice', 'countersign_lapsed', 'job_lapsed', 'dispute_expired', 'claim_panel_drawn', 'claim_expired']);

/**
 * Is this operator follow-up exactly one the rules compute from the state just before it?
 * Call before applying the entry. A hand-picked panel, an invented dispute result or
 * recall, or an early lapse is refused.
 */
export function isExpectedFollowUp(L: Ledger, kind: string, body: { at: string }): boolean {
  const want = canonical(body);
  return followUps(L, body.at).some((f) => f.kind === kind && canonical(f.body) === want);
}

/**
 * Follow-ups that are due but missing: panels that could be drawn and disputes that could
 * be resolved, countersign windows and job completion windows closed by `now`. Recall notices are left out: they
 * depend on the operator's clock through decay, so their absence is not decidable from the
 * chain alone. Call with the state after an entry and its follow-ups, and that entry's time.
 */
export function missingFollowUps(L: Ledger, now: string): FollowUp[] {
  return followUps(L, now).filter((f) => f.kind !== 'recall_notice');
}
