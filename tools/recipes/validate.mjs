#!/usr/bin/env node
// Validates every known connection recipe in recipes/tools/*.json (recipes/README.md).
// Checks, in order: the JSON Schema (recipes/schema/recipe.schema.json); the file name
// equals the tool id; the tool id and name are in the catalog copy (recipes/catalog-ids.json);
// every URL is https and on an official domain (the domains of the catalog homepage and
// checked_url, plus any official_domains the recipe adds; a shared host such as a code host
// counts only with the vendor's own path);
// empty lists and "n/a" signatures are used only where they mean something (see
// recipes/README.md); a null value is never "verified"; an "unverified" field has value null
// (or an empty list), never a partial or guessed value; the recipe status
// is "verified" only if every field of every method is verified; checked_at is a real date,
// not in the future; staleness is computed from checked_at + recheck_days.
//
//   node tools/recipes/validate.mjs [--dir recipes/tools] [--today YYYY-MM-DD] [--json]
// Exit 0 when every recipe is valid (stale recipes are reported, not failed), 1 otherwise.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validate as validateSchema } from '../schema/validate.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const RECIPE_DIR = join(ROOT, 'recipes/tools');
export const SCHEMA_FILE = join(ROOT, 'recipes/schema/recipe.schema.json');
export const CATALOG_FILE = join(ROOT, 'recipes/catalog-ids.json');

// Hosts where anyone can publish: they may be official only with a path (an organisation's own space).
const SHARED_HOSTS = new Set(['github.com', 'gitlab.com', 'bitbucket.org', 'medium.com', 'dev.to', 'npmjs.com', 'www.npmjs.com', 'pypi.org', 'stackoverflow.com', 'reddit.com', 'www.reddit.com', 'youtube.com', 'www.youtube.com', 'postman.com', 'www.postman.com', 'readme.io', 'gitbook.io', 'notion.site', 'substack.com']);

export function loadCatalog(file = CATALOG_FILE) {
  const c = JSON.parse(readFileSync(file, 'utf8'));
  return new Map(c.tools.map((t) => [t.id, t]));
}

const today = () => new Date().toISOString().slice(0, 10);
const dayNumber = (d) => Math.floor(Date.parse(`${d}T00:00:00Z`) / 86400000);
const isRealDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

const TWO_LEVEL = /\.(co|com|org|net|gov|ac|edu)\.[a-z]{2}$/;
/** The official domain a catalog URL implies: its registrable domain, or host/first path segment on a shared host. */
export function domainOf(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.toLowerCase();
  if (SHARED_HOSTS.has(host) || SHARED_HOSTS.has(host.replace(/^www\./, ''))) {
    const seg = u.pathname.split('/').filter(Boolean)[0];
    return seg ? `${host.replace(/^www\./, '')}/${seg}` : null;
  }
  const labels = host.split('.');
  return labels.slice(TWO_LEVEL.test(host) ? -3 : -2).join('.');
}

/** Every domain a recipe's URLs may use: catalog-derived plus the recipe's own additions. */
export function allowedDomains(recipe, entry) {
  const base = entry ? [entry.homepage, entry.checked_url].filter(Boolean).map(domainOf).filter(Boolean) : [];
  return [...new Set([...base, ...(recipe.official_domains ?? [])])];
}

/** True when url is https and its host (and path, for host/path entries) is covered by one official domain. */
export function onOfficialDomain(url, domains) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  const host = u.hostname.toLowerCase();
  return domains.some((d) => {
    const slash = d.indexOf('/');
    if (slash === -1) return host === d || host.endsWith(`.${d}`);
    const dh = d.slice(0, slash), dp = d.slice(slash);
    return host === dh && (u.pathname === dp || u.pathname.startsWith(`${dp}/`));
  });
}

