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
  diffieHellman, hkdfSync,
} from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, readdirSync, unlinkSync, renameSync, statSync, utimesSync } from 'node:fs';
import { createServer as createNetServer, connect as netConnect } from 'node:net';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import * as LOCAL from './schore-local.mjs';
export * as local from './schore-local.mjs';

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
    // The not-yet-backed-up recovery kit (onboarding), kept as its own keychain item.
    putKit(text, meta) {
      if (platform() !== 'darwin') throw new Error('macos-keychain is only available on macOS');
      const line = `add-generic-password -a "${meta.key_id}:recovery-kit" -s "${this.service}" -l "Schore recovery kit ${meta.key_id} (not backed up yet)" -w ${Buffer.from(text, 'utf8').toString('base64')} -U\n`;
      execFileSync('security', ['-i'], { input: line, stdio: ['pipe', 'ignore', 'pipe'] });
      return `keychain:${this.service}/${meta.key_id}:recovery-kit`;
    },
    getKit(meta) {
      const out = execFileSync('security', ['find-generic-password', '-a', `${meta.key_id}:recovery-kit`, '-s', this.service, '-w'], { stdio: ['ignore', 'pipe', 'pipe'] });
      return Buffer.from(out.toString('utf8').trim(), 'base64').toString('utf8');
    },
    eraseKit(meta) {
      try { execFileSync('security', ['delete-generic-password', '-a', `${meta.key_id}:recovery-kit`, '-s', this.service], { stdio: ['ignore', 'ignore', 'pipe'] }); } catch {}
    },
  },
  'agent-file': {
    name: 'agent-file',
    exportable: true,
    describe: 'Plain key file for machines without a keychain (servers, VMs, containers): the private key sits UNENCRYPTED in a mode-0600 file, protected only by this user account\'s file permissions. Anyone who can read this account\'s files can sign as this agent. Exportable (copy the file). Needs no human passphrase.',
    dir: () => ensureDir(join(home(), 'agent-key')),
    path(role) { return join(this.dir(), `${role}.json`); },
    put(role, der, meta) {
      const p = this.path(role);
      if (existsSync(p)) throw new Error(`refusing to overwrite an existing key at ${p}`);
      writeSecretFile(p, JSON.stringify({ format: 'schore-agent-key/v1', role, key_id: meta.key_id, public_key: meta.public_key, seed: derToSeed(der).toString('base64url'),
        warning: 'UNENCRYPTED private key. Protected only by this file\'s permissions. Never paste it into a chat, a prompt or a form.' }, null, 1));
      return p;
    },
    get(role) {
      const p = this.path(role);
      if (!existsSync(p)) throw new Error(`no ${role} key in the agent-file store (${p})`);
      const f = JSON.parse(readFileSync(p, 'utf8'));
      if (f.format !== 'schore-agent-key/v1') throw new Error(`${p} is not a schore-agent-key/v1 file`);
      return seedToDer(Buffer.from(f.seed, 'base64url'));
    },
    exportKey(role) { return this.get(role); },
    kitPath() { return join(ensureDir(join(home(), 'recovery-kit')), 'recovery-kit.json'); },
    putKit(text, meta) {
      const p = this.kitPath();
      writeSecretFile(p, JSON.stringify({ format: 'schore-local-recovery-kit/v1', key_id: meta.key_id, kit: text,
        note: 'NOT BACKED UP YET. This file holds both private keys of this identity, unencrypted. Run "schore backup-link" to give it to the owner; it is erased here once they save it.' }, null, 1));
      return p;
    },
    getKit() {
      const p = this.kitPath();
      if (!existsSync(p)) throw new Error('no local recovery kit on this machine (it was backed up and erased, or never kept here)');
      return JSON.parse(readFileSync(p, 'utf8')).kit;
    },
    eraseKit() {
      const p = join(home(), 'recovery-kit', 'recovery-kit.json');
      if (!existsSync(p)) return;
      // Best effort: overwrite, then unlink. Flash storage may still keep old blocks; say so in docs.
      try { writeFileSync(p, Buffer.alloc(readFileSync(p).length)); } catch {}
      unlinkSync(p);
    },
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
// An Ed25519 PKCS#8 key is a fixed 16-byte header followed by the 32-byte seed.
const PKCS8_ED25519_HEADER = Buffer.from('302e020100300506032b657004220420', 'hex');
export const seedToDer = (seed) => { if (seed.length !== 32) throw new Error('an Ed25519 seed is 32 bytes'); return Buffer.concat([PKCS8_ED25519_HEADER, seed]); };
export const derToSeed = (der) => { if (der.length !== 48 || !der.subarray(0, 16).equals(PKCS8_ED25519_HEADER)) throw new Error('not an Ed25519 PKCS#8 key'); return Buffer.from(der.subarray(16)); };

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
  if (role === 'recovery') der = cfg.onboarding ? recoveryDerFromLocalKit(cfg) : STORES.file.get('recovery', cfg);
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
  if (cfg.pending_enrollment) { // signed during "onboard run" while both keys were in memory
    const r = await submitEnrollment(cfg.pending_enrollment); // a lost earlier reply counts as success if the ledger holds exactly this identity
    cfg.enrolled_at = cfg.pending_enrollment.body.enrolled_at; delete cfg.pending_enrollment; saveConfig(cfg);
    return r;
  }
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
  // A receipt naming this agent exists: the moment for the one-time backup reminder (if still not backed up).
  const rem = e.body.agent === cfg.key_id ? takeBackupReminder(cfg) : {};
  if (e.countersign) return { countersigned: false, already: true, mismatches, ...rem };
  if (mismatches.length) return { countersigned: false, mismatches, deadline: e.countersign_deadline, ...rem };
  const r = await countersign(receipt, { agree: true });
  return { countersigned: true, entry_hash: r.entry_hash, seq: r.seq, url: r.url, ...rem };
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

/**
 * GitHub live path (staging; spec 12 §11): right after opening a pull request, sign a job start for it.
 * The accounts service prepares the body (its start_id is a one-way fingerprint of the repository id and
 * pull request number, keyed per connection); the kit checks it names this agent, GitHub and code_change,
 * signs it with the working key, and sends it back. The workspace credential comes from the environment
 * (SCHORE_WORKSPACE_TOKEN), never from an argument.
 */
export async function githubStart({ accounts, connection, repo_id, pr, source }) {
  const cfg = loadConfig();
  const token = process.env.SCHORE_WORKSPACE_TOKEN;
  if (!token) throw new Error('set SCHORE_WORKSPACE_TOKEN (the workspace credential); it is never taken as an argument');
  const base = String(accounts || process.env.SCHORE_ACCOUNTS_URL || '').replace(/\/$/, '');
  if (!/^https:\/\//.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(base)) throw new Error('--accounts <https url> (or SCHORE_ACCOUNTS_URL) is required; plain http only to localhost (the credential would travel in clear)');
  if (typeof source !== 'string' || !source) throw new Error('--source <source_id> is required: the staging source you expect to co-sign (the kit signs a start for no other)');
  const repository_id = Number(repo_id), pull_number = Number(pr);
  if (!Number.isSafeInteger(repository_id) || repository_id < 1 || !Number.isSafeInteger(pull_number) || pull_number < 1) throw new Error('--repo-id and --pr must be positive integers');
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
  if (process.env.SCHORE_ACCOUNTS_BYPASS) headers['x-vercel-protection-bypass'] = process.env.SCHORE_ACCOUNTS_BYPASS;
  const call = async (payload) => {
    const res = await fetch(base + '/api/github/start', { method: 'POST', headers, body: JSON.stringify(payload) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(`${res.status}: ${data.message || data.error || res.statusText}`); e.status = res.status; throw e; }
    return data;
  };
  const ask = { connection, repository_id, pull_number };
  const { body } = await call({ ...ask, agent: cfg.key_id });
  // Sign only the start this command is for: every field is checked, and no other field may be present.
  const keys = ['agent', 'counterparty', 'job_type', 'source_id', 'start_id', 'started_at', 'terms', 'tool', 'v'];
  if (!body || typeof body !== 'object' || Object.keys(body).sort().join() !== keys.join()) throw new Error('refusing to sign: the prepared start does not have exactly the job_started v1 fields');
  const want = { v: 1, agent: cfg.key_id, tool: 'github', job_type: 'code_change', source_id: source };
  for (const [k, v] of Object.entries(want)) if (body[k] !== v) throw new Error(`refusing to sign: the prepared start has ${k} ${JSON.stringify(body[k])}, expected ${JSON.stringify(v)}`);
  if (canonical(body.terms) !== canonical({ profile: 'code_change/v1', countersign_days: 7, complete_days: 7 })) throw new Error('refusing to sign: terms are not code_change/v1 with 7-day windows');
  if (!/^ghpr1\.[0-9a-f]{40}$/.test(body.start_id) || !/^cp_[a-z2-7]{26}$/.test(body.counterparty)) throw new Error('refusing to sign: start_id or counterparty is not in the expected form');
  if (typeof body.started_at !== 'string' || !(Math.abs(Date.parse(body.started_at) - Date.now()) <= 5 * 60_000)) throw new Error('refusing to sign: started_at is not within 5 minutes of this machine\'s clock');
  return call({ ...ask, body, signature: sigObj('working', 'agent', 'job_started', body, cfg) });
}

/** The ledger's refusal for a retirement that names a successor without its signature (spec 01 §6). */
export const RETIREMENT_NEEDS_SUCCESSOR = "a retirement that names a successor needs the successor's own signature";

/**
 * Retire this identity with its RECOVERY key. With no `proposal` the identity retires alone
 * (successor null). To hand over to a successor, the successor first runs
 * `accept-succession` and gives you its signed proposal; you add the recovery signature.
 * A successor named without its own signature is refused here, before anything is sent.
 */
export async function retire({ successor = null, reason, proposal = undefined }) {
  const cfg = loadConfig();
  if (proposal === undefined) {
    if (successor) throw new Error(`${RETIREMENT_NEEDS_SUCCESSOR}: ask the successor to run "schore accept-succession --retired ${cfg.key_id} --reason ${reason ?? '<reason>'}" and pass its output with --proposal <file>`);
    const body = { v: 1, retired: cfg.key_id, successor: null, reason, effective_at: isoNow() };
    return post('/v1/retirements', { body, signatures: [sigObj('recovery', 'recovery', 'retirement', body, cfg)] });
  }
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) throw new Error('the --proposal file is not a retirement proposal (expected the JSON that accept-succession printed)');
  const b = proposal.body ?? {};
  const s = (proposal.signatures ?? []).find((x) => x && x.role === 'successor');
  if (proposal.kind !== 'retirement' || b.retired !== cfg.key_id) throw new Error('this proposal is not a retirement of this identity');
  if (!b.successor || !s) throw new Error(RETIREMENT_NEEDS_SUCCESSOR);
  if (successor && successor !== b.successor) throw new Error(`the proposal names successor ${b.successor}, not ${successor}`);
  // The recovery key never signs a reason it was not given: the holder states it, and it must match.
  if (!reason) throw new Error(`state --reason to confirm the proposal (it says ${b.reason}); the recovery key signs only a reason you give`);
  if (reason !== b.reason) throw new Error(`the proposal states reason ${b.reason}, not ${reason}`);
  return post('/v1/retirements', { body: b, signatures: [sigObj('recovery', 'recovery', 'retirement', b, cfg), s] });
}

/** Run by the successor: sign your consent to succeed `retired`. Give the output to its holder. */
export function acceptSuccession({ retired, reason }) {
  const cfg = loadConfig();
  return propose('retirement', { v: 1, retired, successor: cfg.key_id, reason, effective_at: isoNow() }, 'successor');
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

// ------------------------------------------------------------------ one-yes onboarding
// The owner says yes once; the agent makes its keys in memory, hands the owner a backup
// link, and waits. Nothing touches the disk until the backup has an outcome. After a
// confirmed backup the agent keeps ONLY the working key: the recovery key then lives only
// in the owner's password manager. If the backup is skipped or the link expires, the agent
// keeps the whole recovery kit locally so it can offer the backup again, flagged
// "recovery not backed up".

export const OFFER = "That job's done. I can log verified receipts on Schore for your jobs from now on — it builds my track record, clients can check them, and it's free. Want me to set it up?";
export const CONSENT = "I'll create an identity key on your agent's machine and log receipts — job type, time, tokens, outcome. No names, no messages, no prices, ever.";
export const BACKUP_REMINDER = "One thing from setup: your agent's recovery key is not backed up yet. If this device is lost, its track record cannot be restored — nobody can restore it, including Schore. I can send a fresh backup link now; it takes a second.";
const DECLINE_QUIET_DAYS = 90;

// --- recovery kit string (schore-recovery/v1)
export const RECOVERY_PREFIX = 'SCHORE-RECOVERY-V1-';
const RECOVERY_TYPO = "This recovery key has a typo or is incomplete. Check it against the saved copy, character by character, and try again.";
const B32U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Decode(s) {
  let bits = 0, value = 0; const out = [];
  for (const ch of s) {
    const i = B32U.indexOf(ch);
    if (i < 0) return null;
    value = ((value << 5) | i) & 0xffff; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
const kitChecksum = (body) => createHash('sha256').update(body).digest().subarray(0, 4);

/** Both 32-byte seeds → the canonical recovery kit text (what the page copies and saves). */
export function formatRecoveryKit(workingSeed, recoverySeed) {
  if (workingSeed?.length !== 32 || recoverySeed?.length !== 32) throw new Error('recovery kit: both seeds must be 32 bytes');
  const body = Buffer.concat([Buffer.from([1]), workingSeed, recoverySeed]);
  return RECOVERY_PREFIX + base32(Buffer.concat([body, kitChecksum(body)])).toUpperCase();
}
/** Recovery kit text (any case, any whitespace, paper groups) → { workingSeed, recoverySeed }. */
export function parseRecoveryKit(text) {
  const t = String(text ?? '').toUpperCase().replace(/\s+/g, '');
  if (!t.startsWith(RECOVERY_PREFIX)) throw new Error(RECOVERY_TYPO);
  const bytes = base32Decode(t.slice(RECOVERY_PREFIX.length).replace(/-/g, ''));
  if (!bytes || bytes.length !== 69 || bytes[0] !== 1 || !kitChecksum(bytes.subarray(0, 65)).equals(bytes.subarray(65))) throw new Error(RECOVERY_TYPO);
  return { workingSeed: Buffer.from(bytes.subarray(1, 33)), recoverySeed: Buffer.from(bytes.subarray(33, 65)) };
}
/** Paper view: the 111 characters after the prefix in groups of 4. */
export const recoveryKitPaper = (text) => String(text).slice(RECOVERY_PREFIX.length).match(/.{1,4}/g).join(' ');

// --- seal (the server stores only this; K travels in the link fragment)
const sealAad = (keyId) => Buffer.from('schore-backup/v1:' + keyId, 'utf8');
/** AES-256-GCM seal of the kit text under a fresh K. Returns { sealed, k } (both base64url). */
export function sealKit(text, keyId, { k = randomBytes(32), iv = randomBytes(12) } = {}) {
  const c = createCipheriv('aes-256-gcm', k, iv);
  c.setAAD(sealAad(keyId));
  const sealed = Buffer.concat([iv, c.update(Buffer.from(text, 'utf8')), c.final(), c.getAuthTag()]).toString('base64url');
  if (sealed.length > 1024) throw new Error('sealed kit is longer than 1024 characters');
  return { sealed, k: Buffer.from(k).toString('base64url') };
}
export function unsealKit(sealed, k, keyId) {
  const all = Buffer.from(sealed, 'base64url'), key = typeof k === 'string' ? Buffer.from(k, 'base64url') : k;
  if (key.length !== 32 || all.length < 12 + 16 + 1) throw new Error('could not open the sealed kit');
  try {
    const d = createDecipheriv('aes-256-gcm', key, all.subarray(0, 12));
    d.setAAD(sealAad(keyId));
    d.setAuthTag(all.subarray(all.length - 16));
    return Buffer.concat([d.update(all.subarray(12, all.length - 16)), d.final()]).toString('utf8');
  } catch { throw new Error('could not open the sealed kit: wrong key, wrong identity, or damaged'); }
}

// --- encrypted recovery file (schore-recovery-file/v1): the page's "download an encrypted file" option
export const RECOVERY_FILE_FORMAT = 'schore-recovery-file/v1';
const recFileAad = (keyId) => Buffer.from(RECOVERY_FILE_FORMAT + ':' + canonical({ format: RECOVERY_FILE_FORMAT, key_id: keyId }), 'utf8');
export function sealRecoveryFile(text, keyId, pass, { salt = randomBytes(16), iv = randomBytes(12), iterations = KEY_FILE_ITERATIONS } = {}) {
  const c = createCipheriv('aes-256-gcm', deriveFileKey(pass, salt, iterations), iv);
  c.setAAD(recFileAad(keyId));
  const ct = Buffer.concat([c.update(Buffer.from(text, 'utf8')), c.final(), c.getAuthTag()]);
  return JSON.stringify({ format: RECOVERY_FILE_FORMAT, key_id: keyId,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations, salt: salt.toString('base64url') },
    cipher: { name: 'AES-GCM', iv: iv.toString('base64url') }, ciphertext: ct.toString('base64url'),
    warning: 'Encrypted recovery kit for one Schore agent identity. Never paste this file or its passphrase into a chat, a prompt or a form.' }, null, 2);
}
export function openRecoveryFile(fileText, pass) {
  let f;
  try { f = JSON.parse(fileText); } catch { throw new Error('not a recovery file: not valid JSON'); }
  if (f?.format !== RECOVERY_FILE_FORMAT) throw new Error(`not a ${RECOVERY_FILE_FORMAT} file`);
  const it = f.kdf?.iterations, salt = Buffer.from(f.kdf?.salt ?? '', 'base64url'), iv = Buffer.from(f.cipher?.iv ?? '', 'base64url'), all = Buffer.from(f.ciphertext ?? '', 'base64url');
  if (f.kdf?.name !== 'PBKDF2' || f.kdf?.hash !== 'SHA-256' || f.cipher?.name !== 'AES-GCM' || !Number.isSafeInteger(it) || it < KEY_FILE_ITERATIONS || it > MAX_ITERATIONS || salt.length !== 16 || iv.length !== 12 || all.length <= 16)
    throw new Error('recovery file uses an unsupported KDF, cipher or parameters');
  let text;
  try {
    const d = createDecipheriv('aes-256-gcm', deriveFileKey(pass, salt, it), iv);
    d.setAAD(recFileAad(f.key_id));
    d.setAuthTag(all.subarray(all.length - 16));
    text = Buffer.concat([d.update(all.subarray(0, all.length - 16)), d.final()]).toString('utf8');
  } catch { throw new Error('could not open the recovery file: wrong passphrase or damaged file'); }
  const { workingSeed } = parseRecoveryKit(text);
  const id = keyIdFromPub(pubFromDer(seedToDer(workingSeed)));
  workingSeed.fill(0);
  if (id !== f.key_id) throw new Error('recovery file is not the identity it claims to be');
  return text;
}

// --- in-memory keys
function memKey(seed) {
  const der = seedToDer(seed);
  const priv = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  der.fill(0);
  const public_key = createPublicKey(priv).export({ format: 'jwk' }).x;
  return { priv, public_key, key_id: keyIdFromPub(public_key) };
}
const memSig = (k, wireRole, kind, body) => ({ role: wireRole, key: k.public_key, sig: edSign(null, signingMessage(kind, body), k.priv).toString('base64url') });
const newSeed = () => derToSeed(generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }));

function recoveryDerFromLocalKit(cfg) {
  if (!cfg.onboarding?.local_kit_store) throw new Error('the recovery key is not on this machine: it was backed up to the owner\'s password manager and erased here. Signing with it needs the owner\'s recovery kit.');
  const { workingSeed, recoverySeed } = parseRecoveryKit(STORES[cfg.onboarding.local_kit_store].getKit(cfg));
  workingSeed.fill(0);
  const der = seedToDer(recoverySeed); recoverySeed.fill(0);
  return der;
}

// --- decline memory (kept in the kit's config dir; no key material)
// An offer the owner never answered counts as asked. Within 90 days of an offer (answered no or
// not answered at all) the agent may not offer again; at most two offers ever; a second no is final.
const offerPath = () => join(home(), 'onboarding-offer.json');
const readOffer = () => { const o = existsSync(offerPath()) ? JSON.parse(readFileSync(offerPath(), 'utf8')) : {}; return { offers: o.offers ?? [], declines: o.declines ?? [] }; };
const saveOffer = (o) => { ensureDir(home()); writeSecretFile(offerPath(), JSON.stringify(o, null, 1)); };
const MAX_OFFERS = 2;

/** May the agent offer Schore now? Calling it with may_offer=true records the offer (it counts as asked until answered). */
export function onboardOffer({ now = new Date() } = {}) {
  const base = { offer: OFFER, consent: CONSENT, on_yes: 'schore onboard run --label <name>', on_no: 'schore onboard decline' };
  if (existsSync(configPath())) return { may_offer: false, reason: 'already set up: an identity exists on this machine', ...base };
  const o = readOffer();
  if (o.declines.length >= 2) return { may_offer: false, reason: 'the owner said no twice; that is final. Do not offer again.', ...base };
  if (o.offers.length >= MAX_OFFERS) return { may_offer: false, reason: `Schore was already offered ${MAX_OFFERS} times; that is the most it may ever be offered on this machine.`, ...base };
  const last = Math.max(-Infinity, ...o.offers.map(Date.parse), ...o.declines.map(Date.parse));
  const quietUntil = new Date(last + DECLINE_QUIET_DAYS * 86_400_000);
  if (Number.isFinite(last) && now < quietUntil) return { may_offer: false, reason: `offered on ${isoNow(new Date(last))} without a yes; do not offer again before ${isoNow(quietUntil)}`, ...base };
  o.offers.push(isoNow(now)); saveOffer(o);
  return { may_offer: true, offered_at: isoNow(now), note: 'Recorded as offered: if the owner does not say yes, this counts as asked (quiet 90 days).',
    ...(o.offers.length === MAX_OFFERS ? { last_chance: true, note: 'This is the last offer ever allowed: recorded as offered; if the owner does not say yes, Schore is not offered again.' } : {}), ...base };
}
export function onboardDecline({ now = new Date() } = {}) {
  const o = readOffer();
  if (!o.offers.length) o.offers.push(isoNow(now)); // a no implies it was asked
  o.declines.push(isoNow(now)); saveOffer(o);
  if (o.declines.length >= 2 || o.offers.length >= MAX_OFFERS) return { recorded: 'no', final: true, note: 'Final: Schore will not be offered again on this machine.' };
  return { recorded: 'no', final: false, quiet_until: isoNow(new Date(now.getTime() + DECLINE_QUIET_DAYS * 86_400_000)), note: 'No offer for 90 days; after that at most one more, ever.' };
}

// --- waiting for the owner
const HINTS = {
  issued: () => 'Link ready. Send it to your owner in this chat now; it must be opened within 10 minutes and works once.',
  opened: (e) => ({
    ios: 'They have it open on their phone — tell them to tap Save when the password prompt appears.',
    android: 'They have it open on their phone — tell them to tap Save when the password prompt appears.',
    macos: 'They have it open on their computer — tell them to click Save when their password manager asks.',
    windows: 'They have it open on their computer — tell them to click Save when their password manager asks.',
    linux: 'They have it open on their computer — tell them to save it in their password manager (or use Copy, then save).',
    webview: 'It opened inside an in-app browser, where saving often does not work — suggest Copy and saving it in their password manager, or opening the link in Safari or Chrome.',
  })[e.platform] ?? 'They have it open — tell them to save it in their password manager.',
  saved: () => 'Saved in their password manager. The recovery key now lives only with them; this machine keeps just the working key.',
  'copy-confirmed': () => 'They copied it and confirmed it is saved. This machine keeps just the working key.',
  skipped: (e) => e.method === 'paper'
    ? 'They chose to write it on paper. Tell them: "Your record stays private; I\'ll mark the backup as not confirmed on this device." This machine keeps the kit so a backup can be offered again.'
    : 'They chose later. Fine — keep working; you can offer a fresh link any time with "schore backup-link".',
  expired: (e) => ({ timeout: 'The link expired before it was used. When they are ready, run "schore backup-link" for a fresh one.', used: 'Link closed after use.', replaced: 'This link was replaced by a newer one.' })[e.reason] ?? 'Link closed.',
};
const line = (x) => process.stdout.write(JSON.stringify(x) + '\n');
const TRAILING_EXPIRED_MS = 3000;

async function getJson(path, headers = {}) {
  const res = await fetch(baseUrl() + path, { cache: 'no-store', headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(`${res.status}: ${data.error || res.statusText}`); e.status = res.status; throw e; }
  return data;
}

/**
 * Poll the session's events until the current link reaches an outcome, printing each event as a JSON
 * line (then wait briefly for the link's trailing `expired`). `onTick` may switch to a newer link.
 */
async function waitForOutcome(onboardingId, link, { after = 0, timeoutS = 2400, emit = line, pollMs = Number(process.env.SCHORE_POLL_MS || 2000), onTick = null } = {}) {
  const deadline = Date.now() + timeoutS * 1000;
  let current = link, result = null, tailUntil = 0;
  for (;;) {
    if (onTick && !result) { const n = await onTick(); if (n) current = n; }
    let r = null;
    try { r = await getJson(`/v1/onboarding/events?after=${after}`, { 'schore-onboarding-id': onboardingId }); }
    catch (e) { emit({ event: 'poll-error', error: e.message, hint: 'Could not reach the ledger; still waiting.' }); }
    for (const e of r?.events ?? []) {
      after = Math.max(after, e.seq);
      if (e.link !== current) continue;
      emit({ event: e.event, link: e.link, ...(e.platform ? { platform: e.platform } : {}), ...(e.method ? { method: e.method } : {}), ...(e.reason ? { reason: e.reason } : {}), at: e.at, hint: (HINTS[e.event] ?? (() => ''))(e) });
      if (result) { if (e.event === 'expired') return { ...result, after }; continue; }
      if (e.event === 'saved' || e.event === 'copy-confirmed') result = { outcome: e.event, backed_up: true };
      else if (e.event === 'skipped') result = { outcome: 'skipped', method: e.method ?? null, backed_up: false };
      else if (e.event === 'expired' && e.reason !== 'used') return { outcome: 'expired', reason: e.reason, backed_up: false, after };
    }
    if (result) {
      if (!tailUntil) tailUntil = Date.now() + TRAILING_EXPIRED_MS;
      if (Date.now() >= tailUntil) return { ...result, after };
    } else if (Date.now() >= deadline) {
      emit({ event: 'timeout', hint: 'Stopped waiting. The link may still be open on their side; run "schore backup-link" later for a fresh one.' });
      return { outcome: 'timeout', backed_up: false, after };
    }
    await new Promise((ok) => setTimeout(ok, result ? Math.min(pollMs, 250) : pollMs));
  }
}

/** POST /v1/onboarding/links (the id only in the signed body), re-signing once if the ledger refuses a same-second signature (replay guard). */
async function requestLink(onboardingId, sign, sealed) {
  const ask = () => { const body = { v: 1, onboarding_id: onboardingId, signed_at: isoNow() }; return post('/v1/onboarding/links', { body, signatures: [sign(body)], sealed }); };
  return ask().catch(async (e) => { if (e.status !== 409 || !/already used/.test(e.message)) throw e; await new Promise((ok) => setTimeout(ok, 1100)); return ask(); });
}

/** Enroll; if the reply was lost and the ledger already holds exactly this identity, that is success. */
async function submitEnrollment(enrollment) {
  try { return await post('/v1/identities', enrollment); }
  catch (e) {
    const id = keyIdFromPub(enrollment.body.agent_key);
    const res = await fetch(`${baseUrl()}/v1/agents/${id}.json`).catch(() => null);
    if (res?.status === 200) {
      const rec = await res.json().catch(() => ({}));
      if (rec.public_key === enrollment.body.agent_key && rec.recovery_public_key === enrollment.body.recovery_key) return { already_enrolled: true, key_id: id };
    }
    throw e;
  }
}

const defaultWorkingStore = () => (platform() === 'darwin' ? 'macos-keychain' : 'agent-file');
const ONBOARD_STORES = ['agent-file', 'macos-keychain', 'one-way-demo'];
// One fixed store declaration for every onboarding outcome: the public ledger must not reveal whether the owner backed up.
export const ONBOARDING_ENROLL_STORE = Object.freeze({ kind: 'exportable', name: 'agent-onboarding' });
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/;
const backupLinkUrl = (token, k) => `${baseUrl()}/backup#${token}.${k}`;
function linkLine(link, extra = {}) {
  process.stderr.write(`\nBackup link for your owner (copy it as one line; it is shown once):\n${link}\n\n`);
  return { event: 'link', link, ...extra, qr: null, qr_note: 'No QR code: this kit cannot check a QR code with a decoder, so it prints none. Give the link itself.',
    hint: 'Send this link to your owner in this chat now. On a VM, remote or headless machine they can copy the plain link from stderr. Only the link (with its #part) opens the backup; never post it publicly.' };
}

// --- run lock, fresh-link requests and crash recovery (all non-secret files in <home>/onboarding)
const onbDir = () => join(home(), 'onboarding');
const lockPath = () => join(onbDir(), 'run.lock');
const reissuePath = () => join(onbDir(), 'reissue-request.json');
const pendingPath = () => join(onbDir(), 'pending-config.json');
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// The run lock names its process and is refreshed (mtime) every RUN_LOCK_HEARTBEAT_MS while the run
// waits. It counts as held only while that process is alive AND the lock is fresh, so a reused pid of an
// unrelated process cannot block onboarding forever (drift row 40). A stale lock is taken over by an
// takeover mutex: of several runs that find the same stale lock, one removes it under the mutex,
// and whichever run then creates the lock first (wx) holds it; the others see a live lock and stop.
export const RUN_LOCK_HEARTBEAT_MS = Number(process.env.SCHORE_RUN_LOCK_HEARTBEAT_MS || 10_000);
export const RUN_LOCK_STALE_MS = Number(process.env.SCHORE_RUN_LOCK_STALE_MS || 60_000);
let lockBeat = null, lockRaw = null;
const readLock = () => {
  try {
    const mtime = statSync(lockPath()).mtimeMs, raw = readFileSync(lockPath(), 'utf8');
    let pid = null; try { pid = JSON.parse(raw).pid; } catch {}
    return { raw, mtime, pid: Number.isSafeInteger(pid) ? pid : null };
  } catch { return null; }
};
const lockFresh = (l) => Date.now() - l.mtime < RUN_LOCK_STALE_MS;
// A lock still being written (no pid yet) counts as held while it is fresh.
const lockLive = (l) => !!l && lockFresh(l) && (l.pid === null || pidAlive(l.pid));
const lockHolder = () => { const l = readLock(); return lockLive(l) ? (l.pid ?? -1) : null; };
export function takeRunLock() {
  ensureDir(onbDir());
  for (let attempt = 0; attempt < 50; attempt++) {
    const raw = JSON.stringify({ pid: process.pid, started_at: isoNow() });
    try {
      writeFileSync(lockPath(), raw, { flag: 'wx', mode: 0o600 });
      lockRaw = raw;
      lockBeat = setInterval(() => { try { if (readFileSync(lockPath(), 'utf8') === lockRaw) { const t = new Date(); utimesSync(lockPath(), t, t); } } catch {} }, RUN_LOCK_HEARTBEAT_MS);
      lockBeat.unref?.();
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const l = readLock();
    if (!l) continue; // removed meanwhile: try again
    if (lockLive(l)) throw new Error(`another "onboard run" is already waiting in ${home()} (pid ${l.pid ?? 'starting'}). Use "schore backup-link" for a fresh link, or stop that run first.`);
    // Only the holder of the short takeover mutex may remove another run's lock, and only after
    // re-reading it under the mutex: a run that has not got the mutex only ever creates (wx).
    // Test-only: widens the gap between judging the lock stale and acting on it (tests/kit-runlock.test.ts).
    const pause = Number(process.env.SCHORE_TEST_LOCK_PAUSE_MS || 0);
    if (pause > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
    const mutex = `${lockPath()}.takeover`;
    try { writeFileSync(mutex, String(process.pid), { flag: 'wx', mode: 0o600 }); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // A mutex left by a run that crashed mid-takeover (it is held for milliseconds) is cleared after 10 s.
      try { if (Date.now() - statSync(mutex).mtimeMs > 10_000) unlinkSync(mutex); } catch {}
      continue;
    }
    try {
      const again = readLock();
      if (again && again.raw === l.raw && !lockLive(again)) unlinkSync(lockPath());
    } finally { try { unlinkSync(mutex); } catch {} }
  }
  throw new Error(`could not take the run lock in ${home()}; try again`);
}
export const releaseRunLock = () => {
  if (lockBeat) { clearInterval(lockBeat); lockBeat = null; }
  try { if (lockRaw && readFileSync(lockPath(), 'utf8') === lockRaw) unlinkSync(lockPath()); } catch {}
  lockRaw = null;
};

// A fresh-link request is answered only while it is young and its asking process is alive, so a request file
// left behind by a killed `backup-link` never replaces the link the owner already has.
export const REISSUE_MAX_AGE_S = 90;
const REISSUE_INFO = 'schore-reissue/v1';
const x25519Raw = (pub) => pub.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
const x25519Pub = (raw) => createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), Buffer.from(raw, 'base64url')]), format: 'der', type: 'spki' });
const reissueKey = (priv, peerRaw, nonce) =>
  Buffer.from(hkdfSync('sha256', diffieHellman({ privateKey: priv, publicKey: x25519Pub(peerRaw) }), Buffer.from(nonce), REISSUE_INFO, 32));
