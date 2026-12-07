"""Reputation layer (formula v2) checks for the Python reference, with negative controls.

Usage:  python3 reference/python/test_reputation_v2.py

Every ledger here is built in memory from SAMPLE keys (seeds are SHA-256 of a public
label, so they protect nothing) with real Ed25519 signatures, a valid hash chain, and
every operator follow-up appended at the exact time it falls due. Nothing is written to
disk and nothing touches a network.

Scenarios (each rule has a negative control that fails without the rule):
  A  started-means-counted: 10 started -> 7 completed, 1 blocked, 2 lapsed (abandoned);
     a policy check with full / probation / does_not_meet; gaps against hand-computed
     values; tenure with a linked successor; lapse disputes (remove, correct, uphold);
     every re-attribution attempt refused.
  B  trajectory: improving and stale.
  C  ring pair versus a control over 30 counterparties.
  D  exposure judged at the start; rings over lineages; a retired agent's open start closed.
  F  fix round: contested work, exposure, timing and signer rules, lineage, policy and gaps rows.
  V1 the SAMPLE vectors (formula v1): no window, trajectory or lapse; by_type unchanged.
  V2 the SAMPLE v2 vectors: verify fully; compare mode, policy checks and gaps agree with them.
"""

import copy
import hashlib
import hmac
import base64
import math
import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import schore as S  # noqa: E402
import scores as C  # noqa: E402
import verify_export as V  # noqa: E402
from test_export_controls import ed25519_sign  # noqa: E402

DAY = C.DAY_MS
HOUR = 3_600_000
MIN = 60_000

RESULTS = []


def check(name, ok, detail=""):
    RESULTS.append((name, bool(ok)))
    print("  %-78s %s%s" % (name, "ok" if ok else "FAILED", "" if ok or not detail else "  (%s)" % (detail,)))


def seed(name):
    """SAMPLE seed: SHA-256 of a public label. Protects nothing."""
    return hashlib.sha256(("schore-python-reputation-test/v1:" + name).encode("utf-8")).digest()


def pub(sd):
    return S.b64url_encode(S.ed25519_public_from_seed(sd))


def kid(sd):
    return S.key_id(S.ed25519_public_from_seed(sd))


def sign(sd, kind, body, role):
    sig, pk = ed25519_sign(sd, S.message(kind, body))
    return {"role": role, "key": S.b64url_encode(pk), "sig": S.b64url_encode(sig)}


def cp_pseudonym(label):
    """A counterparty pseudonym of the spec's shape (spec/02 §9.1): base32(HMAC-SHA256(secret, business)) cut to 26."""
    mac = hmac.new(b"SAMPLE test source secret", label.encode("utf-8"), hashlib.sha256).digest()
    return "cp_" + base64.b32encode(mac).decode("ascii").lower()[:26]


def sample_formula():
    src = os.path.normpath(V.DEFAULT_EXPORT)
    for ln in open(src, encoding="utf-8"):
        e = S.parse_json(ln)
        if e["kind"] == "formula_version":
            return e["body"]
    raise SystemExit("no formula in the sample vectors")


def formula(version=2, **over):
    F = copy.deepcopy(sample_formula())
    if version == 2:
        F.update(v=2, version=2, window_long_days=90, window_short_days=30, trajectory_min_jobs=20,
                 trajectory_delta_pct=5, ring_weight_ppm=250_000)
        F["outcome_milli"] = dict(F["outcome_milli"], lapsed=0)
    F.update(over)
    return F


# ---------------------------------------------------------------------------
# A ledger builder that behaves like an operator: it appends each follow-up at the
# exact instant it falls due, using the follow-up rules of verify_export.py.
# ---------------------------------------------------------------------------


class Chain:
    def __init__(self, F, t0):
        self.entries, self.prev, self.clock = [], S.GENESIS_PREV_HASH, t0
        self.fu = V.FollowUpState()
        self.op = seed("operator")
        self.agents = {}  # name -> {"id", "seed", "rseed"}
        self.start_body = {}
        self.n = 0
        self.raw("ledger_genesis", {"v": 1, "created_at": C.iso(t0), "environment": "local-dev", "name": "Schore",
                                    "operator_key": pub(self.op)}, [("operator", self.op)])
        self.raw("formula_version", F, [("operator", self.op)])
        self.src = seed("source-a")
        self.raw("source_registered", {
            "v": 1, "source_id": "src-a", "source_key": pub(self.src), "name": "Test Source A", "environment": "local-dev",
            "approved_at": C.iso(t0), "tools": [{"id": t, "name": "Test tool " + t, "category": "booking", "first_party": False}
                                                for t in ("t-booking", "t-s1", "t-other")]},
            [("operator", self.op), ("source", self.src)])

    # -- low level --
    def raw(self, kind, body, signers, at=None, follow=True):
        t = self.clock if at is None else at
        if follow:
            self.flush_until(t)
        assert t >= self.clock, "entries must be appended in time order"
        self.clock = t
        e = {"seq": len(self.entries) + 1, "kind": kind, "recorded_at": C.iso(t), "body": body,
             "signatures": [sign(sd, kind, body, role) for role, sd in signers], "prev_hash": self.prev}
        e["entry_hash"] = S.entry_hash(self.prev, e["seq"], kind, e["recorded_at"], body, e["signatures"])
        self.prev = e["entry_hash"]
        self.entries.append(e)
        self.fu.apply(e)
        if follow:
            self.flush(t)
        return e["entry_hash"]

    def flush(self, t):
        while True:
            due = [x for x in self.fu.follow_ups(C.iso(t)) if x[0] != "recall_notice"]
            if not due:
                return
            kind, body = due[0]
            self.raw(kind, body, [("operator", self.op)], at=t, follow=False)

    def next_due(self):
        c = []
        for st in self.fu.starts.values():
            if st["receipt"] is None and st["lapse"] is None:
                c.append(C.ts_ms(st["recorded_at"]) + st["body"]["terms"]["complete_days"] * DAY)
        for h in self.fu.order:
            r = self.fu.receipts[h]
            if r["cs"] is None and r["lapsed"] is None:
                c.append(C.ts_ms(self.fu.deadline(r)))
        return min(c) if c else None

    def flush_until(self, t):
        while True:
            d = self.next_due()
            if d is None or d > t:
                return
            assert d >= self.clock, "a follow-up fell due before the clock; schedule in time order"
            self.clock = d
            self.flush(d)

    def advance(self, t):
        self.flush_until(t)
        self.clock = max(self.clock, t)

    # -- kinds --
    def enroll(self, name, at, typ="agent"):
        sd, rs = seed(name + ":working"), seed(name + ":recovery")
        self.raw("identity_enrolled", {"v": 1, "agent_key": pub(sd), "recovery_key": pub(rs), "label": "Test " + name,
                                       "type": typ, "store": {"kind": "exportable", "name": "file"}, "no_reset_ack": True,
                                       "enrolled_at": C.iso(at)}, [("agent", sd), ("recovery", rs)], at=at)
        self.agents[name] = {"id": kid(sd), "seed": sd, "rseed": rs}
        return kid(sd)

    def id(self, name):
        return self.agents[name]["id"]

    def start(self, name, at, cp, tool="t-booking", job_type="booking", complete_days=3, countersign_days=7,
              signer=None, started_at=None, follow=True, cp_signer=None):
        self.n += 1
        body = {"v": 1, "start_id": "st-%05d" % self.n, "source_id": "src-a", "agent": self.id(name), "tool": tool,
                "job_type": job_type, "counterparty": cp,
                "terms": {"profile": job_type + "/v1", "countersign_days": countersign_days, "complete_days": complete_days},
                "started_at": C.iso(at if started_at is None else started_at)}
        signers = [("source", self.src), ("agent", signer or self.agents[name]["seed"])]
        if cp_signer is None and V.KEYID_RE.match(cp):
            # An identity counterparty co-signs the start with its working key (spec/02 §9.1).
            cp_signer = next(a["seed"] for a in self.agents.values() if a["id"] == cp)
        if cp_signer:
            signers.append(("counterparty", cp_signer))
        h = self.raw("job_started", body, signers, at=at, follow=follow)
        self.start_body[h] = body
        return h

    def receipt(self, start_hash, finished, outcome, agent=None, follow=True, recorded=None, tool_version="1.0"):
        sb = self.start_body[start_hash]
        self.n += 1
        body = {"v": 2, "receipt_id": "rc-%05d" % self.n, "source_id": sb["source_id"], "agent": agent or sb["agent"],
                "tool": sb["tool"], "tool_version": tool_version, "job_type": sb["job_type"], "outcome": outcome,
                "duration_sec": 60, "tool_calls": 5, "tokens": None,
                "runtime": {"software": None, "software_version": None, "model": None}, "proof": "test-proof-%05d" % self.n,
                "finished_at": C.iso(finished), "source": "production", "task_id": None,
                "terms": {"profile": sb["terms"]["profile"], "countersign_days": sb["terms"]["countersign_days"]},
                "start": start_hash}
        return self.raw("receipt", body, [("source", self.src)], at=recorded or finished + 30_000, follow=follow)

    def countersign(self, receipt_hash, name, at):
        return self.raw("countersign", {"v": 1, "receipt": receipt_hash, "agent": self.id(name), "agree": True,
                                        "ratings": None, "note": None, "signed_at": C.iso(at)},
                        [("agent", self.agents[name]["seed"])], at=at)

    def job(self, name, at, outcome, cp, tool="t-booking", complete_days=3, countersign=True):
        """One job whose outcome time is `at`. A lapsed job starts complete_days earlier and is
        lapsed by the operator at exactly `at`."""
        if outcome == "lapsed":
            return self.start(name, at - complete_days * DAY, cp, tool=tool, complete_days=complete_days)
        h = self.start(name, at - 5 * MIN, cp, tool=tool, complete_days=complete_days)
        r = self.receipt(h, at, outcome)
        if countersign:
            self.countersign(r, name, at + MIN)
        return h

    def lapse_of(self, start_hash):
        for e in self.entries:
            if e["kind"] == "job_lapsed" and e["body"]["start"] == start_hash:
                return e
        return None

    def receipt_of(self, start_hash):
        for e in self.entries:
            if e["kind"] == "receipt" and e["body"].get("start") == start_hash:
                return e
        return None


def run_ops(ops):
    """ops: (first entry time, callable). Runs them in time order."""
    for _, fn in sorted(ops, key=lambda o: o[0]):
        fn()


def layer2_failures(entries):
    b, _ = V.layer2(entries)
    return {rule for rule, (basis, ok, bad, ex) in b.rules.items() if bad and basis.startswith("STATED")}


def fully_verifies(entries):
    _, p1 = S.verify_chain(entries)
    _, p3 = V.layer3(entries)
    return not p1 and not layer2_failures(entries) and not p3, (p1[:2], sorted(layer2_failures(entries))[:3], p3[:2])


def rep(entries, **F_over):
    L = C.Ledger(entries)
    if F_over:
        L.F = dict(L.F, **F_over)
    return C.Reputation(L)


def rule(**kw):
    r = {"job_type": None, "min_jobs": None, "min_completion_pct": None, "completion_window": "all",
         "completion_basis": "rate", "max_upheld_dispute_pct": None, "max_lapsed_pct": None, "trajectory": "any",
         "min_countersign_pct": None, "min_identity_age_days": None, "accept_successors": False, "owner_linked": False}
    r.update(kw)
    return r


def strip_tenure(fig):
    f = copy.deepcopy(fig)
    del f["tenure"]
    return f


# ---------------------------------------------------------------------------
# Scenario A
# ---------------------------------------------------------------------------

AS_OF_A = C.ts_ms("2026-01-01T00:00:00Z")
T0_A = C.ts_ms("2025-06-01T00:00:00Z")
# S1's ten jobs: days before as_of and outcome. 7 completed, 1 blocked, 2 lapsed (abandoned).
S1_JOBS = [(80, "completed"), (75, "completed"), (70, "lapsed"), (60, "completed"), (50, "blocked"),
           (40, "completed"), (30, "lapsed"), (20, "completed"), (10, "completed"), (5, "completed")]


