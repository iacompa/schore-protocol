#!/usr/bin/env node
// Schore conformance runner: the checks of spec/08-conformance.md in one command.
//
//   node tools/conformance/run.mjs                          this repository's reference implementations
//   node tools/conformance/run.mjs --class verifier,scorer  only some classes
//   node tools/conformance/run.mjs --vectors "<cmd>" --verifier "<cmd>"   your Verifier
//   node tools/conformance/run.mjs --scorer "<cmd>"                       your Scorer
//
// The command contracts are in tools/conformance/README.md. Prints one line per check and
// a final RESULT line. Exit status: 0 = every check of every class run passed; 1 = any
// check failed or could not run; 2 = usage error. Node 22+, no dependencies.
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as rc from '../recompute/recompute.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const at = (p) => join(ROOT, p);
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export const CLASSES = ['verifier', 'key-file', 'scorer', 'ledger', 'witness'];
export const AS_OF = '2026-03-01T00:00:00Z';
// The values the Scorer check compares (spec 08 §3.3 item 3: the subset the repository's
// two scorers both reproduce). Every other value of the expected file is counted and
// reported as not compared.
export const TOOL_FIELDS = ['verified_jobs', 'score', 'completion_pct', 'completion_range', 'sources', 'first_party_jobs', 'independent', 'avg_seconds', 'avg_tool_calls', 'avg_tokens', 'tokens_measured_jobs'];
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
 * The exports a verifier must accept and the ones it must refuse (spec 03 §5). Each
 * negative control breaks one rule; where it says "re-hashed", the hash chain is
 * recomputed so that only that rule is broken.
 */
export function exportCases(sampleText, vectors) {
  const base = rc.parseNdjson(sampleText);
  const clone = () => structuredClone(base);
  const idx = (es, pred) => es.findIndex(pred);
  const cases = [
    { name: 'sample ledger (900 entries, SAMPLE)', accept: true, entries: base },
    { name: 'vector chain (3 entries, SAMPLE)', accept: true, entries: vectors.chain },
  ];
  {
    const es = clone(); const i = idx(es, (e) => e.kind === 'receipt');
    es[i].body.outcome = es[i].body.outcome === 'completed' ? 'blocked' : 'completed';
    cases.push({ name: 'receipt outcome edited, hashes left as they were', accept: false, entries: es });
  }
  {
    const es = clone(); const i = idx(es, (e) => e.kind === 'receipt');
    es[i].body.outcome = es[i].body.outcome === 'completed' ? 'blocked' : 'completed';
    cases.push({ name: 'receipt outcome edited, chain re-hashed (signature no longer verifies)', accept: false, entries: rehash(es, i) });
  }
  {
    const es = clone().filter((e) => e.seq !== 400);
    cases.push({ name: 'entry 400 deleted (seq gap)', accept: false, entries: es });
  }
  {
    const es = clone().filter((e) => e.seq !== 400);
    es.forEach((e, i) => { e.seq = i + 1; });
    cases.push({ name: 'entry 400 deleted, renumbered and re-hashed (checkpoints disagree)', accept: false, entries: rehash(es) });
  }
  {
    const es = clone();
    [es[500], es[501]] = [es[501], es[500]];
    cases.push({ name: 'entries 501 and 502 swapped', accept: false, entries: es });
  }
  {
    const es = clone(); const i = idx(es, (e) => e.kind === 'countersign');
    es[i].signatures[0].role = 'reviewer';
    cases.push({ name: 'countersign signed under the wrong role, re-hashed', accept: false, entries: rehash(es, i) });
  }
  {
    // A valid signature by a key that is not the source's registered key (02 §6).
    const es = clone(); const i = idx(es, (e) => e.kind === 'receipt');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pub = publicKey.export({ format: 'jwk' }).x;
    es[i].signatures = [{ role: 'source', key: pub, sig: sign(null, rc.message('receipt', es[i].body), privateKey).toString('base64url') }];
    cases.push({ name: 'receipt validly signed by an unregistered key, re-hashed', accept: false, entries: rehash(es, i) });
  }
  return cases;
}

// ------------------------------------------------------------------ vectors contract

/** Input for the vectors contract: the vectors with every answer removed, plus one tampered item. */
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
  want.items.forEach((w, i) => {
    for (const f of ['canonical', 'message_hex', 'signature_valid']) {
      if (got.items?.[i]?.[f] !== w[f]) bad.push(`items[${i}].${f}: expected ${JSON.stringify(w[f]).slice(0, 60)}, got ${JSON.stringify(got.items?.[i]?.[f])?.slice(0, 60)}`);
    }
  });
  want.chain.forEach((h, i) => { if (got.chain?.[i] !== h) bad.push(`chain[${i}]: expected ${h}, got ${JSON.stringify(got.chain?.[i])}`); });
  return bad;
}

// ------------------------------------------------------------------ scorer contract

