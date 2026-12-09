// The ledger state machine. Every entry is authorized here (who must sign, what
// must already exist) and then folded into derived state. Replaying the chain from
// seq 1 through this same code rebuilds every public number from scratch.
import { canonical, keyIdFromPub, sha256hex, signingMessage, verifySig, type Signature } from './crypto.ts';
import { isV2, type Formula } from './formula.ts';
import { AGENT_CLAIMS, AUDIT_CLAIMS, LAPSE_CLAIMS, RECEIPT_CLAIMS, SPOT_AUDIT, validateBody, WINDOW, type Basis, type JobOutcome, type JobType, type Outcome, OUTCOMES } from './schema.ts';
import { PROFILES } from './profiles.ts';

export interface Entry {
  seq: number;
  kind: string;
  body: any;
  signatures: Signature[];
  recorded_at: string;
  prev_hash: string;
  entry_hash: string;
}

export interface Identity {
  id: string; pub: string; recoveryPub: string; label: string; type: 'agent' | 'org';
  store: { kind: string; name: string }; enrolledAt: string; enrollHash: string;
  status: 'active' | 'compromised' | 'retired';
  retiredAt?: string; retireReason?: string; successor?: string; predecessor?: string; retireHash?: string;
  exposedAt?: string;
}
export interface Source {
  id: string; name: string; pub: string; keyId: string; tools: { id: string; name: string; category: string; first_party: boolean }[]; environment: string; hash: string;
  approvedAt: string;
  /** When the source_registered entry was recorded. */
  registeredAt: string;
  /** source_registered v2 only: how the source qualified (spec 02 §5.1). Absent for a v1 registration. */
  qualification?: { path: 'self_serve' | 'operator'; domain: string | null; probation_days: number; audit_rate_ppm: number; post_probation_audit_rate_ppm: number };
  commitments?: string;
}
/** A party in a chain of work (key id or cp_ pseudonym) and one hiring link (spec 02 §3.8). */
export interface ChainLink { hirer: string; hired: string; relation: string; hirer_sig: Signature | null; source_sig: Signature | null; verified: boolean }
export interface Chain { originator: string; responsible: string; links: ChainLink[] }
export interface Goal { present: boolean; category: string | null }
export interface ToolInfo { id: string; name: string; category: string; sources: string[] }
export interface Countersign { hash: string; agree: boolean; ratings: Receipt['body']['ratings'] | null; note: string | null; signed_at: string }
export interface Receipt {
  hash: string; seq: number; recorded_at: string;
  body: {
    /**
     * 1: legacy receipt with an implicit start. 2: closes the job_started entry named in `start`.
     * 3: terms carry basis and goal; `start` (null only under formula v1) and `chain`.
     */
    v: 1 | 2 | 3;
    start?: string | null;
    chain?: Chain | null;
    receipt_id: string; source_id: string; agent: string; tool: string; tool_version: string | null; job_type: JobType;
    outcome: Outcome; duration_sec: number; tool_calls: number | null; tokens: number | null;
    runtime: { software: string; software_version: string | null; model: string | null };
    proof: string; finished_at: string; source: 'production' | 'ledger_test'; task_id: string | null;
    terms: { profile: string; countersign_days: number; basis?: Basis; goal?: Goal };
    ratings?: { usefulness: number; ease: number; reliability: number };
  };
  countersign?: Countersign;
  /** Set when the agent let the countersign window close (countersign_lapsed entry). */
  lapsed?: { hash: string; at: string };
  /** Window extensions both parties signed (window_extension entries), in chain order. */
  extensions: { hash: string; add_days: number; at: string }[];
  disputes: string[];
  flags: number;
  payment?: string;
  handoffFrom?: string;
  /** Did the public spot-audit draw select this receipt at the rate in force when it was recorded (spec 12 §4 item 5.1)? */
  drawnWhenRecorded?: boolean;
}
export interface Dispute {
  hash: string; target: string; by: string; byRole: 'agent' | 'source' | 'attester'; claim: string; proposed: Outcome | null; evidence_ref: string; at: string;
  round: number; panel: string[] | null; decisions: Map<string, { hash: string; decision: string; corrected: Outcome | null }>;
  /** expired: a dispute on an attested receipt closed unresolved at its 30-day deadline (spec 06 §7.1). */
  status: 'awaiting_panel' | 'in_review' | 'resolved' | 'expired';
  result?: { result: string; corrected: Outcome | null; hash: string; round: number };
  history: { round: number; panel: string[]; result: string; corrected: Outcome | null; hash: string }[];
  appealed: boolean; priorReviewers: Set<string>;
  /** The appeal's `at`, when appealed (as-of reads: the dispute is open again from then until round 2 resolves). */
  appealAt?: string;
}

/** A job_started entry: the job counts from here (spec: started means counted). */
export interface Start {
  hash: string; seq: number; recorded_at: string;
  body: {
    v: 1 | 2; start_id: string; source_id: string; agent: string; tool: string; job_type: JobType; counterparty: string;
    terms: { profile: string; countersign_days: number; complete_days: number; basis?: Basis; goal?: Goal }; started_at: string;
  };
  /** Hash of the v2 receipt that closed this start. */
  receipt?: string;
  /** Hash of the job_lapsed entry, when the completion deadline passed with no receipt. */
  lapse?: string;
}
/**
 * A spot audit (spec 12 §4 item 5): the operator's spot_audit_request for a drawn receipt and, if
 * recorded before the deadline, its spot_audit_result. No result by the deadline is a failed audit.
 * A failed audit can be disputed by the source; a resolved `remove` voids the failure.
 */
export interface Audit {
  hash: string; seq: number; recorded_at: string; receipt: string; source_id: string; answer_days: number;
  result?: { hash: string; seq: number; recorded_at: string; result: 'passed' | 'failed' };
  disputes: string[];
}
/** Deterministic spot-audit draw (spec 12 §4 item 3): anyone can recompute it from the entry hash and the rate. */
export const spotAuditSelected = (entryHash: string, ratePpm: number) =>
  parseInt(sha256hex('schore/spot-audit/v1:' + entryHash).slice(0, 8), 16) % 1_000_000 < ratePpm;
/** A probation period of a qualified source: the first (from approved_at) or one a failed audit started. */
export interface ProbationPeriod { from: string; to: string; reason: 'approval' | 'failed_audit'; audit: string | null }
/** A flagged period of a source: from a failed audit until a passed re-audit (`to` null: still flagged). */
export interface FlagPeriod { from: string; to: string | null; failed: string[]; cleared_by: string | null }

/** A job_lapsed entry: a recorded outcome, "lapsed (abandoned)" in public text. It can be disputed. */
export interface Lapse { hash: string; seq: number; start: string; agent: string; at: string; complete_days: number; disputes: string[] }

/**
 * One normalized row per job (see Ledger.jobs). Every rate is computed from these rows.
 * - terminal: a counted receipt, or a lapse whose last dispute is neither open nor `remove`.
 * - open: a start with no receipt and no lapse, or a receipt awaiting countersign.
 * - not_counted: contested, removed, after exposure, or an excused lapse.
 */
export interface Job {
  /** The start hash, or the receipt hash for a legacy v1 receipt. */
  key: string;
  agent: string; source_id: string; tool: string; job_type: JobType;
  /** Null for a legacy v1 receipt. */
  counterparty: string | null;
  started_at: string | null;
  state: 'open' | 'terminal' | 'not_counted';
  /** The current outcome (a corrected one if corrected); null while open. */
  outcome: JobOutcome | null;
  /** Outcome time: the receipt's finished_at, or the job_lapsed `at`. Null while nothing has ended the job. */
  at: string | null;
  receipt?: Receipt;
  lapse?: Lapse;
  /** False for ledger_test receipts. A start with no receipt is production. */
  production: boolean;
  first_party: boolean;
  /**
   * Formula v2: counted as recorded while a disagreement or a dispute is unresolved (a
   * disagreeing countersign, or an open dispute). Only a resolved dispute changes the job.
   */
  contested: boolean;
  /** seq of the entry that decides the row's order: receipt, else lapse, else start. */
  seq: number;
  /** Completion basis from the job's signed terms; `measured` for receipts and starts before basis existed. */
  basis: Basis;
}

/** A claim_filed entry and its resolution (spec 06 §7). */
export interface Claim {
  hash: string; target: string; by: string; against: string; claim: string; at: string;
  /** agent: against the worker (agent_failed, not_delivered); org: against a hirer (hirer_non_payment, hirer_blocked_work). */
  side: 'agent' | 'org';
  /** unresolved: closed by `claim_expired` at the 30-day deadline (spec 06 §7 item 5). */
  resolved?: { result: 'upheld' | 'not_upheld' | 'unresolved'; at: string; hash: string };
  /** The panel drawn by the public seeded rule (`claim_panel_drawn`), once drawn. */
  panel?: string[];
}
/** An engagement: a signed container for an ongoing pair relationship (spec 05 §10). */
export interface Engagement {
  hash: string; body: { engagement_id: string; parties: [string, string]; pair_kind: string; job_types: JobType[]; cadence: string; notice_days: number; basis: Basis; start: string; at: string };
  state: 'active' | 'paused' | 'ended';
  states: { hash: string; state: 'paused' | 'resumed' | 'ended'; by: string | null; effective_at: string; at: string }[];
  periods: { hash: string; period: number; from: string; to: string; jobs: string[]; counts: Record<string, number>; outcome: string; at: string }[];
}

/** The start a receipt closes: a v2 receipt's `start`, a v3 receipt's non-null `start`; null otherwise. */
export const startOf = (b: { v: number; start?: string | null }): string | null => ((b.v === 2 || b.v === 3) && b.start ? b.start : null);
/** The completion basis named in a receipt's or start's terms (`measured` before basis existed). */
export const basisOf = (t: { basis?: Basis }): Basis => t.basis ?? 'measured';
/**
 * The bytes a chain link's hirer and the receipt's source sign (spec 02 §3.8):
 * UTF-8 of canonical({ t: 'schore/chain-link/v1', receipt_id, source_id, job_type, index, hirer, hired, relation }).
 */
export function chainLinkMessage(r: { receipt_id: string; source_id: string; job_type: string }, index: number, link: { hirer: string; hired: string; relation: string }): Buffer {
  return Buffer.from(canonical({ t: 'schore/chain-link/v1', receipt_id: r.receipt_id, source_id: r.source_id, job_type: r.job_type, index, hirer: link.hirer, hired: link.hired, relation: link.relation }), 'utf8');
}
/** Expected identity types per relation (checked when a party is an enrolled key). */
const RELATION_TYPES: Record<string, [string, string]> = {
  org_hires_org: ['org', 'org'], org_hires_agent: ['org', 'agent'], org_assigns_member: ['org', 'agent'], agent_hires_agent: ['agent', 'agent'],
};
/**
 * The parties a chain binds: the hirer of every verified link (each signed its link). A party named
 * only as `hired` signed nothing on the receipt, so it is not bound, unless it is the worker (who
 * signed the start and countersigns) or itself the hirer of the next verified link.
 */
export const verifiedParties = (c: Chain | null | undefined): Set<string> => {
  const out = new Set<string>();
  for (const l of c?.links ?? []) if (l.verified) out.add(l.hirer);
  return out;
};
/** Hirers of verified links. */
export const verifiedHirers = (c: Chain | null | undefined): Set<string> => new Set((c?.links ?? []).filter((l) => l.verified).map((l) => l.hirer));

/** `missing`: the refusal when this signature is absent, in place of the generic count message. */
type Req = { role: string; pub: string; missing?: string };
/** Refusal for a retirement that names a successor but lacks the successor's own signature (spec 01 §6). */
export const RETIREMENT_NEEDS_SUCCESSOR = "a retirement that names a successor needs the successor's own signature";
/** How far an entry's own claimed time may be from the time it is recorded (window_extension, job_started). */
const CLOCK_SKEW_MS = 10 * 60_000;

