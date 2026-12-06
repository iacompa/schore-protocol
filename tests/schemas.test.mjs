// Every JSON Schema validates every example and vector it covers, and refuses
// mutated copies (negative controls), so a pass is not vacuous. spec/08-conformance.md §3.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { validate, schemaFiles } from '../tools/schema/validate.mjs';

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const lines = (p) => readFileSync(new URL(p, import.meta.url), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
const EX = new URL('../spec/examples/', import.meta.url);

/** Which schema each example file is an instance of. */
const schemaFor = (f) => {
  if (f.startsWith('entry-')) return 'entry.schema.json';
  if (f.startsWith('write-request-')) return 'write-request.schema.json';
  if (f.startsWith('check-response-')) return 'check-response.schema.json';
  return f.replace(/\.json$/, '.schema.json');
};

test('every schema file loads and uses only supported keywords', () => {
  const files = schemaFiles();
  assert.ok(files.length >= 37, `found ${files.length}`);
  for (const f of files) validate(f, null); // throws on an unsupported keyword or a broken $ref
});

test('every entry of the sample ledger and of the vector chain validates against entry.schema.json', () => {
  const all = [...lines('../vectors/sample-ledger.ndjson'), ...read('../vectors/test-vectors.json').chain];
  const bad = all.map((e) => [e.seq, validate('entry.schema.json', e)]).filter(([, errs]) => errs.length);
  assert.deepEqual(bad, []);
  console.log(`[evidence] ${all.length} entries valid`);
});

test('every example in spec/examples validates against its schema; write requests also against their body and private schemas', () => {
  const files = readdirSync(EX).filter((f) => f.endsWith('.json'));
  assert.ok(files.length >= 32);
  for (const f of files) {
    const v = read(new URL(f, EX));
    assert.deepEqual(validate(schemaFor(f), v), [], f);
    if (f.startsWith('write-request-')) {
      const kind = f.slice('write-request-'.length, -'.json'.length);
      assert.deepEqual(validate(`body/${kind}.schema.json`, v.body), [], f + ' body');
      if (v.private) assert.deepEqual(validate(`private/${kind}.schema.json`, v.private), [], f + ' private');
    }
  }
  console.log(`[evidence] ${files.length} examples valid`);
});

test('negative controls: each example with an unknown field, or without a required field, is refused', () => {
  let refused = 0;
  for (const f of readdirSync(EX).filter((x) => x.endsWith('.json'))) {
    const v = read(new URL(f, EX));
    const target = f.startsWith('entry-') || f.startsWith('write-request-') ? v.body : v;
    const schema = f.startsWith('entry-') ? `body/${f.slice(6, -5)}.schema.json` : f.startsWith('write-request-') ? `body/${f.slice(14, -5)}.schema.json` : schemaFor(f);
    // verify-request is the one open object: the reference ledger reads its known fields and ignores others.
    if (f !== 'verify-request.json') assert.notDeepEqual(validate(schema, { ...target, extra_field: 1 }), [], f + ' + extra field');
    const req = Object.keys(target)[0];
    const { [req]: _, ...without } = target;
    if (!f.startsWith('policy') && !f.startsWith('check-response')) { assert.notDeepEqual(validate(schema, without), [], `${f} without ${req}`); refused++; }
    refused++;
  }
  assert.ok(refused > 50);
});

test('notes: the one free-text field refuses contact details, links, digit runs, prices and markup', () => {
  const cs = read('../spec/examples/entry-countersign.json').body;
  const ok = (note) => validate('body/countersign.schema.json', { ...cs, note }).length === 0;
  for (const n of ['Fine work.', 'Confirmations came back fast; one retry on a busy slot.', 'x'.repeat(200)]) assert.ok(ok(n), n);
  for (const n of ['write to a@b.co', 'see https://x.y', 'www.example', 'call +1 555 123 4567', 'cost $5', '5 USD', '10 Dollars back', '<b>', '{x}', 'x'.repeat(201)]) assert.ok(!ok(n), n); // scan-allow (sample email-shaped string)
});

test('receipts: no customer-identifying field can ride along (metadata-only allow-list)', () => {
  const r = read('../spec/examples/entry-receipt.json').body;
  for (const field of ['customer_name', 'email', 'phone', 'message', 'price', 'amount', 'address', 'workspace']) assert.notDeepEqual(validate('body/receipt.schema.json', { ...r, [field]: 'x' }), [], field);
  assert.notDeepEqual(validate('body/receipt.schema.json', { ...r, runtime: { ...r.runtime, user: 'x' } }), [], 'nested extra');
});

test('key file vector: valid structure; the iteration floor is a schema rule, the other refusals need the passphrase', () => {
  const kf = read('../vectors/test-vectors.json').key_file;
  assert.deepEqual(validate('key-file.schema.json', JSON.parse(kf.file)), []);
  const low = kf.must_refuse.find((r) => r.why.startsWith('iterations'));
  assert.notDeepEqual(validate('key-file.schema.json', JSON.parse(low.file)), []);
});
