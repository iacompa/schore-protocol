#!/usr/bin/env node
// A stub ledger on your own machine, for trying the agent kits (kit/README.md). SAMPLE DATA.
// It is the in-process stub the tests use (tests/helpers/stub-ledger.mjs): it checks every
// write against the JSON Schemas and the signatures, and it is NOT a conforming ledger (no
// hash chain, no follow-ups, no scoring). Nothing it holds survives a restart.
//
//   node tools/stub-ledger/stub.mjs serve [--port 3187]
//       serve on http://127.0.0.1:<port> until stopped (Ctrl-C)
//   node tools/stub-ledger/stub.mjs file-receipt [--outcome completed|partial|blocked]
//       file a SAMPLE receipt for the identity in SCHORE_HOME at the stub in SCHORE_URL,
//       signed with the SAMPLE source key, and print its receipt hash
import { startStubLedger } from '../../tests/helpers/stub-ledger.mjs';
import { sampleKey } from '../../vectors/generate-sample-ledger.mjs';
import { baseUrl, isoNow, loadConfig, signingMessage } from '../../kit/schore.mjs';
import { randomBytes, sign } from 'node:crypto';

const USAGE = 'usage: node tools/stub-ledger/stub.mjs serve [--port <n>]\n       node tools/stub-ledger/stub.mjs file-receipt [--outcome completed|partial|blocked]';
const [cmd, ...rest] = process.argv.slice(2);
const opt = (name, dflt) => { const i = rest.indexOf(`--${name}`); return i < 0 ? dflt : rest[i + 1]; };
const usage = (msg) => { console.error(`${msg}\n${USAGE}`); process.exit(2); };

if (cmd === 'serve') {
  const port = opt('port', '3187');
  if (!/^[0-9]{1,5}$/.test(port ?? '') || Number(port) > 65535) usage('--port needs a port number');
  const L = await startStubLedger({ port: Number(port) }).catch((e) => { console.error(`cannot listen on port ${port}: ${e.code ?? e.message}`); process.exit(1); });
  console.error('stub ledger, SAMPLE DATA, not a conforming ledger; stop with Ctrl-C');
  console.log(L.base);
  const stop = () => L.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} else if (cmd === 'file-receipt') {
  const outcome = opt('outcome', 'completed');
  if (!['completed', 'partial', 'blocked'].includes(outcome)) usage('--outcome must be completed, partial or blocked');
  const agent = loadConfig().key_id;
  const source = sampleKey('source-a');
  const n = randomBytes(4).toString('hex');
  const body = {
    v: 1, receipt_id: `sample-${n}`, source_id: 'sample-source-a', agent, tool: 'sample-booking', tool_version: '1.0', job_type: 'booking',
    outcome, duration_sec: 40, tool_calls: 5, tokens: null, runtime: { software: 'sample-runtime', software_version: null, model: null },
    proof: `sample-proof-${n}`, finished_at: isoNow(), source: 'production', task_id: null, terms: { profile: 'booking/v1', countersign_days: 7 },
  };
  const sig = sign(null, signingMessage('receipt', body), source.key).toString('base64url');
  const res = await fetch(baseUrl() + '/v1/receipts', {
    method: 'POST',
    body: JSON.stringify({ body, signatures: [{ role: 'source', key: source.pub, sig }], private: { workspace: 'ws_sample_0001', reviews_enabled: true, errors: { count: 0, recoverable: 0 } } }), // SAMPLE: a measured zero; a source that does not count errors sends errors: null
  });
  const out = await res.json();
  if (res.status !== 201) { console.error(`the ledger refused the receipt (${res.status}): ${out.error}`); process.exit(1); }
  console.log(out.entry_hash);
} else {
  usage(cmd ? `unknown command: ${cmd}` : 'a command is needed');
}
