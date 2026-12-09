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
  Spot-audit follow-up (DRAFT, spec/12 §4 item 5): spot_audit_request (a
    follow-up, re-derived in layer 3: every drawn receipt gets one) and
    spot_audit_result (operator-signed; the public draw at the probation rate
    inside any probation period, a failed audit restarting one; one request per
    receipt; the answer window); one dispute per failed audit (by the audited
    source) and one appeal (by the source or the operator).
  Reputation layer (spec/02 §9, spec/06 §2): job_started, receipt v2,
    job_lapsed (a follow-up, re-derived like countersign_lapsed), acceptance_policy
    and lapse disputes. Rules that also touch v1 kinds (handoff, dispute claims) are
    checked only on an export that uses the reputation layer, so the report on a
    v1 export is unchanged.

Exit status: 0 if layer 1, every STATED layer-2 rule and layer 3 pass, else 1.
"""

import collections
import hashlib
import os
import re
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
# Rules of the reputation layer (spec/02 §9, spec/04, spec/06 §2) count like STATED rules
# (they change the exit status).
KEYID_RE = re.compile(r"^sc1[a-z2-7]{26}$")
CP_RE = re.compile(r"^cp_[a-z2-7]{26}$")
V2_KINDS = ("job_started", "job_lapsed", "acceptance_policy")
# Kinds that exist only with version 3 receipts and job starts (spec/02 §3.7-§3.8, §9.5-§9.7; spec/06 §7).
V3_KINDS = ("claim_filed", "claim_panel_drawn", "claim_resolved", "claim_expired", "dispute_expired", "engagement",
            "engagement_state", "period_summary")
AGENT_CLAIMS = ("agent_failed", "not_delivered")  # filed by a verified hirer against the worker (spec/06 §7 item 2)
RELATION_TYPES = {"org_hires_org": ("org", "org"), "org_hires_agent": ("org", "agent"),
                  "org_assigns_member": ("org", "agent"), "agent_hires_agent": ("agent", "agent")}
REVIEW_DEADLINE_DAYS = 30  # claims, and disputes on attested receipts, close unresolved after this (spec/06 §7)


def uses_v3(entries):
    """True when an export carries a job_started v2, a receipt v3 or a version 3 kind. Only then are the version 3
    rules checked, so the report on a version 1 or 2 export is unchanged."""
    return any(e["kind"] in V3_KINDS or (e["kind"] == "job_started" and e["body"].get("v") == 2)
               or (e["kind"] == "receipt" and e["body"].get("v") == 3) for e in entries)


def plus_days(t, days):
    return C.iso(C.ts_ms(t) + days * C.DAY_MS)


def chain_problem(body, source_key, identities, active):
    """None if a receipt v3's chain of work (spec/02 §3.8) is well formed and every link signature verifies, else
    the first problem, in the JS core's order (chainError)."""
    c = body.get("chain")
    if c is None:
        return None
    links = c.get("links") or []
    if not 1 <= len(links) <= 16:
        return "a chain has 1 to 16 links"
    if links[0].get("hirer") != c.get("originator"):
        return "the first link's hirer must be the originator"
    for k, l in enumerate(links):
        if l.get("hirer") == l.get("hired"):
            return "link %d: hirer and hired must differ" % k
        if k + 1 < len(links) and l.get("hired") != links[k + 1].get("hirer"):
            return "link %d: its hired party must be the next link's hirer" % k
    if links[-1].get("hired") != body.get("agent"):
        return "the last link's hired party must be the worker"
    seq = [links[0].get("hirer")] + [l.get("hired") for l in links]
    if len(set(seq)) != len(seq):
        return "every party must be different; a chain may not loop back"
    if c.get("responsible") != links[0].get("hired"):
        return "responsible must be the first link's hired party"
    for k, l in enumerate(links):
        types = RELATION_TYPES.get(l.get("relation"))
        if types is None:
            return "link %d: unknown relation" % k
        hi, di = identities.get(l.get("hirer")), identities.get(l.get("hired"))
        if hi is not None and hi.get("type") != types[0]:
            return "link %d: %s needs an %s hirer" % (k, l["relation"], types[0])
        if di is not None and di.get("type") != types[1]:
            return "link %d: %s needs an %s as the hired party" % (k, l["relation"], types[1])
        msg = S.canonical({"t": "schore/chain-link/v1", "receipt_id": body.get("receipt_id"),
                           "source_id": body.get("source_id"), "job_type": body.get("job_type"), "index": k,
                           "hirer": l.get("hirer"), "hired": l.get("hired"), "relation": l.get("relation")}).encode("utf-8")

        def sig_ok(sig, key):
            try:
                return sig.get("key") == key and S.ed25519_verify(S.b64url_decode(key, 32), msg, S.b64url_decode(sig.get("sig"), 64))
            except (S.SchoreError, AttributeError, TypeError):
                return False
        hs, ss = l.get("hirer_sig"), l.get("source_sig")
        if hs is not None and (hi is None or not sig_ok(hs, hi["agent_key"])):
            return "link %d: hirer_sig does not verify with the hirer's enrolled key" % k
        if ss is not None and not sig_ok(ss, source_key):
            return "link %d: source_sig does not verify with the receipt's source key" % k
        if l.get("verified") is True and (hi is None or not active(l.get("hirer")) or hs is None or ss is None):
            return "link %d: marked verified without an active hirer and both signatures" % k
    return None


def verified_hirers(body):
    """The hirers of a receipt v3's verified chain links (spec/02 §3.8 item 5): the parties with standing."""
    c = body.get("chain") if body.get("v") == 3 else None
    return {l.get("hirer") for l in ((c or {}).get("links") or []) if l.get("verified") is True}


def uses_reputation_layer(entries):
    """True when an export carries any reputation-layer entry or a formula or receipt of version 2 or later."""
    def v2up(b):
        v = b.get("v")
        return isinstance(v, int) and not isinstance(v, bool) and v >= 2
    return any(e["kind"] in V2_KINDS or (e["kind"] in ("formula_version", "receipt") and v2up(e["body"]))
               for e in entries)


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
        return bool(ok)


def sig_keys(entry, role):
    return [s["key"] for s in entry["signatures"] if s.get("role") == role]


