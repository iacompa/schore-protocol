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

    failed = [n for n, ok in RESULTS if not ok]
    print("%d checks, %d failed" % (len(RESULTS), len(failed)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
