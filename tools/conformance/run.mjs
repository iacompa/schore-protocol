#!/usr/bin/env node
// Schore conformance runner: the checks of spec/08-conformance.md in one command.
//
//   node tools/conformance/run.mjs                          this repository's reference implementations
//   node tools/conformance/run.mjs --class verifier,scorer  only some classes
//   node tools/conformance/run.mjs --vectors "<cmd>" --verifier "<cmd>"   your Verifier
//   node tools/conformance/run.mjs --scorer "<cmd>"                       your Scorer (partial check)
//
// Every run also generates fresh inputs (tools/conformance/fresh.mjs): a throwaway key,
// freshly signed items, a small freshly keyed ledger and random as_of times, so answers
// cannot be looked up in this repository. The command contracts are in
// tools/conformance/README.md. Exit status: 0 = every check of every class run passed;
// 1 = any check failed or could not run; 2 = usage error. Node 22+, no dependencies.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as rc from '../recompute/recompute.mjs';
import { freshKey, freshLedger, freshVectors, randomAsOf } from './fresh.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const at = (p) => join(ROOT, p);
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export const CLASSES = ['verifier', 'key-file', 'scorer', 'ledger', 'witness'];
// The fields the Scorer check compares: the subset of spec 08 §3.3 that the repository's
// two independent scorers both reproduce. It is a partial check (COMPATIBLE.md).
export const TOOL_FIELDS = ['verified_jobs', 'score', 'completion_pct', 'completion_range', 'sources', 'first_party_jobs', 'independent', 'avg_seconds', 'avg_tool_calls', 'avg_tokens', 'tokens_measured_jobs', 'tool_calls_measured_jobs'];
export const AGENT_FIELDS = ['verified_jobs', 'completion_pct', 'completion_range', 'score', 'sources'];

/** The version of the specification text, as its index names it ("v1.0-draft"). */
export function textVersion() {
  const m = /^# Schore Protocol (\S+)/.exec(readFileSync(at('spec/README.md'), 'utf8'));
  if (!m) throw new Error('spec/README.md does not name a text version');
  return m[1];
}

const PY = spawnSync('python3', ['--version']).status === 0;
const REFERENCE = {
  verifier: [
    { name: 'js (tools/recompute)', cmd: `node ${q(at('tools/recompute/recompute.mjs'))} --verify-only` },
    { name: 'python (reference/python)', cmd: `python3 ${q(at('reference/python/verify_export.py'))}`, python: true },
  ],
  vectors: [
    { name: 'js (tools/recompute)', cmd: `node ${q(at('tools/conformance/adapters/vectors.mjs'))}` },
    { name: 'python (reference/python)', cmd: `python3 ${q(at('tools/conformance/adapters/vectors.py'))}`, python: true },
  ],
  scorer: [
    { name: 'js (tools/recompute)', cmd: `node ${q(at('tools/conformance/adapters/scorer.mjs'))}` },
    { name: 'python (reference/python)', cmd: `python3 ${q(at('tools/conformance/adapters/scorer.py'))}`, python: true },
  ],
};