/** Compare a scorer's output with the expected file on TOOL_FIELDS and AGENT_FIELDS. */
export function compareScores(X, got) {
  let compared = 0;
  const bad = [];
  const eq = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  for (const [tool, card] of Object.entries(X.tools)) for (const j of card.jobs) for (const f of TOOL_FIELDS) {
    compared++;
    const ours = got?.tools?.[tool]?.[j.job_type]?.[f];
    if (!eq(ours, j[f])) bad.push(`${tool}/${j.job_type}.${f}: expected ${JSON.stringify(j[f])}, got ${JSON.stringify(ours)}`);
  }
  for (const [id, a] of Object.entries(X.agents)) for (const f of AGENT_FIELDS) {
    compared++;
    const want = f === 'sources' ? a.sources?.count : a[f];
    const ours = got?.agents?.[id]?.[f];
    if (!eq(ours, want)) bad.push(`agent ${id}.${f}: expected ${JSON.stringify(want)}, got ${JSON.stringify(ours)}`);
  }
  return { compared, bad };
}
/** Values in the expected file (leaves), leaving out "about", URL fields and "businesses" (08 §3.3). */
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
  const impls = (kind, given) => (given ? [{ name: 'given command', cmd: given }] : REFERENCE[kind]);
  const skipPy = (cls, impl, what) => { if (impl.python && !PY) { record(cls, 'SKIP', `${impl.name}: ${what}`, 'python3 not found'); return true; } return false; };

  log(`Schore conformance runner · text ${textVersion()} · protocol v1 · ${external ? 'implementation under test: given commands' : 'implementations under test: this repository\'s references'}`);
  try {
    if (classes.includes('verifier')) {
      if (external && !(verifier && vectors)) {
        record('verifier', 'FAIL', 'Verifier needs both --vectors and --verifier (spec 08 §1: §2 vectors and §3 export)', `missing ${verifier ? '--vectors' : '--verifier'}`);
      } else {
        const input = vectorsInput(V);
        const inPath = join(tmp, 'vectors-input.json');
        writeFileSync(inPath, JSON.stringify(input, null, 1));
        const want = vectorsAnswers(V, input);
        for (const impl of impls('vectors', vectors)) {
          if (skipPy('verifier', impl, 'vectors')) continue;
          const r = run(impl.cmd, [inPath], timeoutMs);
          let got = null;
          try { got = JSON.parse(r.stdout); } catch { /* reported below */ }
          const bad = r.status !== 0 ? [`exit ${r.status}${r.error ? ' ' + r.error.message : ''}: ${r.stderr.trim().split('\n').slice(-1)[0] ?? ''}`] : compareVectors(want, got);
          record('verifier', bad.length ? 'FAIL' : 'PASS', `${impl.name}: vectors (key id, ${want.items.length} canonical/message/signature items incl. 1 tampered, ${want.chain.length} entry hashes)`, bad.slice(0, 3).join('; '));
        }
        const cases = exportCases(sampleText, V);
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
          record('key-file', r.status === 0 ? 'PASS' : 'FAIL', 'python (reference/python): test_vectors.py, key_file section included', r.stdout.trim().split('\n').slice(-1)[0]);
        }
      }
    }

    if (classes.includes('scorer')) {
      const exportPath = join(tmp, 'sample-ledger.ndjson');
      writeFileSync(exportPath, sampleText);
      const total = expectedValueCount(X);
      for (const impl of impls('scorer', scorer)) {
        if (skipPy('scorer', impl, 'expected values')) continue;
        const r = run(impl.cmd, [exportPath, X.as_of], timeoutMs);
        let got = null;
        try { got = JSON.parse(r.stdout); } catch { /* reported below */ }
        const { compared, bad } = r.status === 0 && got ? compareScores(X, got) : { compared: 0, bad: [`exit ${r.status}, output ${got ? 'JSON' : 'not JSON'}: ${r.stderr.trim().split('\n').slice(-1)[0] ?? ''}`] };
        record('scorer', bad.length ? 'FAIL' : 'PASS', `${impl.name}: ${compared - bad.length}/${compared} compared values match at as_of ${X.as_of}; ${total - compared} further values of the expected file not compared (08 §3.3 item 3)`, bad.slice(0, 3).join('; '));
        // Negative control: the same export at a much later as_of must move the figures
        // (spec 04 §2), so a scorer that ignores its input cannot pass.
        const later = run(impl.cmd, [exportPath, '2031-03-01T00:00:00Z'], timeoutMs);
        let g2 = null;
        try { g2 = JSON.parse(later.stdout); } catch { /* reported below */ }
        const moved = later.status === 0 && g2 && compareScores(X, g2).bad.length > 0;
        record('scorer', moved ? 'PASS' : 'FAIL', `${impl.name}: figures move when as_of moves to 2031-03-01 (input is used)`, moved ? '' : `exit ${later.status}`);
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
        const tampered = exportCases(sampleText, V).filter((c) => !c.accept);
        const caught = tampered.filter((c) => H.replay(core, structuredClone(c.entries)).problems.length > 0).length;
        record('ledger', caught === tampered.length ? 'PASS' : 'FAIL', `js reference core: refuses ${caught}/${tampered.length} tampered exports`);
        const { validate } = await import(pathToFileURL(at('tools/schema/validate.mjs')).href);
        let invalid = 0;
        for (const e of entries) if (validate('entry.schema.json', e).length) invalid++;
        record('ledger', invalid === 0 ? 'PASS' : 'FAIL', `schemas: ${entries.length - invalid}/${entries.length} entries valid against schemas/entry.schema.json (spec 08 §4)`);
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
  log(`RESULT: ${ok ? 'PASS' : 'FAIL'} · classes ${classes.join(', ')} · text ${textVersion()} · ${passed} passed, ${failed} failed, ${skipped} skipped`);
  return { ok, results };
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith('--')) throw new Error(`unexpected argument ${k}`);
    const name = k.slice(2);
    if (!['class', 'verifier', 'vectors', 'scorer', 'timeout', 'help'].includes(name)) throw new Error(`unknown option ${k}`);
    if (name === 'help') { o.help = true; continue; }
    if (argv[i + 1] === undefined) throw new Error(`${k} needs a value`);
    o[name] = argv[++i];
  }
  return o;
}

const HELP = `usage: node tools/conformance/run.mjs [--class ${CLASSES.join(',')}] [--vectors "<cmd>"] [--verifier "<cmd>"] [--scorer "<cmd>"] [--timeout <seconds>]
Without --vectors/--verifier/--scorer: runs every class against this repository's reference implementations.
With them: runs the classes those commands cover (verifier: --vectors and --verifier; scorer: --scorer).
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
