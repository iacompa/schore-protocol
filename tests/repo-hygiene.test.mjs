// The repository itself: no key material, no email addresses, no hosting hostnames,
// no "credit score" wording (tools/scan/scan-secrets.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { scan } from '../tools/scan/scan-secrets.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('hygiene scan: 0 findings', () => {
  const r = scan(ROOT);
  assert.deepEqual(r.findings, []);
  assert.ok(r.scanned > 50, `scanned only ${r.scanned} files`);
  console.log(`[evidence] scanned ${r.scanned} files: 0 findings, ${r.notes.length} report-only notes`);
});

test('negative control: the scan does fire on planted material', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const d = mkdtempSync(join(tmpdir(), 'schore-scan-'));
  writeFileSync(join(d, 'a.md'), ['-----BEGIN ' + 'PRIVATE KEY-----', 'reach us at someone' + '@' + 'example.org', 'db at x.' + 'neon.tech', 'a credit ' + 'score'].join('\n'));
  assert.equal(scan(d).findings.length, 4);
});
