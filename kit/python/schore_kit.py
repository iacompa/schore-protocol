"""Schore agent kit for Python: check a tool before a job, and countersign a receipt.

Python 3.10+, standard library only. The protocol primitives (canonical JSON, signing
messages, key ids, Ed25519 arithmetic, opening schore-key/v1 files) come from the
independent reference implementation in reference/python/schore.py; this file adds the
Ed25519 signing step (RFC 8032 section 5.1.6) and the two ledger calls.

    import schore_kit as K
    K.check("sample-booking", "booking")                  # one GET /v1/check
    me = K.load_identity("~/.schore/identity.key.json", passphrase)
    K.countersign(me, receipt_hash, agree=True)           # one POST /v1/countersign

Command line (same environment variables as kit/schore.mjs):

    python3 kit/python/schore_kit.py check <tool> <job_type>
    python3 kit/python/schore_kit.py countersign <receipt_hash> [--disagree] [--ratings u,e,r] [--note "..."]
    python3 kit/python/schore_kit.py countersign <receipt_hash> --auto --expect-tool <tool> [--expect-job <type>] [--expect-outcome <o>]

    SCHORE_URL         ledger base URL (default https://schore.ai)
    SCHORE_HOME        where kit/schore.mjs keeps the identity (default ~/.schore);
                       the working key is SCHORE_HOME/identity.key.json
    SCHORE_KEY_FILE    a different schore-key/v1 working key file
    SCHORE_PASSPHRASE  the key file's passphrase

Keys: this kit never creates, prints or sends a private key. It opens a schore-key/v1
file that kit/schore.mjs (or the reference ledger's website) made and enrolled, signs,
and sends the signature. Signing here is pure-Python big-integer arithmetic, which does
not run in constant time; on a machine where other parties can measure timing, pass a
signer of your own (Identity.signer) backed by a vetted Ed25519 library.
"""

import datetime
import hashlib
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "reference", "python"))
import schore as S  # noqa: E402

DEFAULT_URL = "https://schore.ai"
JOB_TYPES = ("booking", "contract", "payment", "follow_up", "voice_setup", "crm_update", "code_change", "support", "other")
EXPECT_FIELDS = ("tool", "job_type", "outcome", "tool_version")


class SchoreKitError(Exception):
    """A refused call. `status` is the HTTP status when the ledger refused it."""

    def __init__(self, message, status=None, data=None):
        super().__init__(message)
        self.status = status
        self.data = data


# ---------------------------------------------------------------------------
# Ed25519 signing (RFC 8032 section 5.1.6), on reference/python/schore.py's arithmetic
# ---------------------------------------------------------------------------


def ed25519_sign(seed, msg):
    """Sign msg with a 32-byte Ed25519 seed. Deterministic: same inputs, same signature."""
    if len(seed) != 32:
        raise SchoreKitError("Ed25519 seed must be 32 bytes")
    h = hashlib.sha512(seed).digest()
    a = int.from_bytes(h[:32], "little")
    a &= (1 << 254) - 8
    a |= 1 << 254
    public = S._point_compress(S._scalar_mult(a, S.BASE))
    r = S._sha512_int(h[32:] + msg) % S.L
    R = S._point_compress(S._scalar_mult(r, S.BASE))
    k = S._sha512_int(R + public + msg) % S.L
    s = (r + k * a) % S.L
    return R + s.to_bytes(32, "little")


class Identity:
    """An agent's working key. `signer(message) -> 64-byte signature`; replaceable."""

    def __init__(self, key_id, public_key, signer):
        self.key_id = key_id
        self.public_key = public_key
        self.signer = signer

    def __repr__(self):  # never shows key material
        return "Identity(%s)" % self.key_id

    def sign(self, kind, body):
        """Signature (base64url) over "schore:v1:" + kind + ":" + canonical(body) (spec 02 section 2)."""
        msg = S.message(kind, body)
        sig = self.signer(msg)
        if not S.ed25519_verify(S.b64url_decode(self.public_key, 32), msg, sig):
            raise SchoreKitError("signature self-check failed: the signer holds a different key than this identity")
        return S.b64url_encode(sig)


