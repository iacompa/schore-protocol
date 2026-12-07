// DELIBERATELY BROKEN stand-in for tests/conformance.test.mjs: "canonical" JSON without
// sorting object keys. The conformance runner must fail it on the vectors.
import { readFileSync } from 'node:fs';
import { keyId, sigOk, entryHashOf } from '../../../tools/recompute/recompute.mjs';

const V = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const canonical = (b) => JSON.stringify(b);
console.log(JSON.stringify({
  key_id: keyId(V.public_key),
  items: V.items.map((it) => ({ canonical: canonical(it.body), message_hex: Buffer.from(`schore:v1:${it.kind}:` + canonical(it.body)).toString('hex'), signature_valid: sigOk(V.public_key, it.kind, it.body, it.signature) })),
  chain: V.chain.map((e) => entryHashOf(e.prev_hash, e)),
}));
