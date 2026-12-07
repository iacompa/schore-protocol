#!/usr/bin/env node
// Refresh recipes/catalog-ids.json from a Schore tool catalog file (the app's catalog/tools.json).
// Copies only public listing fields: id, name, homepage, checked_url.
//
//   node tools/recipes/sync-catalog.mjs <path to tools.json>
import { readFileSync, writeFileSync } from 'node:fs';
import { CATALOG_FILE } from './validate.mjs';

const src = process.argv[2];
if (!src) { console.log('usage: sync-catalog.mjs <path to tools.json>'); process.exit(2); }
const c = JSON.parse(readFileSync(src, 'utf8'));
const prev = JSON.parse(readFileSync(CATALOG_FILE, 'utf8'));
const out = { ...prev, catalog_version: c.version, catalog_updated_at: c.updated_at, tools: c.tools.map((t) => ({ id: t.id, name: t.name, homepage: t.homepage, checked_url: t.checked_url ?? null })) };
writeFileSync(CATALOG_FILE, JSON.stringify(out, null, 1) + '\n');
console.log(`${out.tools.length} catalog tools written to recipes/catalog-ids.json`);
