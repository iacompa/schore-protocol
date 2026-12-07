// kit/README.md, section "Try it on your machine, against a stub ledger": every block runs
// exactly as written. The first block (the stub ledger) runs in the background, as in a
// second terminal; the shell blocks after it run in order in one shell; the Python library
// example runs from kit/python/ after the one-line receipt step the README gives for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const md = readFileSync(join(ROOT, 'kit/README.md'), 'utf8');
const section = md.slice(md.indexOf('### Try it on your machine'), md.indexOf('### On a real ledger'));
const blocks = (lang) => [...section.matchAll(new RegExp('```' + lang + '\\n([\\s\\S]*?)```', 'g'))].map((m) => m[1]);
const py = spawnSync('python3', ['--version']).status === 0;

test('kit/README.md cold start: every command runs as written against the stub ledger it starts', { skip: !py && 'python3 not available', timeout: 300000 }, async () => {
  const sh = blocks('sh');
  const [python] = blocks('python');
  assert.ok(sh.length >= 4 && python, 'the section has the server block, the setup block, the JS and the Python blocks, and the library example');
  assert.ok(!/<[a-z_]+>/.test(section.replace(/```python[\s\S]*?```/, '')), 'no <placeholder> in the commands');
  const libStep = /`(export RECEIPT=\$\(node tools\/stub-ledger\/stub\.mjs file-receipt\))`/.exec(section)?.[1];
  assert.ok(libStep, 'the step before the library example is written out');

  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('SCHORE_')) delete env[k];
  const server = spawn('sh', ['-c', `exec ${sh[0].split('\n').filter((l) => l && !l.startsWith('#')).join('\n')}`], { cwd: ROOT, env });
  try {
    const base = await new Promise((ok, fail) => {
      let out = '', err = '';
      server.stdout.on('data', (d) => { out += d; if (out.includes('\n')) ok(out.trim()); });
      server.stderr.on('data', (d) => (err += d));
      server.on('exit', (code) => fail(new Error(`stub ledger exited ${code}: ${err}`)));
    });
    assert.equal(base, 'http://127.0.0.1:3187');
    const script = ['set -eu', ...sh.slice(1), libStep, `cd kit/python && python3 - <<'PY'\n${python}PY`].join('\n');
    const r = await new Promise((ok) => {
      const p = spawn('bash', ['-c', script], { cwd: ROOT, env });
      let out = '', err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.on('close', (code) => ok({ code, out, err }));
    });
    assert.equal(r.code, 0, r.out + r.err);
    const count = (re) => (r.out.match(re) ?? []).length;
    assert.equal(count(/"kind":\s*"identity_enrolled"/g), 1, 'enrolled once');
    assert.equal(count(/"kind":\s*"countersign"/g), 2, 'two countersigns by hand, JS and Python');
    assert.equal(count(/"countersigned":\s*true/g), 3, 'three automatic countersigns: JS kit, quickstart, Python kit');
    assert.match(r.out, /score 4\.2 over 363 verified jobs/, 'the quickstart example checked the tool');
    assert.match(r.out, /\{'countersigned': True, 'entry_hash': '[0-9a-f]{64}', 'seq': \d+\}/, 'the Python library example countersigned');
    console.log(`[evidence] ${sh.length} shell blocks and the Python example ran as written: exit 0`);
  } finally {
    server.kill('SIGTERM');
  }
});
