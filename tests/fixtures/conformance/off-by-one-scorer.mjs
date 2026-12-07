// DELIBERATELY BROKEN stand-in for tests/conformance.test.mjs: the reference scorer with
// one completion percentage off by one. The conformance runner must fail it.
import { readFileSync } from 'node:fs';
import { parseNdjson, replay, compute } from '../../../tools/recompute/recompute.mjs';

const [file, asOf] = process.argv.slice(2);
const out = compute(replay(parseNdjson(readFileSync(file, 'utf8'))).S, asOf);
out.tools['sample-booking'].booking.completion_pct += 1;
console.log(JSON.stringify(out));
