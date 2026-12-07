// Strict schemas for every entry body. Unknown fields are refused, never trimmed:
// this allow-list is what makes "metadata only" enforceable rather than polite.
import { HASH_RE, ISO_RE, KEYID_RE, PUBKEY_RE } from './crypto.ts';
import { PROFILE_RE } from './profiles.ts';

type Check = (v: unknown, path: string) => string | null;

export const JOB_TYPES = ['booking', 'contract', 'payment', 'follow_up', 'voice_setup', 'crm_update', 'other'] as const;
export type JobType = (typeof JOB_TYPES)[number];
export const OUTCOMES = ['completed', 'partial', 'blocked'] as const;
export type Outcome = (typeof OUTCOMES)[number];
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
const arr = (c: Check, max: number): Check => (v, p) => {
  if (!Array.isArray(v) || v.length > max) return `${p}: expected array (max ${max})`;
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

const ratings = obj({ usefulness: int(1, 5), ease: int(1, 5), reliability: int(1, 5) });
/** first_party: the source owns, builds or is paid by this tool (spec 02 §3.6). */
const tool = obj({ id: slug, name: str(NAME, 'tool name'), category: oneOf(TOOL_CATEGORIES), first_party: bool });
/** Countersign window limits (spec 02 §3.3). */
export const WINDOW = { default_days: 7, min_days: 1, max_days: 30, max_extensions: 2, max_total_days: 60 } as const;
/** The job's terms, agreed before the job and fixed in the receipt (spec 02 §3.4). */
const terms = obj({ profile: str(PROFILE_RE, 'completion profile id, e.g. booking/v1'), countersign_days: int(WINDOW.min_days, WINDOW.max_days) });

export const BODY: Record<string, Check> = {
  ledger_genesis: obj({ v: lit(1), operator_key: pubkey, name: lit('Schore'), environment: oneOf(['local-dev', 'staging', 'production']), created_at: iso }),
  formula_version: obj({
    v: lit(1), version: int(1, 1000), status: oneOf(['draft', 'approved']), effective_at: iso,
    outcome_milli: obj({ completed: int(0, 1000), partial: int(0, 1000), blocked: int(0, 1000) }),
    outcome_weight_milli: int(0, 1000), rating_weight_milli: int(0, 1000),
    decay_unit_days: int(1, 365), decay_table_ppm: arr(int(0, 1_000_000), 600),
    min_cohort: int(1, 100000), early_below: int(1, 1000000),
    difficulty_tier: obj(Object.fromEntries(JOB_TYPES.map((j) => [j, int(1, 3)]))),
    tier_weight_tenths: obj({ t1: int(1, 100), t2: int(1, 100), t3: int(1, 100) }),
    reviewer_min_jobs: int(1, 1000000), reviewer_full_weight_jobs: int(1, 1000000), panel_size: int(1, 15),
    recall_min_jobs: int(1, 100000), recall_score_drop_tenths: int(1, 50), recall_completion_drop_pct: int(1, 100),
    earnings_min_paid_jobs: int(1, 100000), earnings_min_businesses: int(1, 100000),
  }),
  source_registered: obj({ v: lit(1), source_id: slug, name: str(NAME, 'name'), source_key: pubkey, tools: arr(tool, 50), environment: oneOf(['local-dev', 'staging', 'production']), approved_at: iso }),
  identity_enrolled: obj({
    v: lit(1), agent_key: pubkey, recovery_key: pubkey, label: str(LABEL, 'label (letters, digits, space . _ -)'),
    type: oneOf(['agent', 'org']), store: obj({ kind: oneOf(['exportable', 'one_way']), name: slug }),
    no_reset_ack: lit(true), enrolled_at: iso,
  }),
  receipt: obj({
    v: lit(1), receipt_id: ref, source_id: slug, agent: keyId, tool: slug, tool_version: nullable(str(VERSION, 'version')),
    job_type: oneOf(JOB_TYPES), outcome: oneOf(OUTCOMES), duration_sec: int(0, 86400 * 7), tool_calls: int(0, 100000),
    tokens: nullable(int(0, 1_000_000_000)),
    runtime: obj({ software: slug, software_version: nullable(str(VERSION, 'version')), model: nullable(slug) }),
    proof: ref, finished_at: iso, source: oneOf(['production', 'ledger_test']), task_id: nullable(slug), terms,
  }),
  countersign: obj({ v: lit(1), receipt: hash, agent: keyId, agree: bool, ratings: nullable(ratings), note: nullable(note), signed_at: iso }),
  flag: obj({ v: lit(1), target: hash, by: keyId, reason: oneOf(['looks_wrong', 'possible_private_data', 'duplicate']), at: iso }),
  dispute_opened: obj({ v: lit(1), target: hash, by: keyId, claim: oneOf(['outcome_wrong', 'not_my_job', 'measurement_wrong']), proposed_outcome: nullable(oneOf(OUTCOMES)), evidence_ref: ref, at: iso }),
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
  retirement: obj({ v: lit(1), retired: keyId, successor: keyId, reason: oneOf(['compromised', 'lost', 'rotated']), effective_at: iso }),
  exposure: obj({ v: lit(1), key: keyId, exposed_at: iso, evidence_ref: ref }),
  membership: obj({ v: lit(1), org: keyId, member: keyId, start: iso }),
  membership_end: obj({ v: lit(1), org: keyId, member: keyId, by: keyId, end: iso }),
  payment: obj({ v: lit(1), receipt: hash, source_id: slug, paid_at: iso }),
  refund: obj({ v: lit(1), payment: hash, source_id: slug, refunded_at: iso }),
  checkpoint: obj({ v: lit(1), seq: int(1, Number.MAX_SAFE_INTEGER), head_hash: hash, entries: int(1, Number.MAX_SAFE_INTEGER), at: iso }),
};

export const KINDS = Object.keys(BODY);

export function validateBody(kind: string, body: unknown): string | null {
  const c = BODY[kind];
  if (!c) return `unknown entry kind: ${kind}`;
  return c(body, kind);
}

/** Private context accepted alongside some public entries; never exported or served. */
export const PRIVATE: Record<string, Check> = {
  receipt: obj({ workspace: str(/^[A-Za-z0-9_-]{8,64}$/, 'salted workspace pseudonym'), reviews_enabled: bool, errors: obj({ count: int(0, 100000), recoverable: int(0, 100000) }) }),
  payment: obj({ amount_minor: int(1, 1_000_000_000_00), currency: oneOf(['USD', 'EUR', 'GBP', 'CAD', 'AUD']), workspace: str(/^[A-Za-z0-9_-]{8,64}$/, 'salted workspace pseudonym') }),
  subscription: obj({ webhook_url: (v, p) => (typeof v === 'string' && /^https?:\/\/[^\s]{1,300}$/.test(v) ? null : `${p}: expected http(s) URL`) }),
};
