#!/usr/bin/env node
// Replays a Schore export through the JS reference core and prints the public figures
// in the shape of vectors/sample-ledger-expected.json.
//
// Every entry is checked before it is applied, exactly as the ledger server does on a
// write: schema (core/schema.ts), standing and every required signature
// (core/state.ts Ledger.check), and the hash link (core/crypto.ts entryHash). Operator
// follow-ups (panel_drawn, dispute_resolved, recall_notice) must be the ones
// core/automation.ts predicts at that point in the chain.
//
// Usage (Node 22.18+ or 23.6+, which run .ts files by stripping types):
//   node reference/js/replay.mjs                       # the SAMPLE ledger in vectors/
//   node reference/js/replay.mjs --export FILE --as-of 2026-03-01T00:00:00Z [--base URL]
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const JOB_TYPES = ['booking', 'contract', 'payment', 'follow_up', 'voice_setup', 'crm_update', 'other'];
const FOLLOW_UPS = new Set(['panel_drawn', 'dispute_resolved', 'recall_notice']);

/** Loads the seven core modules from a directory (default: this folder's core/). */
export async function loadCore(dir = new URL('./core/', import.meta.url)) {
  const base = dir instanceof URL ? dir : pathToFileURL(dir.endsWith('/') ? dir : dir + '/');
  const m = {};
  for (const name of ['crypto', 'schema', 'formula', 'state', 'views', 'automation', 'policy']) m[name] = await import(new URL(name + '.ts', base).href);
  return m;
}

export const parseNdjson = (text) => text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

/**
 * Replays entries in order. Returns the folded Ledger and every problem found (empty when
 * the chain is sound). `stopBefore` (a seq) returns the state just before that entry.
 */
export function replay(core, entries, { stopBefore } = {}) {
  const { crypto, state, automation, schema } = core;
  const L = new state.Ledger();
  const problems = [];
  let prev = crypto.GENESIS_PREV;
  for (const e of entries) {
    if (e.seq === stopBefore) break;
    const at = `seq ${e.seq} (${e.kind})`;
    if (e.seq !== L.head.seq + 1) problems.push(`${at}: seq does not follow ${L.head.seq}`);
    if (e.prev_hash !== prev) problems.push(`${at}: prev_hash does not link to the previous entry`);
    const h = crypto.entryHash(e.prev_hash, { seq: e.seq, kind: e.kind, recorded_at: e.recorded_at, body: e.body, signatures: e.signatures });
    if (h !== e.entry_hash) problems.push(`${at}: entry_hash does not match its contents`);
    if (!schema.KINDS.includes(e.kind)) problems.push(`${at}: unknown kind`);
    const err = L.check(e.kind, e.body, e.signatures);
    if (err) problems.push(`${at}: ${err}`);
    if (FOLLOW_UPS.has(e.kind)) {
      const predicted = automation.followUps(L, e.body.at).filter((f) => f.kind === e.kind).map((f) => crypto.canonical(f.body));
      if (!predicted.includes(crypto.canonical(e.body))) problems.push(`${at}: not the follow-up core/automation.ts computes at this point`);
    }
    // Like the server: an entry the core refuses is never folded into state.
    if (!err) L.apply(e);
    prev = e.entry_hash;
  }
  return { L, problems };
}

/**
 * The figures of vectors/sample-ledger-expected.json, from core/views.ts. `checks` and
 * `release` say which check calls and which release check to compute; by default all
 * tools x all job types plus one unknown tool, every enrolled identity, and no release check.
 */
export function figures(core, L, asOf, base, { checks, release, agents } = {}) {
  const { views } = core;
  const tools = Object.fromEntries([...L.tools.keys()].sort().map((t) => [t, views.toolCard(L, t, asOf)]));
  const agentIds = agents ?? [...L.identities.keys()];
  const out = {
    as_of: asOf,
    head: { seq: L.head.seq, head_hash: L.head.hash },
    formula_version: L.formula.version,
    tools,
    agents: Object.fromEntries(agentIds.map((id) => [id, views.agentRecord(L, id, asOf, base)])),
    sources: Object.fromEntries(views.listSources(L, asOf, base).map((s) => [s.source, s])),
    checks: (checks ?? [...Object.keys(tools), 'unknown-tool'].flatMap((t) => JOB_TYPES.map((j) => ({ tool: t, job: j })))).map((c) => views.check(L, c.tool, c.job, asOf, base)),
    stats: views.stats(L),
  };
  if (release) out.release_check = views.releaseCheck(L, release.tool, release.version, release.against);
  return out;
}

async function main(argv) {
  const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const exportFile = arg('--export', root + 'vectors/sample-ledger.ndjson');
  const asOf = arg('--as-of', '2026-03-01T00:00:00Z');
  const base = arg('--base', 'https://schore.ai');
  const core = await loadCore();
  const { L, problems } = replay(core, parseNdjson(readFileSync(exportFile, 'utf8')));
  if (problems.length) {
    for (const p of problems) console.error(p);
    process.exit(1);
  }
  console.log(JSON.stringify(figures(core, L, asOf, base), null, 1));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main(process.argv.slice(2));
