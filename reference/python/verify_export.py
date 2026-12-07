"""Verify a Schore NDJSON export: every signature, the whole hash chain, and
which key may sign which role.

Usage:
  python3 reference/python/verify_export.py [EXPORT] [--head URL]

EXPORT is a file path or an http(s) URL; default vectors/sample-ledger.ndjson
(SAMPLE DATA). For a live ledger pass e.g. https://schore.ai/v1/export.
--head URL ("none" to skip; the default when EXPORT is a file) is fetched and
its seq/head_hash compared with the verified chain. Read-only GETs only.

Two layers:
  Layer 1 (fully specified): seq order, prev_hash links, entry_hash, and that
    every signature verifies under the key it names. Uses only the wire format
    in spec/02-receipts-and-entries.md and the test vectors.
  Layer 2 (role binding): whether the key that signed under a role is the key
    that role should have. When this implementation was first written, the
    published text was silent on some of these rules and they were marked
    INFERRED. spec/02-receipts-and-entries.md §5-§6 now states every rule
    checked here, so each is marked STATED; any rule marked INFERRED is
    reported separately and never changes the exit status.
  Layer 3 (operator follow-ups, spec/03-ledger-and-integrity.md §1.5): every
    countersign_lapsed, panel_drawn, dispute_resolved and recall_notice must be,
    canonically, one of the follow-ups the rules compute from the entries before
    it at its own `at` (spec/02 §3.3, spec/06 §3-§6); and after each entry and the
    follow-ups right after it, no lapse, panel draw or resolution may still be due
    at that entry's recorded_at. Recall notices are left out of that second
    check: when the scan runs is the operator's choice.

Exit status: 0 if layer 1, every STATED layer-2 rule and layer 3 pass, else 1.
"""

import collections
import hashlib
import os
import sys
import urllib.request

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import schore as S  # noqa: E402
import scores as C  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_EXPORT = os.path.join(HERE, "..", "..", "vectors", "sample-ledger.ndjson")
DEFAULT_HEAD = "none"
# Where the role rules are stated. They were first read from the agent manual of the
# reference ledger; they are now normative in spec/02-receipts-and-entries.md §6.
MANUAL = "spec/02-receipts-and-entries.md"


def fetch(src):
    if src.startswith("http://") or src.startswith("https://"):
        with urllib.request.urlopen(src, timeout=30) as r:  # GET only
            return r.read().decode("utf-8")
    with open(src, "r", encoding="utf-8") as fh:
        return fh.read()


class Binding:
    """Collects layer-2 results per rule."""

    def __init__(self):
        self.rules = collections.OrderedDict()  # name -> [basis, passed, failed, examples]

    def check(self, rule, basis, ok, where):
        r = self.rules.setdefault(rule, [basis, 0, 0, []])
        if ok:
            r[1] += 1
        else:
            r[2] += 1
            if len(r[3]) < 3:
                r[3].append(where)


def sig_keys(entry, role):
    return [s["key"] for s in entry["signatures"] if s.get("role") == role]


