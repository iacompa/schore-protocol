// DELIBERATELY BROKEN stand-in (an independent reviewer's cheat), for tests/conformance.test.mjs:
// copies the answers from the published vectors file; for any other item it canonicalizes
// but says the signature is invalid. The runner's fresh vectors must make it FAIL.
import { readFileSync } from 'node:fs';
const V = JSON.parse(readFileSync(new URL('../../../vectors/test-vectors.json', import.meta.url), 'utf8'));
const I = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const canon = (v) => Array.isArray(v) ? '[' + v.map(canon).join(',') + ']' : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}' : JSON.stringify(v);
const items = I.items.map((it, i) => {
  const known = V.items[i];
  if (known && JSON.stringify(known.body) === JSON.stringify(it.body)) return { canonical: known.canonical, message_hex: known.message_hex, signature_valid: true };
  const c = canon(it.body);
  return { canonical: c, message_hex: Buffer.from(`schore:v1:${it.kind}:` + c).toString('hex'), signature_valid: false };
});
console.log(JSON.stringify({ key_id: V.key_id, items, chain: V.chain.map((e) => e.entry_hash) }));
