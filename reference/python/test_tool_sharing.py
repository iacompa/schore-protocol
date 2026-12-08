"""spec 02 §5.1 item 3 as amended (owner decision 2026-12-08, drift row 104), checked by the Python reference
against vectors/tool-sharing.json (a SAMPLE chain and three candidate entries the JS core refuses).

Usage:  python3 reference/python/test_tool_sharing.py

  L  the chain verifies (hash links, signatures).
  V  verify_export.py layer 2: no failing rule on the chain, where a self-serve maker joins two operator-path
     sources of its tool.
  R  each candidate, appended after the chain, fails the stated rule it breaks (and the chain plus it still links).
  N  negative control: the maker's registration names a tool id another source already reported on, which the old
     rule refused.
"""

import json
import os
import sys

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import schore as S  # noqa: E402
import verify_export as V  # noqa: E402

RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append((name, bool(ok)))
    print("  %-78s %s%s" % (name, "ok" if ok else "FAILED", "" if ok or not detail else "  (%s)" % (detail,)))


def layer2_fails(entries):
    b, _ = V.layer2(entries)
    return {rule: r[2] for rule, r in b.rules.items() if r[2]}


with open(os.path.join(HERE, "..", "..", "vectors", "tool-sharing.json"), encoding="utf-8") as fh:
    X = json.load(fh)
entries = X["entries"]
_, problems = S.verify_chain(entries)
check("L chain verifies", not problems, problems[:3])
fails = layer2_fails(entries)
check("V layer 2: no failing rule on the chain (the maker joins)", not fails, fails)

DOMAIN_RULE = "source_registered: one self-serve source per proven domain"
TOOL_RULE = "source_registered: no tool id already registered to a self-serve source"
ID_RULE = "source_registered: source_id registered once"
KEY_RULE = "source_registered: source key not already in use"
want = {"new-operator-source": TOOL_RULE, "second-tool-owned": TOOL_RULE, "second-self-serve": DOMAIN_RULE,
        "legacy-domain": DOMAIN_RULE, "other-self-serve": TOOL_RULE, "duplicate-source-id": ID_RULE, "reused-key": KEY_RULE}
check("R the vector has the seven candidates", sorted(c["name"] for c in X["refused"]) == sorted(want))
for c in X["refused"]:
    es = entries + [c["entry"]]
    _, p = S.verify_chain(es)
    check("R %s: the chain plus the candidate still links" % c["name"], not p, p[:2])
    got = layer2_fails(es)
    check("R %s fails exactly: %s" % (c["name"], want[c["name"]]), got == {want[c["name"]]: 1}, sorted(got))

# The pair: a refused registration is not recorded, so a later source naming its new tool fails nothing.
es = entries + X["pair"]["entries"]
_, p = S.verify_chain(es)
check("P the chain plus the pair still links", not p, p[:2])
check("P only the refused entry fails (its new tool stays free)", layer2_fails(es) == {TOOL_RULE: 1}, sorted(layer2_fails(es)))

# Chain E of the row-104 review: a duplicate source_id must not erase the maker's ownership.
dup = next(c["entry"] for c in X["refused"] if c["name"] == "duplicate-source-id")
nxt = next(c["entry"] for c in X["refused"] if c["name"] == "new-operator-source")
es = entries + [dup, dict(nxt, seq=dup["seq"] + 1, prev_hash=dup["entry_hash"])]
got = layer2_fails(es)
check("E a duplicate source_id, then a new source naming the maker's tool: both fail", got == {ID_RULE: 1, TOOL_RULE: 1}, sorted(got))

i = next(k for k, e in enumerate(entries) if e["kind"] == "source_registered"
         and (e["body"].get("qualification") or {}).get("path") == "self_serve")
before = {t["id"] for e in entries[:i] if e["kind"] == "source_registered" for t in e["body"]["tools"]}
check("N the maker's tool id was already reported by another source (the old rule refused this)",
      any(t["id"] in before for t in entries[i]["body"]["tools"]))

failed = [n for n, ok in RESULTS if not ok]
print("%d/%d passed" % (len(RESULTS) - len(failed), len(RESULTS)))
sys.exit(1 if failed else 0)
