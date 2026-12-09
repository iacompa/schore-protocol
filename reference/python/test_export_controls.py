"""Negative controls for verify_export.py: tampered copies of an export MUST fail.

Usage:  python3 reference/python/test_export_controls.py [EXPORT]
EXPORT is a file or URL (default vectors/sample-ledger.ndjson, SAMPLE DATA). Nothing
is written to disk; every tampered copy lives in memory.

Controls:
  - the untouched export passes (positive twin)
  - one signature byte flipped          -> layer 1 must fail
  - one receipt body field changed      -> layer 1 must fail
  - one entry deleted from the middle   -> layer 1 must fail
  - a countersign appended for a real receipt, correctly hashed and validly
    signed, but by a fresh key that is not the receipt's agent
                                        -> layer 1 passes, layer 2 must fail
  Operator follow-ups (layer 3), each signed with the SAMPLE operator key (derived
  from a public label, so it protects nothing) and correctly hashed:
  - a forged panel: the first panel_drawn with its reviewers reordered
  - an early lapse: a countersign window lapsed 13 days after its receipt
  - a skipped lapse: the chain stops where a countersign_lapsed was due
  - a skipped panel draw: the chain stops at the dispute that needed one
  - a countersign by the receipt's own agent after its window lapsed
                                        -> layers 1 pass; layer 2 or 3 must fail
  Succession (drift row 84):
  - the sample chain cut after its retirement, with the successor signature removed (rehashed)
                                        -> layer 1 passes, layer 2 must fail
  - a retirement naming no successor, recovery signature only
                                        -> layers 1-2 pass (positive twin)
"""

import copy
import hashlib
import json
import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import schore as S  # noqa: E402
import scores as C  # noqa: E402
import verify_export as V  # noqa: E402


def ed25519_sign(seed, msg):
    """RFC 8032 §5.1.6 signing. Test-only: used to build a forged-but-valid entry."""
    h = hashlib.sha512(seed).digest()
    a = int.from_bytes(h[:32], "little")
    a &= (1 << 254) - 8
    a |= 1 << 254
    A = S._point_compress(S._scalar_mult(a, S.BASE))
    r = S._sha512_int(h[32:] + msg) % S.L
    R = S._point_compress(S._scalar_mult(r, S.BASE))
    k = S._sha512_int(R + A + msg) % S.L
    return R + ((r + k * a) % S.L).to_bytes(32, "little"), A


def sample_seed(name):
    """SAMPLE key seeds of vectors/generate-sample-ledger.mjs: SHA-256 of a public label."""
    return hashlib.sha256(("schore-sample-ledger/v1:" + name).encode("utf-8")).digest()


def append(entries, kind, body, seed, role, recorded_at=None):
    sig, pub = ed25519_sign(seed, S.message(kind, body))
    entries.append({"seq": 0, "kind": kind, "recorded_at": recorded_at or entries[-1]["recorded_at"], "body": body,
                    "signatures": [{"role": role, "key": S.b64url_encode(pub), "sig": S.b64url_encode(sig)}],
                    "prev_hash": "", "entry_hash": ""})
    rehash(entries)
    return S.b64url_encode(pub)


def followup_problems(entries):
    return V.layer3(entries)[1]


def stated_failures(entries):
    b, _ = V.layer2(entries)
    return sum(bad for basis, ok, bad, ex in b.rules.values() if basis.startswith("STATED"))


