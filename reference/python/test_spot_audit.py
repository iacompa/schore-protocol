"""Spot-audit follow-up (DRAFT, owner decisions 2026-12-07; spec/12 §4 item 5), checked by the Python reference
against vectors/spot-audit.json (a SAMPLE chain and the figures the JS core computed).

Usage:  python3 reference/python/test_spot_audit.py

  L    the chain verifies; layer 2 (roles and the spot-audit rules) and layer 3 (follow-ups) report nothing.
  5.1  every drawn receipt's request is re-derived as a follow-up; a missing one, and a request for a receipt
       the draw did not select, are reported.
  B    receipts recorded while the source was flagged are not counted; every receipt's status agrees with JS;
       the tool card agrees; the job rows agree under formula v1 and read under v2.
  C    only a re-audit requested at or after the failure clears the flag; a failure first on a tie.
  D    no answer by the deadline (14 days, a starting value) is a failed audit.
  5.4  a job that finished while flagged is not counted, even recorded after the flag cleared.
  5.6  a failed audit restarts probation; each request's draw is judged with the probation as it stood then.
  5.7  one dispute per audit; an appeal by the audited source or the operator, once.
  N    negative controls for each rule above.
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
    print("  %-96s %s%s" % (name, "ok" if ok else "FAILED", "" if ok or not detail else "  (%s)" % (detail,)))


with open(os.path.join(HERE, "..", "..", "vectors", "spot-audit.json"), encoding="utf-8") as fh:
    X = json.load(fh)
E, entries = X["expected"], X["entries"]
RC = E["receipts"]
DRAWN = ["R1", "R2", "R3", "R4", "H1", "R5", "R6", "R8", "R9"]
NOT_DRAWN = ["R7", "R10", "C1", "C2", "C3"]


def layer2_failures(es):
    b, _ = V.layer2(es)
    return {rule for rule, v in b.rules.items() if v[2] and not v[0].startswith("no rule")}


def mutated(fn, es=None):
    es = copy.deepcopy(entries if es is None else es)
    fn(es)
    return es


def by_hash(es, h):
    return next(x for x in es if x["entry_hash"] == h)


def statuses(L):
    return {k: L.status[r["entry"]] for k, r in RC.items()}


_, problems = S.verify_chain(entries)
check("L chain verifies", not problems, problems[:3])
check("L layer 2 reports nothing", not layer2_failures(entries), layer2_failures(entries))
counts, l3 = V.layer3(entries)
check("L layer 3 reports nothing", not l3, l3[:3])

# 5.1: every drawn receipt gets its request as a follow-up.
check("5.1 layer 3 re-derives all 9 requests as follow-ups",
      counts[("spot_audit_request", True)] == 9 and counts[("spot_audit_request", False)] == 0, dict(counts))
check("5.1 drawn receipts have a request, the others none",
      all(RC[k]["requested"] for k in DRAWN) and not any(RC[k]["requested"] for k in NOT_DRAWN))
cs1 = next(i for i, x in enumerate(entries) if x["kind"] == "countersign" and x["body"]["receipt"] == RC["R1"]["entry"])
skipped = [x for x in entries[: cs1 + 1] if x["entry_hash"] != E["audits"]["R1"]]
_, l3s = V.layer3(skipped)
check("N 5.1 a drawn receipt with no request is a missing follow-up",
      any("missing follow-up spot_audit_request for receipt %s" % RC["R1"]["entry"] in p for p in l3s), l3s[:2])
check("N 5.1 control: the same prefix with the request reports nothing", not V.layer3(entries[: cs1 + 1])[1])


def request_for_r7(es):
    r7 = es.index(by_hash(es, RC["R7"]["entry"]))
    tmpl = by_hash(es, E["audits"]["R6"])
    rq = copy.deepcopy(tmpl)
    rq["entry_hash"] = "77" * 32
    rq["recorded_at"] = rq["body"]["at"] = es[r7]["recorded_at"]
    rq["body"]["receipt"] = RC["R7"]["entry"]
    es.insert(r7 + 1, rq)


es7 = mutated(request_for_r7)
check("N 5.1 a request for a receipt the draw did not select (R7): layer 2",
      any(r.startswith("spot_audit_request: the public draw selected") for r in layer2_failures(es7)))
check("N 5.1 ... and layer 3 (not the follow-up the rules compute)",
      any("(spot_audit_request): not the follow-up" in p for p in V.layer3(es7)[1]))

# B: counting.
L = C.Ledger(entries)
for k, r in RC.items():
    st = L.status[r["entry"]]
    check("B %s counted=%s (python: %s)" % (k, r["counted"], st), (st == "counted") == r["counted"])
jobs, _ = L.tool_card(E["tool"], C.ts_ms(X["as_of"]))
want = E["tool_card"][0]
for f in ("verified_jobs", "score", "label", "completion_pct", "avg_seconds"):
    check("B tool card booking.%s = %s" % (f, json.dumps(want[f])), jobs["booking"].get(f) == want[f], jobs["booking"].get(f))
R = C.Reputation(L)
rows = {j["receipt"]: j["state"] for j in R.jobs()}
check("B job rows (formula v1) agree with JS", all(rows[r["entry"]] == E["jobs"][k] for k, r in RC.items()))
L2 = C.Ledger(entries)
L2.F = dict(L2.F, v=2)
rows2 = {j["receipt"]: j["state"] for j in C.Reputation(L2).jobs()}
check("B job rows read under formula v2 agree", all(rows2[r["entry"]] == ("terminal" if r["counted"] else "not_counted")
                                                     for r in RC.values()))


def recount(L, flagged=None):
    if flagged is not None:
        L.flagged = flagged
    L.counted, L.not_counted, L.status = [], C.collections.Counter(), {}
    for e in entries:
        if e["kind"] == "receipt":
            L._consider(e)
            L.status[e["entry_hash"]] = "counted" if L.counted and L.counted[-1]["hash"] == e["entry_hash"] else L._last_reason
    return L


off = recount(C.Ledger(entries), lambda e: False)
n_off = len([r for r in off.counted if r["tool"] == E["tool"]])
check("N B without the flag rule %d receipts count, not 8" % n_off, n_off == 11)

# C: flagged periods.
periods = L.flags[E["source"]]
check("C flagged periods agree with JS", periods == [(p["from"], p["to"]) for p in E["spot_audits"]["flagged_periods"]], periods)
fail = {"hash": "f", "seq": 1, "recorded_at": "2026-01-01T00:00:00Z", "deadline": "2026-01-15T00:00:00Z",
        "result": {"hash": "fr", "seq": 2, "recorded_at": "2026-01-02T00:00:00Z", "result": "failed"}}
early_pass = {"hash": "p", "seq": 3, "recorded_at": "2026-01-01T12:00:00Z", "deadline": "2026-01-15T12:00:00Z",
              "result": {"hash": "pr", "seq": 4, "recorded_at": "2026-01-03T00:00:00Z", "result": "passed"}}
re_audit = dict(early_pass, recorded_at="2026-01-02T12:00:00Z")
check("N C a pass of a request made before the failure does not clear the flag",
      C.flag_periods([fail, early_pass], {}, {}) == [("2026-01-02T00:00:00Z", None)])
check("C a pass of a request made at or after the failure clears it",
      C.flag_periods([fail, re_audit], {}, {}) == [("2026-01-02T00:00:00Z", "2026-01-03T00:00:00Z")])
fail2 = dict(fail, hash="f2", seq=7, recorded_at="2026-01-02T06:00:00Z",
             result={"hash": "f2r", "seq": 8, "recorded_at": "2026-01-03T00:00:00Z", "result": "failed"})
check("C a failure and a pass at the same second: the failure comes first, the flag does not clear",
      C.flag_periods([fail, re_audit, fail2], {}, {}) == [("2026-01-02T00:00:00Z", None)],
      C.flag_periods([fail, re_audit, fail2], {}, {}))

# D: silence.
a6 = [a for a in E["spot_audits"]["audits"] if a["request"] == E["audits"]["R6"]][0]
check("D silent audit fails at requested_at + 14 days",
      a6["deadline"] == C.iso(C.ts_ms(a6["requested_at"]) + 14 * C.DAY_MS) == E["failures"]["F2"] == periods[1][0])
check("D R7 (before the deadline) counted, R8 (after) not",
      L.status[RC["R7"]["entry"]] == "counted" and L.status[RC["R8"]["entry"]] == "source flagged")


def late_result(es):
    e = next(x for x in es if x["kind"] == "spot_audit_result")
    e["recorded_at"] = e["body"]["at"] = "2027-01-01T00:00:00Z"


check("N D a result recorded after its deadline is reported",
      "spot_audit_result: recorded before the answer deadline" in layer2_failures(mutated(late_result)))

# 5.4: judged by finish time too.
h1 = RC["H1"]
check("5.4 H1 recorded after the flag cleared, its job finished while flagged: not counted",
      h1["recorded_at"] >= periods[0][1] and periods[0][0] <= h1["finished_at"] < periods[0][1]
      and L.status[h1["entry"]] == "source flagged")
ps = L.flags[E["source"]]
rec_only = recount(C.Ledger(entries), lambda e: any(f <= e["recorded_at"] and (to is None or e["recorded_at"] < to)
                                                    for f, to in ps))
check("N 5.4 judged by recorded time alone, H1 would count", rec_only.status[h1["entry"]] == "counted")
fs_now = V.FollowUpState()
for e in entries:
    fs_now.apply(e)
check("5.4 layer 3 reads H1 as flagged too", fs_now.flagged(fs_now.receipts[h1["entry"]]) is True)

# 5.6: return to probation.
pp = [(p["from"], p["to"]) for p in E["spot_audits"]["probation_periods"]]
check("5.6 probation periods agree with JS", L.probation[E["source"]] == pp, L.probation[E["source"]])
check("5.6 a probation from each failure (F1, F2), probation_days long",
      [p[0] for p in pp[1:]] == [E["failures"]["F1"], E["failures"]["F2"]]
      and all(C.ts_ms(b) - C.ts_ms(a) == E["probation_days"] * C.DAY_MS for a, b in pp))
real_pp = C.probation_periods
C.probation_periods = lambda reg, audits, ds, dt: real_pp(reg, [], ds, dt)  # only the first probation
try:
    fl = layer2_failures(entries)
    l3_first = V.layer3(entries)[1]
finally:
    C.probation_periods = real_pp
check("N 5.6 with only the first probation, layer 2 reports R6/R8/R9's requests as not drawn",
      any(r.startswith("spot_audit_request: the public draw selected") for r in fl), fl)
check("N 5.6 ... and layer 3 reports them as not computed", sum("(spot_audit_request): not the follow-up" in p for p in l3_first) == 3,
      l3_first[:3])


def remove_final(es):
    """Drop the operator's appeal of d6 and what followed it: d6 stays resolved `remove`."""
    ap = next(x for x in es if x["kind"] == "appeal" and x["body"]["dispute"] == E["disputes"]["d6"])
    del es[es.index(ap):]


