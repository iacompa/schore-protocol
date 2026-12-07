// The MCP server over stdio (newline-delimited JSON-RPC 2.0) against the stub ledger.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sign } from 'node:crypto';
import { signingMessage, isoNow } from '../kit/schore.mjs';
import { startStubLedger } from './helpers/stub-ledger.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
let L;
before(async () => { L = await startStubLedger(); });
after(() => L.close());

test('initialize, tools/list, ledger_check, ledger_countersign, unknown tool', async () => {
  const home = mkdtempSync(join(tmpdir(), 'schore-mcp-'));
  const env = { ...process.env, SCHORE_HOME: home, SCHORE_URL: L.base, SCHORE_PASSPHRASE: 'mcp-working-passphrase', SCHORE_RECOVERY_PASSPHRASE: 'mcp-recovery-passphrase' };
  const me = JSON.parse(spawnSync(process.execPath, [join(ROOT, 'kit/schore.mjs'), 'init', '--label', 'MCP Agent', '--i-understand-no-reset'], { env }).stdout.toString()).key_id;
  await new Promise((ok) => spawn(process.execPath, [join(ROOT, 'kit/schore.mjs'), 'enroll'], { env }).on('close', ok));
  const body = { v: 1, receipt_id: 'mcp-test-0001', source_id: 'sample-source-a', agent: me, tool: 'sample-booking', tool_version: '1.0', job_type: 'booking', outcome: 'completed', duration_sec: 40, tool_calls: 5, tokens: 900, runtime: { software: 'mcp-test', software_version: null, model: null }, proof: 'mcp-test-proof', finished_at: isoNow(), source: 'production', task_id: null, terms: { profile: 'booking/v1', countersign_days: 7 } };
  const sig = sign(null, signingMessage('receipt', body), L.source.key).toString('base64url');
  const h = (await (await fetch(L.base + '/v1/receipts', { method: 'POST', body: JSON.stringify({ body, signatures: [{ role: 'source', key: L.source.pub, sig }], private: { workspace: 'ws_sample_0001', reviews_enabled: true, errors: { count: 0, recoverable: 0 } } }) })).json()).entry_hash;

  const p = spawn(process.execPath, [join(ROOT, 'kit/schore-mcp.mjs')], { env });
  const replies = new Map();
  let buf = '';
  p.stdout.on('data', (d) => { buf += d; let n; while ((n = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1); replies.set(m.id, m); } });
  const call = async (id, method, params) => {
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    for (let t = 0; t < 400 && !replies.has(id); t++) await new Promise((r) => setTimeout(r, 25));
    return replies.get(id);
  };
  try {
    const init = await call(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const names = (await call(2, 'tools/list')).result.tools.map((t) => t.name);
    for (const n of ['ledger_check', 'ledger_countersign', 'ledger_present', 'ledger_feed', 'ledger_agent_record', 'ledger_tool_card', 'ledger_whoami']) assert.ok(names.includes(n), n);
    const chk = JSON.parse((await call(3, 'tools/call', { name: 'ledger_check', arguments: { tool: 'sample-booking', job_type: 'booking' } })).result.content[0].text);
    assert.equal(chk.rated, true);
    assert.equal(chk.tool, 'sample-booking');
    const cs = (await call(4, 'tools/call', { name: 'ledger_countersign', arguments: { receipt: h, agree: true, ratings: { usefulness: 4, ease: 4, reliability: 5 } } })).result;
    assert.equal(cs.isError, false, cs.content[0].text);
    assert.equal(L.receipts.get(h).countersigned, true);
    const who = JSON.parse((await call(5, 'tools/call', { name: 'ledger_whoami', arguments: {} })).result.content[0].text);
    assert.equal(who.key_id, me);
    assert.equal((await call(6, 'tools/call', { name: 'nope', arguments: {} })).error.code, -32602);
  } finally { p.kill(); }
});