def build_a(old_first="completed"):
    ch = Chain(formula(min_cohort=10, panel_size=1, reviewer_min_jobs=1), T0_A)
    for name, typ in (("s1", "agent"), ("pf", "agent"), ("pn", "agent"), ("ld", "agent"), ("old", "agent"),
                      ("org", "org")):
        ch.enroll(name, T0_A + HOUR, typ)
        ch.clock += 0
    ops = []
    for d, oc in S1_JOBS:
        ops.append(((AS_OF_A - d * DAY) - (3 * DAY if oc == "lapsed" else 5 * MIN),
                    lambda d=d, oc=oc: ch.job("s1", AS_OF_A - d * DAY, oc, cp_pseudonym("biz-%d" % d), tool="t-s1")))
    # S1 also has an open start and a receipt awaiting countersign: never in a rate.
    ops.append((AS_OF_A - 2 * DAY - 5 * MIN, lambda: ch.job("s1", AS_OF_A - 2 * DAY, "completed", cp_pseudonym("biz-open-1"),
                                                            tool="t-s1", countersign=False)))
    ops.append((AS_OF_A - 1 * DAY, lambda: ch.start("s1", AS_OF_A - DAY, cp_pseudonym("biz-open-2"), tool="t-s1",
                                                     complete_days=30)))
    for i in range(10):  # pf: 10 completed; pn: 4 completed, 6 blocked; ld: 10 completed
        t = AS_OF_A - (85 - 8 * i) * DAY
        ops.append((t + 2 * HOUR - 5 * MIN, lambda t=t, i=i: ch.job("pf", t + 2 * HOUR, "completed", cp_pseudonym("pf-%d" % i))))
        ops.append((t + 4 * HOUR - 5 * MIN, lambda t=t, i=i: ch.job("pn", t + 4 * HOUR, "completed" if i < 4 else "blocked",
                                                                 cp_pseudonym("pn-%d" % i))))
        ops.append((t + 6 * HOUR - 5 * MIN, lambda t=t, i=i: ch.job("ld", t + 6 * HOUR, "completed", cp_pseudonym("ld-%d" % i))))
    for i, d in enumerate((60, 45, 25)):  # ld: 3 lapsed (abandoned), disputed later
        ops.append((AS_OF_A - d * DAY + 6 * HOUR - 3 * DAY,
                    lambda d=d, i=i: ch.job("ld", AS_OF_A - d * DAY + 6 * HOUR, "lapsed", cp_pseudonym("ld-l%d" % i))))
    for d in (150, 140, 130):  # old: 3 jobs, then retired in favour of "new"
        oc = old_first if d == 150 else "completed"
        ops.append((AS_OF_A - d * DAY + 8 * HOUR - 5 * MIN,
                    lambda d=d, oc=oc: ch.job("old", AS_OF_A - d * DAY + 8 * HOUR, oc, cp_pseudonym("old-%d" % d))))
    ops.append((AS_OF_A - 100 * DAY + 9 * HOUR, lambda: ch.raw(
        "membership", {"v": 1, "org": ch.id("org"), "member": ch.id("pf"), "start": C.iso(AS_OF_A - 100 * DAY + 9 * HOUR)},
        [("org", ch.agents["org"]["seed"]), ("member", ch.agents["pf"]["seed"])], at=AS_OF_A - 100 * DAY + 9 * HOUR)))
    ops.append((AS_OF_A - 10 * DAY + 10 * HOUR, lambda: (ch.enroll("new", AS_OF_A - 10 * DAY + 10 * HOUR),
                                                          ch.enroll("unlinked", AS_OF_A - 10 * DAY + 10 * HOUR + MIN))))
    ops.append((AS_OF_A - 9 * DAY + 10 * HOUR, lambda: ch.raw(
        "retirement", {"v": 1, "retired": ch.id("old"), "successor": ch.id("new"), "reason": "rotated",
                       "effective_at": C.iso(AS_OF_A - 9 * DAY + 10 * HOUR)},
        [("recovery", ch.agents["old"]["rseed"]), ("successor", ch.agents["new"]["seed"])], at=AS_OF_A - 9 * DAY + 10 * HOUR)))
    for d in (4, 3):
        ops.append((AS_OF_A - d * DAY + 10 * HOUR - 5 * MIN,
                    lambda d=d: ch.job("new", AS_OF_A - d * DAY + 10 * HOUR, "completed", cp_pseudonym("new-%d" % d))))
    run_ops(ops)
    return ch


STANDARD = {
    "v": 1, "policy_id": "standard-bar", "version": 1, "title": "Test standard bar",
    "rules": [rule(job_type="booking", min_jobs=10, min_completion_pct=80, max_lapsed_pct=10, owner_linked=True)],
    "probation": {"rules": [rule(min_jobs=5, min_completion_pct=60, completion_window="90d", max_lapsed_pct=25)],
                  "allowed_profiles": ["booking/v1"], "max_countersign_days": 3},
}


