#!/usr/bin/env node
// Zero-dependency JSON Schema validator for the subset of draft 2020-12 that the
// schemas in ../../schemas use: type, enum, const, properties, required,
// additionalProperties (boolean), items, minItems, maxItems, minLength, maxLength
// (counted in Unicode code points, as JSON Schema requires), pattern (ECMA-262,
// unanchored), minimum, maximum, $ref (relative file + JSON pointer), allOf, anyOf,
// oneOf, not, if/then/else. Any other keyword in a schema is an error, so a schema
// can never silently rely on something this validator ignores.
//
//   node tools/schema/validate.mjs <schema file relative to schemas/> <json file> [...]
//   node tools/schema/validate.mjs --entries <export.ndjson>   every line against entry.schema.json
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SCHEMA_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../schemas');
const KNOWN = new Set(['$schema', '$id', 'title', 'description', '$defs', 'type', 'enum', 'const', 'properties', 'required', 'additionalProperties', 'items', 'minItems', 'maxItems', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', '$ref', 'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else']);

const cache = new Map();
function load(file) {
  const p = resolve(SCHEMA_DIR, file);
  if (!cache.has(p)) cache.set(p, JSON.parse(readFileSync(p, 'utf8')));
  return { doc: cache.get(p), file: relative(SCHEMA_DIR, p) };
}
function deref(ref, fromFile) {
  const [f, ptr = ''] = ref.split('#');
  const file = f ? join(dirname(fromFile), f) : fromFile;
  const { doc } = load(file);
  let node = doc;
  for (const part of ptr.split('/').filter(Boolean)) node = node[part.replace(/~1/g, '/').replace(/~0/g, '~')];
  if (node === undefined) throw new Error(`unresolvable $ref ${ref} from ${fromFile}`);
  return { node, file: relative(SCHEMA_DIR, resolve(SCHEMA_DIR, file)) };
}
const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function check(s, v, path, file, errs) {
  if (s === true || s === undefined) return;
  if (s === false) { errs.push(`${path}: not allowed`); return; }
  for (const k of Object.keys(s)) if (!KNOWN.has(k)) throw new Error(`schema ${file} uses unsupported keyword "${k}"`);
  if (s.$ref) { const d = deref(s.$ref, file); check(d.node, v, path, d.file, errs); }
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    const t = typeOf(v);
    if (!types.some((x) => x === t || (x === 'number' && t === 'integer'))) { errs.push(`${path}: expected ${types.join('|')}, got ${t}`); return; }
  }
  if (s.const !== undefined && !deepEqual(s.const, v)) errs.push(`${path}: expected ${JSON.stringify(s.const)}`);
  if (s.enum && !s.enum.some((x) => deepEqual(x, v))) errs.push(`${path}: expected one of ${s.enum.join('|')}`);
  if (typeof v === 'string') {
    const n = [...v].length;
    if (s.minLength !== undefined && n < s.minLength) errs.push(`${path}: shorter than ${s.minLength}`);
    if (s.maxLength !== undefined && n > s.maxLength) errs.push(`${path}: longer than ${s.maxLength}`);
    if (s.pattern !== undefined && !new RegExp(s.pattern, 'u').test(v)) errs.push(`${path}: does not match ${s.pattern}`);
  }
  if (typeof v === 'number') {
    if (s.minimum !== undefined && v < s.minimum) errs.push(`${path}: below ${s.minimum}`);
    if (s.maximum !== undefined && v > s.maximum) errs.push(`${path}: above ${s.maximum}`);
  }
  if (Array.isArray(v)) {
    if (s.minItems !== undefined && v.length < s.minItems) errs.push(`${path}: fewer than ${s.minItems} items`);
    if (s.maxItems !== undefined && v.length > s.maxItems) errs.push(`${path}: more than ${s.maxItems} items`);
    if (s.items !== undefined) v.forEach((x, i) => check(s.items, x, `${path}[${i}]`, file, errs));
  }
  if (typeOf(v) === 'object') {
    for (const r of s.required ?? []) if (!(r in v)) errs.push(`${path}.${r}: required`);
    for (const [k, x] of Object.entries(v)) {
      if (s.properties && k in s.properties) check(s.properties[k], x, `${path}.${k}`, file, errs);
      else if (s.additionalProperties === false) errs.push(`${path}.${k}: field not allowed`);
    }
  }
  if (s.allOf) for (const sub of s.allOf) check(sub, v, path, file, errs);
  if (s.anyOf && !s.anyOf.some((sub) => validateNode(sub, v, path, file).length === 0)) errs.push(`${path}: matches none of anyOf`);
  if (s.oneOf) {
    const n = s.oneOf.filter((sub) => validateNode(sub, v, path, file).length === 0).length;
    if (n !== 1) errs.push(`${path}: matches ${n} of oneOf (exactly 1 required)`);
  }
  if (s.not && validateNode(s.not, v, path, file).length === 0) errs.push(`${path}: matches a forbidden pattern`);
  if (s.if) {
    const ok = validateNode(s.if, v, path, file).length === 0;
    if (ok && s.then) check(s.then, v, path, file, errs);
    if (!ok && s.else) check(s.else, v, path, file, errs);
  }
}
function validateNode(s, v, path, file) { const errs = []; check(s, v, path, file, errs); return errs; }

/** Validate a value against a schema file (path relative to schemas/). Returns a list of errors; empty means valid. */
export function validate(schemaFile, value) {
  const { doc, file } = load(schemaFile);
  return validateNode(doc, value, '$', file);
}

/** Every schema file under schemas/, relative paths. */
export function schemaFiles(dir = SCHEMA_DIR) {
  const out = [];
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) out.push(...schemaFiles(p));
    else if (f.endsWith('.schema.json')) out.push(relative(SCHEMA_DIR, p));
  }
  return out.sort();
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const argv = process.argv.slice(2);
  let bad = 0, n = 0;
  if (argv[0] === '--entries') {
    for (const line of readFileSync(argv[1], 'utf8').split('\n').filter((l) => l.trim())) {
      n++;
      const errs = validate('entry.schema.json', JSON.parse(line));
      if (errs.length) { bad++; console.log(`line ${n}: ${errs.slice(0, 3).join('; ')}`); }
    }
  } else {
    const [schema, ...files] = argv;
    if (!schema || !files.length) { console.log('usage: validate.mjs <schema> <file.json> [...] | --entries <export.ndjson>'); process.exit(2); }
    for (const f of files) {
      n++;
      const errs = validate(schema, JSON.parse(readFileSync(f, 'utf8')));
      if (errs.length) { bad++; console.log(`${f}: ${errs.slice(0, 5).join('; ')}`); }
    }
  }
  console.log(`${n} checked, ${n - bad} valid, ${bad} invalid`);
  process.exit(bad ? 1 : 0);
}
