// Kit local features (spec 11): the JS kit and the Python kit reproduce the shared vectors,
// the spec states the exact thresholds the kits use, and a tool-use note is never built
// without a tool-call record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as K from '../kit/schore-local.mjs';
import { verify, signingMessage } from '../kit/schore.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const V = JSON.parse(readFileSync(join(ROOT, 'kit/vectors/local-v1.json'), 'utf8'));
const py = spawnSync('python3', ['--version']).status === 0;

test('spec 11 carries thresholds v1 exactly as the kits use them', () => {
  const text = readFileSync(join(ROOT, 'spec/11-kit-behaviour.md'), 'utf8');
  const block = /```json kit-thresholds-v1\n([\s\S]*?)```/.exec(text);
  assert.ok(block, 'the thresholds block exists');
  assert.deepEqual(JSON.parse(block[1]), JSON.parse(JSON.stringify(K.KIT_THRESHOLDS)));
  assert.deepEqual(V.thresholds, JSON.parse(JSON.stringify(K.KIT_THRESHOLDS)));
  // Negative control: a changed number is a mismatch.
  const changed = JSON.parse(block[1]); changed.prelapse.max_lead_hours = 96;
  assert.notDeepEqual(changed, JSON.parse(JSON.stringify(K.KIT_THRESHOLDS)));
});

test('the JS kit reproduces every shared vector step', () => {
  let n = 0;
  for (const sc of V.milestones) {
    let st = null;
    for (const s of sc.steps) { const o = K.milestoneStep(st, s.snapshot, { settings: s.settings, now: new Date(s.now) }); st = o.state; assert.equal(o.note, s.expect_note, `${sc.name} @ ${s.now}`); if (o.note) assert.ok(!o.note.includes('\n')); n++; }
  }
  for (const sc of V.suggestions) {
    let st = null;
    for (const s of sc.steps) {
      if (s.answer_before) st = K.answerSuggestion(st, ...s.answer_before);
      const o = K.suggestionStep(st, sc.pair, s.pair, { policyGaps: s.gaps ?? null, policyRef: s.ref ?? null, settings: s.settings, now: new Date(s.now) }); st = o.state;
      assert.equal(o.suggestion?.kind ?? null, s.expect_kind, sc.name); assert.equal(o.suggestion?.text ?? null, s.expect_text, sc.name); n++;
    }
  }
  for (const sc of V.prelapse) {
    let st = K.trackJob(null, sc.start);
    for (const s of sc.steps) { const o = K.prelapseStep(st, { now: new Date(s.now), settings: s.settings }); st = o.state; assert.deepEqual(o.warnings.map((w) => w.text), s.expect_texts, sc.name); n++; }
  }
  for (const [raw, want] of V.work_ids.valid) assert.equal(K.parseWorkId(raw), want);
  for (const raw of V.work_ids.invalid) assert.equal(K.parseWorkId(raw), null);
  for (const x of V.work_ids.from_bytes) assert.equal(K.newWorkId(new Set(), () => Buffer.from(x.bytes)), x.expect);
  for (const x of V.snapshots) assert.deepEqual(x.kind === 'agent' ? K.agentSnapshot(x.read, x.opts) : x.kind === 'org' ? K.orgSnapshot(x.read, x.opts) : K.pairFacts(x.read), x.expect);
  console.log(`[evidence] JS kit: ${n} vector steps hold`);
  assert.ok(n >= 80);
});

test('the Python kit reproduces every shared vector step', { skip: !py && 'python3 not available' }, () => {
  const r = spawnSync('python3', [join(ROOT, 'kit/python/test_schore_local.py')], { encoding: 'utf8' });
  console.log(`[evidence] python: ${r.stdout.trim().split('\n').pop()}`);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('tool-use note: unavailable without a tool-call record; signed and verifiable with one', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'jwk' }).x;
  const sign = (kind, body) => edSign(null, signingMessage(kind, body), privateKey).toString('base64url');
  for (const rec of [null, undefined, { format: 'schore-tool-calls/v0', runtime: { software: 'x' }, calls: [{ tool: 'a' }] }, { format: 'schore-tool-calls/v1', runtime: { software: 'x' }, calls: [] }])
    assert.equal(K.buildToolUseNote(rec, { agent: 'sc1aaaaaaaaaaaaaaaaaaaaaaaaaa', publicKey: pub, sign }).status, 'unavailable');
  const r = K.buildToolUseNote({ format: 'schore-tool-calls/v1', runtime: { software: 'sample-runtime', version: null }, calls: [{ tool: 'sample-booking', duration_ms: 900, tokens: null }] },
    { agent: 'sc1aaaaaaaaaaaaaaaaaaaaaaaaaa', publicKey: pub, sign, at: new Date('2026-12-07T00:00:00Z') });
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.note.body.tools, [{ name: 'sample-booking', recipe: 'unlisted', calls: 1, duration_sec: 1, tokens: null }]);
  assert.ok(verify(pub, 'tool_use_note', r.note.body, r.note.signature.sig));
  assert.ok(!verify(pub, 'tool_use_note', { ...r.note.body, at: '2026-12-08T00:00:00Z' }, r.note.signature.sig));
});