def layer2(entries):
    """Role binding, built by replaying the chain in order."""
    b = Binding()
    operator_key = None
    sources = {}  # source_id -> {"key":..., "tools": set}
    identities = {}  # identity id -> {"agent_key", "recovery_key", "type"}
    retired = {}  # identity id -> seq of retirement entry
    successors = set()  # identity ids already named as a successor
    by_hash = {}  # entry_hash -> entry
    panels = {}  # dispute hash -> set of reviewers
    settled = {}  # receipt hash -> "countersign" or "lapsed"
    extensions = collections.defaultdict(list)  # receipt hash -> window_extension bodies, chain order
    v2 = uses_reputation_layer(entries)
    exposed = set()  # key ids named by an exposure entry
    starts = {}  # start hash -> {"body", "recorded_at", "receipt", "lapse"}
    start_keys = set()  # "s:<source_id>:<start_id>"
    policy_versions = {}  # (org, policy_id) -> latest version
    lapse_hashes = {}  # job_lapsed hash -> start hash
    formula_v = None  # body "v" of the current formula_version entry
    audits = {}  # spot_audit_request hash -> {"recorded_at", "answer_days", "source_id", "receipt", "result"}
    audit_results = {}  # spot_audit_result hash -> request hash
    audited = set()  # receipt hashes with a request
    resolved_disputes, appealed_disputes = set(), set()  # disputes resolved at least once; disputes appealed
    audit_disputes = {}  # dispute hash on a spot audit -> {"request": request hash, "open": bool}
    # Dispute state and targets so far, as the scorer reads them, to judge each request's draw rate as the
    # ledger judged it when the request was recorded (spec/12 §4 item 5.6: a failed audit restarts probation).
    ds_now, dt_now = {}, collections.defaultdict(list)
    sa_views = collections.OrderedDict()  # request hash -> the scorer's audit shape (C.audit_failed_at)
    v3 = uses_v3(entries)
    # Disputes on receipts and lapses: round, open, expired, and when the current round began (spec/06 §7.1).
    dstate = {}  # dispute hash -> {"target", "round", "open", "expired", "round_at"}
    claims = collections.OrderedDict()  # claim hash -> {"target", "by", "at", "panel", "closed"} (spec/06 §7)
    engagements = {}  # engagement hash -> {"parties", "ended", "periods"} (spec/02 §9.6)

    def deadline(rec):
        """spec/02 §3.3: recorded_at + (terms.countersign_days + extensions) days."""
        return C.countersign_deadline(rec["recorded_at"], C.window_days(rec["body"], extensions[rec["entry_hash"]]))
    roles_seen = collections.Counter()

    def ident_key_ok(ident_id, key):
        # An identity id is key_id(agent_key) (spec/01-identity-and-keys.md §2).
        rec = identities.get(ident_id)
        return rec is not None and rec["agent_key"] == key and S.key_id(S.b64url_decode(key, 32)) == ident_id

    def active(ident_id):
        return ident_id in identities and ident_id not in retired and ident_id not in exposed

    def target_parties(h):
        """spec/06 §2: a dispute target's {agent, source_id, job_type}: a receipt or a job_lapsed."""
        # spec/12 §4 item 5: a failed spot audit, by its result, or by its request when it has no result.
        ah = audit_results.get(h) or (h if h in audits and audits[h]["result"] is None else None)
        if ah is not None:
            rb = by_hash[audits[ah]["receipt"]]["body"]
            return {"agent": rb.get("agent"), "source_id": audits[ah]["source_id"], "job_type": rb.get("job_type"),
                    "kind": "audit", "audit": audits[ah], "request": ah}
        t = by_hash.get(h)
        if t is not None and t["kind"] == "receipt":
            return {"agent": t["body"].get("agent"), "source_id": t["body"].get("source_id"),
                    "job_type": t["body"].get("job_type"), "kind": "receipt"}
        if t is not None and t["kind"] == "job_lapsed" and h in lapse_hashes:
            sb = starts[lapse_hashes[h]]["body"]
            return {"agent": sb.get("agent"), "source_id": sb.get("source_id"), "job_type": sb.get("job_type"),
                    "kind": "job_lapsed"}
        return None

    def party_signed(e, parties):
        if parties is None:
            return False
        ak, sk = sig_keys(e, "agent"), sig_keys(e, "source")
        src = sources.get(parties["source_id"])
        return (len(ak) == 1 and e["body"].get("by") == parties["agent"] and ident_key_ok(e["body"].get("by"), ak[0])) or \
               (len(sk) == 1 and src is not None and sk[0] == src["key"])

    def attester_signed(e, target):
        """On an attested receipt the hirer who attested it is a party too (spec/02 §6, spec/06 §7.1): signed
        `attester` by its active working key, when body.by names it."""
        t = by_hash.get(target)
        att = C.attester_of(t["body"]) if t is not None and t["kind"] == "receipt" else None
        ak = sig_keys(e, "attester")
        return att is not None and e["body"].get("by") == att and len(ak) == 1 and ident_key_ok(att, ak[0]) and active(att)

    def pair_jobs_in(e, g, fr, to):
        """spec/02 §9.7: the entry hashes (receipt, or job_lapsed) of the counted production jobs, recorded before e,
        between both parties of engagement g (each the worker, an identity counterparty of the start, or the hirer of
        a verified chain link) of its job types whose outcome time is in [fr, to). None if the prefix does not verify."""
        prefix = entries[:next(i for i, x in enumerate(entries) if x is e)]
        try:
            R = C.Reputation(C.Ledger(prefix))
        except S.SchoreError:
            return None
        out = []
        for j in R.jobs():
            if j["state"] != "terminal" or not j["production"] or j["job_type"] not in g["job_types"] \
                    or j["at"] is None or not (fr <= j["at"] < to):
                continue
            on = {j["agent"]}
            if j["receipt"] is not None:
                on |= verified_hirers(R.L.by_hash[j["receipt"]]["body"])
            if isinstance(j["counterparty"], str) and j["counterparty"].startswith("sc1"):
                on.add(j["counterparty"])
            if all(p in on for p in g["parties"]):
                out.append(j["receipt"] if j["receipt"] is not None else j["lapse"]["hash"])
        return out

    def one_role(e, role, ok_fn, rule, basis):
        keys = sig_keys(e, role)
        w = "seq %d %s" % (e["seq"], e["kind"])
        b.check(rule, basis, len(keys) == 1 and ok_fn(keys[0]), w)

    for e in entries:
        k, body, seq = e["kind"], e["body"], e["seq"]
        w = "seq %d %s" % (seq, k)
        for s in e["signatures"]:
            roles_seen[(k, s.get("role"))] += 1
        if k == "dispute_opened":
            dt_now[body.get("target")].append(e)
            ds_now[e["entry_hash"]] = None
        elif k == "dispute_resolved":
            ds_now[body.get("dispute")] = body  # an appeal leaves it standing until round 2 decides
            resolved_disputes.add(body.get("dispute"))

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
            if k == "formula_version":
                if v2:
                    b.check("formula_version: body version cannot step back (no v:1 after v >= 2)", "STATED spec/02 §5",
                            not (isinstance(formula_v, int) and formula_v >= 2 and body.get("v") == 1), w)
                if not (isinstance(formula_v, int) and formula_v >= 2 and body.get("v") == 1):
                    formula_v = body.get("v")
            if k == "panel_drawn":
                panels[body.get("dispute")] = set(body.get("reviewers") or [])
            if k == "dispute_resolved" and body.get("dispute") in audit_disputes:
                audit_disputes[body["dispute"]]["open"] = False
            dd = dstate.get(body.get("dispute"))
            if v3 and k == "dispute_resolved" and dd is not None and dd["expires"]:
                b.check("dispute_resolved: on an attested receipt, before the round's 30-day deadline", "STATED spec/06 §7.1",
                        isinstance(body.get("at"), str) and body["at"] < plus_days(dd["round_at"], REVIEW_DEADLINE_DAYS), w)
        elif k == "source_registered":
            one_role(e, "source", lambda key: key == body.get("source_key"),
                     "source_registered: source role = body.source_key",
                     "STATED %s §6" % MANUAL)
            one_role(e, "operator", lambda key: key == operator_key, "source_registered: operator countersigns",
                     "STATED %s §6" % MANUAL)
            # spec/02 §5.1 item 3: one self-serve source per proven domain; a tool id registered to a self-serve
            # source is reported by that source alone from then on. A self-serve source may list a tool id that
            # operator-path sources already report on (owner decision 2026-12-08, drift row 104).
            # As in the core, a source_id and a source key are registered once (found in review, 2026-12-08: without
            # these a duplicate source_id overwrote an earlier source and erased its tool ownership), and a refused
            # registration is not recorded.
            q = body.get("qualification") if body.get("v") == 2 else None
            try:
                kid = S.key_id(S.b64url_decode(body.get("source_key"), 32))
            except Exception:  # noqa: BLE001 - a malformed key is reported by the schema and signature checks
                kid = None
            used = {S.key_id(S.b64url_decode(s["key"], 32)) for s in sources.values()} | set(identities)
            ok = b.check("source_registered: source_id registered once", "STATED %s §5.1" % MANUAL, body.get("source_id") not in sources, w)
            ok = b.check("source_registered: source key not already in use", "STATED %s §5.1" % MANUAL, kid not in used, w) and ok
            if isinstance(q, dict) and q.get("path") == "self_serve":
                ok = b.check("source_registered: one self-serve source per proven domain", "STATED %s §5.1 item 3" % MANUAL,
                             all((s.get("qualification") or {}).get("domain") != q.get("domain") for s in sources.values()), w) and ok
            ok = b.check("source_registered: no tool id already registered to a self-serve source", "STATED %s §5.1 item 3" % MANUAL,
                         not any((s.get("qualification") or {}).get("path") == "self_serve" and t.get("id") in s["tools"]
                                 for t in body.get("tools") or [] for s in sources.values()), w) and ok
            if ok:
                sources[body.get("source_id")] = {"key": body.get("source_key"),
                                                  "tools": {t.get("id") for t in body.get("tools") or []},
                                                  "approved_at": body.get("approved_at"),
                                                  "registered_at": e["recorded_at"],
                                                  "qualification": body.get("qualification") if body.get("v") == 2 else None}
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
                               "type": body.get("type"), "enrolled_at": body.get("enrolled_at")}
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
            if v2 and body.get("source") == "production":
                # A version 2 receipt, or a version 3 receipt with a start, closes a job_started (spec/02 §9.3).
                b.check("receipt: under formula v2 a production receipt must close a job_started (receipt v2)",
                        "STATED spec/02 §9.3", not (isinstance(formula_v, int) and formula_v >= 2) or body.get("v") == 2
                        or (body.get("v") == 3 and body.get("start") is not None), w)
            if body.get("v") == 3:
                # A receipt v3 (spec/02 §3.7-§3.8): its chain, and on the attested basis the hirer's signature.
                src_key = (src or {}).get("key")
                b.check("receipt v3: chain shape, party types and link signatures", "STATED spec/02 §3.8",
                        chain_problem(body, src_key, identities, active) is None, w)
                if C.attested(body):
                    links = (body.get("chain") or {}).get("links") or []
                    hirer = links[-1].get("hirer") if links else None
                    one_role(e, "attester", lambda key: hirer is not None and ident_key_ok(hirer, key) and active(hirer),
                             "receipt v3 attested: attester role = active key of the last chain link's hirer",
                             "STATED spec/02 §3.7 item 4, §6")
                else:
                    b.check("receipt v3: an attester signature only on an attested receipt", "STATED spec/02 §6",
                            not sig_keys(e, "attester"), w)
            if v3 and body.get("v") in (2, 3) and body.get("start") is not None:
                # Basis and goal are fixed when the job starts (spec/02 §3.7 item 1).
                st = starts.get(body.get("start"))
                sv = st["body"].get("v") if st is not None else None
                if body.get("v") == 2:
                    b.check("receipt v2: does not close a job_started v2 (closed by a receipt v3)", "STATED spec/02 §3.7 item 1",
                            sv != 2, w)
                else:
                    b.check("receipt v3: closes a job_started v2 (the start fixes basis and goal)",
                            "STATED spec/02 §3.7 item 1", sv == 2, w)
                    stt = (st["body"].get("terms") or {}) if st is not None else {}
                    b.check("receipt v3: basis and goal equal the terms signed at the start", "STATED spec/02 §3.7 item 1",
                            st is not None and stt.get("basis") == terms.get("basis")
                            and S.canonical(stt.get("goal")) == S.canonical(terms.get("goal")), w)
            if body.get("v") == 2 or (body.get("v") == 3 and body.get("start") is not None):
                # A receipt v3 with a start closes it under every rule of §9.3 item 3, as a receipt v2 (spec/02 §3.7 item 5).
                st = starts.get(body.get("start"))
                sb = st["body"] if st is not None else {}
                b.check("receipt v2: source is production", "STATED spec/02 §9.3", body.get("source") == "production", w)
                cd = (sb.get("terms") or {}).get("complete_days")
                in_time = st is not None and isinstance(cd, int) and \
                    e["recorded_at"] < C.countersign_deadline(st["recorded_at"], cd)
                # A start already closed (by a receipt or a job_lapsed) is reported by those rules instead, once.
                b.check("receipt v2: recorded before the start's completion deadline (else lapsed (abandoned))",
                        "STATED spec/02 §9.3", in_time or (st is not None and (st["lapse"] is not None or st["receipt"] is not None)), w)
                b.check("receipt v2: finished_at at most 10 minutes after recorded_at", "STATED spec/02 §9.3",
                        isinstance(body.get("finished_at"), str) and
                        C.ts_ms(body["finished_at"]) <= C.ts_ms(e["recorded_at"]) + C.EXTENSION_SKEW_MS, w)
                b.check("receipt v2: start is a job_started entry", "STATED spec/02 §9.3", st is not None, w)
                b.check("receipt v2: agent, source_id, tool and job_type are the start's", "STATED spec/02 §9.3",
                        st is not None and all(sb.get(f) == body.get(f) for f in ("agent", "source_id", "tool", "job_type")), w)
                want = {"profile": (sb.get("terms") or {}).get("profile"),
                        "countersign_days": (sb.get("terms") or {}).get("countersign_days")}
                if body.get("v") == 3:  # basis and goal are checked above
                    terms_ok = set(terms) == {"profile", "countersign_days", "basis", "goal"} and \
                        {f: terms.get(f) for f in want} == want
                else:
                    terms_ok = terms == want
                b.check("receipt v2: terms equal the start's profile and countersign_days", "STATED spec/02 §9.3",
                        st is not None and terms_ok, w)
                b.check("receipt v2: no other receipt references the start", "STATED spec/02 §9.3",
                        st is not None and st["receipt"] is None, w)
                b.check("receipt v2: the start is not lapsed (abandoned)", "STATED spec/02 §9.3", st is not None and st["lapse"] is None, w)
                b.check("receipt v2: finished_at at or after the start's started_at", "STATED spec/02 §9.3",
                        st is not None and isinstance(body.get("finished_at"), str) and body["finished_at"] >= sb.get("started_at", "~"), w)
                if in_time and st["receipt"] is None and st["lapse"] is None and \
                        all(sb.get(f) == body.get(f) for f in ("agent", "source_id", "tool", "job_type")):
                    st["receipt"] = e["entry_hash"]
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
            if v2:
                b.check("countersign: the agent is active (not retired, not exposed)", "STATED %s §5" % MANUAL,
                        active(body.get("agent")), w)
            if not v2 or active(body.get("agent")):  # a refused countersign settles nothing; the window runs on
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
            if v2:
                rec = by_hash.get(body.get("receipt"))
                b.check("handoff: names a receipt of body.to (a start never moves)", "STATED %s §5, §9.3" % MANUAL,
                        rec is not None and rec["kind"] == "receipt" and rec["body"].get("agent") == body.get("to"), w)
        elif k == "membership":
            one_role(e, "org", lambda key: ident_key_ok(body.get("org"), key), "membership: org role = key of body.org",
                     "STATED %s §6" % MANUAL)
            one_role(e, "member", lambda key: ident_key_ok(body.get("member"), key),
                     "membership: member role = key of body.member", "STATED %s §6" % MANUAL)
            b.check("membership: org identity enrolled as type org", "STATED %s §5-§6" % MANUAL,
                    (identities.get(body.get("org")) or {}).get("type") == "org", w)
        elif k in ("spot_audit_request", "spot_audit_result"):
            one_role(e, "operator", lambda key: key == operator_key, "%s signed by genesis operator key" % k,
                     "STATED spec/12 §4 item 5")
            skew_ok = abs(C.ts_ms(e["recorded_at"]) - C.ts_ms(body.get("at", e["recorded_at"]))) <= 10 * 60 * 1000
            b.check("%s: at within 10 minutes of recorded_at" % k, "STATED spec/12 §4 item 5", skew_ok, w)
            if k == "spot_audit_request":
                rec = by_hash.get(body.get("receipt"))
                src = sources.get(body.get("source_id")) or {}
                q = src.get("qualification")
                ok_rec = rec is not None and rec["kind"] == "receipt" and rec["body"].get("source_id") == body.get("source_id")
                b.check("spot_audit_request: names a receipt of body.source_id", "STATED spec/12 §4 item 5", ok_rec, w)
                b.check("spot_audit_request: the source has qualification terms (source_registered v2)",
                        "STATED spec/12 §4 item 4", q is not None, w)
                drawn = False
                if ok_rec and q is not None:
                    reg = {"approved_at": src["approved_at"], "registered_at": src["registered_at"], "qualification": q}
                    periods = C.probation_periods(reg, [v for v in sa_views.values() if v["source_id"] == body["source_id"]],
                                                  ds_now, dt_now)
                    drawn = C.audit_drawn(rec["entry_hash"], C.audit_rate(reg, periods, rec["recorded_at"]))
                b.check("spot_audit_request: the public draw selected the receipt (probation rate inside any probation "
                        "period)", "STATED spec/12 §4 items 3, 5.6", drawn, w)
                b.check("spot_audit_request: one request per receipt", "STATED spec/12 §4 item 5",
                        body.get("receipt") not in audited, w)
                b.check("spot_audit_request: answer_days is 14 (the starting value)", "STATED spec/12 §4 item 5",
                        body.get("answer_days") == 14, w)
                if ok_rec and q is not None and drawn and body.get("receipt") not in audited:
                    audited.add(body["receipt"])
                    audits[e["entry_hash"]] = {"recorded_at": e["recorded_at"], "answer_days": body.get("answer_days"),
                                               "source_id": body["source_id"], "receipt": body["receipt"], "result": None}
                    sa_views[e["entry_hash"]] = {"hash": e["entry_hash"], "seq": seq, "recorded_at": e["recorded_at"],
                                                 "source_id": body["source_id"], "result": None,
                                                 "deadline": C.iso(C.ts_ms(e["recorded_at"]) + body["answer_days"] * C.DAY_MS)}
            else:
                a = audits.get(body.get("request"))
                b.check("spot_audit_result: names a request with no result", "STATED spec/12 §4 item 5",
                        a is not None and a["result"] is None, w)
                due = a is not None and e["recorded_at"] < C.iso(C.ts_ms(a["recorded_at"]) + a["answer_days"] * C.DAY_MS)
                b.check("spot_audit_result: recorded before the answer deadline", "STATED spec/12 §4 item 5", due, w)
                if a is not None and a["result"] is None and due:
                    a["result"] = body.get("result")
                    audit_results[e["entry_hash"]] = body["request"]
                    sa_views[body["request"]]["result"] = {"hash": e["entry_hash"], "seq": seq,
                                                           "recorded_at": e["recorded_at"], "result": body.get("result")}
        elif k == "dispute_opened" and (target_parties(body.get("target")) or {}).get("kind") == "audit":
            parties = target_parties(body.get("target"))
            a = parties["audit"]
            src = sources.get(parties["source_id"]) or {}
            sk = sig_keys(e, "source")
            b.check("dispute_opened on a spot audit: signed by the audited source", "STATED spec/12 §4 item 5",
                    len(sk) == 1 and sk[0] == src.get("key") and not sig_keys(e, "agent"), w)
            b.check("dispute_opened on a spot audit: claim audit_result_wrong, no proposed outcome",
                    "STATED spec/12 §4 item 5", body.get("claim") == "audit_result_wrong" and body.get("proposed_outcome") is None, w)
            failed = a["result"] == "failed" if a["result"] is not None else \
                e["recorded_at"] >= C.iso(C.ts_ms(a["recorded_at"]) + a["answer_days"] * C.DAY_MS)
            b.check("dispute_opened on a spot audit: the audit failed", "STATED spec/12 §4 item 5", failed, w)
            b.check("dispute_opened on a spot audit: one dispute per audit (appeal the decision instead)",
                    "STATED spec/12 §4 item 5.7",
                    not any(d["request"] == parties["request"] for d in audit_disputes.values()), w)
            audit_disputes[e["entry_hash"]] = {"request": parties["request"], "open": True}
        elif k == "dispute_opened":
            parties = target_parties(body.get("target"))
            if parties is not None and parties["kind"] == "job_lapsed":
                b.check("dispute_opened on a lapse: signed by the start's agent or its source", "STATED spec/06 §2",
                        party_signed(e, parties), w)
                b.check("dispute_opened on a lapse: claim is lapse_not_agent_fault", "STATED spec/06 §2",
                        body.get("claim") == "lapse_not_agent_fault", w)
            else:
                b.check("dispute_opened: signed by the receipt's agent or its source",
                        "STATED %s §6" % MANUAL, parties is not None and (party_signed(e, parties)
                                                                         or attester_signed(e, body.get("target"))), w)
                if v3:
                    last = [d for d in dstate.values() if d["target"] == body.get("target")][-1:]
                    b.check("dispute_opened: none after a dispute on the receipt closed unresolved at its deadline",
                            "STATED spec/06 §7.1", not (last and last[0]["expired"]), w)
                if v2:
                    b.check("dispute_opened on a receipt: claim is not lapse_not_agent_fault", "STATED spec/06 §2",
                            body.get("claim") != "lapse_not_agent_fault", w)
                if body.get("claim") == "audit_result_wrong":
                    b.check("dispute_opened: audit_result_wrong only on a failed spot audit", "STATED spec/12 §4 item 5", False, w)
        elif k == "review_decision":
            one_role(e, "reviewer", lambda key: ident_key_ok(body.get("reviewer"), key),
                     "review_decision: reviewer role = key of body.reviewer", "STATED %s §5-§6" % MANUAL)
            b.check("review_decision: reviewer was drawn on the panel", "STATED %s §6" % MANUAL,
                    body.get("reviewer") in panels.get(body.get("dispute"), set()), w)
            if body.get("dispute") in audit_disputes:
                b.check("review_decision on a spot-audit dispute: uphold or remove (correct does not apply)",
                        "STATED spec/12 §4 item 5", body.get("decision") != "correct", w)
        elif k == "subscription":
            one_role(e, "agent", lambda key: ident_key_ok(body.get("agent"), key),
                     "subscription: agent role = key of body.agent", "STATED %s §5-§6" % MANUAL)
        elif k == "retirement":
            rid = body.get("retired")
            one_role(e, "recovery", lambda key: rid in identities and identities[rid]["recovery_key"] == key,
                     "retirement: signed by the retired identity's recovery key",
                     "STATED %s §6" % MANUAL)
            succ = body.get("successor")
            if succ is None:
                # No successor named: the identity retires alone and is linked to none (01 §6 item 1).
                b.check("retirement: with no successor named, no successor signature", "STATED %s §6" % MANUAL,
                        len(sig_keys(e, "successor")) == 0, w)
            else:
                b.check("retirement: successor enrolled first", "STATED %s §6" % MANUAL,
                        succ in identities, w)
                # As the ledger refuses (01 §6): a new, active identity of the same type, not already a successor.
                b.check("retirement: the successor is a different identity", "STATED %s §6" % MANUAL, succ != rid, w)
                b.check("retirement: the successor is active", "STATED %s §6" % MANUAL, active(succ), w)
                b.check("retirement: the successor is the same type", "STATED %s §6" % MANUAL,
                        (identities.get(succ) or {}).get("type") == (identities.get(rid) or {}).get("type"), w)
                b.check("retirement: the successor is not already a successor", "STATED %s §6" % MANUAL,
                        succ not in successors, w)
                successors.add(succ)
                # Owner decision 2026-12-07 (drift row 84): no succession without the successor's own signature.
                one_role(e, "successor", lambda key: ident_key_ok(succ, key),
                         "retirement: a named successor signs with its own working key", "STATED %s §6" % MANUAL)
            retired[rid] = seq
        elif k == "flag":
            one_role(e, "agent", lambda key: ident_key_ok(body.get("by"), key),
                     "flag: agent role = key of body.by", "STATED %s §6" % MANUAL)
        elif k == "appeal":
            dis = by_hash.get(body.get("dispute"))
            parties = target_parties(dis["body"].get("target")) if dis is not None else None
            b.check("appeal: of a resolved dispute, once; then the decision is final",
                    "STATED spec/06 §5 item 1, spec/12 §4 item 5.7",
                    body.get("dispute") in resolved_disputes and body.get("dispute") not in appealed_disputes, w)
            appealed_disputes.add(body.get("dispute"))
            if body.get("dispute") in audit_disputes:
                # The audit dispute's target resolves through its request (a result hash is no longer "open").
                a = audits[audit_disputes[body["dispute"]]["request"]]
                src = sources.get(a["source_id"]) or {}
                sk, ok_ = sig_keys(e, "source"), sig_keys(e, "operator")
                kid = lambda key: S.key_id(S.b64url_decode(key, 32)) if key else None
                by_source = len(sk) == 1 and sk[0] == src.get("key") and not ok_ and body.get("by") == kid(src.get("key"))
                by_operator = len(ok_) == 1 and ok_[0] == operator_key and not sk and body.get("by") == kid(operator_key)
                b.check("appeal on a spot-audit dispute: signed by the audited source or the operator, as body.by",
                        "STATED spec/12 §4 item 5.7", (by_source or by_operator) and not sig_keys(e, "agent"), w)
                audit_disputes[body["dispute"]]["open"] = True
            elif parties is not None and parties["kind"] == "job_lapsed":
                b.check("appeal on a lapse: signed by the start's agent or its source", "STATED spec/06 §2",
                        party_signed(e, parties), w)
            else:
                b.check("appeal: signed by the receipt's agent or its source", "STATED %s §6" % MANUAL,
                        parties is not None and (party_signed(e, parties)
                                                 or attester_signed(e, dis["body"].get("target"))), w)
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
            exposed.add(body.get("key"))
        elif k == "job_started":
            src = sources.get(body.get("source_id"))
            terms = body.get("terms") or {}
            one_role(e, "source", lambda key: src is not None and key == src["key"],
                     "job_started: source role = registered key of body.source_id", "STATED spec/02 §9.1")
            one_role(e, "agent", lambda key: ident_key_ok(body.get("agent"), key),
                     "job_started: agent role = enrolled key of body.agent", "STATED spec/02 §9.1")
            b.check("job_started: tool listed by that source", "STATED spec/02 §9.1",
                    src is not None and body.get("tool") in src["tools"], w)
            b.check("job_started: agent is active", "STATED spec/02 §9.1", active(body.get("agent")), w)
            enrolled = (identities.get(body.get("agent")) or {}).get("enrolled_at")
            b.check("job_started: started_at at or after the agent's enrolled_at", "STATED spec/02 §9.1",
                    isinstance(body.get("started_at"), str) and enrolled is not None and body["started_at"] >= enrolled, w)
            b.check("job_started: terms.profile is a published profile for its job_type", "STATED spec/02 §9.1",
                    C.PROFILES.get(terms.get("profile")) == body.get("job_type"), w)
            b.check("job_started: countersign_days and complete_days are 1-30", "STATED spec/02 §9.1",
                    all(isinstance(terms.get(f), int) and not isinstance(terms.get(f), bool) and 1 <= terms[f] <= 30
                        for f in ("countersign_days", "complete_days")), w)
            b.check("job_started: started_at within 10 minutes of recorded_at (no back-dating)", "STATED spec/02 §9.1",
                    isinstance(body.get("started_at"), str) and
                    abs(C.ts_ms(body["started_at"]) - C.ts_ms(e["recorded_at"])) <= C.EXTENSION_SKEW_MS, w)
            dk = "s:%s:%s" % (body.get("source_id"), body.get("start_id"))
            b.check("job_started: start_id unique for the source", "STATED spec/02 §9.1", dk not in start_keys, w)
            start_keys.add(dk)
            cp = body.get("counterparty")
            b.check("job_started: counterparty is a key id or a cp_ pseudonym", "STATED spec/02 §9.1",
                    isinstance(cp, str) and (bool(KEYID_RE.match(cp)) or bool(CP_RE.match(cp))), w)
            if isinstance(cp, str) and KEYID_RE.match(cp):
                one_role(e, "counterparty", lambda key: ident_key_ok(cp, key) and active(cp),
                         "job_started: an identity counterparty co-signs with its active working key", "STATED spec/02 §9.1")
            else:
                b.check("job_started: a cp_ counterparty carries no counterparty signature", "STATED spec/02 §9.1",
                        not sig_keys(e, "counterparty"), w)
            # Refused always: the counterparty may not be the agent itself.
            b.check("job_started: counterparty is not the agent itself", "STATED spec/02 §9.1",
                    cp != body.get("agent"), w)
            starts[e["entry_hash"]] = {"body": body, "recorded_at": e["recorded_at"], "receipt": None, "lapse": None}
        elif k == "job_lapsed":
            one_role(e, "operator", lambda key: key == operator_key, "job_lapsed signed by genesis operator key",
                     "STATED spec/02 §9.2")
            st = starts.get(body.get("start"))
            sb = st["body"] if st is not None else {}
            b.check("job_lapsed: body.start is a job_started entry", "STATED spec/02 §9.2", st is not None, w)
            b.check("job_lapsed: agent equals the start's agent", "STATED spec/02 §9.2",
                    st is not None and sb.get("agent") == body.get("agent"), w)
            b.check("job_lapsed: no receipt references the start, not already lapsed (abandoned)", "STATED spec/02 §9.2",
                    st is not None and st["receipt"] is None and st["lapse"] is None, w)
            cd = (sb.get("terms") or {}).get("complete_days")
            b.check("job_lapsed: complete_days equals the start's terms", "STATED spec/02 §9.2",
                    st is not None and body.get("complete_days") == cd, w)
            b.check("job_lapsed: at within 10 minutes of recorded_at", "STATED spec/02 §9.2",
                    isinstance(body.get("at"), str) and
                    abs(C.ts_ms(body["at"]) - C.ts_ms(e["recorded_at"])) <= C.EXTENSION_SKEW_MS, w)
            b.check("job_lapsed: at is at or after the deadline", "STATED spec/02 §9.2",
                    st is not None and isinstance(cd, int) and isinstance(body.get("at"), str)
                    and body["at"] >= C.countersign_deadline(st["recorded_at"], cd), w)
            if st is not None and st["receipt"] is None and st["lapse"] is None and sb.get("agent") == body.get("agent"):
                st["lapse"] = e["entry_hash"]
                lapse_hashes[e["entry_hash"]] = body.get("start")
        elif k == "acceptance_policy":
            one_role(e, "org", lambda key: ident_key_ok(body.get("org"), key),
                     "acceptance_policy: org role = key of body.org", "STATED spec/02 §9.4")
            b.check("acceptance_policy: org is active and of type org", "STATED spec/02 §9.4",
                    active(body.get("org")) and identities[body["org"]]["type"] == "org", w)
            pk = (body.get("org"), body.get("policy_id"))
            b.check("acceptance_policy: version is the previous version + 1 (first is 1)", "STATED spec/02 §9.4",
                    body.get("version") == policy_versions.get(pk, 0) + 1, w)
            prob = body.get("probation")
            b.check("acceptance_policy: every allowed_profile is published", "STATED spec/02 §9.4",
                    prob is None or all(p in C.PROFILES for p in prob.get("allowed_profiles") or []), w)
            if body.get("version") == policy_versions.get(pk, 0) + 1:
                policy_versions[pk] = body["version"]
        elif k == "dispute_expired":
            # spec/02 §6, spec/06 §7.1: an operator follow-up; layer 3 re-derives it.
            one_role(e, "operator", lambda key: key == operator_key, "dispute_expired signed by genesis operator key",
                     "STATED spec/02 §6")
            dd = dstate.get(body.get("dispute"))
            b.check("dispute_expired: a dispute on an attested receipt, open in that round", "STATED spec/02 §5, spec/06 §7.1",
                    dd is not None and dd["expires"] and dd["open"] and dd["round"] == body.get("round"), w)
            b.check("dispute_expired: at is at or after the round's 30-day deadline", "STATED spec/06 §7.1",
                    dd is not None and isinstance(body.get("at"), str)
                    and body["at"] >= plus_days(dd["round_at"], REVIEW_DEADLINE_DAYS), w)
        elif k == "claim_filed":
            # spec/02 §6: claimant -> key of body.by; spec/06 §7 item 2: standing from a verified chain link.
            by, against = body.get("by"), body.get("against")
            one_role(e, "claimant", lambda key: ident_key_ok(by, key) and active(by),
                     "claim_filed: claimant role = active key of body.by", "STATED spec/02 §6")
            t = by_hash.get(body.get("target"))
            rb = t["body"] if t is not None and t["kind"] == "receipt" else None
            b.check("claim_filed: target is a production receipt", "STATED spec/02 §5",
                    rb is not None and rb.get("source") == "production", w)
            hirers = verified_hirers(rb or {})
            if body.get("claim") in AGENT_CLAIMS:
                standing = rb is not None and against == rb.get("agent") and by in hirers
            else:
                standing = rb is not None and by == rb.get("agent") and against in hirers
            b.check("claim_filed: standing (a verified hirer against the worker, or the worker against one)",
                    "STATED spec/06 §7 item 2", standing and by != against and against in identities, w)
            b.check("claim_filed: one claim per party per receipt", "STATED spec/02 §9.5 item 5",
                    not any(c["target"] == body.get("target") and c["by"] == by for c in claims.values()), w)
            b.check("claim_filed: at within 10 minutes of recorded_at", "STATED spec/02 §5",
                    isinstance(body.get("at"), str) and
                    abs(C.ts_ms(body["at"]) - C.ts_ms(e["recorded_at"])) <= C.EXTENSION_SKEW_MS, w)
            claims[e["entry_hash"]] = {"target": body.get("target"), "by": by, "at": body.get("at"), "panel": None,
                                       "closed": False}
        elif k in ("claim_panel_drawn", "claim_expired"):
            one_role(e, "operator", lambda key: key == operator_key, "%s signed by genesis operator key" % k,
                     "STATED spec/02 §6")
            c = claims.get(body.get("claim"))
            due = plus_days(c["at"], REVIEW_DEADLINE_DAYS) if c is not None and isinstance(c["at"], str) else None
            at = body.get("at") if isinstance(body.get("at"), str) else None
            if k == "claim_panel_drawn":
                b.check("claim_panel_drawn: the claim is open, has no panel, before its 30-day deadline",
                        "STATED spec/02 §5, spec/06 §7 item 3",
                        c is not None and not c["closed"] and c["panel"] is None and due is not None and at is not None
                        and at < due, w)
                if c is not None and c["panel"] is None:
                    c["panel"] = list(body.get("reviewers") or [])
            else:
                b.check("claim_expired: the claim is open, at or after its 30-day deadline", "STATED spec/02 §5, spec/06 §7 item 5",
                        c is not None and not c["closed"] and due is not None and at is not None and at >= due, w)
                if c is not None:
                    c["closed"] = True
        elif k == "claim_resolved":
            # spec/02 §6: operator, and reviewer_1 ... reviewer_n -> keys of body.reviewers in list order.
            one_role(e, "operator", lambda key: key == operator_key, "claim_resolved: operator countersigns",
                     "STATED spec/02 §6")
            revs = body.get("reviewers") or []
            ok_revs = all(len(sig_keys(e, "reviewer_%d" % (i + 1))) == 1
                          and ident_key_ok(r, sig_keys(e, "reviewer_%d" % (i + 1))[0]) for i, r in enumerate(revs))
            b.check("claim_resolved: reviewer_1..n roles = keys of body.reviewers, in order", "STATED spec/02 §6",
                    bool(revs) and ok_revs, w)
            c = claims.get(body.get("claim"))
            b.check("claim_resolved: at is at or after the claim's at (resolved after it is filed)", "STATED spec/02 §5",
                    c is not None and isinstance(body.get("at"), str) and isinstance(c["at"], str) and body["at"] >= c["at"], w)
            b.check("claim_resolved: at within 10 minutes of recorded_at", "STATED spec/02 §5",
                    isinstance(body.get("at"), str) and
                    abs(C.ts_ms(body["at"]) - C.ts_ms(e["recorded_at"])) <= C.EXTENSION_SKEW_MS, w)
            b.check("claim_resolved: the open claim's drawn panel, in drawn order, before its deadline",
                    "STATED spec/02 §5, spec/06 §7 items 4-5",
                    c is not None and not c["closed"] and c["panel"] == revs and isinstance(body.get("at"), str)
                    and body["at"] < plus_days(c["at"], REVIEW_DEADLINE_DAYS), w)
            if c is not None:
                c["closed"] = True
        elif k == "engagement":
            # spec/02 §6: party_a -> key of body.parties[0], party_b -> key of body.parties[1].
            ps = body.get("parties") or [None, None]
            pa, pb = (ps + [None, None])[:2]
            one_role(e, "party_a", lambda key: ident_key_ok(pa, key) and active(pa),
                     "engagement: party_a role = active key of body.parties[0]", "STATED spec/02 §6")
            one_role(e, "party_b", lambda key: ident_key_ok(pb, key) and active(pb),
                     "engagement: party_b role = active key of body.parties[1]", "STATED spec/02 §6")
            kinds = "_".join(sorted([(identities.get(pa) or {}).get("type") or "?", (identities.get(pb) or {}).get("type") or "?"]))
            b.check("engagement: two different parties whose types match pair_kind", "STATED spec/02 §9.6",
                    pa != pb and kinds == body.get("pair_kind"), w)
            jts = body.get("job_types") or []
            b.check("engagement: job_types are distinct", "STATED spec/02 §9.6", len(set(jts)) == len(jts), w)
            pair = tuple(sorted([str(pa), str(pb)]))
            b.check("engagement: engagement_id unique for the pair", "STATED spec/02 §9.6",
                    not any(tuple(sorted(map(str, g["parties"]))) == pair and g["id"] == body.get("engagement_id")
                            for g in engagements.values()), w)
            # One engagement per pair and job type at a time, so a job sits in only one engagement's summaries.
            clash = [g for g in engagements.values() if set(g["parties"]) == {pa, pb}
                     and not (g["end_at"] is not None and g["end_at"] <= str(body.get("start")))
                     and set(g["job_types"]) & set(jts)]
            b.check("engagement: none current for the pair over a shared job type", "STATED spec/02 §9.6", not clash, w)
            b.check("engagement: at within 10 minutes of recorded_at", "STATED spec/02 §9.6",
                    isinstance(body.get("at"), str) and
                    abs(C.ts_ms(body["at"]) - C.ts_ms(e["recorded_at"])) <= C.EXTENSION_SKEW_MS, w)
            engagements[e["entry_hash"]] = {"parties": [pa, pb], "ended": False, "periods": 0, "id": body.get("engagement_id"),
                                            "job_types": list(jts), "start": body.get("start"), "state": "active",
                                            "last_eff": None, "end_at": None, "prev_to": None,
                                            "notice_days": body.get("notice_days")}
        elif k in ("engagement_state", "period_summary"):
            g = engagements.get(body.get("engagement"))
            pa, pb = g["parties"] if g is not None else (None, None)
            if k == "engagement_state" and body.get("by") is not None:
                by = body.get("by")
                one_role(e, "party", lambda key: by in (pa, pb) and ident_key_ok(by, key) and active(by),
                         "engagement_state: party role = key of body.by, a party", "STATED spec/02 §6, §9.6 item 4")
                b.check("engagement_state: one party alone may only end it", "STATED spec/02 §9.6 item 4",
                        body.get("state") == "ended", w)
            else:
                one_role(e, "party_a", lambda key: ident_key_ok(pa, key),
                         "%s: party_a role = key of the engagement's parties[0]" % k, "STATED spec/02 §6")
                one_role(e, "party_b", lambda key: ident_key_ok(pb, key),
                         "%s: party_b role = key of the engagement's parties[1]" % k, "STATED spec/02 §6")
            if k == "engagement_state":
                b.check("engagement_state: the engagement exists and has not ended", "STATED spec/02 §9.6 item 3",
                        g is not None and not g["ended"], w)
                stt, eff = body.get("state"), body.get("effective_at")
                if stt == "paused":
                    b.check("engagement_state: only an active engagement can be paused", "STATED spec/02 §9.6 item 3",
                            g is not None and g["state"] == "active", w)
                if stt == "resumed":
                    b.check("engagement_state: only a paused engagement can be resumed", "STATED spec/02 §9.6 item 3",
                            g is not None and g["state"] == "paused", w)
                b.check("engagement_state: effective_at not before the last state change (or the start)",
                        "STATED spec/02 §9.6 item 3", g is not None and isinstance(eff, str)
                        and eff >= (g["last_eff"] or g["start"] or ""), w)
                b.check("engagement_state: at within 10 minutes of recorded_at", "STATED spec/02 §9.6 item 3",
                        isinstance(body.get("at"), str) and
                        abs(C.ts_ms(body["at"]) - C.ts_ms(e["recorded_at"])) <= C.EXTENSION_SKEW_MS, w)
                if body.get("by") is not None:
                    # One party ending it alone gives notice: effective_at at least notice_days after at (§9.6 item 4).
                    b.check("engagement_state: ending alone gives the engagement's notice", "STATED spec/02 §9.6 item 4",
                            g is not None and isinstance(body.get("at"), str) and isinstance(g["notice_days"], int)
                            and isinstance(eff, str) and eff >= plus_days(body["at"], g["notice_days"]), w)
                if g is not None and not g["ended"]:
                    g["last_eff"] = eff
                    g["state"] = "active" if stt == "resumed" else stt
                    if stt == "ended":
                        g["ended"], g["end_at"] = True, eff
            else:
                # spec/02 §9.7: counts recompute from the referenced receipts and job_lapsed entries.
                n = {"jobs": 0, "completed": 0, "partial": 0, "blocked": 0, "lapsed_abandoned": 0}
                known = True
                for h in body.get("jobs") or []:
                    t = by_hash.get(h)
                    if t is not None and t["kind"] == "receipt" and t["body"].get("outcome") in ("completed", "partial", "blocked"):
                        n[t["body"]["outcome"]] += 1
                    elif t is not None and t["kind"] == "job_lapsed":
                        n["lapsed_abandoned"] += 1
                    else:
                        known = False
                    n["jobs"] += 1
                b.check("period_summary: the engagement exists; period numbers run 1, 2, ...", "STATED spec/02 §9.7",
                        g is not None and body.get("period") == g["periods"] + 1, w)
                fr, to = body.get("from"), body.get("to")
                b.check("period_summary: from is before to", "STATED spec/02 §9.7",
                        isinstance(fr, str) and isinstance(to, str) and fr < to, w)
                b.check("period_summary: from at or after the previous period's end (or the start); to not after the "
                        "engagement's end or the recording", "STATED spec/02 §9.7",
                        g is not None and isinstance(fr, str) and isinstance(to, str)
                        and fr >= (g["prev_to"] or g["start"] or "") and to <= e["recorded_at"]
                        and (g["end_at"] is None or to <= g["end_at"]), w)
                listed = body.get("jobs") or []
                due = pair_jobs_in(e, g, fr, to) if g is not None and isinstance(fr, str) and isinstance(to, str) else None
                b.check("period_summary: lists exactly the pair's counted jobs of its job types that ended in [from, to)",
                        "STATED spec/02 §9.7", due is not None and len(set(listed)) == len(listed)
                        and set(listed) == set(due), w)
                b.check("period_summary: counts recompute from the referenced entries", "STATED spec/02 §9.7",
                        known and S.canonical(n) == S.canonical(body.get("counts")), w)
                if g is not None and body.get("period") == g["periods"] + 1:
                    g["periods"] += 1
                    g["prev_to"] = to
        else:
            b.check("kind has a known signer rule", "no rule for kind %r in the published text" % k, False, w)

        # Dispute rounds on receipts and lapses, for the version 3 deadline rules (spec/06 §7.1).
        if k == "dispute_opened" and body.get("target") not in audits and body.get("target") not in audit_results:
            t = by_hash.get(body.get("target"))
            exp = t is not None and t["kind"] == "receipt" and C.attester_of(t["body"]) is not None
            dstate[e["entry_hash"]] = {"target": body.get("target"), "round": 1, "open": True, "expired": False,
                                       "expires": exp, "round_at": body.get("at")}
        elif k == "dispute_resolved" and body.get("dispute") in dstate:
            dstate[body["dispute"]]["open"] = False
        elif k == "appeal" and body.get("dispute") in dstate:
            dd = dstate[body["dispute"]]
            if not dd["open"] and not dd["expired"] and dd["round"] == 1:
                dd.update(round=2, open=True, round_at=body.get("at"))
        elif k == "dispute_expired" and body.get("dispute") in dstate:
            dd = dstate[body["dispute"]]
            if dd["open"] and dd["expires"]:
                dd.update(open=False, expired=True)

        by_hash[e["entry_hash"]] = e

    return b, roles_seen


