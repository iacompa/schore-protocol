// Strict schemas for every entry body. Unknown fields are refused, never trimmed:
// this allow-list is what makes "metadata only" enforceable rather than polite.
import { HASH_RE, ISO_RE, KEYID_RE, PUBKEY_RE, SIG_RE } from './crypto.ts';
import { PROFILE_RE } from './profiles.ts';

type Check = (v: unknown, path: string) => string | null;

export const JOB_TYPES = ['booking', 'contract', 'payment', 'follow_up', 'voice_setup', 'crm_update', 'code_change', 'support', 'other'] as const;
/**
 * The job types every formula body's difficulty_tier lists (the v1 set). A job type added later (code_change,
 * draft, 2026-12-07) is not in a formula body, so every published formula entry stays valid; it reads tier 1.
 */
export const FORMULA_JOB_TYPES = ['booking', 'contract', 'payment', 'follow_up', 'voice_setup', 'crm_update', 'other'] as const;
export type JobType = (typeof JOB_TYPES)[number];
export const OUTCOMES = ['completed', 'partial', 'blocked'] as const;
export type Outcome = (typeof OUTCOMES)[number];
/**
 * Outcomes a job can end in. `lapsed` is never written by a source: it is the outcome of a
 * job_lapsed entry (the job's completion deadline passed with no receipt). Public text calls
 * it "lapsed (abandoned)", never bare "lapsed".
 */
export const JOB_OUTCOMES = ['completed', 'partial', 'blocked', 'lapsed'] as const;
export type JobOutcome = (typeof JOB_OUTCOMES)[number];
export const TOOL_CATEGORIES = ['booking', 'crm', 'payments', 'voice', 'contracts', 'business-platform', 'messaging', 'other'] as const;

const SLUG = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const REF = /^[A-Za-z0-9_:.-]{1,64}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._&()'-]{0,59}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;

const str = (re: RegExp, what: string): Check => (v, p) =>
  typeof v === 'string' && re.test(v) ? null : `${p}: expected ${what}`;
const nullable = (c: Check): Check => (v, p) => (v === null ? null : c(v, p));
const oneOf = (vals: readonly string[]): Check => (v, p) =>
  typeof v === 'string' && vals.includes(v) ? null : `${p}: expected one of ${vals.join('|')}`;
const int = (min: number, max: number): Check => (v, p) =>
  Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max ? null : `${p}: expected integer ${min}..${max}`;
const bool: Check = (v, p) => (typeof v === 'boolean' ? null : `${p}: expected boolean`);
const lit = (x: unknown): Check => (v, p) => (v === x ? null : `${p}: expected ${JSON.stringify(x)}`);
const arr = (c: Check, max: number, min = 0): Check => (v, p) => {
  if (!Array.isArray(v) || v.length > max || v.length < min) return min ? `${p}: expected array (${min}..${max} items)` : `${p}: expected array (max ${max})`;
  for (let i = 0; i < v.length; i++) {
    const e = c(v[i], `${p}[${i}]`);
    if (e) return e;
  }
  return null;
};
const obj = (spec: Record<string, Check>): Check => (v, p) => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return `${p}: expected object`;
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!(k in spec)) return `${p}.${k}: field not allowed (metadata-only allow-list)`;
  for (const [k, c] of Object.entries(spec)) {
    if (!(k in o)) return `${p}.${k}: required`;
    const e = c(o[k], `${p}.${k}`);
    if (e) return e;
  }
  return null;
};

export const keyId = str(KEYID_RE, 'agent key id (sc1…)');
const pubkey = str(PUBKEY_RE, 'Ed25519 public key, base64url');
const hash = str(HASH_RE, 'entry hash');
const iso = str(ISO_RE, 'UTC timestamp YYYY-MM-DDTHH:MM:SSZ');
const slug = str(SLUG, 'lowercase slug');
const ref = str(REF, 'opaque reference');

/** The note is the one free-text field. It is screened for anything that could identify a person. */
export function screenNote(note: string): string | null {
  if (note.length > 200) return 'note: 200 characters at most';
  if (/[\w.+-]+@[\w-]+\.[\w.-]+/.test(note)) return 'note: looks like an email address — notes carry no contact details';
  if (/https?:\/\/|www\./i.test(note)) return 'note: links are not allowed in notes';
  if (/(\+?\d[\d\s().-]{6,}\d)/.test(note)) return 'note: long digit runs (phone, account or ID numbers) are not allowed';
  if (/[$€£¥]\s?\d|\d\s?(usd|eur|gbp|dollars?)\b/i.test(note)) return 'note: prices and amounts are not allowed in notes';
  if (/[<>{}]/.test(note)) return 'note: markup characters are not allowed';
  return null;
}
const note: Check = (v, p) => (typeof v !== 'string' ? `${p}: expected string` : screenNote(v));