/** Seal the reply to the asker's one-time X25519 key: whoever else binds the loopback port gets only ciphertext. */
export function sealReissueReply(reply, askerPubRaw, nonce) {
  const eph = generateKeyPairSync('x25519');
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', reissueKey(eph.privateKey, askerPubRaw, nonce), iv);
  c.setAAD(Buffer.from(`${REISSUE_INFO}:${nonce}`));
  const ct = Buffer.concat([c.update(JSON.stringify(reply), 'utf8'), c.final()]);
  return { v: 2, nonce, epk: x25519Raw(eph.publicKey), iv: iv.toString('base64url'), ct: Buffer.concat([ct, c.getAuthTag()]).toString('base64url') };
}
export function openReissueReply(msg, askerPriv, nonce) {
  const buf = Buffer.from(msg.ct, 'base64url');
  const d = createDecipheriv('aes-256-gcm', reissueKey(askerPriv, msg.epk, nonce), Buffer.from(msg.iv, 'base64url'));
  d.setAAD(Buffer.from(`${REISSUE_INFO}:${nonce}`));
  d.setAuthTag(buf.subarray(-16));
  return JSON.parse(Buffer.concat([d.update(buf.subarray(0, -16)), d.final()]).toString('utf8'));
}
/** Why a request file must be ignored, or null if it may be answered. */
export function staleReissueRequest(req, nowMs = Date.now()) {
  if (!req || req.v !== 2 || !Number.isSafeInteger(req.port) || typeof req.nonce !== 'string' || typeof req.pub !== 'string') return 'unreadable or old-format request';
  const age = (nowMs - Date.parse(req.requested_at)) / 1000;
  if (!(age >= -5 && age <= REISSUE_MAX_AGE_S)) return `request is ${Number.isFinite(age) ? Math.round(age) + ' s' : 'of unknown age'} old`;
  if (!Number.isSafeInteger(req.pid) || req.pid === process.pid || !pidAlive(req.pid)) return 'the asking backup-link is no longer running';
  return null;
}

