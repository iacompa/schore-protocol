#!/usr/bin/env node
// Repository hygiene scan. Fails on: private key material, an unencrypted Ed25519 PKCS8
// key, an email address, a hosting-provider hostname (internal infrastructure does not
// belong in a public standard), the phrase "credit score" (the record is an Agent Track
// Record), and the word "sponsor" in machine-facing files (schemas, kit, reference, vectors):
// sponsored slots are web-page ads only (spec 07 §1 item 2a). Lines that negate it
// ("never", "not", "no") or carry "scan-allow" are skipped.
//   node tools/scan/scan-secrets.mjs [dir] [--names]
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const SKIP_DIRS = new Set(['node_modules', '.next', '.dev-keys', '.git', 'tmp', '.claude']);
const SKIP_FILES = /(^|\/)(package-lock\.json|tsconfig\.tsbuildinfo|scan-secrets\.mjs)$|\.(png|jpg|jpeg|gif|ico|woff2?|ttf)$/i;
const RULES = [
  { name: 'private key block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'unencrypted Ed25519 PKCS8', re: /MC4CAQAwBQYDK2VwBCIEI/ },
  { name: 'seed phrase marker', re: /\b(mnemonic|seed phrase)\s*[:=]\s*["'][a-z]+( [a-z]+){11,}/i },
  { name: 'email address', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9.-]*[A-Za-z]{2,}/ },
  { name: 'hosting-provider hostname', re: /\b[\w.-]+\.(neon\.tech|supabase\.co|vercel\.app|amazonaws\.com|r2\.cloudflarestorage\.com|fly\.dev|herokuapp\.com)\b/i },
  { name: '"credit score" wording', re: /credit score/i, negatable: true },
  { name: '"sponsor" wording in machine-read code', re: /sponsor/i, negatable: true, paths: /^(schemas|kit|reference|vectors)\// },
  // Report-only: earlier working names of the project. Leftovers are listed for review, not failed.
  { name: 'old product name (report only)', re: /Agent Ledger|agent-ledger|agentledger/i, reportOnly: true },
];

function files(root) {
  try {
    return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean).filter((f) => !f.split('/').some((p) => SKIP_DIRS.has(p)));
  } catch {
    const out = [];
    const walk = (d) => { for (const f of readdirSync(d)) { if (SKIP_DIRS.has(f)) continue; const p = join(d, f); statSync(p).isDirectory() ? walk(p) : out.push(relative(root, p)); } };
    walk(root);
    return out;
  }
}

export function scan(root = process.cwd()) {
  const findings = [], notes = [];
  let scanned = 0;
  for (const f of files(root)) {
    if (SKIP_FILES.test(f)) continue;
    let text;
    try { text = readFileSync(join(root, f), 'utf8'); } catch { continue; }
    scanned++;
    text.split('\n').forEach((line, i) => {
      if (line.includes('scan-allow')) return;
      for (const r of RULES) {
        if (!r.re.test(line)) continue;
        if (r.paths && !r.paths.test(f)) continue;
        if (r.negatable && /\b(never|not|no|nothing|cannot)\b/i.test(line)) continue;
        (r.reportOnly ? notes : findings).push({ file: f, line: i + 1, rule: r.name, text: line.trim().slice(0, 120) });
      }
    });
  }
  return { scanned, findings, notes };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = scan(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : process.cwd());
  for (const f of r.findings) console.log(`✗ ${f.file}:${f.line} [${f.rule}] ${f.text}`);
  if (process.argv.includes('--names')) for (const f of r.notes) console.log(`· ${f.file}:${f.line} [${f.rule}] ${f.text}`);
  console.log(`scanned ${r.scanned} files: ${r.findings.length} finding(s); ${r.notes.length} old-name mention(s) (report only${process.argv.includes('--names') ? '' : '; list with --names'})`);
  process.exit(r.findings.length ? 1 : 0);
}
