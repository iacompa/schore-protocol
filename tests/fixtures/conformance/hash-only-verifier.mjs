// DELIBERATELY BROKEN stand-in for tests/conformance.test.mjs: checks seq, prev_hash and
// entry_hash, but no signature, no signer role and no checkpoint. The conformance runner must fail it.
import { readFileSync } from 'node:fs';
import { parseNdjson, entryHashOf } from '../../../tools/recompute/recompute.mjs';

let prev = '0'.repeat(64);
const entries = parseNdjson(readFileSync(process.argv[2], 'utf8'));
for (const [i, e] of entries.entries()) {
  if (e.seq !== i + 1 || e.prev_hash !== prev || entryHashOf(prev, e) !== e.entry_hash) process.exit(1);
  prev = e.entry_hash;
}
console.log('VERIFIED');
