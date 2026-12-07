// The ledger state machine. Every entry is authorized here (who must sign, what
// must already exist) and then folded into derived state. Replaying the chain from
// seq 1 through this same code rebuilds every public number from scratch.
import { canonical, keyIdFromPub, signingMessage, verifySig, type Signature } from './crypto.ts';
import type { Formula } from './formula.ts';
import { validateBody, WINDOW, type JobType, type Outcome, OUTCOMES } from './schema.ts';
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
export interface Source { id: string; name: string; pub: string; keyId: string; tools: { id: string; name: string; category: string; first_party: boolean }[]; environment: string; hash: string }
export interface ToolInfo { id: string; name: string; category: string; sources: string[] }
export interface Countersign { hash: string; agree: boolean; ratings: Receipt['body']['ratings'] | null; note: string | null; signed_at: string }
export interface Receipt {
  hash: string; seq: number; recorded_at: string;
  body: {
    receipt_id: string; source_id: string; agent: string; tool: string; tool_version: string | null; job_type: JobType;
    outcome: Outcome; duration_sec: number; tool_calls: number; tokens: number | null;
    runtime: { software: string; software_version: string | null; model: string | null };
    proof: string; finished_at: string; source: 'production' | 'ledger_test'; task_id: string | null;
    terms: { profile: string; countersign_days: number };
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
}
export interface Dispute {
  hash: string; target: string; by: string; byRole: 'agent' | 'source'; claim: string; proposed: Outcome | null; evidence_ref: string; at: string;
  round: number; panel: string[] | null; decisions: Map<string, { hash: string; decision: string; corrected: Outcome | null }>;
  status: 'awaiting_panel' | 'in_review' | 'resolved';
  result?: { result: string; corrected: Outcome | null; hash: string; round: number };
  history: { round: number; panel: string[]; result: string; corrected: Outcome | null; hash: string }[];
  appealed: boolean; priorReviewers: Set<string>;
}

type Req = { role: string; pub: string };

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
  dedupe = new Set<string>();
  disputes = new Map<string, Dispute>();
  recalls: Entry[] = [];
  recallKeys = new Set<string>();
  subscriptions = new Map<string, { tools: string[]; hash: string; at: string }>();
  memberships: { org: string; member: string; start: string; end?: string; hash: string; endHash?: string }[] = [];
  payments = new Map<string, { hash: string; receipt: string; paid_at: string; refunded?: string }>();
  handoffs: { hash: string; from: string; to: string; receipt: string; at: string }[] = [];
  checkpoints: Entry[] = [];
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

