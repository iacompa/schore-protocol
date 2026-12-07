#!/usr/bin/env node
// Schore kit — the agent-side library and CLI.
//
// Rules this file is built around (spec/01-identity-and-keys.md):
//  - Keys are generated HERE, on the agent's side. The ledger only ever receives
//    public keys and signatures. There is no custodial option and no reset.
//  - The private key never leaves its store in the clear: no command prints it,
//    no request carries it, no log contains it. The model asks for a signature;
//    this code signs inside the store and returns only the signature.
//  - An identity key may only be BORN in a store the owner can export from.
//    A one-way store may hold a WORKING COPY, never the only copy.
//
// Zero npm dependencies: node: built-ins only.

import {
  createHash, createPrivateKey, createPublicKey, createCipheriv, createDecipheriv,
  generateKeyPairSync, randomBytes, pbkdf2Sync, sign as edSign, verify as edVerify,
} from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, readdirSync, unlinkSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// ------------------------------------------------------------------ wire format

/** RFC 8785 canonical JSON, integers only (matches the ledger). */
export function canonical(v) {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'boolean': return v ? 'true' : 'false';
    case 'number':
      if (!Number.isSafeInteger(v)) throw new Error('canonical: only safe integers are allowed');
      return String(v);
    case 'string': return JSON.stringify(v);
    case 'object': {
      if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
      const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
      return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
    }
  }
  throw new Error('canonical: unsupported type ' + typeof v);
}

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
function base32(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function keyIdFromPub(pub) {
  const raw = Buffer.from(pub, 'base64url');
  if (raw.length !== 32) throw new Error('invalid public key');
  return 'sc1' + base32(createHash('sha256').update(raw).digest()).slice(0, 26);
}
export const signingMessage = (kind, body) => Buffer.from(`schore:v1:${kind}:` + canonical(body), 'utf8');
export const isoNow = (d = new Date()) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
export function verify(pub, kind, body, sig) {
  try {
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: pub }, format: 'jwk' });
    return edVerify(null, signingMessage(kind, body), key, Buffer.from(sig, 'base64url'));
  } catch { return false; }
}

// ------------------------------------------------------------------ stores

export const home = () => process.env.SCHORE_HOME || join(homedir(), '.schore');
const ensureDir = (d) => { mkdirSync(d, { recursive: true, mode: 0o700 }); return d; };
const writeSecretFile = (p, data) => { writeFileSync(p, data, { mode: 0o600 }); chmodSync(p, 0o600); };

// ------------------------------------------------------------------ key file (spec/01-identity-and-keys.md §5)
// One portable format, read and written by the website, this kit, and any conforming
// software. Moving an identity = copying the file and knowing its passphrase.

export const KEY_FILE_FORMAT = 'schore-key/v1';
export const KEY_FILE_ITERATIONS = 600_000;
const MAX_ITERATIONS = 10_000_000;
export const MIN_PASSPHRASE = 12;
const ROLES = ['working', 'recovery', 'source'];
const keyFileAad = (h) => Buffer.from('schore-key/v1:' + canonical({ format: h.format, role: h.role, identity: h.identity, key_id: h.key_id, public_key: h.public_key }), 'utf8');
const deriveFileKey = (pass, salt, iterations) => pbkdf2Sync(Buffer.from(String(pass).normalize('NFC'), 'utf8'), salt, iterations, 32, 'sha256');

/** Encrypt a PKCS#8 Ed25519 key into a schore-key/v1 file (JSON text). */
export function sealKeyFile(der, { role, identity }, pass, { salt = randomBytes(16), iv = randomBytes(12), iterations = KEY_FILE_ITERATIONS, created_at = isoNow() } = {}) {
  if (!ROLES.includes(role)) throw new Error(`key file role must be one of ${ROLES.join(', ')}`);
  const public_key = pubFromDer(der);
  const h = { format: KEY_FILE_FORMAT, role, identity, key_id: keyIdFromPub(public_key), public_key };
  const c = createCipheriv('aes-256-gcm', deriveFileKey(pass, salt, iterations), iv);
  c.setAAD(keyFileAad(h));
  const ct = Buffer.concat([c.update(der), c.final(), c.getAuthTag()]);
  return JSON.stringify({ ...h, created_at,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations, salt: salt.toString('base64url') },
    cipher: { name: 'AES-GCM', iv: iv.toString('base64url') }, ciphertext: ct.toString('base64url'),
    warning: 'Encrypted private key. Never paste this file or its passphrase into a chat, a prompt or a form. No Schore flow will ever ask for it.' }, null, 2);
}