/**
 * Countersign window (spec 02 §3.3). The job's terms fix the window (1–30 days, default
 * 7). Both parties may extend it before it closes (at most twice, 60 days in total).
 * A receipt the named agent has neither agreed nor disagreed with when the window closes
 * lapses: the operator appends a countersign_lapsed entry and the receipt counts as the
 * source reported it, with no ratings. An agent who disagrees after the window can still
 * open a dispute with evidence.
 */
const DAY_MS = 86_400_000;
const isoAt = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
/** The receipt's window in days: its terms plus every extension. */
export const windowDays = (r: Pick<Receipt, 'body' | 'extensions'>) => r.body.terms.countersign_days + r.extensions.reduce((a, x) => a + x.add_days, 0);
/** The instant a receipt's countersign window closes. */
export const countersignDeadline = (r: Pick<Receipt, 'body' | 'extensions' | 'recorded_at'>) => isoAt(Date.parse(r.recorded_at) + windowDays(r) * DAY_MS);

/** The instant a started job lapses (abandoned) with no outcome receipt: recorded_at + complete_days. */
export const jobDeadline = (st: Pick<Start, 'recorded_at' | 'body'>) => isoAt(Date.parse(st.recorded_at) + st.body.terms.complete_days * DAY_MS);

/** The instant a spot audit's answer window closes: the request's recorded_at + answer_days. */
export const auditDeadline = (a: Pick<Audit, 'recorded_at' | 'answer_days'>) => isoAt(Date.parse(a.recorded_at) + a.answer_days * DAY_MS);

export class Ledger {
  operatorPub: string | null = null;
  environment = 'local-dev';
  formula: Formula | null = null;
  formulas: Entry[] = [];
  identities = new Map<string, Identity>();
  recoveryKeys = new Set<string>();
  sources = new Map<string, Source>();
  sourceByKeyId = new Map<string, Source>();
  tools = new Map<string, ToolInfo>();
  receipts = new Map<string, Receipt>();
  receiptOrder: string[] = [];
  starts = new Map<string, Start>();
  startOrder: string[] = [];
  lapses = new Map<string, Lapse>();
  lapseOrder: string[] = [];
  /** spot audits by request hash, in chain order in auditOrder; result hash -> request hash. */
  audits = new Map<string, Audit>();
  auditOrder: string[] = [];
  auditByResult = new Map<string, string>();
  auditByReceipt = new Map<string, string>();
  /** `${org}/${policy_id}` -> acceptance_policy entries, in version order. */
  policies = new Map<string, Entry[]>();
  dedupe = new Set<string>();
  disputes = new Map<string, Dispute>();
  recalls: Entry[] = [];
  recallKeys = new Set<string>();
  subscriptions = new Map<string, { tools: string[]; hash: string; at: string }>();
  memberships: { org: string; member: string; start: string; end?: string; hash: string; endHash?: string }[] = [];
  payments = new Map<string, { hash: string; receipt: string; paid_at: string; refunded?: string }>();
  handoffs: { hash: string; from: string; to: string; receipt: string; at: string }[] = [];
  checkpoints: Entry[] = [];
  /** claim_filed entries by hash (spec 06 §7), in chain order in claimOrder. */
  claims = new Map<string, Claim>();
  claimOrder: string[] = [];
  /** engagements by hash (spec 05 §10), in chain order in engagementOrder. */
  engagements = new Map<string, Engagement>();
  engagementOrder: string[] = [];
  /** reviewer -> party -> decisions that favored that party */
  favors = new Map<string, Map<string, number>>();
  reviewerStats = new Map<string, { decisions: number; withResult: number }>();
  entries: Entry[] = [];
  byHash = new Map<string, Entry>();
  head = { seq: 0, hash: '0'.repeat(64) };

  // ---------- lookups ----------
  identity(id: string) { return this.identities.get(id); }
  partyPub(keyId: string): { pub: string; role: 'agent' | 'source' } | null {
    const i = this.identities.get(keyId);
    if (i) return { pub: i.pub, role: 'agent' };
    const s = this.sourceByKeyId.get(keyId);
    if (s) return { pub: s.pub, role: 'source' };
    return null;
  }

  /**
   * Whether a receipt counts, the same rule as its job row, everywhere: scores, windows,
   * reviewer eligibility, the recall scan and follow-ups.
   * Formula v1: only when both sides agree and nothing open contests it.
   * Formula v2: contested work counts as recorded (a disagreeing countersign or an open
   * dispute); only exposure and a resolved `remove` take it out, and a receipt with no
   * countersign, no countersign lapse and no open dispute is still awaiting the agent.
   */
  /**
   * Whether exposure excludes a job. A job anchored by a job_started is judged at the time the
   * start was recorded: work the agent took on while the key was its own always counts against it,
   * so publishing a key can never erase it. A job with no start (a v1 receipt) is judged at finished_at.
   */
  afterExposure(agent: string, startRecordedAt: string | null, finishedAt: string): boolean {
    const e = this.identities.get(agent)?.exposedAt;
    return !!e && (startRecordedAt ?? finishedAt) >= e;
  }
  receiptAfterExposure(r: Receipt): boolean {
    const sh = startOf(r.body);
    const st = sh ? this.starts.get(sh) : undefined;
    return this.afterExposure(r.body.agent, st ? st.recorded_at : null, r.body.finished_at);
  }
  counted(r: Receipt): boolean {
    // A receipt recorded while its source is flagged by a failed spot audit never counts (spec 12 §4 item 5).
    if (this.receiptInFlaggedPeriod(r)) return false;
    if (isV2(this.formula)) {
      if (this.receiptAfterExposure(r)) return false;
      const lastV2 = this.lastDispute(r.disputes);
      const open = !!lastV2 && lastV2.status !== 'resolved';
      if (lastV2?.status === 'resolved' && lastV2.result?.result === 'remove') return false;
      // A contested attested job that reached its deadline unresolved is not counted (spec 06 §7.1).
      if (lastV2?.status === 'expired') return false;
      return !!r.countersign || !!r.lapsed || open;
    }
    if (!r.countersign && !r.lapsed) return false;
    const last = r.disputes.length ? this.disputes.get(r.disputes[r.disputes.length - 1])! : null;
    if (last && last.status !== 'resolved') return false;
    if (last?.result?.result === 'remove') return false;
    if (r.countersign && !r.countersign.agree && !last?.result) return false;
    if (this.receiptAfterExposure(r)) return false;
    return true;
  }
  /** True when the receipt's source declared it owns, builds or is paid by the receipt's tool (spec 02 §3.6). */
  firstParty(r: Receipt): boolean {
    return !!this.sources.get(r.body.source_id)?.tools.find((t) => t.id === r.body.tool)?.first_party;
  }
  /** Human-readable standing of a receipt. */
  standing(r: Receipt): 'awaiting_countersign' | 'standing' | 'contested' | 'unresolved' | 'corrected' | 'removed' | 'after_exposure' | 'source_flagged' {
    // Exposure first: a receipt finished at or after its key's exposure can never count,
    // so it is never shown as awaiting countersign.
    if (this.receiptAfterExposure(r) && !this.counted(r)) return 'after_exposure';
    // Likewise a receipt recorded while its source was flagged by a failed spot audit.
    if (this.receiptInFlaggedPeriod(r)) return 'source_flagged';
    if (!r.countersign && !r.lapsed) return 'awaiting_countersign';
    const last = r.disputes.length ? this.disputes.get(r.disputes[r.disputes.length - 1])! : null;
    if (last?.status === 'expired') return 'unresolved';
    if (last && last.status !== 'resolved') return 'contested';
    if (last?.result?.result === 'remove') return 'removed';
    if (r.countersign && !r.countersign.agree && !last?.result) return 'contested';
    if (this.receiptAfterExposure(r)) return 'after_exposure';
    return last?.result?.result === 'correct' ? 'corrected' : 'standing';
  }
  outcome(r: Receipt): Outcome {
    const last = r.disputes.length ? this.disputes.get(r.disputes[r.disputes.length - 1]) : undefined;
    return (last?.result?.result === 'correct' && last.result.corrected) || r.body.outcome;
  }
  countedReceipts(filter?: (r: Receipt) => boolean): Receipt[] {
    const out: Receipt[] = [];
    for (const h of this.receiptOrder) {
      const r = this.receipts.get(h)!;
      if (this.counted(r) && (!filter || filter(r))) out.push(r);
    }
    return out;
  }
  jobsInCategory(agent: string, job: JobType): number {
    let n = 0;
    for (const h of this.receiptOrder) {
      const r = this.receipts.get(h)!;
      if (r.body.agent === agent && r.body.job_type === job && r.body.source === 'production' && this.counted(r)) n++;
    }
    return n;
  }
  /**
   * The parties and job type behind a dispute target: a receipt, or a job_lapsed entry (whose
   * parties are those of its start). Null when the hash is neither. Every dispute path reads
   * the target through this helper.
   */
  disputeTarget(hash: string): { kind: 'receipt' | 'lapse' | 'audit'; agent: string; source_id: string; job_type: JobType; disputes: string[] } | null {
    // A spot audit: its result entry, or its request when no result was recorded (a silent failure).
    // Its parties are the audited source and the agent of the audited receipt; its job type is the receipt's.
    const ah = this.auditByResult.get(hash) ?? (this.audits.get(hash) && !this.audits.get(hash)!.result ? hash : undefined);
    if (ah) {
      const a = this.audits.get(ah)!;
      const ar = this.receipts.get(a.receipt)!;
      return { kind: 'audit', agent: ar.body.agent, source_id: a.source_id, job_type: ar.body.job_type, disputes: a.disputes };
    }
    const r = this.receipts.get(hash);
    if (r) return { kind: 'receipt', agent: r.body.agent, source_id: r.body.source_id, job_type: r.body.job_type, disputes: r.disputes };
    const l = this.lapses.get(hash);
    if (l) {
      const st = this.starts.get(l.start)!;
      return { kind: 'lapse', agent: st.body.agent, source_id: st.body.source_id, job_type: st.body.job_type, disputes: l.disputes };
    }
    return null;
  }
  /**
   * The spot-audit draw rate for a receipt of this source, by the receipt's recorded_at (spec 12 §4
   * items 3 and 5.6): the probation rate inside any probation period (the first one, or one a failed
   * audit started), the lower rate otherwise. Null: no terms.
   */
  auditRatePpm(sourceId: string, recordedAt: string): number | null {
    const q = this.sources.get(sourceId);
    if (!q?.qualification) return null;
    return this.probationPeriods(sourceId).some((p) => p.from <= recordedAt && recordedAt < p.to) ? q.qualification.audit_rate_ppm : q.qualification.post_probation_audit_rate_ppm;
  }
  /**
   * A qualified source's probation periods (spec 12 §4 items 2 and 5.6): the first, until approved_at + probation_days, and one
   * from each failed audit (not voided by a resolved `remove`), each probation_days long. Time order.
   */
  private probationCache: { head: string; bySource: Map<string, ProbationPeriod[]> } | null = null;
  probationPeriods(sourceId: string): ProbationPeriod[] {
    const q = this.sources.get(sourceId);
    if (!q?.qualification) return [];
    const key = `${this.head.hash}:${this.formula?.v ?? 0}`;
    if (!this.probationCache || this.probationCache.head !== key) this.probationCache = { head: key, bySource: new Map() };
    const hit = this.probationCache.bySource.get(sourceId);
    if (hit) return hit;
    const len = q.qualification.probation_days * DAY_MS;
    // The first period ends probation_days after approved_at and covers every receipt before that (a
    // receipt cannot precede the registration): it starts at the earlier of approved_at and the registration.
    const first = q.registeredAt < q.approvedAt ? q.registeredAt : q.approvedAt;
    const out: ProbationPeriod[] = [{ from: first, to: isoAt(Date.parse(q.approvedAt) + len), reason: 'approval', audit: null }];
    for (const h of this.auditOrder) {
      const a = this.audits.get(h)!;
      if (a.source_id !== sourceId) continue;
      const f = this.auditFailedAt(a);
      if (f) out.push({ from: f, to: isoAt(Date.parse(f) + len), reason: 'failed_audit', audit: a.hash });
    }
    out.sort((x, y) => (x.from < y.from ? -1 : x.from > y.from ? 1 : 0));
    this.probationCache.bySource.set(sourceId, out);
    return out;
  }
  /**
   * When the audit failed, or null: its `failed` result's recorded_at, or (no result) its deadline,
   * counted only once `at` (default: always) has reached the deadline. A failure voided by its dispute's
   * latest decision, `remove`, is null. A decision stands until an appeal's panel decides (spec 12 §4 item
   * 5.7): a pending appeal changes nothing, so an appeal alone cannot flag a source again.
   */
  /** Is the audit's failure voided: is the latest decision on its dispute (any round decided so far) `remove`? */
  auditRemoved(a: Audit): boolean {
    const last = this.lastDispute(a.disputes);
    return last?.history.at(-1)?.result === 'remove';
  }
  auditFailedAt(a: Audit, at?: string): string | null {
    if (this.auditRemoved(a)) return null;
    if (a.result) return a.result.result === 'failed' ? a.result.recorded_at : null;
    const d = auditDeadline(a);
    return at === undefined || at >= d ? d : null;
  }
  private flagCache: { head: string; bySource: Map<string, FlagPeriod[]> } | null = null;
  /**
   * A source's flagged periods (spec 12 §4 item 5), in time order. A failed audit flags the source from
   * its failure time. A passed audit clears the flag at its result's recorded_at if its request was
   * recorded at or after the latest failure so far (a re-audit). Failures and passes are taken in time
   * order (a silent failure happens at its deadline), a failure first on a tie.
   */
  flagPeriods(sourceId: string): FlagPeriod[] {
    const key = `${this.head.hash}:${this.formula?.v ?? 0}`;
    if (!this.flagCache || this.flagCache.head !== key) this.flagCache = { head: key, bySource: new Map() };
    const hit = this.flagCache.bySource.get(sourceId);
    if (hit) return hit;
    const ev: { t: string; fail: boolean; seq: number; hash: string; rq: string }[] = [];
    for (const h of this.auditOrder) {
      const a = this.audits.get(h)!;
      if (a.source_id !== sourceId) continue;
      const f = this.auditFailedAt(a);
      if (f) ev.push({ t: f, fail: true, seq: a.result?.seq ?? a.seq, hash: a.hash, rq: a.recorded_at });
      else if (a.result?.result === 'passed') ev.push({ t: a.result.recorded_at, fail: false, seq: a.result.seq, hash: a.hash, rq: a.recorded_at });
    }
    ev.sort((x, y) => (x.t < y.t ? -1 : x.t > y.t ? 1 : x.fail !== y.fail ? (x.fail ? -1 : 1) : x.seq - y.seq));
    const out: FlagPeriod[] = [];
    let cur: FlagPeriod | null = null;
    let lastFail = '';
    for (const e of ev) {
      if (e.fail) {
        lastFail = e.t;
        if (!cur) cur = { from: e.t, to: null, failed: [], cleared_by: null };
        cur.failed.push(e.hash);
      } else if (cur && e.rq >= lastFail) {
        cur.to = e.t;
        cur.cleared_by = e.hash;
        out.push(cur);
        cur = null;
      }
    }
    if (cur) out.push(cur);
    this.flagCache.bySource.set(sourceId, out);
    return out;
  }
  /** Whether the source is flagged at instant t. */
  sourceFlaggedAt(sourceId: string, t: string): boolean {
    return this.flagPeriods(sourceId).some((p) => p.from <= t && (p.to === null || t < p.to));
  }
  /**
   * Whether a receipt was recorded, its job finished, or its job's on-ledger start was recorded while its
   * source was flagged: such a receipt never counts, in any read, even after the flag clears (spec 12 §4
   * item 5.4). Judged at the receipt's recorded_at, its finished_at and (a job with a job_started entry) the
   * start's recorded_at, so a receipt held back past the flag, or with a later claimed finish, does not count.
   */
  receiptInFlaggedPeriod(r: Receipt): boolean {
    if (!this.sources.get(r.body.source_id)?.qualification) return false;
    const sid = r.body.source_id;
    // A job with an on-ledger start (job_started) is judged by the start's recorded time too, whatever
    // finish time the receipt claims (spec 12 §4 item 5.4); a job without one keeps the finish-time rule.
    const st = startOf(r.body) ? this.starts.get(startOf(r.body)!) : undefined;
    return this.sourceFlaggedAt(sid, r.recorded_at) || this.sourceFlaggedAt(sid, r.body.finished_at) || (!!st && this.sourceFlaggedAt(sid, st.recorded_at));
  }
  /**
   * Whether a job_started entry was recorded while its source was flagged (spec 12 §4 item 5.4): the job
   * never counts, for or against its agent. Not while open, not as a lapse (abandoned) or a corrected lapse,
   * and not through any receipt that closes it (receiptInFlaggedPeriod).
   */
  startInFlaggedPeriod(st: Start): boolean {
    return !!this.sources.get(st.body.source_id)?.qualification && this.sourceFlaggedAt(st.body.source_id, st.recorded_at);
  }
  /**
   * Whether a job row is a flagged-source job (spec 12 §4 item 5.4): its receipt was recorded, or its job finished,
   * or its start was recorded while its source was flagged. Such a job is in no figure, acceptance-policy figures
   * included (spec 04 §11 items 3 and 4): its disputes and countersign are not counted for or against its agent.
   */
  jobInFlaggedPeriod(j: Job): boolean {
    if (j.receipt) return this.receiptInFlaggedPeriod(j.receipt);
    const st = this.starts.get(j.key);
    return !!st && this.startInFlaggedPeriod(st);
  }