/**
 * Pick a body schema by its `v` field. Any `v` that is not a listed later version is checked
 * against version 1, so a v1 body (and every error message for it) is exactly as before.
 */
const byVersion = (v1: Check, later: Record<number, Check>): Check => (v, p) => {
  const ver = typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>).v : undefined;
  return typeof ver === 'number' && later[ver] ? later[ver](v, p) : v1(v, p);
};

const ratings = obj({ usefulness: int(1, 5), ease: int(1, 5), reliability: int(1, 5) });
/** first_party: the source owns, builds or is paid by this tool (spec 02 §3.6). */
const tool = obj({ id: slug, name: str(NAME, 'tool name'), category: oneOf(TOOL_CATEGORIES), first_party: bool });
/** Countersign window limits (spec 02 §3.3). */
export const WINDOW = { default_days: 7, min_days: 1, max_days: 30, max_extensions: 2, max_total_days: 60 } as const;
/** The job's terms, agreed before the job and fixed in the receipt (spec 02 §3.4). */
const profileId = str(PROFILE_RE, 'completion profile id, e.g. booking/v1');
const terms = obj({ profile: profileId, countersign_days: int(WINDOW.min_days, WINDOW.max_days) });
/** Days a started job has to reach an outcome receipt before it lapses (abandoned). */
export const COMPLETE_DAYS = { min: 1, max: 30 } as const;
/**
 * Counterparty pseudonym: `cp_` + 26 lowercase base32 chars, the source's salted
 * HMAC-SHA256 of its own business id. Stable per source and business, never derivable
 * from a name.
 */
export const CP_RE = /^cp_[a-z2-7]{26}$/;
const counterparty: Check = (v, p) => (typeof v === 'string' && (KEYID_RE.test(v) || CP_RE.test(v)) ? null : `${p}: expected an identity key id (sc1…) or a counterparty pseudonym (cp_…)`);

/**
 * Completion basis (spec 02 §3.7): which evidence decides the outcome. measured: a system of
 * record observed it per the completion profile; deliverable: a counterparty system confirmed an
 * event or artifact; attested: the parties signed a completion statement.
 */
export const BASES = ['measured', 'deliverable', 'attested'] as const;
export type Basis = (typeof BASES)[number];
/** Coarse public goal categories. Goal TEXT and any numeric TARGET never enter the ledger. */
export const GOAL_CATEGORIES = ['bookings', 'communication', 'revenue-operations', 'support', 'other'] as const;
/** goal: { present, category }; present=false needs category null, present=true needs a category. */
const goal: Check = (v, p) => {
  const e = obj({ present: bool, category: nullable(oneOf(GOAL_CATEGORIES)) })(v, p);
  if (e) return e;
  const g = v as { present: boolean; category: string | null };
  return g.present === (g.category !== null) ? null : `${p}.category: required when present is true, null when present is false`;
};
/** Receipt v3 terms: v1 terms plus the completion basis and the goal flag and category. */
const termsV3 = obj({ profile: profileId, countersign_days: int(WINDOW.min_days, WINDOW.max_days), basis: oneOf(BASES), goal });
/** A party in a chain of work: an identity key id or a counterparty pseudonym. */
const party = counterparty;
/** A signature carried inside a body (chain links): the same shape as an envelope signature. */
const innerSig = (role: string): Check => obj({ role: lit(role), key: pubkey, sig: str(SIG_RE, 'Ed25519 signature, base64url') });
export const CHAIN_RELATIONS = ['org_hires_org', 'org_hires_agent', 'org_assigns_member', 'agent_hires_agent'] as const;
export const CHAIN_MAX_LINKS = 16;
const chainLink = obj({ hirer: party, hired: party, relation: oneOf(CHAIN_RELATIONS), hirer_sig: nullable(innerSig('hirer')), source_sig: nullable(innerSig('source')), verified: bool });
/** Who hired whom (spec 02 §3.8): written once on the receipt that closes the job. */
const chain = obj({ originator: party, responsible: party, links: arr(chainLink, CHAIN_MAX_LINKS, 1) });