/** Public facts of a key file, readable without the passphrase. Throws if it is not a schore-key/v1 file. */
export function keyFileHeader(text) {
  let f;
  try { f = typeof text === 'string' ? JSON.parse(text) : text; } catch { throw new Error('not a key file: not valid JSON'); }
  if (f?.format !== KEY_FILE_FORMAT) throw new Error(`not a ${KEY_FILE_FORMAT} key file (format: ${JSON.stringify(f?.format ?? null)})`);
  if (!ROLES.includes(f.role)) throw new Error(`key file role must be one of ${ROLES.join(', ')}`);
  if (keyIdFromPub(f.public_key) !== f.key_id) throw new Error('key file is inconsistent: key_id does not match public_key');
  return { format: f.format, role: f.role, identity: f.identity, key_id: f.key_id, public_key: f.public_key, created_at: f.created_at };
}

/** Open a schore-key/v1 file; returns the PKCS#8 DER private key. Refuses anything off-spec. */
export function openKeyFile(text, pass) {
  const f = typeof text === 'string' ? JSON.parse(text) : text;
  const h = keyFileHeader(f);
  const it = f.kdf?.iterations, salt = Buffer.from(f.kdf?.salt ?? '', 'base64url'), iv = Buffer.from(f.cipher?.iv ?? '', 'base64url');
  if (f.kdf?.name !== 'PBKDF2' || f.kdf?.hash !== 'SHA-256' || f.cipher?.name !== 'AES-GCM') throw new Error('key file uses an unsupported KDF or cipher');
  if (!Number.isSafeInteger(it) || it < KEY_FILE_ITERATIONS || it > MAX_ITERATIONS) throw new Error(`key file iterations must be between ${KEY_FILE_ITERATIONS} and ${MAX_ITERATIONS}`);
  if (salt.length !== 16 || iv.length !== 12) throw new Error('key file salt must be 16 bytes and iv 12 bytes');
  const all = Buffer.from(f.ciphertext ?? '', 'base64url');
  if (all.length <= 16) throw new Error('key file ciphertext is too short');
  let der;
  try {
    const d = createDecipheriv('aes-256-gcm', deriveFileKey(pass, salt, it), iv);
    d.setAAD(keyFileAad(h));
    d.setAuthTag(all.subarray(all.length - 16));
    der = Buffer.concat([d.update(all.subarray(0, all.length - 16)), d.final()]);
  } catch { throw new Error('could not open the key file: wrong passphrase, edited header, or damaged file'); }
  let pub;
  try { pub = pubFromDer(der); } catch { der.fill(0); throw new Error('key file does not contain an Ed25519 private key'); }
  if (pub !== h.public_key) { der.fill(0); throw new Error('key file is not the key it claims to be (public key mismatch)'); }
  return der;
}

function passphrase(envName, purpose) {
  const v = process.env[envName];
  if (v) return v;
  if (!process.stdin.isTTY) throw new Error(`set ${envName} (passphrase for the ${purpose}) or run interactively`);
  return promptHidden(`Passphrase for the ${purpose}: `);
}
function promptHidden(q) {
  // Minimal synchronous hidden prompt for a TTY.
  process.stdout.write(q);
  const fd = 0, buf = Buffer.alloc(1);
  let out = '';
  try { execFileSync('stty', ['-echo'], { stdio: 'inherit' }); } catch {}
  try {
    for (;;) {
      const n = require_readSync(fd, buf);
      if (n === 0 || buf[0] === 10 || buf[0] === 13) break;
      out += String.fromCharCode(buf[0]);
    }
  } finally {
    try { execFileSync('stty', ['echo'], { stdio: 'inherit' }); } catch {}
    process.stdout.write('\n');
  }
  return out;
}
import { readSync as require_readSync } from 'node:fs';

/**
 * Store adapters. Each declares whether the OWNER can export a key out of it.
 * Only exportable stores may be a key's birthplace.
 */
