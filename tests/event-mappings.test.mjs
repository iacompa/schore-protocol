// examples/event-mappings (SAMPLE DATA): every sample receipt body is schema-valid, no
// dropped event value reaches a receipt; merges use the draft code_change/v1 profile, and
// the CI-run and deployment samples use an unpublished profile, so a ledger refuses those
// (spec 02 §3.4). The README says so; this holds it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { validate } from '../tools/schema/validate.mjs';

const DIR = new URL('../examples/event-mappings/', import.meta.url);
const files = readdirSync(DIR).filter((f) => f.endsWith('.json'));
const load = (f) => JSON.parse(readFileSync(new URL(f, DIR), 'utf8'));
// Paths: dots for object keys, `[]` for every element of an array (builds[].user).
const valuesAt = (o, path) => path.split('.').reduce((xs, k) => xs.flatMap((x) => {
  const arr = k.endsWith('[]'), v = x == null ? undefined : x[arr ? k.slice(0, -2) : k];
  return arr ? (Array.isArray(v) ? v : [undefined]) : [v];
}), [o]);
const at = (o, path) => valuesAt(o, path)[0];
const leaves = (x, p = '') => Array.isArray(x) ? x.flatMap((v) => leaves(v, p + '[]'))
  : x && typeof x === 'object' ? Object.entries(x).flatMap(([k, v]) => leaves(v, p ? `${p}.${k}` : k)) : [{ path: p, value: x }];
const split = (keys) => keys.flatMap((k) => k.split(', '));
const under = (path, list) => list.some((q) => path === q || path.startsWith(q + '.') || path.startsWith(q + '['));
// Platform times come in several forms; compare them as UTC seconds.
const norm = (v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\d[T ]/.test(v) && !Number.isNaN(Date.parse(v)) ? new Date(Date.parse(v)).toISOString().replace(/\.\d{3}Z$/, 'Z') : v);

/** The whitelist of README.md: what a mapping file breaks, as a list of problems (empty if none). */
function whitelistProblems(m) {
  const used = split(Object.keys(m.fields_used)), dropped = split(Object.keys(m.fields_dropped)), sel = m.event_selectors ?? [];
  const out = [];
  for (const [i, s] of m.samples.entries()) {
    const got = new Set(leaves(s.receipt_body).map((l) => norm(l.value)).filter((v) => v !== null && typeof v !== 'boolean'));
    for (const { path, value } of leaves(s.event)) {
      // A null object (merged_by of an unmerged pull request) is covered by the dropped fields under it.
      const nulledParent = value === null && dropped.some((q) => q.startsWith(path + '.'));
      if (!under(path, [...sel, ...used, ...dropped]) && !nulledParent) out.push(`sample ${i}: event field ${path} is neither a selector, used nor dropped`);
      if (!under(path, [...sel, ...used]) && value !== null && typeof value !== 'boolean' && got.has(norm(value))) out.push(`sample ${i}: the receipt carries the value of ${path}, which is not in fields_used`);
    }
  }
  return out;
}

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
        const wholeObject = v && typeof v === 'object' && leaves(v).every((x) => x.value === 'SAMPLE-DROPPED');
        assert.ok(v === 'SAMPLE-DROPPED' || wholeObject || nulled, `${f}: dropped field ${p} missing from the sample event`);
      }
      assert.ok(!JSON.stringify(s.receipt_body).includes('SAMPLE-DROPPED'), `${f}: a dropped value reached the receipt`);
    }
  }
});

test('whitelist: every event field is a selector, used or dropped; no receipt value comes from a field outside fields_used', () => {
  let n = 0;
  for (const f of files) {
    const m = load(f);
    assert.deepEqual(whitelistProblems(m), [], f);
    n += m.samples.reduce((a, s) => a + leaves(s.event).length, 0);
  }
  const p = load('gitlab-pipeline.json');
  assert.ok(split(Object.keys(p.fields_dropped)).includes('object_attributes.variables') && split(Object.keys(p.fields_dropped)).includes('builds[].user'), 'GitLab CI variables and job users are dropped');
  console.log(`[evidence] ${n} event field values in ${files.length} files: each a selector, used or dropped; none outside fields_used reaches a receipt`);
});

test('negative controls: the whitelist check fails a mapping that breaks it', () => {
  // A receipt field taken from an event field that is not in fields_used.
  const a = load('gitlab-pipeline.json');
  delete a.fields_used['object_attributes.duration'];
  assert.ok(whitelistProblems(a).some((x) => /carries the value of object_attributes\.duration/.test(x)));
  // A time taken from an unlisted field, in another format: still caught.
  const b = load('github-pull-request-merged.json');
  b.samples[0].event.pull_request.created_at = '2026-11-29T09:00:00.000Z';
  b.samples[0].receipt_body.finished_at = '2026-11-29T09:00:00Z';
  assert.ok(whitelistProblems(b).some((x) => /event field pull_request\.created_at is neither/.test(x)));
  assert.ok(whitelistProblems(b).some((x) => /carries the value of pull_request\.created_at/.test(x)));
  // A dropped value copied into a receipt.
  const c = load('gitlab-pipeline.json');
  c.samples[0].event.object_attributes.variables[0].value = 'sample-variable-value';
  c.samples[0].receipt_body.tool_version = 'sample-variable-value';
  assert.ok(whitelistProblems(c).some((x) => /carries the value of object_attributes\.variables\[\]\.value/.test(x)));
});

test('negative control: the schema refuses a receipt that carries event content', () => {
  const b = { ...load(files[0]).samples[0].receipt_body, commit_message: 'SAMPLE-DROPPED' };
  assert.ok(validate('body/receipt.schema.json', b).length > 0);
});

const MERGES = ['github-pull-request-merged.json', 'gitlab-merge-request-merged.json'];

test('merges use code_change/v1 (draft); CI runs and deployments stay unpublished, and "other" has no profile', { skip: !process.features.typescript && 'needs Node that runs .ts' }, async () => {
  const { PROFILES, profileFor } = await import('../reference/js/core/profiles.ts');
  let merges = 0;
  for (const f of files) for (const s of load(f).samples) {
    const b = s.receipt_body;
    if (MERGES.some((m) => f.endsWith(m))) {
      merges++;
      assert.deepEqual([b.job_type, b.terms.profile, PROFILES[b.terms.profile]?.job_type, PROFILES[b.terms.profile]?.status], ['code_change', 'code_change/v1', 'code_change', 'draft'], f);
      // the profile's rule decides the outcome: merged -> completed, closed unmerged -> blocked
      assert.ok(['completed', 'blocked'].includes(b.outcome), f);
    } else {
      assert.equal(b.job_type, 'other');
      assert.equal(PROFILES[b.terms.profile], undefined, `${f}: ${b.terms.profile} must not be published`);
    }
  }
  assert.equal(merges, 3); // control: GitHub merged + closed, GitLab merged
  assert.equal(profileFor('other'), null);
  assert.equal(profileFor('code_change'), 'code_change/v1');
});