def scenario_a():
    print("A. started-means-counted, policy, gaps, tenure, lapse disputes, re-attribution")
    ch = build_a()
    # publish the policy, signed by the org
    pol = dict(STANDARD, org=ch.id("org"), at=C.iso(AS_OF_A - 12 * HOUR))
    ch.raw("acceptance_policy", pol, [("org", ch.agents["org"]["seed"])], at=AS_OF_A - 12 * HOUR)
    before_disputes = len(ch.entries)

    # lapse disputes by ld: remove, correct -> completed, uphold
    ld_lapses = [h for h, b in ch.start_body.items() if b["agent"] == ch.id("ld") and ch.lapse_of(h) is not None]
    check("A0 ld has exactly 3 lapsed (abandoned) starts", len(ld_lapses) == 3)
    disputes = []
    t = AS_OF_A - 11 * HOUR
    for lh, (decision, corrected) in zip(ld_lapses, (("remove", None), ("correct", "completed"), ("uphold", None))):
        lapse = ch.lapse_of(lh)
        dh = ch.raw("dispute_opened", {"v": 1, "target": lapse["entry_hash"], "by": ch.id("ld"), "claim": "lapse_not_agent_fault",
                                       "proposed_outcome": None, "evidence_ref": "test-evidence-%s" % lh[:8], "at": C.iso(t)},
                    [("agent", ch.agents["ld"]["seed"])], at=t)
        panel = [e for e in ch.entries if e["kind"] == "panel_drawn" and e["body"]["dispute"] == dh]
        check("A0 a panel was drawn for the lapse dispute (%s)" % decision, len(panel) == 1)
        if not panel:
            return
        reviewer = panel[0]["body"]["reviewers"][0]
        name = next(n for n, a in ch.agents.items() if a["id"] == reviewer)
        open_idx = len(ch.entries)
        t += 10 * MIN
        ch.raw("review_decision", {"v": 1, "dispute": dh, "reviewer": reviewer, "round": 1, "decision": decision,
                                   "corrected_outcome": corrected, "at": C.iso(t)}, [("reviewer", ch.agents[name]["seed"])], at=t)
        disputes.append((dh, open_idx))
        t += 10 * MIN
    ch.advance(AS_OF_A)
    E = ch.entries

    ok, why = fully_verifies(E)
    check("A1 the whole ledger verifies: chain, every STATED signer/rule, every follow-up", ok, why)
    R = rep(E)
    s1 = ch.id("s1")
    fig = R.figures(s1, AS_OF_A)
    wall = fig["windows"]["all"]

    # ---- started means counted ----
    check("A2 record: started 10, completed 7, blocked 1, lapsed (abandoned) 2",
          (wall["started"], wall["completed"], wall["blocked"], wall["lapsed_abandoned"], fig["verified_jobs"]) == (10, 7, 1, 2, 10), wall)
    check("A2 record: completion 70 (top level and windows.all), lapsed (abandoned) 20",
          (fig["completion_pct"], wall["completion_pct"], wall["lapsed_abandoned_pct"]) == (70, 70, 20))
    check("A2 record: open = 2 (an open start and a receipt awaiting countersign), outside every rate", fig["open"] == 2)
    w = fig["windows"]
    check("A2 windows d90: 70 / 20; d30: 3 started (20, 10, 5 days; 30 is not > as_of - 30), completion null below cohort",
          (w["d90"]["completion_pct"], w["d90"]["lapsed_abandoned_pct"], w["d30"]["started"],
           w["d30"]["completion_pct"]) == (70, 20, 3, None), w["d30"])
    bt = fig["by_type"][0]
    check("A2 by_type booking row: 70 and 20", (bt["job_type"], bt["completion_pct"], bt["lapsed_abandoned_pct"]) == ("booking", 70, 20))
    tool = R.rates(R.terminal(tool="t-s1"))
    check("A2 tool card t-s1 job score basis: 70 and 20", (tool["completion_pct"], tool["lapsed_abandoned_pct"]) == (70, 20))
    check("A2 negative control: computing as finished (receipts only) gives 88, not 70",
          C.pct(7, 8) == 88 and C.pct(7, 8) != fig["completion_pct"])
    L1 = C.Ledger(E)
    L1.F = formula(1, min_cohort=8)
    v1rec = L1.agent_record(s1, AS_OF_A)
    check("A2 negative control: the same entries under formula v1 publish completed / counted = 88",
          v1rec["completion_pct"] == 88, v1rec["completion_pct"])
    Rv1 = C.Reputation(L1)
    f1 = Rv1.figures(s1, AS_OF_A)
    check("A2 under formula v1: windows and trajectory null, reason 'needs formula v2', no lapse counted",
          f1["windows"] is None and f1["trajectory"] is None and f1["null_reason"] == "needs formula v2"
          and f1["tenure"]["lifetime_verified_jobs"] == 8)
    Rc = rep(E, min_cohort=20)
    check("A2 honest small numbers: with min_cohort 20, 10 started gives completion null",
          Rc.figures(s1, AS_OF_A)["completion_pct"] is None
          and Rc.figures(s1, AS_OF_A)["windows"]["all"]["lapsed_abandoned_pct"] is None)

    # ---- the lapse that falls due is re-derived exactly ----
    first_lapse = ch.lapse_of(next(h for h, b in ch.start_body.items() if b["agent"] == s1 and ch.lapse_of(h)))
    hand = {"v": 1, "start": first_lapse["body"]["start"], "agent": s1, "complete_days": 3,
            "at": C.iso(AS_OF_A - 70 * DAY)}
    check("A3 job_lapsed body equals the hand-computed one (deadline = start recorded_at + 3 days)",
          first_lapse["body"] == hand, first_lapse["body"])

    # ---- lapse disputes ----
    ld = ch.id("ld")
    pre = rep(E[:before_disputes]).figures(ld, AS_OF_A)["windows"]["all"]
    check("A4 ld before disputes: 13 started, 10 completed, 3 lapsed: 77 / 23",
          (pre["started"], pre["completed"], pre["lapsed_abandoned"], pre["completion_pct"], pre["lapsed_abandoned_pct"])
          == (13, 10, 3, 77, 23), pre)
    during = rep(E[:disputes[0][1]]).figures(ld, AS_OF_A)["windows"]["all"]
    check("A4 contested work stays counted: while a lapse dispute is open the job counts as lapsed and contested: 13 started, contested 1",
          (during["started"], during["lapsed_abandoned"], during["contested"]) == (13, 3, 1), during)
    check("A4 negative control: before any dispute nothing is contested", pre["contested"] == 0, pre)
    post = R.figures(ld, AS_OF_A)["windows"]["all"]
    check("A4 after remove / correct->completed / uphold: 12 started, 11 completed, 1 lapsed: 92 / 8",
          (post["started"], post["completed"], post["lapsed_abandoned"], post["completion_pct"], post["lapsed_abandoned_pct"])
          == (12, 11, 1, 92, 8), post)
    check("A4 upheld disputes against ld: 1 (its own lapse dispute, upheld)", R.upheld_disputes(ld, None) == 1)
    # Negative control: the same three disputes opened by the source would count 0 against
    # the agent on a lapse (a source excusing a lapse never counts), but 2 (correct, remove) on a receipt.
    fake = {"entry_hash": "x", "body": {"by": "source-key-id"}}
    hits = []
    for res in ("remove", "correct", "uphold"):
        R.L.dispute_state["x"] = {"result": res}
        hits.append((R.against_agent(fake, ld, True), R.against_agent(fake, ld, False)))
    del R.L.dispute_state["x"]
    check("A4 source-opened lapse disputes never count against the agent; on receipts correct/remove do",
          hits == [(False, True), (False, True), (False, False)], hits)

    # ---- policy check ----
    ref = {"org": ch.id("org"), "policy_id": "standard-bar"}
    verdicts = {n: R.check_against_policy(ch.id(n), ref, AS_OF_A)["verdict"] for n in ("pf", "s1", "pn")}
    check("A5 policy: pf full, s1 probation, pn does_not_meet",
          verdicts == {"pf": "full", "s1": "probation", "pn": "does_not_meet"}, verdicts)
    res = R.check_against_policy(s1, ref, AS_OF_A)
    rows = {r["criterion"]: r for r in res["full"]}
    check("A5 s1 full-tier rows: min_jobs 10 pass, completion 70 fail, lapsed 20 fail, owner_linked fail",
          (rows["min_jobs"]["actual"], rows["min_jobs"]["pass"], rows["min_completion_pct"]["actual"],
           rows["min_completion_pct"]["pass"], rows["max_lapsed_pct"]["actual"], rows["max_lapsed_pct"]["pass"],
           rows["owner_linked"]["pass"]) == (10, True, 70, False, 20, False, False))
    check("A5 the check names org, policy_id, version and the entry hash",
          res["policy"]["published"] is True and res["policy"]["version"] == 1 and res["policy"]["entry"] ==
          next(e["entry_hash"] for e in E if e["kind"] == "acceptance_policy"))
    check("A5 admits probation with the allowed profiles and window",
          res["admits"] == {"tier": "probation", "allowed_profiles": ["booking/v1"], "max_countersign_days": 3})
    check("A5 deterministic: the same check twice is byte-identical",
          S.canonical(R.check_against_policy(s1, ref, AS_OF_A)) == S.canonical(rep(E).check_against_policy(s1, ref, AS_OF_A)))
    no_prob = dict(STANDARD, probation=None)
    r2 = R.check_against_policy(s1, no_prob, AS_OF_A)
    check("A5 negative control: without a probation tier s1 does_not_meet; inline result says published false",
          r2["verdict"] == "does_not_meet" and r2["policy"]["published"] is False)
    tight = copy.deepcopy(STANDARD)
    tight["probation"]["rules"][0]["max_lapsed_pct"] = 19
    check("A5 negative control: a probation lapse bar of 19% (s1 has 20%) turns probation into does_not_meet",
          R.check_against_policy(s1, tight, AS_OF_A)["verdict"] == "does_not_meet")
    age = {"v": 1, "title": "age", "rules": [rule(min_identity_age_days=100, accept_successors=True)], "probation": None}
    new = ch.id("new")
    check("A5 min_identity_age_days 100: a linked successor passes on lineage age",
          R.check_against_policy(new, age, AS_OF_A)["verdict"] == "full")
    age_off = copy.deepcopy(age)
    age_off["rules"][0]["accept_successors"] = False
    check("A5 negative control: the same successor without accept_successors fails on its own 9-day age",
          R.check_against_policy(new, age_off, AS_OF_A)["verdict"] == "does_not_meet")

    # ---- gaps, against hand-computed values ----
    g = R.gaps(s1, AS_OF_A, ref)
    gr = {r["criterion"]: r for r in g["rows"]}
    # completion, basis rate (exact closed form): smallest k with pct(7+k, 10+k) >= 80: k=4 gives 79, k=5 gives 80.
    # max_lapsed 10: pct(2, 10+k) <= 10 first holds at 10+k = 20 (200/20 = 10.0; 200/19 = 10.53 -> 11): k = 10.
    check("A6 gaps min_jobs: 10 of 10, nothing missing", gr["min_jobs"]["missing"] is None and gr["min_jobs"]["actual"] == 10)
    check("A6 gaps completion (rate, bar 80): 5 consecutive completions (hand: pct(11,14)=79, pct(12,15)=80)",
          gr["min_completion_pct"]["missing"] == {"amount": 5, "unit": "completed jobs"}, gr["min_completion_pct"])
    check("A6 gaps max_lapsed 10%: 10 more jobs (hand: 200/20 = 10.0, 200/19 rounds to 11)",
          gr["max_lapsed_pct"]["missing"] == {"amount": 10, "unit": "jobs without a lapse"}, gr["max_lapsed_pct"])
    check("A6 hand check of the rate k: pct(12, 15) = 80 and pct(11, 14) = 79 (78.57 rounds to 79)",
          C.pct(12, 15) == 80 and C.pct(11, 14) == 79)
    check("A6 exact gap worked example: c=100, n=120, bar 90 -> k=80 (100*180 = 18000 >= 90*200; 100*179 < 90*199)",
          C.Reputation.k_rate(90, 100, 120) == 80 and 100 * 180 >= 90 * 200 and 100 * 179 < 90 * 199)
    rounded = next(k for k in range(10001) if C.pct(100 + k, 120 + k) >= 90)
    check("A6 negative control: a search on the rounded percentage gives 71, not 80", rounded == 71)
    exact = lambda bar, c, n: next((k for k in range(10001) if 100 * (c + k) >= bar * (n + k)), None)
    check("A6 the closed form equals the exact-inequality search over 0..10000 for 600 (bar, c, n) cases",
          all(C.Reputation.k_rate(bar, c, n) == exact(bar, c, n)
              for bar in (50, 80, 90, 99, 100) for n in range(1, 41) for c in (0, n // 2, n - 1) if c <= n))
    win = {"v": 1, "title": "window", "probation": None,
           "rules": [rule(job_type="booking", min_jobs=8, min_completion_pct=60, completion_window="90d",
                          completion_basis="range_low")]}
    g2 = R.gaps(s1, AS_OF_A, win)
    r2 = {r["criterion"]: r for r in g2["rows"]}
    # Window decay (90 days, min 8). Jobs at 80,75,70,60,50,40,30,20,10,5 days ago.
    # expiring_30: at + 90 <= as_of + 30  <=>  at <= as_of - 60 days: 80, 75, 70, 60 -> 4.
    # At day d a job of age a is inside while a < 90 - d: d=15 drops 80 and 75 (8 left); d=20 drops 70 (7 < 8) -> 20.
    # hold_jobs = max(0, 8 - (10 - 4)) = 2.
    check("A6 window decay: expiring_30 4, days_until_below 20, hold_jobs 2 (hand)",
          r2["window_decay"]["decay"] == {"window_days": 90, "expiring_30": 4, "days_until_below": 20, "hold_jobs": 2},
          r2["window_decay"])
    check("A6 window decay text", r2["window_decay"]["text"] ==
          "Booking 90-day window falls below 8 jobs in 20 days with no new jobs; 2 more jobs in the next 30 days hold it.",
          r2["window_decay"]["text"])
    # range_low, bar 60: the smallest k with the outward Wilson low of (7+k)/(10+k) >= 60.
    k = r2["min_completion_pct"]["missing"]["amount"]
    lo = lambda c, n: 100 * ((c + 1.9208) / (n + 3.8416) - 1.96 / (n + 3.8416) * math.sqrt(c * (n - c) / n + 0.9604))
    check("A6 range_low k = 8 (textbook Wilson low of 15/18 is %.2f%%, of 14/17 is %.2f%%; integer lows 60 and 58)"
          % (lo(15, 18), lo(14, 17)),
          k == 8 and C.completion_range(15, 18)[0] == 60 and C.completion_range(14, 17)[0] == 58 and lo(15, 18) >= 60 > lo(14, 17),
          (k, C.completion_range(15, 18), C.completion_range(14, 17)))
    check("A6 failure facts: 1 blocked, 2 lapsed (abandoned); 3 of 3 on tool t-s1",
          "Not completed in the last 90 days (booking): 1 blocked, 2 lapsed (abandoned); 3 of 3 on tool t-s1." in g2["notes"],
          g2["notes"])
    g3 = R.gaps(s1, AS_OF_A)
    r3 = {r["criterion"]: r for r in g3["rows"]}
    check("A6 no policy: rated reached (10 of 10) so not listed; 90 more jobs to established (100); no active row",
          "rated" not in r3 and "active identity" not in r3 and r3["established"]["missing"] == {"amount": 90, "unit": "jobs"}, r3)
    r3n = {r["criterion"]: r for r in R.gaps(new, AS_OF_A)["rows"]}
    check("A6 negative control: below the cohort (2 of 10) the rated row is listed, 8 missing",
          r3n["rated"]["missing"] == {"amount": 8, "unit": "jobs"} and r3n["rated"]["pass"] is False, r3n)
    full100 = {"v": 1, "title": "perfect", "probation": None, "rules": [rule(min_completion_pct=100)]}
    g4 = {r["criterion"]: r for r in R.gaps(s1, AS_OF_A, full100)["rows"]}
    check("A6 bar 100 with a failure in the window (exact): no k, the window must roll past the failures",
          g4["min_completion_pct"]["missing"] is None and "roll past the failures" in g4["min_completion_pct"]["text"],
          g4["min_completion_pct"])
    g4b = {r["criterion"]: r for r in rep(E, min_cohort=10).gaps(s1, AS_OF_A, {"v": 1, "title": "p", "probation": None,
           "rules": [rule(min_completion_pct=100, completion_window="30d")]})["rows"]}
    check("A6 a 30-day window of 3 jobs is below min_cohort: no rate, fails, missing 7 jobs to the cohort of 10",
          (g4b["min_completion_pct"]["actual"], g4b["min_completion_pct"]["pass"], g4b["min_completion_pct"]["missing"])
          == (None, False, {"amount": 7, "unit": "jobs"}), g4b["min_completion_pct"])
    g5 = {r["criterion"]: r for r in R.gaps(s1, AS_OF_A, {"v": 1, "title": "z", "probation": None,
                                                         "rules": [rule(max_lapsed_pct=0)]})["rows"]}
    check("A6 max_lapsed 0 with 2 lapses (exact): no k (pct(2, 401) rounds to 0, but 200 > 0 exactly)",
          g5["max_lapsed_pct"]["missing"] is None and C.pct(2, 401) == 0, g5["max_lapsed_pct"])
    # Pass tests on exact fractions. ld after its disputes: 11 of 12 completed (91.67%, shown 92%), 1 lapsed (8.33%, shown 8%).
    def one(agent, **kw):
        res = R.check_against_policy(agent, {"v": 1, "title": "x", "probation": None, "rules": [rule(**kw)]}, AS_OF_A)
        assert res["full"][0]["criterion"] == "active identity"
        return res["full"][1]
    r92, r91 = one(ld, min_completion_pct=92), one(ld, min_completion_pct=91)
    check("A6 exact pass test: 11/12 shows 92 but fails a 92% bar exactly (1100 < 1104); the note says so",
          (r92["actual"], r92["pass"]) == (92, False) and "91.7% shown as 92% does not meet a 92% bar" in r92["note"], r92)
    check("A6 negative control: the same record passes a 91% bar (1100 >= 1092)", (r91["actual"], r91["pass"]) == (92, True))
    l8, l9 = one(ld, max_lapsed_pct=8), one(ld, max_lapsed_pct=9)
    check("A6 exact pass test: 1 lapsed of 12 shows 8 but fails max 8% exactly (100 > 96); passes max 9% (100 <= 108)",
          (l8["actual"], l8["pass"], l9["pass"]) == (8, False, True), (l8, l9))
    check("A6 tenure gap: 100-day bar, own age 9 days -> 91 days remaining (hand)",
          {r["criterion"]: r for r in R.gaps(new, AS_OF_A, age_off)["rows"]}["min_identity_age_days"]["missing"]
          == {"amount": 91, "unit": "days"})

    # ---- tenure ----
    ten = R.tenure(new, AS_OF_A)
    lineage_days = (AS_OF_A - (T0_A + HOUR)) // DAY
    check("A7 successor: identity age 9, lineage [old, new], lineage age %d, not new" % lineage_days,
          (ten["identity_age_days"], ten["lineage"], ten["lineage_age_days"], ten["new_identity"])
          == (9, [ch.id("old"), new], lineage_days, False), ten)
    check("A7 records never merge: the successor shows its own 2 jobs, not its predecessor's 3",
          ten["lifetime_verified_jobs"] == 2 and R.tenure(ch.id("old"), AS_OF_A)["lifetime_verified_jobs"] == 3)
    check("A7 negative control: an unlinked identity enrolled the same day is new",
          R.tenure(ch.id("unlinked"), AS_OF_A)["new_identity"] is True)
    check("A7 owner_linked and orgs come from a current membership",
          R.tenure(ch.id("pf"), AS_OF_A)["orgs"] == [ch.id("org")] and R.tenure(s1, AS_OF_A)["owner_linked"] is False)
    t1 = R.tenure(s1, AS_OF_A)
    # Buckets: k=0 is at > as_of - 30 d, no upper bound: 20,10,5; k=1 (as_of-60d, as_of-30d]: 50,40,30;
    # k=2: 80,75,70,60; nothing older.
    check("A7 s1 active_periods_last_360 = 3, velocity last_30 = 3 (20, 10, 5 days; 30 is not > as_of - 30), last_90 = 10",
          (t1["active_periods_last_360"], t1["velocity"]) == (3, {"last_30": 3, "last_90": 10}), t1)
    before = {n: strip_tenure(R.figures(ch.id(n), AS_OF_A)) for n in ("new", "s1", "ld", "pf")}
    Rt = rep(E)
    for n in ("new", "s1", "ld", "pf", "old"):
        Rt.ids[ch.id(n)]["enrolled_at"] = C.iso(AS_OF_A)
    Rt.predecessor = {}
    after = {n: strip_tenure(Rt.figures(ch.id(n), AS_OF_A)) for n in ("new", "s1", "ld", "pf")}
    check("A7 tenure changes no score: enrolled_at = as_of and no lineage leave every other number unchanged",
          S.canonical(before) == S.canonical(after))
    check("A7 tenure control twin: the same edit does change the tenure block",
          Rt.tenure(new, AS_OF_A)["new_identity"] is True and R.tenure(new, AS_OF_A)["new_identity"] is False)
    check("A7 policy verdicts unchanged by the tenure edit (no age rule in the standard bar)",
          {n: Rt.check_against_policy(ch.id(n), ref, AS_OF_A)["verdict"] for n in ("pf", "s1", "pn")} == verdicts)

    # ---- specialization ----
    check("A8 specialization reads 'Rated: Booking \u2014 10 jobs' (em dash) at min_cohort 10",
          bt["specialization"] == "Rated: Booking \u2014 10 jobs" and bt["label"] == "early", bt["specialization"])
    check("A8 display names: follow_up -> Follow-up, crm_update -> CRM update",
          (C.title_job_type("follow_up"), C.title_job_type("crm_update")) == ("Follow-up", "CRM update"))
    # ---- a job type the formula entry does not list (code_change) is tier 1 ----
    R0 = C.Reputation.__new__(C.Reputation)
    R0.F = {"tier_weight_tenths": {"t1": 10, "t2": 15, "t3": 20}, "difficulty_tier": {"booking": 2}}
    R0.weight_ppm = lambda j: 1_000_000
    jobs = [{"job_type": "code_change", "outcome": "completed"}] * 3 + [{"job_type": "code_change", "outcome": "blocked"},
                                                                        {"job_type": "booking", "outcome": "completed"}]
    check("A8 code_change (not in the formula's difficulty_tier) weighs tier 1: 3 x 10 + 15 = 45 tenths",
          R0.weighted_points_tenths(jobs) == 45, R0.weighted_points_tenths(jobs))
    check("A8 display name: code_change -> Code change", C.title_job_type("code_change") == "Code change")
    jobs_s = [{"job_type": "support", "outcome": "completed"}] * 2 + [{"job_type": "support", "outcome": "partial"}]
    check("A8 support (row 67, not in the formula's difficulty_tier) is tier 1 and has the draft profile support/v1",
          R0.weighted_points_tenths(jobs_s) == R0.weighted_points_tenths([{"job_type": "other", "outcome": o["outcome"]} for o in jobs_s])
          and C.PROFILES.get("support/v1") == "support" and "support" in C.JOB_TYPES, R0.weighted_points_tenths(jobs_s))
    check("A8 display name: support -> Support", C.title_job_type("support") == "Support")
    check("A8 negative control: below min_cohort there is no specialization",
          Rc.figures(s1, AS_OF_A)["by_type"][0]["specialization"] is None
          and Rc.figures(s1, AS_OF_A)["by_type"][0]["label"] == "not yet rated")

    reattribution(ch, R)
    fix_round(ch, R)


def reattribution(ch, R):
    print("A9. re-attribution: every attempt refused (layer 2), each against a twin that passes")
    base = ch
    s1, pf = base.id("s1"), base.id("pf")
    open_start = next(h for h, b in base.start_body.items() if b["agent"] == s1 and base.receipt_of(h) is None
                      and base.lapse_of(h) is None)
    done_start = next(h for h, b in base.start_body.items() if b["agent"] == s1 and base.receipt_of(h) is not None)
    lapsed_start = next(h for h, b in base.start_body.items() if b["agent"] == s1 and base.lapse_of(h) is not None)
    t = AS_OF_A + HOUR

    def attempt(name, expect_rule, build_bad, build_twin=None):
        bad = copy.deepcopy(base)
        build_bad(bad)
        got = layer2_failures(bad.entries)
        check("%s: refused by exactly '%s'" % (name, expect_rule), got == {expect_rule}, sorted(got))
        if build_twin is not None:
            twin = copy.deepcopy(base)
            build_twin(twin)
            check("%s: twin passes layer 2" % name, layer2_failures(twin.entries) == set(), sorted(layer2_failures(twin.entries)))
        return bad

    bad = attempt("receipt v2 naming another agent's start", "receipt v2: agent, source_id, tool and job_type are the start's",
                  lambda c: c.receipt(open_start, t, "completed", agent=pf, follow=False),
                  lambda c: c.receipt(open_start, t, "completed", follow=False))
    Rb = rep(bad.entries)
    check("  ... and the refused receipt binds to nothing: pf still has 10 started, s1's start still open",
          Rb.figures(pf, AS_OF_A)["verified_jobs"] == 10 and Rb.starts[open_start]["receipt"] is None)
    def two_receipts(c, n):
        h = c.start("s1", t, cp_pseudonym("two"), follow=False)
        for i in range(n):
            c.receipt(h, t + (i + 1) * MIN, "completed", follow=False)

    attempt("a second receipt on one start", "receipt v2: no other receipt references the start",
            lambda c: two_receipts(c, 2), lambda c: two_receipts(c, 1))
    attempt("a receipt on a start already closed long ago", "receipt v2: no other receipt references the start",
            lambda c: c.receipt(done_start, t, "completed", follow=False))

    # A receipt recorded at or after the completion deadline is refused, with or without a job_lapsed.
    def late(c, recorded):
        h = c.start("s1", t, cp_pseudonym("late"), complete_days=1, follow=False)
        c.receipt(h, recorded - MIN, "completed", follow=False, recorded=recorded)

    bad = attempt("a receipt recorded at the completion deadline (no job_lapsed yet)",
                  "receipt v2: recorded before the start's completion deadline (else lapsed (abandoned))",
                  lambda c: late(c, t + DAY), lambda c: late(c, t + DAY - 1000))
    late_start = next(h for h, b in bad.start_body.items() if b["start_id"] == "st-%05d" % (bad.n - 1))
    check("  ... and the late receipt binds to nothing, in layer 3 and in the figures (the start is still unclosed)",
          bad.fu.starts[late_start]["receipt"] is None and rep(bad.entries).starts[late_start]["receipt"] is None)
    bad = attempt("a receipt on a lapsed (abandoned) start", "receipt v2: the start is not lapsed (abandoned)",
                  lambda c: c.receipt(lapsed_start, t, "completed", follow=False))
    check("  ... and the lapse stands: s1 still has 2 lapsed (abandoned)",
          rep(bad.entries).figures(s1, AS_OF_A)["windows"]["all"]["lapsed_abandoned"] == 2)
    attempt("a job_started signed by a different agent key than body.agent", "job_started: agent role = enrolled key of body.agent",
            lambda c: c.start("s1", t, cp_pseudonym("x"), signer=c.agents["pf"]["seed"], follow=False),
            lambda c: c.start("s1", t, cp_pseudonym("x"), follow=False))
    pf_receipt = next(e["entry_hash"] for e in base.entries if e["kind"] == "receipt" and e["body"]["agent"] == pf)

    def handoff(c, target):
        body = {"v": 1, "from": s1, "to": pf, "receipt": target, "at": C.iso(t)}
        c.raw("handoff", body, [("from", c.agents["s1"]["seed"]), ("to", c.agents["pf"]["seed"])], at=t, follow=False)

    attempt("a handoff that tries to move a start", "handoff: names a receipt of body.to (a start never moves)",
            lambda c: handoff(c, open_start), lambda c: handoff(c, pf_receipt))

    def lapse(c, agent):
        h = c.start("s1", t, cp_pseudonym("y"), complete_days=1, follow=False)
        c.raw("job_lapsed", {"v": 1, "start": h, "agent": agent, "complete_days": 1, "at": C.iso(t + DAY)},
              [("operator", c.op)], at=t + DAY, follow=False)

    bad = attempt("a lapse naming the wrong agent", "job_lapsed: agent equals the start's agent",
                  lambda c: lapse(c, pf), lambda c: lapse(c, s1))
    check("  ... and layer 3 also refuses it (not the follow-up the rules compute)",
          any("(job_lapsed): not the follow-up" in p for p in V.layer3(bad.entries)[1]))
    attempt("a back-dated job_started (11 minutes)", "job_started: started_at within 10 minutes of recorded_at (no back-dating)",
            lambda c: c.start("s1", t, cp_pseudonym("z"), started_at=t - 11 * MIN, follow=False),
            lambda c: c.start("s1", t, cp_pseudonym("z"), started_at=t - 10 * MIN, follow=False))
    attempt("a job_started naming the agent itself as counterparty", "job_started: counterparty is not the agent itself",
            lambda c: c.start("s1", t, s1, follow=False), lambda c: c.start("s1", t, pf, follow=False))

    # Layer 3: a lapse that falls due must be appended, and not early.
    c = copy.deepcopy(base)
    h = c.start("s1", t, cp_pseudonym("w"), complete_days=1, follow=False)
    c.raw("flag", {"v": 1, "target": h, "by": pf, "reason": "looks_wrong", "at": C.iso(t + 2 * DAY)},
          [("agent", c.agents["pf"]["seed"])], at=t + 2 * DAY, follow=False)
    check("layer 3: a skipped job_lapsed is reported missing",
          any("missing follow-up job_lapsed for start %s" % h in p for p in V.layer3(c.entries)[1]))
    c = copy.deepcopy(base)
    h = c.start("s1", t, cp_pseudonym("w"), complete_days=1, follow=False)
    c.raw("job_lapsed", {"v": 1, "start": h, "agent": s1, "complete_days": 1, "at": C.iso(t + DAY - 1000)},
          [("operator", c.op)], at=t + DAY - 1000, follow=False)
    check("layer 2 and 3: an early job_lapsed (1 second before the deadline) is refused",
          layer2_failures(c.entries) == {"job_lapsed: at is at or after the deadline"}
          and any("(job_lapsed): not the follow-up" in p for p in V.layer3(c.entries)[1]))
    c = copy.deepcopy(base)
    lapse_e = base.lapse_of(lapsed_start)
    c.raw("dispute_opened", {"v": 1, "target": lapse_e["entry_hash"], "by": pf, "claim": "lapse_not_agent_fault",
                             "proposed_outcome": None, "evidence_ref": "test-evidence-x", "at": C.iso(t)},
          [("agent", c.agents["pf"]["seed"])], at=t, follow=False)
    check("lapse dispute standing: an agent that is not the start's agent is refused",
          layer2_failures(c.entries) == {"dispute_opened on a lapse: signed by the start's agent or its source"})
    c = copy.deepcopy(base)
    c.raw("dispute_opened", {"v": 1, "target": lapse_e["entry_hash"], "by": s1, "claim": "outcome_wrong",
                             "proposed_outcome": None, "evidence_ref": "test-evidence-y", "at": C.iso(t)},
          [("agent", c.agents["s1"]["seed"])], at=t, follow=False)
    check("lapse dispute claim: outcome_wrong on a lapse is refused",
          layer2_failures(c.entries) == {"dispute_opened on a lapse: claim is lapse_not_agent_fault"})
    c = copy.deepcopy(base)
    c.raw("dispute_opened", {"v": 1, "target": lapse_e["entry_hash"], "by": s1, "claim": "lapse_not_agent_fault",
                             "proposed_outcome": None, "evidence_ref": "test-evidence-z", "at": C.iso(t)},
          [("agent", c.agents["s1"]["seed"])], at=t, follow=False)
    check("lapse dispute twin: the start's own agent with lapse_not_agent_fault passes", layer2_failures(c.entries) == set())


# ---------------------------------------------------------------------------
# Scenario B: trajectory
# ---------------------------------------------------------------------------

AS_OF_B = C.ts_ms("2025-12-01T00:00:00Z")


def scenario_b():
    print("B. trajectory")
    ch = Chain(formula(), C.ts_ms("2025-01-01T00:00:00Z"))
    for n in ("imp", "stale"):
        ch.enroll(n, C.ts_ms("2025-01-01T01:00:00Z"))
    ops = []
    for i in range(20):
        t = AS_OF_B - (200 - i) * DAY
        ops.append((t - 5 * MIN, lambda t=t, i=i: ch.job("imp", t, "completed" if i % 2 == 0 else "blocked", cp_pseudonym("i%d" % i))))
        ops.append((t + 2 * HOUR - 5 * MIN, lambda t=t, i=i: ch.job("stale", t + 2 * HOUR, "completed", cp_pseudonym("s%d" % i))))
        t2 = AS_OF_B - (80 - i) * DAY
        ops.append((t2 - 5 * MIN, lambda t2=t2, i=i: ch.job("imp", t2, "completed" if i else "blocked", cp_pseudonym("r%d" % i))))
    run_ops(ops)
    ch.advance(AS_OF_B)
    ok, why = fully_verifies(ch.entries)
    check("B1 the ledger verifies fully", ok, why)
    R = rep(ch.entries)
    ti = R.figures(ch.id("imp"), AS_OF_B)["trajectory"]
    # Hand: prior 20 jobs, 10 completed -> 50; recent 20 jobs, 19 completed -> 95; delta 45 >= 5 -> improving.
    check("B2 improving: recent 20 @ 95, prior 20 @ 50, delta 45, window 90 (hand)",
          ti == {"label": "improving", "reason": None, "recent": {"jobs": 20, "completion_pct": 95},
                 "prior": {"jobs": 20, "completion_pct": 50}, "delta_points": 45, "window_days": 90}, ti)
    ts = R.figures(ch.id("stale"), AS_OF_B)["trajectory"]
    check("B3 stale: nothing recent, 20 prior @ 100", (ts["label"], ts["recent"], ts["prior"]["completion_pct"]) ==
          ("stale", {"jobs": 0, "completion_pct": None}, 100), ts)
    check("B4 negative control: delta threshold 50 turns improving into steady",
          rep(ch.entries, trajectory_delta_pct=50).figures(ch.id("imp"), AS_OF_B)["trajectory"]["label"] == "steady")
    early = AS_OF_B - 150 * DAY
    te = R.figures(ch.id("stale"), early)["trajectory"]
    check("B5 negative control: as of 150 days earlier the stale record is recent work: no earlier period",
          (te["label"], te["reason"]) == (None, "no earlier period to compare"), te)
    tn = R.trajectory(R.terminal(ch.id("imp"))[:5], AS_OF_B)
    check("B6 both periods under 20 jobs: no label, 'not enough work in either period'",
          (tn["label"], tn["reason"]) == (None, "not enough work in either period"))
    # declining, on synthetic rows (the function reads at_ms and outcome only)
    rows = [{"at_ms": AS_OF_B - 200 * DAY, "outcome": "completed"}] * 20 + \
           [{"at_ms": AS_OF_B - 10 * DAY, "outcome": "completed" if i < 19 else "blocked"} for i in range(20)]
    td = R.trajectory(rows, AS_OF_B)
    check("B7 declining at exactly -5 points (95 vs 100), steady at -4 would not be", (td["label"], td["delta_points"]) == ("declining", -5))
    w = R.figures(ch.id("imp"), AS_OF_B)["windows"]
    check("B8 windows: imp d90 holds the 20 recent jobs, d30 none (completion null)",
          (w["all"]["started"], w["d90"]["started"], w["d90"]["completion_pct"], w["d30"]["started"], w["d30"]["completion_pct"])
          == (40, 20, 95, 0, None), w)
    pol = {"v": 1, "title": "t", "probation": None, "rules": [rule(trajectory="not_declining")]}
    check("B9 policy trajectory not_declining: improving passes, stale fails",
          R.check_against_policy(ch.id("imp"), pol, AS_OF_B)["verdict"] == "full"
          and R.check_against_policy(ch.id("stale"), pol, AS_OF_B)["verdict"] == "does_not_meet")


# ---------------------------------------------------------------------------
# Scenario C: ring discount
# ---------------------------------------------------------------------------


def scenario_c():
    print("C. ring pair versus a control over 30 counterparties")
    as_of = C.ts_ms("2025-04-01T00:00:00Z")
    ch = Chain(formula(), C.ts_ms("2025-01-01T00:00:00Z"))
    for n in ("ra", "rb", "ct", "ow"):
        ch.enroll(n, C.ts_ms("2025-01-01T01:00:00Z"))
    ops = []
    for i in range(30):
        t = as_of - (60 - i) * DAY
        oc = "completed" if i % 10 else "blocked"  # 27 completed, 3 blocked
        ops.append((t - 5 * MIN, lambda t=t, oc=oc: ch.job("ra", t, oc, ch.id("rb"))))
        ops.append((t + HOUR - 5 * MIN, lambda t=t, oc=oc: ch.job("rb", t + HOUR, oc, ch.id("ra"))))
        ops.append((t + 2 * HOUR - 5 * MIN, lambda t=t, oc=oc, i=i: ch.job("ct", t + 2 * HOUR, oc, cp_pseudonym("biz-%d" % i))))
        if i < 5:  # one-way: ow names ct, ct never names ow
            ops.append((t + 3 * HOUR - 5 * MIN, lambda t=t: ch.job("ow", t + 3 * HOUR, "completed", ch.id("ct"))))
    run_ops(ops)
    ch.advance(as_of)
    ok, why = fully_verifies(ch.entries)
    check("C1 the ledger verifies fully", ok, why)
    R = rep(ch.entries)
    ra, ct = R.figures(ch.id("ra"), as_of), R.figures(ch.id("ct"), as_of)
    wa, wc = ra["windows"]["all"], ct["windows"]["all"]
    check("C2 ring: distinct 1, top share 100, 30 ring jobs", (wa["counterparties"], wa["ring_jobs"]) ==
          ({"distinct": 1, "top_share_pct": 100, "unstated": 0}, 30), wa)
    check("C2 control: distinct 30, top share 3 (1 of 30), 0 ring jobs",
          (wc["counterparties"], wc["ring_jobs"]) == ({"distinct": 30, "top_share_pct": 3, "unstated": 0}, 0), wc)
    check("C3 raw completion equal: 90 and 90", wa["completion_pct"] == wc["completion_pct"] == 90)
    # Hand: effective = floor(30 x 250,000 / 1e6) = 7. Weighted points with the ring weight, in tenths:
    # round_half_up(27 x 15 x 250,000, 1e6) = round(101.25) = 101 (10.1) versus 27 x 15 = 405 (40.5).
    check("C4 effective_jobs 7 vs 30 and weighted_points tenths 101 vs 405 (hand)",
          (wa["effective_jobs"], wc["effective_jobs"], ra["weighted_points_tenths"], ct["weighted_points_tenths"]) == (7, 30, 101, 405),
          (wa["effective_jobs"], wc["effective_jobs"], ra["weighted_points_tenths"], ct["weighted_points_tenths"]))
    check("C4 a uniform ring discount leaves the score itself equal (every job of ra weighs the same)",
          wa["score"] == wc["score"], (wa["score"], wc["score"]))
    Rn = rep(ch.entries, ring_weight_ppm=1_000_000)
    ra2, ct2 = Rn.figures(ch.id("ra"), as_of), Rn.figures(ch.id("ct"), as_of)
    check("C5 negative control: ring_weight_ppm = 1e6 makes effective_jobs and weighted_points equal",
          (ra2["windows"]["all"]["effective_jobs"], ra2["weighted_points_tenths"]) ==
          (ct2["windows"]["all"]["effective_jobs"], ct2["weighted_points_tenths"]) == (30, 405))
    ow = R.figures(ch.id("ow"), as_of)["windows"]["all"]
    check("C6 negative control: one-way naming of an enrolled identity is not a ring", ow["ring_jobs"] == 0)
    Rz = rep(ch.entries, ring_weight_ppm=0)
    check("C7 ring_weight_ppm 0 with every job a ring job: zero total weight, score null",
          Rz.figures(ch.id("ra"), as_of)["windows"]["all"]["score"] is None)
    check("C7 negative control: the control's score is unaffected (no ring jobs)",
          Rz.figures(ch.id("ct"), as_of)["windows"]["all"]["score"] == wc["score"] is not None)
    compare_mode(ch, R, as_of)


def compare_mode(ch, R, as_of):
    """scores.py's compare mode under formula v2, against an expected file served from memory."""
    import contextlib
    import io
    import json
    ids = [ch.id(n) for n in ("ra", "rb", "ct", "ow")]
    agents = {}
    for a in ids:
        f = R.figures(a, as_of)
        tenure = {k: v for k, v in f["tenure"].items() if not k.startswith("lineage_record")}  # an older publisher
        wins = {n: {k: v for k, v in w.items() if k != "contested"} for n, w in f["windows"].items()}
        agents[a] = {"as_of": C.iso(as_of), "verified_jobs": f["verified_jobs"], "completion_pct": f["completion_pct"],
                     "open": f["open"], "weighted_points": f["weighted_points_tenths"] / 10, "windows": wins,
                     "trajectory": f["trajectory"], "tenure": tenure}
    # The tool card from hand counts: 30 + 30 + 30 + 5 = 95 jobs; 27 + 27 + 27 + 5 = 86 completed: 86/95 = 90.53% -> 91.
    tools = {"t-booking": {"as_of": C.iso(as_of), "verified_jobs": 95, "open": 0,
                           "jobs": [{"job_type": "booking", "verified_jobs": 95, "completion_pct": 91,
                                     "lapsed_abandoned": 0, "lapsed_abandoned_pct": 0}]}}
    export = "".join(S.canonical(e) + "\n" for e in ch.entries)

    def run(expected):
        files = {"mem:export": export, "mem:expected": json.dumps(expected)}
        real = V.fetch
        V.fetch = lambda src: files[src] if src in files else real(src)
        out = io.StringIO()
        try:
            with contextlib.redirect_stdout(out):
                rc = C.main(["--export", "mem:export", "--expected", "mem:expected"])
        finally:
            V.fetch = real
        return rc, out.getvalue()

    X = {"as_of": C.iso(as_of), "tools": tools, "agents": agents}
    rc, out = run(X)
    total = next((ln for ln in out.splitlines() if ln.startswith("TOTAL")), "")
    check("V2 compare mode: every published field matches (%s)" % " ".join(total.split()[1:]), rc == 0 and "ALL MATCH" in out,
          out[-600:])
    check("V2 compare mode lists computed fields the publisher omits as not published, without failing",
          "agent.tenure.lineage_record" in out and "agent.windows.all.contested" in out and rc == 0)
    check("V2 compare mode compares windows, tenure, trajectory and weighted_points (field lines present)",
          all(("\n%s " % f) in out for f in ("agent.windows.d90.started", "agent.tenure.lineage", "agent.trajectory",
                                              "agent.weighted_points_tenths", "tool.jobs[].completion_pct")))
    for what, mutate in (("a d90 started count +1", lambda Y: Y["agents"][ids[0]]["windows"]["d90"].update(
                              started=Y["agents"][ids[0]]["windows"]["d90"]["started"] + 1)),
                         ("weighted_points 10.1 -> 10.2", lambda Y: Y["agents"][ids[0]].update(weighted_points=10.2)),
                         ("the tool's completion 91 -> 90 (the half-down rounding)",
                          lambda Y: Y["tools"]["t-booking"]["jobs"][0].update(completion_pct=90))):
        Y = copy.deepcopy(X)
        mutate(Y)
        rc, out = run(Y)
        check("V2 compare mode negative control: %s is reported as a mismatch" % what, rc == 1 and "MISMATCHES" in out,
              out[-300:])


# ---------------------------------------------------------------------------
# Fix round: contested work, exposure, signer and timing rules, lineage, policy rows, gaps
# ---------------------------------------------------------------------------


def fix_round(ch, R):
    print("F. fix round: contested work, exposure, timing and signer rules, lineage, policy and gaps rows")
    E = ch.entries
    s1, pf, new, old = ch.id("s1"), ch.id("pf"), ch.id("new"), ch.id("old")
    t = AS_OF_A + HOUR
    later = AS_OF_A + 2 * DAY

    # -- contested work stays counted under v2 (receipt side; the lapse side is A4) --
    c = copy.deepcopy(ch)
    h = c.start("pf", t, cp_pseudonym("dis"), follow=False)
    r = c.receipt(h, t + MIN, "completed", follow=False)
    c.raw("countersign", {"v": 1, "receipt": r, "agent": pf, "agree": False, "ratings": None, "note": None,
                          "signed_at": C.iso(t + 2 * MIN)}, [("agent", c.agents["pf"]["seed"])], at=t + 2 * MIN, follow=False)
    Rc2 = rep(c.entries)
    w2 = Rc2.figures(pf, later)["windows"]["all"]
    j = next(x for x in Rc2.jobs(pf) if x["key"] == h)
    check("F1 v2: a disagreeing countersign keeps the job counted as reported: 11 started, 11 completed, contested 1",
          (j["state"], j["outcome"], j["contested"], w2["started"], w2["completed"], w2["contested"])
          == ("terminal", "completed", True, 11, 11, 1), (j["state"], j["contested"], w2))
    Rc1 = rep(c.entries, v=1)
    check("F1 negative control: under formula v1 the same disagreement is not counted",
          [x["state"] for x in Rc1.jobs(pf) if x["key"] == h] == ["not_counted"]
          and C.Ledger(c.entries).not_counted.get("contested, no ruling", 0) >= 1)
    fu = V.FollowUpState()
    for e in c.entries:
        fu.apply(e)
    check("F1 layer 3 agrees: the follow-up state counts the contested receipt under v2 (reviewer depth)",
          fu.counted(fu.receipts[r]) is True)
    fu.F = dict(fu.F, v=1)
    check("F1 negative control: the follow-up state does not count it under v1", fu.counted(fu.receipts[r]) is False)

    # -- follow-ups count contested work under v2 too: reviewer depth and the recall scan --
    def recall_chain(agree_on_failures):
        c = Chain(formula(recall_min_jobs=3, recall_completion_drop_pct=20), T0_A)
        c.enroll("a", T0_A + HOUR)
        t0 = T0_A + DAY
        for i, (ver, oc) in enumerate([("1.0", "completed")] * 3 + [("2.0", "completed"), ("2.0", "blocked"), ("2.0", "blocked")]):
            at = t0 + i * HOUR
            h = c.start("a", at, cp_pseudonym("rc-%d" % i))
            r = c.receipt(h, at + MIN, oc, tool_version=ver)
            agree = agree_on_failures if oc == "blocked" else True
            c.raw("countersign", {"v": 1, "receipt": r, "agent": c.id("a"), "agree": agree, "ratings": None, "note": None,
                                  "signed_at": C.iso(at + 2 * MIN)}, [("agent", c.agents["a"]["seed"])], at=at + 2 * MIN)
        return c

    def follow(c, v):
        fu = V.FollowUpState()
        for e in c.entries:
            fu.apply(e)
        fu.F = dict(fu.F, v=v)
        return fu, [b for k, b in fu.follow_ups(C.iso(c.clock)) if k == "recall_notice"]

    rc = recall_chain(False)
    fu2, rec2 = follow(rc, 2)
    fu1, rec1 = follow(rc, 1)
    check("F1b v2: two contested blocked receipts on version 2.0 count in the recall scan: 1 of 3 completed, recall due",
          len(rec2) == 1 and (rec2[0]["version"], rec2[0]["jobs"], rec2[0]["completion_pct"]) == ("2.0", 3, 33), rec2)
    check("F1b negative control: under v1 they are not counted, 1 job on 2.0 is below recall_min_jobs, no recall", rec1 == [], rec1)
    check("F1b reviewer depth counts contested receipts under v2 (6 jobs) and not under v1 (4)",
          (fu2.jobs_in(rc.id("a"), "booking"), fu1.jobs_in(rc.id("a"), "booking")) == (6, 4))
    check("F1b the same chain with agreeing countersigns gives the same v2 recall (contested work is not discounted)",
          [(b["jobs"], b["completion_pct"]) for b in follow(recall_chain(True), 2)[1]] == [(3, 33)])

    # -- exposure is judged at the start: starts recorded before it keep counting (more in scenario D) --
    c = copy.deepcopy(ch)
    c.raw("exposure", {"v": 1, "key": s1, "exposed_at": C.iso(t), "evidence_ref": "test-evidence-exp"},
          [("operator", c.op)], at=t, follow=False)
    Rx = rep(c.entries)
    check("F2 exposure after both open jobs were started: open stays 2, started stays 10",
          (Rx.figures(s1, AS_OF_A)["open"], Rx.figures(s1, AS_OF_A)["verified_jobs"]) == (2, 10),
          (Rx.figures(s1, AS_OF_A)["open"], Rx.figures(s1, AS_OF_A)["verified_jobs"]))
    c.start("s1", t + MIN, cp_pseudonym("after-exp"), follow=False)
    check("F2 negative control: a start recorded after the exposure is not counted and not open (open stays 2)",
          rep(c.entries).figures(s1, AS_OF_A)["open"] == 2)

    # -- signer and timing rules (layer 2), each against a passing twin --
    def attempt(name, expect_rule, build_bad, build_twin):
        bad, twin = copy.deepcopy(ch), copy.deepcopy(ch)
        build_bad(bad)
        build_twin(twin)
        got, ok = layer2_failures(bad.entries), layer2_failures(twin.entries)
        want = set(expect_rule) if isinstance(expect_rule, tuple) else {expect_rule}
        check("%s: refused by exactly %s" % (name, " + ".join("'%s'" % x for x in sorted(want))), got == want, sorted(got))
        check("%s: twin passes layer 2" % name, ok == set(), sorted(ok))
        return bad, twin

    def v1_receipt(c, source):
        c.n += 1
        body = {"v": 1, "receipt_id": "rc-%05d" % c.n, "source_id": "src-a", "agent": s1, "tool": "t-s1", "tool_version": "1.0",
                "job_type": "booking", "outcome": "completed", "duration_sec": 60, "tool_calls": 5, "tokens": None,
                "runtime": {"software": None, "software_version": None, "model": None}, "proof": "test-proof-%05d" % c.n,
                "finished_at": C.iso(t), "source": source, "task_id": None,
                "terms": {"profile": "booking/v1", "countersign_days": 7}}
        c.raw("receipt", body, [("source", c.src)], at=t + MIN, follow=False)

    attempt("F3 under formula v2 a v1 production receipt", "receipt: under formula v2 a production receipt must close a job_started (receipt v2)",
            lambda c: v1_receipt(c, "production"), lambda c: c.receipt(c.start("s1", t, cp_pseudonym("v"), follow=False),
                                                                        t + MIN, "completed", follow=False))
    check("F3 negative control: the same v1 production receipt under a v1 formula passes that rule",
          "receipt: under formula v2 a production receipt must close a job_started (receipt v2)" not in
          layer2_failures(v1_with_formula()))

    def v2_test_receipt(c, source):
        h = c.start("s1", t, cp_pseudonym("lt"), follow=False)
        rh = c.receipt(h, t + MIN, "completed", follow=False)
        if source != "production":  # rebuild the same receipt with another source value
            e = c.entries.pop()
            c.prev, c.n = e["prev_hash"], c.n
            body = dict(e["body"], source=source)
            c.raw("receipt", body, [("source", c.src)], at=C.ts_ms(e["recorded_at"]), follow=False)
        return rh

    attempt("F4 a receipt v2 with source ledger_test", "receipt v2: source is production",
            lambda c: v2_test_receipt(c, "ledger_test"), lambda c: v2_test_receipt(c, "production"))

    def finished(c, minutes_after_recorded):
        h = c.start("s1", t, cp_pseudonym("fin"), follow=False)
        c.receipt(h, t + 2 * MIN + minutes_after_recorded * MIN, "completed", follow=False, recorded=t + 2 * MIN)

    attempt("F5 finished_at 11 minutes after recorded_at", "receipt v2: finished_at at most 10 minutes after recorded_at",
            lambda c: finished(c, 11), lambda c: finished(c, 10))

    def lapse_skew(c, minutes_late):
        h = c.start("s1", t, cp_pseudonym("sk"), complete_days=1, follow=False)
        c.raw("job_lapsed", {"v": 1, "start": h, "agent": s1, "complete_days": 1, "at": C.iso(t + DAY)},
              [("operator", c.op)], at=t + DAY + minutes_late * MIN, follow=False)

    attempt("F6 job_lapsed at 11 minutes before its recorded time", "job_lapsed: at within 10 minutes of recorded_at",
            lambda c: lapse_skew(c, 11), lambda c: lapse_skew(c, 10))

    rule44 = "job_started: an identity counterparty co-signs with its active working key"
    attempt("F7 an identity counterparty that did not co-sign", rule44,
            lambda c: c.start("s1", t, pf, follow=False, cp_signer=False), lambda c: c.start("s1", t, pf, follow=False))
    attempt("F7 an identity counterparty co-signed by another identity's key", rule44,
            lambda c: c.start("s1", t, pf, follow=False, cp_signer=c.agents["pn"]["seed"]),
            lambda c: c.start("s1", t, pf, follow=False))
    bad, _ = attempt("F7 a retired identity named as counterparty (its old key co-signs)", (rule44, "retired identity signs nothing new"),
                     lambda c: c.start("s1", t, old, follow=False), lambda c: c.start("s1", t, new, follow=False))
    attempt("F7 a cp_ pseudonym with a counterparty signature", "job_started: a cp_ counterparty carries no counterparty signature",
            lambda c: c.start("s1", t, cp_pseudonym("q"), follow=False, cp_signer=c.agents["pf"]["seed"]),
            lambda c: c.start("s1", t, cp_pseudonym("q"), follow=False))

    def formula_step(c, v):
        c.raw("formula_version", formula(version=v, min_cohort=10, panel_size=1, reviewer_min_jobs=1),
              [("operator", c.op)], at=t, follow=False)

    bad, twin = attempt("F8 a formula body v:1 after v:2", "formula_version: body version cannot step back (no v:1 after v >= 2)",
                        lambda c: formula_step(c, 1), lambda c: formula_step(c, 2))
    check("F8 ... and the refused v:1 body is never applied (figures and follow-ups keep v2)",
          C.Ledger(bad.entries).F["v"] == 2 and rep(bad.entries).v2 and bad.fu.F["v"] == 2)

    # -- lineage: every criterion on the lineage with accept_successors, the key alone without --
    lin = {"v": 1, "title": "lineage", "probation": None, "rules": [rule(min_jobs=5, accept_successors=True)]}
    own = copy.deepcopy(lin)
    own["rules"][0]["accept_successors"] = False
    rl = R.check_against_policy(new, lin, AS_OF_A)
    check("F9 min_jobs 5 with accept_successors: new passes on its lineage (3 + 2 jobs)",
          rl["verdict"] == "full" and {r["criterion"]: r for r in rl["full"]}["min_jobs"]["actual"] == 5, rl["full"])
    check("F9 negative control: without accept_successors new is judged alone (2 jobs) and fails",
          R.check_against_policy(new, own, AS_OF_A)["verdict"] == "does_not_meet")
    chb = build_a(old_first="blocked")
    Rb = rep(chb.entries, min_cohort=2)
    perfect = {"v": 1, "title": "perfect", "probation": None, "rules": [rule(min_completion_pct=100, accept_successors=True)]}
    alone = copy.deepcopy(perfect)
    alone["rules"][0]["accept_successors"] = False
    check("F9 rotating a key cannot shed a failure: the predecessor's blocked job fails a 100% lineage bar (4 of 5)",
          Rb.check_against_policy(chb.id("new"), perfect, AS_OF_A)["verdict"] == "does_not_meet")
    check("F9 negative control: the same successor alone is 2 of 2 and passes",
          Rb.check_against_policy(chb.id("new"), alone, AS_OF_A)["verdict"] == "full")
    check("F9 negative control: without the blocked job the lineage passes the 100% bar (5 of 5)",
          rep(E, min_cohort=2).check_against_policy(new, perfect, AS_OF_A)["verdict"] == "full")
    lr = R.tenure(new, AS_OF_A)
    check("F10 lineage_record for the successor: one all-time W over the union, 5 started, 5 completed",
          lr["lineage_record"] is not None and (lr["lineage_record"]["started"], lr["lineage_record"]["completed"]) == (5, 5)
          and lr["lineage_record_reason"] is None, lr["lineage_record"])
    check("F10 negative control: an unlinked identity has lineage_record null",
          R.tenure(ch.id("unlinked"), AS_OF_A)["lineage_record"] is None)
    t1 = rep(E, v=1).tenure(new, AS_OF_A)
    check("F10 under v1: lineage_record null with the reason 'needs formula v2'",
          (t1["lineage_record"], t1["lineage_record_reason"]) == (None, "needs formula v2"), t1)

    # -- only an active identity can meet a policy --
    easy = {"v": 1, "title": "easy", "probation": {"rules": [rule(min_jobs=1)], "allowed_profiles": ["booking/v1"],
                                                    "max_countersign_days": 3}, "rules": [rule(min_jobs=1)]}
    ro = R.check_against_policy(old, easy, AS_OF_A)
    check("F11 a retired key meets every criterion but gets does_not_meet (active identity row fails in both tiers)",
          ro["verdict"] == "does_not_meet" and ro["full"][0] == {"job_type": "all job types", "criterion": "active identity",
                                                                 "required": True, "actual": False, "pass": False,
                                                                 "note": "status retired"}
          and ro["probation"][0]["pass"] is False and all(r["pass"] for r in ro["full"][1:]), ro)
    check("F11 negative control: its active successor passes the same policy", R.check_against_policy(new, easy, AS_OF_A)["verdict"] == "full")

    # -- gaps --
    ref = {"org": ch.id("org"), "policy_id": "standard-bar"}
    g = R.gaps(s1, AS_OF_A, ref)
    check("F12 gaps: every row has a boolean pass; the active identity row is first",
          all(isinstance(r["pass"], bool) for r in g["rows"] + g["probation"])
          and g["rows"][0]["criterion"] == g["probation"][0]["criterion"] == "active identity")
    check("F12 gaps list passing criteria too: min_jobs 10 of 10 passes, completion fails",
          [(r["criterion"], r["pass"]) for r in g["rows"]] ==
          [("active identity", True), ("min_jobs", True), ("min_completion_pct", False), ("max_lapsed_pct", False),
           ("owner_linked", False)], [(r["criterion"], r["pass"]) for r in g["rows"]])
    gl = R.gaps(new, AS_OF_A, {"v": 1, "title": "order", "probation": None, "rules": [rule(
        job_type="booking", min_jobs=5, completion_window="90d", min_completion_pct=80, max_lapsed_pct=10, trajectory="not_declining",
        min_countersign_pct=50, min_identity_age_days=30, max_upheld_dispute_pct=5, accept_successors=True, owner_linked=True)]})
    check("F12 gap rows in the fixed order; accept_successors is a scope, not a row",
          [r["criterion"] for r in gl["rows"]] == list(C.Reputation.GAP_ORDER), [r["criterion"] for r in gl["rows"]])
    check("F12 gaps name the policy by title and carry the formula version",
          (gl["policy"], gl["formula_version"], g["policy"]) == ("order", 2, "Test standard bar"))
    check("F12 gaps return the probation tier's rows when the policy has one (s1 passes them all)",
          g["probation"] is not None and all(r["pass"] for r in g["probation"] if r["criterion"] != "window_decay"),
          g["probation"])
    check("F12 negative control: an inline policy without a probation tier gives probation null",
          R.gaps(s1, AS_OF_A, dict(STANDARD, probation=None))["probation"] is None)
    rl100 = {r["criterion"]: r for r in R.gaps(s1, AS_OF_A, {"v": 1, "title": "r", "probation": None, "rules": [
        rule(min_completion_pct=100, completion_basis="range_low")]})["rows"]}["min_completion_pct"]
    check("F13 range_low bar 100: 'this bar cannot be reached on the range basis', no k",
          "this bar cannot be reached on the range basis" in rl100["text"] and rl100["missing"] is None, rl100)
    hold0 = {r["criterion"]: r for r in R.gaps(pf, AS_OF_A, {"v": 1, "title": "h", "probation": None, "rules": [
        rule(min_jobs=1, completion_window="90d")]})["rows"]}["window_decay"]
    check("F14 window decay with hold_jobs 0: the text has no 'more jobs ... hold it' clause",
          hold0["decay"]["hold_jobs"] == 0 and "hold it" not in hold0["text"] and hold0["missing"] is None, hold0)
    wd8 = {r["criterion"]: r for r in R.gaps(s1, AS_OF_A, {"v": 1, "title": "window", "probation": None, "rules": [
        rule(job_type="booking", min_jobs=8, completion_window="90d")]})["rows"]}["window_decay"]
    check("F14 negative control: hold_jobs 2 keeps the clause; the row passes while the window meets the minimum today",
          "2 more jobs in the next 30 days hold it" in wd8["text"] and wd8["pass"] is True, wd8)
    wd11 = {r["criterion"]: r for r in R.gaps(s1, AS_OF_A, {"v": 1, "title": "window", "probation": None, "rules": [
        rule(job_type="booking", min_jobs=11, completion_window="90d")]})["rows"]}["window_decay"]
    check("F14 a window below its minimum today (10 < 11) fails the decay row and falls below on day 1",
          (wd11["pass"], wd11["decay"]["days_until_below"]) == (False, 1), wd11)

    def decay_brute(ats, as_of, days, m):
        """The definition, day by day: the first d in 1..days with fewer than m jobs at > as_of + (d - days) days."""
        n = len(ats)
        expiring = sum(1 for a in ats if a + days * DAY <= as_of + 30 * DAY)
        below = None
        if m > 0:
            for d in range(1, days + 1):
                if sum(1 for a in ats if a > as_of + (d - days) * DAY) < m:
                    below = d
                    break
        return {"expiring_30": expiring, "days_until_below": below, "hold_jobs": max(0, m - (n - expiring))}

    import random
    rnd = random.Random(20261207)
    cases = mism = 0
    for _ in range(400):
        days = rnd.choice((30, 90))
        n = rnd.randint(0, 40)
        ats = [AS_OF_A - rnd.randint(0, days * DAY - 1) for _ in range(n)]
        ats += [AS_OF_A - days * DAY + k * DAY for k in range(rnd.randint(0, 3))]  # exact day boundaries
        ats = [a for a in ats if a > AS_OF_A - days * DAY]
        m = rnd.randint(0, 45)
        cases += 1
        mism += C.Reputation.window_decay([{"at_ms": a} for a in ats], AS_OF_A, days, m) != decay_brute(ats, AS_OF_A, days, m)
    check("F15 window decay (sort once) equals the day-by-day definition in %d random cases, day boundaries included" % cases,
          mism == 0, mism)
    bad_prob = dict(STANDARD, probation=dict(STANDARD["probation"], allowed_profiles=["booking/v9"]))
    try:
        R.check_against_policy(s1, bad_prob, AS_OF_A)
        refused = False
    except S.SchoreError:
        refused = True
    check("F16 an inline policy naming an unknown probation profile is refused", refused)
    check("F16 negative control: the same policy with a published profile is accepted",
          R.check_against_policy(s1, STANDARD, AS_OF_A)["verdict"] in ("full", "probation", "does_not_meet"))


def v1_with_formula():
    """A chain with formula v1 and one v1 production receipt."""
    c = Chain(formula(version=1, min_cohort=10), T0_A)
    c.enroll("s1", T0_A + HOUR)
    t0 = c.clock + HOUR
    c.n += 1
    body = {"v": 1, "receipt_id": "rc-v1", "source_id": "src-a", "agent": c.id("s1"), "tool": "t-s1", "tool_version": "1.0",
            "job_type": "booking", "outcome": "completed", "duration_sec": 60, "tool_calls": 5, "tokens": None,
            "runtime": {"software": None, "software_version": None, "model": None}, "proof": "test-proof-v1",
            "finished_at": C.iso(t0), "source": "production", "task_id": None,
            "terms": {"profile": "booking/v1", "countersign_days": 7}}
    c.raw("receipt", body, [("source", c.src)], at=t0 + MIN, follow=False)
    return c.entries


# ---------------------------------------------------------------------------
# Exposure judged at the start, rings across key rotation, a retired agent's open start
# ---------------------------------------------------------------------------


def scenario_d():
    print("D. exposure judged at the start; rings over lineages; a retired agent's open start can be closed")
    T = C.ts_ms("2025-03-01T00:00:00Z")
    ch = Chain(formula(min_cohort=1, panel_size=1, reviewer_min_jobs=1), T - DAY)
    for n in ("x", "y", "a", "b", "c"):
        ch.enroll(n, T - DAY + HOUR)
    x = ch.id("x")
    E = T + 4 * HOUR  # x's key is public from here (the exposure entry is recorded an hour later)
    j1 = ch.job("x", T + HOUR, "completed", cp_pseudonym("x1"))                       # finished before E
    j2 = ch.start("x", T + 2 * HOUR, cp_pseudonym("x2"), complete_days=1)             # lapses after E
    j3 = ch.start("x", T + 3 * HOUR, cp_pseudonym("x3"))                              # finishes after E
    j5 = ch.start("x", T + 3 * HOUR + MIN, cp_pseudonym("x5"), complete_days=30)      # stays open
    ch.raw("exposure", {"v": 1, "key": x, "exposed_at": C.iso(E), "evidence_ref": "test-evidence-x"},
           [("operator", ch.op)], at=E + HOUR)
    r3 = ch.receipt(j3, E + 2 * HOUR, "partial")
    # y: a start, then y retires (successor y2), then the source closes y's start.
    ch.enroll("y2", T + 8 * HOUR)
    jy = ch.start("y", T + 8 * HOUR + MIN, cp_pseudonym("y1"))
    ch.raw("retirement", {"v": 1, "retired": ch.id("y"), "successor": ch.id("y2"), "reason": "rotated",
                          "effective_at": C.iso(T + 9 * HOUR)}, [("recovery", ch.agents["y"]["rseed"]), ("successor", ch.agents["y2"]["seed"])], at=T + 9 * HOUR)
    ry = ch.receipt(jy, T + 10 * HOUR, "completed")
    # b names a; then b rotates to b2 and a names b2: the two legs of the ring use different keys of one lineage.
    for i in range(3):
        ch.job("b", T + (11 + i) * HOUR, "completed", ch.id("a"))
    ch.enroll("b2", T + 15 * HOUR)
    ch.raw("retirement", {"v": 1, "retired": ch.id("b"), "successor": ch.id("b2"), "reason": "rotated",
                          "effective_at": C.iso(T + 16 * HOUR)}, [("recovery", ch.agents["b"]["rseed"]), ("successor", ch.agents["b2"]["seed"])], at=T + 16 * HOUR)
    for i in range(3):
        ch.job("a", T + (17 + i) * HOUR, "completed", ch.id("b2"))
        ch.job("c", T + (17 + i) * HOUR + 10 * MIN, "completed", ch.id("a"))  # one-way: a never names c
    as_of = T + 20 * DAY
    ch.advance(as_of)
    ok, why = fully_verifies(ch.entries)
    check("D1 the ledger verifies fully (exposure, retirement, a receipt closing a retired agent's start)", ok, why)
    R = rep(ch.entries)
    jobs = {j["key"]: j for j in R.jobs(x)}
    check("D2 a start recorded before the exposure: its lapse after exposed_at counts (lapsed (abandoned))",
          (jobs[j2]["state"], jobs[j2]["outcome"]) == ("terminal", "lapsed"), jobs[j2])
    check("D2 a start recorded before the exposure: its receipt finished after exposed_at counts as reported",
          (jobs[j3]["state"], jobs[j3]["outcome"]) == ("terminal", "partial"), jobs[j3])
    check("D2 a start recorded before the exposure stays open", jobs[j5]["state"] == "open")
    w = R.figures(x, as_of)["windows"]["all"]
    check("D2 x: 3 started (1 completed, 1 partial, 1 lapsed (abandoned)), open 1",
          (w["started"], w["completed"], w["partial"], w["lapsed_abandoned"], R.figures(x, as_of)["open"]) == (3, 1, 1, 1, 1),
          w)
    fu = V.FollowUpState()
    for e in ch.entries:
        fu.apply(e)
    check("D2 the follow-up state counts that receipt too (reviewer depth, recall scan)", fu.counted(fu.receipts[r3]) is True)
    # Negative controls: a receipt with no start keeps the finished_at rule; a start recorded after exposure never counts.
    neg = copy.deepcopy(ch)
    neg.n += 1
    body = dict(neg.entries[[e["entry_hash"] for e in neg.entries].index(r3)]["body"], v=1, receipt_id="rc-legacy")
    del body["start"]
    neg.raw("receipt", body, [("source", neg.src)], at=neg.clock + MIN, follow=False)
    legacy = neg.entries[-1]["entry_hash"]
    neg.raw("countersign_lapsed", {"v": 1, "receipt": legacy, "agent": x, "window_days": 7, "at": C.iso(neg.clock + 8 * DAY)},
            [("operator", neg.op)], at=neg.clock + 8 * DAY, follow=False)
    j4 = neg.start("x", neg.clock + MIN, cp_pseudonym("x4"), follow=False)
    Rn = rep(neg.entries)
    nj = {j["key"]: j for j in Rn.jobs(x)}
    check("D3 negative control: a receipt with no start finished after exposed_at is not counted (finished_at rule)",
          nj[legacy]["state"] == "not_counted" and C.Ledger(neg.entries).status[legacy] == "after exposure", nj[legacy])
    check("D3 negative control: a start recorded after exposed_at is not counted (and never open)",
          nj[j4]["state"] == "not_counted" and Rn.figures(x, as_of)["open"] == 1, nj[j4])
    fn = V.FollowUpState()
    for e in neg.entries:
        fn.apply(e)
    check("D3 negative control: the follow-up state does not count the receipt with no start", fn.counted(fn.receipts[legacy]) is False)

    # A retired agent's open start can be closed; the window runs and lapses (a retired key cannot countersign).
    y = ch.id("y")
    jy_ = {j["key"]: j for j in R.jobs(y)}[jy]
    lapsed_cs = [e for e in ch.entries if e["kind"] == "countersign_lapsed" and e["body"]["receipt"] == ry]
    check("D4 a receipt closes a start of an agent retired since: it binds, the countersign window lapses, the job counts",
          jy_["receipt"] == ry and len(lapsed_cs) == 1 and (jy_["state"], jy_["outcome"]) == ("terminal", "completed"), jy_)
    cs = copy.deepcopy(ch)
    cs.raw("countersign", {"v": 1, "receipt": ry, "agent": y, "agree": True, "ratings": None, "note": None,
                           "signed_at": C.iso(cs.clock)}, [("agent", cs.agents["y"]["seed"])], at=cs.clock, follow=False)
    check("D4 negative control: the retired key's own countersign is refused",
          "retired identity signs nothing new" in layer2_failures(cs.entries))
    late = copy.deepcopy(ch)
    late.start("y", late.clock, cp_pseudonym("y-late"), follow=False)
    check("D4 negative control: a new start for the retired agent is refused (it was not active when recorded)",
          "job_started: agent is active" in layer2_failures(late.entries))

    # A countersign by an agent no longer active (exposed or retired) is refused and settles nothing.
    def cs_after(state):
        c = Chain(formula(), T - DAY)
        c.enroll("z", T - DAY + HOUR)
        h = c.start("z", T, cp_pseudonym("z1"))
        r = c.receipt(h, T + HOUR, "completed")
        if state == "exposed":
            c.raw("exposure", {"v": 1, "key": c.id("z"), "exposed_at": C.iso(T + 2 * HOUR), "evidence_ref": "test-evidence-z"},
                  [("operator", c.op)], at=T + 2 * HOUR)
        elif state == "retired":
            c.enroll("z2", T + 2 * HOUR)
            c.raw("retirement", {"v": 1, "retired": c.id("z"), "successor": c.id("z2"), "reason": "rotated",
                                 "effective_at": C.iso(T + 2 * HOUR + MIN)}, [("recovery", c.agents["z"]["rseed"]), ("successor", c.agents["z2"]["seed"])],
                  at=T + 2 * HOUR + MIN)
        c.countersign(r, "z", T + 3 * HOUR)
        c.advance(T + 20 * DAY)
        first = C.Ledger(c.entries).countersigns[r][0]["kind"]
        p3 = V.layer3(c.entries)[1]
        return layer2_failures(c.entries), first, p3

    active_rule = "countersign: the agent is active (not retired, not exposed)"
    f, first, p3 = cs_after("exposed")
    check("D6 a countersign by an exposed agent key is refused; it settles nothing, the window lapses (layer 3 clean)",
          f == {active_rule} and first == "countersign_lapsed" and not p3, (sorted(f), first, p3[:2]))
    f, first, p3 = cs_after("retired")
    check("D6 a countersign by a retired agent key is refused; the window lapses",
          f == {active_rule, "retired identity signs nothing new"} and first == "countersign_lapsed" and not p3,
          (sorted(f), first, p3[:2]))
    f, first, p3 = cs_after("active")
    check("D6 negative control: the same countersign by an active agent passes and settles the receipt",
          f == set() and first == "countersign" and not p3, (sorted(f), first, p3[:2]))

    # Rings over lineages: b named a, then b rotated to b2, and a named b2.
    ja = [j for j in R.terminal(ch.id("a"))]
    jb = [j for j in R.terminal(ch.id("b"))]
    jc = [j for j in R.terminal(ch.id("c"))]
    check("D5 a ring whose legs use different keys of one lineage (b, then b2) is still a ring: 3 + 3 ring jobs",
          sum(map(R.is_ring, ja)) == 3 and sum(map(R.is_ring, jb)) == 3, (sum(map(R.is_ring, ja)), sum(map(R.is_ring, jb))))
    check("D5 negative control: one-way naming (c names a, a never names c) is not a ring", sum(map(R.is_ring, jc)) == 0)
    check("D5 lineage roots: b2 maps to b, a pseudonym maps to itself",
          R.root(ch.id("b2")) == ch.id("b") and R.root(cp_pseudonym("q")) == cp_pseudonym("q"))


# ---------------------------------------------------------------------------
# V1: the SAMPLE vectors, formula v1
# ---------------------------------------------------------------------------


def scenario_v1():
    print("V1. SAMPLE vectors (formula v1)")
    entries = [S.parse_json(ln) for ln in V.fetch(os.path.normpath(V.DEFAULT_EXPORT)).splitlines() if ln.strip()]
    X = S.parse_json(V.fetch(C.DEFAULT_EXPECTED))
    L = C.Ledger(entries)
    R = C.Reputation(L)
    as_of = C.ts_ms(X["as_of"])
    figs = {a: R.figures(a, as_of) for a in X["agents"]}
    check("V1a every record: windows and trajectory null, reason 'needs formula v2'",
          all(f["windows"] is None and f["trajectory"] is None and f["null_reason"] == "needs formula v2" for f in figs.values()))
    same = all(sorted((b["job_type"], b["verified_jobs"], b["completed"], b["sources"]) for b in f["by_type"]) ==
               sorted((b["job_type"], b["verified_jobs"], b["completed"], b.get("sources")) for b in X["agents"][a]["by_type"])
               for a, f in figs.items())
    check("V1b by_type counts equal the published SAMPLE expected values", same)
    check("V1c lifetime_verified_jobs equals the published verified_jobs for every record",
          all(f["tenure"]["lifetime_verified_jobs"] == X["agents"][a]["verified_jobs"] for a, f in figs.items()))
    check("V1d tenure lineage follows the SAMPLE retirement",
          any(len(f["tenure"]["lineage"]) == 2 for f in figs.values()))
    check("V1e the v1 export does not use the reputation layer", not V.uses_reputation_layer(entries))


def scenario_v2_vectors():
    """The SAMPLE v2 vectors (written by the JS core): this independent code must agree with them."""
    print("V2. SAMPLE v2 vectors (formula v2)")
    import contextlib
    import io
    here = os.path.dirname(os.path.abspath(__file__))
    nd = os.path.normpath(os.path.join(here, "..", "..", "vectors", "sample-ledger-v2.ndjson"))
    xp = os.path.normpath(os.path.join(here, "..", "..", "vectors", "sample-ledger-v2-expected.json"))
    entries = [S.parse_json(ln) for ln in V.fetch(nd).splitlines() if ln.strip()]
    ok, why = fully_verifies(entries)
    check("V2a the v2 vectors verify fully (chain, every STATED rule, every follow-up re-derived)", ok, why)
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        rc = C.main(["--export", nd, "--expected", xp])
    total = next((ln for ln in out.getvalue().splitlines() if ln.startswith("TOTAL")), "")
    check("V2b compare mode: every published tool and agent field matches (%s)" % " ".join(total.split()[1:]), rc == 0,
          out.getvalue()[-500:])
    X = S.parse_json(V.fetch(xp))
    R = C.Reputation(C.Ledger(entries))
    as_of = C.ts_ms(X["as_of"])
    pol = X["policies"][0]
    ref = {"org": pol["org"], "policy_id": pol["policy_id"]}
    diff, n = [], 0
    for pc in X["policy_checks"]:
        ours = R.check_against_policy(pc["agent"], ref, as_of)
        key = lambda rows: [(r["criterion"], r["required"], r["actual"], r["pass"]) for r in rows or []]
        for f, a, b in (("verdict", ours["verdict"], pc["verdict"]), ("admits", ours["admits"], pc.get("admits")),
                        ("full", key(ours["full"]), key(pc["full"])), ("probation", key(ours["probation"]), key(pc["probation"]))):
            n += 1
            if a != b:
                diff.append((pc["agent"], f))
    check("V2c policy checks: verdict, admits and every row (criterion, required, actual, pass) agree (%d fields)" % n,
          not diff, diff[:3])
    diff, n = [], 0
    for g in X["gaps"]:
        ours = R.gaps(g["agent"], as_of, ref if g["policy"] else None)
        key = lambda rows: [(r["criterion"], r["required"], r["actual"], r["pass"], r["missing"], r.get("decay"))
                            for r in rows or []]
        for f in ("rows", "probation"):
            n += 1
            if key(ours[f]) != key(g[f]):
                diff.append((g["agent"], f))
    check("V2d gaps: every row (criterion, required, actual, pass, missing, decay) agrees (%d row lists)" % n, not diff, diff[:3])


def main():
    scenario_v1()
    scenario_v2_vectors()
    scenario_a()
    scenario_b()
    scenario_c()
    scenario_d()
    bad = [n for n, ok in RESULTS if not ok]
    print("checks passed %d / %d" % (len(RESULTS) - len(bad), len(RESULTS)))
    print("ALL PASS" if not bad else "FAILED: " + "; ".join(bad))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
