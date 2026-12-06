"""Checks for scores.py that need no ledger.

Usage:  python3 reference/python/test_scores.py

1. spec/04-scoring.md §5 golden values.
2. The §5 claim "over every k <= n <= 400, this range is never narrower than
   the exact interval and at most about one percentage point wider at either
   end". The exact Wilson interval is computed here from the textbook form
       centre = (k + z^2/2) / (n + z^2)
       half   = z / (n + z^2) * sqrt(k(n-k)/n + z^2/4),   z = 1.96
   (not from the spec's integer rearrangement), and compared in exact
   rational arithmetic, so no float rounding can hide a violation.
3. The rounding helpers (04 preamble) and §4 on hand-checked cases, plus negative controls.
"""

import os
import sys
from fractions import Fraction

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import scores as C  # noqa: E402

Z = Fraction(196, 100)
Z2 = Z * Z


def outward_ok(k, n, low, high):
    """True if low/100 <= exact_low and high/100 >= exact_high (exact rationals)."""
    centre = (k + Z2 / 2) / (n + Z2)
    half_sq = Z2 / (n + Z2) ** 2 * (Fraction(k * (n - k), n) + Z2 / 4)  # half^2
    lo, hi = Fraction(low, 100), Fraction(high, 100)
    # low <= centre - half  <=>  centre - lo >= 0 and (centre - lo)^2 >= half^2
    d = centre - lo
    low_ok = d >= 0 and d * d >= half_sq
    # high >= centre + half  <=>  hi - centre >= 0 and (hi - centre)^2 >= half^2
    e = hi - centre
    high_ok = e >= 0 and e * e >= half_sq
    return low_ok, high_ok


def exact_float(k, n):
    z = 1.96
    centre = (k + z * z / 2) / (n + z * z)
    half = z / (n + z * z) * (k * (n - k) / n + z * z / 4) ** 0.5
    return 100 * (centre - half), 100 * (centre + half)