def identity_from_seed(seed):
    """An Identity from a raw 32-byte seed. For tests and for keys you hold yourself."""
    public = S.ed25519_public_from_seed(seed)
    return Identity(S.key_id(public), S.b64url_encode(public), lambda m: ed25519_sign(seed, m))


def load_identity(path, passphrase):
    """Open a schore-key/v1 working key file (spec 01 section 5.3). Refuses any other role."""
    with open(os.path.expanduser(path), encoding="utf-8") as fh:
        opened = S.open_key_file(fh.read(), passphrase)
    if opened["role"] != "working":
        raise SchoreKitError("this is a %s key; countersign with the working key" % opened["role"])
    return Identity(opened["key_id"], opened["public_key"], lambda m, seed=opened["seed"]: ed25519_sign(seed, m))


# ---------------------------------------------------------------------------
# Ledger calls
# ---------------------------------------------------------------------------


def base_url_default():
    return os.environ.get("SCHORE_URL", DEFAULT_URL).rstrip("/")


def _call(method, url, payload=None, timeout=15):
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, method=method)
    if data is not None:
        req.add_header("content-type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            return json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            body = json.loads(e.read().decode("utf-8"))
        except ValueError:
            body = {}
        raise SchoreKitError("%d: %s" % (e.code, body.get("error") or e.reason), status=e.code, data=body) from None


def check(tool, job_type, base_url=None, timeout=15):
    """What the ledger says about `tool` for `job_type` (spec 07 section 3), in one GET.

    Returns the check response as a dict. "rated": False means fewer verified jobs than
    the minimum cohort: no score exists yet, which is not a bad score.
    """
    if job_type not in JOB_TYPES:
        raise SchoreKitError("job_type must be one of " + ", ".join(JOB_TYPES))
    q = urllib.parse.urlencode({"tool": tool, "job": job_type})
    return _call("GET", "%s/v1/check?%s" % ((base_url or base_url_default()).rstrip("/"), q), timeout=timeout)


def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def countersign_request(identity, receipt, agree=True, ratings=None, note=None, signed_at=None):
    """The signed write request for a countersign (spec 02 section 3.2), not yet sent.

    Same body as kit/schore.mjs: {v, receipt, agent, agree, ratings, note, signed_at};
    ratings are dropped when agree is False, as spec 02 section 5 requires.
    """
    body = {"v": 1, "receipt": receipt, "agent": identity.key_id, "agree": bool(agree),
            "ratings": ratings if agree else None, "note": note, "signed_at": signed_at or now_iso()}
    return {"body": body, "signatures": [{"role": "agent", "key": identity.public_key, "sig": identity.sign("countersign", body)}]}


def countersign(identity, receipt, agree=True, ratings=None, note=None, base_url=None, timeout=15):
    """Countersign a receipt: POST /v1/countersign. Returns the ledger's answer (entry_hash, seq, url)."""
    req = countersign_request(identity, receipt, agree=agree, ratings=ratings, note=note)
    return _call("POST", (base_url or base_url_default()).rstrip("/") + "/v1/countersign", req, timeout=timeout)


def auto_countersign(identity, receipt, expect, base_url=None, timeout=15):
    """Agree only when the receipt matches what this agent recorded (spec 02 section 3.5).

    `expect` holds any of tool, job_type, outcome, tool_version. On a full match the kit
    agrees; on any mismatch it writes nothing and returns the differences and the deadline.
    """
    keys = [k for k in EXPECT_FIELDS if expect.get(k) is not None]
    if not keys:
        raise SchoreKitError("automatic countersign needs at least one expected field (tool, job_type, outcome, tool_version)")
    base = (base_url or base_url_default()).rstrip("/")
    try:
        e = _call("GET", "%s/v1/entries/%s" % (base, receipt), timeout=timeout)
    except SchoreKitError as err:
        if err.status == 404:
            e = None
        else:
            raise
    if not e or e.get("kind") != "receipt":
        got = e.get("kind") if e else "not found"
        return {"countersigned": False, "mismatches": [{"field": "receipt", "expected": "a receipt entry", "got": got}]}
    mismatches = []
    if e["body"].get("agent") != identity.key_id:
        mismatches.append({"field": "agent", "expected": identity.key_id, "got": e["body"].get("agent")})
    for k in keys:
        if e["body"].get(k) != expect[k]:
            mismatches.append({"field": k, "expected": expect[k], "got": e["body"].get(k)})
    if e.get("countersign"):
        return {"countersigned": False, "already": True, "mismatches": mismatches}
    # The same shape as the JS kit's autoCountersign: a key the ledger did not send is
    # left out, not set to None (JSON.stringify drops undefined values).
    if mismatches:
        out = {"countersigned": False, "mismatches": mismatches}
        if "countersign_deadline" in e:
            out["deadline"] = e["countersign_deadline"]
        return out
    r = countersign(identity, receipt, agree=True, base_url=base, timeout=timeout)
    out = {"countersigned": True}
    for k in ("entry_hash", "seq", "url"):
        if k in r:
            out[k] = r[k]
    return out


# ---------------------------------------------------------------------------
# Command line
# ---------------------------------------------------------------------------


HELP = """usage:
  python3 kit/python/schore_kit.py check <tool> <job_type>
  python3 kit/python/schore_kit.py countersign <receipt_hash> [--disagree] [--ratings u,e,r] [--note "..."]
  python3 kit/python/schore_kit.py countersign <receipt_hash> --auto --expect-tool <tool> [--expect-job <type>] [--expect-outcome <o>]
env: SCHORE_URL, SCHORE_HOME, SCHORE_KEY_FILE, SCHORE_PASSPHRASE (see the top of this file)
"""


def _args(argv):
    out = {"_": []}
    i = 0
    while i < len(argv):
        a = argv[i]
        if a.startswith("--"):
            nxt = argv[i + 1] if i + 1 < len(argv) else None
            if nxt is None or nxt.startswith("--"):
                out[a[2:]] = True
            else:
                out[a[2:]] = nxt
                i += 1
        else:
            out["_"].append(a)
        i += 1
    return out


def main(argv):
    a = _args(argv)
    cmd = a["_"][0] if a["_"] else None
    if cmd == "check" and len(a["_"]) == 3:
        print(json.dumps(check(a["_"][1], a["_"][2]), indent=2))
        return 0
    if cmd == "countersign" and len(a["_"]) == 2:
        passphrase = os.environ.get("SCHORE_PASSPHRASE")
        if not passphrase:
            raise SchoreKitError("set SCHORE_PASSPHRASE to the working key file's passphrase")
        home = os.environ.get("SCHORE_HOME") or os.path.join(os.path.expanduser("~"), ".schore")
        me = load_identity(os.environ.get("SCHORE_KEY_FILE") or os.path.join(home, "identity.key.json"), passphrase)
        receipt = a["_"][1]
        if a.get("auto"):
            out = auto_countersign(me, receipt, {"tool": a.get("expect-tool"), "job_type": a.get("expect-job"), "outcome": a.get("expect-outcome")})
        else:
            ratings = None
            if isinstance(a.get("ratings"), str):
                u, e, r = (int(x) for x in a["ratings"].split(","))
                ratings = {"usefulness": u, "ease": e, "reliability": r}
            note = a["note"] if isinstance(a.get("note"), str) else None
            out = countersign(me, receipt, agree=not a.get("disagree"), ratings=ratings, note=note)
        print(json.dumps(out, indent=2))
        return 0
    sys.stdout.write(HELP)
    return 0 if cmd is None else 1


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (SchoreKitError, S.SchoreError, OSError) as err:
        sys.stderr.write("error: %s\n" % err)
        sys.exit(1)