/** Days since checked_at past which a recipe is stale; null if not stale. */
export function staleness(recipe, asOf = today()) {
  if (!isRealDate(recipe.checked_at ?? '')) return null;
  const due = dayNumber(recipe.checked_at) + recipe.recheck_days;
  return dayNumber(asOf) > due ? dayNumber(asOf) - due : null;
}

/** Every field status of a recipe, flattened: [{ path, status, value }]. */
export function fieldStatuses(recipe) {
  const out = [{ path: 'job_types', status: recipe.job_types?.status, value: recipe.job_types?.value }];
  (recipe.methods ?? []).forEach((m, i) => {
    for (const f of ['auth', 'completion_events', 'endpoints', 'signature']) out.push({ path: `methods[${i}](${m.method}).${f}`, status: m[f]?.status, value: m[f]?.value });
  });
  return out;
}

/** The status the fields imply: verified only if every field of every method is verified. */
export function derivedStatus(recipe) {
  const fs = fieldStatuses(recipe);
  return fs.length > 1 && fs.every((f) => f.status === 'verified') ? 'verified' : 'unverified';
}

/** The status a reader should see: stale overrides when the check window has passed. */
export function effectiveStatus(recipe, asOf = today()) {
  return staleness(recipe, asOf) !== null ? 'stale' : derivedStatus(recipe);
}

const ENDPOINT = /^(GET|POST|PUT|PATCH|DELETE) (\/\S*|https:\/\/\S*|\{[^{}]{1,40}\}\S*)( \(.{1,200}\))?$/;
/** Plain-language hints for the commonest shape errors (schema messages alone are terse). */
function shapeHints(recipe) {
  const out = [];
  for (const [i, m] of (Array.isArray(recipe?.methods) ? recipe.methods : []).entries()) {
    for (const e of Array.isArray(m?.endpoints?.value) ? m.endpoints.value : []) {
      if (typeof e !== 'string' || !ENDPOINT.test(e)) out.push(`hint methods[${i}].endpoints: "${String(e).slice(0, 80)}" must be "<METHOD> </path|https://url|{placeholder}>" with no spaces outside the braces, optionally followed by " (note)"; a webhook registered in the tool's own screens uses []`);
    }
    const ev = m?.completion_events?.value;
    if (ev !== null && ev !== undefined && !Array.isArray(ev)) out.push(`hint methods[${i}].completion_events: value must be a list of exact event names, [] or null`);
  }
  return out;
}

/** Unknown means no value: null, or an empty list (recipes/README.md, Fields and statuses). */
const isEmptyValue = (v) => v === null || (Array.isArray(v) && v.length === 0);