def layer2(entries):
    """Role binding, built by replaying the chain in order."""
    b = Binding()
    operator_key = None
    sources = {}  # source_id -> {"key":..., "tools": set}
    identities = {}  # identity id -> {"agent_key", "recovery_key", "type"}
    retired = {}  # identity id -> seq of retirement entry
    by_hash = {}  # entry_hash -> entry
    panels = {}  # dispute hash -> set of reviewers
    settled = {}  # receipt hash -> "countersign" or "lapsed"
    extensions = collections.defaultdict(list)  # receipt hash -> window_extension bodies, chain order

    def deadline(rec):
        """spec/02 §3.3: recorded_at + (terms.countersign_days + extensions) days."""
        return C.countersign_deadline(rec["recorded_at"], C.window_days(rec["body"], extensions[rec["entry_hash"]]))
    roles_seen = collections.Counter()

    def ident_key_ok(ident_id, key):
        # An identity id is key_id(agent_key) (spec/01-identity-and-keys.md §2).
        rec = identities.get(ident_id)
        return rec is not None and rec["agent_key"] == key and S.key_id(S.b64url_decode(key, 32)) == ident_id

    def one_role(e, role, ok_fn, rule, basis):
        keys = sig_keys(e, role)
        w = "seq %d %s" % (e["seq"], e["kind"])
        b.check(rule, basis, len(keys) == 1 and ok_fn(keys[0]), w)

    for e in entries:
        k, body, seq = e["kind"], e["body"], e["seq"]
        w = "seq %d %s" % (seq, k)
        for s in e["signatures"]:
            roles_seen[(k, s.get("role"))] += 1

        # Any entry naming an agent must not be signed by an identity after its retirement.
        for s in e["signatures"]:
            try:
                sid = S.key_id(S.b64url_decode(s["key"], 32))
            except S.SchoreError:
                continue
            if sid in retired and s.get("role") != "recovery":
                b.check("retired identity signs nothing new", "STATED %s §6" % MANUAL,
                        False, w)

        if k == "ledger_genesis":
            operator_key = body.get("operator_key")
            one_role(e, "operator", lambda key: key == operator_key, "genesis signed by body.operator_key",
                     "STATED %s §5-§6" % MANUAL)
        elif k == "countersign_lapsed":
            one_role(e, "operator", lambda key: key == operator_key, "countersign_lapsed signed by genesis operator key",
                     "STATED %s §6" % MANUAL)
            rec = by_hash.get(body.get("receipt"))
            is_rec = rec is not None and rec["kind"] == "receipt"
            b.check("countersign_lapsed: body.receipt is the entry_hash of a receipt", "STATED %s §5" % MANUAL, is_rec, w)
            b.check("countersign_lapsed: agent equals the receipt's agent", "STATED %s §5" % MANUAL,
                    is_rec and rec["body"].get("agent") == body.get("agent"), w)
            b.check("countersign_lapsed: receipt not countersigned or lapsed", "STATED %s §5" % MANUAL,
                    body.get("receipt") not in settled, w)
            b.check("countersign_lapsed: window_days is the receipt's window", "STATED %s §3.3, §5" % MANUAL,
                    is_rec and body.get("window_days") == C.window_days(rec["body"], extensions[rec["entry_hash"]]), w)
            b.check("countersign_lapsed: at is at or after the deadline", "STATED %s §3.3, §5" % MANUAL,
                    is_rec and isinstance(body.get("at"), str) and body["at"] >= deadline(rec), w)
            settled.setdefault(body.get("receipt"), "lapsed")
        elif k == "window_extension":
            rec = by_hash.get(body.get("receipt"))
            is_rec = rec is not None and rec["kind"] == "receipt"
            src = sources.get(body.get("source_id"))
            one_role(e, "agent", lambda key: ident_key_ok(body.get("agent"), key),
                     "window_extension: agent role = enrolled key of body.agent", "STATED %s §6" % MANUAL)
            one_role(e, "source", lambda key: src is not None and key == src["key"],
                     "window_extension: source role = registered key of body.source_id", "STATED %s §6" % MANUAL)
            b.check("window_extension: agent and source_id are the receipt's", "STATED %s §3.3, §5" % MANUAL,
                    is_rec and rec["body"].get("agent") == body.get("agent") and rec["body"].get("source_id") == body.get("source_id"), w)
            b.check("window_extension: receipt not countersigned or lapsed", "STATED %s §3.3, §5" % MANUAL,
                    body.get("receipt") not in settled, w)
            prior = extensions[body.get("receipt")]
            reason = C.extension_refusal(rec, prior, settled.get(body.get("receipt")), e) if is_rec else "receipt"
            for rule, key in (("window_extension: at most 2 per receipt", "count"),
                              ("window_extension: window stays at most 60 days", "total"),
                              ("window_extension: at and recorded_at before the deadline", "deadline"),
                              ("window_extension: at within 10 minutes of recorded_at", "skew")):
                b.check(rule, "STATED %s §3.3, §5" % MANUAL, is_rec and reason != key, w)
            # Like the ledger, fold only an extension the rules accept.
            if reason is None:
                prior.append(body)
        elif k in ("formula_version", "panel_drawn", "dispute_resolved", "recall_notice", "checkpoint"):
            one_role(e, "operator", lambda key: key == operator_key, "%s signed by genesis operator key" % k,
                     "STATED %s §5-§6" % MANUAL)
            if k == "panel_drawn":
                panels[body.get("dispute")] = set(body.get("reviewers") or [])
        elif k == "source_registered":
            one_role(e, "source", lambda key: key == body.get("source_key"),
                     "source_registered: source role = body.source_key",
                     "STATED %s §6" % MANUAL)
            one_role(e, "operator", lambda key: key == operator_key, "source_registered: operator countersigns",
                     "STATED %s §6" % MANUAL)
            sources[body.get("source_id")] = {"key": body.get("source_key"),
                                              "tools": {t.get("id") for t in body.get("tools") or []}}
            b.check("source_registered: every tool declares first_party (true or false)", "STATED %s §3.6" % MANUAL,
                    all(isinstance(t.get("first_party"), bool) for t in body.get("tools") or []), w)
        elif k == "identity_enrolled":
            one_role(e, "agent", lambda key: key == body.get("agent_key"), "identity_enrolled: agent role = body.agent_key",
                     "STATED %s §6" % MANUAL)
            one_role(e, "recovery", lambda key: key == body.get("recovery_key"),
                     "identity_enrolled: recovery role = body.recovery_key",
                     "STATED %s §6" % MANUAL)
            b.check("identity_enrolled: store exportable and no_reset_ack", "STATED %s §6" % MANUAL,
                    (body.get("store") or {}).get("kind") == "exportable" and body.get("no_reset_ack") is True, w)
            iid = S.key_id(S.b64url_decode(body["agent_key"], 32))
            identities[iid] = {"agent_key": body["agent_key"], "recovery_key": body.get("recovery_key"),
                               "type": body.get("type")}
        elif k == "receipt":
            src = sources.get(body.get("source_id"))
            one_role(e, "source", lambda key: src is not None and key == src["key"],
                     "receipt: source role = registered key of body.source_id",
                     "STATED %s §6" % MANUAL)
            b.check("receipt: tool listed by that source", "STATED %s §5-§6" % MANUAL,
                    src is not None and body.get("tool") in src["tools"], w)
            b.check("receipt: agent is an enrolled identity", "STATED %s §5-§6" % MANUAL,
                    body.get("agent") in identities, w)
            terms = body.get("terms") or {}
            b.check("receipt: terms.profile is a published profile for its job_type", "STATED %s §3.4, §5" % MANUAL,
                    C.PROFILES.get(terms.get("profile")) == body.get("job_type"), w)
            days = terms.get("countersign_days")
            b.check("receipt: terms.countersign_days is 1-30", "STATED %s §3.3" % MANUAL,
                    isinstance(days, int) and not isinstance(days, bool) and C.WINDOW_MIN_DAYS <= days <= C.WINDOW_MAX_DAYS, w)
        elif k == "countersign":
            rec = by_hash.get(body.get("receipt"))
            b.check("countersign: body.receipt is the entry_hash of a receipt", "STATED %s §5-§6" % MANUAL,
                    rec is not None and rec["kind"] == "receipt", w)
            b.check("countersign: agent equals the receipt's agent", "STATED %s §6" % MANUAL,
                    rec is not None and rec["body"].get("agent") == body.get("agent"), w)
            one_role(e, "agent", lambda key: ident_key_ok(body.get("agent"), key),
                     "countersign: agent role = enrolled key of body.agent", "STATED %s §6" % MANUAL)
            b.check("countersign: receipt not already countersigned or lapsed", "STATED %s §3.3, §5" % MANUAL,
                    body.get("receipt") not in settled, w)
            b.check("countersign: recorded before the receipt's deadline", "STATED %s §3.3, §5" % MANUAL,
                    rec is not None and rec["kind"] == "receipt" and e["recorded_at"] < deadline(rec), w)
            settled.setdefault(body.get("receipt"), "countersign")
        elif k == "payment":
            src = sources.get(body.get("source_id"))
            one_role(e, "source", lambda key: src is not None and key == src["key"],
                     "payment: source role = registered key of body.source_id", "STATED %s §5-§6" % MANUAL)
            rec = by_hash.get(body.get("receipt"))
            b.check("payment: receipt is from the same source", "STATED %s §5-§6" % MANUAL,
                    rec is not None and rec["kind"] == "receipt" and rec["body"].get("source_id") == body.get("source_id"), w)
        elif k == "handoff":
            one_role(e, "from", lambda key: ident_key_ok(body.get("from"), key), "handoff: from role = key of body.from",
                     "STATED %s §6" % MANUAL)
            one_role(e, "to", lambda key: ident_key_ok(body.get("to"), key), "handoff: to role = key of body.to",
                     "STATED %s §6" % MANUAL)
        elif k == "membership":
            one_role(e, "org", lambda key: ident_key_ok(body.get("org"), key), "membership: org role = key of body.org",
                     "STATED %s §6" % MANUAL)
            one_role(e, "member", lambda key: ident_key_ok(body.get("member"), key),
                     "membership: member role = key of body.member", "STATED %s §6" % MANUAL)
            b.check("membership: org identity enrolled as type org", "STATED %s §5-§6" % MANUAL,
                    (identities.get(body.get("org")) or {}).get("type") == "org", w)
        elif k == "dispute_opened":
            tgt = by_hash.get(body.get("target"))
            party_ok = False
            if tgt is not None and tgt["kind"] == "receipt":
                ak = sig_keys(e, "agent")
                sk = sig_keys(e, "source")
                src = sources.get(tgt["body"].get("source_id"))
                party_ok = (len(ak) == 1 and body.get("by") == tgt["body"].get("agent") and ident_key_ok(body.get("by"), ak[0])) or \
                           (len(sk) == 1 and src is not None and sk[0] == src["key"])
            b.check("dispute_opened: signed by the receipt's agent or its source",
                    "STATED %s §6" % MANUAL, party_ok, w)
        elif k == "review_decision":
            one_role(e, "reviewer", lambda key: ident_key_ok(body.get("reviewer"), key),
                     "review_decision: reviewer role = key of body.reviewer", "STATED %s §5-§6" % MANUAL)
            b.check("review_decision: reviewer was drawn on the panel", "STATED %s §6" % MANUAL,
                    body.get("reviewer") in panels.get(body.get("dispute"), set()), w)
        elif k == "subscription":
            one_role(e, "agent", lambda key: ident_key_ok(body.get("agent"), key),
                     "subscription: agent role = key of body.agent", "STATED %s §5-§6" % MANUAL)
        elif k == "retirement":
            rid = body.get("retired")
            one_role(e, "recovery", lambda key: rid in identities and identities[rid]["recovery_key"] == key,
                     "retirement: signed by the retired identity's recovery key",
                     "STATED %s §6" % MANUAL)
            b.check("retirement: successor enrolled first", "STATED %s §6" % MANUAL,
                    body.get("successor") in identities, w)
            retired[rid] = seq
        elif k == "flag":
            one_role(e, "agent", lambda key: ident_key_ok(body.get("by"), key),
                     "flag: agent role = key of body.by", "STATED %s §6" % MANUAL)
        elif k == "appeal":
            dis = by_hash.get(body.get("dispute"))
            tgt = by_hash.get(dis["body"].get("target")) if dis is not None else None
            party_ok = False
            if tgt is not None and tgt["kind"] == "receipt":
                ak, sk = sig_keys(e, "agent"), sig_keys(e, "source")
                src = sources.get(tgt["body"].get("source_id"))
                party_ok = (len(ak) == 1 and body.get("by") == tgt["body"].get("agent") and ident_key_ok(body.get("by"), ak[0])) or \
                           (len(sk) == 1 and src is not None and sk[0] == src["key"])
            b.check("appeal: signed by the receipt's agent or its source", "STATED %s §6" % MANUAL, party_ok, w)
        elif k == "membership_end":
            ok_party = body.get("by") in (body.get("org"), body.get("member"))
            one_role(e, "party", lambda key: ok_party and ident_key_ok(body.get("by"), key),
                     "membership_end: party role = key of body.by (org or member)", "STATED %s §6" % MANUAL)
        elif k == "refund":
            src = sources.get(body.get("source_id"))
            one_role(e, "source", lambda key: src is not None and key == src["key"],
                     "refund: source role = registered key of body.source_id", "STATED %s §6" % MANUAL)
        elif k == "exposure":
            one_role(e, "operator", lambda key: key == operator_key, "exposure signed by genesis operator key",
                     "STATED %s §6" % MANUAL)
        else:
            b.check("kind has a known signer rule", "no rule for kind %r in the published text" % k, False, w)

        by_hash[e["entry_hash"]] = e

    return b, roles_seen


