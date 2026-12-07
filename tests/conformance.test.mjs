// The conformance runner (tools/conformance/run.mjs, spec/08-conformance.md): it passes
// this repository's reference implementations and fails deliberately broken stand-ins
// (tests/fixtures/conformance/), including an independent reviewer's lookup cheats, with
// the exit codes its README promises. Counts are derived from the files, never typed in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import * as R from '../tools/conformance/run.mjs';
import { freshLedger, freshVectors } from '../tools/conformance/fresh.mjs';
import * as rc from '../tools/recompute/recompute.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FX = 'tests/fixtures/conformance/';
const REF_VECTORS = 'node tools/conformance/adapters/vectors.mjs';
const REF_VERIFIER = 'node tools/recompute/recompute.mjs --verify-only';
const REF_SCORER = 'node tools/conformance/adapters/scorer.mjs';
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const X = JSON.parse(read('vectors/sample-ledger-expected.json'));
const V = JSON.parse(read('vectors/test-vectors.json'));
// Checks per given Verifier: 2 vector sets, then every export case; per given Scorer: 3 runs.
const EXPORTS = R.exportCases(read('vectors/sample-ledger.ndjson'), V, freshLedger());
const VERIFIER_CHECKS = 2 + EXPORTS.length;
const SCORER_CHECKS = 3;

function runner(args) {
  const r = spawnSync(process.execPath, [join(ROOT, 'tools/conformance/run.mjs'), ...args], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
  return { code: r.status, out: r.stdout, err: r.stderr, lines: r.stdout.trim().split('\n') };
}
const fails = (lines) => lines.filter((l) => l.startsWith('FAIL'));

test('fresh inputs differ on every run and are valid for the reference implementations', () => {
  const a = freshLedger(), b = freshLedger();
  assert.notEqual(a[0].body.operator_key, b[0].body.operator_key);
  assert.deepEqual(rc.replay(a).problems, []);
  const v1 = freshVectors(), v2 = freshVectors();
  assert.notEqual(v1.answers.key_id, v2.answers.key_id);
  assert.notEqual(v1.answers.items[0].canonical, v2.answers.items[0].canonical);
  assert.equal(v1.answers.items.at(-1).signature_valid, false);
});

test('given commands: the reference Verifier (vectors + exports) and Scorer pass, exit 0', () => {
  const r = runner(['--vectors', REF_VECTORS, '--verifier', REF_VERIFIER, '--scorer', REF_SCORER]);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.lines.at(-1), `RESULT: PASS · classes verifier, scorer · text ${R.textVersion()} · ${VERIFIER_CHECKS + SCORER_CHECKS} passed, 0 failed, 0 skipped · Scorer: partial check, not a conformance result (COMPATIBLE.md)`);
  console.log(`[evidence] ${r.lines.at(-1)}`);
});

test('the Scorer line reports counts derived from the expected file, each leaf counted once', () => {
  const { compared, notCompared, total } = R.scorerCounts(X);
  assert.equal(compared + notCompared, total);
  // completion_range {low, high} is two leaves on both sides of the count.
  const ranges = Object.values(X.tools).flatMap((c) => c.jobs).filter((j) => j.completion_range).length + Object.values(X.agents).filter((a) => a.completion_range).length;
  assert.equal(compared, Object.values(X.tools).flatMap((c) => c.jobs).length * R.TOOL_FIELDS.length + Object.keys(X.agents).length * R.AGENT_FIELDS.length + ranges);
  const r = runner(['--scorer', REF_SCORER]);
  assert.ok(r.lines.some((l) => l.includes(`all of ${compared} compared values; ${notCompared} further values of the expected file not compared`)), r.out);
  console.log(`[evidence] Scorer partial check: ${compared} of ${total} values compared, ${notCompared} not`);
});

test('reviewer cheat: a Verifier that looks up the published inputs → FAIL, exit 1', () => {
  const r = runner(['--vectors', `node ${FX}lookup-vectors.mjs`, '--verifier', `node ${FX}lookup-verifier.mjs`]);
  assert.equal(r.code, 1, r.out);
  const f = fails(r.lines);
  assert.ok(f.some((l) => /fresh vectors made for this run.*key_id: expected/.test(l)), r.out);
  assert.ok(f.some((l) => /accepts fresh ledger made for this run/.test(l)), r.out);
});

test('reviewer cheat: a Scorer that prints the expected file only at the reference as_of → FAIL, exit 1', () => {
  const r = runner(['--scorer', `node ${FX}asof-scorer.mjs`]);
  assert.equal(r.code, 1, r.out);
  assert.ok(r.lines.some((l) => /^PASS .*against the expected file/.test(l)), 'the lookup matches the published file');
  assert.equal(fails(r.lines).filter((l) => /random as_of .* against tools\/recompute, live/.test(l)).length, 2, 'but both random as_of runs catch it');
});