Lr = C.Ledger(mutated(remove_final))
check("5.6 a removed failure restarts no probation (d6 resolved remove, before the operator's appeal)",
      [p for p in Lr.probation[E["source"]] if p[0] <= Lr.entries[-1]["recorded_at"]] == pp[:2],
      Lr.probation[E["source"]])
# R8 was drawn in F2's probation, before d6 removed F2: its request was drawn as the chain stood then, so it is
# folded (and its audit counts) even though, judged by the final dispute state, R8 would not be drawn.
check("5.6 a request is judged as of when it was recorded: R8's request stays after d6 later removes F2",
      E["audits"]["R8"] in Lr.audits, sorted(Lr.audits)[:3])

def before_round2(es):
    """Stop just before d6's round-2 resolution: the operator has appealed, its panel is drawn, nothing decided."""
    r2 = next(x for x in es if x["kind"] == "dispute_resolved" and x["body"]["dispute"] == E["disputes"]["d6"]
              and x["body"]["round"] == 2)
    del es[es.index(r2):]


Lp = C.Ledger(mutated(before_round2))
check("5.7 a pending appeal changes nothing: the removed failure stays void until round 2 decides",
      [p for p in Lp.probation[E["source"]] if p[0] <= Lp.entries[-1]["recorded_at"]] == pp[:2]
      and len([p for p in Lp.flags[E["source"]] if p[0] <= Lp.entries[-1]["recorded_at"]]) == 1, Lp.probation[E["source"]])
