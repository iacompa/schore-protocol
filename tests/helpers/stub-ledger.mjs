// A minimal in-process ledger for tests: just enough of spec/07-read-api.md to let the
// kit, the MCP server and the witness run end to end without any hosted service.
// Every write is checked against the JSON Schemas and the signer table of
// spec/02-receipts-and-entries.md §6 before it is accepted. It is NOT a conforming
// ledger (no hash chain, no follow-ups, no scoring); it only stands in for one.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { keyIdFromPub, verify } from '../../kit/schore.mjs';
import { validate } from '../../tools/schema/validate.mjs';
import { sampleKey } from '../../vectors/generate-sample-ledger.mjs';

const SAMPLE_EXPORT = new URL('../../vectors/sample-ledger.ndjson', import.meta.url);
const EXPECTED = JSON.parse(readFileSync(new URL('../../vectors/sample-ledger-expected.json', import.meta.url), 'utf8'));

export async function startStubLedger({ exportText = () => readFileSync(SAMPLE_EXPORT, 'utf8'), port = 0 } = {}) {
  const ids = new Map(); // key id -> {pub, recovery, label, type, status}
  const receipts = new Map(); // hash -> {agent, countersigned}
  const requests = []; // raw request bodies (for key-material checks)
  const source = sampleKey('source-a');
  let n = 0;
  const writes = {
    identities: (b, s) => {
      if (b.store.kind === 'one_way') return [422, 'refused: identity keys may not be born in a one-way store'];
      const ok = s.length === 2 && sigBy(s, 'agent', b.agent_key, 'identity_enrolled', b) && sigBy(s, 'recovery', b.recovery_key, 'identity_enrolled', b);
      if (!ok) return [400, 'signatures do not verify'];
      const id = keyIdFromPub(b.agent_key);
      if (ids.has(id)) return [409, 'working key already enrolled'];
      ids.set(id, { pub: b.agent_key, recovery: b.recovery_key, label: b.label, type: b.type, status: 'active' });
      return [201, { kind: 'identity_enrolled', id }];
    },
    receipts: (b, s) => {
      if (!(s.length === 1 && sigBy(s, 'source', source.pub, 'receipt', b))) return [400, 'source signature does not verify'];
      if (!ids.has(b.agent)) return [400, 'agent is not enrolled'];
      const h = (++n).toString(16).padStart(64, '0');
      receipts.set(h, { agent: b.agent, countersigned: false, body: b });
      return [201, { kind: 'receipt', entry_hash: h }];
    },
    countersign: (b, s) => {
      const r = receipts.get(b.receipt);
      if (!r) return [404, 'receipt not found'];
      if (r.agent !== b.agent) return [400, 'only the agent named on the receipt may countersign it'];
      if (r.countersigned) return [409, 'receipt already countersigned'];
      const i = ids.get(b.agent);
      if (!i || i.status !== 'active' || !(s.length === 1 && sigBy(s, 'agent', i.pub, 'countersign', b))) return [400, 'agent signature does not verify'];
      r.countersigned = true;
      return [201, { kind: 'countersign', entry_hash: (++n).toString(16).padStart(64, '0'), seq: n }];
    },
    retirements: (b, s) => {
      const i = ids.get(b.retired), succ = b.successor === null ? null : ids.get(b.successor);
      if (!i || succ === undefined) return [400, 'retired and successor must be enrolled'];
      // spec 01 §6 item 1: recovery, then (when a successor is named) the successor's working key.
      if (succ && !s.some((x) => x && x.role === 'successor')) return [400, "a retirement that names a successor needs the successor's own signature"];
      const want = succ ? 2 : 1;
      if (!(s.length === want && sigBy(s, 'recovery', i.recovery, 'retirement', b) && (!succ || sigBy(s, 'successor', succ.pub, 'retirement', b)))) return [400, 'retirement signatures do not verify'];
      i.status = b.reason === 'rotated' ? 'retired' : 'compromised';
      return [201, { kind: 'retirement' }];
    },
  };
  const sigBy = (sigs, role, pub, kind, body) => { const x = sigs.find((y) => y.role === role); return !!x && x.key === pub && verify(pub, kind, body, x.sig); };
  const KIND = { identities: 'identity_enrolled', receipts: 'receipt', countersign: 'countersign', retirements: 'retirement' };

  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    if (body) requests.push(body);
    const url = new URL(req.url, 'http://stub');
    const send = (status, data, type = 'application/json') => { res.writeHead(status, { 'content-type': type }); res.end(type === 'application/json' ? JSON.stringify(data) : data); };
    const m = /^\/v1\/([a-z-]+)$/.exec(url.pathname);
    if (req.method === 'POST' && m && writes[m[1]]) {
      const p = JSON.parse(body);
      const errs = [...validate('write-request.schema.json', p), ...validate(`body/${KIND[m[1]]}.schema.json`, p.body ?? null)];
      if (errs.length) return send(400, { error: errs.join('; ') });
      const [status, out] = writes[m[1]](p.body, p.signatures);
      return send(status, typeof out === 'string' ? { error: out } : out);
    }
    if (req.method === 'POST' && url.pathname === '/v1/verify') {
      const b = JSON.parse(body);
      const errs = validate('verify-request.schema.json', b);
      if (errs.length) return send(400, { error: errs.join('; ') });
      const i = ids.get(b.agent);
      const p = { agent: b.agent, audience: b.audience, challenge: b.challenge, signed_at: b.signed_at };
      if (!i) return send(200, { valid: false, reason: 'no enrolled identity with this key id' });
      if (Math.abs(Date.now() - Date.parse(b.signed_at)) > 10 * 60_000) return send(200, { valid: false, reason: 'signature is older than 10 minutes' });
      if (!verify(i.pub, 'presentation', p, b.signature)) return send(200, { valid: false, reason: 'signature does not verify' });
      if (i.status !== 'active') return send(200, { valid: false, reason: `identity is ${i.status}` });
      return send(200, { valid: true, agent: b.agent, label: i.label });
    }
    if (url.pathname === '/v1/check') return send(200, EXPECTED.checks.find((c) => c.tool === url.searchParams.get('tool') && c.job === url.searchParams.get('job')) ?? { tool: url.searchParams.get('tool'), job: url.searchParams.get('job'), rated: false, status: 'unknown tool' });
    const en = /^\/v1\/entries\/([0-9a-f]{64})$/.exec(url.pathname);
    if (en) {
      const r = receipts.get(en[1]);
      return r ? send(200, { kind: 'receipt', body: r.body, countersign: r.countersigned ? { agree: true } : null, countersign_deadline: null }) : send(404, { error: 'no entry with this hash' });
    }
    if (url.pathname === '/v1/feed.md') return send(200, '# Schore feed (stub, SAMPLE DATA)\n', 'text/markdown');
    if (url.pathname === '/v1/export') return send(200, exportText(), 'application/x-ndjson');
    const a = /^\/v1\/agents\/(sc1[a-z2-7]{26})\.json$/.exec(url.pathname);
    if (a) {
      const i = ids.get(a[1]);
      return i ? send(200, { id: a[1], label: i.label, type: i.type, status: i.status, public_key: i.pub, recovery_public_key: i.recovery }) : send(404, { error: 'unknown identity' });
    }
    send(404, { error: 'not found' });
  });
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(port, '127.0.0.1', ok); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, ids, receipts, requests, source, close: () => new Promise((ok) => server.close(ok)) };
}