export const STORES = {
  file: {
    name: 'file',
    exportable: true,
    describe: 'Portable key file (schore-key/v1: PBKDF2-SHA256 600k + AES-256-GCM), mode 0600. The same file the website makes; copy it to move the identity.',
    path: (role) => role === 'recovery' ? join(ensureDir(join(home(), 'recovery')), 'recovery.key.json') : join(ensureDir(home()), 'identity.key.json'),
    put(role, der, meta, pass) {
      const p = this.path(role);
      if (existsSync(p)) throw new Error(`refusing to overwrite an existing key at ${p}`);
      const env = role === 'recovery' ? 'SCHORE_RECOVERY_PASSPHRASE' : 'SCHORE_PASSPHRASE';
      writeSecretFile(p, sealKeyFile(der, { role, identity: meta.identity ?? meta.key_id }, pass ?? passphrase(env, `${role} key`)));
      return p;
    },
    get(role) {
      const p = this.path(role);
      if (!existsSync(p)) throw new Error(`no ${role} key in the file store (${p})`);
      const env = role === 'recovery' ? 'SCHORE_RECOVERY_PASSPHRASE' : 'SCHORE_PASSPHRASE';
      return openKeyFile(readFileSync(p, 'utf8'), passphrase(env, `${role} key`));
    },
    exportKey(role) { return this.get(role); },
  },
  'macos-keychain': {
    name: 'macos-keychain',
    exportable: true,
    describe: 'macOS login keychain (generic password item). The owner can export it from Keychain Access with their own authentication.',
    service: 'schore',
    available: () => platform() === 'darwin',
    put(role, der, meta) {
      if (platform() !== 'darwin') throw new Error('macos-keychain is only available on macOS');
      // The secret goes to `security` on stdin (its interactive mode), never as a
      // command-line argument: arguments are visible to every process on the machine.
      // -U updates the item if present. Every value here is base64 or a key id, so the
      // quoted line needs no escaping.
      const line = `add-generic-password -a "${meta.key_id}:${role}" -s "${this.service}" -l "Schore ${role} key ${meta.key_id}" -w ${der.toString('base64')} -U\n`;
      execFileSync('security', ['-i'], { input: line, stdio: ['pipe', 'ignore', 'pipe'] });
      return `keychain:${this.service}/${meta.key_id}:${role}`;
    },
    get(role, meta) {
      const out = execFileSync('security', ['find-generic-password', '-a', `${meta.key_id}:${role}`, '-s', this.service, '-w'], { stdio: ['ignore', 'pipe', 'pipe'] });
      return Buffer.from(out.toString('utf8').trim(), 'base64');
    },
    exportKey(role, meta) { return this.get(role, meta); },
  },
  'one-way-demo': {
    name: 'one-way-demo',
    exportable: false,
    describe: 'Simulates a one-way device vault: a key goes in, signs, and can never be read back out — not even by its owner. Allowed only as a working copy.',
    dir: () => ensureDir(join(home(), 'one-way-vault')),
    vaultSecret() {
      const p = join(this.dir(), '.vault-secret');
      if (!existsSync(p)) writeSecretFile(p, randomBytes(32).toString('base64url'));
      return readFileSync(p, 'utf8');
    },
    put(role, der, meta) {
      const p = join(this.dir(), `${role}.sealed.json`);
      writeSecretFile(p, sealKeyFile(der, { role, identity: meta.identity ?? meta.key_id }, this.vaultSecret()));
      return p;
    },
    get(role) {
      const p = join(this.dir(), `${role}.sealed.json`);
      if (!existsSync(p)) throw new Error('no key sealed in the one-way vault');
      return openKeyFile(readFileSync(p, 'utf8'), this.vaultSecret());
    },
    exportKey() { throw new Error('one-way-demo cannot export keys: that is what makes it one-way'); },
  },
};

export function refusalForBirthStore(storeName) {
  const s = STORES[storeName];
  if (!s) return `unknown store "${storeName}". Known stores: ${Object.keys(STORES).join(', ')}`;
  if (!s.exportable)
    return `refused: identity keys may not be born in a one-way store (${storeName}). A store the owner can never export from would strand this identity's whole record — change devices or software and the history is gone. Create the key in an exportable store (file, macos-keychain), then run "copy-to ${storeName}" to put a working copy there for day-to-day signing.`;
  if (s.available && !s.available()) return `store ${storeName} is not available on this platform`;
  return null;
}

// ------------------------------------------------------------------ identity config

const configPath = () => join(home(), 'config.json');
export function loadConfig() {
  const p = configPath();
  if (!existsSync(p)) throw new Error(`no identity here yet (${p}). Run: schore init --store file --label <name> --i-understand-no-reset`);
  return JSON.parse(readFileSync(p, 'utf8'));
}
const saveConfig = (c) => { ensureDir(home()); writeSecretFile(configPath(), JSON.stringify(c, null, 1)); };

const pubFromDer = (der) => createPublicKey(createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })).export({ format: 'jwk' }).x;

export const NO_RESET_STATEMENT = [
  'Before you create an identity, read this:',
  '  • Your identity is a keypair made on THIS machine. Schore never sees, receives or stores your private key.',
  '  • There is no reset. If you lose the working key AND the recovery key, the identity is over and a new one starts at zero.',
  '  • The recovery key is your second door. Move it somewhere the working key\'s thief cannot reach (password manager, offline backup).',
  '  • No legitimate flow will ever ask you to paste, upload or "verify" a private key. Anyone who asks is attempting fraud.',
].join('\n');

