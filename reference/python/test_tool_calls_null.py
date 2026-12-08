"""tool_calls null = "not reported" (DRAFT, owner decision 2026-12-07; spec 02 §3, 04 §3), checked by the
Python reference against vectors/tool-calls-null.json (a SAMPLE chain and the figures the JS core computed).

Usage:  python3 reference/python/test_tool_calls_null.py

  L  the chain verifies (hash links, signatures) and holds 13 receipts with tool_calls null.
  R  recomputed here: every job type's verified_jobs, avg_tool_calls, tool_calls_measured_jobs, avg_tokens,
     tokens_measured_jobs, avg_seconds, completion_pct and score agree with the JS figures.
  N  negative control: counting a null as 0 (the old rule) changes booking's average from 7.5 to 6.3.
"""

import json
import os
import sys

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import schore as S  # noqa: E402
import scores as C  # noqa: E402

RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append((name, bool(ok)))
    print("  %-78s %s%s" % (name, "ok" if ok else "FAILED", "" if ok or not detail else "  (%s)" % (detail,)))


with open(os.path.join(HERE, "..", "..", "vectors", "tool-calls-null.json"), encoding="utf-8") as fh:
    X = json.load(fh)
entries = X["entries"]
_, problems = S.verify_chain(entries)
check("L chain verifies", not problems, problems[:3])
check("L 13 receipts have tool_calls null",
      sum(1 for e in entries if e["kind"] == "receipt" and e["body"]["tool_calls"] is None) == 13)

L = C.Ledger(entries)
jobs, _ = L.tool_card(X["expected"]["tool"], C.ts_ms(X["as_of"]))
FIELDS = ("verified_jobs", "avg_tool_calls", "tool_calls_measured_jobs", "avg_tokens", "tokens_measured_jobs",
          "avg_seconds", "completion_pct", "score")
for want in X["expected"]["jobs"]:
    got = jobs[want["job_type"]]
    for f in FIELDS:
        check("R %s.%s = %s" % (want["job_type"], f, json.dumps(want[f])), got.get(f) == want[f], "python: %r" % (got.get(f),))

# Negative control: the old rule (a missing count read as 0, divided by every receipt) gives another number.
rows = [e["body"] for e in entries if e["kind"] == "receipt" and e["body"]["job_type"] == "booking"]
old = C.tenths(C.round_half_up(10 * sum(r["tool_calls"] or 0 for r in rows), len(rows)))
check("N counting null as 0 would give %s, not %s" % (old, jobs["booking"]["avg_tool_calls"]), old != jobs["booking"]["avg_tool_calls"])

failed = [n for n, ok in RESULTS if not ok]
print("%d/%d passed" % (len(RESULTS) - len(failed), len(RESULTS)))
sys.exit(1 if failed else 0)