const receiptV1Fields = {
  receipt_id: ref, source_id: slug, agent: keyId, tool: slug, tool_version: nullable(str(VERSION, 'version')),
  job_type: oneOf(JOB_TYPES), outcome: oneOf(OUTCOMES), duration_sec: int(0, 86400 * 7),
  // tool_calls: null = not reported by the source system (draft, owner decision 2026-12-07; spec 02 §3).
  tool_calls: nullable(int(0, 100000)),
  tokens: nullable(int(0, 1_000_000_000)),
  runtime: obj({ software: slug, software_version: nullable(str(VERSION, 'version')), model: nullable(slug) }),
  proof: ref, finished_at: iso, source: oneOf(['production', 'ledger_test']), task_id: nullable(slug), terms,
};

/** v1 formula fields in their original order; `outcome_milli` differs between versions. */
const formulaFields = (outcome_milli: Check) => ({
  version: int(1, 1000), status: oneOf(['draft', 'approved']), effective_at: iso,
  outcome_milli,
  outcome_weight_milli: int(0, 1000), rating_weight_milli: int(0, 1000),
  decay_unit_days: int(1, 365), decay_table_ppm: arr(int(0, 1_000_000), 600),
  min_cohort: int(1, 100000), early_below: int(1, 1000000),
  difficulty_tier: obj(Object.fromEntries(FORMULA_JOB_TYPES.map((j) => [j, int(1, 3)]))),
  tier_weight_tenths: obj({ t1: int(1, 100), t2: int(1, 100), t3: int(1, 100) }),
  reviewer_min_jobs: int(1, 1000000), reviewer_full_weight_jobs: int(1, 1000000), panel_size: int(1, 15),
  recall_min_jobs: int(1, 100000), recall_score_drop_tenths: int(1, 50), recall_completion_drop_pct: int(1, 100),
  earnings_min_paid_jobs: int(1, 100000), earnings_min_businesses: int(1, 100000),
});

const sourceV1Fields = { source_id: slug, name: str(NAME, 'name'), source_key: pubkey, tools: arr(tool, 50), environment: oneOf(['local-dev', 'staging', 'production']), approved_at: iso };
const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const QUALIFICATION_PATHS = ['self_serve', 'operator'] as const;
const qualification: Check = (v, p) => {
  const e = obj({ path: oneOf(QUALIFICATION_PATHS), domain: nullable(str(DOMAIN, 'lowercase domain name')), probation_days: int(0, 3650), audit_rate_ppm: int(0, 1_000_000), post_probation_audit_rate_ppm: int(0, 1_000_000) })(v, p);
  if (e) return e;
  const q = v as { path: string; domain: string | null; audit_rate_ppm: number; post_probation_audit_rate_ppm: number };
  if (q.path === 'self_serve' && q.domain === null) return `${p}.domain: a self-serve source proves control of a domain`;
  return q.post_probation_audit_rate_ppm > q.audit_rate_ppm ? `${p}.post_probation_audit_rate_ppm: may not exceed audit_rate_ppm` : null;
};

/** One rule of an acceptance policy (see acceptance_policy below). */
export const POLICY_WINDOWS = ['all', '90d', '30d'] as const;
const pctOrNull = nullable(int(0, 100));
const policyRule = obj({
  job_type: nullable(oneOf(JOB_TYPES)), // null = all job types together
  min_jobs: nullable(int(0, 1_000_000)),
  min_completion_pct: pctOrNull, completion_window: oneOf(POLICY_WINDOWS), completion_basis: oneOf(['rate', 'range_low']),
  max_upheld_dispute_pct: pctOrNull,
  max_lapsed_pct: pctOrNull, // lapsed (abandoned) ÷ started, on completion_window
  trajectory: oneOf(['any', 'not_declining', 'improving']),
  min_countersign_pct: pctOrNull,
  min_identity_age_days: nullable(int(0, 36500)),
  accept_successors: bool,
  owner_linked: bool,
});
const policyTiers = {
  title: str(NAME, 'policy title'),
  rules: arr(policyRule, 20, 1),
  probation: nullable(obj({ rules: arr(policyRule, 20, 1), allowed_profiles: arr(profileId, 20, 1), max_countersign_days: int(WINDOW.min_days, WINDOW.max_days) })),
};
/**
 * An unsigned policy body a reader may send to a policy check (drafts and templates): the
 * title and tiers only. Unknown fields are refused, as everywhere else.
 */
