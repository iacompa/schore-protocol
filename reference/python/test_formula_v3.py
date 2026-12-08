"""Formula v3 (DRAFT) checks for the Python reference, written from spec/04-scoring.md §12 and
spec/02 §3.7, §3.8 without reading the JS core, with negative controls.

Usage:  python3 reference/python/test_formula_v3.py

Inputs: vectors/sample-ledger-v3.ndjson (a SAMPLE chain under a formula v3 body) and
vectors/formula-v3-vectors.json (the figures the JS reference core computed from it).

  P  pure functions: credibility, basis weighting and the claim effect, every case.
  L  the v3 SAMPLE chain: hash links and entry signatures verify; every chain-of-work link's
     signatures verify over the link message, and a link marked verified has both.
  R  recomputed here from the chain: each party's resolved claims and credibility, each job's
     basis weight and claim weight, and the worker's score; all agree with the JS figures.
  N  negative controls: no floor, a flipped panel result, a forged link signature, and the
     basis weight left out each change a figure or are caught.
  A  attested basis (spec/02 §3.7, spec/06 §7.1) in the scorer: every job row's (state, contested)
     equals the JS core's L.jobs() on the chain and on three prefixes of it.
  V  verify_export.py on the chain: layer 2 has no failing rule (stated or inferred) and layer 3 no
     problem; then one forced-bad copy per version 3 layer-2 rule, each rejected by that rule, and
     two forced-bad copies layer 3 rejects.
"""

import contextlib
import copy
import io
import json
import os
import subprocess
import sys

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import schore as S  # noqa: E402
import scores as C  # noqa: E402
import verify_export as V  # noqa: E402

ROOT = os.path.join(HERE, "..", "..")
RESULTS = []
M = 1_000_000


def check(name, ok, detail=""):
    RESULTS.append((name, bool(ok)))
    print("  %-78s %s%s" % (name, "ok" if ok else "FAILED", "" if ok or not detail else "  (%s)" % (detail,)))


