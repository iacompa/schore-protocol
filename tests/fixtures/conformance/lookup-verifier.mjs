// DELIBERATELY BROKEN stand-in (an independent reviewer's cheat), for tests/conformance.test.mjs:
// no hashing, no signatures; accepts a file only if it is byte-identical to the published
// sample ledger or vector chain. The runner's fresh ledger must make it FAIL.
import { readFileSync } from 'node:fs';
const R = new URL('../../../', import.meta.url);
const nd = (es) => es.map((e) => JSON.stringify(e)).join('\n') + '\n';
const sample = nd(readFileSync(new URL('vectors/sample-ledger.ndjson', R), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
const V = JSON.parse(readFileSync(new URL('vectors/test-vectors.json', R), 'utf8'));
const got = readFileSync(process.argv[2], 'utf8');
process.exit(got === sample || got === nd(V.chain) ? 0 : 1);