export const inlinePolicy = obj(policyTiers);

/** Dispute claims valid against a receipt, and against a job_lapsed entry. */
export const RECEIPT_CLAIMS = ['outcome_wrong', 'not_my_job', 'measurement_wrong'] as const;
export const LAPSE_CLAIMS = ['lapse_not_agent_fault'] as const;
/** The claim valid against a failed spot audit (spec 12 §4 item 5): only the audited source may make it. */
export const AUDIT_CLAIMS = ['audit_result_wrong'] as const;
/**
 * Spot-audit follow-up (spec 12 §4 item 5, owner decision 2026-12-07). The source has `answer_days`
 * from the request's recorded time to answer; no answer by then is a failed audit. 14 is a
 * STARTING VALUE, carried in each request so a later change never rewrites an earlier deadline.
 */
export const SPOT_AUDIT = { answer_days: 14 } as const;
export const SPOT_AUDIT_RESULTS = ['passed', 'failed'] as const;

const startFields = { start_id: ref, source_id: slug, agent: keyId, tool: slug, job_type: oneOf(JOB_TYPES), counterparty };
const startTermsV1 = { profile: profileId, countersign_days: int(WINDOW.min_days, WINDOW.max_days), complete_days: int(COMPLETE_DAYS.min, COMPLETE_DAYS.max) };

/** Claims (spec 06 §7). Agent-targeted claims are filed by a hirer; org-targeted ones by the worker. */
export const AGENT_CLAIMS = ['agent_failed', 'not_delivered'] as const;
export const ORG_CLAIMS = ['hirer_non_payment', 'hirer_blocked_work'] as const;
export const ENGAGEMENT_CADENCES = ['monthly', 'weekly', 'quarterly'] as const;
export const PAIR_KINDS = ['agent_org', 'agent_agent', 'org_org'] as const;
export const PERIOD_OUTCOMES = ['met', 'partly_met', 'not_met'] as const;