test('broken Verifier: checks hashes but not signatures or checkpoints → FAIL on exactly those cases, exit 1', () => {
  const r = runner(['--vectors', REF_VECTORS, '--verifier', `node ${FX}hash-only-verifier.mjs`]);
  assert.equal(r.code, 1);
  const kinds = fails(r.lines).map((l) => l.replace(/^FAIL +verifier +given command: refuses (sample|fresh) ledger: /, '').replace(/entry \d+ deleted/, 'entry N deleted').replace(/ +\(exit 0\)$/, ''));
  assert.deepEqual([...new Set(kinds)].sort(), [
    'countersign signed under the wrong role, re-hashed',
    'entry N deleted, renumbered and re-hashed (checkpoints disagree)',
    'receipt outcome edited, chain re-hashed (signature no longer verifies)',
    'receipt validly signed by an unregistered key, re-hashed',
  ]);
  assert.equal(kinds.length, 8, 'four kinds, on the sample ledger and on the fresh one');
});

test('broken Verifier: canonical JSON without sorted keys → FAIL on the vectors, exit 1', () => {
  const r = runner(['--vectors', `node ${FX}unsorted-vectors.mjs`, '--verifier', REF_VERIFIER]);
  assert.equal(r.code, 1);
  assert.ok(fails(r.lines).length >= 1);
  assert.ok(fails(r.lines).every((l) => /vectors/.test(l) && /canonical/.test(l)), r.out);
});

test('broken Scorers: off by one, and one that echoes the expected file → FAIL, exit 1', () => {
  const off = runner(['--scorer', `node ${FX}off-by-one-scorer.mjs`]);
  assert.equal(off.code, 1);
  assert.match(fails(off.lines)[0], /sample-booking\/booking\.completion_pct: expected 85, got 86/);
  const echo = runner(['--scorer', `node ${FX}echo-expected-scorer.mjs`]);
  assert.equal(echo.code, 1);
  // The compared values of the SAMPLE ledger rarely move with as_of (decay changes a score only
  // after years), so the fresh ledger is the run that must catch an echo.
  assert.ok(fails(echo.lines).some((l) => /fresh ledger .* against tools\/recompute, live/.test(l)), echo.out);
});

test('usage: a Verifier needs both contracts; bad options and a bad --timeout exit 2', () => {
  const half = runner(['--verifier', REF_VERIFIER]);
  assert.equal(half.code, 1);
  assert.match(fails(half.lines)[0], /needs both --vectors and --verifier/);
  assert.equal(runner(['--class', 'judge']).code, 2);
  assert.equal(runner(['--verifer', 'x']).code, 2);
  for (const t of ['abc', '0', '-5', '1.5', '']) {
    const r = runner(['--timeout', t, '--scorer', REF_SCORER]);
    assert.equal(r.code, 2, `--timeout ${JSON.stringify(t)}`);
    assert.match(r.err, /--timeout needs a whole number of seconds|needs a value/);
    assert.match(r.err, /^usage:/m);
  }
  assert.equal(runner(['--help']).code, 0);
});

test('reference mode, classes Key-file reader, Ledger and Witness: PASS', async () => {
  const lines = [];
  const r = await R.runConformance({ classes: ['key-file', 'ledger', 'witness'], log: (s) => lines.push(s) });
  assert.equal(r.ok, true, lines.join('\n'));
  if (process.features.typescript) {
    assert.ok(lines.some((l) => /^PASS +ledger +js reference core: replays the fresh ledger/.test(l)));
    assert.ok(lines.some((l) => new RegExp(`^PASS +ledger +js reference core: refuses ${EXPORTS.filter((c) => !c.accept).length}/${EXPORTS.filter((c) => !c.accept).length} tampered exports`).test(l)));
  }
  console.log(`[evidence] ${lines.at(-1)}`);
});

const py = spawnSync('python3', ['--version']).status === 0;
test('the Python adapters satisfy the same contracts (python3 reference/python)', { skip: !py && 'python3 not available', timeout: 300000 }, () => {
  const r = runner(['--vectors', 'python3 tools/conformance/adapters/vectors.py', '--verifier', REF_VERIFIER, '--scorer', 'python3 tools/conformance/adapters/scorer.py']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.lines.at(-1), new RegExp(`^RESULT: PASS .* ${VERIFIER_CHECKS + SCORER_CHECKS} passed, 0 failed`));
});

test('COMPATIBLE.md and the runner README match the runner: no hard-coded Scorer counts, export counts as generated', () => {
  const tampered = EXPORTS.filter((c) => !c.accept).length;
  const accepted = EXPORTS.filter((c) => c.accept).length;
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen'];
  for (const doc of ['COMPATIBLE.md', 'tools/conformance/README.md']) {
    const t = read(doc).replace(/\s+/g, ' ');
    assert.ok(!/\d[\d,]* (compared|further) values/.test(t), `${doc}: Scorer counts come from the runner, not the text`);
    assert.ok(t.includes(`${words[accepted]} exports that must be accepted`) || t.includes(`${words[accepted]} accepted`), `${doc}: ${accepted} accepted exports`);
    assert.ok(t.includes(`${words[tampered]} `), `${doc}: ${tampered} tampered exports`);
  }
  assert.ok(read('COMPATIBLE.md').includes(`text ${R.textVersion()}`));
  assert.ok(!/Scorer \(\d+ compared values\)/.test(read('COMPATIBLE.md')), 'no "compatible" claim for a partial Scorer check');
});