fs_p = V.FollowUpState()
for e in Lp.entries:
    fs_p.apply(e)
check("5.7 ... layer 3 agrees (R8 counts while the appeal is pending)", fs_p.counted(fs_p.receipts[RC["R8"]["entry"]]) is True)

# 5.7: one dispute per audit; one appeal by either side.
ONE_RULE = "dispute_opened on a spot audit: one dispute per audit (appeal the decision instead)"


def second_dispute(es):
    first = by_hash(es, E["disputes"]["d3"])
    dup = copy.deepcopy(first)
    dup["entry_hash"] = "dd" * 32
    dup["body"]["evidence_ref"] = "sample-sa-evidence-dup"
    dup["recorded_at"] = dup["body"]["at"] = es[-1]["recorded_at"]
    es.append(dup)


check("N 5.7 a second dispute on an audit (after the first was resolved and appealed) is reported",
      ONE_RULE in layer2_failures(mutated(second_dispute)))
check("5.7 control: the unmutated chain does not report it", ONE_RULE not in layer2_failures(entries))
APPEAL_RULE = "appeal on a spot-audit dispute: signed by the audited source or the operator, as body.by"
check("5.7 the source's appeal (d3) and the operator's appeal (d6) pass", APPEAL_RULE not in layer2_failures(entries))
src_key = next(x for x in entries if x["kind"] == "source_registered" and x["body"]["source_id"] == E["source"])["body"]["source_key"]
worker = next(x for x in entries if x["kind"] == "identity_enrolled" and x["body"]["label"] == "Sample SA Agent")["body"]["agent_key"]