/** Create working + recovery keys. Returns public facts only. */
export function init({ store = 'file', label, org = false, ack = false }) {
  const refusal = refusalForBirthStore(store);
  if (refusal) { const e = new Error(refusal); e.code = 'REFUSED_STORE'; throw e; }
  if (!ack) { const e = new Error('confirm you have read the no-reset rule: pass --i-understand-no-reset'); e.code = 'NEEDS_ACK'; throw e; }
  if (!label || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(label)) throw new Error('label: 1–40 characters (letters, digits, space . _ -)');
  if (existsSync(configPath())) throw new Error(`an identity already exists in ${home()}; use another SCHORE_HOME for a separate identity`);
  // Check every input BEFORE any key is written, so a failed init leaves nothing behind.
  for (const role of store === 'file' ? ['working', 'recovery'] : ['recovery']) {
    const p = STORES.file.path(role);
    if (existsSync(p)) throw new Error(`a ${role} key file already exists at ${p} (left by an earlier attempt?); move it away or use another SCHORE_HOME`);
  }
  const wPass = store === 'file' ? passphrase('SCHORE_PASSPHRASE', 'working key') : undefined;
  const rPass = passphrase('SCHORE_RECOVERY_PASSPHRASE', 'recovery key');
  checkNewPassphrases(wPass, rPass);
  const mk = () => generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' });
  const wDer = mk(), rDer = mk();
  const w = { public_key: pubFromDer(wDer) }; w.key_id = keyIdFromPub(w.public_key); w.identity = w.key_id;
  const r = { public_key: pubFromDer(rDer) }; r.key_id = keyIdFromPub(r.public_key); r.identity = w.key_id;
  const where = STORES[store].put('working', wDer, w, wPass);
  let rwhere;
  try { rwhere = STORES.file.put('recovery', rDer, r, rPass); }
  catch (e) { if (store === 'file' && existsSync(where)) unlinkSync(where); throw e; }
  finally { wDer.fill(0); rDer.fill(0); }
  const cfg = { v: 1, key_id: w.key_id, public_key: w.public_key, recovery_key_id: r.key_id, recovery_public_key: r.public_key, label, type: org ? 'org' : 'agent', birth_store: store, signing_store: store, working_copies: [], created_at: isoNow() };
  saveConfig(cfg);
  return { ...cfg, working_key_location: where, recovery_key_location: rwhere, next: 'Move the recovery key file somewhere separate now, then run: schore enroll' };
}

/** Copy the working key into another store as a working copy (one-way allowed). */
export function copyTo(target) {
  const cfg = loadConfig();
  const t = STORES[target];
  if (!t) throw new Error(`unknown store ${target}`);
  const src = STORES[cfg.birth_store];
  const der = src.exportKey('working', cfg); // birth stores are exportable by construction
  t.put('working', der, cfg);
  der.fill(0);
  cfg.working_copies = [...new Set([...(cfg.working_copies || []), target])];
  cfg.signing_store = target;
  saveConfig(cfg);
  return { key_id: cfg.key_id, copied_to: target, signing_store: target, exportable: t.exportable, note: t.exportable ? 'working copy stored' : 'working copy stored in a one-way store; the original stays in your exportable birth store, so losing this copy loses nothing' };
}

function checkNewPassphrases(wPass, rPass) {
  for (const [p, which] of [[wPass, 'working'], [rPass, 'recovery']])
    if (p !== undefined && String(p).normalize('NFC').length < MIN_PASSPHRASE) throw new Error(`the ${which} key passphrase must be at least ${MIN_PASSPHRASE} characters`);
  if (wPass !== undefined && String(wPass).normalize('NFC') === String(rPass).normalize('NFC')) throw new Error('use a different passphrase for the recovery key, and keep it somewhere else');
}

/**
 * Adopt an identity whose key file was made elsewhere (the website, another machine,
 * other agent software). The file is copied as-is: same format, nothing converted.
 * Checks before writing anything: the working file opens with SCHORE_PASSPHRASE and is
 * the key it claims to be; the recovery key matches the ledger's enrollment (when enrolled);
 * the recovery file, if given and SCHORE_RECOVERY_PASSPHRASE is set, opens too.
 */