function run(cmd, args, timeoutMs) {
  const r = spawnSync(cmd + ' ' + args.map(q).join(' '), { shell: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
}
const lastLine = (s) => s.trim().split('\n').slice(-1)[0] ?? '';

// ------------------------------------------------------------------ exports to verify

const ndjson = (entries) => entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
/** Recompute prev_hash and entry_hash from `from` on, so only the intended rule is broken. */
function rehash(entries, from = 0) {
  let prev = from === 0 ? '0'.repeat(64) : entries[from - 1].entry_hash;
  for (let i = from; i < entries.length; i++) {
    entries[i].prev_hash = prev;
    entries[i].entry_hash = rc.entryHashOf(prev, entries[i]);
    prev = entries[i].entry_hash;
  }
  return entries;
}

/**
 * Seven tampered copies of a valid export (spec 03 §5), each breaking one rule. Where a
 * name says "re-hashed", the chain is recomputed so that only that rule is broken.
 */
export function tamperedExports(base, label) {
  const clone = () => structuredClone(base);
  const first = (es, kind) => es.findIndex((e) => e.kind === kind);
  const cp = first(base, 'checkpoint');
  const drop = Math.max(2, Math.floor(cp / 2)); // an index before the first checkpoint
  const flip = (b) => { b.outcome = b.outcome === 'completed' ? 'blocked' : 'completed'; };
  const out = [];
  { const es = clone(); flip(es[first(es, 'receipt')].body); out.push({ name: `${label}: receipt outcome edited, hashes left as they were`, entries: es }); }
  { const es = clone(); const i = first(es, 'receipt'); flip(es[i].body); out.push({ name: `${label}: receipt outcome edited, chain re-hashed (signature no longer verifies)`, entries: rehash(es, i) }); }
  { const es = clone(); es.splice(drop, 1); out.push({ name: `${label}: entry ${drop + 1} deleted (seq gap)`, entries: es }); }
  { const es = clone(); es.splice(drop, 1); es.forEach((e, i) => { e.seq = i + 1; }); out.push({ name: `${label}: entry ${drop + 1} deleted, renumbered and re-hashed (checkpoints disagree)`, entries: rehash(es) }); }
  { const es = clone(); const i = Math.floor(es.length / 2); [es[i], es[i + 1]] = [es[i + 1], es[i]]; out.push({ name: `${label}: entries ${i + 1} and ${i + 2} swapped`, entries: es }); }
  { const es = clone(); const i = first(es, 'countersign'); es[i].signatures[0].role = 'reviewer'; out.push({ name: `${label}: countersign signed under the wrong role, re-hashed`, entries: rehash(es, i) }); }
  {
    // A valid signature by a key that is not the source's registered key (02 §6).
    const es = clone(); const i = first(es, 'receipt'); const k = freshKey();
    es[i].signatures = [{ role: 'source', key: k.pub, sig: k.sign('receipt', es[i].body) }];
    out.push({ name: `${label}: receipt validly signed by an unregistered key, re-hashed`, entries: rehash(es, i) });
  }
  return out.map((c) => ({ ...c, accept: false }));
}

/** Every export a verifier is given: the published ones, a fresh one, and their tampered copies. */
export function exportCases(sampleText, vectors, fresh = freshLedger()) {
  const sample = rc.parseNdjson(sampleText);
  return [
    { name: 'sample ledger (published, SAMPLE)', accept: true, entries: sample },
    { name: 'vector chain (published, SAMPLE)', accept: true, entries: vectors.chain },
    { name: `fresh ledger made for this run (${fresh.length} entries, throwaway keys)`, accept: true, entries: fresh },
    ...tamperedExports(sample, 'sample ledger'),
    ...tamperedExports(fresh, 'fresh ledger'),
  ];
}

// ------------------------------------------------------------------ vectors contract

/** The published vectors with every answer removed, plus one tampered item. */
export function vectorsInput(V) {
  const tampered = { kind: V.items[0].kind, body: { ...V.items[0].body, environment: 'production' }, signature: V.items[0].signature };
  return {
    about: 'SAMPLE DATA. Schore v1 test vectors with the answers removed (tools/conformance/README.md).',
    public_key: V.public_key,
    items: [...V.items.map((it) => ({ kind: it.kind, body: it.body, signature: it.signature })), tampered],
    chain: V.chain.map((e) => ({ seq: e.seq, kind: e.kind, recorded_at: e.recorded_at, body: e.body, signatures: e.signatures, prev_hash: e.prev_hash })),
  };
}
/** The answers: from the vectors file, and for the tampered item from tools/recompute. */
export function vectorsAnswers(V, input) {
  const t = input.items[input.items.length - 1];
  return {
    key_id: V.key_id,
    items: [...V.items.map((it) => ({ canonical: it.canonical, message_hex: it.message_hex, signature_valid: true })),
      { canonical: rc.canon(t.body), message_hex: rc.message(t.kind, t.body).toString('hex'), signature_valid: false }],
    chain: V.chain.map((e) => e.entry_hash),
  };
}
export function compareVectors(want, got) {
  const bad = [];
  if (!got || typeof got !== 'object') return ['output is not a JSON object'];
  if (got.key_id !== want.key_id) bad.push(`key_id: expected ${want.key_id}, got ${JSON.stringify(got.key_id)}`);
  if ((got.items?.length ?? 0) !== want.items.length) bad.push(`items: expected ${want.items.length}, got ${got.items?.length ?? 0}`);
  want.items.forEach((w, i) => {
    for (const f of ['canonical', 'message_hex', 'signature_valid']) {
      if (got.items?.[i]?.[f] !== w[f]) bad.push(`items[${i}].${f}: expected ${JSON.stringify(w[f]).slice(0, 60)}, got ${JSON.stringify(got.items?.[i]?.[f])?.slice(0, 60)}`);
    }
  });
  if ((got.chain?.length ?? 0) !== want.chain.length) bad.push(`chain: expected ${want.chain.length} hashes, got ${got.chain?.length ?? 0}`);
  want.chain.forEach((h, i) => { if (got.chain?.[i] !== h) bad.push(`chain[${i}]: expected ${h}, got ${JSON.stringify(got.chain?.[i])}`); });
  return bad;
}

// ------------------------------------------------------------------ scorer contract

const eq = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
/** Leaves of a value: an object such as completion_range counts once per field, a scalar or null once. */
export const leafCount = (v) => (v && typeof v === 'object' ? Object.values(v).reduce((n, x) => n + leafCount(x), 0) : 1);

/** Expected figures as [tool, job, fields] and [agent, fields], from the expected file. */
export function expectedFromFile(X) {
  const tools = [], agents = [];
  for (const [tool, card] of Object.entries(X.tools)) for (const j of card.jobs) tools.push([tool, j.job_type, Object.fromEntries(TOOL_FIELDS.map((f) => [f, j[f]]))]);
  for (const [id, a] of Object.entries(X.agents)) agents.push([id, Object.fromEntries(AGENT_FIELDS.map((f) => [f, f === 'sources' ? a.sources?.count : a[f]]))]);
  return { tools, agents };
}
/** Expected figures computed live by tools/recompute from an export at as_of. */
export function expectedLive(entries, asOf) {
  const { S, problems } = rc.replay(entries);
  if (problems.length) throw new Error('reference recompute refused the export: ' + problems[0]);
  const c = rc.compute(S, asOf);
  const tools = [], agents = [];
  for (const [tool, jobs] of Object.entries(c.tools)) for (const [job, f] of Object.entries(jobs)) tools.push([tool, job, Object.fromEntries(TOOL_FIELDS.map((k) => [k, f[k]]))]);
  for (const [id, a] of Object.entries(c.agents)) agents.push([id, Object.fromEntries(AGENT_FIELDS.map((k) => [k, a[k]]))]);
  return { tools, agents };
}
/** Compare a scorer's output with expected figures; counts are in leaves (leafCount). */
export function compareScores(want, got) {
  let compared = 0;
  const bad = [];
  for (const [tool, job, fields] of want.tools) for (const f of TOOL_FIELDS) {
    compared += leafCount(fields[f]);
    const ours = got?.tools?.[tool]?.[job]?.[f];
    if (!eq(ours, fields[f])) bad.push(`${tool}/${job}.${f}: expected ${JSON.stringify(fields[f])}, got ${JSON.stringify(ours)}`);
  }
  for (const [id, fields] of want.agents) for (const f of AGENT_FIELDS) {
    compared += leafCount(fields[f]);
    const ours = got?.agents?.[id]?.[f];
    if (!eq(ours, fields[f])) bad.push(`agent ${id}.${f}: expected ${JSON.stringify(fields[f])}, got ${JSON.stringify(ours)}`);
  }
  return { compared, bad };
}
/** Leaves in the expected file that spec 08 §3.3 asks a Scorer to reproduce (no "about", URL fields or "businesses"). */
export function expectedValueCount(X) {
  let n = 0;
  const walk = (v, key) => {
    if (key === 'about' || key === 'businesses' || /url/.test(key ?? '')) return;
    if (v && typeof v === 'object') { for (const [k, x] of Object.entries(v)) walk(x, Array.isArray(v) ? key : k); return; }
    n++;
  };
  walk(X, null);
  return n;
}
/** The two counts every Scorer line reports: leaves compared, and leaves of the file not compared. */
export function scorerCounts(X) {
  const compared = compareScores(expectedFromFile(X), {}).compared;
  return { compared, notCompared: expectedValueCount(X) - compared, total: expectedValueCount(X) };
}

// ------------------------------------------------------------------ the checks

export async function runConformance(opts = {}) {
  const { classes = CLASSES, verifier = null, vectors = null, scorer = null, timeoutMs = 600_000, log = (s) => process.stdout.write(s + '\n') } = opts;
  const external = !!(verifier || vectors || scorer);
  const results = [];
  const record = (cls, status, name, detail = '') => { results.push({ cls, status, name, detail }); log(`${status.padEnd(4)}  ${cls.padEnd(8)}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
  const tmp = mkdtempSync(join(tmpdir(), 'schore-conformance-'));
  const V = JSON.parse(readFileSync(at('vectors/test-vectors.json'), 'utf8'));
  const X = JSON.parse(readFileSync(at('vectors/sample-ledger-expected.json'), 'utf8'));
  const sampleText = readFileSync(at('vectors/sample-ledger.ndjson'), 'utf8');
  const fresh = freshLedger();
  const impls = (kind, given) => (given ? [{ name: 'given command', cmd: given }] : REFERENCE[kind]);
  const skipPy = (cls, impl, what) => { if (impl.python && !PY) { record(cls, 'SKIP', `${impl.name}: ${what}`, 'python3 not found'); return true; } return false; };

  log(`Schore conformance runner · text ${textVersion()} · protocol v1 · ${external ? 'implementation under test: given commands' : 'implementations under test: this repository\'s references'}`);
  try {
    if (classes.includes('verifier')) {
      if (external && !(verifier && vectors)) {
        record('verifier', 'FAIL', 'Verifier needs both --vectors and --verifier (spec 08 §1: §2 vectors and §3 export)', `missing ${verifier ? '--vectors' : '--verifier'}`);
      } else {
        const published = vectorsInput(V);
        const fv = freshVectors();
        const sets = [
          { name: 'published vectors, answers removed', input: published, want: vectorsAnswers(V, published) },
          { name: 'fresh vectors made for this run (throwaway key)', input: fv.input, want: fv.answers },
        ];
        sets.forEach((s, i) => writeFileSync((s.path = join(tmp, `vectors-input-${i}.json`)), JSON.stringify(s.input, null, 1)));
        for (const impl of impls('vectors', vectors)) {
          if (skipPy('verifier', impl, 'vectors')) continue;
          for (const s of sets) {
            const r = run(impl.cmd, [s.path], timeoutMs);
            let got = null;
            try { got = JSON.parse(r.stdout); } catch { /* reported below */ }
            const bad = r.status !== 0 ? [`exit ${r.status}${r.error ? ' ' + r.error.message : ''}: ${lastLine(r.stderr)}`] : compareVectors(s.want, got);
            record('verifier', bad.length ? 'FAIL' : 'PASS', `${impl.name}: ${s.name} (key id, ${s.want.items.length} items incl. 1 tampered, ${s.want.chain.length} entry hashes)`, bad.slice(0, 3).join('; '));
          }
        }
        const cases = exportCases(sampleText, V, fresh);
        cases.forEach((c, i) => writeFileSync((c.path = join(tmp, `export-${i}.ndjson`)), ndjson(c.entries)));
        for (const impl of impls('verifier', verifier)) {
          if (skipPy('verifier', impl, 'exports')) continue;
          for (const c of cases) {
            const r = run(impl.cmd, [c.path], timeoutMs);
            const ok = c.accept ? r.status === 0 : r.status !== 0 && r.status !== null;
            record('verifier', ok ? 'PASS' : 'FAIL', `${impl.name}: ${c.accept ? 'accepts' : 'refuses'} ${c.name}`, ok ? '' : `exit ${r.status}${r.error ? ' ' + r.error.message : ''}`);
          }
        }
      }
    }

    if (classes.includes('key-file')) {
      if (external) record('key-file', 'FAIL', 'Key-file reader: this runner checks only the reference implementations', 'run the key_file vectors of spec 08 §2 yourself');
      else {
        const kit = await import(pathToFileURL(at('kit/schore.mjs')).href);
        const kf = V.key_file;
        const problems = [];
        try { kit.openKeyFile(kf.file, kf.passphrase).fill(0); } catch (e) { problems.push('did not open: ' + e.message); }
        try { kit.openKeyFile(kf.file, Buffer.from(kf.passphrase_nfd_hex, 'hex').toString('utf8')).fill(0); } catch (e) { problems.push('NFD passphrase did not open: ' + e.message); }
        for (const m of kf.must_refuse) { try { kit.openKeyFile(m.file, m.passphrase).fill(0); problems.push('opened: ' + m.why); } catch { /* refused, as required */ } }
        record('key-file', problems.length ? 'FAIL' : 'PASS', `js (kit/schore.mjs): opens the key file (NFC and NFD passphrase), refuses ${kf.must_refuse.length} variants`, problems.join('; '));
        if (!PY) record('key-file', 'SKIP', 'python (reference/python): test_vectors.py', 'python3 not found');
        else {
          const r = run('python3', [at('reference/python/test_vectors.py')], timeoutMs);
          record('key-file', r.status === 0 ? 'PASS' : 'FAIL', 'python (reference/python): test_vectors.py, key_file section included', lastLine(r.stdout));
        }
      }
    }

    if (classes.includes('scorer')) {
      const samplePath = join(tmp, 'sample-ledger.ndjson');
      writeFileSync(samplePath, sampleText);
      const freshPath = join(tmp, 'fresh-ledger.ndjson');
      writeFileSync(freshPath, ndjson(fresh));
      const sample = rc.parseNdjson(sampleText);
      const sampleAsOf = randomAsOf(sample), freshAsOf = randomAsOf(fresh);
      const { compared, notCompared } = scorerCounts(X);
      const runs = [
        { name: `sample ledger at ${X.as_of} against the expected file`, path: samplePath, asOf: X.as_of, want: expectedFromFile(X), note: `; ${notCompared} further values of the expected file not compared` },
        { name: `sample ledger at random as_of ${sampleAsOf} against tools/recompute, live`, path: samplePath, asOf: sampleAsOf, want: expectedLive(sample, sampleAsOf), note: '' },
        { name: `fresh ledger (${fresh.length} entries) at random as_of ${freshAsOf} against tools/recompute, live`, path: freshPath, asOf: freshAsOf, want: expectedLive(fresh, freshAsOf), note: '' },
      ];
      if (runs[0].want && compareScores(runs[0].want, {}).compared !== compared) throw new Error('scorer counts disagree');
      for (const impl of impls('scorer', scorer)) {
        if (skipPy('scorer', impl, 'figures')) continue;
        for (const s of runs) {
          const r = run(impl.cmd, [s.path, s.asOf], timeoutMs);
          let got = null;
          try { got = JSON.parse(r.stdout); } catch { /* reported below */ }
          const res = r.status === 0 && got ? compareScores(s.want, got) : { compared: compareScores(s.want, {}).compared, bad: [`exit ${r.status}, output ${got ? 'JSON' : 'not JSON'}: ${lastLine(r.stderr)}`] };
          record('scorer', res.bad.length ? 'FAIL' : 'PASS', `${impl.name}: partial check, ${s.name}: ${res.bad.length ? 'mismatches' : 'all'} of ${res.compared} compared values${s.note}`, res.bad.slice(0, 3).join('; '));
        }
      }
    }

    if (classes.includes('ledger')) {
      if (external) record('ledger', 'FAIL', 'Ledger: this runner checks only the reference implementation', 'see spec 08 §3.4 and §4');
      else if (!process.features.typescript) record('ledger', 'SKIP', 'js reference core (reference/js)', 'this Node does not run .ts files (needs 22.18+ or 23.6+)');
      else {
        const H = await import(pathToFileURL(at('reference/js/replay.mjs')).href);
        const core = await H.loadCore();
        const entries = H.parseNdjson(sampleText);
        const { L, problems } = H.replay(core, entries);
        const ok = problems.length === 0 && L.head.hash === X.head.head_hash;
        record('ledger', ok ? 'PASS' : 'FAIL', `js reference core: replays ${entries.length} entries write by write, follow-ups re-derived, head ${L.head.hash.slice(0, 12)}…`, problems.slice(0, 3).join('; '));
        const f = H.replay(core, structuredClone(fresh));
        record('ledger', f.problems.length === 0 ? 'PASS' : 'FAIL', `js reference core: replays the fresh ledger (${fresh.length} entries)`, f.problems.slice(0, 3).join('; '));
        const tampered = exportCases(sampleText, V, fresh).filter((c) => !c.accept);
        const caught = tampered.filter((c) => H.replay(core, structuredClone(c.entries)).problems.length > 0).length;
        record('ledger', caught === tampered.length ? 'PASS' : 'FAIL', `js reference core: refuses ${caught}/${tampered.length} tampered exports`);
        const { validate } = await import(pathToFileURL(at('tools/schema/validate.mjs')).href);
        let invalid = 0;
        for (const e of [...entries, ...fresh]) if (validate('entry.schema.json', e).length) invalid++;
        const n = entries.length + fresh.length;
        record('ledger', invalid === 0 ? 'PASS' : 'FAIL', `schemas: ${n - invalid}/${n} entries (sample and fresh) valid against schemas/entry.schema.json (spec 08 §4)`);
      }
    }

    if (classes.includes('witness')) {
      if (external) record('witness', 'FAIL', 'Witness: this runner checks only the reference implementation', 'see spec 03 §7');
      else {
        const r = run(`node --test ${q(at('tests/witness.test.mjs'))}`, [], timeoutMs);
        const pass = /# pass (\d+)|ℹ pass (\d+)/.exec(r.stdout);
        record('witness', r.status === 0 ? 'PASS' : 'FAIL', `tests/witness.test.mjs scenarios (${pass ? pass[1] ?? pass[2] : '?'} passed)`);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  const failed = results.filter((r) => r.status === 'FAIL').length;
  const passed = results.filter((r) => r.status === 'PASS').length;
  const skipped = results.filter((r) => r.status === 'SKIP').length;
  const ok = failed === 0 && passed > 0;
  const partial = classes.includes('scorer') ? ' · Scorer: partial check, not a conformance result (COMPATIBLE.md)' : '';
  log(`RESULT: ${ok ? 'PASS' : 'FAIL'} · classes ${classes.join(', ')} · text ${textVersion()} · ${passed} passed, ${failed} failed, ${skipped} skipped${partial}`);
  return { ok, results };
}

const OPTIONS = ['class', 'verifier', 'vectors', 'scorer', 'timeout', 'help'];
export function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith('--')) throw new Error(`unexpected argument ${k}`);
    const name = k.slice(2);
    if (!OPTIONS.includes(name)) throw new Error(`unknown option ${k}`);
    if (name === 'help') { o.help = true; continue; }
    if (argv[i + 1] === undefined) throw new Error(`${k} needs a value`);
    o[name] = argv[++i];
  }
  if (o.timeout !== undefined && !/^[1-9][0-9]{0,5}$/.test(o.timeout)) throw new Error(`--timeout needs a whole number of seconds from 1 to 999999, got "${o.timeout}"`);
  return o;
}

const HELP = `usage: node tools/conformance/run.mjs [--class ${CLASSES.join(',')}] [--vectors "<cmd>"] [--verifier "<cmd>"] [--scorer "<cmd>"] [--timeout <seconds>]
Without --vectors/--verifier/--scorer: runs every class against this repository's reference implementations.
With them: runs the classes those commands cover (verifier: --vectors and --verifier; scorer: --scorer, a partial check).
Contracts: tools/conformance/README.md. Exit 0 = PASS, 1 = FAIL, 2 = usage error.`;

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  let a;
  try { a = parseArgs(process.argv.slice(2)); } catch (e) { process.stderr.write(e.message + '\n' + HELP + '\n'); process.exit(2); }
  if (a.help) { process.stdout.write(HELP + '\n'); process.exit(0); }
  const external = a.verifier || a.vectors || a.scorer;
  let classes = a.class ? a.class.split(',') : external ? [...(a.verifier || a.vectors ? ['verifier'] : []), ...(a.scorer ? ['scorer'] : [])] : CLASSES;
  const unknown = classes.filter((c) => !CLASSES.includes(c));
  if (unknown.length) { process.stderr.write(`unknown class ${unknown.join(', ')}\n${HELP}\n`); process.exit(2); }
  classes = CLASSES.filter((c) => classes.includes(c));
  runConformance({ classes, verifier: a.verifier, vectors: a.vectors, scorer: a.scorer, timeoutMs: a.timeout ? Number(a.timeout) * 1000 : undefined })
    .then((r) => process.exit(r.ok ? 0 : 1))
    .catch((e) => { process.stderr.write('error: ' + e.message + '\n'); process.exit(1); });
}