  /** The last dispute on a target, if any. */
  private lastDispute(ds: string[]): Dispute | null {
    return ds.length ? this.disputes.get(ds[ds.length - 1])! : null;
  }

  private jobsCache: { head: string; rows: Job[] } | null = null;
  /**
   * One normalized row per job, in chain order of the entry that decides it (receipt, else
   * lapse, else start). A v2 receipt and its start are one job, keyed by the start hash. A
   * legacy v1 receipt is its own job, keyed by its hash, with no counterparty and no start time.
   */
  jobs(agent?: string): Job[] {
    // Rows depend on the formula body version, so the cache key carries it too.
    const key = `${this.head.hash}:${this.formula?.v ?? 0}`;
    if (!this.jobsCache || this.jobsCache.head !== key) this.jobsCache = { head: key, rows: this.buildJobs() };
    return agent === undefined ? this.jobsCache.rows : this.jobsCache.rows.filter((j) => j.agent === agent);
  }
  private buildJobs(): Job[] {
    const rows: Job[] = [];
    const fp = (source_id: string, tool: string) => !!this.sources.get(source_id)?.tools.find((t) => t.id === tool)?.first_party;
    const v2 = isV2(this.formula);
    const fromReceipt = (r: Receipt, st: Start | null): Job => {
      let state: Job['state'];
      let contested = false;
      // Attested basis (spec 02 §3.7): the completion statement needs the worker's AGREEING countersign.
      // Until it exists the job has no outcome; a disagreement (or a lapsed window) leaves it contested.
      const attestedPending = r.body.v === 3 && r.body.terms.basis === 'attested' && !r.countersign?.agree;
      // A test-run receipt never counts and is never open (open is production only), at every moment.
      if (r.body.source !== 'production') state = 'not_counted';
      // Recorded while its source was flagged by a failed spot audit: never counted (spec 12 §4 item 5).
      else if (this.receiptInFlaggedPeriod(r)) state = 'not_counted';
      else if (!v2) {
        // Formula v1: contested receipts are not counted (unchanged); an attested receipt without agreement never counts.
        const standing = this.standing(r);
        state = attestedPending ? (!r.countersign && !r.lapsed ? 'open' : 'not_counted') : this.counted(r) ? 'terminal' : standing === 'awaiting_countersign' ? 'open' : 'not_counted';
      } else if (r.body.v === 3 && r.body.terms.basis === 'attested' && this.lastDispute(r.disputes)?.status === 'expired') {
        // v2+: a dispute on this attested receipt closed unresolved at the 30-day deadline (spec 06 §7.1), whether or
        // not the worker had agreed: never counted, labelled unresolved.
        state = 'not_counted';
        contested = true;
      } else if (attestedPending && this.lastDispute(r.disputes)?.status !== 'resolved' && !this.receiptAfterExposure(r)) {
        // v2+: open (no outcome, in no rate) until the worker agrees or a dispute about the receipt resolves.
        state = 'open';
        contested = !!r.countersign || !!r.lapsed;
      } else {
        // Formula v2: contested work counts as recorded until a dispute is resolved.
        const last = this.lastDispute(r.disputes);
        const openDispute = !!last && last.status !== 'resolved';
        if (this.receiptAfterExposure(r)) state = 'not_counted';
        else if (last?.status === 'resolved' && last.result?.result === 'remove') state = 'not_counted';
        else if (!r.countersign && !r.lapsed && !openDispute) state = 'open';
        else {
          state = 'terminal';
          contested = openDispute || (!!r.countersign && !r.countersign.agree && !last?.result);
        }
      }
      return {
        key: st ? st.hash : r.hash, agent: r.body.agent, source_id: r.body.source_id, tool: r.body.tool, job_type: r.body.job_type,
        counterparty: st ? st.body.counterparty : null, started_at: st ? st.body.started_at : null,
        state, outcome: state === 'open' ? null : this.outcome(r), at: r.body.finished_at, receipt: r,
        production: r.body.source === 'production', first_party: fp(r.body.source_id, r.body.tool), contested, seq: r.seq,
        basis: basisOf(r.body.terms),
      };
    };
    for (const h of this.receiptOrder) {
      const r = this.receipts.get(h)!;
      if (!startOf(r.body)) rows.push(fromReceipt(r, null));
    }
    for (const h of this.startOrder) {
      const st = this.starts.get(h)!;
      const b = st.body;
      if (st.receipt) { rows.push(fromReceipt(this.receipts.get(st.receipt)!, st)); continue; }
      const base = { key: st.hash, agent: b.agent, source_id: b.source_id, tool: b.tool, job_type: b.job_type, counterparty: b.counterparty, started_at: b.started_at, production: true, first_party: fp(b.source_id, b.tool), contested: false, basis: basisOf(b.terms) };
      // An open start of an exposed key can never become terminal.
      // An open start recorded after its key's exposure can never count; one recorded before stays open.
      // A start recorded while its source was flagged never counts, for or against the agent (spec 12 §4 item 5.4).
      const flagged = this.startInFlaggedPeriod(st);
      if (!st.lapse) { rows.push({ ...base, state: flagged || this.afterExposure(b.agent, st.recorded_at, st.recorded_at) ? 'not_counted' : 'open', outcome: null, at: null, seq: st.seq }); continue; }
      const l = this.lapses.get(st.lapse)!;
      const last = this.lastDispute(l.disputes);
      const openDispute = !!last && last.status !== 'resolved';
      let state: Job['state'] = 'terminal';
      if (flagged) state = 'not_counted'; // a lapse of a start recorded while flagged: not against the agent either
      else if (this.afterExposure(b.agent, st.recorded_at, l.at)) state = 'not_counted'; // judged at the start's recorded time
      else if (!openDispute && last?.result?.result === 'remove') state = 'not_counted'; // excused: leaves the record
      else if (openDispute && !v2) state = 'not_counted'; // v1 rule (lapses only exist in v2 arithmetic anyway)
      // v2: an open dispute leaves the lapse counted as recorded, flagged contested.
      const outcome: JobOutcome = !openDispute && last?.result?.result === 'correct' && last.result.corrected ? last.result.corrected : 'lapsed';
      rows.push({ ...base, state, outcome, at: l.at, lapse: l, contested: state === 'terminal' && openDispute, seq: l.seq });
    }
    return rows.sort((a, b) => a.seq - b.seq);
  }