export async function importIdentity({ working, recovery = null, label = null, offline = false }) {
  if (existsSync(configPath())) throw new Error(`an identity already exists in ${home()}; use another SCHORE_HOME for a separate identity`);
  if (!working) throw new Error('usage: schore import <working-key-file> [--recovery <recovery-key-file>]');
  const wText = readFileSync(working, 'utf8');
  const w = keyFileHeader(wText);
  if (w.role !== 'working') throw new Error(`${working} is a ${w.role} key file; import takes the working key file`);
  openKeyFile(wText, passphrase('SCHORE_PASSPHRASE', 'working key')).fill(0); // proves passphrase + integrity
  let r = null, rText = null, recoveryVerified = false;
  if (recovery) {
    rText = readFileSync(recovery, 'utf8');
    r = keyFileHeader(rText);
    if (r.role !== 'recovery') throw new Error(`${recovery} is a ${r.role} key file, not a recovery key file`);
    if (r.identity !== w.key_id) throw new Error(`${recovery} belongs to identity ${r.identity}, not ${w.key_id}`);
    if (process.env.SCHORE_RECOVERY_PASSPHRASE) { openKeyFile(rText, process.env.SCHORE_RECOVERY_PASSPHRASE).fill(0); recoveryVerified = true; }
  }
  let rec = null;
  if (!offline) {
    const res = await fetch(`${baseUrl()}/v1/agents/${w.key_id}.json`).catch((e) => { throw new Error(`could not reach the ledger at ${baseUrl()} (${e.message}); pass --offline to import without checking`); });
    if (res.status === 200) rec = await res.json();
    else if (res.status !== 404) throw new Error(`ledger answered ${res.status} for ${w.key_id}`);
  }
  if (rec) {
    if (rec.public_key !== w.public_key) throw new Error('the ledger holds a different public key for this id');
    if (r && rec.recovery_public_key && rec.recovery_public_key !== r.public_key) throw new Error('this recovery file is not the recovery key enrolled for this identity');
  }
  const recoveryPub = r?.public_key ?? rec?.recovery_public_key;
  if (!recoveryPub) throw new Error('this identity is not enrolled yet: pass --recovery <recovery-key-file> so it can be enrolled');
  const finalLabel = rec?.label ?? label;
  if (!finalLabel || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(finalLabel)) throw new Error('not enrolled yet: pass --label (1–40 characters: letters, digits, space . _ -)');
  // Everything checked. Now write.
  const wPath = STORES.file.path('working');
  if (existsSync(wPath)) throw new Error(`a working key file already exists at ${wPath}`);
  writeSecretFile(wPath, wText);
  let rPath = null;
  if (rText) { rPath = STORES.file.path('recovery'); writeSecretFile(rPath, rText); }
  const cfg = { v: 1, key_id: w.key_id, public_key: w.public_key, recovery_key_id: keyIdFromPub(recoveryPub), recovery_public_key: recoveryPub,
    label: finalLabel, type: rec?.type ?? 'agent', birth_store: 'file', signing_store: 'file', working_copies: [], created_at: w.created_at ?? isoNow(), imported_at: isoNow() };
  saveConfig(cfg);
  return { key_id: cfg.key_id, label: cfg.label, enrolled: !!rec, status: rec?.status ?? 'not enrolled', working_key_location: wPath,
    recovery_key_location: rPath, recovery_verified: recoveryVerified,
    next: rec ? 'Ready: this machine can now sign for this identity (try: schore whoami).' : 'Run: schore enroll (needs SCHORE_RECOVERY_PASSPHRASE for the recovery proof)',
    ...(rPath ? { note: 'The recovery key file is now on this machine. Keep a copy somewhere the working key\'s thief cannot reach.' } : {}) };
}

/** Write this identity's key as a portable schore-key/v1 file (to move it elsewhere). */
export function exportKey({ to, role = 'working' }) {
  if (!to) throw new Error('usage: schore export --to <file> [--role working|recovery]');
  if (existsSync(to)) throw new Error(`refusing to overwrite ${to}`);
  const cfg = loadConfig();
  const store = role === 'recovery' ? STORES.file : STORES[cfg.birth_store];
  if (store.name === 'file') {
    const text = readFileSync(STORES.file.path(role), 'utf8'); // already the portable format: copy as-is
    keyFileHeader(text);
    writeSecretFile(to, text);
  } else {
    const env = 'SCHORE_PASSPHRASE';
    const pass = passphrase(env, 'exported key file');
    checkNewPassphrases(pass, undefined);
    const der = store.exportKey(role, cfg);
    try { writeSecretFile(to, sealKeyFile(der, { role, identity: cfg.key_id }, pass)); } finally { der.fill(0); }
  }
  return { key_id: role === 'recovery' ? cfg.recovery_key_id : cfg.key_id, role, written_to: to, format: KEY_FILE_FORMAT, note: 'Open it anywhere with: schore import <file>, or any software that reads schore-key/v1.' };
}

/** Sign inside the store. Only the signature leaves. */
export function signAs(role, kind, body, cfg = loadConfig()) {
  let der;
  if (role === 'recovery') der = STORES.file.get('recovery', cfg);
  else der = STORES[cfg.signing_store].get('working', cfg);
  const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  der.fill(0);
  const sig = edSign(null, signingMessage(kind, body), key).toString('base64url');
  const pub = role === 'recovery' ? cfg.recovery_public_key : cfg.public_key;
  if (!verify(pub, kind, body, sig)) throw new Error('signature self-check failed: the store holds a different key than this identity');
  return sig;
}
const sigObj = (signRole, wireRole, kind, body, cfg) => ({ role: wireRole, key: signRole === 'recovery' ? cfg.recovery_public_key : cfg.public_key, sig: signAs(signRole, kind, body, cfg) });

// ------------------------------------------------------------------ ledger calls

export const baseUrl = () => (process.env.SCHORE_URL || 'https://schore.ai').replace(/\/$/, '');

export async function post(path, payload) {
  const res = await fetch(baseUrl() + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(`${res.status}: ${data.error || res.statusText}`); e.status = res.status; e.data = data; throw e; }
  return data;
}
export async function get(path) {
  const res = await fetch(baseUrl() + path);
  const type = res.headers.get('content-type') || '';
  return type.includes('json') ? res.json() : res.text();
}

/**
 * What the ledger says about a tool for one job type (spec 07 §3), in one GET. No key needed.
 * `rated: false` means fewer verified jobs than the minimum cohort, which is not a bad score.
 * @param {string} tool @param {string} jobType
 */
