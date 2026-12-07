"""Schore kit, local features in Python (spec/11-kit-behaviour.md §2 to §5 and §6.1).

Python 3.10+, standard library only. Pure functions, the same as kit/schore-local.mjs:
thresholds v1, milestone notes, pair suggestions, the pre-lapse warning and private work
IDs. Everything is computed on the party's own side from public reads and local state;
nothing here talks to a ledger. The work log (§6.2) and tool-use notes (§7) are in the
JavaScript kit only.

    import schore_local as L
    out = L.milestone_step(state, L.agent_snapshot(record), settings={}, now="2026-12-07T12:00:00Z")
    out["note"]   # one line, or None

Shared vectors: kit/vectors/local-v1.json (python3 kit/python/test_schore_local.py).
"""

import copy
import datetime
import math
import os
import re

KIT_THRESHOLDS = {
    "version": 1,
    "milestones": {
        "lifetime_jobs_step": 100,
        "identity_age_step_days": 365,
        "trajectory_min_gap_jobs": 20,
        "jobs_given_step": 100,
        "paid_on_time_step": 100,
        "claims_resolved_marks": [10, 25, 50, 100],
        "claims_resolved_step": 100,
        "pair_period_marks": [1, 6, 12],
        "pair_age_step_days": 365,
    },
    "suggestions": {
        "formalize_engagement": {"min_shared_jobs": 10, "min_completion_pct": 80, "min_pair_age_days": 60},
        "target_policy": {"min_shared_jobs": 5, "max_missing_jobs": 5, "max_missing_days": 30},
        "pair_declining": {"min_shared_jobs": 20},
    },
    "prelapse": {"default_lead_hours": 24, "min_lead_hours": 1, "max_lead_hours": 72, "max_lead_share_ppm": 500000},
    "work_id": {"length": 7, "alphabet": "23456789ABCDEFGHJKMNPQRSTVWXYZ"},
}
T = KIT_THRESHOLDS
DAY_MS = 86_400_000
JOB_TYPE_WORDS = {"booking": "booking", "contract": "contract", "payment": "payment", "follow_up": "follow-up",
                  "voice_setup": "voice setup", "crm_update": "CRM update", "code_change": "code change", "support": "support", "other": "other"}
TRAJ = ("improving", "steady", "declining", "stale")
COUNTING = ("lifetime", "age", "given", "paid", "claims", "pair_period", "pair_age")
ORDER = ["first_job", "rated", "established", "trajectory", "policy", "lifetime", "age", "backup",
         "first_given", "given", "paid", "claims", "pair_period", "pair_age"]
DEFAULT_SETTINGS = {"notes": True, "suggestions": True, "prelapse": True, "mute_until": None, "quiet_hours": None,
                    "utc_offset_min": 0, "prelapse_lead_hours": 24}
SUGGESTION_KINDS = ("formalize_engagement", "target_policy", "pair_declining")


def _is_int(n):
    return isinstance(n, int) and not isinstance(n, bool) and abs(n) <= 2**53 - 1


def _int_or_none(n):
    return n if _is_int(n) else None


def _fmt(n):
    return "{:,}".format(n)


def _short(i):
    return i[:10] + "…" if isinstance(i, str) and len(i) > 14 else str(i)


def _type_word(t):
    return JOB_TYPE_WORDS.get(t, str(t))


def _ms(iso):
    """ISO-8601 UTC time -> epoch milliseconds."""
    if isinstance(iso, (int, float)):
        return int(iso)
    s = iso.replace("Z", "+00:00")
    d = datetime.datetime.fromisoformat(s)
    return int(round(d.timestamp() * 1000))


def _iso_ms(ms):
    d = datetime.datetime.fromtimestamp(ms / 1000, tz=datetime.timezone.utc)
    return d.strftime("%Y-%m-%dT%H:%M:%S.") + "%03dZ" % (ms % 1000)


def _traj_label(t):
    label = t if isinstance(t, str) else (t or {}).get("label") if isinstance(t, dict) else None
    return label if label in TRAJ else None


# --------------------------------------------------------------------------- settings

def normalize_settings(s=None):
    out = dict(DEFAULT_SETTINGS)
    out.update(s or {})
    for k in ("notes", "suggestions", "prelapse"):
        out[k] = out[k] is not False
    return out