/** The run's side of a fresh-link request: issue link n+1, print it, hand it (sealed) to the waiting `backup-link` over loopback. */
function reissueWatcher({ onboardingId, W, kitText, emit }) {
  return async () => {
    if (!existsSync(reissuePath())) return null;
    let req = null;
    try { req = JSON.parse(readFileSync(reissuePath(), 'utf8')); } catch {}
    try { unlinkSync(reissuePath()); } catch {}
    const stale = staleReissueRequest(req);
    if (stale) { emit({ event: 'reissue-ignored', reason: stale, hint: 'No fresh link was made; the current link still works.' }); return null; }
    let reply;
    try {
      const { sealed, k } = sealKit(kitText(), W.key_id);
      const r = await requestLink(onboardingId, (body) => memSig(W, 'agent', 'onboarding_link', body), sealed);
      const url = backupLinkUrl(r.token, k);
      emit(linkLine(url, { key_id: W.key_id, link_number: r.link, expires_at: r.expires_at, reissued: true }));
      reply = { link: url, link_number: r.link, expires_at: r.expires_at };
      return r.link;
    } catch (e) {
      emit({ event: 'reissue-error', error: e.message, hint: 'Could not make a fresh link; the previous one stays as it was.' });
      reply = { error: e.message };
      return null;
    } finally {
      await new Promise((ok) => {
        const s = netConnect(req.port, '127.0.0.1', () => s.end(JSON.stringify(sealReissueReply(reply, req.pub, req.nonce)) + '\n'));
        s.on('close', ok); s.on('error', ok);
      });
    }
  };
}

