"""Scores and counts from a Schore export, per spec/04-scoring.md (formula v1).

Usage:
  python3 reference/python/scores.py                       # offline: the sample vectors
  python3 reference/python/scores.py --expected FILE [--export FILE]
  python3 reference/python/scores.py --base URL [--export FILE_OR_URL]   # a live ledger

Recomputes every number spec/04-scoring.md defines for tool cards (§3, §4, §5,
version rows) and Agent Track Records (§6), from the export alone, then
compares field by field with published values: either a live ledger's read
API (GET only) or an expected-values file in the same shapes (by default
vectors/sample-ledger-expected.json, SAMPLE DATA).
Prints compared/matched per field and every mismatch with both values.
Exit status 0 only if every compared value matched.

All arithmetic is integer arithmetic, as the preamble of spec/04-scoring.md requires. Where spec/04-scoring.md
leaves a choice open, the choice is marked "READING:" in a comment and listed
in README.md.
"""

import bisect
import hashlib
from fractions import Fraction
import collections
import datetime
import math
import re
import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import schore as S  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_EXPORT = os.path.normpath(os.path.join(HERE, "..", "..", "vectors", "sample-ledger.ndjson"))
DEFAULT_EXPECTED = os.path.normpath(os.path.join(HERE, "..", "..", "vectors", "sample-ledger-expected.json"))
JOB_TYPES = ["booking", "contract", "payment", "follow_up", "voice_setup", "crm_update", "code_change", "support", "other"]

# ---------------------------------------------------------------------------
# integer helpers (spec/04-scoring.md preamble)
# ---------------------------------------------------------------------------


def round_half_up(a, b):
    """floor((2a + b) / (2b)) for a >= 0, b > 0."""
    assert a >= 0 and b > 0
    return (2 * a + b) // (2 * b)


def ceil_div(a, b):
    assert a >= 0 and b > 0
    return (a + b - 1) // b


def ceil_sqrt(x):
    """Smallest integer s with s*s >= x."""
    s = math.isqrt(x)
    return s if s * s == x else s + 1


