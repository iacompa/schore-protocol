// Verify an export independently: hash chain, every signature and signer role, and
// agreement with every operator-signed checkpoint it contains. A copy that disagrees
// with a checkpoint is wrong, provably. Used by the witness and by mirror checks.
// Specification: spec/03-ledger-and-integrity.md §4-§6.
import { replay, parseNdjson } from '../recompute/recompute.mjs';

export function verifyExport(exportText) {
  const entries = parseNdjson(exportText);
  const { S, problems } = replay(entries);
  const cps = entries.filter((e) => e.kind === 'checkpoint');
  const bySeq = new Map(entries.map((e) => [e.seq, e]));
  for (const cp of cps) {
    const at = bySeq.get(cp.body.seq);
    if (!at || at.entry_hash !== cp.body.head_hash) problems.push(`checkpoint at seq ${cp.seq} names head ${cp.body.head_hash.slice(0, 12)}… for seq ${cp.body.seq}, but the copy has ${at ? at.entry_hash.slice(0, 12) + '…' : 'no such entry'}`);
  }
  return { ok: problems.length === 0, entries: entries.length, head: S.head, checkpoints: cps.length, latest_checkpoint: cps.length ? cps[cps.length - 1].body : null, problems };
}
