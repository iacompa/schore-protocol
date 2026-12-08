#!/usr/bin/env node
// Replays a Schore export through the JS reference core and prints the public figures
// in the shape of vectors/sample-ledger-expected.json.
//
// Every entry is checked before it is applied, exactly as the ledger server does on a
// write: schema (core/schema.ts), standing and every required signature
// (core/state.ts Ledger.check, at the entry's recorded_at), and the hash link (core/crypto.ts entryHash). Operator
// follow-ups (countersign_lapsed, panel_drawn, dispute_resolved, recall_notice) must be
// the ones core/automation.ts predicts at that point in the chain, at the follow-up's own
// `at` (spec 03 §1.5 item 6). And none may be missing: after each entry and the follow-ups
// right after it, no lapse, panel draw or resolution may still be due at that entry's
// recorded_at (item 7; recall notices are excluded, their timing is the operator's).
//
// Usage (Node 22.18+ or 23.6+, which run .ts files by stripping types):
//   node reference/js/replay.mjs                       # the SAMPLE ledger in vectors/
//   node reference/js/replay.mjs --export FILE --as-of 2026-03-01T00:00:00Z [--base URL]
//   node reference/js/replay.mjs --write-expected vectors/sample-ledger-expected.json
//     recomputes that file from the SAMPLE ledger, keeping its "about" line and its
//     lists of checks, release check and agents.
//   node reference/js/replay.mjs --write-expected-v2 vectors/sample-ledger-v2-expected.json
//     [--export vectors/sample-ledger-v2.ndjson]
//     recomputes the formula v2 SAMPLE expected file, keeping its "about" line, as_of and
//     "subjects" (which agents get a policy check and gaps); adds the published policies,
//     every job row (Ledger.jobs), the policy checks and the gaps (spec 04 §1.1, §11; 05 §8).
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const JOB_TYPES = ['booking', 'contract', 'payment', 'follow_up', 'voice_setup', 'crm_update', 'code_change', 'support', 'other'];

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
  // Completeness (spec 03 §1.5 item 7): once an entry's follow-ups are all in, nothing but
  // a recall notice may still be due at that entry's time. Each missing follow-up is
  // reported once, at the first entry after which it was due.
  let trigger = null;
  const reported = new Set();
  const settle = () => {
    if (!trigger) return;
    for (const f of automation.missingFollowUps(L, trigger.recorded_at)) {
      const what = `${f.kind} ${describe(f)}`;
      if (!reported.has(what)) problems.push(`after seq ${trigger.seq} (${trigger.kind}): missing follow-up ${what}`);
      reported.add(what);
    }
    trigger = null;
  };
  for (const e of entries) {
    if (e.seq === stopBefore) break;
    const followUp = automation.FOLLOW_UP_KINDS.has(e.kind);
    if (!followUp) settle();
    const at = `seq ${e.seq} (${e.kind})`;
    if (e.seq !== L.head.seq + 1) problems.push(`${at}: seq does not follow ${L.head.seq}`);
    if (e.prev_hash !== prev) problems.push(`${at}: prev_hash does not link to the previous entry`);
    const h = crypto.entryHash(e.prev_hash, { seq: e.seq, kind: e.kind, recorded_at: e.recorded_at, body: e.body, signatures: e.signatures });
    if (h !== e.entry_hash) problems.push(`${at}: entry_hash does not match its contents`);
    if (!schema.KINDS.includes(e.kind)) problems.push(`${at}: unknown kind`);
    // The entry's own recorded_at is the time it was written: clock rules (the countersign
    // deadline, window extensions) are judged at it, as the server judged them (spec 02 §3.3).
    const err = L.check(e.kind, e.body, e.signatures, e.recorded_at);
    if (err) problems.push(`${at}: ${err}`);
    if (followUp && !err && !automation.isExpectedFollowUp(L, e.kind, e.body)) problems.push(`${at}: not the follow-up core/automation.ts computes at this point`);
    // Like the server: an entry the core refuses is never folded into state.
    if (!err) L.apply(e);
    if (!followUp && !err) trigger = e;
    prev = e.entry_hash;
  }
  if (stopBefore === undefined) settle();
  return { L, problems };
}

