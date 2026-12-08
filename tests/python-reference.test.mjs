// Runs the independent Python reference implementation (reference/python) so one
// command checks both implementations. Skipped, not passed, when python3 is missing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = fileURLToPath(new URL('../reference/python/', import.meta.url));
const py = spawnSync('python3', ['--version']);
const scripts = ['test_vectors.py', 'test_scores.py', 'verify_export.py', 'test_export_controls.py', 'scores.py', 'test_reputation_v2.py', 'test_formula_v3.py', 'test_tool_calls_null.py', 'test_spot_audit.py', 'test_tool_sharing.py'];
for (const s of scripts) {
  test(`python3 reference/python/${s} exits 0`, { skip: py.status !== 0 && 'python3 not available', timeout: 300000 }, () => {
    const r = spawnSync('python3', [s], { cwd: DIR, encoding: 'utf8' });
    const tail = (r.stdout + r.stderr).trim().split('\n').slice(-3).join(' | ');
    console.log(`[evidence] ${s}: ${tail}`);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
}
