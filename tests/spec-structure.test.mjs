// Structure of the specification text:
// every numbered spec document has numbered sections, numbered in order, and every
// cross-reference of the form "NN §x" or "NN §x.y" in this repository points at a section
// or numbered item that exists. "02 §3.4" resolves to the heading "### 3.4" of document 02,
// or, when §3 has no such heading, to item "4." of the numbered list directly under
// "## 3.". An unprefixed "§x.y" inside a spec document refers to that same document.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SPEC = join(ROOT, 'spec');
const SELF = fileURLToPath(import.meta.url);
// spec/README.md is the index and Appendix A is a single table; neither has sections.
const UNNUMBERED = new Set(['README.md', 'appendix-a-not-in-v1.md']);

export function specDocs(dir = SPEC) {
  const docs = new Map();
  for (const f of readdirSync(dir)) {
    const m = /^(\d{2})-.*\.md$/.exec(f);
    if (m) docs.set(m[1], { file: f, text: readFileSync(join(dir, f), 'utf8') });
  }
  return docs;
}

/** Sections of one document: "3" for "## 3. …", "3.4" for "### 3.4 …", "3.4" also for item "4." under "## 3.". */
export function anchors(text) {
  const headings = [], items = new Set();
  let current = null;
  let inFence = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('```')) { inFence = !inFence; continue; }
    if (inFence) continue;
    let m;
    if ((m = /^## (\d+)\. /.exec(line))) { current = m[1]; headings.push({ level: 2, n: m[1] }); continue; }
    if ((m = /^### (\d+\.\d+) /.exec(line))) { headings.push({ level: 3, n: m[1] }); continue; }
    if (/^## /.test(line)) { current = null; headings.push({ level: 2, n: null, line }); continue; }
    if (current && (m = /^(\d+)[a-z]?\. /.exec(line))) items.add(current + '.' + m[1]);
  }
  const set = new Set(headings.filter((h) => h.n).map((h) => h.n));
  for (const i of items) set.add(i);
  return { headings, set };
}

/** Problems with numbering: no numbered "##" section, or numbers out of order. */
export function numberingProblems(docs) {
  const problems = [];
  for (const [nn, d] of docs) {
    const { headings } = anchors(d.text);
    const h2 = headings.filter((h) => h.level === 2 && h.n).map((h) => Number(h.n));
    if (!h2.length) { problems.push(`${d.file}: no numbered "## N." section`); continue; }
    h2.forEach((n, i) => { if (n !== i + 1) problems.push(`${d.file}: section ${n} is in position ${i + 1}`); });
    for (const unnumbered of headings.filter((h) => h.level === 2 && !h.n)) {
      if (!/^## Rationale \(non-normative\)$/.test(unnumbered.line)) problems.push(`${d.file}: unnumbered section "${unnumbered.line}"`);
    }
    const h3 = headings.filter((h) => h.level === 3).map((h) => h.n);
    const byParent = new Map();
    for (const n of h3) { const [p, c] = n.split('.').map(Number); byParent.set(p, [...(byParent.get(p) ?? []), c]); }
    for (const [p, cs] of byParent) {
      if (!h2.includes(p)) problems.push(`${d.file}: §${p}.${cs[0]} has no "## ${p}." parent`);
      cs.forEach((c, i) => { if (c !== i + 1) problems.push(`${d.file}: §${p}.${c} is in position ${i + 1} under §${p}`); });
    }
  }
  return problems;
}

const TEXT_EXT = /\.(md|mjs|py|ts|json)$/;
function walk(dir) {
  return readdirSync(dir).flatMap((f) => {
    if (f === '.git' || f === 'node_modules') return [];
    const p = join(dir, f);
    if (p === SELF) return []; // this file plants broken references in its negative control
    return statSync(p).isDirectory() ? walk(p) : TEXT_EXT.test(f) ? [p] : [];
  });
}

/** Every cross-reference in the repository and whether it resolves. */
export function crossReferences(root = ROOT) {
  const docs = specDocs(join(root, 'spec'));
  const index = new Map([...docs].map(([nn, d]) => [nn, anchors(d.text).set]));
  const refs = [];
  for (const path of walk(root)) {
    const rel = relative(root, path);
    const text = readFileSync(path, 'utf8');
    const own = /^spec\/(\d{2})-/.exec(rel)?.[1] ?? null;
    // Prefixed: "02 §3.4", "spec 02 §3.4", "spec/02 §3.4", "`spec/02-receipts-and-entries.md` §3.4".
    const prefixed = /(?<![\d.])(?:spec\/)?(\d{2})(?:-[a-z-]+\.md`?)? §(\d+(?:\.\d+)*)/g;
    let m;
    const seen = new Set();
    while ((m = prefixed.exec(text))) {
      seen.add(m.index + m[0].indexOf('§'));
      refs.push({ file: rel, doc: m[1], sec: m[2], ok: !!index.get(m[1])?.has(m[2]) });
    }
    if (!own) continue;
    // Unprefixed "§3.4" inside spec/NN-*.md refers to the same document, unless it follows an RFC number.
    const bare = /§(\d+(?:\.\d+)*)/g;
    while ((m = bare.exec(text))) {
      if (seen.has(m.index)) continue;
      const before = text.slice(Math.max(0, m.index - 12), m.index);
      if (/RFC \d+ $/.test(before)) continue;
      refs.push({ file: rel, doc: own, sec: m[1], ok: index.get(own).has(m[1]) });
    }
  }
  return refs;
}

test('every numbered spec document has numbered "##" sections, in order', () => {
  const docs = specDocs();
  assert.equal(docs.size, 12, 'documents 00 to 11');
  for (const f of readdirSync(SPEC).filter((f) => f.endsWith('.md'))) assert.ok(/^\d{2}-/.test(f) || UNNUMBERED.has(f), `unexpected spec file ${f}`);
  assert.deepEqual(numberingProblems(docs), []);
});

test('every "NN §x.y" cross-reference resolves to an existing section or numbered item', () => {
  const refs = crossReferences();
  const broken = refs.filter((r) => !r.ok).map((r) => `${r.file}: ${r.doc} §${r.sec}`);
  console.log(`[evidence] ${refs.length} cross-references checked, ${broken.length} broken`);
  assert.ok(refs.length > 300, `only ${refs.length} references found; the pattern may be wrong`);
  assert.deepEqual(broken, []);
});

test('negative controls: a missing section and a misnumbered document are caught', () => {
  const docs = specDocs();
  const index = anchors(docs.get('02').text).set;
  assert.ok(index.has('3.4') && index.has('1.3'), 'a heading and a numbered item resolve');
  assert.ok(!index.has('3.9') && !index.has('11'), 'sections that do not exist do not resolve');
  const broken = new Map(docs);
  broken.set('02', { file: '02-test.md', text: docs.get('02').text.replace('## 4. Canonical', '## 5. Canonical') });
  assert.ok(numberingProblems(broken).some((p) => p.includes('position 4')));
  broken.set('03', { file: '03-test.md', text: '# no sections\n' });
  assert.ok(numberingProblems(broken).some((p) => p.includes('no numbered')));
});

test('negative control: a reference to a section that does not exist is reported', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const d = mkdtempSync(join(tmpdir(), 'schore-refs-'));
  mkdirSync(join(d, 'spec'));
  writeFileSync(join(d, 'spec/02-sample.md'), '# 02\n\n## 1. One\n\n1. first\n2. second\n\n### 1.1 Sub\n\nSee §1.2 and §1.7.\n');
  writeFileSync(join(d, 'notes.md'), 'Per 02 §1.1, spec 02 §1 and `spec/02-sample.md` §3.\n');
  const refs = crossReferences(d);
  const show = (r) => `${r.file} ${r.doc} §${r.sec} ${r.ok ? 'ok' : 'broken'}`;
  assert.deepEqual(refs.map(show).sort(), [
    'notes.md 02 §1 ok', 'notes.md 02 §1.1 ok', 'notes.md 02 §3 broken',
    'spec/02-sample.md 02 §1.2 ok', 'spec/02-sample.md 02 §1.7 broken',
  ]);
});
