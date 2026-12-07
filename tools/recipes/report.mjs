#!/usr/bin/env node
// Counts for the known connection recipes: researched (a recipe file exists), verified,
// unverified, stale (computed from checked_at + recheck_days), invalid, and catalog tools
// with no recipe yet. Lists every official domain a recipe adds beyond the catalog's own, for review.
//
//   node tools/recipes/report.mjs [--today YYYY-MM-DD] [--json] [--missing]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RECIPE_DIR, validateDir, effectiveStatus, loadCatalog } from './validate.mjs';

export function report({ dir = RECIPE_DIR, catalog = loadCatalog(), asOf = new Date().toISOString().slice(0, 10) } = {}) {
  const v = validateDir(dir, { catalog, asOf });
  const bad = new Set(v.invalid.map((b) => b.file));
  const counts = { catalog_tools: catalog.size, researched: v.files, verified: 0, unverified: 0, stale: 0, invalid: v.invalid.length, no_recipe: 0 };
  const have = new Set(), added_domains = [];
  for (const id of catalog.keys()) {
    const file = `${id}.json`;
    let r;
    try { r = JSON.parse(readFileSync(join(dir, file), 'utf8')); } catch { continue; }
    have.add(id);
    if (r.official_domains?.length) added_domains.push({ tool: id, domains: r.official_domains });
    if (bad.has(file)) continue;
    counts[effectiveStatus(r, asOf)]++;
  }
  const missing = [...catalog.keys()].filter((id) => !have.has(id));
  counts.no_recipe = missing.length;
  return { as_of: asOf, counts, invalid: v.invalid, added_domains, missing };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--today');
  const r = report(i === -1 ? {} : { asOf: argv[i + 1] });
  if (argv.includes('--json')) console.log(JSON.stringify(argv.includes('--missing') ? r : { ...r, missing: undefined }));
  else {
    const c = r.counts;
    console.log(`recipes as of ${r.as_of}: ${c.researched} researched of ${c.catalog_tools} catalog tools; ${c.verified} verified, ${c.unverified} unverified, ${c.stale} stale, ${c.invalid} invalid; ${c.no_recipe} tools with no recipe`);
    for (const a of r.added_domains) console.log(`review: ${a.tool} adds official domain(s) ${a.domains.join(', ')}`);
    if (argv.includes('--missing')) console.log(r.missing.join('\n'));
  }
}
