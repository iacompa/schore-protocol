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
"""

import copy
import hashlib
import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import schore as S  # noqa: E402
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

    bad = [n for n, ok in results if not ok]
    print("controls passed %d / %d" % (len(results) - len(bad), len(results)))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
