// A receipt's private `errors` may be null = "not reported" by the source system (DRAFT, owner decision
// 2026-12-07; spec 02 §8), never an invented zero. Private context is never exported, and no published
// figure reads it, so this changes no output. Checks: the private JSON schema and the reference core accept
// null and real counts alike. Negative controls: a missing `errors`, a partial or extra-keyed object, a
// negative or fractional count, and a string are still refused by both.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validate } from '../tools/schema/validate.mjs';

const ts = !!process.features.typescript;
const skip = !ts && 'this Node does not run .ts files (needs 22.18+ or 23.6+)';
const core = ts ? await (await import('../reference/js/replay.mjs')).loadCore() : null;
const base = { workspace: 'ws_sample_0001', reviews_enabled: true };
const good = [{ ...base, errors: null }, { ...base, errors: { count: 2, recoverable: 1 } }, { ...base, errors: { count: 0, recoverable: 0 } }];
const bad = [
  base,
  { ...base, errors: { count: 1 } },
  { ...base, errors: { count: 1, recoverable: 0, extra: 1 } },
  { ...base, errors: { count: -1, recoverable: 0 } },
  { ...base, errors: { count: 1.5, recoverable: 0 } },
  { ...base, errors: 'none' },
  { ...base, errors: 0 },
];

test('the private receipt schema accepts errors null and real counts', () => {
  for (const p of good) assert.deepEqual(validate('private/receipt.schema.json', p), [], JSON.stringify(p.errors));
});

test('the reference core accepts errors null and real counts', { skip }, () => {
  for (const p of good) assert.equal(core.schema.PRIVATE.receipt(p, 'private'), null, JSON.stringify(p.errors));
});

test('NEGATIVE: both still refuse a missing, malformed or invented-looking errors', { skip }, () => {
  for (const p of bad) {
    assert.notDeepEqual(validate('private/receipt.schema.json', p), [], 'schema: ' + JSON.stringify(p.errors));
    assert.notEqual(core.schema.PRIVATE.receipt(p, 'private'), null, 'core: ' + JSON.stringify(p.errors));
  }
});
