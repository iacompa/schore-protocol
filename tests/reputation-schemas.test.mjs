// The reputation-layer JSON schemas (job_started, receipt v1|v2, job_lapsed,
// acceptance_policy, formula_version v1|v2, dispute_opened with lapse_not_agent_fault) accept
// their SAMPLE positive examples and refuse their negative ones, and they agree with the
// reference core's allow-list (reference/js/core/schema.ts) on every example and on every
// field-level mutation of every new-kind body in the v2 vectors. Spec 02 §1, §9; 08 §3.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { validate } from '../tools/schema/validate.mjs';

const ts = !!process.features.typescript;
const skip = !ts && 'this Node does not run .ts files (needs 22.18+ or 23.6+)';
const H = ts ? await import('../reference/js/replay.mjs') : null;
const core = ts ? await H.loadCore() : null;

const DIR = new URL('../spec/examples/reputation/', import.meta.url);
const json = (u) => JSON.parse(readFileSync(u, 'utf8'));
const files = (sub) => readdirSync(new URL(sub + '/', DIR)).filter((f) => f.endsWith('.json')).sort();
const valid = files('valid').map((f) => [f, json(new URL('valid/' + f, DIR))]);
const invalid = files('invalid').map((f) => [f, json(new URL('invalid/' + f, DIR))]);
const v2 = H ? H.parseNdjson(readFileSync(new URL('../vectors/sample-ledger-v2.ndjson', import.meta.url), 'utf8')) : [];
const NEW = ['job_started', 'job_lapsed', 'acceptance_policy'];

test('the SAMPLE example folder is labelled and holds positive and negative examples for every new or changed body', () => {
  const readme = readFileSync(new URL('README.md', DIR), 'utf8');
  assert.match(readme, /SAMPLE DATA/);
  for (const [f] of [...valid, ...invalid]) assert.ok(readme.includes(f), `README lists ${f}`);
  for (const k of [...NEW, 'receipt', 'formula_version', 'dispute_opened']) {
    assert.ok(valid.some(([, e]) => e.kind === k), `a valid ${k}`);
    assert.ok(invalid.some(([, x]) => x.schema === k), `an invalid ${k}`);
  }
  assert.ok(valid.length >= 8 && invalid.length >= 20);
});

test('every positive example validates against entry.schema.json and its body schema', () => {
  for (const [f, e] of valid) {
    assert.deepEqual(validate('entry.schema.json', e), [], f);
    assert.deepEqual(validate(`body/${e.kind}.schema.json`, e.body), [], f + ' body');
  }
  console.log(`[evidence] ${valid.length} positive examples valid`);
});

test('every negative example is refused by its body schema, and by entry.schema.json inside an entry', () => {
  const host = valid.find(([f]) => f === 'entry-job_started.json')[1];
  for (const [f, x] of invalid) {
    assert.ok(typeof x.why === 'string' && x.why.length > 5, f + ' says why');
    assert.notDeepEqual(validate(`body/${x.schema}.schema.json`, x.body), [], f);
    assert.notDeepEqual(validate('entry.schema.json', { ...host, kind: x.schema, body: x.body }), [], f + ' as an entry');
  }
  console.log(`[evidence] ${invalid.length} negative examples refused`);
});

test('the JSON schemas and the core allow-list agree on every example', { skip }, () => {
  for (const [f, e] of valid) assert.equal(core.schema.validateBody(e.kind, e.body), null, f);
  for (const [f, x] of invalid) assert.notEqual(core.schema.validateBody(x.schema, x.body), null, f);
});

test('the JSON schemas and the core allow-list agree on every v2 vector entry and on every field-level mutation of the new bodies', { skip }, () => {
  let compared = 0;
  const agree = (kind, body, what) => {
    const js = validate(`body/${kind}.schema.json`, body).length === 0;
    const cs = core.schema.validateBody(kind, body) === null;
    assert.equal(js, cs, `${what}: JSON schema ${js ? 'accepts' : 'refuses'}, core ${cs ? 'accepts' : 'refuses'}`);
    compared++;
    return js;
  };
  for (const e of v2) {
    assert.deepEqual(validate('entry.schema.json', e), [], `seq ${e.seq}`);
    assert.ok(agree(e.kind, e.body, `seq ${e.seq}`));
  }
  const firsts = [...new Map(v2.filter((e) => NEW.includes(e.kind) || (e.kind === 'receipt') || e.kind === 'formula_version' || e.kind === 'dispute_opened').map((e) => [`${e.kind}:${e.body.v}`, e])).values()];
  const mutations = (b) => {
    const out = [];
    for (const k of Object.keys(b)) {
      const { [k]: _, ...without } = b;
      out.push([`without ${k}`, without]);
      out.push([`${k} = "x"`, { ...b, [k]: 'x' }]);
      out.push([`${k} = null`, { ...b, [k]: null }]);
      out.push([`${k} = -1`, { ...b, [k]: -1 }]);
      if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k])) for (const kk of Object.keys(b[k])) {
        const { [kk]: __, ...inner } = b[k];
        out.push([`without ${k}.${kk}`, { ...b, [k]: inner }]);
        out.push([`${k}.${kk} = 0`, { ...b, [k]: { ...b[k], [kk]: 0 } }]);
      }
    }
    for (const v of [0, 2, 3]) out.push([`v = ${v}`, { ...b, v }]);
    out.push(['extra field', { ...b, extra_field: 1 }]);
    return out;
  };
  for (const e of firsts) for (const [what, body] of mutations(e.body)) agree(e.kind, body, `${e.kind} v${e.body.v} ${what}`);
  console.log(`[evidence] JSON schema and core agree on ${compared} bodies (${v2.length} vector entries and their mutations)`);
});

test('entry.schema.json lists exactly the core\'s entry kinds', { skip }, () => {
  const en = JSON.parse(readFileSync(new URL('../schemas/entry.schema.json', import.meta.url), 'utf8'));
  assert.deepEqual([...en.properties.kind.enum].sort(), [...core.schema.KINDS].sort());
  assert.deepEqual(en.allOf.map((b) => b.if.properties.kind.const).sort(), [...core.schema.KINDS].sort());
});

test('negative control: a schema that drops the v2 receipt branch refuses a valid v2 receipt', () => {
  const r2 = valid.find(([f]) => f === 'entry-receipt-v2.json')[1].body;
  const r1 = valid.find(([f]) => f === 'entry-receipt-v1.json')[1].body;
  assert.deepEqual(validate('body/receipt.schema.json', r2), []);
  assert.deepEqual(validate('body/receipt.schema.json', r1), []);
  // The v1 branch alone (what the schema was before) refuses the v2 body.
  assert.notDeepEqual(validate('body/receipt.schema.json', { ...r2, v: 1 }), []);
});
