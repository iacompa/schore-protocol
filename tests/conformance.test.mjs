// The conformance runner (tools/conformance/run.mjs, spec/08-conformance.md): it passes
// this repository's reference implementations and fails deliberately broken stand-ins
// (tests/fixtures/conformance/), with the exit codes its README promises.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { runConformance } from '../tools/conformance/run.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FX = 'tests/fixtures/conformance/';
const REF_VECTORS = 'node tools/conformance/adapters/vectors.mjs';
const REF_VERIFIER = 'node tools/recompute/recompute.mjs --verify-only';
const REF_SCORER = 'node tools/conformance/adapters/scorer.mjs';

function runner(args) {
  const r = spawnSync(process.execPath, [join(ROOT, 'tools/conformance/run.mjs'), ...args], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
  return { code: r.status, out: r.stdout, err: r.stderr, lines: r.stdout.trim().split('\n') };
}
const fails = (lines) => lines.filter((l) => l.startsWith('FAIL'));

test('given commands: the reference Verifier (vectors + exports) and Scorer pass, exit 0', () => {
  const r = runner(['--vectors', REF_VECTORS, '--verifier', REF_VERIFIER, '--scorer', REF_SCORER]);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.lines.at(-1), /^RESULT: PASS · classes verifier, scorer · text v1\.0-draft · 12 passed, 0 failed, 0 skipped$/);
  assert.ok(r.lines.some((l) => /^PASS  scorer +given command: 83\/83 compared values match/.test(l)));
  console.log(`[evidence] ${r.lines.at(-1)}`);
});

test('broken Verifier: checks hashes but not signatures or checkpoints → FAIL on exactly those cases, exit 1', () => {
  const r = runner(['--vectors', REF_VECTORS, '--verifier', `node ${FX}hash-only-verifier.mjs`]);
  assert.equal(r.code, 1);
  assert.deepEqual(fails(r.lines).map((l) => l.replace(/^FAIL +verifier +given command: /, '').replace(/ +\(exit 0\)$/, '')), [
    'refuses receipt outcome edited, chain re-hashed (signature no longer verifies)',
    'refuses entry 400 deleted, renumbered and re-hashed (checkpoints disagree)',
    'refuses countersign signed under the wrong role, re-hashed',
    'refuses receipt validly signed by an unregistered key, re-hashed',
  ]);
  assert.match(r.lines.at(-1), /^RESULT: FAIL/);
});

test('broken Verifier: canonical JSON without sorted keys → FAIL on the vectors, exit 1', () => {
  const r = runner(['--vectors', `node ${FX}unsorted-vectors.mjs`, '--verifier', REF_VERIFIER]);
  assert.equal(r.code, 1);
  assert.equal(fails(r.lines).length, 1);
  assert.match(fails(r.lines)[0], /vectors .*items\[0\]\.canonical/);
});

test('broken Scorers: off by one, and one that echoes the expected file → FAIL, exit 1', () => {
  const off = runner(['--scorer', `node ${FX}off-by-one-scorer.mjs`]);
  assert.equal(off.code, 1);
  assert.match(fails(off.lines)[0], /82\/83 compared values match.*sample-booking\/booking\.completion_pct: expected 85, got 86/);
  const echo = runner(['--scorer', `node ${FX}echo-expected-scorer.mjs`]);
  assert.equal(echo.code, 1);
  assert.ok(echo.lines.some((l) => /^PASS .*83\/83 compared values match/.test(l)), 'the echo matches the file');
  assert.match(fails(echo.lines)[0], /figures move when as_of moves/, 'but the as_of control catches it');
});

test('a Verifier claim needs both contracts; bad options are usage errors (exit 2)', () => {
  const half = runner(['--verifier', REF_VERIFIER]);
  assert.equal(half.code, 1);
  assert.match(fails(half.lines)[0], /needs both --vectors and --verifier/);
  assert.equal(runner(['--class', 'judge']).code, 2);
  assert.equal(runner(['--verifer', 'x']).code, 2);
  assert.equal(runner(['--help']).code, 0);
});

test('reference mode, classes Key-file reader, Ledger and Witness: PASS', async () => {
  const lines = [];
  const r = await runConformance({ classes: ['key-file', 'ledger', 'witness'], log: (s) => lines.push(s) });
  const skippedLedger = !process.features.typescript;
  assert.equal(r.ok, true, lines.join('\n'));
  assert.equal(r.results.filter((x) => x.status === 'FAIL').length, 0);
  if (!skippedLedger) assert.ok(lines.some((l) => /^PASS +ledger +js reference core: refuses 7\/7 tampered exports/.test(l)));
  console.log(`[evidence] ${lines.at(-1)}`);
});

const py = spawnSync('python3', ['--version']).status === 0;
test('the Python adapters satisfy the same contracts (python3 reference/python)', { skip: !py && 'python3 not available', timeout: 300000 }, () => {
  const r = runner(['--vectors', 'python3 tools/conformance/adapters/vectors.py', '--verifier', REF_VERIFIER, '--scorer', 'python3 tools/conformance/adapters/scorer.py']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.lines.at(-1), /^RESULT: PASS .* 12 passed, 0 failed/);
});

test('COMPATIBLE.md and the runner README state the numbers the runner uses', async () => {
  const { readFileSync } = await import('node:fs');
  const R = await import('../tools/conformance/run.mjs');
  const read = (p) => readFileSync(join(ROOT, p), 'utf8');
  const X = JSON.parse(read('vectors/sample-ledger-expected.json'));
  const V = JSON.parse(read('vectors/test-vectors.json'));
  const compared = R.compareScores(X, {}).compared;
  const rest = R.expectedValueCount(X) - compared;
  const cases = R.exportCases(read('vectors/sample-ledger.ndjson'), V);
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
  for (const doc of ['COMPATIBLE.md', 'tools/conformance/README.md']) {
    const t = read(doc).replace(/\s+/g, ' ');
    assert.ok(t.includes(`${compared} values`), `${doc}: ${compared} values`);
    assert.ok(t.includes(rest.toLocaleString('en-US')), `${doc}: ${rest} further values`);
    assert.ok(t.includes(`${words[cases.filter((c) => !c.accept).length]} `), `${doc}: count of refused exports`);
  }
  assert.ok(read('COMPATIBLE.md').includes(`nine exports`) && cases.length === 9);
  assert.ok(read('COMPATIBLE.md').includes(`text ${R.textVersion()}`));
});