def appeal6(fn):
    def go(es):
        fn(next(x for x in es if x["kind"] == "appeal" and x["body"]["dispute"] == E["disputes"]["d6"]))
    return go


def by_agent(ap):
    ap["body"]["by"] = S.key_id(S.b64url_decode(worker, 32))
    ap["signatures"] = [{"role": "agent", "key": worker, "sig": "x"}]


def names_source(ap):
    ap["body"]["by"] = S.key_id(S.b64url_decode(src_key, 32))  # says the source; only the operator signs


check("N 5.7 an appeal of a spot-audit dispute by the receipt's agent is reported", APPEAL_RULE in layer2_failures(mutated(appeal6(by_agent))))
check("N 5.7 an appeal whose body.by is not its signer is reported", APPEAL_RULE in layer2_failures(mutated(appeal6(names_source))))
CORRECT_RULE = "review_decision on a spot-audit dispute: uphold or remove (correct does not apply)"


def correct_decision(es):
    rd = next(x for x in es if x["kind"] == "review_decision" and x["body"]["dispute"] == E["disputes"]["d3"])
    rd["body"]["decision"], rd["body"]["corrected_outcome"] = "correct", "completed"


check("N a correct decision on a spot-audit dispute is reported", CORRECT_RULE in layer2_failures(mutated(correct_decision)))
check("control: the unmutated chain reports no such failure", CORRECT_RULE not in layer2_failures(entries))


def control_request(es):
    e = next(x for x in es if x["kind"] == "spot_audit_request")
    e["body"]["receipt"] = RC["C1"]["entry"]
    e["body"]["source_id"] = "sample-sa-control"


check("N a request for a receipt of a source without terms is reported",
      "spot_audit_request: the source has qualification terms (source_registered v2)" in layer2_failures(mutated(control_request)))


def agent_dispute(es):
    e = next(x for x in es if x["kind"] == "dispute_opened")
    e["signatures"][0]["role"] = "agent"


check("N a spot-audit dispute not signed by the source is reported",
      "dispute_opened on a spot audit: signed by the audited source" in layer2_failures(mutated(agent_dispute)))

# Reviewers on a spot-audit dispute never favor the receipt's agent; a remove favors the source.
worker_id = S.key_id(S.b64url_decode(worker, 32))
src_kid = fs_now.source_kid[E["source"]]
check("disputes: no reviewer is recorded as favoring the audited receipt's agent",
      all(m.get(worker_id, 0) == 0 for m in fs_now.favors.values()))
