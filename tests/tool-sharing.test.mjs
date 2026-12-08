// spec 02 §5.1 item 3 as amended (owner decision 2026-12-08, drift row 104): a self-serve maker may register a tool id
// that operator-path sources already report on, and joins them; from then on no new source may report on it.
// vectors/tool-sharing.json is a SAMPLE chain with that join, followed by three candidate entries every
// implementation MUST refuse. Checks: the generator rebuilds it byte for byte; every entry passes the schema; the JS
// core and the recompute tool accept the chain and refuse each candidate with the core's words; the Python
// verifier runs in reference/python/test_tool_sharing.py. Negative control: the join is one the old rule refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from '../tools/schema/validate.mjs';
import * as rc from '../tools/recompute/recompute.mjs';

const ts = !!process.features.typescript;
const skip = !ts && 'this Node does not run .ts files (needs 22.18+ or 23.6+)';
const H = ts ? await import('../reference/js/replay.mjs') : null;
const core = ts ? await H.loadCore() : null;
const G = ts ? await import('../vectors/generate-tool-sharing.mjs') : null;
const TEXT = readFileSync(new URL('../vectors/tool-sharing.json', import.meta.url), 'utf8');
const X = JSON.parse(TEXT);

test('the generator rebuilds vectors/tool-sharing.json byte for byte', { skip }, () => {
  assert.equal(JSON.stringify(G.build(), null, 1) + '\n', TEXT);
});

test('every entry and candidate passes entry.schema.json', () => {
  for (const e of [...X.entries, ...X.refused.map((c) => c.entry), ...X.pair.entries]) assert.deepEqual(validate('entry.schema.json', e), [], `seq ${e.seq}`);
});

test('the chain: two operator sources (one version 1), a legacy operator source holding a domain, then the self-serve maker joins the first two; all three report on the tool', () => {
  const regs = X.entries.filter((e) => e.kind === 'source_registered').map((e) => [e.body.source_id, e.body.qualification?.path ?? 'v1']);
  assert.deepEqual(regs, [['sample-operator-a', 'operator'], ['sample-operator-b', 'v1'], ['sample-legacy', 'operator'], ['sample-maker', 'self_serve']]);
  assert.deepEqual(X.expected.sources, ['sample-operator-a', 'sample-operator-b', 'sample-maker']);
  const reporters = X.entries.filter((e) => e.kind === 'receipt').map((e) => e.body.source_id);
  assert.deepEqual(reporters, ['sample-operator-a', 'sample-operator-b', 'sample-maker']);
  assert.deepEqual(X.refused.map((c) => [c.name, c.refusal]), [
    ['new-operator-source', 'tool sample-maker-tool belongs to the self-serve source sample-maker; no other source may report on it'],
    ['second-tool-owned', 'tool sample-maker-second belongs to the self-serve source sample-maker; no other source may report on it'],
    ['second-self-serve', 'domain sample-maker.example already has a self-serve source'],
    ['legacy-domain', 'domain sample-legacy.example already has a self-serve source'],
    ['other-self-serve', 'tool sample-maker-tool belongs to the self-serve source sample-maker; no other source may report on it'],
    ['duplicate-source-id', 'source sample-maker already registered'],
    ['reused-key', 'source key already in use'],
  ]);
  // Every candidate takes the same next slot.
  assert.equal(new Set(X.refused.map((c) => `${c.entry.seq} ${c.entry.recorded_at} ${c.entry.prev_hash}`)).size, 1);
});

test('NEGATIVE control: the join is one the old rule refused (its tool id was already reported by another source)', () => {
  const i = X.entries.findIndex((e) => e.kind === 'source_registered' && e.body.qualification?.path === 'self_serve');
  const before = new Set(X.entries.slice(0, i).filter((e) => e.kind === 'source_registered').flatMap((e) => e.body.tools.map((t) => t.id)));
  assert.ok(X.entries[i].body.tools.some((t) => before.has(t.id)));
});

test('the JS reference core accepts the chain and refuses each candidate with the recorded words', { skip }, () => {
  const { L, problems } = H.replay(core, X.entries);
  assert.deepEqual(problems, []);
  assert.deepEqual(L.tools.get(X.expected.tool).sources, X.expected.sources);
  for (const c of X.refused) {
    const { problems: p } = H.replay(core, [...X.entries, c.entry]);
    assert.ok(p.some((x) => x.includes(c.refusal)), `${c.name}: ${JSON.stringify(p)}`);
  }
});

test('recompute accepts the chain and refuses each candidate with the core words, from the export alone', () => {
  assert.deepEqual(rc.replay(X.entries).problems, []);
  for (const c of X.refused) {
    const { problems } = rc.replay([...X.entries, c.entry]);
    assert.ok(problems.includes(`seq ${c.entry.seq} (source_registered): ${c.refusal}`), `${c.name}: ${JSON.stringify(problems)}`);
  }
});

test('recompute: after a refused registration, a source naming its new tool is accepted (the refused one is not recorded)', () => {
  const { problems } = rc.replay([...X.entries, ...X.pair.entries]);
  assert.deepEqual(problems, [`seq ${X.pair.entries[0].seq} (source_registered): ${X.pair.refusal}`]);
});

test('recompute: a duplicate source_id does not erase the maker; a new source naming its tool is still refused after it', () => {
  // Chain E of the row-104 review: the duplicate, then the new operator source, each refused with the core's words.
  const dup = X.refused.find((c) => c.name === 'duplicate-source-id').entry;
  const next = X.refused.find((c) => c.name === 'new-operator-source').entry;
  const env = { seq: dup.seq + 1, kind: next.kind, recorded_at: next.recorded_at, body: next.body, signatures: next.signatures };
  const { problems } = rc.replay([...X.entries, dup, { ...env, prev_hash: dup.entry_hash, entry_hash: rc.entryHashOf(dup.entry_hash, env) }]);
  assert.ok(problems.includes(`seq ${dup.seq} (source_registered): source sample-maker already registered`), JSON.stringify(problems));
  assert.ok(problems.some((p) => p.startsWith(`seq ${dup.seq + 1} (source_registered): tool sample-maker-tool belongs to the self-serve source sample-maker`)), JSON.stringify(problems));
});
