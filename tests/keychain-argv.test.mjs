// The macOS keychain store must never put key material on a command line: arguments are
// readable by every process on the machine. A stand-in `security` records what it gets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, platform } from 'node:os';
import { execFileSync } from 'node:child_process';

test('macos-keychain store passes the key on stdin, never in argv', { skip: platform() !== 'darwin' && 'macOS only' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'kc-'));
  const log = join(dir, 'log');
  writeFileSync(join(dir, 'security'), '#!/bin/sh\nprintf "ARGV: %s\\n" "$*" >> "$KC_LOG"\nprintf "STDIN: " >> "$KC_LOG"; cat >> "$KC_LOG"\n');
  chmodSync(join(dir, 'security'), 0o755);
  const secret = Buffer.from('argv-probe-secret-bytes').toString('base64');
  const probe = `const k = await import(${JSON.stringify(new URL('../kit/schore.mjs', import.meta.url).href)}); k.STORES['macos-keychain'].put('working', Buffer.from(${JSON.stringify(secret)}, 'base64'), { key_id: 'sc1probe' });`;
  execFileSync(process.execPath, ['--input-type=module', '-e', probe], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, KC_LOG: log } });
  const lines = readFileSync(log, 'utf8').split('\n');
  const argv = lines.filter((l) => l.startsWith('ARGV:'));
  assert.deepEqual(argv, ['ARGV: -i']);
  assert.ok(!argv.join('\n').includes(secret));
  assert.ok(lines.find((l) => l.startsWith('STDIN:')).includes(`-w ${secret} -U`));
});