  /**
   * The entry hashes (receipt, or job_lapsed) of the counted production jobs between both parties
   * (each is the worker, an identity counterparty of the start, or the hirer of a verified chain
   * link) of the given job types whose outcome time is in [from, to), in chain order (spec 02 §9.7).
   */
  pairJobsIn(parties: string[], jobTypes: string[], from: string, to: string): string[] {
    const out: string[] = [];
    for (const j of this.jobs()) {
      if (j.state !== 'terminal' || !j.production || !jobTypes.includes(j.job_type) || j.at! < from || j.at! >= to) continue;
      const on = verifiedParties(j.receipt && j.receipt.body.v === 3 ? j.receipt.body.chain : null);
      on.add(j.agent);
      if (j.counterparty && j.counterparty.startsWith('sc1')) on.add(j.counterparty);
      if (parties.every((p) => on.has(p))) out.push(j.receipt ? j.receipt.hash : j.lapse!.hash);
    }
    return out;
  }

  currentMembership(org: string, member: string) {
    return this.memberships.find((m) => m.org === org && m.member === member && !m.end);
  }

  // ---------- authorization ----------
  private required(kind: string, b: any, at?: string): Req[] | string {
    const op = (): Req[] | string => (this.operatorPub ? [{ role: 'operator', pub: this.operatorPub }] : 'ledger has no genesis entry yet');
    const active = (id: string, what: string): Identity | string => {
      const i = this.identities.get(id);
      if (!i) return `${what} ${id} is not enrolled`;
      if (i.status !== 'active') return `${what} ${id} is ${i.status} and accepts no new entries`;
      return i;
    };
    switch (kind) {
      case 'ledger_genesis':
        return this.operatorPub ? 'genesis already exists' : [{ role: 'operator', pub: b.operator_key }];
      case 'formula_version':
        if (this.formula && b.version <= this.formula.version) return 'formula version must increase';
        if (this.formula && this.formula.v >= 2 && b.v < this.formula.v) return 'formula body version cannot step back';
        return op();
      case 'source_registered': {
        if (this.sources.has(b.source_id)) return `source ${b.source_id} already registered`;
        const kid = keyIdFromPub(b.source_key);
        if (this.sourceByKeyId.has(kid) || this.identities.has(kid)) return 'source key already in use';
        // A self-serve source: one per proven domain. It may list a tool id that operator-path sources already report on
        // (owner decision 2026-12-08, drift row 104: the vendor that proves its domain joins them; which ids it may claim
        // is a write-path rule, spec 12 §2.5 item 2).
        if (b.v === 2 && b.qualification.path === 'self_serve') {
          for (const x of this.sources.values()) if (x.qualification?.domain === b.qualification.domain) return `domain ${b.qualification.domain} already has a self-serve source`;
        }
        // A tool id a self-serve source registered belongs to that source alone from then on: no new source, whatever its
        // path, may report on it. Sources that already reported on it keep their registrations.
        for (const t of b.tools) {
          const owner = this.tools.get(t.id)?.sources.map((id) => this.sources.get(id)!).find((x) => x.qualification?.path === 'self_serve');
          if (owner) return `tool ${t.id} belongs to the self-serve source ${owner.id}; no other source may report on it`;
        }
        const o = op();
        return typeof o === 'string' ? o : [...o, { role: 'source', pub: b.source_key }];
      }
      case 'identity_enrolled': {
        if (b.store.kind === 'one_way')
          return `refused: identity keys may not be born in a one-way store (${b.store.name}). A store the owner can never export from would strand this identity's whole record. Create the key in an exportable store (password manager, OS keychain with export, encrypted key file); you may then copy it into a one-way store as a working copy.`;
        if (b.agent_key === b.recovery_key) return 'recovery key must differ from the working key';
        const id = keyIdFromPub(b.agent_key), rid = keyIdFromPub(b.recovery_key);
        if (this.identities.has(id) || this.recoveryKeys.has(id)) return 'working key already enrolled';
        if (this.identities.has(rid) || this.recoveryKeys.has(rid)) return 'recovery key already in use';
        if (this.sourceByKeyId.has(id)) return 'key already used by a source system';
        return [{ role: 'agent', pub: b.agent_key }, { role: 'recovery', pub: b.recovery_key }];
      }
      case 'receipt': {
        const s = this.sources.get(b.source_id);
        if (!s) return `source ${b.source_id} is not a registered source system`;
        if (!s.tools.some((t) => t.id === b.tool)) return `source ${b.source_id} is not registered to report on tool ${b.tool}`;
        // A start the agent signed while active can still be closed after the agent retires,
        // unless the start was recorded at or after the key's exposure.
        const closable = (): Identity | null => {
          const who = this.identities.get(b.agent);
          const sh = startOf(b);
          const st = sh ? this.starts.get(sh) : undefined;
          if (!who || who.status === 'active' || !st || st.body.agent !== b.agent) return null;
          return this.afterExposure(b.agent, st.recorded_at, st.recorded_at) ? null : who;
        };
        const i = closable() ?? active(b.agent, 'agent');
        if (typeof i === 'string') return i;
        if (b.finished_at < i.enrolledAt) return 'job finished before the agent identity was enrolled';
        if (this.dedupe.has(`r:${b.source_id}:${b.receipt_id}`)) return 'duplicate receipt_id for this source';
        if (b.source === 'ledger_test' && !b.task_id) return 'ledger_test receipts need a task_id';
        if (b.source === 'production' && b.task_id) return 'production receipts carry no task_id';
        const prof = PROFILES[b.terms.profile];
        if (!prof) return `unknown completion profile ${b.terms.profile}`;
        if (prof.job_type !== b.job_type) return `profile ${b.terms.profile} is for ${prof.job_type} jobs, not ${b.job_type}`;
        // Started means counted, enforced: under formula v2 every production job opens with a job_started.
        if (b.v === 1 && b.source === 'production' && isV2(this.formula)) return 'under formula v2 a production receipt must close a job_started (receipt v2)';
        if (b.v === 3 && b.start === null && b.source === 'production' && isV2(this.formula)) return 'under formula v2 or later a receipt v3 must close a job_started (start may be null only under formula v1)';
        if (b.v === 2 && b.source !== 'production') return 'a v2 receipt closes a production job_started; ledger_test receipts are v1';
        if (b.v === 3 && b.start !== null && b.source !== 'production') return 'a v3 receipt that closes a job_started is production; a ledger_test receipt v3 has start null';
        if (startOf(b)) {
          // A v2 or v3 receipt closes a start signed by the same agent key. Nothing can move a job
          // between identities: every field that names a party must match the start.
          const st = this.starts.get(startOf(b)!);
          if (!st) return 'start not found: a v2 receipt must name a job_started entry';
          if (st.body.agent !== b.agent) return 'the start belongs to another agent; a receipt can only close a start signed by the same agent key';
          if (st.body.source_id !== b.source_id) return 'the start was signed by another source';
          if (st.body.tool !== b.tool) return 'the start is for another tool';
          if (st.body.job_type !== b.job_type) return 'the start is for another job type';
          if (st.receipt) return 'this job already has an outcome receipt';
          if (st.lapse) return `job lapsed (abandoned) at ${this.lapses.get(st.lapse)!.at}; to contest it, dispute the lapse with evidence`;
          if (st.body.terms.profile !== b.terms.profile || st.body.terms.countersign_days !== b.terms.countersign_days) return 'receipt terms must equal the terms signed at the start';
          // Basis and goal are fixed when the job starts: a v2 start (which names them) is closed by a v3 receipt with the same values.
          if (b.v === 2 && st.body.v === 2) return 'a job_started v2 (with basis and goal) is closed by a receipt v3';
          if (b.v === 3 && st.body.v !== 2) return 'a receipt v3 closes a job_started v2 (the start must fix basis and goal)';
          if (b.v === 3 && (st.body.terms.basis !== b.terms.basis || canonical(st.body.terms.goal) !== canonical(b.terms.goal))) return 'receipt basis and goal must equal the terms signed at the start';
          if (b.finished_at < st.body.started_at) return 'job finished before it started';
          if (at && Date.parse(b.finished_at) > Date.parse(at) + CLOCK_SKEW_MS) return 'finished_at may be at most 10 minutes after the receipt is recorded';
          // Mirrors the countersign deadline: once the completion window has closed, the job is lapsed (abandoned)
          // whether or not the job_lapsed entry has been appended yet.
          if (at && at >= jobDeadline(st)) return `job's completion window closed at ${jobDeadline(st)}; it is lapsed (abandoned). To contest it, dispute the lapse with evidence.`;
        }
        if (b.v !== 3) return [{ role: 'source', pub: s.pub }];
        const ce = this.chainError(b, s);
        if (ce) return ce;
        // Attested basis: the completion statement is this receipt plus a signature of the party
        // that hired the worker (the last link's hirer, an enrolled key); the agent's agreement is its countersign.
        if (b.terms.basis === 'attested') {
          if (!b.chain) return 'attested basis needs a chain whose last link names the hirer who signs the completion statement';
          const hirer = b.chain.links[b.chain.links.length - 1].hirer;
          const h = active(hirer, 'attesting hirer');
          if (typeof h === 'string') return `attested basis: ${h}`;
          return [{ role: 'source', pub: s.pub }, { role: 'attester', pub: h.pub }];
        }
        return [{ role: 'source', pub: s.pub }];
      }
      case 'job_started': {
        const s = this.sources.get(b.source_id);
        if (!s) return `source ${b.source_id} is not a registered source system`;
        if (!s.tools.some((t) => t.id === b.tool)) return `source ${b.source_id} is not registered to report on tool ${b.tool}`;
        const i = active(b.agent, 'agent');
        if (typeof i === 'string') return i;
        if (b.started_at < i.enrolledAt) return 'job started before the agent identity was enrolled';
        if (this.dedupe.has(`s:${b.source_id}:${b.start_id}`)) return 'duplicate start_id for this source';
        const prof = PROFILES[b.terms.profile];
        if (!prof) return `unknown completion profile ${b.terms.profile}`;
        if (prof.job_type !== b.job_type) return `profile ${b.terms.profile} is for ${prof.job_type} jobs, not ${b.job_type}`;
        // No ledger entry makes a source "the agent's own", so self-dealing is always refused.
        if (b.counterparty === b.agent) return 'counterparty may not be the agent itself';
        // An identity named as counterparty must consent by co-signing, so no ring can be pinned on it.
        let cpSigner: Req[] = [];
        if (b.counterparty.startsWith('sc1')) {
          const c = active(b.counterparty, 'counterparty');
          if (typeof c === 'string') return c;
          cpSigner = [{ role: 'counterparty', pub: c.pub }];
        }
        // Blocks back-dated starts (same rule as window_extension).
        if (at && Math.abs(Date.parse(at) - Date.parse(b.started_at)) > CLOCK_SKEW_MS) return 'started_at must be within 10 minutes of when the start is recorded';
        return [{ role: 'source', pub: s.pub }, { role: 'agent', pub: i.pub }, ...cpSigner];
      }
      case 'job_lapsed': {
        const st = this.starts.get(b.start);
        if (!st) return 'start not found';
        if (st.body.agent !== b.agent) return 'a lapse must name the start\'s agent';
        if (st.receipt) return 'this job already has an outcome receipt';
        if (st.lapse) return 'job already lapsed (abandoned)';
        if (b.complete_days !== st.body.terms.complete_days) return `this job's completion window is ${st.body.terms.complete_days} days`;
        if (b.at < jobDeadline(st)) return 'the job\'s completion window has not closed yet';
        if (at && Math.abs(Date.parse(at) - Date.parse(b.at)) > CLOCK_SKEW_MS) return 'lapse `at` must be within 10 minutes of when it is recorded';
        return op();
      }
      case 'spot_audit_request': {
        const r = this.receipts.get(b.receipt);
        if (!r) return 'receipt not found';
        if (r.body.source_id !== b.source_id) return 'source_id must be the receipt\'s source';
        const rate = this.auditRatePpm(b.source_id, r.recorded_at);
        if (rate === null) return 'spot audits apply only to a source with qualification terms (source_registered version 2)';
        if (!spotAuditSelected(r.hash, rate)) return 'this receipt was not selected by the public spot-audit draw';
        if (this.auditByReceipt.has(r.hash)) return 'this receipt already has a spot-audit request';
        if (b.answer_days !== SPOT_AUDIT.answer_days) return `the answer window is ${SPOT_AUDIT.answer_days} days`;
        if (at && Math.abs(Date.parse(at) - Date.parse(b.at)) > CLOCK_SKEW_MS) return 'follow-up `at` must be within 10 minutes of when it is recorded';
        return op();
      }
      case 'spot_audit_result': {
        const a = this.audits.get(b.request);
        if (!a) return 'spot-audit request not found';
        if (a.result) return 'this spot audit already has a result';
        if (at && at >= auditDeadline(a)) return `the answer window closed at ${auditDeadline(a)}; no answer by then is a failed audit`;
        if (at && Math.abs(Date.parse(at) - Date.parse(b.at)) > CLOCK_SKEW_MS) return 'follow-up `at` must be within 10 minutes of when it is recorded';
        return op();
      }
      case 'acceptance_policy': {
        const o = active(b.org, 'org');
        if (typeof o === 'string') return o;
        if (o.type !== 'org') return 'org key is not an organization identity';
        const prev = this.policies.get(`${b.org}/${b.policy_id}`);
        const want = prev ? prev.length + 1 : 1;
        if (b.version !== want) return `policy version must be ${want}`;
        for (const t of (b.probation?.allowed_profiles ?? []) as string[]) if (!PROFILES[t]) return `unknown completion profile ${t}`;
        return [{ role: 'org', pub: o.pub }];
      }
      case 'countersign': {
        const r = this.receipts.get(b.receipt);
        if (!r) return 'receipt not found';
        if (r.body.agent !== b.agent) return 'only the agent named on the receipt may countersign it';
        if (r.countersign) return 'receipt already countersigned';
        if (r.lapsed || (at && at >= countersignDeadline(r))) return `countersign window closed at ${countersignDeadline(r)}; the receipt counts as reported. To contest it, open a dispute with evidence`;
        if (b.agree === false && b.ratings) return 'a disagreeing countersign carries no ratings';
        const i = active(b.agent, 'agent');
        return typeof i === 'string' ? i : [{ role: 'agent', pub: i.pub }];
      }
      case 'flag': {
        if (!this.byHash.has(b.target)) return 'target entry not found';
        const i = active(b.by, 'flagger');
        return typeof i === 'string' ? i : [{ role: 'agent', pub: i.pub }];
      }
      case 'dispute_opened': {
        const t = this.disputeTarget(b.target);
        if (!t) return 'only receipts, job lapses and failed spot audits can be disputed';
        if (t.kind === 'audit') {
          // Only the audited source, only a failed audit, only with audit_result_wrong (spec 12 §4 item 5).
          const a = this.audits.get(this.auditByResult.get(b.target) ?? b.target)!;
          if (!(AUDIT_CLAIMS as readonly string[]).includes(b.claim)) return `a spot-audit dispute claims ${AUDIT_CLAIMS.join(' or ')}`;
          if (b.proposed_outcome !== null) return 'a spot-audit dispute proposes no outcome';
          if (!a.result && !(at && at >= auditDeadline(a))) return 'this spot audit has no result yet: its answer window is still open';
          if (a.result && a.result.result !== 'failed') return 'only a failed spot audit can be disputed';
          // One dispute per audit (spec 12 §4 item 5.7); its decision may be appealed once, then it is final.
          if (t.disputes.length) return 'a spot audit can be disputed once: appeal the decision instead';
          const src = this.sources.get(t.source_id)!;
          return b.by === src.keyId ? [{ role: 'source', pub: src.pub }] : 'standing to dispute a spot audit: only the audited source';
        }
        if ((AUDIT_CLAIMS as readonly string[]).includes(b.claim)) return `claim ${b.claim} is only for a failed spot audit`;
        if (t.kind === 'receipt' && !(RECEIPT_CLAIMS as readonly string[]).includes(b.claim)) return `claim ${b.claim} is only for a lapsed (abandoned) job`;
        if (t.kind === 'lapse' && !(LAPSE_CLAIMS as readonly string[]).includes(b.claim)) return `a lapse dispute claims ${LAPSE_CLAIMS.join(' or ')}`;
        const last = this.lastDispute(t.disputes);
        if (last?.status === 'expired') return 'a dispute on this receipt closed unresolved at its deadline; no further dispute may be opened';
        if (last && last.status !== 'resolved') return t.kind === 'receipt' ? 'receipt already has an open dispute' : 'lapse already has an open dispute';
        const src = this.sources.get(t.source_id)!;
        if (b.by === t.agent) {
          const i = active(b.by, 'agent');
          return typeof i === 'string' ? i : [{ role: 'agent', pub: i.pub }];
        }
        if (b.by === src.keyId) return [{ role: 'source', pub: src.pub }];
        if (this.successorStanding(t, b.target, b.by)) {
          const i = active(b.by, 'successor');
          return typeof i === 'string' ? i : [{ role: 'agent', pub: i.pub }];
        }
        // A contested attested job: the hirer who attested it may also take it to a panel (spec 06 §7.1).
        const att = t.kind === 'receipt' ? this.attesterOf(this.receipts.get(b.target)!) : null;
        if (att && b.by === att) {
          const i = active(b.by, 'attester');
          return typeof i === 'string' ? i : [{ role: 'attester', pub: i.pub }];
        }
        return t.kind === 'receipt' ? 'standing to dispute: only the agent on the receipt or its source system (anyone else may flag)' : 'standing to dispute: only the agent on the start or its source system (anyone else may flag)';
      }
      case 'review_decision': {
        const d = this.disputes.get(b.dispute);
        if (!d || d.status !== 'in_review' || d.round !== b.round) return 'dispute is not in review for that round';
        if (!d.panel!.includes(b.reviewer)) return 'reviewer is not on this panel';
        if (d.decisions.has(b.reviewer)) return 'reviewer already decided';
        if ((b.decision === 'correct') !== (b.corrected_outcome !== null)) return 'corrected_outcome is required for, and only for, a correct decision';
        if (b.decision === 'correct' && this.disputeTarget(d.target)!.kind === 'audit') return 'a spot audit has no outcome to correct: uphold or remove';
        const i = active(b.reviewer, 'reviewer');
        return typeof i === 'string' ? i : [{ role: 'reviewer', pub: i.pub }];
      }
      case 'appeal': {
        const d = this.disputes.get(b.dispute);
        if (!d || d.status !== 'resolved') return 'only a resolved dispute can be appealed';
        if (d.appealed) return 'a dispute can be appealed once';
        const t = this.disputeTarget(d.target)!;
        const src = this.sources.get(t.source_id)!;
        if (t.kind === 'audit') {
          // Either side of an audit may appeal the panel's decision once: the audited source or the operator.
          if (b.by === src.keyId) return [{ role: 'source', pub: src.pub }];
          if (this.operatorPub && b.by === keyIdFromPub(this.operatorPub)) return [{ role: 'operator', pub: this.operatorPub }];
          return 'only the audited source or the operator may appeal a spot-audit dispute';
        }
        if (b.by === t.agent) {
          const i = active(b.by, 'agent');
          return typeof i === 'string' ? i : [{ role: 'agent', pub: i.pub }];
        }
        if (b.by === src.keyId) return [{ role: 'source', pub: src.pub }];
        if (this.successorStanding(t, d.target, b.by)) {
          const i = active(b.by, 'successor');
          return typeof i === 'string' ? i : [{ role: 'agent', pub: i.pub }];
        }
        // The hirer who attested an attested receipt is a party too (spec 06 §7.1).
        const att = t.kind === 'receipt' ? this.attesterOf(this.receipts.get(d.target)!) : null;
        if (att && b.by === att) {
          const i = active(b.by, 'attester');
          return typeof i === 'string' ? i : [{ role: 'attester', pub: i.pub }];
        }
        return 'only a party to the dispute may appeal';
      }
      case 'countersign_lapsed': {
        const r = this.receipts.get(b.receipt);
        if (!r) return 'receipt not found';
        if (r.body.agent !== b.agent) return 'lapse must name the receipt\'s agent';
        if (r.countersign) return 'receipt already countersigned';
        if (r.lapsed) return 'countersign already lapsed';
        if (b.window_days !== windowDays(r)) return `this receipt's countersign window is ${windowDays(r)} days`;
        if (b.at < countersignDeadline(r)) return 'countersign window has not closed yet';
        return op();
      }
      case 'window_extension': {
        const r = this.receipts.get(b.receipt);
        if (!r) return 'receipt not found';
        if (r.body.agent !== b.agent) return 'an extension must name the receipt\'s agent';
        if (r.body.source_id !== b.source_id) return 'an extension must name the receipt\'s source';
        if (r.countersign) return 'receipt already countersigned';
        if (r.lapsed) return 'countersign window already closed';
        if (r.extensions.length >= WINDOW.max_extensions) return `a window can be extended at most ${WINDOW.max_extensions} times`;
        if (windowDays(r) + b.add_days > WINDOW.max_total_days) return `a window can last at most ${WINDOW.max_total_days} days in total`;
        if (b.at >= countersignDeadline(r) || (at && at >= countersignDeadline(r))) return 'an extension must be recorded before the window closes';
        if (at && Math.abs(Date.parse(at) - Date.parse(b.at)) > CLOCK_SKEW_MS) return 'extension `at` must be within 10 minutes of when it is recorded';
        const i = active(b.agent, 'agent');
        if (typeof i === 'string') return i;
        return [{ role: 'agent', pub: i.pub }, { role: 'source', pub: this.sources.get(r.body.source_id)!.pub }];
      }
      case 'claim_panel_drawn': {
        const c = this.claims.get(b.claim);
        if (!c || c.resolved) return 'claim is not open';
        if (c.panel) return 'claim already has a panel';
        if (b.at >= claimDeadline(c)) return 'the claim\'s 30-day deadline has passed';
        if (at && Math.abs(Date.parse(at) - Date.parse(b.at)) > CLOCK_SKEW_MS) return 'follow-up `at` must be within 10 minutes of when it is recorded';
        return op();
      }
      case 'claim_expired': {
        const c = this.claims.get(b.claim);
        if (!c || c.resolved) return 'claim is not open';
        if (b.at < claimDeadline(c)) return 'a claim closes unresolved only at its 30-day deadline';
        if (at && Math.abs(Date.parse(at) - Date.parse(b.at)) > CLOCK_SKEW_MS) return 'follow-up `at` must be within 10 minutes of when it is recorded';
        return op();
      }
      case 'dispute_expired': {
        const d = this.disputes.get(b.dispute);
        if (!d || d.status === 'resolved' || d.status === 'expired' || d.round !== b.round) return 'dispute is not open in that round';
        if (!this.disputeExpires(d)) return 'only a dispute on an attested receipt has a deadline';
        if (b.at < this.disputeDeadline(d)) return 'a dispute closes unresolved only at its 30-day deadline';
        if (at && Math.abs(Date.parse(at) - Date.parse(b.at)) > CLOCK_SKEW_MS) return 'follow-up `at` must be within 10 minutes of when it is recorded';
        return op();
      }
      case 'panel_drawn': case 'dispute_resolved': case 'recall_notice': case 'exposure': case 'checkpoint':
        if (kind === 'panel_drawn') {
          const d = this.disputes.get(b.dispute);
          if (!d || d.status !== 'awaiting_panel' || d.round !== b.round) return 'dispute is not awaiting a panel';
        }
        if (kind === 'dispute_resolved') {
          const d = this.disputes.get(b.dispute);
          if (!d || d.status !== 'in_review' || d.round !== b.round) return 'dispute is not in review';
          // A dispute with a deadline (attested receipt) is resolved only before it, at the time it is recorded.
          if (this.disputeExpires(d)) {
            if (b.at >= this.disputeDeadline(d)) return 'the dispute\'s 30-day deadline has passed';
          if (at && Math.abs(Date.parse(at) - Date.parse(b.at)) > CLOCK_SKEW_MS) return 'follow-up `at` must be within 10 minutes of when it is recorded';
          }
        }
        if (kind === 'exposure' && !this.identities.has(b.key)) return 'unknown key';
        if (kind === 'checkpoint' && (b.seq !== this.head.seq || b.head_hash !== this.head.hash || b.entries !== this.head.seq))
          return 'checkpoint must name the current head';
        if (kind === 'recall_notice' && this.recallKeys.has(`${b.tool}|${b.job_type}|${b.version}`)) return 'recall already issued for this version';
        return op();
      case 'handoff': {
        if (b.from === b.to) return 'handoff needs two different agents';
        const r = this.receipts.get(b.receipt);
        if (!r || r.body.agent !== b.to) return 'handoff receipt must belong to the receiving agent';
        if (r.handoffFrom) return 'receipt already has a handoff';
        const f = active(b.from, 'from'), t = active(b.to, 'to');
        if (typeof f === 'string') return f;
        if (typeof t === 'string') return t;
        return [{ role: 'from', pub: f.pub }, { role: 'to', pub: t.pub }];
      }
      case 'subscription': {
        const i = active(b.agent, 'agent');
        return typeof i === 'string' ? i : [{ role: 'agent', pub: i.pub }];
      }
      case 'retirement': {
        const i = this.identities.get(b.retired);
        if (!i) return 'retired identity is not enrolled';
        if (i.status !== 'active') return 'identity already retired';
        // No successor named: the identity retires alone, signed by its recovery key.
        if (b.successor === null) return [{ role: 'recovery', pub: i.recoveryPub }];
        const s = active(b.successor, 'successor');
        if (typeof s === 'string') return s;
        if (b.successor === b.retired) return 'successor must be a new identity';
        if (s.predecessor) return 'successor already succeeds another identity';
        if (s.type !== i.type) return 'successor must be the same type (agent or org)';
        // A succession is never made for a key without its consent: the successor signs with its own working key.
        return [{ role: 'recovery', pub: i.recoveryPub }, { role: 'successor', pub: s.pub, missing: RETIREMENT_NEEDS_SUCCESSOR }];
      }
      case 'membership': {
        const o = active(b.org, 'org'), m = active(b.member, 'member');
        if (typeof o === 'string') return o;
        if (typeof m === 'string') return m;
        if (o.type !== 'org') return 'org key is not an organization identity';
        if (m.type !== 'agent') return 'member must be an agent identity';
        if (this.currentMembership(b.org, b.member)) return 'membership already current';
        return [{ role: 'org', pub: o.pub }, { role: 'member', pub: m.pub }];
      }
      case 'membership_end': {
        if (!this.currentMembership(b.org, b.member)) return 'no current membership';
        if (b.by !== b.org && b.by !== b.member) return 'only the org or the member may end a membership';
        const p = this.identities.get(b.by)!;
        return [{ role: 'party', pub: p.pub }];
      }
      case 'claim_filed': {
        const r = this.receipts.get(b.target);
        if (!r) return 'a claim targets a receipt';
        if (r.body.source !== 'production') return 'test runs carry no claims';
        if (b.by === b.against) return 'a party cannot file a claim against itself';
        const c = r.body.v === 3 ? r.body.chain ?? null : null;
        const hirers = verifiedHirers(c);
        if ((AGENT_CLAIMS as readonly string[]).includes(b.claim)) {
          if (b.against !== r.body.agent) return 'an agent-targeted claim is against the worker named on the receipt';
          if (!hirers.has(b.by)) return 'standing to claim: only a hirer on a verified link of the receipt\'s chain may file an agent-targeted claim';
        } else {
          if (b.by !== r.body.agent) return 'an org-targeted claim is filed by the worker named on the receipt';
          if (!hirers.has(b.against)) return 'an org-targeted claim is against a hirer on a verified link of the receipt\'s chain (never the worker)';
        }
        // One claim per party per receipt, ever: a resolved claim cannot be re-filed (an appeal path is not built).
        for (const h of this.claimOrder) { const x = this.claims.get(h)!; if (x.target === b.target && x.by === b.by) return x.resolved ? 'this party already filed a claim on this receipt and it was resolved; a claim cannot be re-filed' : 'this party already has an open claim on this receipt'; }
        if (at && Math.abs(Date.parse(at) - Date.parse(b.at)) > CLOCK_SKEW_MS) return 'claim `at` must be within 10 minutes of when it is recorded';
        const i = active(b.by, 'claimant');
        if (typeof i === 'string') return i;
        const ag = this.identities.get(b.against);
        if (!ag) return `party ${b.against} is not enrolled`;
        return [{ role: 'claimant', pub: i.pub }];
      }
      case 'claim_resolved': {
        const c = this.claims.get(b.claim);
        if (!c) return 'claim not found';
        if (c.resolved) return 'claim already resolved';
        const f = this.formula;
        if (!f) return 'ledger has no formula yet';
        if (!c.panel) return 'a claim is resolved only by its drawn panel, and none is drawn yet';
        if (b.reviewers.length !== c.panel.length || b.reviewers.some((x: string, k: number) => x !== c.panel![k])) return 'reviewers must be the drawn panel, in drawn order';
        if (b.at >= claimDeadline(c)) return 'the claim\'s 30-day deadline has passed; it closes unresolved';
        if (b.reviewers.length !== f.panel_size) return `a claim panel has ${f.panel_size} reviewers`;
        if (new Set(b.reviewers).size !== b.reviewers.length) return 'reviewers must be distinct';
        const r = this.receipts.get(c.target)!;
        const parties = new Set<string>([c.by, c.against, r.body.agent, this.sources.get(r.body.source_id)!.keyId]);
        const ch = r.body.v === 3 ? r.body.chain : null;
        for (const l of ch?.links ?? []) { parties.add(l.hirer); parties.add(l.hired); }
        if (ch) { parties.add(ch.originator); parties.add(ch.responsible); }
        const succ = this.identities.get(r.body.agent)?.successor;
        const req: Req[] = [];
        for (let k = 0; k < b.reviewers.length; k++) {
          const id = b.reviewers[k];
          if (parties.has(id)) return `reviewer ${id} is a party to the claim`;
          if (id === succ) return `reviewer ${id} is the successor of the claim's worker`;
          const i = active(id, 'reviewer');
          if (typeof i === 'string') return i;
          if (i.type !== 'agent') return 'reviewers are agent identities';
          if (this.jobsInCategory(id, r.body.job_type) < f.reviewer_min_jobs) return `reviewer ${id} has fewer than ${f.reviewer_min_jobs} counted ${r.body.job_type} jobs`;
          req.push({ role: `reviewer_${k + 1}`, pub: i.pub });
        }
        if (b.at < c.at) return 'a claim is resolved after it is filed';
        if (at && Math.abs(Date.parse(at) - Date.parse(b.at)) > CLOCK_SKEW_MS) return 'resolution `at` must be within 10 minutes of when it is recorded';
        const o = op();
        return typeof o === 'string' ? o : [...o, ...req];
      }
      case 'engagement': {
        const [pa, pb] = b.parties as [string, string];
        if (pa === pb) return 'an engagement has two different parties';
        const a = active(pa, 'party'), c = active(pb, 'party');
        if (typeof a === 'string') return a;
        if (typeof c === 'string') return c;
        const kinds = [a.type, c.type].sort().join('_');
        const want = b.pair_kind === 'agent_org' ? 'agent_org' : b.pair_kind === 'agent_agent' ? 'agent_agent' : 'org_org';
        if (kinds !== want) return `pair_kind ${b.pair_kind} does not match the parties (${a.type} and ${c.type})`;
        if (new Set(b.job_types).size !== b.job_types.length) return 'job_types must be distinct';
        if (this.dedupe.has(`e:${[pa, pb].sort().join('|')}:${b.engagement_id}`)) return 'duplicate engagement_id for this pair';
        // One engagement per pair and job type at a time, so a job can sit in only one engagement's summaries.
        for (const h of this.engagementOrder) {
          const g = this.engagements.get(h)!;
          if (!(g.body.parties.includes(pa) && g.body.parties.includes(pb))) continue;
          const end = g.states.find((x) => x.state === 'ended');
          if (end && end.effective_at <= b.start) continue;
          const shared = (b.job_types as JobType[]).filter((t) => g.body.job_types.includes(t));
          if (shared.length) return `the pair already has an engagement covering ${shared.join(', ')} over these dates (${g.body.engagement_id}); end it first`;
        }
        if (at && Math.abs(Date.parse(at) - Date.parse(b.at)) > CLOCK_SKEW_MS) return 'engagement `at` must be within 10 minutes of when it is recorded';
        return [{ role: 'party_a', pub: a.pub }, { role: 'party_b', pub: c.pub }];
      }
      case 'engagement_state': {
        const g = this.engagements.get(b.engagement);
        if (!g) return 'engagement not found';
        if (g.state === 'ended') return 'the engagement has ended';
        if (b.state === 'paused' && g.state !== 'active') return 'only an active engagement can be paused';
        if (b.state === 'resumed' && g.state !== 'paused') return 'only a paused engagement can be resumed';
        const last = g.states[g.states.length - 1];
        if (b.effective_at < (last ? last.effective_at : g.body.start)) return 'effective_at may not precede the engagement\'s last state change (or its start)';
        if (at && Math.abs(Date.parse(at) - Date.parse(b.at)) > CLOCK_SKEW_MS) return 'state `at` must be within 10 minutes of when it is recorded';
        const [pa, pb] = g.body.parties;
        const ia = this.identities.get(pa)!, ib = this.identities.get(pb)!;
        if (b.by === null) return [{ role: 'party_a', pub: ia.pub }, { role: 'party_b', pub: ib.pub }];
        // One party alone may only end it, and only on its notice terms.
        if (b.state !== 'ended') return 'pausing and resuming need both parties (by: null)';
        if (b.by !== pa && b.by !== pb) return 'only a party may end an engagement';
        const due = isoAt(Date.parse(b.at) + g.body.notice_days * DAY_MS);
        if (b.effective_at < due) return `ending alone needs notice: effective_at at least ${g.body.notice_days} days after at (${due})`;
        const p = active(b.by, 'party');
        return typeof p === 'string' ? p : [{ role: 'party', pub: p.pub }];
      }
      case 'period_summary': {
        const g = this.engagements.get(b.engagement);
        if (!g) return 'engagement not found';
        if (b.period !== g.periods.length + 1) return `period must be ${g.periods.length + 1}`;
        if (b.from >= b.to) return 'from must be before to';
        const prev = g.periods[g.periods.length - 1];
        if (b.from < (prev ? prev.to : g.body.start)) return 'a period starts at or after the previous period (or the engagement start)';
        if (at && b.to > at) return 'a period can be summarized only after it ends';
        const end = g.states.find((x) => x.state === 'ended');
        if (end && b.to > end.effective_at) return 'a period cannot extend past the engagement\'s end';
        if (new Set(b.jobs).size !== b.jobs.length) return 'jobs must be distinct';
        const pair = new Set(g.body.parties);
        const n = { jobs: 0, completed: 0, partial: 0, blocked: 0, lapsed_abandoned: 0 };
        for (const h of b.jobs as string[]) {
          const r = this.receipts.get(h), l = this.lapses.get(h);
          if (!r && !l) return `job ${h} is not a receipt or a job_lapsed entry`;
          const st = r ? (startOf(r.body) ? this.starts.get(startOf(r.body)!) : undefined) : this.starts.get(l!.start);
          const agent = r ? r.body.agent : l!.agent;
          const jt = r ? r.body.job_type : st!.body.job_type;
          const t = r ? r.body.finished_at : l!.at;
          if (r && r.body.source !== 'production') return `job ${h} is a test run`;
          const on = verifiedParties(r && r.body.v === 3 ? r.body.chain : null);
          on.add(agent);
          if (st && st.body.counterparty.startsWith('sc1')) on.add(st.body.counterparty);
          if (![...pair].every((p) => on.has(p))) return `job ${h} is not between the engagement's parties`;
          if (!g.body.job_types.includes(jt)) return `job ${h} is a ${jt} job, outside the engagement's job types`;
          if (t < b.from || t >= b.to) return `job ${h} ended outside the period`;
          n.jobs++;
          if (l) n.lapsed_abandoned++;
          else n[r!.body.outcome]++;
        }
        if (canonical(n) !== canonical(b.counts)) return `counts do not recompute from the referenced entries: expected ${canonical(n)}`;
        // The summary lists exactly the pair's counted jobs of the engagement's job types that ended in [from, to): none left out.
        const due = this.pairJobsIn(g.body.parties, g.body.job_types, b.from, b.to);
        const listed = new Set(b.jobs as string[]);
        const missing = due.filter((h) => !listed.has(h));
        if (missing.length || due.length !== listed.size) return `the summary must list exactly the pair's counted jobs of the period: ${missing.length ? `missing ${missing.join(', ')}` : 'it lists a job that is not counted'}`;
        if (at && Math.abs(Date.parse(at) - Date.parse(b.at)) > CLOCK_SKEW_MS) return 'summary `at` must be within 10 minutes of when it is recorded';
        const [pa, pb] = g.body.parties;
        return [{ role: 'party_a', pub: this.identities.get(pa)!.pub }, { role: 'party_b', pub: this.identities.get(pb)!.pub }];
      }
      case 'payment': {
        const r = this.receipts.get(b.receipt);
        if (!r) return 'receipt not found';
        if (r.body.source_id !== b.source_id) return 'payment must come from the receipt\'s source system';
        if (r.payment) return 'receipt already has a payment';
        if (r.body.source !== 'production') return 'test runs carry no payments';
        return [{ role: 'source', pub: this.sources.get(b.source_id)!.pub }];
      }
      case 'refund': {
        const p = this.payments.get(b.payment);
        if (!p) return 'payment not found';
        if (p.refunded) return 'payment already refunded';
        const r = this.receipts.get(p.receipt)!;
        if (r.body.source_id !== b.source_id) return 'refund must come from the payment\'s source system';
        return [{ role: 'source', pub: this.sources.get(b.source_id)!.pub }];
      }
    }
    return `unknown kind ${kind}`;
  }

