// Known connection recipes (recipes/README.md): the validator passes on the shipped corpus and
// refuses each kind of bad recipe (negative controls), the lookup stays a few hundred tokens,
// the report adds up, and the generic signed webhook matches its SAMPLE vector.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateRecipe, validateDir, effectiveStatus, loadCatalog, RECIPE_DIR, CATALOG_FILE } from '../tools/recipes/validate.mjs';
import { lookup, LABEL } from '../tools/recipes/lookup.mjs';
import { report } from '../tools/recipes/report.mjs';
import { sign, verify } from '../tools/recipes/generic-webhook.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const catalog = loadCatalog();
const AS_OF = '2026-12-07';
const LOOKUP_MAX_BYTES = 1600; // about 400 tokens at 4 bytes per token

// SAMPLE recipe: illustrative values for the tests only, not a researched recipe.
const sample = () => ({
  format: 'schore-recipe/v1', tool: 'calendly', name: catalog.get('calendly').name,
  job_types: { value: ['booking'], status: 'verified' },
  methods: [{
    method: 'webhook',
    auth: { value: 'SAMPLE oauth bearer', status: 'verified' },
    completion_events: { value: ['sample.created'], status: 'verified' },
    endpoints: { value: ['POST /sample_subscriptions'], status: 'verified' },
    signature: { value: 'SAMPLE HMAC-SHA256 header', status: 'verified' },
    docs: ['https://developer.calendly.com/sample-page'],
  }],
  preferred_method: 'webhook', preference_note: 'SAMPLE note',
  sources: ['https://developer.calendly.com/sample-page'],
  checked_at: '2026-12-07', recheck_days: 180, status: 'verified',
});
const errs = (r, o = {}) => validateRecipe(r, { catalog, asOf: AS_OF, ...o });

test('every shipped recipe passes the validator', () => {
  const r = validateDir(RECIPE_DIR, { catalog, asOf: AS_OF });
  assert.deepEqual(r.invalid, []);
  console.log(`[evidence] ${r.files} recipe(s) valid, ${r.stale.length} stale`);
});

