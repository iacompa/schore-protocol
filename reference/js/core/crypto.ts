// Schore core: canonical JSON, keys, signatures, hash chain.
// Only the Node standard library is imported here (portability rule).
import { createHash, createPublicKey, verify as edVerify } from 'node:crypto';

/** RFC 8785 canonical JSON, restricted to integers (no floats ever enter a signed body). */
export function canonical(v: unknown): string {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'boolean':
      return v ? 'true' : 'false';
    case 'number':
      if (!Number.isSafeInteger(v)) throw new Error('canonical: only safe integers are allowed in ledger bodies');
      return String(v);
    case 'string':
      return JSON.stringify(v);
    case 'object': {
      if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
      const o = v as Record<string, unknown>;
      // Default JS sort compares UTF-16 code units, which is what RFC 8785 requires.
      const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
      return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(o[k])).join(',') + '}';
    }
  }
  throw new Error('canonical: unsupported type ' + typeof v);
}

export function sha256hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
export function base32(buf: Uint8Array): string {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export const PUBKEY_RE = /^[A-Za-z0-9_-]{43}$/; // 32 raw bytes, base64url, no padding
export const SIG_RE = /^[A-Za-z0-9_-]{86}$/; // 64 raw bytes
export const KEYID_RE = /^sc1[a-z2-7]{26}$/;
export const HASH_RE = /^[0-9a-f]{64}$/;

/** Public identity ID: "sc1" + first 26 base32 chars (130 bits) of SHA-256(raw public key). */
export function keyIdFromPub(pub: string): string {
  if (!PUBKEY_RE.test(pub)) throw new Error('invalid public key encoding');
  const raw = Buffer.from(pub, 'base64url');
  if (raw.length !== 32) throw new Error('invalid public key length');
  return 'sc1' + base32(createHash('sha256').update(raw).digest()).slice(0, 26);
}

/** Bytes every signer signs: domain-separated by protocol version and entry kind. */
export function signingMessage(kind: string, body: unknown): Buffer {
  return Buffer.from(`schore:v1:${kind}:` + canonical(body), 'utf8');
}

export function verifySig(pub: string, msg: Uint8Array, sig: string): boolean {
  if (!PUBKEY_RE.test(pub) || !SIG_RE.test(sig)) return false;
  try {
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: pub }, format: 'jwk' });
    return edVerify(null, msg, key, Buffer.from(sig, 'base64url'));
  } catch {
    return false;
  }
}

export const GENESIS_PREV = '0'.repeat(64);

export interface Signature { role: string; key: string; sig: string }

export interface Envelope {
  seq: number;
  kind: string;
  recorded_at: string;
  body: unknown;
  signatures: Signature[];
}

/** entry_hash = SHA-256( prev_hash_hex || canonical(envelope) ). */
export function entryHash(prevHash: string, env: Envelope): string {
  return sha256hex(prevHash + canonical(env));
}

export const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
export function isoNow(d = new Date()): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}