  /**
   * Checks a receipt v3's chain (spec 02 §3.8). Shape: links[0].hirer = originator, each link's
   * hired is the next link's hirer, the last link's hired is the worker, and the responsible
   * party is a hired party other than the originator. Signatures: a present signature must
   * verify (hirer_sig with the hirer's enrolled key, source_sig with the receipt's source key);
   * verified:true needs an active enrolled hirer and both signatures. Null when sound.
   */
  private chainError(b: Receipt['body'], s: Source): string | null {
    const c = b.chain;
    if (!c) return null;
    const L = c.links;
    if (L[0].hirer !== c.originator) return 'chain: the first link\'s hirer must be the originator';
    for (let k = 0; k < L.length; k++) {
      const l = L[k];
      if (l.hirer === l.hired) return `chain link ${k}: hirer and hired must differ`;
      if (k + 1 < L.length && l.hired !== L[k + 1].hirer) return `chain link ${k}: its hired party must be the next link's hirer`;
    }
    if (L[L.length - 1].hired !== b.agent) return 'chain: the last link\'s hired party must be the worker (the receipt\'s agent)';
    // No loops: the originator, every party in between and the worker are all different parties.
    const seq = [L[0].hirer, ...L.map((l) => l.hired)];
    if (new Set(seq).size !== seq.length) return 'chain: every party (originator, each hirer and hired, the worker) must be different; a chain may not loop back';
    // The responsible party is the one the originator contracted with: the first link's hired party.
    if (c.responsible !== L[0].hired) return 'chain: responsible must be the first link\'s hired party (the party the originator contracted with)';
    for (let k = 0; k < L.length; k++) {
      const l = L[k];
      const [ht, dt] = RELATION_TYPES[l.relation];
      const hi = this.identities.get(l.hirer), di = this.identities.get(l.hired);
      if (hi && hi.type !== ht) return `chain link ${k}: ${l.relation} needs an ${ht} hirer`;
      if (di && di.type !== dt) return `chain link ${k}: ${l.relation} needs an ${dt} as the hired party`;
      const msg = chainLinkMessage(b, k, l);
      if (l.hirer_sig) {
        if (!hi) return `chain link ${k}: hirer_sig present but the hirer is not an enrolled identity`;
        if (l.hirer_sig.key !== hi.pub || !verifySig(hi.pub, msg, l.hirer_sig.sig)) return `chain link ${k}: hirer_sig does not verify with the hirer's key`;
      }
      if (l.source_sig && (l.source_sig.key !== s.pub || !verifySig(s.pub, msg, l.source_sig.sig))) return `chain link ${k}: source_sig does not verify with the receipt's source key`;
      if (l.verified) {
        if (!hi || hi.status !== 'active') return `chain link ${k}: marked verified, but the hirer is not an active enrolled identity`;
        if (!l.hirer_sig) return `chain link ${k}: marking a link verified without the hirer's signature is refused`;
        if (!l.source_sig) return `chain link ${k}: marking a link verified without a source signature is refused`;
      }
    }
    return null;
  }

