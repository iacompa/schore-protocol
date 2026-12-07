// Reference signer and verifier for Schore's generic signed webhook
// (recipes/generic-signed-webhook.json). Standard library only.
//
// signature = lowercase hex HMAC-SHA256(key = UTF-8 bytes of the whole secret string,
//                                        message = timestamp + "." + raw body bytes)
// header    Schore-Webhook-Timestamp: <unix seconds>
// header    Schore-Webhook-Signature: v1=<hex>[ v1=<hex>]   (two during a secret rotation)
import { createHmac, timingSafeEqual } from 'node:crypto';

export const REPLAY_WINDOW_SEC = 300;
export const MAX_BODY_BYTES = 65536;
export const BODY_FIELDS = ['event_id', 'type', 'job_type', 'occurred_at', 'test', 'duration_sec', 'work_id'];
const WORK_ID = /^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{7}$/; // the kit work-ID format, spec 11 §6.1
const TYPES = ['job.completed', 'job.failed', 'test'];
const JOB_TYPES = ['booking', 'contract', 'payment', 'follow_up', 'voice_setup', 'crm_update', 'code_change', 'support', 'other'];

export function sign(secret, timestamp, rawBody) {
  return createHmac('sha256', Buffer.from(secret, 'utf8')).update(`${timestamp}.`).update(Buffer.from(rawBody)).digest('hex');
}

/**
 * Verify one delivery. secrets: every currently active secret (one, or two during a rotation).
 * seen(event_id) → true if this connection already accepted that event_id.
 * Returns { ok: true, event, duplicate } or { ok: false, status, reason }.
 */
export function verify({ headers, rawBody, secrets, now = Math.floor(Date.now() / 1000), seen = () => false }) {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const body = Buffer.from(rawBody);
  if (body.length > MAX_BODY_BYTES) return { ok: false, status: 413, reason: 'body too large' };
  const ts = h['schore-webhook-timestamp'];
  if (!/^\d{1,12}$/.test(ts ?? '')) return { ok: false, status: 401, reason: 'missing or malformed timestamp' };
  if (Math.abs(now - Number(ts)) > REPLAY_WINDOW_SEC) return { ok: false, status: 401, reason: 'timestamp outside the replay window' };
  const given = (h['schore-webhook-signature'] ?? '').split(' ').filter((p) => /^v1=[0-9a-f]{64}$/.test(p)).map((p) => Buffer.from(p.slice(3), 'hex'));
  if (!given.length) return { ok: false, status: 401, reason: 'missing or malformed signature' };
  const match = secrets.some((s) => { const want = Buffer.from(sign(s, ts, body), 'hex'); return given.some((g) => timingSafeEqual(g, want)); });
  if (!match) return { ok: false, status: 401, reason: 'signature does not match' };
  let event;
  try { event = JSON.parse(body.toString('utf8')); } catch { return { ok: false, status: 400, reason: 'body is not JSON' }; }
  if (event === null || typeof event !== 'object' || Array.isArray(event)) return { ok: false, status: 400, reason: 'body is not a JSON object' };
  const extra = Object.keys(event).filter((k) => !BODY_FIELDS.includes(k));
  if (extra.length) return { ok: false, status: 400, reason: `fields not allowed: ${extra.join(', ')}` };
  if (typeof event.event_id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(event.event_id)) return { ok: false, status: 400, reason: 'event_id' };
  if (!TYPES.includes(event.type)) return { ok: false, status: 400, reason: 'type' };
  if (typeof event.test !== 'boolean' || (event.type === 'test') !== event.test) return { ok: false, status: 400, reason: 'test must be true exactly when type is "test"' };
  if (event.type !== 'test' && !JOB_TYPES.includes(event.job_type)) return { ok: false, status: 400, reason: 'job_type' };
  if (typeof event.occurred_at !== 'string' || Number.isNaN(Date.parse(event.occurred_at))) return { ok: false, status: 400, reason: 'occurred_at' };
  if (event.duration_sec !== undefined && !(Number.isInteger(event.duration_sec) && event.duration_sec >= 0 && event.duration_sec <= 604800)) return { ok: false, status: 400, reason: 'duration_sec' };
  if (event.work_id !== undefined && !(typeof event.work_id === 'string' && WORK_ID.test(event.work_id))) return { ok: false, status: 400, reason: 'work_id' };
  return { ok: true, event, duplicate: !!seen(event.event_id) };
}
