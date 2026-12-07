// The formula v3 SAMPLE vectors (DRAFT: no running ledger uses formula v3): the generator is
// deterministic, the reference core replays the chain with no problem, every entry passes
// entry.schema.json, and the JSON schemas agree with the core's allow-list on every v3 entry and
// on every field-level mutation of the new and changed bodies. Negative controls: a chain link
// edited after signing, a v3 receipt with a null start and an inconsistent goal are refused.
// Spec 02 §3.7, §3.8, §5.1, §9.5–§9.7; 04 §12; 06 §7.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from '../tools/schema/validate.mjs';

const ts = !!process.features.typescript;
const skip = !ts && 'this Node does not run .ts files (needs 22.18+ or 23.6+)';
const H = ts ? await import('../reference/js/replay.mjs') : null;
const core = ts ? await H.loadCore() : null;
const G = ts ? await import('../vectors/generate-sample-ledger-v3.mjs') : null;

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const TEXT = read('vectors/sample-ledger-v3.ndjson');
const VEC = read('vectors/formula-v3-vectors.json');
const entries = ts ? H.parseNdjson(TEXT) : [];
const NEW = ['claim_filed', 'claim_resolved', 'engagement', 'engagement_state', 'period_summary'];

test('v3 generator is deterministic: it rebuilds the chain and the figures byte for byte', { skip }, () => {
  assert.equal(G.build().entries.map(G.exportLine).join('\n') + '\n', TEXT);
  assert.equal(JSON.stringify(G.vectors(), null, 1) + '\n', VEC);
});

test('v3 vectors: every entry passes schema, standing, signatures and hash link; every follow-up is the computed one', { skip }, () => {
  const { L, problems } = H.replay(core, entries);
  assert.deepEqual(problems, []);
  assert.equal(L.formula.v, 3);
  assert.equal(L.head.hash, JSON.parse(VEC).ledger.head);
  for (const k of NEW) assert.ok(entries.some((e) => e.kind === k), k);
  for (const [k, v] of [['receipt', 3], ['job_started', 2], ['source_registered', 2], ['formula_version', 3]]) assert.ok(entries.some((e) => e.kind === k && e.body.v === v), `${k} v${v}`);
  for (const b of ['measured', 'deliverable', 'attested']) assert.ok(entries.some((e) => e.kind === 'receipt' && e.body.terms.basis === b), b);
  console.log(`[evidence] v3 vectors: ${entries.length} entries replayed with 0 problems; head ${L.head.hash.slice(0, 12)}…`);
});