  /** Full check of a proposed entry: schema, standing, and every required signature. */
  /**
   * `at` is the time the entry is (or was) recorded. Pass it whenever it is known: the
   * server passes the time it will record, a replay passes `recorded_at`. Without it,
   * rules that depend on the clock (the countersign deadline) are not checked.
   */
  check(kind: string, body: unknown, signatures: Signature[], at?: string): string | null {
    const e = validateBody(kind, body);
    if (e) return e;
    let req: Req[] | string;
    try {
      req = this.required(kind, body, at);
    } catch (err) {
      return (err as Error).message;
    }
    if (typeof req === 'string') return req;
    const absent = req.find((r) => r.missing && !(Array.isArray(signatures) && signatures.some((x) => x && x.role === r.role)));
    if (absent) return absent.missing!;
    if (!Array.isArray(signatures) || signatures.length !== req.length) return `expected ${req.length} signature(s): ${req.map((r) => r.role).join(', ')}`;
    const msg = signingMessage(kind, body);
    for (const r of req) {
      const s = signatures.find((x) => x && x.role === r.role);
      if (!s) return `missing ${r.role} signature`;
      if (s.key !== r.pub) return `${r.role} signature names the wrong key`;
      if (!verifySig(r.pub, msg, s.sig)) return `${r.role} signature does not verify`;
    }
    return null;
  }