def main():
    fails = []
    counts = {}

    def check(group, name, ok):
        t, p = counts.get(group, (0, 0))
        counts[group] = (t + 1, p + bool(ok))
        if not ok:
            fails.append("%s: %s" % (group, name))

    golden = [((0, 20), (0, 17)), ((20, 20), (83, 100)), ((19, 20), (76, 100)), ((30, 30), (88, 100)),
              ((495, 521), (92, 97)), ((11400, 12000), (94, 96))]
    for (k, n), want in golden:
        got = C.completion_range(k, n)
        check("§5 golden values", "%d/%d -> %r (want %r)" % (k, n, got, want), got == want)
        print("  golden %6d/%-6d spec %s  ours %s" % (k, n, want, got))

    narrower = 0
    pairs = 0
    max_low_slack = max_high_slack = 0.0
    worst_low = worst_high = None
    for n in range(1, 401):
        for k in range(0, n + 1):
            lo, hi = C.completion_range(k, n)
            lo_ok, hi_ok = outward_ok(k, n, lo, hi)
            pairs += 1
            if not (lo_ok and hi_ok):
                narrower += 1
                if narrower <= 5:
                    fails.append("narrower at k=%d n=%d: %d-%d" % (k, n, lo, hi))
            el, eh = exact_float(k, n)
            if el - lo > max_low_slack:
                max_low_slack, worst_low = el - lo, (k, n, lo, el)
            if hi - eh > max_high_slack:
                max_high_slack, worst_high = hi - eh, (k, n, hi, eh)
    check("§5 never narrower", "%d pairs" % pairs, narrower == 0)
    print("  never-narrower: %d (k,n) pairs with n<=400, %d narrower than exact" % (pairs, narrower))
    print("  widest outward rounding: low end %.4f pp (k=%d n=%d: %d vs exact %.4f), "
          "high end %.4f pp (k=%d n=%d: %d vs exact %.4f)"
          % (max_low_slack, worst_low[0], worst_low[1], worst_low[2], worst_low[3],
             max_high_slack, worst_high[0], worst_high[1], worst_high[2], worst_high[3]))
    # The spec says "at most about one percentage point". Measured: 1.0053 pp
    # at worst (k=1,n=6 low end; k=5,n=6 high end) -- the ceil on the square
    # root adds a little on top of floor/ceil. Pinned here at < 1.01 pp so a
    # change that widens the range further is caught.
    check("§5 at most ~1 pp wider", "max slack %.4f / %.4f" % (max_low_slack, max_high_slack),
          max_low_slack < 1.01 and max_high_slack < 1.01)

    # Negative control: a range rounded INWARD (low+1) must be caught by outward_ok.
    caught = 0
    for (k, n), _ in golden[:5]:
        lo, hi = C.completion_range(k, n)
        if not outward_ok(k, n, lo + 1, hi)[0] or not outward_ok(k, n, lo, hi - 1)[1]:
            caught += 1
    check("negative controls", "inward-rounded ranges detected (%d/5)" % caught, caught == 5)

    # preamble helpers.
    check("preamble helpers", "round_half_up(5,2)=3", C.round_half_up(5, 2) == 3)
    check("preamble helpers", "round_half_up(4,3)=1", C.round_half_up(4, 3) == 1)
    check("preamble helpers", "round_half_up(495*100,521)=95", C.round_half_up(49500, 521) == 95)
    check("preamble helpers", "ceil_sqrt(15)=4, (16)=4, (17)=5",
          (C.ceil_sqrt(15), C.ceil_sqrt(16), C.ceil_sqrt(17)) == (4, 4, 5))
    check("preamble helpers", "tenths(49)='4.9', tenths(50)='5.0', tenths(0)='0.0'",
          (C.tenths(49), C.tenths(50), C.tenths(0)) == ("4.9", "5.0", "0.0"))

    # §4 on hand-computed cases (formula v1 parameters, age 0 so w = 1,000,000).
    class FakeLedger(C.Ledger):
        def __init__(self, F):
            self.F = F
    F = {"decay_table_ppm": [1000000, 500000], "decay_unit_days": 30, "outcome_milli":
         {"completed": 1000, "partial": 500, "blocked": 0}, "outcome_weight_milli": 700, "rating_weight_milli": 300,
         "min_cohort": 20, "early_below": 100}
    L = FakeLedger(F)
    day = C.DAY_MS
    r = lambda o, rt, ago=0: {"outcome": o, "ratings": rt, "finished_ms": 10 * 365 * day - ago}
    as_of = 10 * 365 * day
    # completed, no ratings: q = 1,000,000 -> 50*1e6*1e6 / (1e6*1e6) = 50 -> "5.0"
    check("§4 score", "completed, no ratings = 50", L.score_tenths([r("completed", None)], as_of) == 50)
    # completed, ratings 1/1/1: r = round_half_up(3000,15) = 200; q = 700*1000 + 300*200 = 760,000 -> 38
    check("§4 score", "completed, ratings 1,1,1 = 38",
          L.score_tenths([r("completed", {"usefulness": 1, "ease": 1, "reliability": 1})], as_of) == 38)
    # partial, ratings 5/5/5: r = 1000; q = 700*500 + 300*1000 = 650,000 -> 32.5 -> 33
    check("§4 score", "partial, ratings 5,5,5 = 33 (half rounds up)",
          L.score_tenths([r("partial", {"usefulness": 5, "ease": 5, "reliability": 5})], as_of) == 33)
    # decay: completed (age 0, w=1e6) + blocked (age 30 days, w=5e5):
    # 50*(1e6*1e6 + 0) / (1e6*1.5e6) = 33.33 -> 33
    check("§4 score", "decay weighting = 33",
          L.score_tenths([r("completed", None), r("blocked", None, 30 * day)], as_of) == 33)
    # A receipt finished later on the as_of day has age 0, not -1 (§2).
    check("§4 score", "finished after as_of -> age 0",
          L.score_tenths([r("completed", None), r("blocked", None, -5 * 3600 * 1000)], as_of) == 25)

    for g in sorted(counts):
        t, p = counts[g]
        print("%-26s %3d / %3d" % (g, p, t))
    if fails:
        print("FAILURES:\n  " + "\n  ".join(fails))
        return 1
    print("ALL PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