def quiet_ends_at(settings, now):
    """When the quiet window that contains `now` ends (ms since epoch), or None outside quiet hours. Spec 11 §5."""
    s = normalize_settings(settings)
    q = s["quiet_hours"]
    if not q:
        return None
    t = _ms(now)
    m = ((t // 60000) + s["utc_offset_min"]) % 1440

    def hm(x):
        return int(x[:2]) * 60 + int(x[3:])
    a, b = hm(q["start"]), hm(q["end"])
    inside = a != b and (a <= m < b if a < b else (m >= a or m < b))
    if not inside:
        return None
    return ((t // 60000) + (b - m) % 1440) * 60000


def is_held(settings, now):
    s = normalize_settings(settings)
    t = _ms(now)
    if s["mute_until"] and t < _ms(s["mute_until"]):
        return True
    return quiet_ends_at(s, t) is not None  # one definition of the quiet window (also used by the pre-lapse hold)


# Owner decision 2026-12-07 (row 69): quiet hours hold the pre-lapse warning only if they end at least this long before the deadline.
PRELAPSE_QUIET_SPARE_MS = 3_600_000


def quiet_holds_prelapse(settings, now, deadline):
    """True when quiet hours hold a pre-lapse warning now: the quiet window ends at or before deadline minus one hour.
    Otherwise the warning goes out at this step, even inside quiet hours. Mute does not hold it."""
    end = quiet_ends_at(normalize_settings(settings), _ms(now))
    return end is not None and end <= _ms(deadline) - PRELAPSE_QUIET_SPARE_MS


# --------------------------------------------------------------------------- snapshots

def _trajectory_facts(t):
    label = _traj_label(t)
    if not label:
        return None
    t = t if isinstance(t, dict) else {}
    return {"label": label,
            "recent_pct": _int_or_none((t.get("recent") or {}).get("completion_pct")),
            "prior_pct": _int_or_none((t.get("prior") or {}).get("completion_pct")),
            "window_days": _int_or_none(t.get("window_days"))}


def pair_facts(read):
    if not isinstance(read, dict):
        return None
    jobs = completed = 0
    completed_known = True
    jbt = read.get("jobs_by_type") or []
    if isinstance(jbt, list):
        rows = jbt
    else:
        rows = [{"job_type": k, "jobs": v} if _is_int(v) else dict({"job_type": k}, **v) for k, v in jbt.items()]
    for r in rows:
        n = r.get("jobs")
        if n is None:
            n = r.get("verified_jobs")
        if n is None:
            n = r.get("started")
        n = _int_or_none(n)
        if n is None:
            continue
        jobs += n
        c = _int_or_none(r.get("completed"))
        if c is None:
            completed_known = False
        else:
            completed += c
    jt = read.get("joint_trajectory")
    if jt is None:
        jt = read.get("trajectory")
    pc = _int_or_none(read.get("periods_completed"))
    return {"age_days": _int_or_none(read.get("age_days")),
            "periods_completed": pc if pc is not None else 0,
            "engagement": (isinstance(read.get("engagements"), list) and len(read["engagements"]) > 0) or (pc or 0) > 0,
            "shared_jobs": jobs,
            "completion_pct": (completed * 100) // jobs if completed_known and jobs > 0 else None,
            "trajectory": _traj_label(jt)}


def _normalize_pairs(pairs):
    out = {}
    for cp, v in (pairs or {}).items():
        f = v if isinstance(v, dict) and "shared_jobs" in v else pair_facts(v)
        if f:
            out[cp] = f
    return out


def agent_snapshot(record, policies=None, pairs=None, backup=None):
    if not isinstance(record, dict) or not isinstance(record.get("id"), str):
        raise ValueError("agent_snapshot: expected an agent record (GET /v1/agents/{id})")
    types = {}
    for r in record.get("by_type") or []:
        if isinstance(r, dict) and isinstance(r.get("job_type"), str):
            types[r["job_type"]] = {"jobs": _int_or_none(r.get("verified_jobs")), "trajectory": _traj_label(r.get("trajectory"))}
    ten = record.get("tenure")
    lifetime = (ten or {}).get("lifetime_verified_jobs") if ten else None
    if lifetime is None:
        lifetime = record.get("verified_jobs")
    return {
        "kind": "agent", "id": record["id"], "as_of": record.get("as_of"),
        "min_cohort": _int_or_none(record.get("min_cohort")), "early_below": _int_or_none(record.get("early_below")),
        "lifetime_jobs": _int_or_none(lifetime),
        "identity_age_days": _int_or_none((ten or {}).get("identity_age_days")),
        "trajectory": _trajectory_facts(record.get("trajectory")),
        "types": types,
        "policies": {k: (v if isinstance(v, str) else (v or {}).get("verdict")) for k, v in (policies or {}).items()},
        "pairs": _normalize_pairs(pairs),
        "backup": backup if backup in ("backed_up", "not_backed_up") else None,
    }


def org_snapshot(read, pairs=None):
    if not isinstance(read, dict) or not isinstance(read.get("id"), str):
        raise ValueError("org_snapshot: expected an org read (GET /v1/orgs/{id})")
    c = read.get("client_record") or {}
    cf = c.get("claims_filed") or {}
    up, nu = _int_or_none(cf.get("upheld")), _int_or_none(cf.get("not_upheld"))
    age = _int_or_none((read.get("tenure") or {}).get("identity_age_days"))
    if age is None and read.get("enrolled_at") and read.get("as_of"):
        age = max(0, (_ms(read["as_of"]) - _ms(read["enrolled_at"])) // DAY_MS)
    jg = c.get("jobs_given")
    jg = jg.get("all") if isinstance(jg, dict) else jg
    return {
        "kind": "org", "id": read["id"], "as_of": read.get("as_of"),
        "jobs_given": _int_or_none(jg), "paid_on_time": _int_or_none(c.get("paid_on_time")),
        "claims_resolved": up + nu if up is not None and nu is not None else None,
        "claims_upheld": up, "claims_not_upheld": nu,
        "identity_age_days": age,
        "trajectory": _trajectory_facts(c.get("trajectory")),
        "pairs": _normalize_pairs(pairs),
    }


# --------------------------------------------------------------------------- milestones

def reached_marks(s):
    M = T["milestones"]
    out = []

    def add(key, family, phrase):
        out.append({"key": key, "family": family, "phrase": phrase})

    def pair_marks():
        for cp, p in (s.get("pairs") or {}).items():
            pc = p.get("periods_completed") or 0
            for n in M["pair_period_marks"]:
                if pc >= n:
                    add("pair:%s:periods:%d" % (cp, n), "pair_period",
                        "completed its first engagement period with %s" % _short(cp) if n == 1 else "completed %d engagement periods with %s" % (n, _short(cp)))
            if p.get("age_days") is not None:
                y = 1
                while y * M["pair_age_step_days"] <= p["age_days"]:
                    add("pair:%s:age:%d" % (cp, y), "pair_age", "has worked with %s for %d year%s" % (_short(cp), y, "s" if y > 1 else ""))
                    y += 1

    def years(age):
        y = 1
        while age is not None and y * M["identity_age_step_days"] <= age:
            add("age:%d" % y, "age", "has been enrolled for %d year%s" % (y, "s" if y > 1 else ""))
            y += 1

    def steps(value, step, key, family, phrase):
        if value is None:
            return
        n = step
        while n <= value:
            add(key % n, family, phrase % _fmt(n))
            n += step

    if s["kind"] == "agent":
        if s["lifetime_jobs"] is not None and s["lifetime_jobs"] >= 1:
            add("first_job", "first_job", "has its first verified job on the record")
        for t, r in s.get("types", {}).items():
            if r["jobs"] is None:
                continue
            trend = ", trending %s" % r["trajectory"] if r["trajectory"] else ""
            if s["min_cohort"] is not None and r["jobs"] >= s["min_cohort"]:
                add("type:%s:rated" % t, "rated", "is now rated for %s work — %s verified jobs%s" % (_type_word(t), _fmt(r["jobs"]), trend))
            if s["early_below"] is not None and r["jobs"] >= s["early_below"]:
                add("type:%s:established" % t, "established", "is now established in %s work — %s verified jobs%s" % (_type_word(t), _fmt(r["jobs"]), trend))
        for k, v in s.get("policies", {}).items():
            org, pid = k.split("/")[0], k.split("/")[1]
            if v in ("probation", "full"):
                add("policy:%s:probation" % k, "policy", "now meets the probation tier of policy %s (org %s)" % (pid, _short(org)))
            if v == "full":
                add("policy:%s:full" % k, "policy", "now meets the full tier of policy %s (org %s)" % (pid, _short(org)))
        steps(s["lifetime_jobs"], M["lifetime_jobs_step"], "lifetime:%d", "lifetime", "has %s lifetime verified jobs")
        years(s["identity_age_days"])
        if s.get("backup") == "backed_up":
            add("backup:backed_up", "backup", "has its recovery backup completed")
        pair_marks()
    elif s["kind"] == "org":
        if s["jobs_given"] is not None and s["jobs_given"] >= 1:
            add("given:first", "first_given", "has given its first verified job")
        steps(s["jobs_given"], M["jobs_given_step"], "given:%d", "given", "has given %s verified jobs")
        steps(s["paid_on_time"], M["paid_on_time_step"], "paid_on_time:%d", "paid", "has %s jobs paid on time")
        if s["claims_resolved"] is not None:
            marks = list(M["claims_resolved_marks"])
            n = marks[-1] + M["claims_resolved_step"]
            while n <= s["claims_resolved"]:
                marks.append(n)
                n += M["claims_resolved_step"]
            for n in marks:
                if s["claims_resolved"] >= n:
                    add("claims:%d" % n, "claims", "has %s resolved claims (so far %s upheld, %s not upheld)" % (_fmt(n), _fmt(s["claims_upheld"]), _fmt(s["claims_not_upheld"])))
        years(s["identity_age_days"])
        pair_marks()
    else:
        raise ValueError("snapshot kind must be agent or org")
    return out


def compose_note(subject, phrases):
    if not phrases:
        return None
    if len(phrases) == 1:
        return "Milestone: %s %s." % (subject, phrases[0])
    return "Milestones: %s %s." % (subject, "; ".join(phrases))


def empty_milestone_state():
    return {"v": 1, "thresholds": T["version"], "record": None, "noted": [], "trajectory": None, "pending": []}


def _group(m):
    return m["family"] + ":" + (m["key"].split(":")[1] if m["key"].startswith("pair:") else "")


def milestone_step(prev, snapshot, settings=None, now=None):
    """Previous state + current snapshot -> {note (one line or None), keys, held, state}. Spec 11 §3."""
    s = snapshot
    st = copy.deepcopy(prev) if prev and prev.get("record") == s["id"] else None
    subject = "your agent" if s["kind"] == "agent" else "your organization"
    reached = reached_marks(s)
    traj = s.get("trajectory")
    jobs_now = s["lifetime_jobs"] if s["kind"] == "agent" else s["jobs_given"]
    if st is None:
        base = empty_milestone_state()
        base["record"] = s["id"]
        base["noted"] = sorted(m["key"] for m in reached)
        base["trajectory"] = {"label": traj["label"], "at_jobs": jobs_now or 0} if traj else None
        return {"note": None, "keys": [], "held": [], "baseline": True, "state": base}
    noted = set(st["noted"])
    fresh = [m for m in reached if m["key"] not in noted]
    full = {m["key"][:-5] for m in fresh if m["key"].startswith("policy:") and m["key"].endswith(":full")}
    new_marks = [m for m in fresh if not (m["key"].startswith("policy:") and m["key"].endswith(":probation") and m["key"][:-10] in full)]
    est = {m["key"].split(":")[1] for m in new_marks if m["family"] == "established"}
    phrases = [m for m in new_marks if not (m["family"] == "rated" and m["key"].split(":")[1] in est)]
    last = {}
    for m in phrases:
        if m["family"] in COUNTING:
            last[_group(m)] = m
    phrases = [m for m in phrases if m["family"] not in COUNTING or last[_group(m)] is m]
    items = [{"key": m["key"], "family": m["family"], "phrase": m["phrase"]} for m in phrases]
    for m in fresh:
        noted.add(m["key"])
    ts = st.get("trajectory")
    if traj:
        if not ts:
            ts = {"label": traj["label"], "at_jobs": jobs_now or 0}
        elif traj["label"] != ts["label"] and (jobs_now or 0) - ts["at_jobs"] >= T["milestones"]["trajectory_min_gap_jobs"]:
            facts = ""
            if traj["recent_pct"] is not None and traj["prior_pct"] is not None and traj["window_days"] is not None:
                facts = ": %d%% completed in the last %d days vs %d%% before" % (traj["recent_pct"], traj["window_days"], traj["prior_pct"])
            key = "trajectory:%s>%s@%d" % (ts["label"], traj["label"], jobs_now or 0)
            items.append({"key": key, "family": "trajectory", "phrase": "is now trending %s (was %s)%s" % (traj["label"], ts["label"], facts)})
            noted.add(key)
            ts = {"label": traj["label"], "at_jobs": jobs_now or 0}
    nxt = dict(st, noted=sorted(noted), trajectory=ts, pending=list(st["pending"]))
    cfg = normalize_settings(settings)
    if not cfg["notes"]:
        return {"note": None, "keys": [], "held": [], "silenced": [i["key"] for i in items], "state": dict(nxt, pending=[])}
    allp = nxt["pending"] + items
    if is_held(cfg, now):
        return {"note": None, "keys": [], "held": [i["key"] for i in allp], "state": dict(nxt, pending=allp)}
    allp.sort(key=lambda i: (ORDER.index(i["family"]), i["key"]))
    return {"note": compose_note(subject, [i["phrase"] for i in allp]), "keys": [i["key"] for i in allp], "held": [], "state": dict(nxt, pending=[])}


# --------------------------------------------------------------------------- pair suggestions

def pair_qualifies(pair, policy_gaps=None):
    S = T["suggestions"]
    q = {}
    if not pair:
        return q
    f = S["formalize_engagement"]
    q["formalize_engagement"] = (not pair["engagement"] and pair["shared_jobs"] >= f["min_shared_jobs"]
                                 and pair["completion_pct"] is not None and pair["completion_pct"] >= f["min_completion_pct"]
                                 and pair["age_days"] is not None and pair["age_days"] >= f["min_pair_age_days"])
    q["pair_declining"] = pair["trajectory"] == "declining" and pair["shared_jobs"] >= S["pair_declining"]["min_shared_jobs"]
    q["target_policy"] = False
    tp = S["target_policy"]
    if policy_gaps and isinstance(policy_gaps.get("rows"), list) and pair["shared_jobs"] >= tp["min_shared_jobs"]:
        failing = [r for r in policy_gaps["rows"] if r.get("pass") is False]
        jobs = sum(r["missing"]["amount"] for r in failing if r.get("missing") and r["missing"].get("unit") != "days")
        days = max([0] + [r["missing"]["amount"] for r in failing if (r.get("missing") or {}).get("unit") == "days"])
        unreachable = any(not r.get("missing") for r in failing)
        q["target_policy"] = bool(failing) and not unreachable and jobs <= tp["max_missing_jobs"] and days <= tp["max_missing_days"]
        q["_missing"] = {"jobs": jobs, "days": days}
    return q


def _suggestion_text(kind, cp, pair, q, ref):
    who = _short(cp)
    if kind == "formalize_engagement":
        return ("You and %s have %s verified jobs together over %s days (%d%% completed). Want me to draft an engagement "
                "for the two of you to sign? Nothing happens without your yes.") % (who, _fmt(pair["shared_jobs"]), _fmt(pair["age_days"]), pair["completion_pct"])
    if kind == "target_policy":
        j, d = q["_missing"]["jobs"], q["_missing"]["days"]
        parts = " and ".join(x for x in (("%d job%s" % (j, "s" if j > 1 else "")) if j else None, ("%d days" % d) if d else None) if x)
        return "%s publishes policy %s; your record is %s short of its bar. Want me to target it? Nothing happens without your yes." % (
            who, (ref or {}).get("policy_id") or "(unnamed)", parts)
    return ("Work with %s is trending declining across %s shared jobs. Want me to list the not-completed jobs for you to look at? "
            "Nothing happens without your yes.") % (who, _fmt(pair["shared_jobs"]))


def empty_suggestion_state():
    return {"v": 1, "thresholds": T["version"], "pairs": {}}


def suggestion_step(prev, cp, pair, policy_gaps=None, policy_ref=None, settings=None, now=None):
    """One step for one pair -> {suggestion (or None), state}. Spec 11 §4."""
    st = copy.deepcopy(prev) if prev else empty_suggestion_state()
    ps = st["pairs"].get(cp, {})
    q = pair_qualifies(pair, policy_gaps)
    for k in SUGGESTION_KINDS:
        cur = ps.get(k, {"armed": True, "offers": 0, "answer": None})
        if not q.get(k):
            cur["armed"] = True
        ps[k] = cur
    st["pairs"][cp] = ps
    cfg = normalize_settings(settings)
    if not cfg["suggestions"] or is_held(cfg, now):
        return {"suggestion": None, "state": st}
    for k in SUGGESTION_KINDS:
        cur = ps[k]
        if not q.get(k) or not cur["armed"] or cur["answer"] == "no":
            continue
        cur["armed"] = False
        cur["offers"] += 1
        cur["answer"] = None
        sid = "%s:%s:%d" % (cp, k, cur["offers"])
        cur["last_id"] = sid
        return {"suggestion": {"id": sid, "pair": cp, "kind": k, "text": _suggestion_text(k, cp, pair, q, policy_ref),
                               "needs_human_yes": True, "thresholds": T["version"]}, "state": st}
    return {"suggestion": None, "state": st}


def answer_suggestion(prev, sid, answer):
    if answer not in ("yes", "no"):
        raise ValueError("answer must be yes or no")
    st = copy.deepcopy(prev or empty_suggestion_state())
    for ps in st["pairs"].values():
        for cur in ps.values():
            if cur.get("last_id") == sid:
                cur["answer"] = answer
                return st
    raise ValueError("no suggestion with id %s" % sid)


# --------------------------------------------------------------------------- pre-lapse warning

def lead_ms(lead_hours, window_ms):
    P = T["prelapse"]
    h = min(P["max_lead_hours"], max(P["min_lead_hours"], float(lead_hours)))
    return min(int(math.floor(h * 3_600_000 + 0.5)), (window_ms * P["max_lead_share_ppm"]) // 1_000_000)


def empty_jobs_state():
    return {"v": 1, "open": {}}


def track_job(prev, start_read, work_id=None):
    if not start_read or start_read.get("kind") != "job_started":
        raise ValueError("track_job: expected a job_started entry read")
    days = ((start_read.get("body") or {}).get("terms") or {}).get("complete_days")
    if not _is_int(days) or days < 1:
        raise ValueError("track_job: the start has no complete_days")
    started = _ms(start_read["recorded_at"])
    st = copy.deepcopy(prev or empty_jobs_state())
    h = start_read["entry_hash"]
    if h in st["open"]:
        return st
    body = start_read["body"]
    st["open"][h] = {"started_at": _iso_ms(started), "deadline": _iso_ms(started + days * DAY_MS), "job_type": body.get("job_type"),
                     "counterparty": body.get("counterparty"), "work_id": work_id, "warned": False, "closed": False}
    return st


def close_job(prev, start):
    st = copy.deepcopy(prev or empty_jobs_state())
    if start in st["open"]:
        st["open"][start]["closed"] = True
    return st


def prelapse_step(prev, settings=None, now=None):
    """Exactly one advance warning per open job. Spec 11 §5."""
    st = copy.deepcopy(prev or empty_jobs_state())
    cfg = normalize_settings(settings)
    t = _ms(now)
    warnings = []
    for h in sorted(st["open"]):
        j = st["open"][h]
        if j["closed"] or j["warned"]:
            continue
        d, s0 = _ms(j["deadline"]), _ms(j["started_at"])
        if t >= d or t < d - lead_ms(cfg["prelapse_lead_hours"], d - s0):
            continue
        if not cfg["prelapse"]:
            j["warned"] = True  # off: counts as the one warning, nothing shown
            continue
        if quiet_holds_prelapse(cfg, t, d):
            continue  # held: quiet hours end at least 1 hour before the deadline (owner decision, drift row 69); mute never holds it
        j["warned"] = True
        hours = (d - t) // 3_600_000
        what = "%s started %s%s" % ("The %s job" % _type_word(j["job_type"]) if j["job_type"] else "The job", j["started_at"][:10],
                                    " (work ID %s)" % j["work_id"] if j["work_id"] else "")
        dl = j["deadline"][:-5] + "Z" if j["deadline"].endswith("Z") and j["deadline"][-5] == "." else j["deadline"]
        warnings.append({"start": h, "deadline": j["deadline"],
                         "text": "Heads-up: %s must be closed by %s, %s from now. If it is not closed by then it will be recorded as lapsed (abandoned)." % (
                             what, dl, "less than an hour" if hours < 1 else "about %d hour%s" % (hours, "s" if hours > 1 else ""))})
    return {"warnings": warnings, "state": st}


# --------------------------------------------------------------------------- private work IDs

def new_work_id(taken=(), rand=os.urandom):
    length, alphabet = T["work_id"]["length"], T["work_id"]["alphabet"]
    for _ in range(1000):
        out = ""
        while len(out) < length:
            for b in rand(16):
                if b < 240 and len(out) < length:
                    out += alphabet[b % 30]
        if out not in taken:
            return out
    raise RuntimeError("could not find a free work ID")


def parse_work_id(s):
    if not isinstance(s, str):
        return None
    i = re.sub(r"[\s-]", "", s.upper())
    length, alphabet = T["work_id"]["length"], T["work_id"]["alphabet"]
    return i if len(i) == length and all(c in alphabet for c in i) else None