/** All errors for one recipe object. fileName (without directory) is checked against the tool id when given. */
export function validateRecipe(recipe, { catalog = loadCatalog(), asOf = today(), fileName = null } = {}) {
  const errs = validateSchema(SCHEMA_FILE, recipe);
  if (errs.length) return [...errs, ...shapeHints(recipe)]; // the consistency rules below assume the shape
  if (fileName !== null && fileName !== `${recipe.tool}.json`) errs.push(`file name ${fileName} does not match tool id ${recipe.tool}`);
  const entry = catalog.get(recipe.tool);
  if (!entry) errs.push(`tool id ${recipe.tool} is not in the Schore catalog`);
  else if (entry.name !== recipe.name) errs.push(`name "${recipe.name}" differs from the catalog name "${entry.name}"`);

  const domains = allowedDomains(recipe, entry);
  for (const d of recipe.official_domains ?? []) if (!d.includes('/') && SHARED_HOSTS.has(d)) errs.push(`official domain ${d} is a shared host; give the vendor's own path, e.g. ${d}/<vendor>`);
  const urls = [...recipe.sources.map((u) => ['sources', u]), ...recipe.methods.flatMap((m, i) => m.docs.map((u) => [`methods[${i}].docs`, u]))];
  for (const [where, u] of urls) if (!onOfficialDomain(u, domains)) errs.push(`${where}: ${u} is not https on an official domain (${domains.join(', ')})`);

  const names = recipe.methods.map((m) => m.method);
  if (new Set(names).size !== names.length) errs.push('a connection method is listed twice');
  if (!names.includes(recipe.preferred_method)) errs.push(`preferred_method ${recipe.preferred_method} is not one of the listed methods`);

  for (const f of fieldStatuses(recipe)) {
    if (f.value === null && f.status === 'verified') errs.push(`${f.path}: a null value cannot be verified`);
    if (f.status === 'unverified' && !isEmptyValue(f.value)) errs.push(`${f.path}: an unverified field must have value null (or an empty list), never a partial or guessed value`);
  }
  for (const [i, m] of recipe.methods.entries()) {
    const at = `methods[${i}](${m.method})`;
    const ev = m.completion_events.value, ep = m.endpoints.value;
    const pullSig = typeof m.signature.value === 'string' && /^n\/a\b/i.test(m.signature.value);
    if (m.method === 'webhook') {
      if (pullSig) errs.push(`${at}.signature: a webhook recipe needs the scheme the docs state (or null + unverified), not "n/a"`);
      if (Array.isArray(ev) && ev.length === 0) errs.push(`${at}.completion_events: a webhook recipe needs event names, not an empty list`);
    }
    if (Array.isArray(ev) && ev.length === 0 && !(Array.isArray(ep) && ep.length)) errs.push(`${at}: with no completion events the completion evidence must be given as endpoints`);
  }

  if (!isRealDate(recipe.checked_at)) errs.push(`checked_at ${recipe.checked_at} is not a real date`);
  else if (dayNumber(recipe.checked_at) > dayNumber(asOf)) errs.push(`checked_at ${recipe.checked_at} is in the future`);

  const derived = derivedStatus(recipe);
  const stale = staleness(recipe, asOf) !== null;
  if (recipe.status === 'stale' && !stale) errs.push('status is "stale" but the recipe is within its check window');
  if (recipe.status === 'verified' && derived !== 'verified') {
    const open = fieldStatuses(recipe).filter((f) => f.status !== 'verified').map((f) => f.path);
    errs.push(`status is "verified" but these fields are not: ${open.join(', ')}`);
  }
  if (recipe.status === 'unverified' && derived === 'verified') errs.push('status is "unverified" but every field is verified; mark the recipe verified');
  return errs;
}

/** Validate every recipes/tools/*.json. Returns { files, valid, invalid: [{file, errors}], stale: [{tool, days}] }. */
export function validateDir(dir = RECIPE_DIR, { catalog = loadCatalog(), asOf = today() } = {}) {
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : [];
  const invalid = [], stale = [];
  for (const f of files) {
    let r;
    try { r = JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch (e) { invalid.push({ file: f, errors: [`not JSON: ${e.message}`] }); continue; }
    const errors = validateRecipe(r, { catalog, asOf, fileName: basename(f) });
    if (errors.length) invalid.push({ file: f, errors });
    else { const d = staleness(r, asOf); if (d !== null) stale.push({ tool: r.tool, days: d }); }
  }
  return { files: files.length, valid: files.length - invalid.length, invalid, stale };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const opt = (k) => { const i = argv.indexOf(k); return i === -1 ? null : argv[i + 1]; };
  const r = validateDir(opt('--dir') ? resolve(opt('--dir')) : RECIPE_DIR, { asOf: opt('--today') ?? today() });
  if (argv.includes('--json')) console.log(JSON.stringify(r, null, 1));
  else {
    for (const b of r.invalid) for (const e of b.errors) console.log(`✗ ${b.file}: ${e}`);
    for (const s of r.stale) console.log(`· ${s.tool}: stale for ${s.days} day(s)`);
    console.log(`${r.files} recipe(s) checked: ${r.valid} valid, ${r.invalid.length} invalid, ${r.stale.length} stale`);
  }
  process.exit(r.invalid.length ? 1 : 0);
}