ap6 = next(x for x in entries if x["kind"] == "appeal" and x["body"]["dispute"] == E["disputes"]["d6"])
round1 = [x["body"]["reviewer"] for x in entries if x["kind"] == "review_decision"
          and x["body"]["dispute"] == E["disputes"]["d6"] and x["seq"] < ap6["seq"]]
check("disputes: the round-1 reviewers who removed d6's failure favored the source (control: favors are recorded)",
      len(round1) == 2 and all(fs_now.favors.get(r, {}).get(src_kid, 0) == 1 for r in round1))

# 5.4, the ledger's start time (vectors/spot-audit-start.json): a job whose on-ledger start was recorded while
# flagged never counts, whatever finish time it claims; a job without a start keeps the finish-time rule.
with open(os.path.join(HERE, "..", "..", "vectors", "spot-audit-start.json"), encoding="utf-8") as fh:
    XS = json.load(fh)
LS = C.Ledger(XS["entries"])
want = {k: r["flagged"] for k, r in XS["expected"]["receipts"].items()}
got = {k: LS.flagged(LS.by_hash[r["entry"]]) for k, r in XS["expected"]["receipts"].items()}
check("5.4 start: the scorer flags J1r and J3r (started while flagged; v2 and v3), not J0r or V1, as JS does",
      got == want and want["J1r"] and want["J3r"] and not want["J0r"] and not want["V1"], got)
fs_s = V.FollowUpState()
for e in XS["entries"]:
    fs_s.apply(e)
got3 = {k: fs_s.flagged(fs_s.receipts[r["entry"]]) for k, r in XS["expected"]["receipts"].items()}
check("5.4 start: layer 3 agrees", got3 == want, got3)
_, l3_s = V.layer3(XS["entries"])
check("5.4 start: the chain verifies (layer 2 and layer 3)", not layer2_failures(XS["entries"]) and l3_s == [],
      (layer2_failures(XS["entries"]), l3_s[:3]))

# 5.4, flagged starts both ways (vectors/spot-audit-flagged-start.json): a job_started recorded while its source was
# flagged never counts, for or against the agent: open, lapsed, corrected or closed by a receipt.
with open(os.path.join(HERE, "..", "..", "vectors", "spot-audit-flagged-start.json"), encoding="utf-8") as fh:
    XF = json.load(fh)
LF = C.Ledger(XF["entries"])
RF = C.Reputation(LF)
jf = {j["key"]: j for j in RF.jobs()}
want_f = {k: j["state"] for k, j in XF["expected"]["jobs"].items()}
got_f = {k: jf[j["start"]]["state"] for k, j in XF["expected"]["jobs"].items()}
check("5.4 flagged start: K1, K2, K3, K5 not counted; K0 lapsed (terminal); K4 open, as JS does",
      got_f == want_f and want_f == {"K0": "terminal", "K1": "not_counted", "K2": "not_counted", "K3": "not_counted",
                                     "K4": "open", "K5": "not_counted"}, got_f)
check("5.4 flagged start: the scorer's start rule matches the vector (K1, K2, K3, K5 started while flagged)",
      {k: RF.start_flagged(RF.starts[j["start"]]) for k, j in XF["expected"]["jobs"].items()}
      == {k: j["start_flagged"] for k, j in XF["expected"]["jobs"].items()})
RF.start_flagged = lambda s: False  # negative control: without the rule, K2 and K3 count against or for the agent
rows_off = {x["key"]: x for x in RF._build_jobs()}
off_f = {k: rows_off[j["start"]]["state"] for k, j in XF["expected"]["jobs"].items()}
check("N 5.4 flagged start: without the rule K2 and K3 would be terminal and K5 open",
      off_f["K2"] == "terminal" and off_f["K3"] == "terminal" and off_f["K5"] == "open", off_f)
_, l3_f = V.layer3(XF["entries"])
check("5.4 flagged start: the chain verifies (layer 2 and layer 3)", not layer2_failures(XF["entries"]) and l3_f == [],
      (layer2_failures(XF["entries"]), l3_f[:3]))