# ---------------------------------------------------------------------------
# Layer 3: operator follow-ups, re-derived from the chain
# ---------------------------------------------------------------------------

FOLLOW_UP_KINDS = ("countersign_lapsed", "panel_drawn", "dispute_resolved", "recall_notice", "job_lapsed",
                   "spot_audit_request", "dispute_expired", "claim_panel_drawn", "claim_expired")
V1_FOLLOW_UP_KINDS = FOLLOW_UP_KINDS[:4]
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
        self.starts = collections.OrderedDict()  # start hash -> {"hash","body","recorded_at","receipt","lapse"}; chain order
        self.lapses = {}  # job_lapsed hash -> start hash
        self.quals = {}  # source_id -> {"approved_at", "qualification"} (source_registered v2)
        self.audits = collections.OrderedDict()  # request hash -> audit; chain order
        self.audit_results = {}  # result hash -> request hash
        self.audit_candidates = []  # receipts whose draw number the source's higher rate selects; chain order
        self.claims = collections.OrderedDict()  # claim hash -> {"hash","target","by","against","at","panel","closed"}

    def target(self, h):
        """spec/06 §2: a dispute target's {agent, source_id, job_type}, for a receipt or a job_lapsed."""
        ah = self.audit_results.get(h) or (h if h in self.audits and self.audits[h]["result"] is None else None)
        if ah is not None:  # spec/12 §4 item 5: a failed spot audit
            rb = self.receipts[self.audits[ah]["receipt"]]["body"]
            return {"agent": rb["agent"], "source_id": self.audits[ah]["source_id"], "job_type": rb["job_type"], "kind": "audit"}
        r = self.receipts.get(h)
        if r is not None:
            return {"agent": r["body"]["agent"], "source_id": r["body"]["source_id"], "job_type": r["body"]["job_type"]}
        if h in self.lapses:
            b = self.starts[self.lapses[h]]["body"]
            return {"agent": b["agent"], "source_id": b["source_id"], "job_type": b["job_type"]}
        return None

    # -- counting (spec/04 §1), as the follow-up rules need it --
    def latest_dispute(self, r):
        return self.disputes.get(r["disputes"][-1]) if r["disputes"] else None

    def _dispute_view(self):
        """The dispute state and targets in the scorer's shape (C.audit_failed_at)."""
        # The latest decision so far: an appeal leaves it standing until round 2 decides (spec/12 §4 item 5.7).
        state = {h: ({"result": d["decided"]} if d.get("decided") else None) for h, d in self.disputes.items()}
        by_target = collections.defaultdict(list)
        for h, d in self.disputes.items():
            by_target[d["target"]].append({"entry_hash": h})
        return state, by_target

    _draw_numbers = {}  # entry hash -> its draw number (fixed by the hash; spec/12 §4 item 3)

    def drawn(self, h, rate):
        """C.audit_drawn, with each entry's draw number hashed once (follow-ups re-check every receipt)."""
        n = self._draw_numbers.get(h)
        if n is None:
            n = self._draw_numbers[h] = int(sha256hex("schore/spot-audit/v1:" + h)[:8], 16) % 1000000
        return n < rate

    def audit_rate(self, sid, t):
        """spec/12 §4 items 3 and 5.6: the probation rate inside any probation period (the first, or one restarted
        by a failed audit), the lower rate otherwise. None: no qualification terms."""
        q = self.quals.get(sid)
        if q is None:
            return None
        state, by_target = self._dispute_view()
        periods = C.probation_periods(q, [a for a in self.audits.values() if a["source_id"] == sid], state, by_target)
        return C.audit_rate(q, periods, t)

    def flagged(self, r):
        """spec/12 §4 item 5.4: recorded, its job finished, or (a job with an on-ledger start) its start recorded,
        while the source was flagged by a failed spot audit: never counted."""
        sid = r["body"]["source_id"]
        if sid not in self.quals:
            return False
        state, by_target = self._dispute_view()
        periods = C.flag_periods([a for a in self.audits.values() if a["source_id"] == sid], state, by_target)
        times = [r["recorded_at"], r["body"]["finished_at"]]
        st = self.starts.get(r["body"].get("start")) if r["body"].get("v") in (2, 3) and r["body"].get("start") else None
        if st is not None:
            times.append(st["recorded_at"])
        return any(f <= t and (to is None or t < to) for t in times for f, to in periods)

    def counted(self, r):
        if self.flagged(r):
            return False
        d = self.latest_dispute(r)
        # Contested work stays counted under formula v2 (spec/04 §1.1): only a resolved remove excuses it.
        fv = (self.F or {}).get("v")
        v2 = isinstance(fv, int) and fv >= 2  # formula version 2 or later, as the JS core's isV2
        # Under v2 an open dispute ends "awaiting countersign": the receipt counts with no countersign yet (04 §1.1 item 3).
        if r["cs"] is None and r["lapsed"] is None and not (v2 and d is not None and d["status"] != "resolved"):
            return False
        if d is not None and d["status"] != "resolved" and not v2:
            return False
        if d is not None and d["result"] == "remove":
            return False
        if d is not None and d["status"] == "expired":
            return False  # a dispute on an attested receipt closed unresolved at its deadline (spec/06 §7.1)
        if r["cs"] is not None and r["cs"].get("agree") is not True and (d is None or d["result"] is None) and not v2:
            return False
        who = self.ids.get(r["body"]["agent"])
        # A job anchored by a start is judged at the start; a receipt with no start at finished_at.
        st = self.starts.get(r["body"].get("start")) if r["body"].get("v") in (2, 3) and r["body"].get("start") else None
        anchor = st["recorded_at"] if st is not None and st["receipt"] == r["hash"] else r["body"]["finished_at"]
        if who and who["exposed_at"] and anchor >= who["exposed_at"]:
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
            if not (self.F is not None and isinstance(self.F.get("v"), int) and self.F["v"] >= 2 and b.get("v") == 1):
                self.F = b  # a v:1 body after v >= 2 is refused, so it is never applied
        elif k == "source_registered":
            self.source_kid[b["source_id"]] = S.key_id(S.b64url_decode(b["source_key"], 32))
            if b.get("v") == 2:
                self.quals[b["source_id"]] = {"approved_at": b["approved_at"], "registered_at": e["recorded_at"],
                                              "qualification": b["qualification"]}
        elif k == "spot_audit_request":
            r, q = self.receipts.get(b.get("receipt")), self.quals.get(b.get("source_id"))
            if r is not None and q is not None and r["body"]["source_id"] == b.get("source_id") and \
                    all(a["receipt"] != b.get("receipt") for a in self.audits.values()):
                if C.audit_drawn(r["hash"], self.audit_rate(b["source_id"], r["recorded_at"])):
                    self.audits[e["entry_hash"]] = {"hash": e["entry_hash"], "seq": e["seq"], "recorded_at": e["recorded_at"],
                                                    "source_id": b["source_id"], "receipt": b["receipt"], "result": None,
                                                    "deadline": C.iso(C.ts_ms(e["recorded_at"]) + b["answer_days"] * C.DAY_MS)}
        elif k == "spot_audit_result":
            a = self.audits.get(b.get("request"))
            if a is not None and a["result"] is None and e["recorded_at"] < a["deadline"]:
                a["result"] = {"hash": e["entry_hash"], "seq": e["seq"], "recorded_at": e["recorded_at"], "result": b.get("result")}
                self.audit_results[e["entry_hash"]] = b["request"]
        elif k == "identity_enrolled":
            iid = S.key_id(S.b64url_decode(b["agent_key"], 32))
            self.ids[iid] = {"type": b.get("type"), "active": True, "exposed_at": None}
        elif k == "job_started":
            self.starts[e["entry_hash"]] = {"hash": e["entry_hash"], "body": b, "recorded_at": e["recorded_at"],
                                            "receipt": None, "lapse": None}
        elif k == "job_lapsed":
            st = self.starts.get(b.get("start"))
            if st is not None and st["receipt"] is None and st["lapse"] is None and st["body"]["agent"] == b.get("agent"):
                st["lapse"] = e["entry_hash"]
                self.lapses[e["entry_hash"]] = st["hash"]
        elif k == "receipt":
            if b.get("v") in (2, 3) and b.get("start"):  # a v2 or v3 receipt closes its start (spec/02 §9.3)
                st = self.starts.get(b.get("start"))
                if st is not None and st["receipt"] is None and st["lapse"] is None and \
                        all(st["body"].get(f) == b.get(f) for f in ("agent", "source_id", "tool", "job_type")) and \
                        e["recorded_at"] < C.countersign_deadline(st["recorded_at"], st["body"]["terms"]["complete_days"]):
                    st["receipt"] = e["entry_hash"]
            self.receipts[e["entry_hash"]] = {"hash": e["entry_hash"], "body": b, "recorded_at": e["recorded_at"],
                                              "cs": None, "lapsed": None, "disputes": [], "extensions": []}
            self.order.append(e["entry_hash"])
            # A receipt can be drawn only if its draw number is below its source's higher rate: only those are
            # re-checked for a missing spot-audit request (spec/12 §4 item 3), in chain order.
            q = self.quals.get(b.get("source_id"))
            if q is not None:
                top = max(q["qualification"]["audit_rate_ppm"], q["qualification"]["post_probation_audit_rate_ppm"])
                if self.drawn(e["entry_hash"], top):
                    self.audit_candidates.append(e["entry_hash"])
        elif k == "countersign":
            r = self.receipts.get(b.get("receipt"))
            # A countersign at or after the deadline, or by an agent no longer active (retired or exposed), is
            # refused (spec/02 §3.3, §5); it settles nothing, so the window runs on and lapses.
            who = self.ids.get(b.get("agent"))
            if r is not None and r["lapsed"] is None and r["cs"] is None and e["recorded_at"] < self.deadline(r) and \
                    (who is None or who["active"]):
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
            t = self.target(b.get("target"))
            if t is None:
                return
            r = self.receipts.get(b.get("target"))
            if r is not None:
                r["disputes"].append(e["entry_hash"])
            self.disputes[e["entry_hash"]] = {
                "hash": e["entry_hash"], "target": b["target"], "by": b.get("by"), "by_agent": b.get("by") == t["agent"],
                "round": 1, "status": "awaiting_panel", "panel": None, "decisions": collections.OrderedDict(),
                "prior": set(), "result": None, "corrected": None, "round_at": b.get("at"),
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
            d["decided"] = b.get("result")
            t = self.target(d["target"])
            # On a spot audit the other side is the operator, not the receipt's agent: an uphold favors no party.
            other = None if t.get("kind") == "audit" else self.source_kid.get(t["source_id"]) if d["by_agent"] else t["agent"]
            for rev, dec in d["decisions"].items():
                favored = other if dec["decision"] == "uphold" else d["by"]
                if favored is None:
                    continue
                m = self.favors.setdefault(rev, {})
                m[favored] = m.get(favored, 0) + 1
        elif k == "appeal":
            d = self.disputes.get(b.get("dispute"))
            # Only an appeal the ledger accepts is folded: of a resolved round-1 dispute, once (spec/06 §5 item 1).
            if d is not None and d["round"] == 1 and d["status"] == "resolved":
                d["prior"].update(d["panel"] or [])
                d.update(round=2, status="awaiting_panel", panel=None, decisions=collections.OrderedDict(),
                         result=None, corrected=None, round_at=b.get("at"))
        elif k == "retirement":
            i = self.ids.get(b.get("retired"))
            if i is not None:
                i["active"] = False
                i["successor"] = b.get("successor")
        elif k == "exposure":
            i = self.ids.get(b.get("key"))
            if i is not None:
                if not i["exposed_at"] or b["exposed_at"] < i["exposed_at"]:
                    i["exposed_at"] = b["exposed_at"]
                i["active"] = False
        elif k == "recall_notice":
            self.recall_keys.add((b.get("tool"), b.get("job_type"), b.get("version")))
        elif k == "dispute_expired":
            d = self.disputes.get(b.get("dispute"))
            if d is not None and d["status"] not in ("resolved", "expired") and self.expires(d):
                d["status"] = "expired"
        elif k == "claim_filed":
            if b.get("target") in self.receipts:
                self.claims[e["entry_hash"]] = {"hash": e["entry_hash"], "target": b["target"], "by": b.get("by"),
                                                "against": b.get("against"), "at": b.get("at"), "panel": None,
                                                "closed": False}
        elif k == "claim_panel_drawn":
            c = self.claims.get(b.get("claim"))
            if c is not None and not c["closed"] and c["panel"] is None:
                c["panel"] = list(b.get("reviewers") or [])
        elif k in ("claim_resolved", "claim_expired"):
            c = self.claims.get(b.get("claim"))
            if c is not None:
                c["closed"] = True

    def expires(self, d):
        """A dispute on an attested receipt has a 30-day deadline per round (spec/06 §7.1)."""
        r = self.receipts.get(d["target"])
        return r is not None and C.attester_of(r["body"]) is not None

    def chain_parties(self, r):
        """Every party of a receipt v3's chain of work: originator, responsible, each link's hirer and hired."""
        c = r["body"].get("chain") if r is not None and r["body"].get("v") == 3 else None
        if not c:
            return set()
        out = {c.get("originator"), c.get("responsible")}
        for l in c.get("links") or []:
            out.update((l.get("hirer"), l.get("hired")))
        return out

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
        # spec/02 §9.2: lapsed (abandoned) jobs, oldest start first, before countersign lapses.
        for h, st in self.starts.items():
            cd = st["body"]["terms"]["complete_days"]
            if st["receipt"] is None and st["lapse"] is None and now >= C.countersign_deadline(st["recorded_at"], cd):
                out.append(("job_lapsed", {"v": 1, "start": h, "agent": st["body"]["agent"], "complete_days": cd, "at": now}))
        # spec/02 §3.3: closed countersign windows, receipts in chain order.
        for h in self.order:
            r = self.receipts[h]
            if r["cs"] is None and r["lapsed"] is None and now >= self.deadline(r):
                out.append(("countersign_lapsed", {"v": 1, "receipt": h, "agent": r["body"]["agent"],
                                                   "window_days": self.window_days(r), "at": now}))
        # spec/12 §4 item 5.1: every receipt the public draw selects gets a spot-audit request (the operator
        # cannot choose which are audited), receipts in chain order.
        # Probation periods are computed once per source for this call; each receipt's draw number once.
        requested = {a["receipt"] for a in self.audits.values()}
        periods = {}
        for h in self.audit_candidates:
            r = self.receipts[h]
            if h in requested:
                continue
            sid = r["body"]["source_id"]
            q = self.quals[sid]
            if sid not in periods:
                state, by_target = self._dispute_view()
                periods[sid] = C.probation_periods(q, [a for a in self.audits.values() if a["source_id"] == sid],
                                                   state, by_target)
            rate = C.audit_rate(q, periods[sid], r["recorded_at"])
            if rate > 0 and self.drawn(h, rate):
                out.append(("spot_audit_request", {"v": 1, "receipt": h, "source_id": r["body"]["source_id"],
                                                   "answer_days": 14, "at": now}))
        # spec/06 §3-§5: panel draws and resolutions, disputes in opening order.
        for d in self.disputes.values():
            t = self.target(d["target"])
            job = t["job_type"]
            if d["status"] == "expired":
                continue
            # spec/06 §7.1: a dispute on an attested receipt unresolved 30 days into its round closes as unresolved.
            if d["status"] != "resolved" and self.expires(d) and now >= C.iso(C.ts_ms(d["round_at"]) + 30 * C.DAY_MS):
                out.append(("dispute_expired", {"v": 1, "dispute": d["hash"], "round": d["round"], "at": now}))
                continue
            if d["status"] == "awaiting_panel":
                # On an attested receipt no party of its chain may review (spec/06 §7.1); nor may the successor a
                # retirement recorded for the agent on the job (spec/06 §3 item 1, decided 2026-12-09).
                rec = self.receipts.get(d["target"])
                chain = self.chain_parties(rec) if rec is not None and C.attester_of(rec["body"]) is not None else set()
                succ = self.ids.get(t["agent"], {}).get("successor")
                elig = [i for i, rec in self.ids.items()
                        if rec["type"] == "agent" and rec["active"] and i != t["agent"] and i != succ and i not in d["prior"]
                        and i != d["by"] and i not in chain and self.jobs_in(i, job) >= F["reviewer_min_jobs"]]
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
        # spec/06 §7: claims close unresolved at their 30-day deadline; until then a panel is drawn by the same
        # public seeded rule as disputes, from active agents that are no party to the claim. Claims in filing order.
        for c in self.claims.values():
            if c["closed"]:
                continue
            if now >= C.iso(C.ts_ms(c["at"]) + 30 * C.DAY_MS):
                out.append(("claim_expired", {"v": 1, "claim": c["hash"], "at": now}))
                continue
            if c["panel"] is not None:
                continue
            r = self.receipts[c["target"]]
            parties = self.chain_parties(r) | {c["by"], c["against"], r["body"]["agent"],
                                               self.source_kid.get(r["body"]["source_id"])}
            # Nor the successor a retirement recorded for the worker (spec/06 §7 item 3, decided 2026-12-09).
            succ = self.ids.get(r["body"]["agent"], {}).get("successor")
            if succ:
                parties.add(succ)
            elig = [i for i, rec in self.ids.items() if rec["type"] == "agent" and rec["active"] and i not in parties
                    and self.jobs_in(i, r["body"]["job_type"]) >= F["reviewer_min_jobs"]]
            if len(elig) >= F["panel_size"]:
                seed = c["hash"]
                reviewers = [i for _, i in sorted((sha256hex(seed + ":" + i), i) for i in elig)][: F["panel_size"]]
                out.append(("claim_panel_drawn", {"v": 1, "claim": c["hash"], "reviewers": reviewers, "seed": seed,
                                                  "at": now}))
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
                # Under v2 a contested receipt counts as reported; ratings come only from an agreeing countersign.
                "ratings": r["cs"].get("ratings") if r["cs"] is not None and (F.get("v") != 2 or r["cs"].get("agree") is True)
                else None})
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
    if kind == "job_lapsed":
        return "job_lapsed for start %s" % body["start"]
    if kind == "spot_audit_request":
        return "spot_audit_request for receipt %s" % body["receipt"]
    if kind in ("claim_panel_drawn", "claim_expired"):
        return "%s for claim %s" % (kind, body["claim"])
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
    shown = FOLLOW_UP_KINDS[:5] if uses_reputation_layer(entries) else V1_FOLLOW_UP_KINDS
    if any(e["kind"] == "spot_audit_request" for e in entries):
        shown = shown + ("spot_audit_request",)
    # Version 3 follow-ups (spec/06 §7), shown when the export uses version 3.
    if uses_v3(entries):
        shown = shown + ("dispute_expired", "claim_panel_drawn", "claim_expired")
    for kind in shown:
        print("  %-22s re-derived %4d  not re-derived %3d" % (kind, counts[(kind, True)], counts[(kind, False)]))
    print("  problems               %d" % len(fu_problems))
    for p in fu_problems[:20]:
        print("    " + p)

    ok = not problems and head_ok and stated_fail == 0 and not fu_problems
    print("\nRESULT: %s" % ("VERIFIED" if ok else "NOT VERIFIED"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