def tenths(t):
    """Integer tenths -> one-decimal string, e.g. 49 -> '4.9'."""
    return "%d.%d" % (t // 10, t % 10)


# ---------------------------------------------------------------------------
# §5 completion range
# ---------------------------------------------------------------------------


def completion_range(k, n):
    assert 0 <= k <= n and n > 0
    A = 38416 * n + 40000 * k * (n - k)
    root = 196 * ceil_sqrt(A * n)
    base = 20000 * k * n + 38416 * n
    den = n * (20000 * n + 76832)
    low = 0 if base - root <= 0 else (100 * (base - root)) // den
    high = min(100, ceil_div(100 * (base + root), den))
    return low, high


# ---------------------------------------------------------------------------
# Time
# ---------------------------------------------------------------------------


def ts_ms(s):
    """'YYYY-MM-DDTHH:MM:SSZ' -> integer milliseconds since the epoch (UTC)."""
    d = datetime.datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
    return int(d.timestamp()) * 1000


DAY_MS = 86_400_000


def iso(ms):
    """integer milliseconds since the epoch -> 'YYYY-MM-DDTHH:MM:SSZ' (whole seconds)."""
    d = datetime.datetime.fromtimestamp(ms // 1000, tz=datetime.timezone.utc)
    return d.strftime("%Y-%m-%dT%H:%M:%SZ")


# spec/02 §3.4: published completion profiles, profile id -> the job type it is for.
PROFILES = {"booking/v1": "booking", "crm_update/v1": "crm_update", "follow_up/v1": "follow_up",
            "payment/v1": "payment", "contract/v1": "contract", "code_change/v1": "code_change",
            "support/v1": "support"}
# spec/02 §3.3: countersign window limits.
WINDOW_MIN_DAYS, WINDOW_MAX_DAYS = 1, 30
MAX_EXTENSIONS, MAX_TOTAL_DAYS = 2, 60
EXTENSION_SKEW_MS = 10 * 60 * 1000


# spec/12 §4 item 5 (DRAFT): spot-audit follow-up.
def audit_drawn(entry_hash, rate_ppm):
    """spec/12 §4 item 3: the public draw."""
    h = hashlib.sha256(("schore/spot-audit/v1:" + entry_hash).encode("utf-8")).hexdigest()
    return int(h[:8], 16) % 1000000 < rate_ppm


def audit_failed_at(a, dispute_state, disputes):
    """spec/12 §4 item 5: when an audit failed (its failed result's recorded_at, or with no result its
    deadline), or None: passed, or voided by its dispute's latest decision, `remove`. `dispute_state` maps a
    dispute to its latest decision so far: a pending appeal does not clear it (a decision stands until the
    appeal's panel decides, item 5.7)."""
    target = a["result"]["hash"] if a["result"] else a["hash"]
    ds = disputes.get(target, [])
    if ds and (dispute_state.get(ds[-1]["entry_hash"]) or {}).get("result") == "remove":
        return None
    if a["result"] is not None:
        return a["result"]["recorded_at"] if a["result"]["result"] == "failed" else None
    return a["deadline"]


def probation_periods(reg, audits, dispute_state, disputes):
    """spec/12 §4 items 2 and 5.6: the first probation (until approved_at + probation_days, from the earlier of
    approved_at and the registration's recorded_at, `registered_at`: no receipt precedes the registration) and
    one from each failed audit, each probation_days long. Returns [(from, to)] in time order."""
    n = reg["qualification"]["probation_days"] * DAY_MS
    first = min(reg["approved_at"], reg.get("registered_at") or reg["approved_at"])
    out = [(first, iso(ts_ms(reg["approved_at"]) + n))]
    for a in audits:
        f = audit_failed_at(a, dispute_state, disputes)
        if f is not None:
            out.append((f, iso(ts_ms(f) + n)))
    return sorted(out)


def audit_rate(reg, periods, t):
    """spec/12 §4 item 3: the probation rate inside any probation period, the lower rate otherwise."""
    q = reg["qualification"]
    return q["audit_rate_ppm"] if any(f <= t < to for f, to in periods) else q["post_probation_audit_rate_ppm"]


def flag_periods(audits, dispute_state, disputes):
    """spec/12 §4 item 5: a source's flagged periods from its audits (chain order).

    An audit fails at its failed result's recorded_at, or (no result) at its deadline, unless its
    latest dispute resolved `remove`. A passed audit clears the flag at its result's recorded_at if
    its request was recorded at or after the latest failure so far. Events in time order, a failure
    first on a tie, then by seq. Returns [(from, to_or_None)].
    """
    ev = []
    for a in audits:
        failed_at = audit_failed_at(a, dispute_state, disputes)
        if failed_at is not None:
            ev.append((failed_at, 0, a["result"]["seq"] if a["result"] else a["seq"], a["recorded_at"]))
        elif a["result"] is not None and a["result"]["result"] == "passed":
            ev.append((a["result"]["recorded_at"], 1, a["result"]["seq"], a["recorded_at"]))
    ev.sort()
    out, start, last_fail = [], None, ""
    for t, kind, _, rq in ev:
        if kind == 0:
            last_fail = t
            if start is None:
                start = t
        elif start is not None and rq >= last_fail:
            out.append((start, t))
            start = None
    if start is not None:
        out.append((start, None))
    return out


def window_days(receipt_body, extensions):
    """spec/02 §3.3 item 2: terms.countersign_days plus the add_days of every extension."""
    return receipt_body["terms"]["countersign_days"] + sum(x["add_days"] for x in extensions)


def countersign_deadline(recorded_at, days):
    """The instant a window of `days` days from `recorded_at` closes."""
    return iso(ts_ms(recorded_at) + days * DAY_MS)


def extension_refusal(rec, prior, settled, e):
    """The first spec/02 §3.3 rule a window_extension entry `e` for receipt entry `rec` breaks, or
    None. `prior` is the receipt's accepted extensions; `settled` is truthy once it is
    countersigned or lapsed. Keys: agent, source, settled, count, total, deadline, skew."""
    b = e["body"]
    if rec["body"].get("agent") != b.get("agent"):
        return "agent"
    if rec["body"].get("source_id") != b.get("source_id"):
        return "source"
    if settled:
        return "settled"
    if len(prior) >= MAX_EXTENSIONS:
        return "count"
    add = b.get("add_days")
    if not isinstance(add, int) or window_days(rec["body"], prior) + add > MAX_TOTAL_DAYS:
        return "total"
    dl = countersign_deadline(rec["recorded_at"], window_days(rec["body"], prior))
    at = b.get("at")
    if not isinstance(at, str) or at >= dl or e["recorded_at"] >= dl:
        return "deadline"
    if abs(ts_ms(at) - ts_ms(e["recorded_at"])) > EXTENSION_SKEW_MS:
        return "skew"
    return None


def pct(part, whole):
    return 0 if whole == 0 else round_half_up(100 * part, whole)


def score_tenths(F, rows, as_of_ms):
    """§4: score in integer tenths. rows carry outcome, ratings (or None), finished_ms."""
    table = F["decay_table_ppm"]
    unit = F["decay_unit_days"]
    num = den = 0
    for r in rows:
        age = max(0, (as_of_ms - r["finished_ms"]) // DAY_MS)  # floor; later the same day -> 0
        w = table[min(age // unit, len(table) - 1)]
        o = F["outcome_milli"][r["outcome"]]
        rt = r["ratings"]
        if rt is None:
            q = 1000 * o
        else:
            rr = round_half_up(1000 * (rt["usefulness"] + rt["ease"] + rt["reliability"]), 15)
            q = F["outcome_weight_milli"] * o + F["rating_weight_milli"] * rr
        num += w * q
        den += w
    return round_half_up(50 * num, 1_000_000 * den)

# ---------------------------------------------------------------------------
# §1 which receipts count
# ---------------------------------------------------------------------------


class Ledger:
    def __init__(self, entries):
        head, problems = S.verify_chain(entries)
        if problems:
            raise S.SchoreError("export does not verify (%d problems); refusing to compute" % len(problems))
        self.entries = entries
        self.by_hash = {e["entry_hash"]: e for e in entries}
        self.notes = []  # observations about readings that mattered on this data

        # Formula parameters come from the chain (spec preamble).
        # READING: if several formula_version entries exist, the latest in
        # chain order applies. On this export there is exactly one.
        fv = [e for e in entries if e["kind"] == "formula_version"]
        if not fv:
            raise S.SchoreError("no formula_version entry in the export")
        self.formula_entries = len(fv)
        # A formula body v:1 after a v >= 2 body is refused (the body version cannot step back).
        self.F = fv[0]["body"]
        for e in fv[1:]:
            if not (isinstance(self.F.get("v"), int) and self.F["v"] >= 2 and e["body"].get("v") == 1):
                self.F = e["body"]

        # Sources' first-party tools (spec/02 §3.6): source_id -> tool ids it declared first_party.
        self.first_party = {}
        self.source_tools = {}
        self.source_order = []
        for e in entries:
            if e["kind"] == "source_registered":
                sid = e["body"]["source_id"]
                self.first_party[sid] = {t["id"] for t in e["body"]["tools"] if t.get("first_party") is True}
                self.source_tools[sid] = {t["id"] for t in e["body"]["tools"]}
                if sid not in self.source_order:
                    self.source_order.append(sid)

        # Countersigns by the agent named on the receipt (§1.1), and lapses of the
        # countersign window (spec/02 §3.3), in chain order. Whichever comes first
        # settles the receipt: the ledger refuses a countersign after a lapse and a
        # lapse after a countersign. A countersign recorded at or after the receipt's
        # deadline (terms plus the extensions recorded before it) is refused too.
        self.countersigns = collections.defaultdict(list)
        self.extensions = collections.defaultdict(list)
        inactive = set()  # identities retired or exposed so far, in chain order: they countersign nothing
        for e in entries:
            if e["kind"] == "retirement":
                inactive.add(e["body"].get("retired"))
            elif e["kind"] == "exposure":
                inactive.add(e["body"].get("key"))
            if e["kind"] == "window_extension":
                # Fold only an extension the rules accept (spec/02 §3.3), as the ledger does.
                rec = self.by_hash.get(e["body"].get("receipt"))
                h = e["body"].get("receipt")
                if rec is not None and rec["kind"] == "receipt" and \
                        extension_refusal(rec, self.extensions[h], bool(self.countersigns.get(h)), e) is None:
                    self.extensions[h].append(e["body"])
            if e["kind"] in ("countersign", "countersign_lapsed"):
                rec = self.by_hash.get(e["body"].get("receipt"))
                if rec is not None and rec["kind"] == "receipt" and rec["body"].get("agent") == e["body"].get("agent"):
                    if e["kind"] == "countersign":
                        days = window_days(rec["body"], self.extensions[e["body"]["receipt"]])
                        if e["recorded_at"] >= countersign_deadline(rec["recorded_at"], days):
                            self.notes.append("countersign seq %d after its deadline: ignored" % e["seq"])
                            continue
                        if e["body"].get("agent") in inactive:
                            self.notes.append("countersign seq %d by a retired or exposed agent: ignored" % e["seq"])
                            continue
                    self.countersigns[e["body"]["receipt"]].append(e)

        # Disputes per receipt (target), chain order. A dispute's state is the
        # latest of its dispute_resolved / appeal entries (spec/04 §1): a
        # resolution resolves it, an appeal reopens it until a round-2
        # resolution follows.
        self.disputes = collections.defaultdict(list)
        self.dispute_state = {}  # dispute hash -> resolution body, or None while open
        for e in entries:
            if e["kind"] == "dispute_opened":
                self.disputes[e["body"].get("target")].append(e)
                self.dispute_state[e["entry_hash"]] = None
            elif e["kind"] == "dispute_resolved":
                self.dispute_state[e["body"].get("dispute")] = e["body"]
            elif e["kind"] == "appeal":
                self.dispute_state[e["body"].get("dispute")] = None

        # spec/12 §4 item 5 (DRAFT): spot audits of sources with qualification terms (source_registered v2).
        # Only requests and results the ledger rules accept are folded (the draw, one request per receipt,
        # a result recorded before the deadline). The draw rate is judged as the ledger judged it when the
        # request was recorded: probation periods from the audits and dispute results up to that point.
        # A receipt recorded, or whose job started on the ledger or finished, while its source is flagged never counts.
        quals = {e["body"]["source_id"]: dict(e["body"], registered_at=e["recorded_at"]) for e in entries
                 if e["kind"] == "source_registered" and e["body"].get("v") == 2}
        audits, by_receipt = collections.OrderedDict(), set()
        ds_now, dt_now = {}, collections.defaultdict(list)  # dispute state and targets so far
        for e in entries:
            b = e["body"]
            if e["kind"] == "dispute_opened":
                dt_now[b.get("target")].append(e)
                ds_now[e["entry_hash"]] = None
            elif e["kind"] == "dispute_resolved":
                ds_now[b.get("dispute")] = b
            # An appeal leaves the decision standing until round 2 decides (spec/12 §4 item 5.7).
            if e["kind"] == "spot_audit_request":
                rec = self.by_hash.get(b.get("receipt"))
                q = quals.get(b.get("source_id"))
                if rec is None or rec["kind"] != "receipt" or q is None or rec["body"]["source_id"] != b.get("source_id") \
                        or b.get("receipt") in by_receipt:
                    continue
                periods = probation_periods(q, [a for a in audits.values() if a["source_id"] == b["source_id"]], ds_now, dt_now)
                if not audit_drawn(rec["entry_hash"], audit_rate(q, periods, rec["recorded_at"])):
                    continue
                by_receipt.add(b["receipt"])
                audits[e["entry_hash"]] = {"hash": e["entry_hash"], "seq": e["seq"], "recorded_at": e["recorded_at"],
                                           "source_id": b["source_id"], "result": None,
                                           "deadline": iso(ts_ms(e["recorded_at"]) + b["answer_days"] * DAY_MS)}
            elif e["kind"] == "spot_audit_result":
                a = audits.get(b.get("request"))
                if a is not None and a["result"] is None and e["recorded_at"] < a["deadline"]:
                    a["result"] = {"hash": e["entry_hash"], "seq": e["seq"], "recorded_at": e["recorded_at"],
                                   "result": b.get("result")}
        self.flags = {sid: flag_periods([a for a in audits.values() if a["source_id"] == sid],
                                        ds_now, self.disputes) for sid in quals}
        self.probation = {sid: probation_periods(quals[sid], [a for a in audits.values() if a["source_id"] == sid],
                                                 ds_now, self.disputes) for sid in quals}
        self.audits = audits

        # §1.5 exposure: per key id, the earliest exposed_at.
        self.exposed_at = {}
        for e in entries:
            if e["kind"] == "exposure":
                k, t = e["body"]["key"], e["body"]["exposed_at"]
                if k not in self.exposed_at or t < self.exposed_at[k]:
                    self.exposed_at[k] = t

        self.counted = []  # list of dicts: receipt body + outcome + ratings + source
        self.not_counted = collections.Counter()
        # Per receipt hash: "counted" or the reason it does not count, and the counted row.
        # Read only by the reputation layer below; no v1 figure uses them.
        self.status = {}
        self.rows = {}
        for e in entries:
            if e["kind"] == "receipt":
                before = sum(self.not_counted.values())
                self._consider(e)
                if len(self.counted) and self.counted[-1]["hash"] == e["entry_hash"]:
                    self.status[e["entry_hash"]] = "counted"
                    self.rows[e["entry_hash"]] = self.counted[-1]
                else:
                    assert sum(self.not_counted.values()) == before + 1
                    self.status[e["entry_hash"]] = self._last_reason
                    if self._last_reason == "after exposure":
                        # The row it would have counted with; a start-anchored job judges exposure at its start.
                        self.rows[e["entry_hash"]] = self._exposed_row

    def flagged(self, e):
        """spec/12 §4 item 5.4: the receipt was recorded, its job finished, or (a job with an on-ledger start) its
        start was recorded while its source was flagged, whatever finish time the receipt claims."""
        b = e["body"]
        ps = self.flags.get(b["source_id"], [])
        times = [e["recorded_at"], b["finished_at"]]
        st = self.by_hash.get(b.get("start")) if b.get("v") in (2, 3) and b.get("start") else None
        if st is not None and st["kind"] == "job_started":
            times.append(st["recorded_at"])
        return any(f <= t and (to is None or t < to) for t in times for f, to in ps)

    def _consider(self, e):
        h, b = e["entry_hash"], e["body"]
        self._last_reason = None
        if self.flagged(e):
            # Never counted, open or contested: checked before everything else, like the JS core.
            self.not_counted["source flagged"] += 1
            self._last_reason = "source flagged"
            return
        cs = self.countersigns.get(h, [])
        if not cs:
            self.not_counted["no countersign or lapse"] += 1
            self._last_reason = "no countersign or lapse"
            return
        if len(cs) > 1:
            # READING: §1 speaks of "the countersign"; with several, the first
            # in chain order is used. Recorded so it is visible if it happens.
            self.notes.append("receipt %s has %d countersigns or lapses" % (h[:12], len(cs)))
        c = cs[0]
        latest_res = None
        disputes = self.disputes.get(h, [])
        if disputes:
            latest = disputes[-1]  # §1.2 "latest dispute": last in chain order
            latest_res = self.dispute_state.get(latest["entry_hash"])
            if latest_res is None:
                self.not_counted["latest dispute unresolved"] += 1
                self._last_reason = "latest dispute unresolved"
                return
            if latest_res.get("result") == "remove":  # §1.3
                self.not_counted["removed"] += 1
                self._last_reason = "removed"
                return
        # A lapsed receipt counts as the source reported it, with no ratings
        # (spec/02 §3.3, 04 §1); disputes and exposure apply as to any other.
        lapsed = c["kind"] == "countersign_lapsed"
        # §1.4: agreed, or a dispute about it was resolved.
        if not lapsed and c["body"].get("agree") is not True and latest_res is None:
            self.not_counted["contested, no ruling"] += 1
            self._last_reason = "contested, no ruling"
            return
        # §1.5: work finished at or after the agent key's exposure does not count.
        E = self.exposed_at.get(b["agent"])
        if E is not None and b["finished_at"] >= E:
            self.not_counted["after exposure"] += 1
            self._last_reason = "after exposure"
            oc = b["outcome"]
            if latest_res is not None and latest_res.get("result") == "correct":
                oc = latest_res.get("corrected_outcome")
            self._exposed_row = {"outcome": oc, "ratings": None if lapsed else c["body"].get("ratings")}
            return
        outcome = b["outcome"]
        if latest_res is not None and latest_res.get("result") == "correct":
            outcome = latest_res.get("corrected_outcome")
        self.counted.append({
            "first_party": b["tool"] in self.first_party.get(b["source_id"], set()),
            "hash": h, "tool": b["tool"], "tool_version": b.get("tool_version"), "job_type": b["job_type"],
            "agent": b["agent"], "source_id": b["source_id"], "source": b["source"], "outcome": outcome,
            "duration_sec": b["duration_sec"], "tool_calls": b["tool_calls"], "tokens": b.get("tokens"),
            "finished_ms": ts_ms(b["finished_at"]),
            # READING: §4 does not say where ratings come from; they are the
            # countersign's ratings (the only place ratings appear).
            "ratings": None if lapsed else c["body"].get("ratings"),
        })

    def production(self, pred=lambda r: True):
        return [r for r in self.counted if r["source"] == "production" and pred(r)]

    # -----------------------------------------------------------------------
    # §4 score
    # -----------------------------------------------------------------------

    def score_tenths(self, rows, as_of_ms):
        return score_tenths(self.F, rows, as_of_ms)

    # -----------------------------------------------------------------------
    # §3 per job type, and the shared "rated" block used by §6
    # -----------------------------------------------------------------------

    def label(self, n):
        if n < self.F["min_cohort"]:
            return "not yet rated"
        return "early" if n < self.F["early_below"] else "established"

    def job_row(self, rows, as_of_ms):
        n = len(rows)
        k = sum(1 for r in rows if r["outcome"] == "completed")
        rated = n >= self.F["min_cohort"]
        tok = [r["tokens"] for r in rows if r["tokens"] is not None]
        m = len(tok)
        # tool_calls null = not reported (draft, spec 02 §3): averaged over the receipts that report it.
        calls = [r["tool_calls"] for r in rows if r["tool_calls"] is not None]
        row = {
            "verified_jobs": n,
            "rated": rated,
            # READING: §3 says every field below `rated` except
            # tokens_measured_jobs, tool_calls_measured_jobs and sources is null
            # when not rated, but the `label` rule itself says "not yet rated".
            # The label rule is used.
            "label": self.label(n),
            "tokens_measured_jobs": m,
            "tool_calls_measured_jobs": len(calls),
            "sources": len({r["source_id"] for r in rows}),
            # spec/04 §3: first-party receipts (spec/02 §3.6) count, but do not make a score independent.
            "first_party_jobs": sum(1 for r in rows if r["first_party"]),
            "independent": sum(1 for r in rows if not r["first_party"]) >= self.F["min_cohort"],
        }
        if rated:
            lo, hi = completion_range(k, n)
            row.update({
                "completion_pct": round_half_up(100 * k, n),
                "completion_range": {"low": lo, "high": hi},
                "avg_seconds": round_half_up(sum(r["duration_sec"] for r in rows), n),
                "avg_tool_calls": tenths(round_half_up(10 * sum(calls), len(calls))) if calls else None,
                "avg_tokens": round_half_up(sum(tok), m) if m else None,
                "score": tenths(self.score_tenths(rows, as_of_ms)),
            })
        else:
            row.update({k_: None for k_ in ("completion_pct", "completion_range", "avg_seconds",
                                            "avg_tool_calls", "avg_tokens", "score")})
        return row, k

    def first_party_sources(self, tool):
        """spec/04 §3: the sources reporting `tool` that declared it first-party, in registration order."""
        reporting = [sid for sid in self.source_order if tool in self.source_tools[sid]]
        return [sid for sid in reporting if tool in self.first_party.get(sid, set())]

    def tool_card(self, tool, as_of_ms):
        rows = self.production(lambda r: r["tool"] == tool)
        jobs = {}
        for jt in sorted({r["job_type"] for r in rows}):
            jobs[jt], _ = self.job_row([r for r in rows if r["job_type"] == jt], as_of_ms)
        versions = {}
        # spec/04 §3 "Versions": a receipt with no tool_version belongs to "unversioned".
        ver = lambda r: "unversioned" if r["tool_version"] is None else r["tool_version"]
        for v in sorted({ver(r) for r in rows}):
            vr = [r for r in rows if ver(r) == v]
            full, _ = self.job_row(vr, as_of_ms)
            versions[v] = {"verified_jobs": full["verified_jobs"], "completion_pct": full["completion_pct"],
                           "score": full["score"]}
        return jobs, versions

    # -----------------------------------------------------------------------
    # §6 Agent Track Record
    # -----------------------------------------------------------------------

    def agent_record(self, agent, as_of_ms):
        rows = self.production(lambda r: r["agent"] == agent)
        out = {"verified_jobs": len(rows), "rated": len(rows) >= self.F["min_cohort"],
               "label_quality": self.label(len(rows)), "sources.count": len({r["source_id"] for r in rows})}
        if rows:
            full, _ = self.job_row(rows, as_of_ms)
            for f in ("completion_pct", "completion_range", "score"):
                out[f] = full[f]
        else:
            # READING: with zero receipts §3's formulas divide by zero; the
            # fields are taken as null, as for any record that is not rated.
            out.update({"completion_pct": None, "completion_range": None, "score": None})
        by = collections.OrderedDict()
        srcs = collections.defaultdict(set)
        for r in rows:
            t = by.setdefault(r["job_type"], [0, 0])
            t[0] += 1
            t[1] += r["outcome"] == "completed"
            srcs[r["job_type"]].add(r["source_id"])
        # by_type compared as a set of (job_type, verified_jobs, completed,
        # sources): §6 gives no order for by_type[].
        out["by_type"] = sorted((jt, n, c, len(srcs[jt])) for jt, (n, c) in by.items())
        out["summary_line"] = self.summary_line(by)
        out["countersign"] = self.countersign_habits(agent)
        return out

    def countersign_habits(self, agent):
        """spec/05 §1: over every production receipt naming the agent, counted or not."""
        rs = [e for e in self.entries if e["kind"] == "receipt" and e["body"]["agent"] == agent
              and e["body"]["source"] == "production"]
        days = sorted(e["body"]["terms"]["countersign_days"] for e in rs)
        lapsed = {h for h, cs in self.countersigns.items() if cs and cs[0]["kind"] == "countersign_lapsed"}
        return {
            "receipts": len(rs),
            # the lower median: the middle value, or the lower of the two middle values
            "median_window_days": days[(len(days) - 1) // 2] if days else None,
            "extended": sum(1 for e in rs if self.extensions.get(e["entry_hash"])),
            "lapsed": sum(1 for e in rs if e["entry_hash"] in lapsed),
        }

    def summary_line(self, by):
        mc = self.F["min_cohort"]
        # spec/04 §6: most jobs first; ties keep the fixed job-type order.
        order = sorted(by.items(), key=lambda kv: (-kv[1][0], JOB_TYPES.index(kv[0])))
        rated = [(jt, n, c) for jt, (n, c) in order if n >= mc]
        other = [(jt, n, c) for jt, (n, c) in order if n < mc]
        parts = []
        if rated:
            items = []
            for jt, n, c in rated:
                lo, hi = completion_range(c, n)
                items.append("%s (%s jobs, %d–%d%% completed)" % (jt, "{:,}".format(n), lo, hi))
            parts.append("Rated for " + ", ".join(items))
        if other:
            parts.append("Not yet rated: " + ", ".join(
                "%s (%s of %s jobs)" % (jt, "{:,}".format(n), "{:,}".format(mc)) for jt, n, c in other))
        # spec/04 §6: each sentence ends with "."; sentences are joined by one
        # space; with no receipts at all the line is "No verified jobs yet."
        return " ".join(p + "." for p in parts) if parts else "No verified jobs yet."


# ---------------------------------------------------------------------------
# Reputation layer (formula v2): jobs, windows, trajectory, ring, tenure,
# specializations, policy checks and gaps (spec/02 §9, spec/04 §1.1, §10, §11,
# spec/05 §6-§8), written independently of the JS core. Nothing here changes a
# v1 figure: the Ledger above is read, never altered. Each choice the text leaves
# open is marked "READING:".
# ---------------------------------------------------------------------------

NEEDS_V2 = "needs formula v2"
NEW_IDENTITY_DAYS = 90  # protocol constant (spec 05), a display label only
OUTCOMES_V2 = ("completed", "partial", "blocked", "lapsed")
WINDOWS = ("all", "d90", "d30")
TRAJECTORY_LABELS = ("improving", "steady", "declining", "stale")


# Fixed display names, used in specializations and gaps texts (spec/05 §7).
DISPLAY = {"booking": "Booking", "contract": "Contract", "payment": "Payment", "follow_up": "Follow-up",
           "voice_setup": "Voice setup", "crm_update": "CRM update", "code_change": "Code change", "support": "Support", "other": "Other"}


def title_job_type(jt):
    return DISPLAY[jt]


def pct_or_none(part, whole, minimum):
    return None if whole < minimum or whole == 0 else round_half_up(100 * part, whole)


def score_tenths_weighted(F, rows, as_of_ms):
    """spec/04 §4 with the per-job ring weight (spec/04 §10.4): w = decay x weight_ppm. With every
    weight_ppm = 1,000,000 this is exactly score_tenths (the factor cancels)."""
    table, unit = F["decay_table_ppm"], F["decay_unit_days"]
    num = den = 0
    for r in rows:
        age = max(0, (as_of_ms - r["at_ms"]) // DAY_MS)
        w = table[min(age // unit, len(table) - 1)] * r["weight_ppm"]
        o = F["outcome_milli"][r["outcome"]]
        rt = r["ratings"]
        if rt is None:
            q = 1000 * o
        else:
            rr = round_half_up(1000 * (rt["usefulness"] + rt["ease"] + rt["reliability"]), 15)
            q = F["outcome_weight_milli"] * o + F["rating_weight_milli"] * rr
        num += w * q
        den += w
    if den == 0:
        return None  # zero total weight (e.g. ring_weight_ppm 0 and every job a ring job): no score
    return round_half_up(50 * num, 1_000_000 * den)


def attested(body):
    """A receipt v3 on the attested basis (spec/02 §3.7): its completion statement needs the worker's agreeing countersign."""
    return body.get("v") == 3 and (body.get("terms") or {}).get("basis") == "attested"


def attester_of(body):
    """The hirer who attested an attested receipt: the last link's hirer of its chain (spec/02 §3.7 item 4), else None."""
    links = (body.get("chain") or {}).get("links") or [] if attested(body) else []
    return links[-1].get("hirer") if links else None


class Reputation:
    """Jobs (spec/04 §1.1) and the views built on them, from a verified Ledger."""

    def __init__(self, L):
        self.L, self.F = L, L.F
        # Formula version 2 or later (the JS core's isV2): version 3 keeps every version 2 rule.
        self.v2 = isinstance(L.F.get("v"), int) and L.F.get("v") >= 2
        self.ids = collections.OrderedDict()  # key id -> {"type", "enrolled_at"}
        self.predecessor = {}  # successor key id -> retired key id
        self.retired = set()  # retired key ids
        self.current = collections.OrderedDict()  # (org, member) -> True while current; chain order of start
        self.starts = collections.OrderedDict()  # start hash -> {"hash","seq","recorded_at","body","receipt","lapse"}
        self.lapses = collections.OrderedDict()  # lapse hash -> {"hash","seq","start","agent","at","complete_days"}
        self.policies = collections.defaultdict(list)  # "org/policy_id" -> [entry], version order
        self.legacy = []  # v1 receipt entries
        self.v2_receipt = {}  # receipt hash -> start hash
        for e in L.entries:
            k, b = e["kind"], e["body"]
            if k == "identity_enrolled":
                kid = S.key_id(S.b64url_decode(b["agent_key"], 32))
                self.ids[kid] = {"type": b.get("type"), "enrolled_at": b.get("enrolled_at")}
            elif k == "retirement":
                if b.get("successor") is not None:  # successor null links no identity (spec/01 §6 item 1)
                    self.predecessor[b.get("successor")] = b.get("retired")
                self.retired.add(b.get("retired"))
            elif k == "membership":
                self.current.pop((b.get("org"), b.get("member")), None)
                self.current[(b.get("org"), b.get("member"))] = True
            elif k == "membership_end":
                self.current.pop((b.get("org"), b.get("member")), None)
            elif k == "job_started":
                self.starts[e["entry_hash"]] = {"hash": e["entry_hash"], "seq": e["seq"], "recorded_at": e["recorded_at"],
                                                "body": b, "receipt": None, "lapse": None}
            elif k == "receipt" and b.get("v") in (2, 3) and b.get("start"):
                s = self.starts.get(b.get("start"))
                # A v2 or v3 receipt with a start (spec/02 §9.3; a v3 receipt's start may be null) binds only to an open start of the same agent, source, tool and job type
                # (spec/02 §9.3). The ledger refuses any other; if one is in an export it binds nothing.
                # A receipt recorded at or after the start's completion deadline is refused, lapse or not.
                if s is not None and s["receipt"] is None and s["lapse"] is None and all(
                        s["body"].get(f) == b.get(f) for f in ("agent", "source_id", "tool", "job_type")) and \
                        e["recorded_at"] < countersign_deadline(s["recorded_at"], s["body"]["terms"]["complete_days"]):
                    s["receipt"] = e["entry_hash"]
                    self.v2_receipt[e["entry_hash"]] = s["hash"]
            elif k == "receipt":
                self.legacy.append(e)
            elif k == "job_lapsed":
                s = self.starts.get(b.get("start"))
                if s is not None and s["receipt"] is None and s["lapse"] is None and s["body"].get("agent") == b.get("agent"):
                    s["lapse"] = e["entry_hash"]
                    self.lapses[e["entry_hash"]] = {"hash": e["entry_hash"], "seq": e["seq"], "start": s["hash"],
                                                   "agent": b.get("agent"), "at": b.get("at"),
                                                   "complete_days": b.get("complete_days")}
            elif k == "acceptance_policy":
                self.policies["%s/%s" % (b.get("org"), b.get("policy_id"))].append(e)
        # Disputes closed unresolved at their 30-day deadline (dispute_expired, spec/06 §7.1). Only a dispute on
        # an attested receipt has a deadline; one is folded only while it is open in the round it names.
        self.expired = set()
        rounds, open_now = {}, set()
        for e in L.entries:
            k, b = e["kind"], e["body"]
            if k == "dispute_opened":
                rounds[e["entry_hash"]] = 1
                open_now.add(e["entry_hash"])
            elif k == "dispute_resolved":
                open_now.discard(b.get("dispute"))
            elif k == "appeal" and b.get("dispute") in rounds and b.get("dispute") not in open_now \
                    and b.get("dispute") not in self.expired and rounds[b.get("dispute")] == 1:
                rounds[b["dispute"]] = 2
                open_now.add(b["dispute"])
            elif k == "dispute_expired" and b.get("dispute") in open_now and rounds.get(b.get("dispute")) == b.get("round"):
                tgt = L.by_hash.get(L.by_hash[b["dispute"]]["body"].get("target"))
                if tgt is not None and tgt["kind"] == "receipt" and attested(tgt["body"]):
                    open_now.discard(b["dispute"])
                    self.expired.add(b["dispute"])
        self._jobs = self._build_jobs()
        # Ring pairs (spec/04 §10.4): (agent, counterparty) over terminal production jobs, all time, with
        # every identity key mapped to its lineage root, so rotating a key between the legs hides nothing.
        self.pairs = {(self.root(j["agent"]), self.root(j["counterparty"])) for j in self._jobs
                      if j["state"] == "terminal" and j["production"] and j["counterparty"] is not None}

    # -- jobs (spec/04 §1.1) --
    def _receipt_state(self, h):
        """(state, outcome, row, contested) of a receipt-based job."""
        L = self.L
        st = L.status.get(h)
        b = L.by_hash[h]["body"]
        E = L.exposed_at.get(b["agent"])
        # A job anchored by a start is judged at the start: excluded only if the start was recorded at or
        # after exposed_at. A receipt with no start keeps the finished_at rule.
        anchor = self.starts[self.v2_receipt[h]]["recorded_at"] if h in self.v2_receipt else b["finished_at"]
        exposed = E is not None and anchor >= E
        if b["source"] != "production":
            # spec/04 §1.1 item 2: a Ledger Test job is not counted at every moment, under both formula
            # versions: never terminal and never open. Ledger Test runs are read from their receipts (§8).
            return "not_counted", None, None, False
        if b.get("v") == 3 and attested(b) and st != "source flagged":
            # Attested basis (spec/02 §3.7): the completion statement needs the worker's AGREEING countersign. Until it
            # exists the job has no outcome; a disagreement or a lapsed window leaves it contested. As the JS core.
            first = (L.countersigns.get(h) or [None])[0]
            agreed = first is not None and first["kind"] == "countersign" and first["body"].get("agree") is True
            ds = L.disputes.get(h, [])
            last = ds[-1]["entry_hash"] if ds else None
            if not self.v2:
                # Formula v1: an attested receipt without agreement never counts; open only until it is settled.
                if not agreed:
                    return ("open" if first is None else "not_counted"), None, None, False
            elif last is not None and last in self.expired:
                # A dispute on it closed unresolved at the 30-day deadline (spec/06 §7.1), whether or not the
                # worker agreed: never counted, labelled unresolved (contested).
                return "not_counted", None, None, True
            elif not agreed and not exposed and (last is None or L.dispute_state.get(last) is None):
                # Open (no outcome, in no rate) until the worker agrees or a dispute about the receipt resolves.
                return "open", None, None, first is not None
        if st == "counted" or (st == "after exposure" and not exposed):
            if exposed:
                return "not_counted", None, None, False
            row = L.rows[h]
            return "terminal", row["outcome"], row, False
        if st == "no countersign or lapse":
            # Exposure is checked first: such a receipt can never become terminal.
            if exposed:
                return "not_counted", None, None, False
            ds = L.disputes.get(h, [])
            last = L.dispute_state.get(ds[-1]["entry_hash"]) if ds else None
            if self.v2 and ds and last is not None and last.get("result") == "remove":
                # spec/04 §1.1 item 3: a latest dispute resolved `remove` excuses the job before the open rule.
                return "not_counted", None, None, False
            if self.v2 and ds and last is None:
                # spec/04 §1.1 item 3: an open dispute ends "awaiting countersign": the job is terminal and
                # contested, counted as the source reported it, unrated (no countersign yet).
                return "terminal", b["outcome"], {"outcome": b["outcome"], "ratings": None}, True
            return "open", None, None, False
        if self.v2 and st in ("latest dispute unresolved", "contested, no ruling") and not exposed:
            # Contested work stays counted under formula v2, as the source reported it. Only a resolved
            # dispute changes it. Ratings come only from an agreeing countersign.
            first = (L.countersigns.get(h) or [None])[0]
            ratings = first["body"].get("ratings") if first is not None and first["kind"] == "countersign" \
                and first["body"].get("agree") is True else None
            return "terminal", b["outcome"], {"outcome": b["outcome"], "ratings": ratings}, True
        return "not_counted", None, None, False

    def _lapse_state(self, lapse):
        """(state, outcome, contested) of a lapsed (abandoned) job."""
        # Under formula v1 no lapsed outcome exists in the arithmetic: a lapsed start is not counted.
        if not self.v2:
            return "not_counted", None, False
        # Exposure is judged at the start: only a start recorded at or after exposed_at is excluded.
        E = self.L.exposed_at.get(lapse["agent"])
        if E is not None and self.starts[lapse["start"]]["recorded_at"] >= E:
            return "not_counted", None, False
        outcome, contested = "lapsed", False
        ds = self.L.disputes.get(lapse["hash"], [])
        if ds:
            res = self.L.dispute_state.get(ds[-1]["entry_hash"])
            if res is None:
                contested = True  # counted as recorded while the dispute is open
            elif res.get("result") == "remove":
                return "not_counted", None, False  # excused
            elif res.get("result") == "correct":
                outcome = res.get("corrected_outcome")
        return "terminal", outcome, contested

    def start_flagged(self, s):
        """spec/12 §4 item 5.4: a job_started recorded while its source was flagged by a failed spot audit."""
        t = s["recorded_at"]
        return any(f <= t and (to is None or t < to) for f, to in self.L.flags.get(s["body"]["source_id"], []))

    def job_flagged(self, j):
        """spec/12 §4 item 5.4: the job's receipt was recorded or finished, or its start recorded, while its source was flagged."""
        if j["receipt"] is not None:
            return self.L.flagged(self.L.by_hash[j["receipt"]])
        s = self.starts.get(j["key"])
        return s is not None and self.start_flagged(s)

    def _build_jobs(self):
        L, out = self.L, []
        for h, s in self.starts.items():
            b = s["body"]
            j = {"key": h, "agent": b["agent"], "source_id": b["source_id"], "tool": b["tool"], "job_type": b["job_type"],
                 "counterparty": b.get("counterparty"), "started_at": b.get("started_at"), "state": "open",
                 "outcome": None, "at": None, "at_ms": None, "row": None, "lapse": None, "production": True,
                 "seq": s["seq"], "contested": False, "receipt": s["receipt"]}
            if s["receipt"] is not None:
                rb = L.by_hash[s["receipt"]]["body"]
                j["state"], j["outcome"], j["row"], j["contested"] = self._receipt_state(s["receipt"])
                j["at"], j["production"], j["seq"] = rb["finished_at"], rb["source"] == "production", L.by_hash[s["receipt"]]["seq"]
            elif s["lapse"] is not None:
                lp = self.lapses[s["lapse"]]
                j["state"], j["outcome"], j["contested"] = self._lapse_state(lp)
                j["at"], j["lapse"], j["seq"] = lp["at"], lp, lp["seq"]
            elif b["agent"] in L.exposed_at and s["recorded_at"] >= L.exposed_at[b["agent"]]:
                j["state"] = "not_counted"  # a start recorded after the key was exposed never counts
            if s["receipt"] is None and self.start_flagged(s):
                # spec/12 §4 item 5.4: a start recorded while its source was flagged never counts, for or
                # against the agent: not while open, not as a lapse or a corrected lapse.
                j["state"] = "not_counted"
            out.append(j)
        for e in self.legacy:
            b = e["body"]
            st, oc, row, ct = self._receipt_state(e["entry_hash"])
            out.append({"key": e["entry_hash"], "agent": b["agent"], "source_id": b["source_id"], "tool": b["tool"],
                        "job_type": b["job_type"], "counterparty": None, "started_at": None, "state": st, "outcome": oc,
                        "at": b["finished_at"], "at_ms": None, "row": row, "lapse": None,
                        "production": b["source"] == "production", "seq": e["seq"], "contested": ct,
                        "receipt": e["entry_hash"]})
        for j in out:
            j["first_party"] = j["tool"] in L.first_party.get(j["source_id"], set())
            if j["at"] is not None:
                j["at_ms"] = ts_ms(j["at"])
            if j["state"] != "terminal":
                # Only an attested receipt is contested off the counted rows: open with a disagreement or a lapsed
                # window, or not counted after its dispute expired (spec/02 §3.7, spec/06 §7.1), as the JS core.
                keep = j["receipt"] is not None and attested(L.by_hash[j["receipt"]]["body"])
                j["outcome"], j["contested"] = None, j["contested"] and keep
        out.sort(key=lambda j: j["seq"])  # chain order by the terminal (or latest) entry
        return out

    def jobs(self, agent=None):
        return [j for j in self._jobs if agent is None or j["agent"] == agent]

    def terminal(self, agent=None, job_type=None, tool=None, agents=None):
        """Terminal production jobs: what started, rates and scores count (spec/04 §1.1).
        `agents` (a list of key ids) selects a lineage union instead of one agent."""
        return [j for j in self._jobs if j["state"] == "terminal" and j["production"]
                and (agents is None or j["agent"] in agents) and (agent is None or j["agent"] == agent)
                and (job_type is None or j["job_type"] == job_type) and (tool is None or j["tool"] == tool)]

    def status(self, kid):
        if kid not in self.ids:
            return None
        if kid in self.L.exposed_at:
            return "compromised"
        return "retired" if kid in self.retired else "active"

    def open_count(self, agent):
        # READING: `open` counts production jobs only, like started.
        return sum(1 for j in self.jobs(agent) if j["state"] == "open" and j["production"])

    # -- ring (spec/04 §10.4) --
    def root(self, kid):
        """The first key of an identity's predecessor chain (itself when it has none); a pseudonym is itself."""
        return self.lineage(kid)[0] if kid in self.ids else kid

    def is_ring(self, j):
        c, x = j["counterparty"], j["agent"]
        if c is None:
            return False
        rc, rx = self.root(c), self.root(x)
        return c == x or rc == rx or (c in self.ids and (rc, rx) in self.pairs)

    def weight_ppm(self, j):
        return self.F["ring_weight_ppm"] if self.v2 and self.is_ring(j) else 1_000_000

    # -- windows (spec/04 §10.1) --
    def window_days(self, name):
        return {"all": None, "d90": self.F.get("window_long_days"), "d30": self.F.get("window_short_days")}[name]

    @staticmethod
    def in_window(j, as_of_ms, days):
        return days is None or j["at_ms"] > as_of_ms - days * DAY_MS

    def rates(self, jobs):
        """The one place a completion or lapsed rate is computed (spec/04 §1.1)."""
        mc = self.F["min_cohort"]
        n = len(jobs)
        c = collections.Counter(j["outcome"] for j in jobs)
        return {"started": n, "completed": c["completed"], "partial": c["partial"], "blocked": c["blocked"],
                "lapsed_abandoned": c["lapsed"], "completion_pct": pct_or_none(c["completed"], n, mc),
                "lapsed_abandoned_pct": pct_or_none(c["lapsed"], n, mc)}

    def window(self, jobs, as_of_ms):
        w = self.rates(jobs)
        n = len(jobs)
        rows = [{"at_ms": j["at_ms"], "outcome": j["outcome"], "weight_ppm": self.weight_ppm(j),
                 "ratings": (j["row"] or {}).get("ratings") if j["row"] is not None else None} for j in jobs]
        st = score_tenths_weighted(self.F, rows, as_of_ms) if n >= self.F["min_cohort"] else None
        w["score"] = None if st is None else tenths(st)
        cps = collections.Counter(j["counterparty"] for j in jobs if j["counterparty"] is not None)
        stated = sum(cps.values())
        w["counterparties"] = {"distinct": len(cps),
                               "top_share_pct": round_half_up(100 * max(cps.values()), stated) if stated else None,
                               "unstated": sum(1 for j in jobs if j["counterparty"] is None)}
        w["ring_jobs"] = sum(1 for j in jobs if self.is_ring(j))
        w["effective_jobs"] = sum(r["weight_ppm"] for r in rows) // 1_000_000
        w["contested"] = sum(1 for j in jobs if j["contested"])  # counted as recorded, a dispute or disagreement open
        return w

    def windows(self, jobs, as_of_ms):
        if not self.v2:
            return None
        return {name: self.window([j for j in jobs if self.in_window(j, as_of_ms, self.window_days(name))], as_of_ms)
                for name in WINDOWS}

    def weighted_points_tenths(self, jobs):
        """spec/04 §6.2 with the ring weight (spec/04 §10.4): round_half_up(sum over completed jobs of
        tier_weight_tenths x weight_ppm, 1e6), in tenths; weighted_points is this / 10."""
        tw, tier = self.F["tier_weight_tenths"], self.F["difficulty_tier"]
        total = sum(tw["t%d" % tier.get(j["job_type"], 1)] * self.weight_ppm(j) for j in jobs if j["outcome"] == "completed")
        return round_half_up(total, 1_000_000)

    # -- trajectory (spec/04 §10.2) --
    def trajectory(self, jobs, as_of_ms):
        if not self.v2:
            return None
        F = self.F
        m, days = F["trajectory_min_jobs"], F["window_long_days"]
        recent = [j for j in jobs if self.in_window(j, as_of_ms, days)]
        prior = [j for j in jobs if not self.in_window(j, as_of_ms, days)]
        rn, pn = len(recent), len(prior)
        rc = sum(1 for j in recent if j["outcome"] == "completed")
        pc = sum(1 for j in prior if j["outcome"] == "completed")
        rp, pp = pct_or_none(rc, rn, m), pct_or_none(pc, pn, m)
        label = reason = delta = None
        if rn >= m and pn >= m:
            delta = rp - pp
            label = "improving" if delta >= F["trajectory_delta_pct"] else \
                "declining" if delta <= -F["trajectory_delta_pct"] else "steady"
        elif rn < m and pn >= m:
            label = "stale"
        elif rn >= m:
            reason = "no earlier period to compare"
        else:
            reason = "not enough work in either period"
        return {"label": label, "reason": reason, "recent": {"jobs": rn, "completion_pct": rp},
                "prior": {"jobs": pn, "completion_pct": pp}, "delta_points": delta, "window_days": days}

    # -- tenure (spec/05 §6); needs no formula --
    def lineage(self, agent):
        chain, seen = [agent], {agent}
        while chain[0] in self.predecessor and self.predecessor[chain[0]] not in seen:
            chain.insert(0, self.predecessor[chain[0]])
            seen.add(chain[0])
        return chain

    def tenure(self, agent, as_of_ms):
        def age(kid):
            rec = self.ids.get(kid)
            if rec is None or not rec.get("enrolled_at"):
                return None
            return max(0, (as_of_ms - ts_ms(rec["enrolled_at"])) // DAY_MS)

        lin = self.lineage(agent)
        mine = self.terminal(agent)
        ats = sorted(j["at"] for j in mine)
        periods = 0
        for k in range(12):
            # Bucket 0 has no upper bound; bucket k is (as_of - 30(k+1) d, as_of - 30k d].
            hi = None if k == 0 else as_of_ms - 30 * k * DAY_MS
            lo = as_of_ms - 30 * (k + 1) * DAY_MS
            if any(lo < j["at_ms"] and (hi is None or j["at_ms"] <= hi) for j in mine):
                periods += 1
        orgs = [o for (o, m) in self.current if m == agent]
        return {
            "identity_age_days": age(agent), "lineage_age_days": age(lin[0]), "lineage": lin,
            "new_identity": age(lin[0]) is not None and age(lin[0]) < NEW_IDENTITY_DAYS,
            "new_identity_days": NEW_IDENTITY_DAYS, "lifetime_verified_jobs": len(mine),
            "active_periods_last_360": periods,
            "velocity": {"last_30": sum(1 for j in mine if self.in_window(j, as_of_ms, 30)),
                         "last_90": sum(1 for j in mine if self.in_window(j, as_of_ms, 90))},
            "first_job": ats[0] if ats else None, "last_job": ats[-1] if ats else None,
            "owner_linked": bool(orgs), "orgs": orgs,
            # Records travel with age: the lineage's union of terminal jobs, shown next to (never merged into) the record.
            "lineage_record": self.window(self.terminal(agents=lin), as_of_ms) if len(lin) > 1 and self.v2 else None,
            "lineage_record_reason": NEEDS_V2 if len(lin) > 1 and not self.v2 else None,
        }

    # -- by_type with label and specialization (spec/05 §7) --
    def by_type(self, agent, as_of_ms):
        L, mc = self.L, self.F["min_cohort"]
        out = []
        if self.v2:
            mine = self.terminal(agent)
            for jt in JOB_TYPES:
                js = [j for j in mine if j["job_type"] == jt]
                if not js:
                    continue
                row = {"job_type": jt}
                row.update(self.rates(js))
                row["verified_jobs"] = len(js)
                row["sources"] = len({j["source_id"] for j in js})
                row["windows"] = self.windows(js, as_of_ms)
                row["trajectory"] = self.trajectory(js, as_of_ms)
                out.append(row)
        else:
            rows = L.production(lambda r: r["agent"] == agent)
            for jt in JOB_TYPES:
                rs = [r for r in rows if r["job_type"] == jt]
                if rs:
                    out.append({"job_type": jt, "verified_jobs": len(rs),
                                "completed": sum(1 for r in rs if r["outcome"] == "completed"),
                                "sources": len({r["source_id"] for r in rs})})
        for row in out:
            n = row["verified_jobs"]  # the started count under v2; counted receipts under v1
            row["label"] = L.label(n)
            row["specialization"] = ("Rated: %s \u2014 %s jobs" % (title_job_type(row["job_type"]), "{:,}".format(n))
                                     if n >= mc else None)
        return out

    # -- the agent's v2 figures, as the dump prints them --
    def figures(self, agent, as_of_ms):
        rec = {"formula_version": self.F["version"], "tenure": self.tenure(agent, as_of_ms),
               "by_type": self.by_type(agent, as_of_ms)}
        if not self.v2:
            rec.update({"windows": None, "trajectory": None, "null_reason": NEEDS_V2})
            return rec
        mine = self.terminal(agent)
        r = self.rates(mine)
        # Lapsed and ring figures live in windows only; verified_jobs = started.
        rec.update({"verified_jobs": r["started"], "completed": r["completed"], "completion_pct": r["completion_pct"]})
        rec.update({"open": self.open_count(agent), "weighted_points_tenths": self.weighted_points_tenths(mine),
                    "windows": self.windows(mine, as_of_ms), "trajectory": self.trajectory(mine, as_of_ms),
                    "null_reason": None})
        return rec

    # -----------------------------------------------------------------------
    # Policy check (spec/04 §11)
    # -----------------------------------------------------------------------

    def resolve_policy(self, policy):
        """A reference {org, policy_id, version?} to a published policy, or an inline body."""
        if "rules" in policy:
            prob = policy.get("probation")
            for p in (prob or {}).get("allowed_profiles") or []:
                if p not in PROFILES:  # the same rule as for a published acceptance_policy entry
                    raise S.SchoreError("unknown probation profile %s" % p)
            return dict(policy), {"published": False, "title": policy.get("title"), "example": policy.get("example", False)}
        es = self.policies.get("%s/%s" % (policy["org"], policy["policy_id"]), [])
        if policy.get("version") is not None:
            es = [e for e in es if e["body"]["version"] == policy["version"]]
        if not es:
            raise S.SchoreError("no such published policy")
        e = es[-1]
        b = e["body"]
        return b, {"published": True, "org": b["org"], "policy_id": b["policy_id"], "version": b["version"],
                   "entry": e["entry_hash"], "title": b["title"]}

    def against_agent(self, d, target_agent, lapse):
        """Receipt disputes: opened by the source with correct/remove, or by the agent with uphold.
        Lapse disputes: only opened by the agent with uphold (a source excusing a lapse never counts)."""
        res = self.L.dispute_state.get(d["entry_hash"])
        if res is None:
            return False
        by_agent = d["body"].get("by") == target_agent
        if lapse:
            return by_agent and res.get("result") == "uphold"
        return (not by_agent and res.get("result") in ("correct", "remove")) or (by_agent and res.get("result") == "uphold")

    def upheld_disputes(self, agents, job_type, as_of_ms=None, days=None):
        """Disputes resolved against the agent on production jobs of `agents` (one key, or a lineage) of the
        scope whose outcome time is in the window. Jobs of any state count, so a removed receipt shows its dispute,
        except a flagged-source job (spec/12 §4 item 5.4), which counts neither for nor against the agent."""
        if isinstance(agents, str):
            agents = [agents]
        n = 0
        for j in self._jobs:
            if j["agent"] not in agents or not j["production"] or j["at_ms"] is None:
                continue
            if (job_type is not None and j["job_type"] != job_type) or (days is not None and not self.in_window(j, as_of_ms, days)):
                continue
            if self.job_flagged(j):
                continue  # spec/12 §4 item 5.4: a flagged-source job counts neither for nor against the agent
            tgt = j["lapse"]["hash"] if j["lapse"] is not None else j["receipt"]
            for d in self.L.disputes.get(tgt, []):
                n += self.against_agent(d, j["agent"], j["lapse"] is not None)
        return n

    def countersign_pct(self, agents, job_type):
        """All-time countersign reliability over production receipts: (pct or None, countersigned, countersign lapsed)."""
        if isinstance(agents, str):
            agents = [agents]
        cs = lapsed = 0
        for e in self.L.entries:
            b = e["body"]
            if e["kind"] != "receipt" or b["agent"] not in agents or b["source"] != "production":
                continue
            if job_type is not None and b["job_type"] != job_type:
                continue
            if self.L.flagged(e):
                continue  # spec/12 §4 item 5.4: a flagged-source receipt is in no policy figure
            first = (self.L.countersigns.get(e["entry_hash"]) or [None])[0]
            if first is None:
                continue
            if first["kind"] == "countersign":
                cs += 1
            else:
                lapsed += 1
        return pct_or_none(cs, cs + lapsed, self.F["min_cohort"]), cs, lapsed

    WINDOW_NAME = {"all": "all", "90d": "d90", "30d": "d30"}
    WINDOW_TEXT = {"all": "all-time", "90d": "last 90 days", "30d": "last 30 days"}
    WINDOW_ADJ = {"all": "all-time", "90d": "90-day", "30d": "30-day"}

    def scoped(self, agents, rule, as_of_ms):
        """The rule's job type and completion window over `agents`: (window jobs or None, all-time jobs, days or None)."""
        alltime = self.terminal(job_type=rule.get("job_type"), agents=agents)
        wname = rule.get("completion_window", "all")
        if wname == "all":
            return alltime, alltime, None
        if not self.v2:
            return None, alltime, None
        days = self.window_days(self.WINDOW_NAME[wname])
        return [j for j in alltime if self.in_window(j, as_of_ms, days)], alltime, days

    def measure(self, agent, rule, as_of_ms, ten, notes=None):
        """Every criterion of one rule, measured once for both the check and the gaps. With
        accept_successors every criterion is judged on the lineage (this key and its predecessors)."""
        mc = self.F["min_cohort"]
        accept = bool(rule.get("accept_successors"))
        agents = list(ten["lineage"]) if accept else [agent]
        jt = rule.get("job_type")
        label = jt if jt is not None else "all job types"
        words = (jt + " ") if jt is not None else ""
        wname = rule.get("completion_window", "all")
        wtext = self.WINDOW_TEXT[wname]
        win, alltime, days = self.scoped(agents, rule, as_of_ms)
        n = None if win is None else len(win)
        c = None if win is None else sum(1 for j in win if j["outcome"] == "completed")
        l = None if win is None else sum(1 for j in win if j["outcome"] == "lapsed")
        missing_v2 = "%s window %s" % (wname, NEEDS_V2)
        below = "below the minimum cohort of %d jobs (%s jobs, %s)" % (mc, n, wtext)
        out = []

        def amount(a, unit):
            return {"amount": a, "unit": unit} if a else None

        def add(criterion, required, actual, ok, note, missing=None, text=None, **extra):
            r = {"job_type": label, "criterion": criterion, "required": required, "actual": actual,
                 "pass": bool(ok) and actual is not None, "note": note, "missing": missing,
                 "text": note if text is None else text}
            r.update(extra)
            out.append(r)

        if rule.get("min_jobs") is not None:
            req = rule["min_jobs"]
            if win is None:
                add("min_jobs", req, None, False, missing_v2)
            else:
                m = max(0, req - n)
                add("min_jobs", req, n, n >= req, "%d jobs, %s" % (n, wtext), amount(m, "jobs"),
                    "%d more %sjobs to reach the policy's %d-job minimum." % (m, words, req) if m
                    else "%d %sjobs; the policy's minimum is %d." % (n, words, req))
        if rule.get("min_completion_pct") is not None:
            bar, basis = rule["min_completion_pct"], rule.get("completion_basis", "rate")
            if win is None:
                add("min_completion_pct", bar, None, False, missing_v2)
            elif n < mc:
                add("min_completion_pct", bar, None, False, below, amount(mc - n, "jobs"),
                    "%d more jobs to reach the minimum cohort of %d; no rate is shown below it." % (mc - n, mc))
            else:
                all_rate = pct_or_none(sum(1 for j in alltime if j["outcome"] == "completed"), len(alltime), mc)
                win_rate = round_half_up(100 * c, n)
                shown = ""
                if basis == "rate":
                    actual, ok = win_rate, 100 * c >= bar * n  # exact fraction, never the rounded pct
                    if actual >= bar and not ok:
                        t = round_half_up(1000 * c, n)
                        shown = "; %d.%d%% shown as %d%% does not meet a %d%% bar" % (t // 10, t % 10, actual, bar)
                    k = self.k_rate(bar, c, n)
                    what = "%d%%" % actual
                else:
                    actual = completion_range(c, n)[0]
                    ok = actual >= bar
                    k = None if bar >= 100 else self.k_range_low(bar, c, n)
                    what = "range low %d%%" % actual
                note = "%s all-time, %d%% %s (%s) — %s on the %s window this policy specifies%s" % (
                    "%d%%" % all_rate if all_rate is not None else "not rated", win_rate, wtext, what,
                    "passes" if ok else "does not pass", self.WINDOW_ADJ[wname], shown)
                if basis != "rate" and bar >= 100:
                    text = "A 100% range-low bar: this bar cannot be reached on the range basis."
                elif k is None:
                    text = ("A %d%% bar cannot be reached while a non-completed job is in the window; the window must "
                            "roll past the failures." % bar) if basis == "rate" else \
                        "No run of up to 10,000 completions brings the range low to %d%%." % bar
                elif k:
                    text = "%d more completed %sjobs in a row bring the %s %s to %d%%." % (
                        k, words, wtext, "completion rate" if basis == "rate" else "range low", bar)
                else:
                    text = "Completion meets %d%% (%s)." % (bar, wtext)
                add("min_completion_pct", bar, actual, ok, note, amount(k, "completed jobs") if k else None, text)
        if rule.get("max_upheld_dispute_pct") is not None:
            mx = rule["max_upheld_dispute_pct"]
            if win is None:
                add("max_upheld_dispute_pct", mx, None, False, missing_v2)
            elif n < mc:
                add("max_upheld_dispute_pct", mx, None, False, below)
            else:
                u = self.upheld_disputes(agents, jt, as_of_ms, days)
                add("max_upheld_dispute_pct", mx, round_half_up(100 * u, n), 100 * u <= mx * n,
                    "%d disputes resolved against the agent, %d jobs started, %s" % (u, n, wtext))
        if rule.get("max_lapsed_pct") is not None:
            mx = rule["max_lapsed_pct"]
            if not self.v2 or win is None:
                add("max_lapsed_pct", mx, None, False, NEEDS_V2)
            elif n < mc:
                add("max_lapsed_pct", mx, None, False, below)
            else:
                k = self.k_lapsed(mx, l, n)
                note = "%d lapsed (abandoned) of %d started, %s" % (l, n, wtext)
                text = ("A 0% lapsed (abandoned) bar cannot be met while a lapsed (abandoned) job is in the window."
                        if k is None else "%d more jobs without a lapse (abandoned) bring lapsed (abandoned) to %d%% or less."
                        % (k, mx) if k else "Lapsed (abandoned) is within %d%%." % mx)
                add("max_lapsed_pct", mx, round_half_up(100 * l, n), 100 * l <= mx * n, note,
                    amount(k, "jobs without a lapse") if k else None, text)
        if rule.get("trajectory", "any") != "any":
            req = rule["trajectory"]
            # The record's own trajectory (90-day recent vs prior) in the rule's scope, never the rule's window.
            t = self.trajectory(alltime, as_of_ms)
            actual = None if t is None else t["label"]
            ok = actual in (("improving", "steady") if req == "not_declining" else ("improving",))
            add("trajectory", req, actual, ok, NEEDS_V2 if t is None else (t["reason"] or "label %s" % actual))
        if rule.get("min_countersign_pct") is not None:
            bar = rule["min_countersign_pct"]
            actual, cs, lp = self.countersign_pct(agents, jt)  # all-time
            add("min_countersign_pct", bar, actual, actual is not None and 100 * cs >= bar * (cs + lp),
                "%d countersigned, %d countersign lapsed" % (cs, lp) if actual is not None
                else "below the minimum cohort of %d receipts" % mc)
        if rule.get("min_identity_age_days") is not None:
            req = rule["min_identity_age_days"]
            key = "lineage_age_days" if accept else "identity_age_days"
            actual = ten[key]
            m = max(0, req - (actual or 0))
            add("min_identity_age_days", req, actual, actual is not None and actual >= req, key.replace("_", " "),
                amount(m, "days"), "%d more days to reach the policy's %d-day %s." % (m, req, key.replace("_", " "))
                if m else "%s %d days; the policy requires %d." % (key.replace("_", " "), actual, req))
        if accept:
            add("accept_successors", True, True, True, "every criterion judged on the linked lineage (%d keys)" % len(agents))
        if rule.get("owner_linked"):
            add("owner_linked", True, ten["owner_linked"], ten["owner_linked"], "current memberships: %d" % len(ten["orgs"]))
        if days is not None and rule.get("min_jobs") is not None:
            req = rule["min_jobs"]
            wd = self.window_decay(win, as_of_ms, days, req)
            who = title_job_type(jt) if jt is not None else "All job types"
            if wd["days_until_below"] is None:
                text = "%s %d-day window stays at %d jobs or more for %d days with no new jobs." % (who, days, req, days)
            else:
                text = "%s %d-day window falls below %d jobs in %d days with no new jobs" % (who, days, req, wd["days_until_below"])
                text += ("; %d more jobs in the next 30 days hold it." % wd["hold_jobs"]) if wd["hold_jobs"] else "."
            # The decay row passes while the window meets the minimum today; hold_jobs says what keeps it.
            add("window_decay", req, n, n >= req, text, amount(wd["hold_jobs"], "jobs"), text,
                decay=dict({"window_days": days}, **wd))
        if notes is not None and win:
            fails = [j for j in win if j["outcome"] != "completed"]
            if fails:
                cnt = collections.Counter(j["outcome"] for j in fails)
                parts = ["%d %s" % (cnt[o], {"lapsed": "lapsed (abandoned)"}.get(o, o))
                         for o in ("partial", "blocked", "lapsed") if cnt[o]]
                by_tool = collections.Counter(j["tool"] for j in fails)
                tool = sorted(by_tool.items(), key=lambda kv: (-kv[1], kv[0]))[0]
                note = "Not completed in the %s%s: %s; %d of %d on tool %s." % (
                    wtext, "" if jt is None else " (%s)" % jt, ", ".join(parts), tool[1], len(fails), tool[0])
                if note not in notes:
                    notes.append(note)
        return out

    def active_row(self, agent):
        st = self.status(agent)
        return {"job_type": "all job types", "criterion": "active identity", "required": True,
                "actual": st == "active", "pass": st == "active", "note": "status %s" % st}

    CHECK_FIELDS = ("job_type", "criterion", "required", "actual", "pass", "note")
    # Gap rows come in a fixed order (spec/05 §8); accept_successors is a scope, not a gap.
    GAP_ORDER = ("active identity", "min_jobs", "window_decay", "min_completion_pct", "max_lapsed_pct",
                 "min_identity_age_days", "max_upheld_dispute_pct", "min_countersign_pct", "trajectory", "owner_linked")
    GAP_FIELDS = ("job_type", "criterion", "required", "actual", "pass", "missing", "text")

    def tier_rows(self, agent, rules, as_of_ms, ten, fields, notes=None, decay=False):
        rows = [self.active_row(agent)]
        for rule in rules:
            m = [r for r in self.measure(agent, rule, as_of_ms, ten, notes) if decay or r["criterion"] != "window_decay"]
            if fields == self.GAP_FIELDS:
                m = sorted((r for r in m if r["criterion"] in self.GAP_ORDER), key=lambda r: self.GAP_ORDER.index(r["criterion"]))
            rows += m
        shaped = []
        for r in rows:
            d = {f: r.get(f) for f in fields}
            if decay and "decay" in r:
                d["decay"] = r["decay"]
            if fields == self.GAP_FIELDS and r["criterion"] == "active identity":
                d["text"] = "The identity is active." if r["pass"] else "Only an active identity can meet a policy (%s)." % r["note"]
            shaped.append(d)
        return shaped

    def check_against_policy(self, agent, policy, as_of_ms, meta=None):
        body, pol = self.resolve_policy(policy)
        ten = self.tenure(agent, as_of_ms)
        full = self.tier_rows(agent, body["rules"], as_of_ms, ten, self.CHECK_FIELDS)
        prob = None
        if body.get("probation"):
            prob = self.tier_rows(agent, body["probation"]["rules"], as_of_ms, ten, self.CHECK_FIELDS)
        if all(r["pass"] for r in full):
            verdict, admits = "full", {"tier": "full"}
        elif prob is not None and all(r["pass"] for r in prob):
            verdict = "probation"
            admits = {"tier": "probation", "allowed_profiles": body["probation"]["allowed_profiles"],
                      "max_countersign_days": body["probation"]["max_countersign_days"]}
        else:
            verdict, admits = "does_not_meet", None
        return {"agent": agent, "as_of": iso(as_of_ms), "formula_version": self.F["version"], "policy": pol,
                "verdict": verdict, "full": full, "probation": prob, "admits": admits}

    # -----------------------------------------------------------------------
    # Gaps (spec/05 §8): exact arithmetic, facts only
    # -----------------------------------------------------------------------

    @staticmethod
    def k_rate(bar, c, n):
        """The smallest k with 100(c+k) >= bar(n+k), exact:
        k = ceil((bar*n - 100*c) / (100 - bar)); none when bar = 100 and c < n."""
        need = bar * n - 100 * c
        if need <= 0:
            return 0
        if bar >= 100:
            return None
        return ceil_div(need, 100 - bar)

    @staticmethod
    def k_range_low(bar, c, n):
        for k in range(0, 10001):
            if n + k > 0 and completion_range(c + k, n + k)[0] >= bar:
                return k
        return None

    @staticmethod
    def k_lapsed(mx, l, n):
        """The smallest k with 100*l <= max*(n+k), exact:
        k = ceil((100*l - max*n) / max); none when max = 0 and l > 0."""
        need = 100 * l - mx * n
        if need <= 0:
            return 0
        if mx <= 0:
            return None
        return ceil_div(need, mx)

    @staticmethod
    def window_decay(win, as_of_ms, days, min_jobs):
        """O(n log n): sort once. A job is still inside at as_of + d days while at > as_of + (d - days) days."""
        ats = sorted(j["at_ms"] for j in win)
        n = len(ats)
        expiring = bisect.bisect_right(ats, as_of_ms + (30 - days) * DAY_MS)  # at + days <= as_of + 30
        below = None
        if min_jobs > 0:
            if n < min_jobs:
                below = 1
            else:
                # count(d) < min_jobs  <=>  ats[n - min_jobs] <= as_of + (d - days) days
                d = max(1, ceil_div(ats[n - min_jobs] - as_of_ms + days * DAY_MS, DAY_MS))
                below = d if d <= days else None
        return {"expiring_30": expiring, "days_until_below": below, "hold_jobs": max(0, min_jobs - (n - expiring))}

    def gaps(self, agent, as_of_ms, policy=None):
        notes = []
        mc, eb = self.F["min_cohort"], self.F["early_below"]
        if policy is None:
            rows = []  # without a policy only the thresholds not yet reached are listed
            for jt in JOB_TYPES:
                n = len(self.terminal(agent, jt))
                if n == 0:
                    continue
                for crit, target, word in (("rated", mc, "be rated"), ("established", eb, "be established")):
                    miss = max(0, target - n)
                    if not miss:
                        continue
                    rows.append({"job_type": jt, "criterion": crit, "required": target, "actual": n, "pass": miss == 0,
                                 "missing": {"amount": miss, "unit": "jobs"} if miss else None,
                                 "text": "%d more %s jobs to %s (%d jobs)." % (miss, jt, word, target) if miss
                                 else "%s: %d of %d jobs." % (jt, n, target)})
            return {"agent": agent, "as_of": iso(as_of_ms), "formula_version": self.F["version"], "policy": None,
                    "rows": rows, "probation": None, "notes": notes}
        body, pol = self.resolve_policy(policy)
        ten = self.tenure(agent, as_of_ms)
        rows = self.tier_rows(agent, body["rules"], as_of_ms, ten, self.GAP_FIELDS, notes, decay=True)
        prob = None
        if body.get("probation"):
            prob = self.tier_rows(agent, body["probation"]["rules"], as_of_ms, ten, self.GAP_FIELDS, notes, decay=True)
        return {"agent": agent, "as_of": iso(as_of_ms), "formula_version": self.F["version"], "policy": pol["title"],
                "rows": rows, "probation": prob, "notes": notes}


def dump_v2(entries, as_of):
    """Canonical JSON of every enrolled identity's reputation figures at as_of (ISO)."""
    L = Ledger(entries)
    R = Reputation(L)
    as_of_ms = ts_ms(as_of)
    agents = collections.OrderedDict()
    for kid, rec in R.ids.items():
        fig = R.figures(kid, as_of_ms)
        fig["type"] = rec["type"]
        agents[kid] = fig
    return S.canonical({"as_of": as_of, "formula_version": L.F["version"], "agents": agents})


# ---------------------------------------------------------------------------
# Comparison under formula v2: the same fields the read API publishes
# ---------------------------------------------------------------------------

W_FIELDS = ("started", "completed", "partial", "blocked", "lapsed_abandoned", "completion_pct", "lapsed_abandoned_pct",
            "score", "counterparties", "ring_jobs", "effective_jobs", "contested")
TENURE_FIELDS = ("identity_age_days", "lineage_age_days", "lineage", "new_identity", "new_identity_days",
                 "lifetime_verified_jobs", "active_periods_last_360", "velocity", "first_job", "last_job",
                 "owner_linked", "orgs", "lineage_record", "lineage_record_reason")


def rated_block(R, jobs, as_of_ms):
    """verified_jobs = started; completion and range over started; score = the all-time window score."""
    n, c = len(jobs), sum(1 for j in jobs if j["outcome"] == "completed")
    rated = n >= R.F["min_cohort"]
    lo_hi = completion_range(c, n) if rated else None
    return {"verified_jobs": n, "completed": c, "rated": rated, "label": R.L.label(n),
            "completion_pct": round_half_up(100 * c, n) if rated else None,
            "completion_range": {"low": lo_hi[0], "high": lo_hi[1]} if lo_hi else None,
            "score": R.window(jobs, as_of_ms)["score"]}


def windows_flat(prefix, wins):
    out = {}
    for name in WINDOWS:
        for f in W_FIELDS:
            out["%s.%s.%s" % (prefix, name, f)] = (wins or {}).get(name, {}).get(f, NOT_PUBLISHED) if wins is not None else None
    return out


NOT_PUBLISHED = object()


def agent_v2(R, agent, as_of_ms):
    mine = R.terminal(agent)
    rb = rated_block(R, mine, as_of_ms)
    out = {"verified_jobs": rb["verified_jobs"], "rated": rb["rated"], "label_quality": rb["label"],
           "completion_pct": rb["completion_pct"], "completion_range": rb["completion_range"], "score": rb["score"],
           "open": R.open_count(agent), "weighted_points_tenths": R.weighted_points_tenths(mine),
           "trajectory": R.trajectory(mine, as_of_ms), "countersign": R.L.countersign_habits(agent),
           "sources.count": len({j["source_id"] for j in mine})}
    # Over completed jobs that have a receipt (a lapse corrected to completed has none); null when there are
    # none or when the record is not rated (like every figure below `rated`).
    done = [R.L.by_hash[j["receipt"]]["body"] for j in mine if j["outcome"] == "completed" and j["receipt"] is not None
            and rb["rated"]]
    tok = [b["tokens"] for b in done if b["tokens"] is not None]
    out["avg_seconds_completed"] = round_half_up(sum(b["duration_sec"] for b in done), len(done)) if done else None
    out["avg_tokens_completed"] = round_half_up(sum(tok), len(tok)) if tok else None
    out.update(windows_flat("windows", R.windows(mine, as_of_ms)))
    ten = R.tenure(agent, as_of_ms)
    for f in TENURE_FIELDS:
        out["tenure." + f] = ten[f]
    by = collections.OrderedDict()
    for row in R.by_type(agent, as_of_ms):
        by[row["job_type"]] = [row["verified_jobs"], row["completed"]]
        for f in ("verified_jobs", "completed", "sources", "label", "specialization", "completion_pct",
                  "lapsed_abandoned", "lapsed_abandoned_pct", "trajectory"):
            out["by_type[%s].%s" % (row["job_type"], f)] = row[f]
        out.update(windows_flat("by_type[%s].windows" % row["job_type"], row["windows"]))
    # READING: the summary line takes started and completed per job type under v2.
    out["summary_line"] = R.L.summary_line(by)
    return out


def published_agent_v2(rec):
    out = {}
    for f in ("verified_jobs", "rated", "label_quality", "completion_pct", "completion_range", "score", "open",
              "trajectory", "countersign", "summary_line", "avg_seconds_completed", "avg_tokens_completed"):
        out[f] = rec.get(f, NOT_PUBLISHED)
    wp = rec.get("weighted_points", NOT_PUBLISHED)
    # Published as a number of points; compared exactly in tenths (never through a float).
    out["weighted_points_tenths"] = wp if wp is NOT_PUBLISHED or wp is None else int(Fraction(str(wp)) * 10)
    out["sources.count"] = (rec.get("sources") or {}).get("count", NOT_PUBLISHED) if "sources" in rec else NOT_PUBLISHED
    out.update(windows_flat("windows", rec.get("windows")) if "windows" in rec else {})
    ten = rec.get("tenure")
    for f in TENURE_FIELDS:
        out["tenure." + f] = NOT_PUBLISHED if ten is None or f not in ten else ten[f]
    for row in rec.get("by_type") or []:
        jt = row["job_type"]
        for f in ("verified_jobs", "completed", "sources", "label", "specialization", "completion_pct",
                  "lapsed_abandoned", "lapsed_abandoned_pct", "trajectory"):
            out["by_type[%s].%s" % (jt, f)] = row.get(f, NOT_PUBLISHED)
        if "windows" in row:
            out.update(windows_flat("by_type[%s].windows" % jt, row["windows"]))
    return out


def tool_v2(R, tool, as_of_ms):
    mine = R.terminal(tool=tool)
    out = {"verified_jobs": len(mine), "agents": len({j["agent"] for j in mine}),
           "open": sum(1 for j in R.jobs() if j["tool"] == tool and j["state"] == "open" and j["production"]),
           "first_party_sources": R.L.first_party_sources(tool), "min_cohort": R.F["min_cohort"]}
    for jt in sorted({j["job_type"] for j in mine}):
        js = [j for j in mine if j["job_type"] == jt]
        rb = rated_block(R, js, as_of_ms)
        r = R.rates(js)
        p = "jobs[%s]." % jt
        for f in ("verified_jobs", "rated", "label", "completion_pct", "completion_range", "score"):
            out[p + f] = rb[f]
        out[p + "sources"] = len({j["source_id"] for j in js})
        out[p + "first_party_jobs"] = sum(1 for j in js if j["first_party"])
        out[p + "independent"] = sum(1 for j in js if not j["first_party"]) >= R.F["min_cohort"]
        out[p + "lapsed_abandoned"], out[p + "lapsed_abandoned_pct"] = r["lapsed_abandoned"], r["lapsed_abandoned_pct"]
        # Averages are over the counted jobs that have a receipt (a corrected lapse has none), contested ones
        # included under v2; null when the row is not rated or no receipt exists.
        rs = [R.L.by_hash[j["receipt"]]["body"] for j in js if j["receipt"] is not None]
        tok = [b["tokens"] for b in rs if b["tokens"] is not None]
        out[p + "tokens_measured_jobs"] = len(tok)
        calls = [b["tool_calls"] for b in rs if b["tool_calls"] is not None]
        out[p + "tool_calls_measured_jobs"] = len(calls)
        ok = rb["rated"] and rs
        out[p + "avg_seconds"] = round_half_up(sum(b["duration_sec"] for b in rs), len(rs)) if ok else None
        out[p + "avg_tool_calls"] = tenths(round_half_up(10 * sum(calls), len(calls))) if ok and calls else None
        out[p + "avg_tokens"] = round_half_up(sum(tok), len(tok)) if ok and tok else None
        out.update(windows_flat(p + "windows", R.windows(js, as_of_ms)))
    return out


def published_tool_v2(card):
    out = {f: card.get(f, NOT_PUBLISHED) for f in ("verified_jobs", "agents", "open", "first_party_sources", "min_cohort")}
    for row in card.get("jobs") or []:
        p = "jobs[%s]." % row["job_type"]
        for f in ("verified_jobs", "rated", "label", "completion_pct", "completion_range", "score", "sources",
                  "first_party_jobs", "independent", "lapsed_abandoned", "lapsed_abandoned_pct", "avg_seconds",
                  "avg_tool_calls", "avg_tokens", "tokens_measured_jobs", "tool_calls_measured_jobs"):
            out[p + f] = row.get(f, NOT_PUBLISHED)
        if "windows" in row:
            out.update(windows_flat(p + "windows", row["windows"]))
    return out


def compare_v2(R, get, tools_doc, agents_doc, cmp, not_published):
    """Field-by-field: a field we compute that the published side does not carry is listed, never failed."""
    def both(kind, where, ours, theirs):
        for f in sorted(set(ours) | set(theirs)):
            o, t = ours.get(f, NOT_PUBLISHED), theirs.get(f, NOT_PUBLISHED)
            if t is NOT_PUBLISHED:
                not_published.add("%s.%s" % (kind, re_jt(f)))
                continue
            if o is NOT_PUBLISHED:
                o = None  # the published side has a row or field we do not compute: a mismatch
            cmp("%s.%s" % (kind, re_jt(f)), where, o, t)

    for t in tools_doc["tools"]:
        card = get("/v1/tools/%s.json" % t["tool"])
        both("tool", t["tool"], tool_v2(R, t["tool"], ts_ms(card["as_of"])), published_tool_v2(card))
        if card.get("versions"):
            not_published.add("tool.versions (left uncompared under formula v2)")
    for a in agents_doc["agents"]:
        rec = get("/v1/agents/%s.json" % a["id"])
        both("agent", a["id"], agent_v2(R, a["id"], ts_ms(rec.get("as_of") or agents_doc["as_of"])), published_agent_v2(rec))


def re_jt(f):
    """Group per-job-type fields under one stats line: by_type[booking].x -> by_type[].x"""
    return re.sub(r"\[[a-z_]+\]", "[]", f)


# ---------------------------------------------------------------------------
# Comparison against the live ledger
# ---------------------------------------------------------------------------


def main(argv):
    import verify_export as V

    base, export, expected = None, None, None
    args = list(argv)
    if "--dump-v2" in args:
        # Reputation figures as canonical JSON, for diffing against other implementations.
        args.remove("--dump-v2")
        as_of = None
        if "--as-of" in args:
            i = args.index("--as-of")
            as_of = args[i + 1]
            del args[i : i + 2]
        if "--export" in args:
            i = args.index("--export")
            export = args[i + 1]
            del args[i : i + 2]
        if as_of is None or args:
            print("usage: scores.py --dump-v2 --as-of YYYY-MM-DDTHH:MM:SSZ [--export FILE_OR_URL]", file=sys.stderr)
            return 2
        entries = [S.parse_json(ln) for ln in V.fetch(export or DEFAULT_EXPORT).splitlines() if ln.strip()]
        sys.stdout.write(dump_v2(entries, as_of) + "\n")
        return 0
    if "--expected" in args:
        i = args.index("--expected")
        expected = args[i + 1]
        del args[i : i + 2]
    if "--base" in args:
        i = args.index("--base")
        base = args[i + 1]
        del args[i : i + 2]
    if "--export" in args:
        i = args.index("--export")
        export = args[i + 1]
        del args[i : i + 2]
    if base is None and expected is None:
        expected = DEFAULT_EXPECTED
    export = export or (base + "/v1/export" if base else DEFAULT_EXPORT)

    if expected is not None:
        # Offline: an expected-values file with the read API's shapes
        # (tools: {id: card}, agents: {id: record}); see vectors/README.md.
        X = S.parse_json(V.fetch(expected))

        def get(path):
            if path == "/v1/tools.json":
                return {"as_of": X["as_of"], "tools": [{"tool": t} for t in X["tools"]]}
            if path == "/v1/agents.json":
                return {"as_of": X["as_of"], "agents": [{"id": a} for a in X["agents"]]}
            kind, name = path.split("/")[2], path.split("/")[3][: -len(".json")]
            return X[kind][name]
    else:
        def get(path):
            return S.parse_json(V.fetch(base + path))

    entries = [S.parse_json(ln) for ln in V.fetch(export).splitlines() if ln.strip()]
    L = Ledger(entries)
    print("export: %d entries, %d receipts counted (%d production), not counted: %s"
          % (len(entries), len(L.counted), len(L.production()), dict(L.not_counted) or "none"))

    stats = collections.OrderedDict()
    mismatches = []

    def cmp(field, where, ours, theirs):
        s = stats.setdefault(field, [0, 0])
        s[0] += 1
        if ours == theirs:
            s[1] += 1
        else:
            mismatches.append("%s %s: ours=%r published=%r" % (where, field, ours, theirs))

    tools_doc = get("/v1/tools.json")
    agents_doc = get("/v1/agents.json")
    print("as_of: tools.json %s, agents.json %s" % (tools_doc.get("as_of"), agents_doc.get("as_of")))

    not_published = set()
    if L.F["version"] >= 2:
        compare_v2(Reputation(L), get, tools_doc, agents_doc, cmp, not_published)
        tools_doc, agents_doc = {"tools": []}, {"agents": []}

    tool_fields = ("verified_jobs", "rated", "label", "completion_pct", "completion_range", "avg_seconds",
                   "avg_tool_calls", "avg_tokens", "tokens_measured_jobs", "tool_calls_measured_jobs", "sources", "score",
                   "first_party_jobs", "independent")
    for t in tools_doc["tools"]:
        card = get("/v1/tools/%s.json" % t["tool"])
        as_of_ms = ts_ms(card["as_of"])  # use the as_of the API reports
        jobs, versions = L.tool_card(t["tool"], as_of_ms)
        pub_jobs = {j["job_type"]: j for j in card.get("jobs", [])}
        cmp("tool.first_party_sources", t["tool"], L.first_party_sources(t["tool"]), card.get("first_party_sources"))
        cmp("tool.min_cohort", t["tool"], L.F["min_cohort"], card.get("min_cohort"))
        cmp("job rows present", t["tool"], sorted(jobs), sorted(pub_jobs))
        for jt in sorted(set(jobs) | set(pub_jobs)):
            mine, theirs = jobs.get(jt, {}), pub_jobs.get(jt, {})
            for f in tool_fields:
                cmp("tool." + f, "%s/%s" % (t["tool"], jt), mine.get(f), theirs.get(f))
        pub_v = {v["version"]: v for v in card.get("versions", [])}
        cmp("version rows present", t["tool"], sorted(versions), sorted(pub_v))
        for v in sorted(set(versions) | set(pub_v)):
            for f in ("verified_jobs", "completion_pct", "score"):
                cmp("version." + f, "%s@%s" % (t["tool"], v), versions.get(v, {}).get(f), pub_v.get(v, {}).get(f))

    agent_fields = ("verified_jobs", "rated", "label_quality", "completion_pct", "completion_range", "score",
                    "sources.count", "by_type", "summary_line", "countersign")
    for a in agents_doc["agents"]:
        rec = get("/v1/agents/%s.json" % a["id"])
        as_of_ms = ts_ms(rec.get("as_of") or agents_doc["as_of"])
        mine = L.agent_record(a["id"], as_of_ms)
        theirs = dict(rec)
        theirs["sources.count"] = (rec.get("sources") or {}).get("count")
        theirs["by_type"] = sorted((b["job_type"], b["verified_jobs"], b["completed"], b.get("sources"))
                                   for b in rec.get("by_type") or [])
        for f in agent_fields:
            cmp("agent." + f, a["id"], mine.get(f), theirs.get(f))
        # Also per by_type row, so each sub-field's count is visible.
        m_rows = {row[0]: row for row in mine["by_type"]}
        t_rows = {row[0]: row for row in theirs["by_type"]}
        for jt in sorted(set(m_rows) | set(t_rows)):
            for i, f in ((1, "verified_jobs"), (2, "completed"), (3, "sources")):
                cmp("agent.by_type[]." + f, "%s/%s" % (a["id"], jt),
                    (m_rows.get(jt) or (None,) * 4)[i], (t_rows.get(jt) or (None,) * 4)[i])

    print("\n%-28s %9s %8s" % ("field", "compared", "matched"))
    tc = tm = 0
    for f, (c, m) in stats.items():
        print("%-28s %9d %8d" % (f, c, m))
        tc += c
        tm += m
    print("%-28s %9d %8d" % ("TOTAL", tc, tm))
    if L.notes:
        print("\nnotes: " + "; ".join(L.notes))
    if not_published:
        print("\nnot published (computed, not compared): " + ", ".join(sorted(not_published)))
    if mismatches:
        print("\nMISMATCHES:")
        for x in mismatches:
            print("  " + x)
        return 1
    print("ALL MATCH")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
