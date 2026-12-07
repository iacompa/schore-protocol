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

import collections
import datetime
import math
import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import schore as S  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_EXPORT = os.path.normpath(os.path.join(HERE, "..", "..", "vectors", "sample-ledger.ndjson"))
DEFAULT_EXPECTED = os.path.normpath(os.path.join(HERE, "..", "..", "vectors", "sample-ledger-expected.json"))
JOB_TYPES = ["booking", "contract", "payment", "follow_up", "voice_setup", "crm_update", "other"]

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
            "payment/v1": "payment", "contract/v1": "contract"}
# spec/02 §3.3: countersign window limits.
WINDOW_MIN_DAYS, WINDOW_MAX_DAYS = 1, 30
MAX_EXTENSIONS, MAX_TOTAL_DAYS = 2, 60
EXTENSION_SKEW_MS = 10 * 60 * 1000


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
        self.F = fv[-1]["body"]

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
        for e in entries:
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

        # §1.5 exposure: per key id, the earliest exposed_at.
        self.exposed_at = {}
        for e in entries:
            if e["kind"] == "exposure":
                k, t = e["body"]["key"], e["body"]["exposed_at"]
                if k not in self.exposed_at or t < self.exposed_at[k]:
                    self.exposed_at[k] = t

        self.counted = []  # list of dicts: receipt body + outcome + ratings + source
        self.not_counted = collections.Counter()
        for e in entries:
            if e["kind"] == "receipt":
                self._consider(e)

    def _consider(self, e):
        h, b = e["entry_hash"], e["body"]
        cs = self.countersigns.get(h, [])
        if not cs:
            self.not_counted["no countersign or lapse"] += 1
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
                return
            if latest_res.get("result") == "remove":  # §1.3
                self.not_counted["removed"] += 1
                return
        # A lapsed receipt counts as the source reported it, with no ratings
        # (spec/02 §3.3, 04 §1); disputes and exposure apply as to any other.
        lapsed = c["kind"] == "countersign_lapsed"
        # §1.4: agreed, or a dispute about it was resolved.
        if not lapsed and c["body"].get("agree") is not True and latest_res is None:
            self.not_counted["contested, no ruling"] += 1
            return
        # §1.5: work finished at or after the agent key's exposure does not count.
        E = self.exposed_at.get(b["agent"])
        if E is not None and b["finished_at"] >= E:
            self.not_counted["after exposure"] += 1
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
        row = {
            "verified_jobs": n,
            "rated": rated,
            # READING: §3 says every field below `rated` except
            # tokens_measured_jobs and sources is null when not rated, but the
            # `label` rule itself says "not yet rated". The label rule is used.
            "label": self.label(n),
            "tokens_measured_jobs": m,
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
                "avg_tool_calls": tenths(round_half_up(10 * sum(r["tool_calls"] for r in rows), n)),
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
# Comparison against the live ledger
# ---------------------------------------------------------------------------


def main(argv):
    import verify_export as V

    base, export, expected = None, None, None
    args = list(argv)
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

    tool_fields = ("verified_jobs", "rated", "label", "completion_pct", "completion_range", "avg_seconds",
                   "avg_tool_calls", "avg_tokens", "tokens_measured_jobs", "sources", "score",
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
    if mismatches:
        print("\nMISMATCHES:")
        for x in mismatches:
            print("  " + x)
        return 1
    print("ALL MATCH")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