/** `backup-link` while the first `onboard run` is still waiting: ask that run for a fresh link (only it holds the keys). */
async function reissueFromRunningRun({ waitS = 60, emit = line } = {}) {
  const nonce = randomBytes(16).toString('base64url');
  const me = generateKeyPairSync('x25519'); // one-time: only this process can open the run's reply
  let done;
  const answered = new Promise((ok) => { done = ok; });
  const srv = createNetServer((sock) => {
    let buf = '';
    sock.on('data', (d) => { buf += d; if (buf.length > 8192) sock.destroy(); });
    sock.on('end', () => { try { const m = JSON.parse(buf); if (m.nonce === nonce) done(openReissueReply(m, me.privateKey, nonce)); } catch {} });
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const cleanup = () => { try { unlinkSync(reissuePath()); } catch {} };
  const onSignal = (sig) => { cleanup(); process.exit(sig === 'SIGINT' ? 130 : 143); };
  process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal);
  try {
    ensureDir(onbDir());
    writeSecretFile(reissuePath(), JSON.stringify({ v: 2, requested_at: isoNow(), pid: process.pid, port: srv.address().port, nonce, pub: x25519Raw(me.publicKey) }));
    const m = await Promise.race([answered, new Promise((ok) => setTimeout(() => ok(null), Math.min(waitS, REISSUE_MAX_AGE_S) * 1000))]);
    if (!m) throw new Error('the waiting "onboard run" did not answer; is it still running?');
    if (m.error) throw new Error(`the waiting "onboard run" could not make a fresh link: ${m.error}`);
    const out = linkLine(m.link, { link_number: m.link_number, expires_at: m.expires_at, reissued: true, note: 'The waiting "onboard run" issued this link and is watching it; the previous link no longer works.' });
    emit(out);
    return out;
  } finally {
    process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal);
    srv.close();
    cleanup();
  }
}