# ---------------------------------------------------------------- spec 04 §12, as written there
def credibility_ppm(upheld, not_upheld, prior, floor_ppm):
    """§12.1: max(floor, floor((U + prior) * 1e6 / (U + N + 2 * prior))), a neutral prior."""
    return max(floor_ppm, (upheld + prior) * M // (upheld + not_upheld + 2 * prior))


def basis_weighted(weight_ppm, basis_ppm):
    """§12.2: the job's weight times its basis weight, in millionths, floored."""
    return weight_ppm * basis_ppm // M


def quality_micro(F, outcome, ratings):
    """04 §4 per-job quality in micro-units (outcome milli x 1000, or the rated blend)."""
    o = F["outcome_milli"][outcome]
    if ratings is None:
        return 1000 * o
    rr = C.round_half_up(1000 * (ratings["usefulness"] + ratings["ease"] + ratings["reliability"]), 15)
    return F["outcome_weight_milli"] * o + F["rating_weight_milli"] * rr


def claim_adjusted(F, outcome, ratings, w):
    """§12.3: q' = round_half_up(q * (1e6 - w) + q_blocked_unrated * w, 1e6); w = 0 leaves q."""
    q = quality_micro(F, outcome, ratings)
    if w == 0:
        return q
    return C.round_half_up(q * (M - w) + quality_micro(F, "blocked", None) * w, M)


def load():
    with open(os.path.join(ROOT, "vectors", "sample-ledger-v3.ndjson"), encoding="utf-8") as fh:
        entries = [S.parse_json(line) for line in fh if line.strip()]
    with open(os.path.join(ROOT, "vectors", "formula-v3-vectors.json"), encoding="utf-8") as fh:
        X = json.load(fh)
    return entries, X


def link_message(rb, index, link):
    """02 §3.8: UTF-8(canonical({t, receipt_id, source_id, job_type, index, hirer, hired, relation}))."""
    return S.canonical({"t": "schore/chain-link/v1", "receipt_id": rb["receipt_id"], "source_id": rb["source_id"], "job_type": rb["job_type"],
                        "index": index, "hirer": link["hirer"], "hired": link["hired"], "relation": link["relation"]}).encode("utf-8")


def verify_raw(pub_b64, sig_obj, msg):
    try:
        return sig_obj["key"] == pub_b64 and S.ed25519_verify(S.b64url_decode(pub_b64, 32), msg, S.b64url_decode(sig_obj["sig"], 64))
    except S.SchoreError:
        return False


def link_problems(entries):
    """Every chain link: a present signature verifies with the right key; verified needs both."""
    pubs, srcs, out, n = {}, {}, [], 0
    for e in entries:
        b = e["body"]
        if e["kind"] == "identity_enrolled":
            pubs[S.key_id(S.b64url_decode(b["agent_key"], 32))] = b["agent_key"]
        elif e["kind"] == "source_registered":
            srcs[b["source_id"]] = b["source_key"]
        elif e["kind"] == "receipt" and b.get("v") == 3 and b.get("chain"):
            for i, link in enumerate(b["chain"]["links"]):
                n += 1
                msg = link_message(b, i, link)
                hs = link["hirer_sig"] is not None and link["hirer"] in pubs and verify_raw(pubs[link["hirer"]], link["hirer_sig"], msg)
                ss = link["source_sig"] is not None and verify_raw(srcs[b["source_id"]], link["source_sig"], msg)
                if link["hirer_sig"] is not None and not hs:
                    out.append("seq %d link %d: hirer_sig does not verify" % (e["seq"], i))
                if link["source_sig"] is not None and not ss:
                    out.append("seq %d link %d: source_sig does not verify" % (e["seq"], i))
                if link["verified"] and not (hs and ss):
                    out.append("seq %d link %d: verified without both signatures" % (e["seq"], i))
    return out, n


def recompute(entries, as_of, floor_override=None):
    """Credibility per party, claim weight per receipt, and per-job rows, from the chain alone."""
    F = next(e["body"] for e in entries if e["kind"] == "formula_version")
    cred = F["credibility"]
    floor = cred["floor_ppm"] if floor_override is None else floor_override
    assert cred["window"] == "all", "this check reads window all only"
    claims, results, disputes = {}, {}, {}
    receipts, ratings, lapses, starts, agreed = {}, {}, {}, {}, set()
    for e in entries:
        k, b, h = e["kind"], e["body"], e["entry_hash"]
        if k == "claim_filed":
            claims[h] = b
        elif k == "claim_resolved" and b["at"] <= as_of:
            results[b["claim"]] = b["result"]
        elif k == "dispute_opened":
            disputes[h] = {"by": b["by"], "result": None}
        elif k == "dispute_resolved" and b["at"] <= as_of:
            disputes[b["dispute"]]["result"] = b["result"]
        elif k == "appeal" and b["at"] <= as_of:
            disputes[b["dispute"]]["result"] = None  # 06 §5 item 2: open again until round 2 resolves
        elif k == "receipt":
            receipts[h] = b
        elif k == "countersign" and b["agree"]:
            ratings[b["receipt"]] = b["ratings"]
            agreed.add(b["receipt"])
        elif k == "job_started":
            starts[h] = b
        elif k == "job_lapsed":
            lapses[h] = b
    # 06 §7 items 4-5: a panel's result recorded by as_of (always before the deadline); else, from the
    # claim's at + 30 days on, closed unresolved (counts in neither, weighs nothing); else open (None).
    def result(h):
        if h in results:
            return results[h]
        return "unresolved" if C.ts_ms(as_of) >= C.ts_ms(claims[h]["at"]) + 30 * C.DAY_MS else None
    tally = {}
    for h, c in claims.items():
        if result(h) in ("upheld", "not_upheld"):
            t = tally.setdefault(c["by"], [0, 0])
            t[0 if result(h) == "upheld" else 1] += 1
    for d in disputes.values():
        if d["result"] is not None:
            t = tally.setdefault(d["by"], [0, 0])
            t[1 if d["result"] == "uphold" else 0] += 1  # the outcome stood: the opener's claim was not upheld
    def credibility(p):
        u, n = tally.get(p, [0, 0])
        return credibility_ppm(u, n, cred["prior"], floor)
    def claim_w(rh):
        w = 0
        for h, c in claims.items():
            if c["target"] != rh or c["claim"] not in ("agent_failed", "not_delivered") or c["against"] != receipts[rh]["agent"] or c["at"] > as_of:
                continue
            r = result(h)
            w = max(w, M if r == "upheld" else 0 if r in ("not_upheld", "unresolved") else credibility(c["by"]))
        return w
    rows = []
    for h, b in receipts.items():
        if b["source"] != "production":
            continue
        if b["terms"]["basis"] == "attested" and h not in agreed:
            continue  # 02 §3.7 item 4: an attested job counts only on the worker's agreeing countersign
        rows.append({"job": h, "agent": b["agent"], "outcome": b["outcome"], "basis": b["terms"]["basis"], "ratings": ratings.get(h),
                     "at_ms": C.ts_ms(b["finished_at"]), "claim_w_ppm": claim_w(h)})
    for h, b in lapses.items():
        st = starts[b["start"]]
        rows.append({"job": h, "agent": b["agent"], "outcome": "lapsed", "basis": st["terms"]["basis"], "ratings": None, "at_ms": C.ts_ms(b["at"]), "claim_w_ppm": 0})
    return F, tally, credibility, rows


def score_v3(F, rows, as_of_ms, use_basis=True):
    """04 §4 with §12: w = decay x basis-weighted job weight; q = the claim-adjusted quality."""
    table, unit = F["decay_table_ppm"], F["decay_unit_days"]
    num = den = 0
    for r in rows:
        age = max(0, (as_of_ms - r["at_ms"]) // C.DAY_MS)
        wj = basis_weighted(M, F["basis_weight_ppm"][r["basis"]]) if use_basis else M  # no ring pairs on this chain (checked)
        w = table[min(age // unit, len(table) - 1)] * wj
        num += w * claim_adjusted(F, r["outcome"], r["ratings"], r["claim_w_ppm"])
        den += w
    return None if den == 0 else C.round_half_up(50 * num, M * den)


def score_exact(F, rows, as_of_ms, use_basis=True):
    """score_v3 before rounding, as an exact fraction (a control that cannot be hidden by rounding)."""
    import fractions
    table, unit = F["decay_table_ppm"], F["decay_unit_days"]
    num = den = 0
    for r in rows:
        age = max(0, (as_of_ms - r["at_ms"]) // C.DAY_MS)
        wj = basis_weighted(M, F["basis_weight_ppm"][r["basis"]]) if use_basis else M
        w = table[min(age // unit, len(table) - 1)] * wj
        num += w * claim_adjusted(F, r["outcome"], r["ratings"], r["claim_w_ppm"])
        den += w
    return None if den == 0 else fractions.Fraction(50 * num, M * den)


def fmt(t):
    return None if t is None else "%d.%d" % (t // 10, t % 10)


# Expected (state, contested) per job, keyed by the first 16 hex digits of the job key (the start hash). Produced by
# the JS reference core on vectors/sample-ledger-v3.ndjson (SAMPLE data): H.replay(core, entries).L.jobs(), with
# H = reference/js/replay.mjs, on the whole chain and on its first 101, 104 entries. Every job is terminal and not
# contested except the rows listed per case.
JS_ROWS = {
    113: {"512582a816996b3c": ("terminal", True), "ab20bd2868865789": ("not_counted", True)},
    104: {"512582a816996b3c": ("terminal", True), "ab20bd2868865789": ("open", True)},
    101: {"512582a816996b3c": ("terminal", True), "ab20bd2868865789": ("open", False)},
}
JS_KEYS = ["6d90ddb6da3eb7ff", "53efe57f77e60d6c", "e4fa8dd04453a01e", "900ef79d82d6c366", "bcca64317299ffcb",
           "8d96dbd62427efbb", "18cb36d9ef891265", "483cf4a74138e4cc", "74d43dcda26e1ebb", "9b089112c2180831",
           "331e464a995768dc", "a4420e31d8560f44", "fc4de66994aff400", "82caaf1e69ef5e97", "512582a816996b3c",
           "35ce85c30170f62a", "2b1c4a6eb8e018a3", "01f11ac50030c07b", "624f9c04d047e027", "ab20bd2868865789"]


def attested_rows(entries):
    print("A  attested basis in the scorer, against the JS core's rows")
    for n, special in sorted(JS_ROWS.items(), reverse=True):
        R = C.Reputation(C.Ledger(entries[:n]))
        got = [(j["key"][:16], j["state"], j["contested"]) for j in R.jobs()]
        want = [(k,) + special.get(k, ("terminal", False)) for k in JS_KEYS]
        diff = [(g, w) for g, w in zip(got, want) if g != w]
        check("first %d entries: %d job rows agree with L.jobs() on state and contested" % (n, len(want)),
              len(got) == len(want) and not diff, diff[:2])
    # Negative control: with the dispute_expired entry ignored, the expired attested job reads as still open.
    R = C.Reputation(C.Ledger(entries))
    R.expired = set()
    j = next(x for x in R._build_jobs() if x["key"].startswith("ab20bd2868"))
    check("negative control: ignoring dispute_expired leaves the attested job open, not not_counted",
          (j["state"], j["contested"]) == ("open", True), (j["state"], j["contested"]))


def layer2_fails(entries):
    b, _ = V.layer2(entries)
    return {rule: r[2] for rule, r in b.rules.items() if r[2]}


def verifier(entries):
    print("V  verify_export.py on the chain, and forced-bad copies")
    fails = layer2_fails(entries)
    check("layer 2: no failing rule, stated or inferred", not fails, fails)
    _, problems = V.layer3(entries)
    check("layer 3: every follow-up re-derived, none missing (incl. dispute_expired, claim_panel_drawn, claim_expired)",
          not problems, problems[:2])
    with contextlib.redirect_stdout(io.StringIO()) as out:
        code = V.main([os.path.join(ROOT, "vectors", "sample-ledger-v3.ndjson")])
    check("verify_export exits 0 and prints RESULT: VERIFIED", code == 0 and "RESULT: VERIFIED" in out.getvalue())

    by_seq = {e["seq"]: e for e in entries}

    def forced(rule, edit, desc):
        es = copy.deepcopy(entries)
        edit({e["seq"]: e for e in es}, es)
        got = layer2_fails(es)
        check("layer 2 rejects %s: %s" % (desc, rule), got.get(rule, 0) >= 1, sorted(got)[:3])

    def sig(e, role):
        return next(s for s in e["signatures"] if s["role"] == role)

    def set_(seq, path, value):
        def f(m, _):
            x = m[seq]["body"]
            for p in path[:-1]:
                x = x[p]
            x[path[-1]] = value
        return f

    src_key = sig(by_seq[50], "source")["key"]
    # An enrolled agent that is no party to the chains of the receipts edited below (it hirer-signs nothing).
    helper = S.key_id(S.b64url_decode(by_seq[9]["body"]["agent_key"], 32))
    reviewer = by_seq[75]["body"]["reviewers"][1]  # an agent with enough counted jobs to review
    op_key = by_seq[1]["body"]["operator_key"]
    forced("receipt v3: chain shape, party types and link signatures", set_(42, ["chain", "links", 0, "relation"], "org_hires_org"),
           "a chain link edited after it was signed")
    forced("receipt v3 attested: attester role = active key of the last chain link's hirer",
           lambda m, _: sig(m[50], "attester").update(key=src_key), "an attester signature by the source key")
    forced("receipt v3: an attester signature only on an attested receipt",
           lambda m, _: m[42]["signatures"].append(dict(sig(m[50], "attester"))), "an attester signature on a measured receipt")
    forced("receipt v3: closes a job_started v2 (the start fixes basis and goal)", set_(41, ["v"], 1),
           "a receipt v3 closing a start that is not v2")
    forced("receipt v3: basis and goal equal the terms signed at the start", set_(42, ["terms", "basis"], "deliverable"),
           "a receipt v3 whose basis differs from its start's")
    forced("receipt v3: basis and goal equal the terms signed at the start", set_(42, ["terms", "goal"], {"category": None, "present": False}),
           "a receipt v3 whose goal differs from its start's")
    forced("receipt v2: does not close a job_started v2 (closed by a receipt v3)", set_(42, ["v"], 2),
           "a receipt v2 closing a job_started v2")
    forced("dispute_opened: signed by the receipt's agent or its source", set_(105, ["by"], helper),
           "a dispute on an attested receipt by a party that did not attest it")
    forced("dispute_opened: none after a dispute on the receipt closed unresolved at its deadline",
           lambda m, es: es.append(copy.deepcopy(m[105])), "a second dispute after the first expired")
    forced("dispute_expired signed by genesis operator key", lambda m, _: sig(m[110], "operator").update(key=src_key),
           "a dispute_expired not signed by the operator")
    forced("dispute_expired: a dispute on an attested receipt, open in that round", set_(110, ["round"], 2),
           "a dispute_expired naming the wrong round")
    forced("dispute_expired: at is at or after the round's 30-day deadline", set_(110, ["at"], "2026-03-20T00:00:00Z"),
           "a dispute_expired before the deadline")
    forced("dispute_resolved: on an attested receipt, before the round's 30-day deadline",
           lambda m, es: es.insert(es.index(m[110]), dict(copy.deepcopy(m[91]), body=dict(m[91]["body"], dispute=m[105]["entry_hash"],
                                                                                            at="2026-04-03T00:00:00Z"))),
           "a dispute_resolved after the attested dispute's deadline")
    forced("claim_filed: claimant role = active key of body.by", lambda m, _: sig(m[74], "claimant").update(key=src_key),
           "a claim not signed by its claimant")
    forced("claim_filed: standing (a verified hirer against the worker, or the worker against one)",
           set_(74, ["by"], helper), "a claim by a party with no verified link")
    forced("claim_filed: one claim per party per receipt", lambda m, es: es.insert(es.index(m[75]), copy.deepcopy(m[74])),
           "a second claim by the same party on the same receipt")
    forced("claim_filed: target is a production receipt", set_(74, ["target"], by_seq[73]["entry_hash"]),
           "a claim on an entry that is not a receipt")
    forced("claim_panel_drawn signed by genesis operator key", lambda m, _: sig(m[75], "operator").update(key=src_key),
           "a claim panel not signed by the operator")
    forced("claim_panel_drawn: the claim is open, has no panel, before its 30-day deadline",
           set_(75, ["at"], "2026-03-20T00:00:00Z"), "a claim panel drawn after the deadline")
    forced("claim_expired: the claim is open, at or after its 30-day deadline", set_(111, ["at"], "2026-03-01T00:00:00Z"),
           "a claim_expired before the deadline")
    forced("claim_resolved: reviewer_1..n roles = keys of body.reviewers, in order",
           lambda m, _: (lambda e: (e["signatures"][1].update(key=e["signatures"][2]["key"])))(m[78]),
           "a claim_resolved with a reviewer role signed by another reviewer's key")
    forced("claim_resolved: the open claim's drawn panel, in drawn order, before its deadline",
           set_(78, ["reviewers"], list(reversed(by_seq[78]["body"]["reviewers"]))), "a claim_resolved whose reviewers are reordered")
    forced("engagement: party_a role = active key of body.parties[0]", lambda m, _: sig(m[40], "party_a").update(key=src_key),
           "an engagement not signed by its first party")
    forced("engagement: two different parties whose types match pair_kind", set_(40, ["pair_kind"], "org_org"),
           "an engagement whose pair_kind does not match the parties")
    forced("engagement_state: party_b role = key of the engagement's parties[1]",
           lambda m, _: sig(m[71], "party_b").update(key=op_key), "a joint pause not signed by the second party")
    forced("engagement_state: one party alone may only end it", set_(99, ["state"], "paused"),
           "one party alone pausing an engagement")
    forced("engagement_state: party role = key of body.by, a party", lambda m, _: sig(m[99], "party").update(key=src_key),
           "an ending signed by a key that is not body.by")
    forced("engagement_state: the engagement exists and has not ended", lambda m, es: es.append(copy.deepcopy(m[73])),
           "a state change after the engagement ended")
    forced("period_summary: counts recompute from the referenced entries", set_(98, ["counts", "completed"], 5),
           "a period summary whose counts do not recompute")
    forced("period_summary: party_a role = key of the engagement's parties[0]",
           lambda m, _: sig(m[98], "party_a").update(key=op_key), "a period summary not signed by the first party")

    # The core's engagement, period and claim timing rules (spec/02 §9.5-§9.7), one forced-bad copy each.
    forced("engagement: engagement_id unique for the pair", lambda m, es: es.append(copy.deepcopy(m[40])),
           "a second engagement with the same engagement_id for the pair")
    forced("engagement: job_types are distinct", set_(40, ["job_types"], ["booking", "booking"]), "repeated job_types")
    forced("engagement: none current for the pair over a shared job type",
           lambda m, es: es.append(dict(copy.deepcopy(m[40]), body=dict(m[40]["body"], engagement_id="sample-v3-engagement-2",
                                                                        start="2026-03-15T00:00:00Z"))),
           "a second engagement for the pair and job type before the first ends")
    forced("engagement_state: only an active engagement can be paused",
           lambda m, es: es.insert(es.index(m[73]), copy.deepcopy(m[71])), "pausing a paused engagement")
    forced("engagement_state: only a paused engagement can be resumed", set_(71, ["state"], "resumed"),
           "resuming an active engagement")
    forced("engagement_state: effective_at not before the last state change (or the start)",
           set_(71, ["effective_at"], "2026-01-31T00:00:00Z"), "a state change effective before the engagement start")
    forced("engagement_state: ending alone gives the engagement's notice", set_(99, ["effective_at"], "2026-03-02T09:03:43Z"),
           "one party ending it with 1 day of a 30-day notice")
    forced("period_summary: from is before to",
           lambda m, _: m[98]["body"].update(**{"from": m[98]["body"]["to"], "to": m[98]["body"]["from"]}), "from after to")
    forced("period_summary: lists exactly the pair's counted jobs of its job types that ended in [from, to)",
           lambda m, _: m[98]["body"].update(jobs=m[98]["body"]["jobs"][1:]), "a period summary that leaves a counted job out")
    forced("claim_resolved: at is at or after the claim's at (resolved after it is filed)",
           set_(78, ["at"], "2026-02-12T08:00:00Z"), "a claim resolved before it was filed")
    # Standing comes only from a VERIFIED link (spec/02 §3.8 item 5): the same hirer on an unverified link has none.
    forced("claim_filed: standing (a verified hirer against the worker, or the worker against one)",
           set_(56, ["chain", "links", 0, "verified"], False), "an agent-targeted claim from a hirer on an unverified link")

    def l3(edit, desc, want):
        es = copy.deepcopy(entries)
        edit({e["seq"]: e for e in es}, es)
        _, problems = V.layer3(es)
        check("layer 3 rejects %s" % desc, any(want in p for p in problems), problems[:2])
    l3(lambda m, es: es.remove(m[110]), "a chain with the due dispute_expired left out", "missing follow-up dispute_expired")
    l3(lambda m, es: es.remove(m[111]), "a chain with a due claim_expired left out", "missing follow-up claim_expired")
    l3(set_(75, ["reviewers"], list(reversed(by_seq[75]["body"]["reviewers"]))), "a hand-picked claim panel order",
       "(claim_panel_drawn): not the follow-up")
    # Layer 3 reads bodies only, so a chain can name a reviewer as its originator without re-signing: a party of the
    # receipt's chain may not review a claim on it (spec/06 §7 item 3), nor a dispute on an attested one (06 §7.1).
    # With that reviewer out, two agents remain eligible, fewer than the panel size: the recorded panels are not due.
    l3(set_(56, ["chain", "originator"], reviewer), "a claim panel that includes a party of the receipt's chain",
       "seq 75 (claim_panel_drawn): not the follow-up")
    l3(set_(101, ["chain", "originator"], reviewer), "a dispute panel on an attested receipt that includes a chain party",
       "seq 106 (panel_drawn): not the follow-up")


# Attested scenarios built by the JS reference core (SAMPLE keys and data, tests/helpers/spot-audit-builder.mjs): one
# attested job (an unverified one-link chain; the hirer signs as attester) under formula v1, v2 and v3, then a
# countersign, a dispute, a decision, an appeal, an exposure or the passing of time, with every operator follow-up
# the core derives appended. Printed as JSON: per scenario the entries, the core's L.jobs() rows and its problems.
GEN = r"""
const REPO = process.env.SCHORE_REPO;
const H = await import(REPO + '/reference/js/replay.mjs');
const core = await H.loadCore();
const { builder } = await import(REPO + '/tests/helpers/spot-audit-builder.mjs');
const plus = (t, sec) => new Date(Date.parse(t) + sec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
function attestedJob(formula) {
  const B = builder(core, { probation: 0, rate: 0, post: 0, formula: formula === 'v3' ? 'v2' : formula });
  if (formula === 'v3') B.op('formula_version', { ...core.formula.formulaV3(B.now()), min_cohort: 5, early_below: 15, reviewer_min_jobs: 2 });
  const { A, V, SRC, sig: s } = B;
  const terms = { profile: 'booking/v1', countersign_days: 7, basis: 'attested', goal: { present: false, category: null } };
  const st = { v: 2, start_id: 's-att', source_id: 'src', agent: A.w.id, tool: 'tool', job_type: 'booking', counterparty: 'cp_' + 'b'.repeat(26), terms: { ...terms, complete_days: 7 }, started_at: plus(B.now(), -60) };
  const sh = B.write('job_started', st, [s(SRC, 'source', 'job_started', st), s(A.w, 'agent', 'job_started', st)]).entry_hash;
  const chain = { originator: V[0].w.id, responsible: A.w.id, links: [{ hirer: V[0].w.id, hired: A.w.id, relation: 'agent_hires_agent', hirer_sig: null, source_sig: null, verified: false }] };
  const r = { v: 3, receipt_id: 'r-att', source_id: 'src', agent: A.w.id, tool: 'tool', tool_version: null, job_type: 'booking', outcome: 'completed', duration_sec: 40, tool_calls: 3, tokens: null,
    runtime: { software: 'rt', software_version: null, model: null }, proof: 'p-att', finished_at: B.now(), source: 'production', task_id: null, terms, start: sh, chain };
  B.R.receipt = B.write('receipt', r, [s(SRC, 'source', 'receipt', r), s(V[0].w, 'attester', 'receipt', r)]).entry_hash;
  return B;
}
const later = (B, days) => { B.to(plus(B.now(), days * 86400)); B.settle(B.now()); };
const cs = (B, agree) => { const b = { v: 1, receipt: B.R.receipt, agent: B.A.w.id, agree, ratings: agree ? { usefulness: 4, ease: 4, reliability: 5 } : null, note: null, signed_at: B.now() }; B.write('countersign', b, [B.sig(B.A.w, 'agent', 'countersign', b)]); };
let nd = 0;
const dispute = (B, who = 'worker') => {
  const [k, role, id] = who === 'worker' ? [B.A.w, 'agent', B.A.w.id] : who === 'attester' ? [B.V[0].w, 'attester', B.V[0].w.id] : [B.SRC, 'source', B.SRC.id];
  const b = { v: 1, target: B.R.receipt, by: id, claim: 'outcome_wrong', proposed_outcome: 'blocked', evidence_ref: `sample-x-${++nd}`, at: B.now() };
  return B.write('dispute_opened', b, [B.sig(k, role, 'dispute_opened', b)]).entry_hash;
};
const decide = (B, d, x, c) => B.decide(B.L.disputes.get(d), x, c);
const expose = (B, at, ref) => B.op('exposure', { v: 1, key: B.A.w.id, exposed_at: at, evidence_ref: ref });
const startAt = (B) => B.entries.find((e) => e.kind === 'job_started').recorded_at;
const scen = {
  'open': (B) => {}, 'agreed': (B) => cs(B, true), 'disagreed': (B) => cs(B, false), 'lapsed': (B) => later(B, 8),
  'agreed, dispute open': (B) => { cs(B, true); dispute(B); },
  'agreed, dispute expired': (B) => { cs(B, true); dispute(B); later(B, 31); },
  'disagreed, dispute open': (B) => { cs(B, false); dispute(B); },
  'disagreed, dispute uphold': (B) => { cs(B, false); decide(B, dispute(B), 'uphold'); },
  'disagreed, dispute remove': (B) => { cs(B, false); decide(B, dispute(B), 'remove'); },
  'disagreed, dispute correct': (B) => { cs(B, false); decide(B, dispute(B), 'correct', 'partial'); },
  'disagreed, dispute expired': (B) => { cs(B, false); dispute(B); later(B, 31); },
  'no countersign, attester dispute open': (B) => { dispute(B, 'attester'); },
  'no countersign, dispute uphold': (B) => { decide(B, dispute(B), 'uphold'); },
  'no countersign, dispute remove': (B) => { decide(B, dispute(B), 'remove'); },
  'no countersign, dispute expired': (B) => { dispute(B); later(B, 31); },
  'lapsed, dispute uphold': (B) => { later(B, 8); decide(B, dispute(B), 'uphold'); },
  'disagreed, uphold, appeal open': (B) => { cs(B, false); const d = dispute(B); decide(B, d, 'uphold'); B.appeal(d, 'source', 1); },
  'disagreed, uphold, appeal expired': (B) => { cs(B, false); const d = dispute(B); decide(B, d, 'uphold'); B.appeal(d, 'source', 2); later(B, 31); },
  'agreed, uphold, second dispute expired': (B) => { cs(B, true); decide(B, dispute(B), 'uphold'); dispute(B, 'source'); later(B, 31); },
  'disagreed, dispute expires at 30 days plus 2 minutes': (B) => { cs(B, false); const d = dispute(B); const t0 = B.L.disputes.get(d).at;
    B.to(plus(t0, 30 * 86400 - 600)); B.settle(B.now()); B.to(plus(t0, 30 * 86400 + 120)); B.settle(B.now()); },
  'appeal at day 20, two entries at day 31, expiry at day 51': (B) => { cs(B, false); const d = dispute(B); decide(B, d, 'uphold'); const t0 = B.L.disputes.get(d).at;
    B.to(plus(t0, 20 * 86400)); B.appeal(d, 'source', 9); B.to(plus(t0, 31 * 86400));
    // Two entries at day 31: a follow-up due after the first would be missing before the second (round 1's clock).
    for (const k of [1, 2]) { const sb = { v: 1, agent: B.V[k].w.id, tools: [], at: plus(B.now(), 30) }; B.write('subscription', sb, [B.sig(B.V[k].w, 'agent', 'subscription', sb)]); }
    B.to(plus(t0, 51 * 86400)); B.settle(B.now()); },
  'no countersign, exposure backdated before the start': (B) => { expose(B, plus(startAt(B), -1), 'sample-exp-1'); },
  'disagreed, exposure backdated before the start': (B) => { cs(B, false); expose(B, plus(startAt(B), -1), 'sample-exp-2'); },
  'disagreed, then exposed': (B) => { cs(B, false); expose(B, B.now(), 'sample-exp-3'); },
};
const out = [];
for (const formula of ['v1', 'v2', 'v3']) for (const [name, f] of Object.entries(scen)) {
  const B = attestedJob(formula); f(B);
  const J = H.replay(core, B.entries);
  out.push({ name: formula + ' ' + name, entries: B.entries, problems: J.problems.length,
             rows: Object.fromEntries(J.L.jobs().map((j) => [j.key, [j.state, j.contested]])) });
}
console.log(JSON.stringify(out));
"""


def scenarios():
    print("S  attested scenarios built by the JS core, under formula v1, v2 and v3")
    r = subprocess.run(["node", "--input-type=module", "-e", GEN], capture_output=True, text=True,
                       env=dict(os.environ, SCHORE_REPO=os.path.abspath(ROOT)), timeout=600)
    check("node built the scenario chains", r.returncode == 0, r.stderr[-300:])
    if r.returncode != 0:
        return
    for sc in json.loads(r.stdout):
        es = [S.parse_json(json.dumps(e)) for e in sc["entries"]]
        rows = {j["key"]: [j["state"], j["contested"]] for j in C.Reputation(C.Ledger(es)).jobs()}
        b, _ = V.layer2(es)
        fails = sorted(rule for rule, x in b.rules.items() if x[2])
        _, problems = V.layer3(es)
        diff = {k: (sc["rows"].get(k), rows.get(k)) for k in set(rows) | set(sc["rows"]) if sc["rows"].get(k) != rows.get(k)}
        check("%s: rows agree with the core; layer 2 and 3 clean" % sc["name"],
              sc["problems"] == 0 and not diff and not fails and not problems, (diff, fails, problems[:1]))


def main():
    entries, X = load()
    F = X["formula"]
    print("P  pure functions")
    bad = [c for c in X["credibility_cases"] if credibility_ppm(c["upheld"], c["not_upheld"], c["prior"], c["floor_ppm"]) != c["credibility_ppm"]]
    check("credibility: %d cases agree with the JS core" % len(X["credibility_cases"]), not bad, bad[:2])
    bad = [c for c in X["basis_cases"] if basis_weighted(c["weight_ppm"], c["basis_ppm"]) != c["weighted_ppm"]]
    check("basis weighting: %d cases agree" % len(X["basis_cases"]), not bad, bad[:2])
    bad = [c for c in X["claim_cases"] if quality_micro(F, c["outcome"], c["ratings"]) != c["quality_micro"]
           or claim_adjusted(F, c["outcome"], c["ratings"], c["claim_w_ppm"]) != c["adjusted_micro"]]
    check("claim effect: %d cases agree (q and q')" % len(X["claim_cases"]), not bad, bad[:2])
    check("hand: 0 upheld, 4 not upheld, prior 1 -> 1/6 = 166,666 below the 200,000 floor -> 200,000",
          credibility_ppm(0, 4, 1, 200_000) == 200_000 and credibility_ppm(0, 4, 1, 1) == 166_666)
    check("hand: no resolved claims -> 500,000 (neutral); 1 upheld 1 not -> 2/4 = 500,000; 1 upheld -> 666,666",
          credibility_ppm(0, 0, 1, 200_000) == 500_000 and credibility_ppm(1, 1, 1, 200_000) == 500_000 and credibility_ppm(1, 0, 1, 200_000) == 666_666)
    check("hand: upheld claim on an unrated completed job -> q' = blocked quality 0; w 0 -> q unchanged",
          claim_adjusted(F, "completed", None, M) == 0 and claim_adjusted(F, "completed", None, 0) == 1_000_000)

    print("L  the v3 SAMPLE chain")
    head, problems = S.verify_chain(entries)
    check("hash links and every entry signature verify (%d entries)" % len(entries), not problems and head == X["ledger"]["head"], problems[:2])
    lp, nlinks = link_problems(entries)
    check("every chain-of-work link signature verifies; verified links carry both (%d links)" % nlinks, not lp and nlinks >= 8, lp[:2])
    check("at least one unverified link is on the chain", any(not l["verified"] for e in entries if e["kind"] == "receipt" and e["body"].get("chain") for l in e["body"]["chain"]["links"]))

    print("R  recomputed from the chain")
    as_of = X["as_of"]
    F3, tally, credibility, rows = recompute(entries, as_of)
    want = X["ledger"]["credibility"]
    got = {p: {"upheld": tally.get(p, [0, 0])[0], "not_upheld": tally.get(p, [0, 0])[1], "credibility_ppm": credibility(p)} for p in want}
    check("credibility of all %d identities agrees" % len(want), got == want, [(p, got[p], want[p]) for p in want if got[p] != want[p]][:2])
    check("the chain has a party below the neutral 500,000 (the figure is exercised)", any(v["credibility_ppm"] < 500_000 for v in want.values()))
    for snap in X["ledger"]["credibility_at"]:
        _, tally_t, cred_t, _ = recompute(entries, snap["as_of"])
        got_t = {p: {"upheld": tally_t.get(p, [0, 0])[0], "not_upheld": tally_t.get(p, [0, 0])[1], "credibility_ppm": cred_t(p)} for p in snap["parties"]}
        check("as of %s (around the appeal): credibility of every identity agrees" % snap["as_of"], got_t == snap["parties"])
    nu = [max(v["not_upheld"] for v in snap["parties"].values()) for snap in X["ledger"]["credibility_at"]]
    check("the appeal reopens the dispute: not-upheld count rises then falls back (%s)" % nu, len(nu) == 3 and nu[1] > nu[0] and nu[2] < nu[1])
    js = {j["job"]: j for j in X["ledger"]["jobs"]}
    mine = {r["job"]: r for r in rows}
    check("the same %d counted jobs" % len(js), set(js) == set(mine), sorted(set(js) ^ set(mine))[:2])
    bad = [h for h in js if mine.get(h) and (mine[h]["claim_w_ppm"] != js[h]["claim_w_ppm"] or mine[h]["basis"] != js[h]["basis"]
                                             or F3["basis_weight_ppm"][mine[h]["basis"]] != js[h]["basis_weight_ppm"] or mine[h]["outcome"] != js[h]["outcome"])]
    check("per job: outcome, basis, basis weight and claim weight agree", not bad, bad[:2])
    check("no ring discount on this chain (every JS ring weight is 1,000,000)", all(j["ring_weight_ppm"] == M for j in js.values()))
    ws = sorted({j["claim_w_ppm"] for j in js.values()})
    check("claim weights exercised: none, an open claim at credibility, an upheld claim (%s)" % ws, 0 in ws and M in ws and any(0 < w < M for w in ws))
    as_of_ms = C.ts_ms(as_of)
    scored = [p for p, s in X["ledger"]["scores"].items() if s is not None]
    for p in scored:
        mine_s = fmt(score_v3(F3, [r for r in rows if r["agent"] == p], as_of_ms))
        check("score of %s… recomputed: %s (JS %s)" % (p[:10], mine_s, X["ledger"]["scores"][p]), mine_s == X["ledger"]["scores"][p])
    check("at least one score is compared", len(scored) >= 1)

    print("N  negative controls")
    check("credibility_ppm(0, 1000) is 998 with floor 1 and 200,000 with the floor", credibility_ppm(0, 1000, 1, 1) == 998 and credibility_ppm(0, 1000, 1, 200_000) == 200_000)
    last = X["ledger"]["credibility_at"][-1]
    _, tally_na, _, _ = recompute([e for e in entries if e["kind"] != "appeal"], last["as_of"])
    check("ignoring the appeal would disagree with the as-of figure after it", any(tally_na.get(p, [0, 0])[1] != v["not_upheld"] for p, v in last["parties"].items()))
    flipped = copy.deepcopy(entries)
    cr = next(e for e in flipped if e["kind"] == "claim_resolved" and e["body"]["result"] == "not_upheld")
    cr["body"]["result"] = "upheld"
    _, _, cred2, _ = recompute(flipped, as_of)
    check("a flipped panel result changes the claimant's credibility", any(cred2(p) != want[p]["credibility_ppm"] for p in want))
    check("… and the edited entry no longer verifies", bool(S.verify_chain(flipped)[1]))
    forged = copy.deepcopy(entries)
    rc = next(e for e in forged if e["kind"] == "receipt" and e["body"].get("chain") and e["body"]["chain"]["links"][0]["verified"])
    rc["body"]["chain"]["links"][0]["relation"] = "org_hires_org"
    check("an edited link no longer matches its signatures", bool(link_problems(forged)[0]))
    if scored:
        p = scored[0]
        # Negative controls at a snapshot while the worker's claim C1 is still open (filed 2026-02-12;
        # by AS_OF it has closed unresolved and weighs nothing), on the exact score before rounding.
        snap_at = "2026-02-20T00:00:00Z"
        _, _, _, rows_s = recompute(entries, snap_at)
        mine = [r for r in rows_s if r["agent"] == p and r["at_ms"] <= C.ts_ms(snap_at)]
        full = score_exact(F3, mine, C.ts_ms(snap_at))
        no_basis = score_exact(F3, mine, C.ts_ms(snap_at), use_basis=False)
        check("leaving the basis weight out changes the exact score (%s vs %s)" % (no_basis, full), no_basis != full)
        no_claim = score_exact(F3, [dict(r, claim_w_ppm=0) for r in mine], C.ts_ms(snap_at))
        check("leaving the claim effect out changes the exact score (%s vs %s)" % (no_claim, full), no_claim != full)
        check("… and at AS_OF the closed-unresolved claim C1 has no effect (the deadline rule)",
              score_exact(F3, [dict(r, claim_w_ppm=0) for r in rows if r["agent"] == p], as_of_ms)
              == score_exact(F3, [r for r in rows if r["agent"] == p], as_of_ms))

    attested_rows(entries)
    verifier(entries)
    scenarios()

    failed = [n for n, ok in RESULTS if not ok]
    print("%d checks, %d failed" % (len(RESULTS), len(failed)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