  // ---------- fold ----------
  apply(e: Entry): void {
    const b = e.body;
    this.entries.push(e);
    this.byHash.set(e.entry_hash, e);
    this.head = { seq: e.seq, hash: e.entry_hash };
    switch (e.kind) {
      case 'ledger_genesis':
        this.operatorPub = b.operator_key;
        this.environment = b.environment;
        break;
      case 'formula_version':
        this.formula = b as Formula;
        this.formulas.push(e);
        break;
      case 'source_registered': {
        const s: Source = { id: b.source_id, name: b.name, pub: b.source_key, keyId: keyIdFromPub(b.source_key), tools: b.tools, environment: b.environment, hash: e.entry_hash, approvedAt: b.approved_at, registeredAt: e.recorded_at };
        if (b.v === 2) { s.qualification = b.qualification; s.commitments = b.commitments; }
        this.sources.set(s.id, s);
        this.sourceByKeyId.set(s.keyId, s);
        for (const t of b.tools) {
          const cur = this.tools.get(t.id);
          if (cur) cur.sources.push(s.id);
          else this.tools.set(t.id, { id: t.id, name: t.name, category: t.category, sources: [s.id] });
        }
        break;
      }
      case 'identity_enrolled': {
        const id = keyIdFromPub(b.agent_key);
        this.identities.set(id, { id, pub: b.agent_key, recoveryPub: b.recovery_key, label: b.label, type: b.type, store: b.store, enrolledAt: b.enrolled_at, enrollHash: e.entry_hash, status: 'active' });
        this.recoveryKeys.add(keyIdFromPub(b.recovery_key));
        break;
      }
      case 'receipt': {
        // The draw as of this point in the chain: a later void of the failure behind a probation does not
        // hide a receipt that was drawn when it was recorded (a skipped audit stays visible, views.ts).
        const rate = this.auditRatePpm(b.source_id, e.recorded_at);
        this.receipts.set(e.entry_hash, { hash: e.entry_hash, seq: e.seq, recorded_at: e.recorded_at, body: b, disputes: [], flags: 0, extensions: [], drawnWhenRecorded: rate !== null && spotAuditSelected(e.entry_hash, rate) });
        this.receiptOrder.push(e.entry_hash);
        this.dedupe.add(`r:${b.source_id}:${b.receipt_id}`);
        if (startOf(b)) this.starts.get(startOf(b)!)!.receipt = e.entry_hash;
        break;
      }
      case 'job_started':
        this.starts.set(e.entry_hash, { hash: e.entry_hash, seq: e.seq, recorded_at: e.recorded_at, body: b });
        this.startOrder.push(e.entry_hash);
        this.dedupe.add(`s:${b.source_id}:${b.start_id}`);
        break;
      case 'job_lapsed':
        this.lapses.set(e.entry_hash, { hash: e.entry_hash, seq: e.seq, start: b.start, agent: b.agent, at: b.at, complete_days: b.complete_days, disputes: [] });
        this.lapseOrder.push(e.entry_hash);
        this.starts.get(b.start)!.lapse = e.entry_hash;
        break;
      case 'spot_audit_request':
        this.audits.set(e.entry_hash, { hash: e.entry_hash, seq: e.seq, recorded_at: e.recorded_at, receipt: b.receipt, source_id: b.source_id, answer_days: b.answer_days, disputes: [] });
        this.auditOrder.push(e.entry_hash);
        this.auditByReceipt.set(b.receipt, e.entry_hash);
        break;
      case 'spot_audit_result':
        this.audits.get(b.request)!.result = { hash: e.entry_hash, seq: e.seq, recorded_at: e.recorded_at, result: b.result };
        this.auditByResult.set(e.entry_hash, b.request);
        break;
      case 'acceptance_policy': {
        const k = `${b.org}/${b.policy_id}`;
        this.policies.set(k, [...(this.policies.get(k) ?? []), e]);
        break;
      }
      case 'countersign_lapsed':
        this.receipts.get(b.receipt)!.lapsed = { hash: e.entry_hash, at: b.at };
        break;
      case 'window_extension':
        this.receipts.get(b.receipt)!.extensions.push({ hash: e.entry_hash, add_days: b.add_days, at: b.at });
        break;
      case 'countersign':
        this.receipts.get(b.receipt)!.countersign = { hash: e.entry_hash, agree: b.agree, ratings: b.ratings, note: b.note, signed_at: b.signed_at };
        break;
      case 'flag': {
        const r = this.receipts.get(b.target);
        if (r) r.flags++;
        break;
      }
      case 'dispute_opened': {
        const t = this.disputeTarget(b.target)!;
        t.disputes.push(e.entry_hash);
        this.disputes.set(e.entry_hash, {
          hash: e.entry_hash, target: b.target, by: b.by, byRole: b.by === t.agent || this.successorStanding(t, b.target, b.by) ? 'agent' : b.by === this.sources.get(t.source_id)!.keyId ? 'source' : 'attester', claim: b.claim, proposed: b.proposed_outcome,
          evidence_ref: b.evidence_ref, at: b.at, round: 1, panel: null, decisions: new Map(), status: 'awaiting_panel', history: [], appealed: false, priorReviewers: new Set(),
        });
        break;
      }
      case 'panel_drawn': {
        const d = this.disputes.get(b.dispute)!;
        d.panel = b.reviewers;
        d.status = 'in_review';
        break;
      }
      case 'review_decision':
        this.disputes.get(b.dispute)!.decisions.set(b.reviewer, { hash: e.entry_hash, decision: b.decision, corrected: b.corrected_outcome });
        break;
      case 'dispute_resolved': {
        const d = this.disputes.get(b.dispute)!;
        d.status = 'resolved';
        d.result = { result: b.result, corrected: b.corrected_outcome, hash: e.entry_hash, round: b.round };
        d.history.push({ round: b.round, panel: d.panel!, result: b.result, corrected: b.corrected_outcome, hash: e.entry_hash });
        // Reviewer decisions land on each reviewer's own record, including whom they favored.
        const t = this.disputeTarget(d.target)!;
        const src = this.sources.get(t.source_id)!;
        // On a spot audit the other side is the operator, not the receipt's agent: an uphold favors no party.
        const other = t.kind === 'audit' ? null : d.byRole === 'agent' ? src.keyId : t.agent;
        for (const [rev, dec] of d.decisions) {
          const st = this.reviewerStats.get(rev) ?? { decisions: 0, withResult: 0 };
          st.decisions++;
          if (dec.decision === b.result) st.withResult++;
          this.reviewerStats.set(rev, st);
          const favored = dec.decision === 'uphold' ? other : d.by;
          if (favored === null) continue;
          const m = this.favors.get(rev) ?? new Map<string, number>();
          m.set(favored, (m.get(favored) ?? 0) + 1);
          this.favors.set(rev, m);
        }
        break;
      }
      case 'appeal': {
        const d = this.disputes.get(b.dispute)!;
        d.appealed = true;
        d.appealAt = b.at;
        for (const p of d.panel ?? []) d.priorReviewers.add(p);
        d.round = 2;
        d.panel = null;
        d.decisions = new Map();
        d.status = 'awaiting_panel';
        delete d.result;
        break;
      }
      case 'handoff':
        this.handoffs.push({ hash: e.entry_hash, from: b.from, to: b.to, receipt: b.receipt, at: b.at });
        this.receipts.get(b.receipt)!.handoffFrom = b.from;
        break;
      case 'recall_notice':
        this.recalls.push(e);
        this.recallKeys.add(`${b.tool}|${b.job_type}|${b.version}`);
        break;
      case 'subscription':
        this.subscriptions.set(b.agent, { tools: b.tools, hash: e.entry_hash, at: b.at });
        break;
      case 'retirement': {
        const i = this.identities.get(b.retired)!;
        i.status = b.reason === 'rotated' ? 'retired' : 'compromised';
        i.retiredAt = b.effective_at;
        i.retireReason = b.reason;
        i.retireHash = e.entry_hash;
        // Only a named (and therefore co-signed) successor is linked; successor null links nothing.
        if (b.successor !== null) {
          i.successor = b.successor;
          this.identities.get(b.successor)!.predecessor = b.retired;
        }
        break;
      }
      case 'exposure': {
        const i = this.identities.get(b.key)!;
        i.exposedAt = !i.exposedAt || b.exposed_at < i.exposedAt ? b.exposed_at : i.exposedAt;
        if (i.status === 'active') i.status = 'compromised';
        break;
      }
      case 'membership':
        this.memberships.push({ org: b.org, member: b.member, start: b.start, hash: e.entry_hash });
        break;
      case 'membership_end': {
        const m = this.currentMembership(b.org, b.member)!;
        m.end = b.end;
        m.endHash = e.entry_hash;
        break;
      }
      case 'payment':
        this.payments.set(e.entry_hash, { hash: e.entry_hash, receipt: b.receipt, paid_at: b.paid_at });
        this.receipts.get(b.receipt)!.payment = e.entry_hash;
        break;
      case 'refund':
        this.payments.get(b.payment)!.refunded = b.refunded_at;
        break;
      case 'checkpoint':
        this.checkpoints.push(e);
        break;
      case 'claim_filed':
        this.claims.set(e.entry_hash, { hash: e.entry_hash, target: b.target, by: b.by, against: b.against, claim: b.claim, at: b.at, side: (AGENT_CLAIMS as readonly string[]).includes(b.claim) ? 'agent' : 'org' });
        this.claimOrder.push(e.entry_hash);
        break;
      case 'claim_resolved':
        this.claims.get(b.claim)!.resolved = { result: b.result, at: b.at, hash: e.entry_hash };
        break;
      case 'claim_panel_drawn':
        this.claims.get(b.claim)!.panel = b.reviewers;
        break;
      case 'claim_expired':
        this.claims.get(b.claim)!.resolved = { result: 'unresolved', at: b.at, hash: e.entry_hash };
        break;
      case 'dispute_expired':
        this.disputes.get(b.dispute)!.status = 'expired';
        break;
      case 'engagement':
        this.engagements.set(e.entry_hash, { hash: e.entry_hash, body: { engagement_id: b.engagement_id, parties: b.parties, pair_kind: b.pair_kind, job_types: b.job_types, cadence: b.cadence, notice_days: b.notice_days, basis: b.basis, start: b.start, at: b.at }, state: 'active', states: [], periods: [] });
        this.engagementOrder.push(e.entry_hash);
        this.dedupe.add(`e:${[...b.parties].sort().join('|')}:${b.engagement_id}`);
        break;
      case 'engagement_state': {
        const g = this.engagements.get(b.engagement)!;
        g.states.push({ hash: e.entry_hash, state: b.state, by: b.by, effective_at: b.effective_at, at: b.at });
        g.state = b.state === 'resumed' ? 'active' : b.state;
        break;
      }
      case 'period_summary':
        this.engagements.get(b.engagement)!.periods.push({ hash: e.entry_hash, period: b.period, from: b.from, to: b.to, jobs: b.jobs, counts: b.counts, outcome: b.outcome, at: b.at });
        break;
    }
  }

