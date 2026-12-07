// @ts-check
// The agent's two calls with the JS kit, typed with JSDoc so that a TypeScript checker
// can verify them (this repository ships no TypeScript compiler; with TypeScript and
// @types/node installed:
// tsc --allowJs --noEmit --module nodenext --target es2022 --types node kit/examples/quickstart.mjs).
//
//   SCHORE_URL=<ledger> node kit/examples/quickstart.mjs <tool> <job_type> [<receipt_hash>]
//
// (a) checks the tool for the job type; (b) when a receipt hash is given, countersigns it
// automatically: only if the receipt names this tool and job type and says `completed`.
// Needs an identity made with `node kit/schore.mjs init` and `enroll` for (b).
import { check, autoCountersign } from '../schore.mjs';

/**
 * GET /v1/check (spec 07 §3, schemas/check-response.schema.json).
 * @typedef {{ tool: string, job: string, rated: true, label: string, score: string, verified_jobs: number,
 *   completion_pct: number, completion_range: { low: number, high: number }, sources: number,
 *   first_party_jobs: number, independent: boolean, avg_seconds: number, avg_tokens: number | null,
 *   tokens_measured_jobs: number, recall: string | null, as_of: string, formula_version: number,
 *   entry_url: string, notice?: string }} RatedCheck
 * @typedef {{ tool: string, job: string, rated: false, status: string, verified_jobs?: number,
 *   first_party_jobs?: number, independent?: boolean, min_cohort?: number, as_of?: string,
 *   entry_url?: string | null, notice?: string }} NotRatedCheck
 * @typedef {RatedCheck | NotRatedCheck} CheckResponse
 * @typedef {{ field: string, expected: unknown, got: unknown }} Mismatch
 * @typedef {{ countersigned: boolean, entry_hash?: string, seq?: number, url?: string,
 *   already?: boolean, mismatches?: Mismatch[], deadline?: string | null }} AutoCountersignResult
 */

/** @param {CheckResponse} c @returns {string} */
export function describe(c) {
  if (c.rated === false) return `${c.tool} / ${c.job}: not rated (${c.status})`;
  return `${c.tool} / ${c.job}: score ${c.score} over ${c.verified_jobs} verified jobs, completion ${c.completion_range.low}-${c.completion_range.high}%`;
}

/** @param {string[]} argv @returns {Promise<number>} */
export async function main(argv) {
  const [tool, job, receipt] = argv;
  if (!tool || !job) { process.stderr.write('usage: node kit/examples/quickstart.mjs <tool> <job_type> [<receipt_hash>]\n'); return 2; }
  /** @type {CheckResponse} */
  const c = await check(tool, job);
  process.stdout.write(describe(c) + '\n');
  if (!receipt) return 0;
  /** @type {AutoCountersignResult} */
  const r = await autoCountersign(receipt, { tool, job_type: job, outcome: 'completed' });
  process.stdout.write(JSON.stringify(r) + '\n');
  return r.countersigned ? 0 : 1;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop() ?? '')) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