test('the validator CLI exits 0 on the corpus', () => {
  const p = spawnSync(process.execPath, ['tools/recipes/validate.mjs', '--today', AS_OF], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(p.status, 0, p.stdout + p.stderr);
});

test('the SAMPLE recipe is valid (so each negative control below isolates one fault)', () => {
  assert.deepEqual(errs(sample()), []);
});

test('negative controls: each kind of bad recipe is refused', () => {
  const cases = {
    'verified recipe with an unverified field': (r) => { r.methods[0].signature.status = 'unverified'; },
    'verified recipe with unverified job types': (r) => { r.job_types.status = 'unverified'; },
    'null value marked verified': (r) => { r.methods[0].endpoints.value = null; r.status = 'unverified'; },
    'non-https source': (r) => { r.sources = ['http://developer.calendly.com/sample-page']; },
    'non-https method doc': (r) => { r.methods[0].docs = ['http://developer.calendly.com/x']; },
    'source on a non-official domain': (r) => { r.sources.push('https://some-blog.example/calendly-webhooks'); },
    'look-alike domain': (r) => { r.sources.push('https://calendly.com.example.net/docs'); },
    'shared host added without a vendor path': (r) => { r.official_domains = ['github.com']; r.sources.push('https://github.com/someone/x'); },
    'missing checked_at': (r) => { delete r.checked_at; },
    'checked_at not a real date': (r) => { r.checked_at = '2026-02-30'; },
    'checked_at in the future': (r) => { r.checked_at = '2026-12-31'; },
    'tool id not in the catalog': (r) => { r.tool = 'no-such-tool-sample'; },
    'name differs from the catalog': (r) => { r.name = 'Calendly SAMPLE'; },
    'preferred method not listed': (r) => { r.preferred_method = 'oauth'; },
    'method listed twice': (r) => { r.methods.push(structuredClone(r.methods[0])); },
    'webhook with an n/a signature': (r) => { r.methods[0].signature.value = 'n/a (pull)'; },
    'webhook with no event names': (r) => { r.methods[0].completion_events.value = []; },
    'malformed endpoint': (r) => { r.methods[0].endpoints.value = ['call the sample api']; },
    'unknown method': (r) => { r.methods[0].method = 'email'; },
    'unknown job type': (r) => { r.job_types.value = ['sample_job']; },
    'extra field': (r) => { r.partner = true; },
    '"stale" stored while inside the window': (r) => { r.status = 'stale'; },
    '"unverified" stored although every field is verified': (r) => { r.status = 'unverified'; },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const r = sample();
    mutate(r);
    assert.ok(errs(r).length > 0, `not refused: ${name}`);
  }
  assert.ok(errs(sample(), { fileName: 'cal-com.json' }).length > 0, 'file name / tool id mismatch not refused');
  console.log(`[evidence] ${Object.keys(cases).length + 1} negative controls refused`);
});

test('unverified means no value: a partial or guessed value under "unverified" is refused (contract §7)', () => {
  const cases = {
    'unverified signature that keeps a string': (r) => { r.methods[0].signature.status = 'unverified'; },
    'unverified auth that keeps a string': (r) => { r.methods[0].auth.status = 'unverified'; },
    'unverified completion events that keep names': (r) => { r.methods[0].completion_events.status = 'unverified'; },
    'unverified endpoints that keep a path': (r) => { r.methods[0].endpoints.status = 'unverified'; },
    'unverified job types that keep a list': (r) => { r.job_types.status = 'unverified'; },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const r = sample();
    mutate(r);
    r.status = 'unverified'; // isolate the new rule from the status roll-up rule
    assert.ok(errs(r).some((e) => /an unverified field must have value null/.test(e)), `not refused: ${name}`);
  }
  // positive controls: null, or an empty list where a list is allowed, is accepted under "unverified"
  const ok = sample();
  ok.status = 'unverified';
  ok.job_types = { value: null, status: 'unverified' };
  ok.methods[0].signature = { value: null, status: 'unverified' };
  ok.methods[0].completion_events = { value: null, status: 'unverified' };
  assert.deepEqual(errs(ok), []);
  const pull = sample();
  pull.status = 'unverified';
  pull.methods[0] = { method: 'api_key', auth: { value: 'SAMPLE', status: 'verified' }, completion_events: { value: [], status: 'unverified' },
    endpoints: { value: ['GET /sample (SAMPLE)'], status: 'verified' }, signature: { value: 'n/a (pull)', status: 'verified' }, docs: ['https://developer.calendly.com/sample-page'] };
  pull.preferred_method = 'api_key';
  assert.deepEqual(errs(pull), []);
  console.log(`[evidence] ${Object.keys(cases).length} unverified-with-value controls refused; null and [] accepted`);
});

test('no shipped recipe keeps a value under "unverified"', () => {
  let n = 0;
  for (const f of readdirSync(RECIPE_DIR).filter((x) => x.endsWith('.json'))) {
    const r = JSON.parse(readFileSync(join(RECIPE_DIR, f), 'utf8'));
    const fields = [['job_types', r.job_types], ...r.methods.flatMap((m) => ['auth', 'completion_events', 'endpoints', 'signature'].map((k) => [`${m.method}.${k}`, m[k]]))];
    for (const [path, x] of fields) {
      if (x.status !== 'unverified') continue;
      n++;
      assert.ok(x.value === null || (Array.isArray(x.value) && x.value.length === 0), `${f} ${path} is unverified but keeps a value`);
    }
  }
  console.log(`[evidence] ${n} unverified field(s) across the corpus, all null or empty`);
});

test('an added official domain with the vendor path is accepted; a pull method may say n/a', () => {
  const r = sample();
  r.official_domains = ['github.com/calendly-sample'];
  r.sources.push('https://github.com/calendly-sample/docs');
  r.methods.push({ method: 'oauth', auth: { value: 'SAMPLE', status: 'verified' }, completion_events: { value: [], status: 'verified' },
    endpoints: { value: ['GET https://api.calendly.com/sample (SAMPLE)'], status: 'verified' }, signature: { value: 'n/a (pull)', status: 'verified' }, docs: ['https://developer.calendly.com/sample-page'] });
  assert.deepEqual(errs(r), []);
});

test('stale is computed from checked_at + recheck_days', () => {
  const r = sample();
  assert.equal(effectiveStatus(r, '2027-06-05'), 'verified'); // day 180
  assert.equal(effectiveStatus(r, '2027-06-06'), 'stale'); // day 181
  r.status = 'stale';
  assert.deepEqual(errs(r, { asOf: '2027-06-06' }), []);
  r.methods[0].auth = { value: null, status: 'unverified' };
  r.status = 'unverified';
  assert.equal(effectiveStatus(r, AS_OF), 'unverified');
});

test('lookup: one tool in a few hundred tokens, labelled, with the fallback for tools with no recipe', () => {
  const dir = mkdtempSync(join(tmpdir(), 'schore-recipes-'));
  const big = sample();
  big.methods[0].completion_events.value = Array.from({ length: 30 }, (_, i) => `sample.event_number_${i}.with_a_long_name`);
  writeFileSync(join(dir, 'calendly.json'), JSON.stringify(big));
  const own = lookup('calendly', { dir, catalog, asOf: AS_OF });
  assert.equal(own.label, LABEL);
  assert.match(LABEL, /not a partnership, not support/);
  assert.ok(Buffer.byteLength(JSON.stringify(own)) <= LOOKUP_MAX_BYTES, `worst-case SAMPLE lookup is ${Buffer.byteLength(JSON.stringify(own))} bytes`);
  const none = lookup('calendly', { dir: mkdtempSync(join(tmpdir(), 'schore-recipes-')), catalog, asOf: AS_OF });
  assert.equal(none.recipe, null);
  assert.match(none.fallback, /generic-signed-webhook/);
  assert.ok(lookup('../etc/passwd', { catalog }).error);
  let max = 0, n = 0;
  for (const f of readdirSync(RECIPE_DIR).filter((x) => x.endsWith('.json'))) {
    const bytes = Buffer.byteLength(JSON.stringify(lookup(f.slice(0, -5), { catalog, asOf: AS_OF })));
    assert.ok(bytes <= LOOKUP_MAX_BYTES, `${f}: lookup is ${bytes} bytes`);
    max = Math.max(max, bytes); n++;
  }
  console.log(`[evidence] lookup over ${n} shipped recipes: largest ${max} bytes (bound ${LOOKUP_MAX_BYTES})`);
});

test('report: the counts add up', () => {
  const r = report({ catalog, asOf: AS_OF });
  const c = r.counts;
  assert.equal(c.verified + c.unverified + c.stale + c.invalid, c.researched);
  assert.equal(c.no_recipe, c.catalog_tools - c.researched);
  assert.equal(c.catalog_tools, catalog.size);
  console.log(`[evidence] ${JSON.stringify(c)}`);
});

test('catalog copy matches the app catalog when that checkout is present', { skip: !existsSync(join(ROOT, '../Agent Ledger/app/catalog/tools.json')) && 'app checkout not present' }, () => {
  const app = JSON.parse(readFileSync(join(ROOT, '../Agent Ledger/app/catalog/tools.json'), 'utf8'));
  const copy = JSON.parse(readFileSync(CATALOG_FILE, 'utf8'));
  assert.deepEqual(copy.tools.map((t) => t.id), app.tools.map((t) => t.id));
});

test('generic signed webhook: SAMPLE vector, replay window, rotation, idempotency, metadata only', () => {
  const g = JSON.parse(readFileSync(join(ROOT, 'recipes/generic-signed-webhook.json'), 'utf8'));
  const v = g.sample_vector;
  assert.match(v.label, /SAMPLE/);
  assert.equal(`v1=${sign(v.secret, v.timestamp, v.raw_body)}`, v.signature_header);
  const now = Number(v.timestamp);
  const headers = { 'Schore-Webhook-Timestamp': v.timestamp, 'Schore-Webhook-Signature': v.signature_header };
  const ok = verify({ headers, rawBody: v.raw_body, secrets: [v.secret], now });
  assert.equal(ok.ok, true);
  assert.equal(ok.duplicate, false);
  assert.equal(verify({ headers, rawBody: v.raw_body, secrets: [v.secret], now, seen: (id) => id === 'evt_SAMPLE_0001' }).duplicate, true);
  // negative controls
  assert.equal(verify({ headers, rawBody: v.raw_body.replace('42', '43'), secrets: [v.secret], now }).status, 401, 'tampered body');
  assert.equal(verify({ headers, rawBody: v.raw_body, secrets: ['sws1_SAMPLE_other'], now }).status, 401, 'wrong secret');
  assert.equal(verify({ headers, rawBody: v.raw_body, secrets: [v.secret], now: now + 301 }).status, 401, 'replay after the window');
  assert.equal(verify({ headers, rawBody: v.raw_body, secrets: [v.secret], now: now - 301 }).status, 401, 'timestamp from the future');
  assert.equal(verify({ headers, rawBody: v.raw_body, secrets: [v.secret], now: now + 300 }).ok, true, 'edge of the window');
  assert.equal(verify({ headers: { ...headers, 'Schore-Webhook-Timestamp': String(now + 1) }, rawBody: v.raw_body, secrets: [v.secret], now }).status, 401, 'timestamp not covered');
  // rotation: either of two active secrets verifies; a sender may send both signatures
  assert.equal(verify({ headers, rawBody: v.raw_body, secrets: ['sws1_SAMPLE_new', v.secret], now }).ok, true);
  const both = { ...headers, 'Schore-Webhook-Signature': `v1=${sign('sws1_SAMPLE_new', v.timestamp, v.raw_body)} ${v.signature_header}` };
  assert.equal(verify({ headers: both, rawBody: v.raw_body, secrets: ['sws1_SAMPLE_new'], now }).ok, true);
  // metadata only, and test events are flagged
  const signed = (obj) => { const b = JSON.stringify(obj); return verify({ headers: { 'Schore-Webhook-Timestamp': v.timestamp, 'Schore-Webhook-Signature': `v1=${sign(v.secret, v.timestamp, b)}` }, rawBody: b, secrets: [v.secret], now }); };
  const base = JSON.parse(v.raw_body);
  assert.equal(signed({ ...base, customer_name: 'SAMPLE' }).status, 400);
  assert.equal(signed({ ...base, test: true }).status, 400, 'test flag must match the type');
  const t = signed({ event_id: 'evt_SAMPLE_test', type: 'test', occurred_at: '2026-12-07T10:00:00Z', test: true });
  assert.equal(t.ok, true);
  assert.equal(t.event.test, true);
  // row 65: an optional private work ID in the kit format only (spec 11 §6.1); never required
  assert.equal(signed({ ...base, work_id: 'BK77TQ7' }).ok, true, 'kit-format work ID accepted');
  for (const bad of ['BK-77', 'bk77tq7', 'BK77TQ70', 'BK77TQO', 7, null]) assert.equal(signed({ ...base, work_id: bad }).status, 400, `work_id ${JSON.stringify(bad)} refused`);
  assert.equal(signed(base).ok, true, 'work ID not required');
  assert.match(g.request.body.work_id, /^Optional\./);
});
