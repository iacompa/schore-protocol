#!/usr/bin/env node
// Scorer contract (tools/conformance/README.md), implemented with tools/recompute.
//   node tools/conformance/adapters/scorer.mjs <export.ndjson> <as_of>
// Prints {tools: {tool: {job_type: {...}}}, agents: {key_id: {...}}} as JSON. Exit 1 if
// the export does not verify: a scorer computes figures only from a verified chain.
import { readFileSync } from 'node:fs';
import { parseNdjson, replay, compute } from '../../recompute/recompute.mjs';

const [file, asOf] = process.argv.slice(2);
const { S, problems } = replay(parseNdjson(readFileSync(file, 'utf8')));
if (problems.length) { process.stderr.write(problems.slice(0, 5).join('\n') + '\n'); process.exit(1); }
process.stdout.write(JSON.stringify(compute(S, asOf)) + '\n');
