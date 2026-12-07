// DELIBERATELY BROKEN stand-in for tests/conformance.test.mjs: ignores the export and the
// as_of and prints the expected figures. The runner's as_of control must fail it.
import { readFileSync } from 'node:fs';

const X = JSON.parse(readFileSync(new URL('../../../vectors/sample-ledger-expected.json', import.meta.url), 'utf8'));
const tools = {};
for (const [t, card] of Object.entries(X.tools)) { tools[t] = {}; for (const j of card.jobs) tools[t][j.job_type] = j; }
const agents = {};
for (const [id, a] of Object.entries(X.agents)) agents[id] = { ...a, sources: a.sources?.count };
console.log(JSON.stringify({ tools, agents }));