  /** Reviewer weight in ppm: depth of record in the category, discounted by reciprocity with the parties. */
  reviewerWeightPpm(reviewer: string, job: JobType): number {
    const f = this.formula!;
    const depth = Math.min(1_000_000, Math.floor((this.jobsInCategory(reviewer, job) * 1_000_000) / f.reviewer_full_weight_jobs));
    const mine = this.favors.get(reviewer);
    let total = 0, reciprocal = 0;
    if (mine) {
      for (const [party, n] of mine) {
        total += n;
        if ((this.favors.get(party)?.get(reviewer) ?? 0) > 0) reciprocal += n;
      }
    }
    const recipPpm = total === 0 ? 0 : Math.floor((reciprocal * 1_000_000) / total);
    return Math.floor((depth * (1_000_000 - recipPpm)) / 1_000_000);
  }

  /**
   * Drift rows 47 and 55 (owner decision 2026-12-08; spec 06 §1 item 7): the successor named by a retirement,
   * which co-signed it (01 §6), may dispute as the agent a lapse of its predecessor's start, or a receipt
   * that closes one, and appeal the decision. A receipt with no start is not covered.
   */
  successorStanding(t: { kind: string; agent?: string }, target: string, by: string): boolean {
    if (t.kind !== 'lapse' && t.kind !== 'receipt') return false;
    const pred = t.agent ? this.identities.get(t.agent) : undefined;
    if (!pred?.successor || pred.successor !== by) return false;
    if (t.kind === 'lapse') return true;
    const r = this.receipts.get(target);
    return !!r && startOf(r.body) !== null;
  }

  eligibleReviewers(d: Dispute): string[] {
    const t = this.disputeTarget(d.target)!;
    // On an attested receipt no party of its chain may review (spec 06 §7.1). The successor a retirement recorded for
    // the agent on the job never reviews a dispute on that job (spec 06 §3 item 1, decided 2026-12-09).
    const rec = this.receipts.get(d.target);
    const chain = rec && this.attesterOf(rec) ? this.chainParties(rec) : new Set<string>();
    const succ = this.identities.get(t.agent)?.successor;
    const out: string[] = [];
    for (const i of this.identities.values()) {
      if (i.type !== 'agent' || i.status !== 'active') continue;
      if (i.id === t.agent || i.id === succ || i.id === d.by || d.priorReviewers.has(i.id) || chain.has(i.id)) continue;
      if (this.jobsInCategory(i.id, t.job_type) >= this.formula!.reviewer_min_jobs) out.push(i.id);
    }
    return out;
  }
  /** The hirer who attested an attested receipt (its chain's last link), else null (spec 02 §3.7 item 4). */
  attesterOf(r: Receipt): string | null {
    if (r.body.v !== 3 || r.body.terms.basis !== 'attested' || !r.body.chain?.links?.length) return null;
    return r.body.chain.links[r.body.chain.links.length - 1].hirer;
  }
  /** Every party of a receipt's chain of work (originator, responsible, each link's hirer and hired). */
  chainParties(r: Receipt | undefined): Set<string> {
    const out = new Set<string>();
    const ch = r && r.body.v === 3 ? r.body.chain : null;
    if (!ch) return out;
    out.add(ch.originator); out.add(ch.responsible);
    for (const l of ch.links ?? []) { out.add(l.hirer); out.add(l.hired); }
    return out;
  }
  /** True for a dispute on an attested receipt: it has a 30-day deadline per round (spec 06 §7.1). */
  disputeExpires(d: Dispute): boolean {
    const r = this.receipts.get(d.target);
    return !!r && this.attesterOf(r) !== null;
  }
  /** The start of the dispute's current round plus 30 days. */
  disputeDeadline(d: Dispute): string {
    return plusDaysIso(d.round === 2 && d.appealAt ? d.appealAt : d.at, REVIEW_DEADLINE_DAYS);
  }
  /**
   * Eligible claim reviewers (spec 06 §7 item 3): active agent identities, not a party to the claim
   * (claimant, the party claimed against, the worker, the receipt's source, any party of its chain),
   * with at least reviewer_min_jobs counted jobs of the receipt's job type. Enrollment order.
   */
  eligibleClaimReviewers(c: Claim): string[] {
    const r = this.receipts.get(c.target)!;
    const parties = this.chainParties(r);
    for (const x of [c.by, c.against, r.body.agent, this.sources.get(r.body.source_id)!.keyId]) parties.add(x);
    // The successor a retirement recorded for the worker never reviews a claim about that worker's job (spec 06 §7
    // item 4, decided 2026-12-09; the same rule as dispute panels, spec 06 §3 item 1).
    const succ = this.identities.get(r.body.agent)?.successor;
    if (succ) parties.add(succ);
    const out: string[] = [];
    for (const i of this.identities.values()) {
      if (i.type !== 'agent' || i.status !== 'active' || parties.has(i.id)) continue;
      if (this.jobsInCategory(i.id, r.body.job_type) >= this.formula!.reviewer_min_jobs) out.push(i.id);
    }
    return out;
  }
}

export const OUTCOME_ORDER = OUTCOMES;
/** Claims, and disputes on attested receipts, close unresolved after this many days (owner decision 2026-12-07). */
export const REVIEW_DEADLINE_DAYS = 30;
const plusDaysIso = (t: string, days: number) => isoAt(Date.parse(t) + days * DAY_MS);
/** A claim's deadline: its `at` plus 30 days (spec 06 §7 item 5). */
export const claimDeadline = (c: { at: string }) => plusDaysIso(c.at, REVIEW_DEADLINE_DAYS);
export const bodyKey = (kind: string, body: unknown) => kind + ':' + canonical(body);
