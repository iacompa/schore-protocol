// DELIBERATELY BROKEN stand-in (an independent reviewer's cheat), for tests/conformance.test.mjs:
// prints the published expected file when as_of is the reference as_of, and {} otherwise.
// The runner's random as_of and fresh ledger must make it FAIL.
import { readFileSync } from 'node:fs';
const X = JSON.parse(readFileSync(new URL('../../../vectors/sample-ledger-expected.json', import.meta.url), 'utf8'));
if (process.argv[3] !== X.as_of) { console.log('{}'); process.exit(0); }
const tools = {};
for (const [t, card] of Object.entries(X.tools)) { tools[t] = {}; for (const j of card.jobs) tools[t][j.job_type] = j; }
const agents = {};
for (const [id, a] of Object.entries(X.agents)) agents[id] = { ...a, sources: a.sources?.count };
console.log(JSON.stringify({ tools, agents }));
