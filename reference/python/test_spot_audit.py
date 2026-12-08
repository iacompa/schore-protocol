"""Spot-audit follow-up (DRAFT, owner decision 2026-12-07; spec/12 §4 item 5), checked by the Python reference
against vectors/spot-audit.json (a SAMPLE chain and the figures the JS core computed).

Usage:  python3 reference/python/test_spot_audit.py

  L  the chain verifies; layer 2 (roles and the spot-audit rules) and layer 3 (follow-ups) report nothing.
  B  receipts recorded while the source was flagged are not counted; every receipt's status agrees with JS;
     the tool card (verified_jobs, score, label) agrees; the job rows agree under formula v1 and read under v2.
  C  receipts of the first flagged period stay not counted after the passed re-audit.
  D  no answer by the deadline (14 days, a starting value) is a failed audit.
  N  negative controls: without the flag rule 18 receipts count, not 13; a result recorded after its
     deadline, a request for a receipt the draw did not select and an agent's dispute of an audit are
     each reported by layer 2.
"""

import copy
import json
import os
import sys

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import schore as S  # noqa: E402
import scores as C  # noqa: E402
import verify_export as V  # noqa: E402

RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append((name, bool(ok)))
    print("  %-90s %s%s" % (name, "ok" if ok else "FAILED", "" if ok or not detail else "  (%s)" % (detail,)))


with open(os.path.join(HERE, "..", "..", "vectors", "spot-audit.json"), encoding="utf-8") as fh:
    X = json.load(fh)
E, entries = X["expected"], X["entries"]


def layer2_failures(es):
    b, _ = V.layer2(es)
    return {rule for rule, v in b.rules.items() if v[2] and not v[0].startswith("no rule")}


_, problems = S.verify_chain(entries)
check("L chain verifies", not problems, problems[:3])
check("L layer 2 reports nothing", not layer2_failures(entries), layer2_failures(entries))
check("L layer 3 reports nothing", not V.layer3(entries)[1], V.layer3(entries)[1][:3])

L = C.Ledger(entries)
for k, r in E["receipts"].items():
    st = L.status[r["entry"]]
    check("B %s counted=%s (python: %s)" % (k, r["counted"], st), (st == "counted") == r["counted"])
jobs, _ = L.tool_card(E["tool"], C.ts_ms(X["as_of"]))
want = E["tool_card"][0]
for f in ("verified_jobs", "score", "label", "completion_pct", "avg_seconds"):
    check("B tool card booking.%s = %s" % (f, json.dumps(want[f])), jobs["booking"].get(f) == want[f], jobs["booking"].get(f))
R = C.Reputation(L)
rows = {j["receipt"]: j["state"] for j in R.jobs()}
check("B job rows (formula v1) agree with JS", all(rows[r["entry"]] == E["jobs"][k] for k, r in E["receipts"].items()))
L2 = C.Ledger(entries)
L2.F = dict(L2.F, v=2)
R2 = C.Reputation(L2)
rows2 = {j["receipt"]: j["state"] for j in R2.jobs()}
check("B job rows read under formula v2 agree", all(rows2[r["entry"]] == ("terminal" if r["counted"] else "not_counted")
                                                     for r in E["receipts"].values()))

check("C R7..R10 not counted after the passed re-audit",
      all(L.status[E["receipts"]["R%d" % i]["entry"]] == "source flagged" for i in range(7, 11)))
check("C R11..R14 counted (recorded after the flag cleared)",
      all(L.status[E["receipts"]["R%d" % i]["entry"]] == "counted" for i in range(11, 15)))
periods = L.flags[E["source"]]
check("C/D flagged periods agree with JS",
      periods == [(p["from"], p["to"]) for p in E["spot_audits"]["flagged_periods"]], periods)
# A pass clears the flag only for a re-audit requested at or after the failure (synthetic SAMPLE audits).
fail = {"hash": "f", "seq": 1, "recorded_at": "2026-01-01T00:00:00Z", "deadline": "2026-01-15T00:00:00Z",
        "result": {"hash": "fr", "seq": 2, "recorded_at": "2026-01-02T00:00:00Z", "result": "failed"}}
early_pass = {"hash": "p", "seq": 3, "recorded_at": "2026-01-01T12:00:00Z", "deadline": "2026-01-15T12:00:00Z",
              "result": {"hash": "pr", "seq": 4, "recorded_at": "2026-01-03T00:00:00Z", "result": "passed"}}
re_audit = dict(early_pass, recorded_at="2026-01-02T12:00:00Z")
check("C a pass of a request made before the failure does not clear the flag",
      C.flag_periods([fail, early_pass], {}, {}) == [("2026-01-02T00:00:00Z", None)])
check("C a pass of a request made at or after the failure clears it",
      C.flag_periods([fail, re_audit], {}, {}) == [("2026-01-02T00:00:00Z", "2026-01-03T00:00:00Z")])
# A failure first on a tie: a second failure at the very second a re-audit passes. The re-audit was requested
# before that failure, so the flag never clears (pass first would end it there and start a new one).
fail2 = dict(fail, hash="f2", seq=7, recorded_at="2026-01-02T06:00:00Z",
             result={"hash": "f2r", "seq": 8, "recorded_at": "2026-01-03T00:00:00Z", "result": "failed"})
check("C a failure and a pass at the same second: the failure comes first, the flag does not clear",
      C.flag_periods([fail, re_audit, fail2], {}, {}) == [("2026-01-02T00:00:00Z", None)],
      C.flag_periods([fail, re_audit, fail2], {}, {}))
a5 = [a for a in E["spot_audits"]["audits"] if a["request"] == E["audits"]["a5"]][0]
check("D silent audit fails at requested_at + 14 days",
      a5["deadline"] == C.iso(C.ts_ms(a5["requested_at"]) + 14 * C.DAY_MS) and periods[-1] == (a5["deadline"], None))
