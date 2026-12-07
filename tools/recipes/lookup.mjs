#!/usr/bin/env node
// One tool's known connection recipe, compact enough to read mid-task (a few hundred tokens).
// A tool with no recipe gets the generic signed-webhook fallback pointer instead.
//
//   node tools/recipes/lookup.mjs <catalog id> [--today YYYY-MM-DD]
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RECIPE_DIR, effectiveStatus, loadCatalog } from './validate.mjs';

export const LABEL = 'known connection recipe — not a partnership, not support';
export const BUDGET_BYTES = 1600; // about 400 tokens; lists and long strings are shortened to fit

// Shortening steps, tried in order until the result fits the budget: [max list items, max string length].
const STEPS = [[Infinity, Infinity], [8, 220], [4, 160], [2, 120], [1, 80]];
const cut = (v, items, chars) => {
  const s = (x) => (typeof x === 'string' && x.length > chars ? `${x.slice(0, chars - 1)}…` : x);
  if (!Array.isArray(v)) return s(v);
  return v.length > items ? [...v.slice(0, items).map(s), `+${v.length - items} more`] : v.map(s);
};

function compact(r, asOf, items, chars) {
  const out = { tool: r.tool, label: LABEL, status: effectiveStatus(r, asOf), checked_at: r.checked_at, job_types: r.job_types.value, preferred: r.preferred_method, why: cut(r.preference_note, items, chars), methods: [] };
  for (const m of r.methods) {
    const c = { method: m.method };
    const unverified = [];
    for (const f of ['auth', 'completion_events', 'endpoints', 'signature']) {
      c[f] = cut(m[f].value, items, chars);
      if (m[f].status !== 'verified') unverified.push(f);
    }
    if (unverified.length) c.unverified = unverified;
    c.doc = m.docs[0];
    out.methods.push(c);
  }
  if (r.job_types.status !== 'verified') out.job_types_unverified = true;
  return out;
}

/** The compact object for one tool id, within BUDGET_BYTES where shortening allows. */
export function lookup(id, { dir = RECIPE_DIR, catalog = loadCatalog(), asOf = new Date().toISOString().slice(0, 10) } = {}) {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id ?? '')) return { error: 'not a catalog id' };
  const file = join(dir, `${id}.json`);
  if (!existsSync(file)) {
    return { tool: id, in_catalog: catalog.has(id), recipe: null, fallback: 'generic-signed-webhook (recipes/generic-signed-webhook.json) or agent report + tool confirmation' };
  }
  const r = JSON.parse(readFileSync(file, 'utf8'));
  const full = JSON.stringify(compact(r, asOf, Infinity, Infinity));
  let out;
  for (const [items, chars] of STEPS) {
    out = compact(r, asOf, items, chars);
    // the "shortened" pointer counts against the budget too
    if (JSON.stringify(out) !== full) out.shortened = 'full recipe: recipes/tools/' + id + '.json';
    if (Buffer.byteLength(JSON.stringify(out)) <= BUDGET_BYTES) break;
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--today');
  const id = argv.find((a, k) => !a.startsWith("--") && (i === -1 || k !== i + 1));
  if (!id) { console.log('usage: lookup.mjs <catalog id> [--today YYYY-MM-DD]'); process.exit(2); }
  const r = lookup(id, i === -1 ? {} : { asOf: argv[i + 1] });
  console.log(JSON.stringify(r));
  process.exit(r.error ? 2 : 0);
}