# Policy case (owner decision 2026-12-07, "leave them too"; spec 04 §11 items 3 and 4): a flagged-source job is in no
# acceptance-policy figure. Five receipts were corrected against the agent: C1 (control), R2 (recorded, finished and
# started while flagged), K1r (started while flagged), P1r (only its recorded time in the flag), P2r (only its
# claimed finish time in the flag); the agent's dispute of K2's lapse (start recorded while flagged) was upheld.
# Only C1's dispute counts, and only the six receipts outside the flag count for countersigning.
XP = XF["expected"]["policy"]
RP = C.Reputation(C.Ledger(XF["entries"]))
resp = RP.check_against_policy(XP["agent"], XP["policy"], C.ts_ms(XP["as_of"]))
rp = {r["criterion"]: [r["actual"], r["pass"]] for r in resp["full"]}
check("5.4 policy: max_upheld_dispute_pct and min_countersign_pct match the JS-built vector",
      [rp["max_upheld_dispute_pct"], rp["min_countersign_pct"]] == [[r["actual"], r["pass"]] for r in XP["rows"]]
      and resp["verdict"] == XP["verdict"], (rp, resp["verdict"]))
check("5.4 policy: one dispute against the agent (C1), six countersigned, none lapsed (R2, K1r, P1r, P2r left out)",
      RP.upheld_disputes(XP["agent"], "booking") == 1 and RP.countersign_pct(XP["agent"], "booking") == (100, 6, 0),
      (RP.upheld_disputes(XP["agent"], "booking"), RP.countersign_pct(XP["agent"], "booking")))
_jf = RP.job_flagged
RP.job_flagged = lambda j: _jf(j) if j["receipt"] is not None else False  # negative control: no start branch
check("N 5.4 policy: without the start branch, K2's upheld lapse dispute counts against the agent (2)",
      RP.upheld_disputes(XP["agent"], "booking") == 2, RP.upheld_disputes(XP["agent"], "booking"))
RP.job_flagged = lambda j: False  # negative control: without the job rule, R2's, K1r's and K2's disputes count
check("N 5.4 policy: without the job rule, six disputes count against the agent",
      RP.upheld_disputes(XP["agent"], "booking") == 6, RP.upheld_disputes(XP["agent"], "booking"))
RP.L.flagged = lambda e: False  # negative control: without the receipt rule, R2 and K1r count as countersigned
check("N 5.4 policy: without the receipt rule, eight countersigned and two lapsed (80%)",
      RP.countersign_pct(XP["agent"], "booking") == (80, 8, 2), RP.countersign_pct(XP["agent"], "booking"))

# 5.4, a pre-flag start that lapses while flagged counts as lapsed; a job not counted because of the flag is never
# contested, whatever disputes are open on it (vectors/spot-audit-lapse-in-flag.json; owner decisions 2026-12-07).
with open(os.path.join(HERE, "..", "..", "vectors", "spot-audit-lapse-in-flag.json"), encoding="utf-8") as fh:
    XL = json.load(fh)
RL = C.Reputation(C.Ledger(XL["entries"]))
jl = {j["key"]: j for j in RL.jobs()}
got_l = {k: [jl[x["key"]]["state"], jl[x["key"]]["contested"]] for k, x in XL["expected"]["jobs"].items()}
check("5.4 lapse in flag: L0 terminal (lapsed), K2 and F1 not counted and not contested, C1 contested, as JS does",
      got_l == {k: [x["state"], x["contested"]] for k, x in XL["expected"]["jobs"].items()}
      and got_l == {"L0": ["terminal", False], "K2": ["not_counted", False], "F1": ["not_counted", False], "C1": ["terminal", True]}
      and jl[XL["expected"]["jobs"]["L0"]["key"]]["outcome"] == "lapsed", got_l)
_, l3_l = V.layer3(XL["entries"])
check("5.4 lapse in flag: the chain verifies (layer 2 and layer 3)", not layer2_failures(XL["entries"]) and l3_l == [],
      (layer2_failures(XL["entries"]), l3_l[:3]))

failed = [n for n, ok in RESULTS if not ok]
print("%d/%d passed" % (len(RESULTS) - len(failed), len(RESULTS)))
sys.exit(1 if failed else 0)
