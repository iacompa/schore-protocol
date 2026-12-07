"""Scorer contract (tools/conformance/README.md), implemented with reference/python.

  python3 tools/conformance/adapters/scorer.py <export.ndjson> <as_of>

Prints {tools: {tool: {job_type: {...}}}, agents: {key_id: {...}}} as JSON. Exits 1 if
the export does not verify. Python 3.10+, standard library only.
"""
import json
import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "reference", "python"))
import schore as S  # noqa: E402
import scores as C  # noqa: E402

TOOL_FIELDS = ("verified_jobs", "score", "completion_pct", "completion_range", "sources", "first_party_jobs",
               "independent", "avg_seconds", "avg_tool_calls", "avg_tokens", "tokens_measured_jobs",
               "tool_calls_measured_jobs")


def main(path, as_of):
    with open(path, encoding="utf-8") as fh:
        entries = [S.parse_json(ln) for ln in fh.read().splitlines() if ln.strip()]
    _, problems = S.verify_chain(entries)
    if problems:
        sys.stderr.write("\n".join(problems[:5]) + "\n")
        return 1
    L = C.Ledger(entries)
    t = C.ts_ms(as_of)
    tools = {}
    for tool in sorted({r["tool"] for r in L.production()}):
        jobs, _ = L.tool_card(tool, t)
        tools[tool] = {jt: {f: row.get(f) for f in TOOL_FIELDS} for jt, row in jobs.items()}
    agents = {}
    for e in entries:
        if e["kind"] == "identity_enrolled":
            kid = S.key_id(S.b64url_decode(e["body"]["agent_key"], 32))
            rec = L.agent_record(kid, t)
            agents[kid] = {"verified_jobs": rec["verified_jobs"], "completion_pct": rec["completion_pct"],
                           "completion_range": rec["completion_range"], "score": rec["score"],
                           "sources": rec["sources.count"]}
    sys.stdout.write(json.dumps({"as_of": as_of, "tools": tools, "agents": agents}) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2]))
