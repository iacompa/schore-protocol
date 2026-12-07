// Completion profiles (spec 02 §3.4): the published rule for what counts as a finished
// job, one per job type and version. A receipt names the profile it was judged against
// in its terms, so the rule can never change after the job. Every v1 profile is a DRAFT:
// it is to be measured against human review on real jobs before it is final.
import type { JobType } from './schema.ts';

export interface Profile {
  job_type: JobType;
  status: 'draft' | 'final';
  /** How long the source waits after the agent finishes for the outcome event. */
  wait_minutes: number;
  completed: string;
  partial: string | null;
  blocked: string;
}

export const PROFILES: Record<string, Profile> = {
  'booking/v1': {
    job_type: 'booking', status: 'draft', wait_minutes: 0,
    completed: 'A booking exists in the source system for this job when the agent finishes.',
    partial: null,
    blocked: 'No booking exists.',
  },
  'crm_update/v1': {
    job_type: 'crm_update', status: 'draft', wait_minutes: 0,
    completed: 'The record change the job asked for (contact, company, opportunity or task) is saved in the source system.',
    partial: null,
    blocked: 'Nothing was saved.',
  },
  'follow_up/v1': {
    job_type: 'follow_up', status: 'draft', wait_minutes: 15,
    completed: 'The message was delivered within the wait.',
    partial: null,
    blocked: 'The message bounced or failed, or no delivery was recorded within the wait.',
  },
  'payment/v1': {
    job_type: 'payment', status: 'draft', wait_minutes: 7 * 24 * 60,
    completed: 'The invoice was paid or the payment succeeded within the wait.',
    partial: 'The invoice was sent but not paid within the wait.',
    blocked: 'The payment failed, or no invoice was sent.',
  },
  'contract/v1': {
    job_type: 'contract', status: 'draft', wait_minutes: 14 * 24 * 60,
    completed: 'The contract was signed within the wait.',
    partial: 'The contract was viewed or questioned but not signed within the wait.',
    blocked: 'The contract was declined, or nothing happened within the wait.',
  },
  // Draft, owner decision 2026-12-07 (code hosts; examples/event-mappings/github-pull-request-merged.json).
  // Pull-request merges only: CI runs and deployments are not covered by this profile.
  'code_change/v1': {
    job_type: 'code_change', status: 'draft', wait_minutes: 7 * 24 * 60,
    completed: 'The pull request (or merge request) the job opened or updated was merged within the wait.',
    partial: null,
    blocked: 'It was closed without merging, or not merged within the wait.',
  },
  // Draft, owner decision 2026-12-07 (drift row 67): support tickets and conversations. The 3-day wait is a starting
  // choice to be checked on real jobs. A reply is a public message to the customer from the business's side: not an
  // internal note, not an automatic acknowledgement, not the customer's own message. Resolved is the tool's solved or
  // closed state, read at the end of the wait; waiting-on-customer states (pending, snoozed) are not resolved.
  'support/v1': {
    job_type: 'support', status: 'draft', wait_minutes: 3 * 24 * 60,
    completed: 'A reply was sent to the customer, and the ticket or conversation the job handled is in the tool\'s resolved state at the end of the wait.',
    partial: 'A reply was sent to the customer, but the ticket or conversation is not resolved at the end of the wait.',
    blocked: 'No reply was sent to the customer within the wait, whether or not the ticket was closed.',
  },
};

export const PROFILE_RE = /^[a-z_]{1,24}\/v[0-9]{1,3}$/;
/** The current profile for a job type, or null when the type has none (no receipt can be made). */
export const profileFor = (job: JobType): string | null => {
  const ids = Object.keys(PROFILES).filter((id) => PROFILES[id].job_type === job);
  return ids.length ? ids.sort((a, b) => Number(b.split('/v')[1]) - Number(a.split('/v')[1]))[0] : null;
};