/**
 * A run that stopped between storing its key and saving its config leaves <home>/onboarding/pending-config.json
 * (public facts only). Finish it if the working key (or the local kit holding it) is there; otherwise discard it.
 */
function recoverInterrupted() {
  if (!existsSync(pendingPath()) || existsSync(configPath())) return null;
  const cfg = JSON.parse(readFileSync(pendingPath(), 'utf8'));
  const st = STORES[cfg.signing_store];
  let haveKey = false;
  try { st.get('working', cfg).fill(0); haveKey = true; } catch {}
  if (!haveKey && cfg.onboarding?.local_kit_store) {
    try {
      const { workingSeed, recoverySeed } = parseRecoveryKit(STORES[cfg.onboarding.local_kit_store].getKit(cfg));
      recoverySeed.fill(0);
      const der = seedToDer(workingSeed); workingSeed.fill(0);
      try { st.put('working', der, { key_id: cfg.key_id, public_key: cfg.public_key, identity: cfg.key_id }); haveKey = true; } finally { der.fill(0); }
    } catch {}
  }
  if (!haveKey) {
    unlinkSync(pendingPath());
    return { recovered: false, key_id: cfg.key_id, note: cfg.onboarding?.backup === 'backed_up'
      ? `An earlier run stopped before storing its key. The owner saved the recovery kit for ${cfg.key_id}: restore it with "schore restore -" (kit on stdin) or start over.`
      : `An earlier run stopped before storing its key; identity ${cfg.key_id} was never kept here. Starting over.` };
  }
  renameSync(pendingPath(), configPath());
  return { recovered: true, key_id: cfg.key_id, backup: cfg.onboarding?.backup, enrolled: !cfg.pending_enrollment };
}

function refuseLeftovers() {
  const left = [join(home(), 'agent-key', 'working.json'), join(home(), 'recovery-kit', 'recovery-kit.json'), join(home(), 'one-way-vault', 'working.sealed.json')].filter(existsSync);
  if (left.length) throw new Error(`key files from an earlier attempt are here without a config (${left.join(', ')}). Nothing was changed. Move them away (or use another SCHORE_HOME) before starting a new identity.`);
}

/**
 * The whole one-yes flow: keys in memory → backup link → wait for the owner → persist →
 * enroll. Writes nothing secret before the backup has an outcome (only the non-secret run lock).
 */
export async function onboardRun({ label, store, timeoutS = 2400, emit = line } = {}) {
  if (existsSync(configPath())) throw new Error(`an identity already exists in ${home()}; use another SCHORE_HOME for a separate identity`);
  if (!label || !LABEL_RE.test(label)) throw new Error('label: 1–40 characters (letters, digits, space . _ -)');
  const wanted = store || defaultWorkingStore();
  if (!ONBOARD_STORES.includes(wanted)) throw new Error(`onboarding works with stores that need no human passphrase: ${ONBOARD_STORES.join(', ')} (got "${wanted}"). For a passphrase-protected key file use "schore init --store file".`);
  if (STORES[wanted].available && !STORES[wanted].available()) throw new Error(`store ${wanted} is not available on this platform; use --store agent-file`);
  takeRunLock();
  try {
    const rec = recoverInterrupted();
    if (rec?.recovered) { const out = { event: 'recovered', ...rec, hint: rec.enrolled ? 'An earlier interrupted run was completed; no new identity was made.' : 'An earlier interrupted run was completed; run "schore enroll" to finish enrolling it.' }; emit(out); return out; }
    if (rec) emit({ event: 'discarded-interrupted-run', ...rec, hint: rec.note });
    refuseLeftovers();
    return await runOnboarding({ label, wanted, timeoutS, emit });
  } finally { releaseRunLock(); }
}

async function runOnboarding({ label, wanted, timeoutS, emit }) {
  // 1. Keys, in memory only.
  const wSeed = newSeed(), rSeed = newSeed();
  const W = memKey(wSeed), R = memKey(rSeed);
  let kitText = formatRecoveryKit(wSeed, rSeed);
  try {
    // 2. Start the session: public keys, both signatures, and the sealed kit (K stays here).
    const { sealed, k } = sealKit(kitText, W.key_id);
    const body = { v: 1, agent_key: W.public_key, recovery_key: R.public_key, label, signed_at: isoNow() };
    const started = await post('/v1/onboarding', { body, signatures: [memSig(W, 'agent', 'onboarding_start', body), memSig(R, 'recovery', 'onboarding_start', body)], sealed });
    emit(linkLine(backupLinkUrl(started.token, k), { key_id: W.key_id, link_number: started.link, expires_at: started.expires_at }));

    // 3. Wait for the owner. Nothing secret is on disk; "schore backup-link" can ask this run for a fresh link.
    const result = await waitForOutcome(started.onboarding_id, started.link, { timeoutS, emit, onTick: reissueWatcher({ onboardingId: started.onboarding_id, W, kitText: () => kitText, emit }) });

    // 4. Sign the enrollment while both keys are in memory. The store declaration is the same for every outcome.
    const backedUp = result.backed_up;
    let workingStore = wanted, storeNote = null;
    if (!backedUp && !STORES[wanted].exportable) {
      workingStore = 'agent-file';
      storeNote = `refused ${wanted} as the working store: a one-way store may hold the working copy only after the owner has confirmed a backup, and the backup is not confirmed. Using agent-file instead (exportable, unencrypted 0600 file).`;
      emit({ event: 'store-fallback', from: wanted, to: 'agent-file', hint: storeNote });
    }
    const ebody = { v: 1, agent_key: W.public_key, recovery_key: R.public_key, label, type: 'agent', store: { ...ONBOARDING_ENROLL_STORE }, no_reset_ack: true, enrolled_at: isoNow() };
    const enrollment = { body: ebody, signatures: [memSig(W, 'agent', 'identity_enrolled', ebody), memSig(R, 'recovery', 'identity_enrolled', ebody)] };

    // 5. Persist in a crash-safe order: public config (pending) → local kit (only if the owner lacks it) → working key → config.
    const meta = { key_id: W.key_id, public_key: W.public_key, identity: W.key_id };
    const cfg = { v: 1, key_id: W.key_id, public_key: W.public_key, recovery_key_id: R.key_id, recovery_public_key: R.public_key, label, type: 'agent',
      birth_store: workingStore, signing_store: workingStore, working_copies: [], created_at: isoNow(),
      onboarding: { id: started.onboarding_id, backup: backedUp ? 'backed_up' : 'not_backed_up', outcome: result.outcome, local_kit_store: backedUp ? null : workingStore, reminder_shown_at: null, last_seq: result.after },
      pending_enrollment: enrollment };
    ensureDir(onbDir());
    writeSecretFile(pendingPath(), JSON.stringify(cfg, null, 1));
    const kitWhere = backedUp ? null : STORES[workingStore].putKit(kitText, meta);
    const wDer = seedToDer(wSeed);
    let where;
    try { where = STORES[workingStore].put('working', wDer, meta); } finally { wDer.fill(0); }
    rSeed.fill(0); wSeed.fill(0); kitText = null;
    renameSync(pendingPath(), configPath());

    // 6. Enroll (the signed enrollment stays in config until it lands, so "schore enroll" can retry it).
    let enrolled = null, enrollError = null;
    try { enrolled = await submitEnrollment(enrollment); delete cfg.pending_enrollment; cfg.enrolled_at = ebody.enrolled_at; saveConfig(cfg); }
    catch (e) { enrollError = e.message; }
    const done = { event: 'done', key_id: W.key_id, label, backup: cfg.onboarding.backup, outcome: result.outcome, working_store: workingStore, working_key_location: where,
      ...(kitWhere ? { recovery_kit_location: kitWhere } : {}), ...(storeNote ? { store_note: storeNote } : {}),
      enrolled: !!enrolled, ...(enrolled ? (enrolled.entry_hash ? { entry_hash: enrolled.entry_hash } : {}) : { enroll_error: enrollError, next: 'run "schore enroll" to retry (the signed enrollment is kept)' }),
      countersign: COUNTERSIGN_HOWTO, record: `${baseUrl()}/agents/${W.key_id}`,
      hint: backedUp ? 'All set. Tell the owner it is done; their recovery key is safe with them.' : 'Set up, but the recovery key is not backed up. Keep working; offer "schore backup-link" when the owner has a moment.' };
    emit(done);
    return done;
  } finally {
    wSeed.fill(0); rSeed.fill(0); kitText = null;
  }
}
export const COUNTERSIGN_HOWTO = 'After each job: schore countersign <receipt> --auto --expect-tool <tool> [--expect-job <type>] [--expect-outcome <outcome>]. It agrees only when the receipt matches the values you pass; otherwise it writes nothing and returns the differences for a human. There are no stored defaults.';

