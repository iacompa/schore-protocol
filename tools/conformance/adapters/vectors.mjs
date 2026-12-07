#!/usr/bin/env node
// Vectors contract (tools/conformance/README.md), implemented with tools/recompute.
//   node tools/conformance/adapters/vectors.mjs <vectors-input.json>
// Reads {public_key, items: [{kind, body, signature}], chain: [{seq, kind, recorded_at,
// body, signatures, prev_hash}]} and prints {key_id, items: [{canonical, message_hex,
// signature_valid}], chain: [entry_hash, ...]} as JSON.
import { readFileSync } from 'node:fs';
import { canon, keyId, message, sigOk, entryHashOf } from '../../recompute/recompute.mjs';

const V = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const out = {
  key_id: keyId(V.public_key),
  items: V.items.map((it) => ({
    canonical: canon(it.body),
    message_hex: message(it.kind, it.body).toString('hex'),
    signature_valid: sigOk(V.public_key, it.kind, it.body, it.signature),
  })),
  chain: V.chain.map((e) => entryHashOf(e.prev_hash, e)),
};
process.stdout.write(JSON.stringify(out) + '\n');
