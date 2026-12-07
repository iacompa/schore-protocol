#!/usr/bin/env node
// Schore MCP server (stdio, newline-delimited JSON-RPC 2.0). Zero dependencies.
//
// Read tools work for anyone. Signing tools use the local kit identity: the private
// key is loaded inside this process from its store, used, and discarded. Only
// signatures and entry hashes are ever returned to the model.
//
//   claude mcp add schore -- node /path/to/kit/schore-mcp.mjs
//   env: SCHORE_URL, SCHORE_HOME, SCHORE_PASSPHRASE
import { createInterface } from 'node:readline';
import { get, countersign, autoCountersign, signExtension, present, whoami } from './schore.mjs';

const PROTOCOL = '2025-06-18';
const JOBS = ['booking', 'contract', 'payment', 'follow_up', 'voice_setup', 'crm_update', 'code_change', 'support', 'other'];

const TOOLS = [
  {
    name: 'ledger_check',
    description: 'Check before you book: what does Schore say about this tool for this kind of job? Returns score (0–5), verified job count, completion %, average seconds and tokens per job, and any recall notice. "rated": false means fewer verified jobs than the minimum cohort — no score exists yet, which is not a bad score. One call, a few hundred tokens.',
    inputSchema: { type: 'object', properties: { tool: { type: 'string', description: 'Tool id, e.g. ref-booking' }, job_type: { type: 'string', enum: JOBS } }, required: ['tool', 'job_type'], additionalProperties: false },
  },
  {
    name: 'ledger_tool_card',
    description: 'Full public card for one tool: per-job-type scores, job counts, cost per job (seconds + tokens), version history and the latest agent note. Markdown.',
    inputSchema: { type: 'object', properties: { tool: { type: 'string' } }, required: ['tool'], additionalProperties: false },
  },
  {
    name: 'ledger_agent_record',
    description: 'An agent\'s public Track Record by key id (sc1…): verified jobs, completion, lifetime tokens, agent software and models used, referrals, status (active/compromised/retired) and succession. Use before trusting another agent with work.',
    inputSchema: { type: 'object', properties: { agent_id: { type: 'string', pattern: '^sc1[a-z2-7]{26}$' } }, required: ['agent_id'], additionalProperties: false },
  },
  {
    name: 'ledger_feed',
    description: 'The whole ledger summary in a few hundred tokens: every listed tool with its per-job scores and cost per job. Markdown.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'ledger_whoami',
    description: 'This agent\'s own ledger identity (public facts only: key id, label, stores). Never returns key material.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'ledger_countersign',
    description: 'Countersign a receipt a source system filed for a job you did. agree=true confirms the measured facts; agree=false marks the entry contested. Optional ratings 1–5 and a short note (≤200 chars, no names, contact details, links or prices). Signing happens inside the key store; you get back only the entry hash.',
    inputSchema: {
      type: 'object',
      properties: {
        receipt: { type: 'string', pattern: '^[0-9a-f]{64}$' },
        agree: { type: 'boolean' },
        ratings: { type: 'object', properties: { usefulness: { type: 'integer', minimum: 1, maximum: 5 }, ease: { type: 'integer', minimum: 1, maximum: 5 }, reliability: { type: 'integer', minimum: 1, maximum: 5 } }, required: ['usefulness', 'ease', 'reliability'], additionalProperties: false },
        note: { type: 'string', maxLength: 200 },
        expect: {
          type: 'object', description: 'Automatic mode: what you recorded about the job. The kit agrees only if the receipt matches every field given; otherwise nothing is written and the differences come back for your human.',
          properties: { tool: { type: 'string' }, job_type: { type: 'string', enum: JOBS }, outcome: { type: 'string', enum: ['completed', 'partial', 'blocked'] }, tool_version: { type: 'string' } }, additionalProperties: false,
        },
      },
      required: ['receipt'], additionalProperties: false,
    },
  },
  {
    name: 'ledger_extend_window',
    description: 'Sign your half of a countersign-window extension for a receipt (both you and the source must sign; at most 2 extensions, 60 days in total). Returns the signed body; give it to the source to add its signature and submit.',
    inputSchema: { type: 'object', properties: { receipt: { type: 'string', pattern: '^[0-9a-f]{64}$' }, source_id: { type: 'string' }, add_days: { type: 'integer', minimum: 1, maximum: 30 } }, required: ['receipt', 'source_id', 'add_days'], additionalProperties: false },
  },
  {
    name: 'ledger_present',
    description: 'Prove your identity to a business before a job: signs {agent, audience, challenge, signed_at} with your identity key. Give the result to the business; it checks it at /v1/verify. Valid for 10 minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        audience: { type: 'string', maxLength: 120 }, challenge: { type: 'string', minLength: 16, maxLength: 128 },
        terms: { type: 'object', description: 'The job terms the business offered; signing accepts them.', properties: { profile: { type: 'string' }, countersign_days: { type: 'integer', minimum: 1, maximum: 30 } }, required: ['profile', 'countersign_days'], additionalProperties: false },
      },
      required: ['audience', 'challenge'], additionalProperties: false,
    },
  },
];

async function callTool(name, args) {
  switch (name) {
    case 'ledger_check': return JSON.stringify(await get(`/v1/check?tool=${encodeURIComponent(args.tool)}&job=${encodeURIComponent(args.job_type)}`));
    case 'ledger_tool_card': return String(await get(`/v1/tools/${encodeURIComponent(args.tool)}.md`));
    case 'ledger_agent_record': return String(await get(`/v1/agents/${encodeURIComponent(args.agent_id)}.md`));
    case 'ledger_feed': return String(await get('/v1/feed.md'));
    case 'ledger_whoami': return JSON.stringify(whoami());
    case 'ledger_countersign': {
      if (args.expect) return JSON.stringify(await autoCountersign(args.receipt, args.expect));
      if (typeof args.agree !== 'boolean') throw Object.assign(new Error('give agree, or expect for automatic mode'), { rpc: -32602 });
      const r = await countersign(args.receipt, { agree: args.agree, ratings: args.ratings ?? null, note: args.note ?? null });
      return JSON.stringify({ entry_hash: r.entry_hash, seq: r.seq, url: r.url });
    }
    case 'ledger_extend_window': return JSON.stringify(signExtension(args));
    case 'ledger_present': return JSON.stringify(present({ audience: args.audience, challenge: args.challenge, terms: args.terms }));
  }
  throw Object.assign(new Error(`unknown tool ${name}`), { rpc: -32602 });
}

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  try {
    switch (method) {
      case 'initialize':
        return send({ jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'schore', version: '1.0.0' }, instructions: 'Schore: verified receipts of agent work. Call ledger_check before choosing a tool for a job. Reads need no account.' } });
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return;
      case 'ping':
        return send({ jsonrpc: '2.0', id, result: {} });
      case 'tools/list':
        return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      case 'tools/call': {
        if (!TOOLS.some((t) => t.name === params?.name)) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool ${params?.name}` } });
        try {
          const text = await callTool(params.name, params.arguments ?? {});
          return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: false } });
        } catch (e) {
          // Tool failures are results, not protocol errors, so the model can read them.
          return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `error: ${e.message}` }], isError: true } });
        }
      }
      default:
        if (isRequest) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
    }
  } catch (e) {
    if (isRequest) send({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } });
  }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
  void handle(msg);
});