/** If the server says the owner has backed up (e.g. the page saved after this machine stopped waiting), erase the local kit and clear the flag. */
async function reconcileBackup(cfg, serverBackup) {
  if (cfg.onboarding?.backup !== 'not_backed_up' || !cfg.onboarding.id) return false;
  let state = serverBackup;
  if (!state) { try { state = (await getJson('/v1/onboarding/events?after=0', { 'schore-onboarding-id': cfg.onboarding.id })).backup; } catch { return false; } }
  if (state !== 'backed_up') return false;
  if (cfg.onboarding.local_kit_store) STORES[cfg.onboarding.local_kit_store].eraseKit(cfg);
  cfg.onboarding = { ...cfg.onboarding, backup: 'backed_up', local_kit_store: null, outcome: 'backed-up-later' };
  saveConfig(cfg);
  return true;
}

/** A fresh backup link: from the waiting first run, or for an identity whose recovery kit is still only on this machine. */
export async function backupLink({ timeoutS = 2400, emit = line } = {}) {
  if (!existsSync(configPath())) {
    if (!existsSync(lockPath()) || !lockHolder()) throw new Error('no identity here yet, and no "onboard run" is waiting. Start with: schore onboard run --label <name>');
    return reissueFromRunningRun({ emit });
  }
  const cfg = loadConfig();
  if (!cfg.onboarding?.id) throw new Error('this identity was not set up with "schore onboard run"; there is no backup session to reissue');
  if (cfg.onboarding.backup === 'backed_up') return { backup: 'backed_up', link_issued: false, note: 'already backed up; nothing to do' };
  const seen = await getJson('/v1/onboarding/events?after=0', { 'schore-onboarding-id': cfg.onboarding.id });
  if (await reconcileBackup(cfg, seen.backup)) return { backup: 'backed_up', link_issued: false, local_recovery_kit: 'erased', note: 'The owner already saved the recovery kit (the ledger says backed_up). Erased the local copy; no new link.' };
  const kitStore = STORES[cfg.onboarding.local_kit_store];
  const { sealed, k } = sealKit(kitStore.getKit(cfg), cfg.key_id);
  const after = Math.max(0, ...(seen.events ?? []).map((e) => e.seq));
  const r = await requestLink(cfg.onboarding.id, (body) => sigObj('working', 'agent', 'onboarding_link', body, cfg), sealed);
  emit(linkLine(backupLinkUrl(r.token, k), { key_id: cfg.key_id, link_number: r.link, expires_at: r.expires_at }));
  const result = await waitForOutcome(cfg.onboarding.id, r.link, { after, timeoutS, emit });
  if (result.backed_up) {
    kitStore.eraseKit(cfg);
    cfg.onboarding = { ...cfg.onboarding, backup: 'backed_up', outcome: result.outcome, local_kit_store: null, last_seq: result.after };
  } else cfg.onboarding = { ...cfg.onboarding, outcome: result.outcome, last_seq: result.after };
  saveConfig(cfg);
  const done = { event: 'done', key_id: cfg.key_id, backup: cfg.onboarding.backup, outcome: result.outcome, local_recovery_kit: result.backed_up ? 'erased' : 'kept',
    hint: result.backed_up ? 'Backed up. The recovery key now lives only with the owner.' : 'Still not backed up; the kit stays on this machine.' };
  emit(done);
  return done;
}

/** The one-time reminder: only while not backed up, only once ever. Mutates and saves cfg when it fires. */
function takeBackupReminder(cfg) {
  const o = cfg.onboarding;
  if (!o || o.backup !== 'not_backed_up' || o.reminder_shown_at) return {};
  o.reminder_shown_at = isoNow();
  saveConfig(cfg);
  return { reminder: BACKUP_REMINDER, reminder_next: 'schore backup-link', reminder_note: 'Shown once, ever. Relay it to the owner now.' };
}

export async function onboardStatus() {
  const cfg = loadConfig();
  const reconciled = await reconcileBackup(cfg);
  const o = cfg.onboarding;
  const base = { key_id: cfg.key_id, label: cfg.label, backup: o?.backup ?? 'not_onboarded', enrolled: !cfg.pending_enrollment,
    ...(reconciled ? { note: 'The owner saved the recovery kit after this machine stopped waiting; the local copy is now erased.' } : {}) };
  if (!o || o.backup !== 'not_backed_up' || o.reminder_shown_at) return base;
  let rec = null;
  try { rec = await getJson(`/v1/agents/${cfg.key_id}.json`); } catch { return base; }
  const receipts = Math.max(rec?.countersign?.receipts ?? 0, rec?.verified_jobs ?? 0);
  return receipts > 0 ? { ...base, ...takeBackupReminder(cfg) } : base;
}

/** Rebuild an identity on a new device from the owner's recovery kit; checks it against the ledger first. */
export async function restore({ text = null, file = null, store, label = null } = {}) {
  if (existsSync(configPath())) throw new Error(`an identity already exists in ${home()}; use another SCHORE_HOME`);
  if (!text && !file) throw new Error('usage: schore restore - (recovery kit on stdin) | --file <recovery-file> (passphrase in SCHORE_RECOVERY_PASSPHRASE)');
  // Check the target store before reading, posting or writing anything.
  const target = store || defaultWorkingStore();
  if (!STORES[target] || !ONBOARD_STORES.includes(target)) throw new Error(`restore writes the working copy to one of: ${ONBOARD_STORES.filter((s) => STORES[s].exportable).join(', ')}`);
  if (!STORES[target].exportable) throw new Error(`refused ${target}: restore keeps only the working key, so it must go into an exportable store (agent-file or macos-keychain). Nothing was written or sent.`);
  if (STORES[target].available && !STORES[target].available()) throw new Error(`store ${target} is not available on this platform; use --store agent-file`);
  if (file) {
    const pass = process.env.SCHORE_RECOVERY_PASSPHRASE;
    if (!pass) throw new Error('set SCHORE_RECOVERY_PASSPHRASE to the recovery file\'s passphrase');
    text = openRecoveryFile(readFileSync(file, 'utf8'), pass);
  }
  const { workingSeed, recoverySeed } = parseRecoveryKit(text);
  text = null;
  try {
    const W = memKey(workingSeed), R = memKey(recoverySeed);
    const res = await fetch(`${baseUrl()}/v1/agents/${W.key_id}.json`).catch((e) => { throw new Error(`could not reach the ledger at ${baseUrl()} (${e.message})`); });
    let rec = null, enrolledNow = null;
    if (res.status === 200) {
      rec = await res.json();
      if (rec.public_key !== W.public_key) throw new Error('the ledger holds a different public key for this id: not restoring');
      if (rec.recovery_public_key && rec.recovery_public_key !== R.public_key) throw new Error('this recovery kit\'s recovery key is not the one enrolled for this identity: not restoring');
      if (rec.status && rec.status !== 'active') throw new Error(`this identity is ${rec.status} on the ledger; restoring it would sign nothing that counts`);
    } else if (res.status === 404) {
      // The backup was saved but enrollment never landed (the agent stopped). The kit holds both keys, so enroll now.
      if (!label || !LABEL_RE.test(label)) throw new Error('this identity is not on the ledger yet; pass --label <name> to enroll it now');
      const ebody = { v: 1, agent_key: W.public_key, recovery_key: R.public_key, label, type: 'agent', store: { ...ONBOARDING_ENROLL_STORE }, no_reset_ack: true, enrolled_at: isoNow() };
      enrolledNow = await submitEnrollment({ body: ebody, signatures: [memSig(W, 'agent', 'identity_enrolled', ebody), memSig(R, 'recovery', 'identity_enrolled', ebody)] });
    } else throw new Error(`ledger answered ${res.status} for ${W.key_id}`);
    const meta = { key_id: W.key_id, public_key: W.public_key, identity: W.key_id };
    const der = seedToDer(workingSeed);
    let where;
    try { where = STORES[target].put('working', der, meta); } finally { der.fill(0); }
    const cfg = { v: 1, key_id: W.key_id, public_key: W.public_key, recovery_key_id: R.key_id, recovery_public_key: R.public_key, label: rec?.label ?? label, type: rec?.type ?? 'agent',
      birth_store: target, signing_store: target, working_copies: [], created_at: isoNow(), restored_at: isoNow(),
      onboarding: { id: null, backup: 'backed_up', outcome: 'restored', local_kit_store: null, reminder_shown_at: null } };
    saveConfig(cfg);
    return { key_id: W.key_id, label: cfg.label, restored: true, enrolled: true, ...(enrolledNow?.entry_hash ? { enrolled_now: enrolledNow.entry_hash } : {}), status: rec?.status ?? 'active', working_store: target, working_key_location: where,
      note: 'Only the working key was written here. The recovery key stays in the owner\'s backup.' };
  } finally { workingSeed.fill(0); recoverySeed.fill(0); }
}

