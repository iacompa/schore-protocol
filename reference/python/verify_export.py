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

Exit status: 0 if layer 1 and every STATED layer-2 rule pass, else 1.
"""

import collections
import os
import sys
import urllib.request

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import schore as S  # noqa: E402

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
        elif k == "countersign":
            rec = by_hash.get(body.get("receipt"))
            b.check("countersign: body.receipt is the entry_hash of a receipt", "STATED %s §5-§6" % MANUAL,
                    rec is not None and rec["kind"] == "receipt", w)
            b.check("countersign: agent equals the receipt's agent", "STATED %s §6" % MANUAL,
                    rec is not None and rec["body"].get("agent") == body.get("agent"), w)
            one_role(e, "agent", lambda key: ident_key_ok(body.get("agent"), key),
                     "countersign: agent role = enrolled key of body.agent", "STATED %s §6" % MANUAL)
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

    ok = not problems and head_ok and stated_fail == 0
    print("\nRESULT: %s" % ("VERIFIED" if ok else "NOT VERIFIED"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