def rehash(entries):
    prev = S.GENESIS_PREV_HASH
    for i, e in enumerate(entries):
        e["seq"] = i + 1
        e["prev_hash"] = prev
        e["entry_hash"] = S.entry_hash(prev, e["seq"], e["kind"], e["recorded_at"], e["body"], e["signatures"])
        prev = e["entry_hash"]


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else os.path.normpath(V.DEFAULT_EXPORT)
    base = [S.parse_json(ln) for ln in V.fetch(src).splitlines() if ln.strip()]
    results = []

    def record(name, ok):
        results.append((name, ok))
        print("  %-66s %s" % (name, "ok" if ok else "FAILED"))

    _, p = S.verify_chain(base)
    record("untouched export: layer 1 clean, layer 2 stated rules clean", not p and stated_failures(base) == 0)

    t = copy.deepcopy(base)
    i = next(j for j, e in enumerate(t) if e["kind"] == "countersign")
    sig = bytearray(S.b64url_decode(t[i]["signatures"][0]["sig"], 64))
    sig[10] ^= 1
    t[i]["signatures"][0]["sig"] = S.b64url_encode(bytes(sig))
    record("flipped signature byte detected", len(S.verify_chain(t)[1]) > 0)

    t = copy.deepcopy(base)
    i = next(j for j, e in enumerate(t) if e["kind"] == "receipt")
    t[i]["body"]["tool_calls"] += 1
    record("edited receipt body detected", len(S.verify_chain(t)[1]) > 0)

    t = copy.deepcopy(base)
    del t[len(t) // 2]
    record("deleted middle entry detected", len(S.verify_chain(t)[1]) > 0)

    # Forged countersign: valid signature, valid chain, wrong key for the role.
    t = copy.deepcopy(base)
    rec = next(e for e in t if e["kind"] == "receipt")
    seed = hashlib.sha256(b"schore python impl test-only throwaway seed").digest()
    body = {"v": 1, "receipt": rec["entry_hash"], "agent": rec["body"]["agent"], "agree": False,
            "ratings": None, "note": None, "signed_at": t[-1]["recorded_at"]}
    sig, pub = ed25519_sign(seed, S.message("countersign", body))
    t.append({"seq": 0, "kind": "countersign", "recorded_at": t[-1]["recorded_at"], "body": body,
              "signatures": [{"role": "agent", "key": S.b64url_encode(pub), "sig": S.b64url_encode(sig)}],
              "prev_hash": "", "entry_hash": ""})
    rehash(t)
    _, p = S.verify_chain(t)
    record("forged countersign: layer 1 passes (it is validly signed)", not p)
    record("forged countersign: layer 2 refuses the key for role agent", stated_failures(t) > 0)

    # ---- operator follow-ups ----
    op_seed = sample_seed("operator")
    record("sample operator seed reproduces the genesis operator key",
           S.b64url_encode(S.ed25519_public_from_seed(op_seed)) == base[0]["body"]["operator_key"])
    record("untouched export: layer 3 clean", followup_problems(base) == [])

    i = next(j for j, e in enumerate(base) if e["kind"] == "panel_drawn")
    t = copy.deepcopy(base[:i])
    body = dict(base[i]["body"], reviewers=list(reversed(base[i]["body"]["reviewers"])))
    append(t, "panel_drawn", body, op_seed, "operator", base[i]["recorded_at"])
    p3 = followup_problems(t)
    record("forged panel: layers 1-2 pass", not S.verify_chain(t)[1] and stated_failures(t) == 0)
    record("forged panel: layer 3 refuses it", any("seq %d (panel_drawn): not the follow-up" % (i + 1) in x for x in p3))
    twin = copy.deepcopy(base[: i + 1])
    record("forged panel twin: the true panel in the same place passes layer 3", followup_problems(twin) == [])

    settled = {e["body"]["receipt"] for e in base if e["kind"] in ("countersign", "countersign_lapsed")}
    awaiting = [e for e in base if e["kind"] == "receipt" and e["entry_hash"] not in settled][-1]
    t = copy.deepcopy(base)
    # The receipt's own window (its terms; it has no extensions), lapsed one day early.
    days = awaiting["body"]["terms"]["countersign_days"]
    at = C.iso(C.ts_ms(awaiting["recorded_at"]) + (days - 1) * C.DAY_MS)
    append(t, "countersign_lapsed", {"v": 1, "receipt": awaiting["entry_hash"], "agent": awaiting["body"]["agent"],
                                     "window_days": days, "at": at}, op_seed, "operator", at)
    record("early lapse: layer 1 passes", not S.verify_chain(t)[1])
    rules, _ = V.layer2(t)
    record("early lapse: layer 2 refuses it (before the deadline), and only for that",
           rules.rules["countersign_lapsed: at is at or after the deadline"][2] == 1
           and rules.rules["countersign_lapsed: window_days is the receipt's window"][2] == 0)
    record("early lapse: layer 3 refuses it", any("(countersign_lapsed): not the follow-up" in x for x in followup_problems(t)))

    j = next(k for k, e in enumerate(base) if e["kind"] == "countersign_lapsed")
    lapsed = base[j]["body"]["receipt"]
    t = copy.deepcopy(base[:j])
    p3 = followup_problems(t)
    record("skipped lapse: layers 1-2 pass", not S.verify_chain(t)[1] and stated_failures(t) == 0)
    record("skipped lapse: layer 3 reports it missing",
           any("missing follow-up countersign_lapsed for receipt %s" % lapsed in x for x in p3))
    record("skipped lapse twin: with the lapse in place layer 3 is clean", followup_problems(copy.deepcopy(base[: j + 1])) == [])

    t = copy.deepcopy(base[:i])
    record("skipped panel draw: layer 3 reports it missing",
           any("missing follow-up panel_drawn for dispute %s" % base[i]["body"]["dispute"] in x for x in followup_problems(t)))

    t = copy.deepcopy(base)
    agent = base[j]["body"]["agent"]
    names = ["reviewer-1", "reviewer-2", "reviewer-3", "subject", "helper", "retiring", "successor", "exposed", "org", "test-runner"]
    seed = next(sample_seed(n + ":working") for n in names
                if S.key_id(S.ed25519_public_from_seed(sample_seed(n + ":working"))) == agent)
    append(t, "countersign", {"v": 1, "receipt": lapsed, "agent": agent, "agree": True, "ratings": None, "note": None,
                              "signed_at": t[-1]["recorded_at"]}, seed, "agent")
    record("countersign after lapse: layer 1 passes", not S.verify_chain(t)[1])
    record("countersign after lapse: layer 2 refuses it", stated_failures(t) > 0)

    # ---- succession needs the successor's own signature (drift row 84, 2026-12-07) ----
    i = next(j for j, e in enumerate(base) if e["kind"] == "retirement")
    record("sample retirement names a successor and carries its signature",
           base[i]["body"].get("successor") is not None
           and [s.get("role") for s in base[i]["signatures"]] == ["recovery", "successor"])
    # The chain ends at the retirement, so re-hashing cannot break later references.
    t = copy.deepcopy(base[:i + 1])
    record("the chain up to the retirement verifies (control)", not S.verify_chain(t)[1] and stated_failures(t) == 0)
    t[i]["signatures"] = [s for s in t[i]["signatures"] if s.get("role") != "successor"]
    rehash(t)
    rules, _ = V.layer2(t)
    record("unsigned successor link: layer 1 passes", not S.verify_chain(t)[1])
    record("unsigned successor link: layer 2 refuses it, and only for that",
           stated_failures(t) == 1
           and rules.rules["retirement: a named successor signs with its own working key"][2] == 1)
    t = copy.deepcopy(base[:i])
    append(t, "retirement", dict(base[i]["body"], successor=None), sample_seed("retiring:recovery"), "recovery",
           base[i]["recorded_at"])
    record("retirement with no successor, recovery signature only: layers 1-2 pass",
           not S.verify_chain(t)[1] and stated_failures(t) == 0)
    # Self-succession: the retiring identity names itself and co-signs with its own working key.
    t = copy.deepcopy(base[:i])
    self_body = dict(base[i]["body"], successor=base[i]["body"]["retired"])
    append(t, "retirement", self_body, sample_seed("retiring:recovery"), "recovery", base[i]["recorded_at"])
    sig, pub = ed25519_sign(sample_seed("retiring:working"), S.message("retirement", self_body))
    t[-1]["signatures"].append({"role": "successor", "key": S.b64url_encode(pub), "sig": S.b64url_encode(sig)})
    rehash(t)
    rules, _ = V.layer2(t)
    record("self-succession: layer 1 passes", not S.verify_chain(t)[1])
    record("self-succession: layer 2 refuses it (a different, active identity)",
           rules.rules["retirement: the successor is a different identity"][2] == 1
           and rules.rules["retirement: the successor is active"][2] == 0)

    # ---- the successor's panel exclusion (spec/06 §3 item 1; owner decision 2026-12-09) ----
    # vectors/successor-panel.json: a source disputes a retired agent's receipt; the draw leaves out the successor.
    vec = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "vectors", "successor-panel.json")))
    x, es = vec["expected"], vec["entries"]
    record("successor panel: the vector passes layers 1-3",
           not S.verify_chain(es)[1] and stated_failures(es) == 0 and followup_problems(es) == [])
    i = next(j for j, e in enumerate(es) if e["kind"] == "panel_drawn" and e["body"]["dispute"] == x["dispute"])
    record("successor panel: the drawn panel is the expected one, without the successor",
           es[i]["body"]["reviewers"] == x["panel"] and x["successor"] not in x["panel"])
    # A panel that keeps the successor in (the draw with no exclusion), validly signed by the vector's operator:
    # layers 1-2 pass, layer 3 refuses it as not the follow-up.
    t = copy.deepcopy(es[:i])
    append(t, "panel_drawn", dict(es[i]["body"], reviewers=x["panel_without_rule"]), sample_seed("spa-scn:operator"),
           "operator", es[i]["recorded_at"])
    record("successor panel: a panel with the successor on it passes layers 1-2",
           not S.verify_chain(t)[1] and stated_failures(t) == 0)
    record("successor panel: layer 3 refuses a panel with the successor on it",
           any("seq %d (panel_drawn): not the follow-up" % (i + 1) in p for p in followup_problems(t)))

    # ---- the same exclusion on claim panels (spec/06 §7 item 3; owner decision 2026-12-09) ----
    vec = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "vectors",
                                      "successor-claim-panel.json")))
    x, es = vec["expected"], vec["entries"]
    record("successor claim panel: the vector passes layers 1-3",
           not S.verify_chain(es)[1] and stated_failures(es) == 0 and followup_problems(es) == [])
    i = next(j for j, e in enumerate(es) if e["kind"] == "claim_panel_drawn" and e["body"]["claim"] == x["claim"])
    record("successor claim panel: the drawn panel is the expected one, without the successor",
           es[i]["body"]["reviewers"] == x["panel"] and x["successor"] not in x["panel"])
    t = copy.deepcopy(es[:i])
    append(t, "claim_panel_drawn", dict(es[i]["body"], reviewers=x["panel_without_rule"]),
           sample_seed("succ-claim:operator"), "operator", es[i]["recorded_at"])
    record("successor claim panel: a claim panel with the successor on it passes layers 1-2",
           not S.verify_chain(t)[1] and stated_failures(t) == 0)
    record("successor claim panel: layer 3 refuses a claim panel with the successor on it",
           any("seq %d (claim_panel_drawn): not the follow-up" % (i + 1) in p for p in followup_problems(t)))

    bad = [n for n, ok in results if not ok]
    print("controls passed %d / %d" % (len(results) - len(bad), len(results)))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