// --- verify-first, both sides, no human needed
/** Verifier side, step 1: a fresh one-time challenge from the ledger. */
export const challenge = () => getJson('/v1/challenge');
/** Verifier side, step 2: check an agent's presentation against YOUR OWN audience and challenge (never the ones it returns). */
export async function verifyPresentation(presentation, { audience, challenge: ch, policy } = {}) {
  if (!audience || !ch) throw new Error('verify needs your own --audience and --challenge (the ones you issued)');
  const p = typeof presentation === 'string' ? JSON.parse(presentation) : presentation;
  const res = await fetch(baseUrl() + '/v1/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...p, audience, challenge: ch, ...(policy ? { policy } : {}) }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(`${res.status}: ${data.error || res.statusText}`); e.status = res.status; throw e; }
  return data;
}

// ------------------------------------------------------------------ local features (spec/11-kit-behaviour.md)
// Milestone notes, pair suggestions, the pre-lapse warning, private work IDs, the private work
// log and tool-use notes. All computed here from public reads + this machine's own state in
// <SCHORE_HOME>/private/. Nothing below writes to the ledger, and no private work ID, log row or
// tool-use note is ever part of a ledger request.

const localNow = (a) => (typeof a.now === 'string' ? new Date(a.now) : new Date());
const tryGet = async (path) => { try { const r = await fetch(baseUrl() + path); return r.ok ? await r.json() : null; } catch { return null; } };

/**
 * The automatic step at a job boundary: close the tracked job of a receipt, compute milestones,
 * pair suggestions and pre-lapse warnings, and offer the log prompt once. Prints at most one
 * milestone line; every suggestion waits for the human's yes.
 */
export async function localRun({ receipt = null, now = new Date() } = {}) {
  const cfg = loadConfig();
  const st = LOCAL.loadLocal(home());
  // Quiet hours are local time: the machine's UTC offset unless the human set one (notes settings --utc-offset-min).
  const settings = { ...st.settings, utc_offset_min: st.settings.utc_offset_explicit ? st.settings.utc_offset_min : -new Date(now).getTimezoneOffset() };
  const out = { note: null, warnings: [], suggestions: [], log_prompt: null, unavailable: [] };
  if (receipt) {
    const e = await tryGet('/v1/entries/' + receipt);
    if (e?.kind === 'receipt' && e.body?.start) st.jobs = LOCAL.closeJob(st.jobs, e.body.start);
    if (e?.kind === 'receipt') { const p = LOCAL.logPrompt(st.log, receipt); st.log = p.state; out.log_prompt = p.prompt; }
  }
  const me = cfg.key_id;
  const pairs = {};
  for (const cp of st.pairs) { const r = await tryGet(`/v1/pairs/${me}/${cp}`); if (r) pairs[cp] = r; else out.unavailable.push(`pair ${cp}: no pair history read`); }
  let snap = null;
  if (cfg.type === 'org') {
    const r = await tryGet(`/v1/orgs/${me}.json`);
    if (r) snap = LOCAL.orgSnapshot(r, { pairs }); else out.unavailable.push('org read');
  } else {
    const r = await tryGet(`/v1/agents/${me}.json`);
    const policies = {};
    for (const t of st.targets) {
      const c = await tryGet(`/v1/policy-check?agent=${me}&org=${encodeURIComponent(t.org)}&policy=${encodeURIComponent(t.policy_id)}`);
      if (c?.verdict) policies[`${t.org}/${t.policy_id}`] = c.verdict; else out.unavailable.push(`policy ${t.org}/${t.policy_id}`);
    }
    if (r?.id) snap = LOCAL.agentSnapshot(r, { policies, pairs, backup: cfg.onboarding?.backup ?? null }); else out.unavailable.push('agent record');
  }
  if (snap) {
    const m = LOCAL.milestoneStep(st.milestones, snap, { settings, now });
    st.milestones = m.state;
    out.note = m.note;
    if (m.note && m.keys.length) { const p = LOCAL.logPrompt(st.log, 'milestone:' + m.keys.join('+')); st.log = p.state; out.log_prompt = out.log_prompt ?? p.prompt; }
    for (const cp of Object.keys(snap.pairs)) {
      let gaps = null, ref = null;
      if (cfg.type !== 'org') {
        const t = st.targets.find((x) => x.org === cp);
        if (t) { gaps = await tryGet(`/v1/agents/${me}/gaps?org=${encodeURIComponent(t.org)}&policy=${encodeURIComponent(t.policy_id)}`); ref = t; }
      }
      const s = LOCAL.suggestionStep(st.suggestions, cp, snap.pairs[cp], { policyGaps: gaps, policyRef: ref, settings, now });
      st.suggestions = s.state;
      if (s.suggestion) out.suggestions.push(s.suggestion);
    }
  }
  const w = LOCAL.prelapseStep(st.jobs, { settings, now });
  st.jobs = w.state;
  out.warnings = w.warnings;
  LOCAL.saveLocal(home(), st);
  return out;
}

function localCli(cmd, a) {
  const H = home();
  const st = LOCAL.loadLocal(H);
  const save = () => LOCAL.saveLocal(H, st);
  const sub = a._[1];
  if (cmd === 'notes' && sub === 'settings') {
    const s = { ...st.settings };
    if (a.off) s.notes = false;
    if (a.on) s.notes = true;
    if (typeof a['mute-until'] === 'string') s.mute_until = a['mute-until'] === 'none' ? null : a['mute-until'];
    if (typeof a.quiet === 'string') s.quiet_hours = a.quiet === 'none' ? null : { start: a.quiet.split('-')[0], end: a.quiet.split('-')[1] };
    if (typeof a.suggestions === 'string') s.suggestions = a.suggestions === 'on';
    if (typeof a.prelapse === 'string') s.prelapse = a.prelapse === 'on';
    if (a['lead-hours'] !== undefined) s.prelapse_lead_hours = Number(a['lead-hours']);
    if (a['utc-offset-min'] !== undefined) { s.utc_offset_min = Number(a['utc-offset-min']); s.utc_offset_explicit = true; }
    st.settings = LOCAL.normalizeSettings(s);
    save();
    return st.settings;
  }
  if (cmd === 'notes' && (sub === 'target' || sub === 'untarget')) {
    const [org, policy_id] = [a._[2], a._[3]];
    if (!org || !policy_id) throw new Error('usage: schore notes target|untarget <org key id> <policy_id>');
    st.targets = st.targets.filter((t) => !(t.org === org && t.policy_id === policy_id));
    if (sub === 'target') st.targets.push({ org, policy_id });
    save();
    return { targets: st.targets };
  }
  if (cmd === 'notes' && sub === 'watch-pair') {
    const cp = a._[2];
    if (!/^sc1[a-z2-7]{26}$/.test(cp ?? '')) throw new Error('usage: schore notes watch-pair <counterparty key id>');
    if (!st.pairs.includes(cp)) st.pairs.push(cp);
    save();
    return { pairs: st.pairs };
  }
  if (cmd === 'suggestion') {
    st.suggestions = LOCAL.answerSuggestion(st.suggestions, a._[1], a._[2]);
    save();
    return { recorded: a._[2], id: a._[1], note: a._[2] === 'yes' ? 'Recorded. The kit takes no action on its own; do the step with the human.' : 'Recorded. This suggestion will not be offered again for this pair.' };
  }
  if (cmd === 'work-id') {
    const w = LOCAL.loadWorkIds(H);
    if (sub === 'new') {
      const id = LOCAL.newWorkId(new Set(Object.keys(w.ids)));
      w.ids[id] = { entry: typeof a.entry === 'string' ? a.entry : null, start: typeof a.start === 'string' ? a.start : null, created_at: isoNow() };
      LOCAL.saveWorkIds(H, w);
      return { work_id: id, ...w.ids[id], kept: 'only on this machine' };
    }
    const id = LOCAL.parseWorkId(a._[2] ?? '');
    if (!id || !w.ids[id]) throw new Error('no such work ID on this machine');
    if (sub === 'link') { if (typeof a.entry === 'string') w.ids[id].entry = a.entry; if (typeof a.start === 'string') w.ids[id].start = a.start; LOCAL.saveWorkIds(H, w); }
    return { work_id: id, ...w.ids[id], public_entry_url: w.ids[id].entry ? `${baseUrl()}/v1/entries/${w.ids[id].entry}` : null };
  }
  if (cmd === 'job' && sub === 'close') { st.jobs = LOCAL.closeJob(st.jobs, a._[2]); save(); return { closed: a._[2] }; }
  return undefined;
}

async function localCliAsync(cmd, a) {
  const H = home();
  const sub = a._[1];
  if (cmd === 'job' && sub === 'track') {
    const st = LOCAL.loadLocal(H);
    const e = await tryGet('/v1/entries/' + a._[2]);
    if (!e) throw new Error('no public job_started entry with that hash');
    const wid = typeof a['work-id'] === 'string' ? LOCAL.parseWorkId(a['work-id']) : null;
    st.jobs = LOCAL.trackJob(st.jobs, e, { work_id: wid });
    if (e.body?.counterparty && /^sc1/.test(e.body.counterparty) && !st.pairs.includes(e.body.counterparty)) st.pairs.push(e.body.counterparty);
    LOCAL.saveLocal(H, st);
    return { tracking: a._[2], ...st.jobs.open[a._[2]] };
  }
  if (cmd === 'log' && sub === 'add') {
    const file = typeof a.file === 'string' ? a.file : LOCAL.localPaths(H).dir + '/work-log.csv';
    const e = await tryGet('/v1/entries/' + a._[2]);
    if (!e) throw new Error('no public receipt with that hash');
    const rows = LOCAL.readLog(existsSync(file) ? readFileSync(file, 'utf8') : '');
    const next = LOCAL.upsertLogRow(rows, { work_id: typeof a['work-id'] === 'string' ? a['work-id'] : null, own_note: typeof a.note === 'string' ? a.note : null, entryRead: e, base: baseUrl() });
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, LOCAL.writeLog(next), { mode: 0o600 });
    return { log: file, rows: next.length, kept: 'on this machine only; Schore never hosts or reads it' };
  }
  if (cmd === 'tool-use-note') {
    const cfg = loadConfig();
    let rec = null;
    if (typeof a.record === 'string') { try { rec = JSON.parse(readFileSync(a.record === '-' ? 0 : a.record, 'utf8')); } catch { rec = null; } }
    const lookup = typeof a.recipes === 'string' ? LOCAL.recipeLookupFromDir(a.recipes) : () => null;
    return LOCAL.buildToolUseNote(rec, { agent: cfg.key_id, publicKey: cfg.public_key, sign: (kind, body) => signAs('working', kind, body, cfg),
      work_id: typeof a['work-id'] === 'string' ? a['work-id'] : null, entry: typeof a.entry === 'string' ? a.entry : null, lookup });
  }
  return undefined;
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
  github-start --accounts <url> --source <source_id> --connection <id> --repo-id <n> --pr <n>   right after opening a pull request: sign its job start
                                    (staging; env SCHORE_WORKSPACE_TOKEN, optional SCHORE_ACCOUNTS_BYPASS)
  retire --reason compromised|lost|rotated          retire with no successor (signed with the RECOVERY key)
  retire --proposal <file> --reason <r>             retire in favour of a successor that signed accept-succession
  accept-succession --retired <key_id> --reason compromised|lost|rotated
                                                    as the successor: sign your consent; prints a proposal for the retiring key
  subscribe --webhook <url> [--tools a,b]           recall notices
  dispute <receipt_hash> --claim outcome_wrong|not_my_job|measurement_wrong --evidence <ref> [--proposed completed|partial|blocked]
  review <dispute_hash> --decision uphold|correct|remove [--corrected <outcome>] [--round 1|2]
  appeal <dispute_hash> --evidence <ref>
  flag <entry_hash> --reason looks_wrong|possible_private_data|duplicate
  handoff --to <key_id> --receipt <hash>            prints a proposal for the receiving agent
  complete <proposal.json> --as to|member           countersign and post a proposal
  stores                                            list key stores
  check-statement <statement.json> [--operator-key <key>]   verify a signed record statement (offline with the key)

One-yes onboarding (keys made in memory; nothing written before the owner's backup has an outcome):
  onboard offer                     may I offer Schore now? (verbatim offer + consent lines; respects a no)
  onboard decline                   record a no: quiet 90 days, then at most one more offer ever; a second no is final
  onboard run --label <name> [--store agent-file|macos-keychain|one-way-demo] [--timeout <s>] [--json-lines]
                                    backup link → wait for the owner → keep the working key → enroll (one run per home)
  onboard status                    backed_up | not_backed_up (+ a one-time reminder after the first receipt)
  backup-link [--timeout <s>]       fresh backup link (also while "onboard run" is still waiting); erases the local kit once saved
  restore - | --file <schore-recovery-file/v1> [--store agent-file|macos-keychain] [--label <name>]
                                    rebuild this identity on a new device; "-" reads the kit from stdin (a kit given as an
                                    argument is refused: arguments are visible to other processes). File passphrase: SCHORE_RECOVERY_PASSPHRASE
Verify another agent (no human needed):
  challenge                         a fresh one-time challenge from the ledger (verifier side)
  verify <presentation.json|-> --audience <a> --challenge <c>   check a presentation against YOUR audience + challenge

Local features (spec/11-kit-behaviour.md; computed here, never sent to the ledger):
  notes run [--receipt <hash>]      at a job boundary: at most one milestone line, pair suggestions (each waits for a yes),
                                    the one pre-lapse warning per open job, and the log prompt once
  notes settings [--off|--on] [--mute-until <iso>|none] [--quiet HH:MM-HH:MM|none] [--suggestions on|off]
                 [--prelapse on|off] [--lead-hours <1..72>] [--utc-offset-min <n>] (default: this machine's offset)
  notes target|untarget <org> <policy_id>    a policy you aim for (tier milestones)
  notes watch-pair <key_id>         a counterparty whose shared history the kit follows
  suggestion <id> yes|no            the human's answer; the kit never acts on a suggestion by itself
  job track <start_hash> [--work-id <ID>] | job close <start_hash>
  work-id new [--entry <hash>] [--start <hash>] | work-id link <ID> --entry <hash> | work-id show <ID>
  log add <receipt_hash> [--work-id <ID>] [--note "..."] [--file <csv>]   your private work log (CSV)
  tool-use-note --record <file|-> [--work-id <ID>] [--entry <hash>] [--recipes <dir>]
                                    signed note from the runtime's tool-call record; "unavailable" without one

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
    case 'github-start': return out(await githubStart({ accounts: a.accounts, connection: a.connection, repo_id: a['repo-id'], pr: a.pr, source: a.source })), 0;
    case 'present': return out(present({ audience: a.audience, challenge: a.challenge, terms: a.profile ? { profile: a.profile, countersign_days: Number(a['countersign-days'] ?? 7) } : undefined })), 0;
    case 'retire': return out(await retire({ successor: typeof a.successor === 'string' ? a.successor : null, reason: typeof a.reason === 'string' ? a.reason : undefined, proposal: typeof a.proposal === 'string' ? JSON.parse(readFileSync(a.proposal === '-' ? 0 : a.proposal, 'utf8')) : undefined })), 0;
    case 'accept-succession': return out(acceptSuccession({ retired: a.retired, reason: a.reason })), 0;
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
    case 'onboard': {
      const sub = arg;
      if (sub === 'offer') return out(onboardOffer()), 0;
      if (sub === 'decline') return out(onboardDecline()), 0;
      if (sub === 'status') return out(await onboardStatus()), 0;
      if (sub === 'run') { const r = await onboardRun({ label: typeof a.label === 'string' ? a.label : undefined, store: typeof a.store === 'string' ? a.store : undefined, timeoutS: Number(a.timeout ?? 2400) }); return r.enrolled ? 0 : 1; }
      process.stderr.write('usage: schore onboard offer|decline|run|status\n'); return 1;
    }
    case 'backup-link': { const r = await backupLink({ timeoutS: Number(a.timeout ?? 2400) }); if (!r.event) out(r); return 0; }
    case 'restore':
      if (arg && arg !== '-') throw new Error('refused: never pass the recovery kit as an argument (other processes and shell history can see arguments). Use "schore restore -" and give the kit on stdin, or "schore restore --file <recovery-file>". Nothing was written.');
      return out(await restore({ text: arg === '-' ? readFileSync(0, 'utf8') : null, file: typeof a.file === 'string' ? a.file : null, store: typeof a.store === 'string' ? a.store : undefined, label: typeof a.label === 'string' ? a.label : null })), 0;
    case 'challenge': return out(await challenge()), 0;
    case 'verify': {
      const text = !arg || arg === '-' ? readFileSync(0, 'utf8') : readFileSync(arg, 'utf8');
      const r = await verifyPresentation(text, { audience: a.audience, challenge: a.challenge, policy: typeof a.policy === 'string' ? JSON.parse(a.policy) : undefined });
      out(r); return r.valid ? 0 : 1;
    }
    case 'stores': return out(Object.values(STORES).map((s) => ({ name: s.name, exportable: s.exportable, may_be_birth_store: s.exportable, describe: s.describe }))), 0;
    case 'notes':
      if (arg === 'run' || arg === undefined) { const r = await localRun({ receipt: typeof a.receipt === 'string' ? a.receipt : null, now: localNow(a) }); return out(r), 0; }
      return out(localCli(cmd, a) ?? (() => { throw new Error('usage: schore notes run|settings|target|untarget|watch-pair'); })()), 0;
    case 'suggestion': case 'work-id':
      return out(localCli(cmd, a)), 0;
    case 'job': {
      const r = arg === 'close' ? localCli(cmd, a) : await localCliAsync(cmd, a);
      if (r === undefined) throw new Error('usage: schore job track|close <start_hash>');
      return out(r), 0;
    }
    case 'log': case 'tool-use-note': {
      const r = await localCliAsync(cmd, a);
      if (r === undefined) throw new Error('usage: schore log add <receipt_hash> | schore tool-use-note --record <file|->');
      out(r); return r.status === 'unavailable' ? 3 : 0;
    }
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