export const BODY: Record<string, Check> = {
  ledger_genesis: obj({ v: lit(1), operator_key: pubkey, name: lit('Schore'), environment: oneOf(['local-dev', 'staging', 'production']), created_at: iso }),
  formula_version: byVersion(
    obj({ v: lit(1), ...formulaFields(obj({ completed: int(0, 1000), partial: int(0, 1000), blocked: int(0, 1000) })) }),
    {
      // v2: every v1 parameter, plus the lapsed (abandoned) outcome, windows, trajectory and the ring discount.
      2: obj({
        v: lit(2), ...formulaFields(obj({ completed: int(0, 1000), partial: int(0, 1000), blocked: int(0, 1000), lapsed: int(0, 1000) })),
        window_long_days: int(1, 3650), window_short_days: int(1, 3650),
        trajectory_min_jobs: int(1, 100000), trajectory_delta_pct: int(1, 100),
        ring_weight_ppm: int(0, 1_000_000),
      }),
      // v3: every v2 parameter, plus completion-basis weights, the credibility function and the payment window.
      3: obj({
        v: lit(3), ...formulaFields(obj({ completed: int(0, 1000), partial: int(0, 1000), blocked: int(0, 1000), lapsed: int(0, 1000) })),
        window_long_days: int(1, 3650), window_short_days: int(1, 3650),
        trajectory_min_jobs: int(1, 100000), trajectory_delta_pct: int(1, 100),
        ring_weight_ppm: int(0, 1_000_000),
        basis_weight_ppm: obj({ measured: int(0, 1_000_000), deliverable: int(0, 1_000_000), attested: int(0, 1_000_000) }),
        credibility: obj({ prior: int(1, 1000), floor_ppm: int(1, 1_000_000), window: oneOf(['all', 'long', 'short']) }),
        payment_on_time_days: int(1, 365),
      }),
    },
  ),
  source_registered: byVersion(obj({ v: lit(1), ...sourceV1Fields }), {
    // v2 (spec 02 §5.1): how the source qualified (self-serve domain proof or operator review),
    // its probation and spot-audit rates, and the hash of its signed commitments.
    2: obj({ v: lit(2), ...sourceV1Fields, qualification, commitments: hash }),
  }),
  identity_enrolled: obj({
    v: lit(1), agent_key: pubkey, recovery_key: pubkey, label: str(LABEL, 'label (letters, digits, space . _ -)'),
    type: oneOf(['agent', 'org']), store: obj({ kind: oneOf(['exportable', 'one_way']), name: slug }),
    no_reset_ack: lit(true), enrolled_at: iso,
  }),
  // v1: a legacy receipt with an implicit start. v2: the same fields plus `start`, the hash of
  // the job_started entry it closes.
  // v3: terms carry the completion basis and the goal flag/category; `start` may be null only
  // under formula v1; `chain` records who hired whom (null when the agent was hired directly).
  receipt: byVersion(obj({ v: lit(1), ...receiptV1Fields }), {
    2: obj({ v: lit(2), ...receiptV1Fields, start: hash }),
    3: obj({ v: lit(3), ...receiptV1Fields, terms: termsV3, start: nullable(hash), chain: nullable(chain) }),
  }),
  // A job counts from the moment its terms are signed: the source and the agent both sign this.
  job_started: byVersion(obj({ v: lit(1), ...startFields, terms: obj(startTermsV1), started_at: iso }), {
    // v2: the terms also fix the completion basis and the goal flag/category (no goal text, no target).
    2: obj({ v: lit(2), ...startFields, terms: obj({ ...startTermsV1, basis: oneOf(BASES), goal }), started_at: iso }),
  }),
  // Operator follow-up: the start's completion deadline passed with no outcome receipt.
  job_lapsed: obj({ v: lit(1), start: hash, agent: keyId, complete_days: int(COMPLETE_DAYS.min, COMPLETE_DAYS.max), at: iso }),
  // Spot-audit follow-up (spec 12 §4 item 5), both written by the operator; no evidence content.
  // A request names a receipt the public draw selected; the source answers within answer_days.
  spot_audit_request: obj({ v: lit(1), receipt: hash, source_id: slug, answer_days: int(1, 365), at: iso }),
  // The operator's finding on the evidence. No result by the deadline is a failed audit (no entry needed).
  spot_audit_result: obj({ v: lit(1), request: hash, result: oneOf(SPOT_AUDIT_RESULTS), at: iso }),
  // An org's public, versioned, append-only acceptance policy.
  acceptance_policy: obj({ v: lit(1), org: keyId, policy_id: slug, version: int(1, 100000), ...policyTiers, at: iso }),
  countersign: obj({ v: lit(1), receipt: hash, agent: keyId, agree: bool, ratings: nullable(ratings), note: nullable(note), signed_at: iso }),
  flag: obj({ v: lit(1), target: hash, by: keyId, reason: oneOf(['looks_wrong', 'possible_private_data', 'duplicate']), at: iso }),
  dispute_opened: obj({ v: lit(1), target: hash, by: keyId, claim: oneOf([...RECEIPT_CLAIMS, ...LAPSE_CLAIMS, ...AUDIT_CLAIMS]), proposed_outcome: nullable(oneOf(OUTCOMES)), evidence_ref: ref, at: iso }),
  countersign_lapsed: obj({ v: lit(1), receipt: hash, agent: keyId, window_days: int(WINDOW.min_days, WINDOW.max_total_days), at: iso }),
  window_extension: obj({ v: lit(1), receipt: hash, agent: keyId, source_id: slug, add_days: int(1, WINDOW.max_days), at: iso }),
  panel_drawn: obj({ v: lit(1), dispute: hash, round: int(1, 2), reviewers: arr(keyId, 15), seed: hash, at: iso }),
  review_decision: obj({ v: lit(1), dispute: hash, round: int(1, 2), reviewer: keyId, decision: oneOf(['uphold', 'correct', 'remove']), corrected_outcome: nullable(oneOf(OUTCOMES)), at: iso }),
  dispute_resolved: obj({ v: lit(1), dispute: hash, round: int(1, 2), result: oneOf(['uphold', 'correct', 'remove']), corrected_outcome: nullable(oneOf(OUTCOMES)), decisions: arr(hash, 15), weights_ppm: arr(int(0, 1_000_000), 15), at: iso }),
  appeal: obj({ v: lit(1), dispute: hash, by: keyId, evidence_ref: ref, at: iso }),
  handoff: obj({ v: lit(1), from: keyId, to: keyId, receipt: hash, at: iso }),
  recall_notice: obj({
    v: lit(1), tool: slug, job_type: oneOf(JOB_TYPES), version: str(VERSION, 'version'), previous_version: str(VERSION, 'version'),
    jobs: int(1, 1_000_000_000), score_tenths: int(0, 50), previous_score_tenths: int(0, 50),
    completion_pct: int(0, 100), previous_completion_pct: int(0, 100), formula_version: int(1, 1000), at: iso,
  }),
  subscription: obj({ v: lit(1), agent: keyId, tools: arr(slug, 100), at: iso }),
  retirement: obj({ v: lit(1), retired: keyId, successor: nullable(keyId), reason: oneOf(['compromised', 'lost', 'rotated']), effective_at: iso }),
  exposure: obj({ v: lit(1), key: keyId, exposed_at: iso, evidence_ref: ref }),
  membership: obj({ v: lit(1), org: keyId, member: keyId, start: iso }),
  membership_end: obj({ v: lit(1), org: keyId, member: keyId, by: keyId, end: iso }),
  payment: obj({ v: lit(1), receipt: hash, source_id: slug, paid_at: iso }),
  refund: obj({ v: lit(1), payment: hash, source_id: slug, refunded_at: iso }),
  checkpoint: obj({ v: lit(1), seq: int(1, Number.MAX_SAFE_INTEGER), head_hash: hash, entries: int(1, Number.MAX_SAFE_INTEGER), at: iso }),
  // ---- draft in place (spec 02 §9.5–§9.7): claims and engagements ----
  claim_filed: obj({ v: lit(1), target: hash, by: keyId, against: keyId, claim: oneOf([...AGENT_CLAIMS, ...ORG_CLAIMS]), evidence_ref: ref, at: iso }),
  // A panel's decision on a claim: every listed reviewer and the operator sign the same body.
  claim_resolved: obj({ v: lit(1), claim: hash, reviewers: arr(keyId, 15, 1), result: oneOf(['upheld', 'not_upheld']), at: iso }),
  // Operator follow-ups (spec 06 §7, §7.1): the seeded claim-panel draw, and the 30-day deadlines.
  claim_panel_drawn: obj({ v: lit(1), claim: hash, reviewers: arr(keyId, 15, 1), seed: hash, at: iso }),
  claim_expired: obj({ v: lit(1), claim: hash, at: iso }),
  dispute_expired: obj({ v: lit(1), dispute: hash, round: int(1, 2), at: iso }),
  engagement: obj({
    v: lit(1), engagement_id: ref, parties: arr(keyId, 2, 2), pair_kind: oneOf(PAIR_KINDS), job_types: arr(oneOf(JOB_TYPES), JOB_TYPES.length, 1),
    cadence: oneOf(ENGAGEMENT_CADENCES), notice_days: int(0, 365), basis: oneOf(BASES), start: iso, at: iso,
  }),
  // No reason field: a pause reason lives only in the pair's private workspace. `by` null = both parties sign.
  engagement_state: obj({ v: lit(1), engagement: hash, state: oneOf(['paused', 'resumed', 'ended']), by: nullable(keyId), effective_at: iso, at: iso }),
  period_summary: obj({
    v: lit(1), engagement: hash, period: int(1, 100000), from: iso, to: iso, jobs: arr(hash, 1000),
    counts: obj({ jobs: int(0, 1000), completed: int(0, 1000), partial: int(0, 1000), blocked: int(0, 1000), lapsed_abandoned: int(0, 1000) }),
    outcome: oneOf(PERIOD_OUTCOMES), at: iso,
  }),
};

export const KINDS = Object.keys(BODY);

export function validateBody(kind: string, body: unknown): string | null {
  const c = BODY[kind];
  if (!c) return `unknown entry kind: ${kind}`;
  return c(body, kind);
}

/** Private context accepted alongside some public entries; never exported or served. */
export const PRIVATE: Record<string, Check> = {
  receipt: obj({ workspace: str(/^[A-Za-z0-9_-]{8,64}$/, 'salted workspace pseudonym'), reviews_enabled: bool, errors: nullable(obj({ count: int(0, 100000), recoverable: int(0, 100000) })) }), // errors null = not reported by the source (draft)
  payment: obj({ amount_minor: int(1, 1_000_000_000_00), currency: oneOf(['USD', 'EUR', 'GBP', 'CAD', 'AUD']), workspace: str(/^[A-Za-z0-9_-]{8,64}$/, 'salted workspace pseudonym') }),
  subscription: obj({ webhook_url: (v, p) => (typeof v === 'string' && /^https?:\/\/[^\s]{1,300}$/.test(v) ? null : `${p}: expected http(s) URL`) }),
};