  /** A receipt counts toward public numbers only when both sides agree and nothing open contests it. */
  counted(r: Receipt): boolean {
    if (!r.countersign && !r.lapsed) return false;
    const last = r.disputes.length ? this.disputes.get(r.disputes[r.disputes.length - 1])! : null;
    if (last && last.status !== 'resolved') return false;
    if (last?.result?.result === 'remove') return false;
    if (r.countersign && !r.countersign.agree && !last?.result) return false;
    const who = this.identities.get(r.body.agent);
    if (who?.exposedAt && r.body.finished_at >= who.exposedAt) return false;
    return true;
  }
  /** True when the receipt's source declared it owns, builds or is paid by the receipt's tool (spec 02 §3.6). */
  firstParty(r: Receipt): boolean {
    return !!this.sources.get(r.body.source_id)?.tools.find((t) => t.id === r.body.tool)?.first_party;
  }
  /** Human-readable standing of a receipt. */
  standing(r: Receipt): 'awaiting_countersign' | 'standing' | 'contested' | 'corrected' | 'removed' | 'after_exposure' {
    if (!r.countersign && !r.lapsed) return 'awaiting_countersign';
    const last = r.disputes.length ? this.disputes.get(r.disputes[r.disputes.length - 1])! : null;
    if (last && last.status !== 'resolved') return 'contested';
    if (last?.result?.result === 'remove') return 'removed';
    if (r.countersign && !r.countersign.agree && !last?.result) return 'contested';
    const who = this.identities.get(r.body.agent);
    if (who?.exposedAt && r.body.finished_at >= who.exposedAt) return 'after_exposure';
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
        return op();
      case 'source_registered': {
        if (this.sources.has(b.source_id)) return `source ${b.source_id} already registered`;
        const kid = keyIdFromPub(b.source_key);
        if (this.sourceByKeyId.has(kid) || this.identities.has(kid)) return 'source key already in use';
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
        const i = active(b.agent, 'agent');
        if (typeof i === 'string') return i;
        if (b.finished_at < i.enrolledAt) return 'job finished before the agent identity was enrolled';
        if (this.dedupe.has(`r:${b.source_id}:${b.receipt_id}`)) return 'duplicate receipt_id for this source';
        if (b.source === 'ledger_test' && !b.task_id) return 'ledger_test receipts need a task_id';
        if (b.source === 'production' && b.task_id) return 'production receipts carry no task_id';
        const prof = PROFILES[b.terms.profile];
        if (!prof) return `unknown completion profile ${b.terms.profile}`;
        if (prof.job_type !== b.job_type) return `profile ${b.terms.profile} is for ${prof.job_type} jobs, not ${b.job_type}`;
        return [{ role: 'source', pub: s.pub }];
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
        const r = this.receipts.get(b.target);
        if (!r) return 'only receipts can be disputed';
        const last = r.disputes.length ? this.disputes.get(r.disputes[r.disputes.length - 1])! : null;
        if (last && last.status !== 'resolved') return 'receipt already has an open dispute';
        const src = this.sources.get(r.body.source_id)!;
        if (b.by === r.body.agent) {
          const i = active(b.by, 'agent');
          return typeof i === 'string' ? i : [{ role: 'agent', pub: i.pub }];
        }
        if (b.by === src.keyId) return [{ role: 'source', pub: src.pub }];
        return 'standing to dispute: only the agent on the receipt or its source system (anyone else may flag)';
      }
      case 'review_decision': {
        const d = this.disputes.get(b.dispute);
        if (!d || d.status !== 'in_review' || d.round !== b.round) return 'dispute is not in review for that round';
        if (!d.panel!.includes(b.reviewer)) return 'reviewer is not on this panel';
        if (d.decisions.has(b.reviewer)) return 'reviewer already decided';
        if ((b.decision === 'correct') !== (b.corrected_outcome !== null)) return 'corrected_outcome is required for, and only for, a correct decision';
        const i = active(b.reviewer, 'reviewer');
        return typeof i === 'string' ? i : [{ role: 'reviewer', pub: i.pub }];
      }
      case 'appeal': {
        const d = this.disputes.get(b.dispute);
        if (!d || d.status !== 'resolved') return 'only a resolved dispute can be appealed';
        if (d.appealed) return 'a dispute can be appealed once';
        const r = this.receipts.get(d.target)!;
        const src = this.sources.get(r.body.source_id)!;
        if (b.by === r.body.agent) {
          const i = active(b.by, 'agent');
          return typeof i === 'string' ? i : [{ role: 'agent', pub: i.pub }];
        }
        if (b.by === src.keyId) return [{ role: 'source', pub: src.pub }];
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
        if (at && Math.abs(Date.parse(at) - Date.parse(b.at)) > 10 * 60_000) return 'extension `at` must be within 10 minutes of when it is recorded';
        const i = active(b.agent, 'agent');
        if (typeof i === 'string') return i;
        return [{ role: 'agent', pub: i.pub }, { role: 'source', pub: this.sources.get(r.body.source_id)!.pub }];
      }
      case 'panel_drawn': case 'dispute_resolved': case 'recall_notice': case 'exposure': case 'checkpoint':
        if (kind === 'panel_drawn') {
          const d = this.disputes.get(b.dispute);
          if (!d || d.status !== 'awaiting_panel' || d.round !== b.round) return 'dispute is not awaiting a panel';
        }
        if (kind === 'dispute_resolved') {
          const d = this.disputes.get(b.dispute);
          if (!d || d.status !== 'in_review' || d.round !== b.round) return 'dispute is not in review';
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
        const s = active(b.successor, 'successor');
        if (typeof s === 'string') return s;
        if (b.successor === b.retired) return 'successor must be a new identity';
        if (s.predecessor) return 'successor already succeeds another identity';
        if (s.type !== i.type) return 'successor must be the same type (agent or org)';
        return [{ role: 'recovery', pub: i.recoveryPub }];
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
        const s: Source = { id: b.source_id, name: b.name, pub: b.source_key, keyId: keyIdFromPub(b.source_key), tools: b.tools, environment: b.environment, hash: e.entry_hash };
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
      case 'receipt':
        this.receipts.set(e.entry_hash, { hash: e.entry_hash, seq: e.seq, recorded_at: e.recorded_at, body: b, disputes: [], flags: 0, extensions: [] });
        this.receiptOrder.push(e.entry_hash);
        this.dedupe.add(`r:${b.source_id}:${b.receipt_id}`);
        break;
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
        const r = this.receipts.get(b.target)!;
        r.disputes.push(e.entry_hash);
        this.disputes.set(e.entry_hash, {
          hash: e.entry_hash, target: b.target, by: b.by, byRole: b.by === r.body.agent ? 'agent' : 'source', claim: b.claim, proposed: b.proposed_outcome,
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
        const r = this.receipts.get(d.target)!;
        const src = this.sources.get(r.body.source_id)!;
        const other = d.byRole === 'agent' ? src.keyId : r.body.agent;
        for (const [rev, dec] of d.decisions) {
          const st = this.reviewerStats.get(rev) ?? { decisions: 0, withResult: 0 };
          st.decisions++;
          if (dec.decision === b.result) st.withResult++;
          this.reviewerStats.set(rev, st);
          const favored = dec.decision === 'uphold' ? other : d.by;
          const m = this.favors.get(rev) ?? new Map<string, number>();
          m.set(favored, (m.get(favored) ?? 0) + 1);
          this.favors.set(rev, m);
        }
        break;
      }
      case 'appeal': {
        const d = this.disputes.get(b.dispute)!;
        d.appealed = true;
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
        i.successor = b.successor;
        i.retireHash = e.entry_hash;
        this.identities.get(b.successor)!.predecessor = b.retired;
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

  eligibleReviewers(d: Dispute): string[] {
    const r = this.receipts.get(d.target)!;
    const out: string[] = [];
    for (const i of this.identities.values()) {
      if (i.type !== 'agent' || i.status !== 'active') continue;
      if (i.id === r.body.agent || d.priorReviewers.has(i.id)) continue;
      if (this.jobsInCategory(i.id, r.body.job_type) >= this.formula!.reviewer_min_jobs) out.push(i.id);
    }
    return out;
  }
}

export const OUTCOME_ORDER = OUTCOMES;
export const bodyKey = (kind: string, body: unknown) => kind + ':' + canonical(body);