const describe = (f) => (f.kind === 'countersign_lapsed' || f.kind === 'spot_audit_request' ? `for receipt ${f.body.receipt}` : f.kind === 'job_lapsed' ? `for start ${f.body.start}` : f.body.dispute ? `for dispute ${f.body.dispute} round ${f.body.round}` : '');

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

/** One job row (Ledger.jobs, spec 04 §1.1) in plain JSON: entry hashes in place of objects. */
export const jobRow = (j) => ({
  key: j.key, agent: j.agent, source_id: j.source_id, tool: j.tool, job_type: j.job_type, counterparty: j.counterparty, started_at: j.started_at,
  state: j.state, outcome: j.outcome, at: j.at, receipt: j.receipt?.hash ?? null, lapse: j.lapse?.hash ?? null, production: j.production, first_party: j.first_party,
});

/**
 * The figures of vectors/sample-ledger-v2-expected.json: everything figures() gives, plus the
 * published policies, every job row, the policy checks and the gaps named in `subjects`.
 * A subject with org null gets gaps without a policy (spec 05 §8 item 5).
 */
export function figuresV2(core, L, asOf, base, subjects) {
  const { policy: P } = core;
  const pub = (s) => P.findPolicy(L, s.org, s.policy_id, s.version);
  return {
    ...figures(core, L, asOf, base),
    policies: P.listPolicies(L),
    jobs: L.jobs().map(jobRow),
    policy_checks: subjects.policy_checks.map((s) => { const e = pub(s); return P.checkAgainstPolicy(L, s.agent, e.body, asOf, { published: true, entry: e.entry_hash }); }),
    gaps: subjects.gaps.map((s) => P.gaps(L, s.agent, asOf, s.org ? pub(s).body : null)),
  };
}

async function main(argv) {
  const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const root = fileURLToPath(new URL('../../', import.meta.url));
  let exportFile = arg('--export', root + 'vectors/sample-ledger.ndjson');
  const writeExpected = arg('--write-expected', null);
  const writeV2 = arg('--write-expected-v2', null);
  if (writeV2 && !argv.includes('--export')) exportFile = root + 'vectors/sample-ledger-v2.ndjson';
  const asOf = arg('--as-of', '2026-03-01T00:00:00Z');
  const base = arg('--base', 'https://schore.ai');
  const core = await loadCore();
  const { L, problems } = replay(core, parseNdjson(readFileSync(exportFile, 'utf8')));
  if (problems.length) {
    for (const p of problems) console.error(p);
    process.exit(1);
  }
  if (writeV2) {
    // Same as/of and subjects as the file already holds (vectors/generate-sample-ledger-v2.mjs --expected-skeleton makes the first one).
    const X = JSON.parse(readFileSync(writeV2, 'utf8'));
    const fig = figuresV2(core, L, X.as_of, base, X.subjects);
    writeFileSync(writeV2, JSON.stringify({ about: X.about, as_of: X.as_of, subjects: X.subjects, ...drop(fig, 'as_of') }, null, 1) + '\n');
    console.error(`wrote ${writeV2} (head seq ${L.head.seq})`);
    return;
  }
  if (writeExpected) {
    // Same lists as the file already holds, so a regenerated file differs only where figures moved.
    const X = JSON.parse(readFileSync(writeExpected, 'utf8'));
    const opts = { checks: X.checks.map((c) => ({ tool: c.tool, job: c.job })), release: X.release_check && { tool: X.release_check.tool, version: X.release_check.version }, agents: Object.keys(X.agents) };
    const fig = figures(core, L, X.as_of, base, opts);
    const { about, ...rest } = X;
    writeFileSync(writeExpected, JSON.stringify({ about, ...Object.fromEntries(Object.keys(rest).map((k) => [k, fig[k]])) }, null, 1) + '\n');
    console.error(`wrote ${writeExpected} (head seq ${L.head.seq})`);
    return;
  }
  console.log(JSON.stringify(figures(core, L, asOf, base), null, 1));
}

const drop = (o, k) => { const { [k]: _, ...rest } = o; return rest; };

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main(process.argv.slice(2));