check("D R17 (before the deadline) counted, R18 (after) not",
      L.status[E["receipts"]["R17"]["entry"]] == "counted" and L.status[E["receipts"]["R18"]["entry"]] == "source flagged")

# Negative controls.
off = C.Ledger(entries)
off.flags = {}
off.counted, off.not_counted, off.status = [], C.collections.Counter(), {}
for e in entries:
    if e["kind"] == "receipt":
        off._consider(e)
n_off = len([r for r in off.counted if r["tool"] == E["tool"]])
check("N without the flag rule %d receipts count, not 13" % n_off, n_off == 18)


def mutated(fn):
    es = copy.deepcopy(entries)
    fn(es)
    return layer2_failures(es)


def late_result(es):
    e = next(x for x in es if x["kind"] == "spot_audit_result")
    e["recorded_at"] = e["body"]["at"] = "2027-01-01T00:00:00Z"


check("N a result recorded after its deadline is reported",
      "spot_audit_result: recorded before the answer deadline" in mutated(late_result))


def control_request(es):
    e = next(x for x in es if x["kind"] == "spot_audit_request")
    c1 = E["receipts"]["C1"]["entry"]
    e["body"]["receipt"] = c1
    e["body"]["source_id"] = "sample-sa-control"


check("N a request for a receipt of a source without terms is reported",
      "spot_audit_request: the source has qualification terms (source_registered v2)" in mutated(control_request))


def agent_dispute(es):
    e = next(x for x in es if x["kind"] == "dispute_opened")
    e["signatures"][0]["role"] = "agent"


check("N a spot-audit dispute not signed by the source is reported",
      "dispute_opened on a spot audit: signed by the audited source" in mutated(agent_dispute))



def audit_dispute_entries(es, key):
    """The entries of the SAMPLE chain's dispute E['disputes'][key] (on a spot audit)."""
    d = E["disputes"][key]
    return d, [x for x in es if x["kind"] in ("review_decision", "dispute_resolved") and x["body"].get("dispute") == d]


def correct_decision(es):
    _, rel = audit_dispute_entries(es, "d2")
    rd = next(x for x in rel if x["kind"] == "review_decision")
    rd["body"]["decision"], rd["body"]["corrected_outcome"] = "correct", "completed"


CORRECT_RULE = "review_decision on a spot-audit dispute: uphold or remove (correct does not apply)"
check("N a correct decision on a spot-audit dispute is reported", CORRECT_RULE in mutated(correct_decision))
check("N control: the unmutated chain reports no such failure", CORRECT_RULE not in layer2_failures(copy.deepcopy(entries)))


def appeal_by(role):
    def fn(es):
        d, rel = audit_dispute_entries(es, "d2")
        res = next(x for x in rel if x["kind"] == "dispute_resolved")
        worker = next(x for x in es if x["kind"] == "identity_enrolled" and x["body"]["label"] == "Sample SA Agent")["body"]["agent_key"]
        src_key = next(x for x in es if x["kind"] == "source_registered" and x["body"]["source_id"] == E["source"])["body"]["source_key"]
        key = worker if role == "agent" else src_key
        ap = {"seq": res["seq"], "kind": "appeal", "recorded_at": res["recorded_at"], "entry_hash": "ap" * 32,
              "body": {"v": 1, "dispute": d, "by": "sample", "evidence_ref": "sample-sa-appeal", "at": res["recorded_at"]},
              "signatures": [{"role": role, "key": key, "sig": "x"}]}
        es.insert(es.index(res) + 1, ap)
    return fn


APPEAL_RULE = "appeal on a spot-audit dispute: signed by the audited source only"
check("N an appeal of a spot-audit dispute signed by the receipt's agent is reported", APPEAL_RULE in mutated(appeal_by("agent")))
check("N control: the same appeal signed by the audited source is not", APPEAL_RULE not in mutated(appeal_by("source")))


def second_open(es):
    d = E["disputes"]["d4"]
    first = next(x for x in es if x["entry_hash"] == d)
    dup = copy.deepcopy(first)
    dup["entry_hash"] = "dd" * 32
    dup["body"]["evidence_ref"] = "sample-sa-evidence-dup"
    es.insert(es.index(first) + 1, dup)


OPEN_RULE = "dispute_opened on a spot audit: no other dispute on that audit is open"
check("N a second dispute on a spot audit while one is open is reported", OPEN_RULE in mutated(second_open))
check("N control: the unmutated chain (d4 opened after nothing open on a4) does not report it", OPEN_RULE not in layer2_failures(copy.deepcopy(entries)))

# Reviewers on a spot-audit dispute: an uphold favors the operator (no party), not the receipt's agent; a remove
# favors the source (layer 3's reviewer weights, spec 04 reciprocity).
fs = V.FollowUpState()
for e in entries:
    fs.apply(e)
worker_id = next(x for x in entries if x["entry_hash"] == E["receipts"]["R11"]["entry"])["body"]["agent"]
src_kid = fs.source_kid[E["source"]]
check("disputes: no reviewer is recorded as favoring the audited receipt's agent",
      all(m.get(worker_id, 0) == 0 for m in fs.favors.values()))
d4_revs = list(fs.disputes[E["disputes"]["d4"]]["decisions"].keys())
check("disputes: the reviewers who removed the failure favored the source (control: favors are recorded)",
      len(d4_revs) > 0 and all(fs.favors.get(r, {}).get(src_kid, 0) == 1 for r in d4_revs))

failed = [n for n, ok in RESULTS if not ok]
print("%d/%d passed" % (len(RESULTS) - len(failed), len(RESULTS)))
sys.exit(1 if failed else 0)