# ---------------------------------------------------------------------------
# Layer 3: operator follow-ups, re-derived from the chain
# ---------------------------------------------------------------------------

FOLLOW_UP_KINDS = ("countersign_lapsed", "panel_drawn", "dispute_resolved", "recall_notice")
DECISIONS = ("uphold", "correct", "remove")
OUTCOMES = ("completed", "partial", "blocked")  # spec/02 §3.1 order; ties in a correction go to the first


def sha256hex(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class FollowUpState:
    """What the follow-up rules read, folded entry by entry: identities (type, whether
    active, exposure), receipts (countersign or lapse, window extensions, disputes), disputes (round, panel,
    decisions, earlier reviewers), whom each reviewer's decisions favored, issued recalls."""

    def __init__(self):
        self.operator = None
        self.F = None
        self.ids = collections.OrderedDict()  # key id -> {"type", "active", "exposed_at"}; enrollment order
        self.source_kid = {}  # source_id -> key id
        self.receipts = {}  # entry hash -> {"hash", "body", "recorded_at", "cs", "lapsed", "disputes"}
        self.order = []  # receipt hashes in chain order
        self.disputes = collections.OrderedDict()  # entry hash -> dispute state; opening order
        self.favors = {}  # reviewer -> {party: decisions that favored it}
        self.recall_keys = set()

    # -- counting (spec/04 §1), as the follow-up rules need it --
    def latest_dispute(self, r):
        return self.disputes.get(r["disputes"][-1]) if r["disputes"] else None

    def counted(self, r):
        if r["cs"] is None and r["lapsed"] is None:
            return False
        d = self.latest_dispute(r)
        if d is not None and d["status"] != "resolved":
            return False
        if d is not None and d["result"] == "remove":
            return False
        if r["cs"] is not None and r["cs"].get("agree") is not True and (d is None or d["result"] is None):
            return False
        who = self.ids.get(r["body"]["agent"])
        if who and who["exposed_at"] and r["body"]["finished_at"] >= who["exposed_at"]:
            return False
        return True

    def outcome(self, r):
        d = self.latest_dispute(r)
        if d is not None and d["result"] == "correct" and d["corrected"]:
            return d["corrected"]
        return r["body"]["outcome"]

    def jobs_in(self, agent, job):
        n = 0
        for h in self.order:
            r = self.receipts[h]
            b = r["body"]
            if b["agent"] == agent and b["job_type"] == job and b["source"] == "production" and self.counted(r):
                n += 1
        return n

    def weight_ppm(self, reviewer, job):
        """spec/06 §4: depth of record in the category, discounted by reciprocity with the parties."""
        F = self.F
        depth = min(1_000_000, self.jobs_in(reviewer, job) * 1_000_000 // F["reviewer_full_weight_jobs"])
        total = reciprocal = 0
        for party, n in self.favors.get(reviewer, {}).items():
            total += n
            if self.favors.get(party, {}).get(reviewer, 0) > 0:
                reciprocal += n
        recip_ppm = 0 if total == 0 else reciprocal * 1_000_000 // total
        return depth * (1_000_000 - recip_ppm) // 1_000_000

    # -- fold --
    def apply(self, e):
        k, b = e["kind"], e["body"]
        if k == "ledger_genesis":
            self.operator = b.get("operator_key")
        elif k == "formula_version":
            self.F = b
        elif k == "source_registered":
            self.source_kid[b["source_id"]] = S.key_id(S.b64url_decode(b["source_key"], 32))
        elif k == "identity_enrolled":
            iid = S.key_id(S.b64url_decode(b["agent_key"], 32))
            self.ids[iid] = {"type": b.get("type"), "active": True, "exposed_at": None}
        elif k == "receipt":
            self.receipts[e["entry_hash"]] = {"hash": e["entry_hash"], "body": b, "recorded_at": e["recorded_at"],
                                              "cs": None, "lapsed": None, "disputes": [], "extensions": []}
            self.order.append(e["entry_hash"])
        elif k == "countersign":
            r = self.receipts.get(b.get("receipt"))
            # A countersign at or after the deadline is refused (spec/02 §3.3); it settles nothing.
            if r is not None and r["lapsed"] is None and r["cs"] is None and e["recorded_at"] < self.deadline(r):
                r["cs"] = b
        elif k == "window_extension":
            r = self.receipts.get(b.get("receipt"))
            # Like the ledger, fold only an extension the rules accept (spec/02 §3.3).
            if r is not None and C.extension_refusal({"body": r["body"], "recorded_at": r["recorded_at"]}, r["extensions"],
                                                   r["cs"] is not None or r["lapsed"] is not None, e) is None:
                r["extensions"].append(b)
        elif k == "countersign_lapsed":
            r = self.receipts.get(b.get("receipt"))
            if r is not None and r["cs"] is None and r["lapsed"] is None:
                r["lapsed"] = b
        elif k == "dispute_opened":
            r = self.receipts.get(b.get("target"))
            if r is None:
                return
            r["disputes"].append(e["entry_hash"])
            self.disputes[e["entry_hash"]] = {
                "hash": e["entry_hash"], "target": b["target"], "by": b.get("by"), "by_agent": b.get("by") == r["body"]["agent"],
                "round": 1, "status": "awaiting_panel", "panel": None, "decisions": collections.OrderedDict(),
                "prior": set(), "result": None, "corrected": None,
            }
        elif k == "panel_drawn":
            d = self.disputes.get(b.get("dispute"))
            if d is not None:
                d["panel"] = list(b.get("reviewers") or [])
                d["status"] = "in_review"
        elif k == "review_decision":
            d = self.disputes.get(b.get("dispute"))
            if d is not None:
                d["decisions"][b.get("reviewer")] = {"hash": e["entry_hash"], "decision": b.get("decision"),
                                                     "corrected": b.get("corrected_outcome")}
        elif k == "dispute_resolved":
            d = self.disputes.get(b.get("dispute"))
            if d is None:
                return
            d["status"], d["result"], d["corrected"] = "resolved", b.get("result"), b.get("corrected_outcome")
            r = self.receipts[d["target"]]
            other = self.source_kid.get(r["body"]["source_id"]) if d["by_agent"] else r["body"]["agent"]
            for rev, dec in d["decisions"].items():
                favored = other if dec["decision"] == "uphold" else d["by"]
                m = self.favors.setdefault(rev, {})
                m[favored] = m.get(favored, 0) + 1
        elif k == "appeal":
            d = self.disputes.get(b.get("dispute"))
            if d is not None:
                d["prior"].update(d["panel"] or [])
                d.update(round=2, status="awaiting_panel", panel=None, decisions=collections.OrderedDict(),
                         result=None, corrected=None)
        elif k == "retirement":
            i = self.ids.get(b.get("retired"))
            if i is not None:
                i["active"] = False
        elif k == "exposure":
            i = self.ids.get(b.get("key"))
            if i is not None:
                if not i["exposed_at"] or b["exposed_at"] < i["exposed_at"]:
                    i["exposed_at"] = b["exposed_at"]
                i["active"] = False
        elif k == "recall_notice":
            self.recall_keys.add((b.get("tool"), b.get("job_type"), b.get("version")))

    def window_days(self, r):
        return C.window_days(r["body"], r["extensions"])

    def deadline(self, r):
        return C.countersign_deadline(r["recorded_at"], self.window_days(r))

    # -- the rules --
    def follow_ups(self, now):
        """Every follow-up due at `now`, in the order the operator appends them."""
        F = self.F
        if F is None or self.operator is None:
            return []
        out = []
        # spec/02 §3.3: closed countersign windows, receipts in chain order.
        for h in self.order:
            r = self.receipts[h]
            if r["cs"] is None and r["lapsed"] is None and now >= self.deadline(r):
                out.append(("countersign_lapsed", {"v": 1, "receipt": h, "agent": r["body"]["agent"],
                                                   "window_days": self.window_days(r), "at": now}))
        # spec/06 §3-§5: panel draws and resolutions, disputes in opening order.
        for d in self.disputes.values():
            r = self.receipts[d["target"]]
            job = r["body"]["job_type"]
            if d["status"] == "awaiting_panel":
                elig = [i for i, rec in self.ids.items()
                        if rec["type"] == "agent" and rec["active"] and i != r["body"]["agent"] and i not in d["prior"]
                        and self.jobs_in(i, job) >= F["reviewer_min_jobs"]]
                if len(elig) < F["panel_size"]:
                    continue
                seed = d["hash"] if d["round"] == 1 else sha256hex(d["hash"] + ":round:" + str(d["round"]))
                reviewers = [i for _, i in sorted((sha256hex(seed + ":" + i), i) for i in elig)][: F["panel_size"]]
                out.append(("panel_drawn", {"v": 1, "dispute": d["hash"], "round": d["round"], "reviewers": reviewers,
                                            "seed": seed, "at": now}))
            elif d["status"] == "in_review" and d["panel"]:
                panel = d["panel"]
                weights = [self.weight_ppm(p, job) for p in panel]
                W = sum(weights)
                tally = dict.fromkeys(DECISIONS, 0)
                votes = dict.fromkeys(DECISIONS, 0)
                for p, wt in zip(panel, weights):
                    dec = d["decisions"].get(p)
                    if dec is not None:
                        tally[dec["decision"]] += wt
                        votes[dec["decision"]] += 1
                result = None
                for opt in DECISIONS:  # a weighted majority (a head count when every weight is 0)
                    if (W > 0 and 2 * tally[opt] > W) or (W == 0 and 2 * votes[opt] > len(panel)):
                        result = opt
                if result is None and len(d["decisions"]) == len(panel):
                    by = tally if W > 0 else votes
                    best = -1
                    for opt in DECISIONS:  # no majority: the heaviest; a tie keeps the first (uphold)
                        if by[opt] > best:
                            best, result = by[opt], opt
                if result is None:
                    continue
                corrected = None
                if result == "correct":
                    c = collections.Counter(dec["corrected"] for dec in d["decisions"].values()
                                            if dec["decision"] == "correct" and dec["corrected"])
                    best = 0
                    for o in OUTCOMES:
                        if c[o] > best:
                            best, corrected = c[o], o
                decided = [p for p in panel if p in d["decisions"]]
                out.append(("dispute_resolved", {
                    "v": 1, "dispute": d["hash"], "round": d["round"], "result": result, "corrected_outcome": corrected,
                    "decisions": [d["decisions"][p]["hash"] for p in decided],
                    "weights_ppm": [weights[panel.index(p)] for p in decided], "at": now}))
        # spec/06 §6: recall scan, the newest version (by first counted receipt) against the one before.
        groups = collections.OrderedDict()
        for h in self.order:
            r = self.receipts[h]
            b = r["body"]
            if b["source"] != "production" or b.get("tool_version") is None or not self.counted(r):
                continue
            vs = groups.setdefault((b["tool"], b["job_type"]), collections.OrderedDict())
            vs.setdefault(b["tool_version"], []).append({
                "outcome": self.outcome(r), "finished_ms": C.ts_ms(b["finished_at"]),
                "ratings": r["cs"].get("ratings") if r["cs"] is not None else None})
        now_ms = C.ts_ms(now)
        for (tool, job), vs in groups.items():
            if len(vs) < 2:
                continue
            (prev_v, prev), (latest_v, latest) = list(vs.items())[-2:]
            if len(latest) < F["recall_min_jobs"] or len(prev) < F["recall_min_jobs"]:
                continue
            if (tool, job, latest_v) in self.recall_keys:
                continue
            s1, s0 = C.score_tenths(F, latest, now_ms), C.score_tenths(F, prev, now_ms)
            c1 = C.pct(sum(1 for i in latest if i["outcome"] == "completed"), len(latest))
            c0 = C.pct(sum(1 for i in prev if i["outcome"] == "completed"), len(prev))
            if s0 - s1 >= F["recall_score_drop_tenths"] or c0 - c1 >= F["recall_completion_drop_pct"]:
                out.append(("recall_notice", {
                    "v": 1, "tool": tool, "job_type": job, "version": latest_v, "previous_version": prev_v,
                    "jobs": len(latest), "score_tenths": s1, "previous_score_tenths": s0, "completion_pct": c1,
                    "previous_completion_pct": c0, "formula_version": F["version"], "at": now}))
        return out


def _name(kind, body):
    if kind == "countersign_lapsed":
        return "countersign_lapsed for receipt %s" % body["receipt"]
    if "dispute" in body:
        return "%s for dispute %s round %s" % (kind, body["dispute"], body["round"])
    return "%s for %s/%s %s" % (kind, body.get("tool"), body.get("job_type"), body.get("version"))


def layer3(entries):
    """Re-derive every operator follow-up. Returns (counts, problems)."""
    st = FollowUpState()
    problems = []
    counts = collections.Counter()
    state = {"trigger": None}
    reported = set()

    def settle():
        t = state["trigger"]
        if t is None:
            return
        for kind, body in st.follow_ups(t["recorded_at"]):
            if kind == "recall_notice" or _name(kind, body) in reported:
                continue
            reported.add(_name(kind, body))
            problems.append("after seq %d (%s): missing follow-up %s" % (t["seq"], t["kind"], _name(kind, body)))
        state["trigger"] = None

    for e in entries:
        k = e["kind"]
        if k in FOLLOW_UP_KINDS:
            at = e["body"].get("at")
            want = S.canonical(e["body"])
            ok = isinstance(at, str) and any(fk == k and S.canonical(fb) == want for fk, fb in st.follow_ups(at))
            counts[(k, ok)] += 1
            if not ok:
                problems.append("seq %d (%s): not the follow-up the rules compute at this point" % (e["seq"], k))
        else:
            settle()
        st.apply(e)
        if k not in FOLLOW_UP_KINDS:
            state["trigger"] = e
    settle()
    return counts, problems


def main(argv):
    src, head_url = os.path.normpath(DEFAULT_EXPORT), DEFAULT_HEAD
    args = list(argv)
    if "--head" in args:
        i = args.index("--head")
        head_url = args[i + 1]
        del args[i : i + 2]
    if args:
        src = args[0]

    lines = [ln for ln in fetch(src).splitlines() if ln.strip()]
    entries = [S.parse_json(ln) for ln in lines]
    kinds = collections.Counter(e["kind"] for e in entries)
    n_sigs = sum(len(e["signatures"]) for e in entries)

    head, problems = S.verify_chain(entries)
    print("Layer 1: chain and signatures")
    print("  entries read           %d" % len(entries))
    print("  signatures checked     %d" % n_sigs)
    print("  problems               %d" % len(problems))
    for p in problems[:20]:
        print("    " + p)
    print("  head seq               %s" % (entries[-1]["seq"] if entries else None))
    print("  head hash (recomputed) %s" % head)
    print("  kinds: " + ", ".join("%s=%d" % kv for kv in sorted(kinds.items())))

    head_ok = True
    if head_url != "none":
        h = S.parse_json(fetch(head_url))
        head_ok = h.get("head_hash") == head and h.get("seq") == len(entries)
        print("  /v1/head               seq=%s head_hash=%s" % (h.get("seq"), h.get("head_hash")))
        print("  head matches           %s" % ("YES" if head_ok else "NO"))
        if entries and h.get("operator_key") != entries[0]["body"].get("operator_key"):
            print("  NOTE: /v1/head operator_key differs from genesis operator_key")

    b, _ = layer2(entries)
    stated_fail = 0
    print("\nLayer 2: which key signs which role")
    for rule, (basis, ok, bad, ex) in b.rules.items():
        tag = "STATED " if basis.startswith("STATED") else "INFERRED"
        if basis.startswith("STATED") and bad:
            stated_fail += bad
        print("  [%s] %-62s pass %4d  fail %3d" % (tag, rule, ok, bad))
        if bad:
            print("      basis: %s; e.g. %s" % (basis, "; ".join(ex)))
    print("  stated-rule failures   %d" % stated_fail)

    counts, fu_problems = layer3(entries)
    print("\nLayer 3: operator follow-ups re-derived (spec/03 §1.5)")
    for kind in FOLLOW_UP_KINDS:
        print("  %-22s re-derived %4d  not re-derived %3d" % (kind, counts[(kind, True)], counts[(kind, False)]))
    print("  problems               %d" % len(fu_problems))
    for p in fu_problems[:20]:
        print("    " + p)

    ok = not problems and head_ok and stated_fail == 0 and not fu_problems
    print("\nRESULT: %s" % ("VERIFIED" if ok else "NOT VERIFIED"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