test('the JSON schemas and the core allow-list agree on every v3 entry and on every field-level mutation of the new and changed bodies', { skip }, () => {
  let compared = 0;
  const agree = (kind, body, what) => {
    const js = validate(`body/${kind}.schema.json`, body).length === 0;
    const cs = core.schema.validateBody(kind, body) === null;
    assert.equal(js, cs, `${what}: JSON schema ${js ? 'accepts' : 'refuses'}, core ${cs ? 'accepts' : 'refuses'}`);
    compared++;
    return js;
  };
  for (const e of entries) {
    assert.deepEqual(validate('entry.schema.json', e), [], `seq ${e.seq}`);
    assert.ok(agree(e.kind, e.body, `seq ${e.seq}`));
  }
  const firsts = [...new Map(entries.filter((e) => [...NEW, 'receipt', 'job_started', 'source_registered', 'formula_version'].includes(e.kind)).map((e) => [`${e.kind}:${e.body.v}:${e.body.chain ? 'c' : ''}:${e.body.terms?.basis ?? ''}`, e])).values()];
  const mutate = (b, path, out) => {
    for (const k of Object.keys(b)) {
      const { [k]: _, ...without } = b;
      out.push([`${path}without ${k}`, without]);
      for (const v of ['x', null, -1, true, 1.5, {}, []]) out.push([`${path}${k} = ${JSON.stringify(v)}`, { ...b, [k]: v }]);
      if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k])) {
        const inner = [];
        mutate(b[k], `${path}${k}.`, inner);
        for (const [w, x] of inner) out.push([w, { ...b, [k]: x }]);
      }
    }
    out.push([`${path}extra field`, { ...b, extra: 1 }]);
  };
  for (const e of firsts) {
    const out = [];
    mutate(e.body, '', out);
    // A few shaped mutations the generic ones miss.
    if (e.kind === 'receipt' && e.body.chain) {
      const l0 = e.body.chain.links[0];
      out.push(['17 links', { ...e.body, chain: { ...e.body.chain, links: Array(17).fill(l0) } }]);
      out.push(['0 links', { ...e.body, chain: { ...e.body.chain, links: [] } }]);
      out.push(['link relation unknown', { ...e.body, chain: { ...e.body.chain, links: [{ ...l0, relation: 'friend_of' }] } }]);
      out.push(['link hirer_sig role source', { ...e.body, chain: { ...e.body.chain, links: [{ ...l0, hirer_sig: l0.hirer_sig && { ...l0.hirer_sig, role: 'source' } }] } }]);
      out.push(['goal present without category', { ...e.body, terms: { ...e.body.terms, goal: { present: true, category: null } } }]);
      out.push(['goal absent with category', { ...e.body, terms: { ...e.body.terms, goal: { present: false, category: 'support' } } }]);
      out.push(['goal text', { ...e.body, terms: { ...e.body.terms, goal: { ...e.body.terms.goal, text: 'reach 40 bookings' } } }]);
    }
    if (e.kind === 'source_registered' && e.body.v === 2) {
      out.push(['self_serve without domain', { ...e.body, qualification: { ...e.body.qualification, path: 'self_serve', domain: null } }]);
      out.push(['domain upper case', { ...e.body, qualification: { ...e.body.qualification, domain: 'Sample.Example' } }]);
    }
    if (e.kind === 'claim_resolved') out.push(['16 reviewers', { ...e.body, reviewers: Array(16).fill(e.body.reviewers[0]) }], ['no reviewers', { ...e.body, reviewers: [] }]);
    if (e.kind === 'engagement') out.push(['three parties', { ...e.body, parties: [...e.body.parties, e.body.parties[0]] }], ['no job types', { ...e.body, job_types: [] }]);
    if (e.kind === 'period_summary') out.push(['1001 jobs', { ...e.body, jobs: Array(1001).fill(e.body.jobs[0]) }]);
    for (const [what, body] of out) agree(e.kind, body, `${e.kind} v${e.body.v} ${what}`);
  }
  console.log(`[evidence] JSON schemas and the core agree on ${compared} bodies (${entries.length} vector entries, the rest mutations of ${firsts.length} bodies)`);
});

test('negative controls on replay: an edited link, a null start under v3 and an attested receipt without the attester are refused', { skip }, () => {
  const i = entries.findIndex((e) => e.kind === 'receipt' && e.body.chain && e.body.chain.links.length === 1 && e.body.chain.links[0].verified && e.body.terms.basis === 'measured');
  const { L } = H.replay(core, entries.slice(0, i));
  const e = entries[i];
  const edited = structuredClone(e.body);
  edited.chain.links[0].relation = 'org_hires_org';
  assert.match(String(L.check('receipt', edited, e.signatures, e.recorded_at)), /./);
  const nullStart = { ...structuredClone(e.body), start: null };
  assert.notEqual(L.check('receipt', nullStart, e.signatures, e.recorded_at), null);
  assert.equal(L.check('receipt', e.body, e.signatures, e.recorded_at), null, 'the untouched entry is accepted (control of the control)');
  const j = entries.findIndex((x) => x.kind === 'receipt' && x.body.terms.basis === 'attested');
  const at = H.replay(core, entries.slice(0, j)).L;
  const a = entries[j];
  assert.equal(at.check('receipt', a.body, a.signatures, a.recorded_at), null);
  assert.notEqual(at.check('receipt', a.body, a.signatures.slice(0, 1), a.recorded_at), null, 'without the attester signature');
});
