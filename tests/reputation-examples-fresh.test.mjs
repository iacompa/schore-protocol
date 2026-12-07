// SAMPLE examples in spec/examples/reputation must be exactly what the generator writes today
// (drift row 71, owner decision 2026-12-07): a stale example is one a reader cannot reproduce.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { examples } from '../vectors/generate-sample-ledger-v2.mjs';

const DIR = new URL('../spec/examples/reputation/', import.meta.url);
const { valid, invalid } = examples();

for (const [sub, made] of [['valid', valid], ['invalid', invalid]]) {
  test(`spec/examples/reputation/${sub}: every file equals the generator output, and the sets match`, () => {
    const onDisk = readdirSync(new URL(`${sub}/`, DIR)).filter((f) => f.endsWith('.json')).sort();
    assert.deepEqual(onDisk, Object.keys(made).sort());
    const stale = onDisk.filter((f) => readFileSync(new URL(`${sub}/${f}`, DIR), 'utf8') !== JSON.stringify(made[f], null, 2) + '\n');
    assert.deepEqual(stale, [], `stale; regenerate with: node vectors/generate-sample-ledger-v2.mjs --examples spec/examples/reputation`);
  });
}

test('the folder stays labelled SAMPLE DATA', () => {
  assert.match(readFileSync(new URL('README.md', DIR), 'utf8'), /^# .*SAMPLE DATA/m);
});
