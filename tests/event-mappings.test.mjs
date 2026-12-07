// examples/event-mappings (SAMPLE DATA): every sample receipt body is schema-valid, no
// dropped event value reaches a receipt, and the sample profile is not a published one,
// so a ledger refuses these receipts (spec 02 §3.4). The README says so; this holds it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { validate } from '../tools/schema/validate.mjs';

const DIR = new URL('../examples/event-mappings/', import.meta.url);
const files = readdirSync(DIR).filter((f) => f.endsWith('.json'));
const load = (f) => JSON.parse(readFileSync(new URL(f, DIR), 'utf8'));
const at = (o, path) => path.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);

test('six mapping files, each labelled SAMPLE, each sample body valid against schemas/body/receipt.schema.json', () => {
  assert.equal(files.length, 6);
  let n = 0;
  for (const f of files) {
    const m = load(f);
    assert.match(m.about, /^SAMPLE DATA\./, f);
    for (const s of m.samples) { assert.deepEqual(validate('body/receipt.schema.json', s.receipt_body), [], f); n++; }
  }
  console.log(`[evidence] ${n} sample receipt bodies in ${files.length} files: schema-valid`);
});

test('every dropped field is in the sample event, and no dropped value reaches the receipt', () => {
  for (const f of files) {
    const m = load(f);
    const paths = Object.keys(m.fields_dropped).flatMap((k) => k.split(', '));
    for (const s of m.samples) {
      for (const p of paths) {
        const v = at(s.event, p);
        // A field under an object the event sets to null (merged_by of an unmerged pull request) is absent by design.
        const nulled = p.split('.').some((_, i, a) => at(s.event, a.slice(0, i + 1).join('.')) === null);
        const leaves = (x) => (x && typeof x === 'object' ? Object.values(x).flatMap(leaves) : [x]);
        const wholeObject = v && typeof v === 'object' && leaves(v).every((x) => x === 'SAMPLE-DROPPED');
        assert.ok(v === 'SAMPLE-DROPPED' || wholeObject || nulled, `${f}: dropped field ${p} missing from the sample event`);
      }
      assert.ok(!JSON.stringify(s.receipt_body).includes('SAMPLE-DROPPED'), `${f}: a dropped value reached the receipt`);
    }
  }
});

test('negative control: the schema refuses a receipt that carries event content', () => {
  const b = { ...load(files[0]).samples[0].receipt_body, commit_message: 'SAMPLE-DROPPED' };
  assert.ok(validate('body/receipt.schema.json', b).length > 0);
});

test('no v1 job type fits: the sample profile is unpublished, and "other" has no profile', { skip: !process.features.typescript && 'needs Node that runs .ts' }, async () => {
  const { PROFILES, profileFor } = await import('../reference/js/core/profiles.ts');
  for (const f of files) for (const s of load(f).samples) {
    assert.equal(s.receipt_body.job_type, 'other');
    assert.equal(PROFILES[s.receipt_body.terms.profile], undefined, `${f}: ${s.receipt_body.terms.profile} must not be published`);
  }
  assert.equal(profileFor('other'), null);
});