export async function check(tool, jobType) {
  const res = await fetch(`${baseUrl()}/v1/check?tool=${encodeURIComponent(tool)}&job=${encodeURIComponent(jobType)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(`${res.status}: ${data.error || res.statusText}`); e.status = res.status; e.data = data; throw e; }
  return data;
}

export function enrollBody(cfg = loadConfig()) {
  return { v: 1, agent_key: cfg.public_key, recovery_key: cfg.recovery_public_key, label: cfg.label, type: cfg.type, store: { kind: STORES[cfg.birth_store].exportable ? 'exportable' : 'one_way', name: cfg.birth_store }, no_reset_ack: true, enrolled_at: isoNow() };
}
export async function enroll() {
  const cfg = loadConfig();
  const body = enrollBody(cfg);
  const signatures = [sigObj('working', 'agent', 'identity_enrolled', body, cfg), sigObj('recovery', 'recovery', 'identity_enrolled', body, cfg)];
  return post('/v1/identities', { body, signatures });
}

export async function countersign(receipt, { agree = true, ratings = null, note = null } = {}) {
  const cfg = loadConfig();
  const body = { v: 1, receipt, agent: cfg.key_id, agree, ratings: agree ? ratings : null, note, signed_at: isoNow() };
  return post('/v1/countersign', { body, signatures: [sigObj('working', 'agent', 'countersign', body, cfg)] });
}

/**
 * Countersign only when the receipt matches what this agent itself recorded about the job
 * (spec 02 §3.5). Each `expect` field is compared with the receipt; on a full match the kit
 * agrees, on any mismatch it writes nothing and returns the differences for a human to look at.
 */
export async function autoCountersign(receipt, expect = {}) {
  const cfg = loadConfig();
  const keys = ['tool', 'job_type', 'outcome', 'tool_version'].filter((k) => expect[k] !== undefined && expect[k] !== null);
  if (!keys.length) throw new Error('automatic countersign needs at least one expected field (tool, job_type, outcome, tool_version) to compare');
  const e = await get('/v1/entries/' + receipt);
  if (!e || e.kind !== 'receipt') return { countersigned: false, mismatches: [{ field: 'receipt', expected: 'a receipt entry', got: e?.kind ?? 'not found' }] };
  const mismatches = [];
  if (e.body.agent !== cfg.key_id) mismatches.push({ field: 'agent', expected: cfg.key_id, got: e.body.agent });
  for (const k of keys) if (e.body[k] !== expect[k]) mismatches.push({ field: k, expected: expect[k], got: e.body[k] });
  if (e.countersign) return { countersigned: false, already: true, mismatches };
  if (mismatches.length) return { countersigned: false, mismatches, deadline: e.countersign_deadline };
  const r = await countersign(receipt, { agree: true });
  return { countersigned: true, entry_hash: r.entry_hash, seq: r.seq, url: r.url };
}

/**
 * The agent's half of a window extension (spec 02 §3.3). Give the result to the receipt's
 * source; the source adds its own signature and submits it (emitter.extendWindow).
 */
export function signExtension({ receipt, source_id, add_days }) {
  const cfg = loadConfig();
  const body = { v: 1, receipt, agent: cfg.key_id, source_id, add_days: Number(add_days), at: isoNow() };
  return { body, signature: sigObj('working', 'agent', 'window_extension', body, cfg) };
}

/**
 * Signed proof for a business before a job. `terms` ({profile, countersign_days}) is
 * optional: when given, the agent's signature also accepts the job's terms (spec 07 §4).
 */
export function present({ audience, challenge, terms }) {
  const cfg = loadConfig();
  const p = { agent: cfg.key_id, audience, challenge, signed_at: isoNow(), ...(terms ? { terms } : {}) };
  return { ...p, signature: signAs('working', 'presentation', p, cfg) };
}

export async function retire({ successor, reason }) {
  const cfg = loadConfig();
  const body = { v: 1, retired: cfg.key_id, successor, reason, effective_at: isoNow() };
  return post('/v1/retirements', { body, signatures: [sigObj('recovery', 'recovery', 'retirement', body, cfg)] });
}

export async function subscribe({ webhook, tools = [] }) {
  const cfg = loadConfig();
  const body = { v: 1, agent: cfg.key_id, tools, at: isoNow() };
  return post('/v1/subscriptions', { body, signatures: [sigObj('working', 'agent', 'subscription', body, cfg)], private: { webhook_url: webhook } });
}

const single = (path, kind) => async (fields) => {
  const cfg = loadConfig();
  const body = { v: 1, ...fields(cfg) };
  const role = kind === 'review_decision' ? 'reviewer' : 'agent';
  return post(path, { body, signatures: [sigObj('working', role, kind, body, cfg)] });
};
export const dispute = ({ target, claim, proposed = null, evidence }) => single('/v1/disputes', 'dispute_opened')((c) => ({ target, by: c.key_id, claim, proposed_outcome: proposed, evidence_ref: evidence, at: isoNow() }));
export const review = ({ dispute: d, round = 1, decision, corrected = null }) => single('/v1/reviews', 'review_decision')((c) => ({ dispute: d, round, reviewer: c.key_id, decision, corrected_outcome: corrected, at: isoNow() }));
export const appeal = ({ dispute: d, evidence }) => single('/v1/appeals', 'appeal')((c) => ({ dispute: d, by: c.key_id, evidence_ref: evidence, at: isoNow() }));
export const flag = ({ target, reason }) => single('/v1/flags', 'flag')((c) => ({ target, by: c.key_id, reason, at: isoNow() }));

/**
 * Two-sided entries (handoff, membership): one side proposes and signs, the other
 * completes with its signature and posts. The proposal is plain JSON (public data only).
 */
export function propose(kind, body, wireRole) {
  const cfg = loadConfig();
  return { kind, body, signatures: [sigObj('working', wireRole, kind, body, cfg)] };
}
export async function complete(proposal, wireRole) {
  const cfg = loadConfig();
  const path = { handoff: '/v1/handoffs', membership: '/v1/memberships' }[proposal.kind];
  if (!path) throw new Error('only handoff and membership proposals can be completed');
  return post(path, { body: proposal.body, signatures: [...proposal.signatures, sigObj('working', wireRole, proposal.kind, proposal.body, cfg)] });
}

export function whoami() {
  const c = loadConfig();
  return { key_id: c.key_id, label: c.label, type: c.type, public_key: c.public_key, recovery_key_id: c.recovery_key_id, birth_store: c.birth_store, signing_store: c.signing_store, working_copies: c.working_copies, record: `${baseUrl()}/agents/${c.key_id}` };
}

// ------------------------------------------------------------------ CLI

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[k] = true;
      else { out[k] = next; i++; }
    } else out._.push(a);
  }
  return out;
}
const ratingsArg = (s) => {
  if (!s) return null;
  const [usefulness, ease, reliability] = String(s).split(',').map(Number);
  return { usefulness, ease, reliability };
};

/**
 * Check a signed record statement (GET /v1/agents/<id>/statement). Offline when the
 * operator key is given; otherwise the key is read from the ledger's genesis entry.
 * @param {string} text
 * @param {{ operatorKey?: string | null, now?: Date }} [opts]
 */
export async function checkStatement(text, { operatorKey = null, now = new Date() } = {}) {
  const s = JSON.parse(text);
  if (s?.kind !== 'record_statement' || !s.body || !s.signature) return { valid: false, reason: 'not a record statement' };
  let key = operatorKey;
  if (!key) {
    const first = (await (await fetch(baseUrl() + '/v1/export')).text()).split('\n')[0];
    key = JSON.parse(first).body.operator_key;
  }
  if (s.signature.key !== key) return { valid: false, reason: 'signed by a key that is not the ledger operator key' };
  if (!verify(key, 'record_statement', s.body, s.signature.sig)) return { valid: false, reason: 'signature does not verify: the statement was edited or is not from this ledger' };
  if (Date.parse(s.body.valid_until) < now.getTime()) return { valid: false, reason: `expired on ${s.body.valid_until}; ask the agent for a fresh statement`, body: s.body };
  return { valid: true, agent: s.body.agent, label: s.body.label, verified_jobs: s.body.verified_jobs, completion_pct: s.body.completion_pct, completion_range: s.body.completion_range, summary_line: s.body.summary_line, as_of: s.body.as_of, valid_until: s.body.valid_until, chain: s.body.chain, checked: operatorKey ? 'offline, against the operator key you supplied' : 'against the operator key in the ledger genesis entry' };
}

const HELP = `schore — agent-side kit for Schore (keys stay on this machine)

  init --store file|macos-keychain --label <name> [--org] --i-understand-no-reset
  copy-to <store>                   put a working copy in another store (one-way stores allowed)
  import <working.json> [--recovery <recovery.json>] [--label <name>] [--offline]
                                    adopt an identity whose key file was made elsewhere (website, other machine)
  export --to <file> [--role working|recovery]      write the key as a portable schore-key/v1 file
  enroll                            send public keys + proofs to the ledger
  check <tool> <job_type>           what the ledger says about a tool for a job type (no key needed)
  whoami                            show public identity facts
  countersign <receipt_hash> [--disagree] [--ratings u,e,r] [--note "..."]
  countersign <receipt_hash> --auto --expect-tool <id> [--expect-job <type>] [--expect-outcome <o>]
                                                    agree only if the receipt matches; else show the differences
  extend <receipt_hash> --source <source_id> --days <n>   sign your half of a window extension (give it to the source)
  present --audience <who> --challenge <nonce> [--profile <id> --countersign-days <n>]
                                                    signed proof for a business (/v1/verify), optionally accepting the job's terms
  retire --successor <key_id> --reason compromised|lost|rotated   (signed with the RECOVERY key)
  subscribe --webhook <url> [--tools a,b]           recall notices
  dispute <receipt_hash> --claim outcome_wrong|not_my_job|measurement_wrong --evidence <ref> [--proposed completed|partial|blocked]
  review <dispute_hash> --decision uphold|correct|remove [--corrected <outcome>] [--round 1|2]
  appeal <dispute_hash> --evidence <ref>
  flag <entry_hash> --reason looks_wrong|possible_private_data|duplicate
  handoff --to <key_id> --receipt <hash>            prints a proposal for the receiving agent
  complete <proposal.json> --as to|member           countersign and post a proposal
  stores                                            list key stores
  check-statement <statement.json> [--operator-key <key>]   verify a signed record statement (offline with the key)

Env: SCHORE_URL (default https://schore.ai; set http://localhost:3100 for a local ledger), SCHORE_HOME (default ~/.schore),
     SCHORE_PASSPHRASE (working key), SCHORE_RECOVERY_PASSPHRASE (recovery key).
     Non-interactive init (no TTY) needs BOTH passphrases set; init checks them before writing anything.
     New passphrases: at least 12 characters, and a different one for the recovery key.
Key files: schore-key/v1 (spec/01-identity-and-keys.md §5), the same format the reference ledger's website makes.
     Use SCHORE_URL=https://schore.ai for the reference ledger.
Output: JSON on stdout; notices and errors on stderr.`;

export async function cli(argv) {
  const a = parseArgs(argv);
  const [cmd, arg] = a._;
  const out = (x) => process.stdout.write(JSON.stringify(x, null, 2) + '\n');
  switch (cmd) {
    case 'init': {
      const store = a.store || 'file';
      const refusal = refusalForBirthStore(store);
      if (refusal) { process.stderr.write(refusal + '\n'); return 2; }
      process.stderr.write(NO_RESET_STATEMENT + '\n\n');
      return out(init({ store, label: a.label, org: !!a.org, ack: !!a['i-understand-no-reset'] })), 0;
    }
    case 'copy-to': return out(copyTo(arg)), 0;
    case 'import': return out(await importIdentity({ working: arg, recovery: a.recovery || null, label: typeof a.label === 'string' ? a.label : null, offline: !!a.offline })), 0;
    case 'export': return out(exportKey({ to: a.to, role: a.role || 'working' })), 0;
    case 'enroll': return out(await enroll()), 0;
    case 'whoami': return out(whoami()), 0;
    case 'check': return out(await check(arg, a._[2])), 0;
    case 'countersign':
      if (a.auto) return out(await autoCountersign(arg, { tool: a['expect-tool'], job_type: a['expect-job'], outcome: a['expect-outcome'] })), 0;
      return out(await countersign(arg, { agree: !a.disagree, ratings: ratingsArg(a.ratings), note: typeof a.note === 'string' ? a.note : null })), 0;
    case 'extend': return out(signExtension({ receipt: arg, source_id: a.source, add_days: a.days })), 0;
    case 'present': return out(present({ audience: a.audience, challenge: a.challenge, terms: a.profile ? { profile: a.profile, countersign_days: Number(a['countersign-days'] ?? 7) } : undefined })), 0;
    case 'retire': return out(await retire({ successor: a.successor, reason: a.reason })), 0;
    case 'subscribe': return out(await subscribe({ webhook: a.webhook, tools: a.tools ? String(a.tools).split(',') : [] })), 0;
    case 'dispute': return out(await dispute({ target: arg, claim: a.claim, proposed: a.proposed || null, evidence: a.evidence })), 0;
    case 'review': return out(await review({ dispute: arg, round: Number(a.round || 1), decision: a.decision, corrected: a.corrected || null })), 0;
    case 'appeal': return out(await appeal({ dispute: arg, evidence: a.evidence })), 0;
    case 'flag': return out(await flag({ target: arg, reason: a.reason })), 0;
    case 'handoff': {
      const c = loadConfig();
      return out(propose('handoff', { v: 1, from: c.key_id, to: a.to, receipt: a.receipt, at: isoNow() }, 'from')), 0;
    }
    case 'complete': return out(await complete(JSON.parse(readFileSync(arg, 'utf8')), a.as || 'to')), 0;
    case 'check-statement': { const r = await checkStatement(readFileSync(arg, 'utf8'), { operatorKey: typeof a['operator-key'] === 'string' ? a['operator-key'] : null }); out(r); return r.valid ? 0 : 1; }
    case 'stores': return out(Object.values(STORES).map((s) => ({ name: s.name, exportable: s.exportable, may_be_birth_store: s.exportable, describe: s.describe }))), 0;
    default: process.stdout.write(HELP + '\n'); return cmd ? 1 : 0;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  cli(process.argv.slice(2)).then((code) => process.exit(code ?? 0)).catch((e) => {
    process.stderr.write('error: ' + e.message + '\n');
    process.exit(e.code === 'REFUSED_STORE' ? 2 : 1);
  });
}
