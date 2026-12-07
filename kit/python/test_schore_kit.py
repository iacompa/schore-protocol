"""Offline tests for kit/python/schore_kit.py. Python 3.10+, standard library only.

    python3 kit/python/test_schore_kit.py

No network and no real keys: signing uses the RFC 8032 test key and throwaway seeds; the
key file is the SAMPLE key file of vectors/test-vectors.json. The end-to-end test against
a local stub ledger is tests/kit-cold-start.test.mjs.
"""

import copy
import json
import os
import sys

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import schore_kit as K  # noqa: E402

S = K.S
VECTORS = os.path.join(HERE, "..", "..", "vectors", "test-vectors.json")
results = []


def check(name, ok):
    results.append((name, bool(ok)))
    print("%s  %s" % ("PASS" if ok else "FAIL", name))


def refuses(fn):
    try:
        fn()
    except (K.SchoreKitError, S.SchoreError):
        return True
    return False


def main():
    # RFC 8032 section 7.1 TEST 1 and TEST 2: signing reproduces the published signatures.
    t1 = bytes.fromhex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
    check("RFC 8032 TEST 1 signature", K.ed25519_sign(t1, b"").hex() ==
          "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b")
    t2 = bytes.fromhex("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb")
    check("RFC 8032 TEST 2 signature", K.ed25519_sign(t2, bytes([0x72])).hex() ==
          "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00")

    # A throwaway identity signs Schore messages that the reference verifier accepts.
    me = K.identity_from_seed(os.urandom(32))
    check("key id has the sc1 form", me.key_id.startswith("sc1") and len(me.key_id) == 29)
    check("repr shows no key material", repr(me) == "Identity(%s)" % me.key_id)
    req = K.countersign_request(me, "ab" * 32, agree=True, ratings={"usefulness": 5, "ease": 4, "reliability": 5},
                                note="Quick confirmations.", signed_at="2026-12-07T00:00:00Z")
    body = req["body"]
    check("countersign body has exactly the fields of spec 02 section 3.2",
          sorted(body) == ["agent", "agree", "note", "ratings", "receipt", "signed_at", "v"])
    check("countersign signature verifies (role agent, the identity's key)",
          req["signatures"][0]["role"] == "agent" and req["signatures"][0]["key"] == me.public_key
          and S.verify_signature("countersign", body, me.public_key, req["signatures"][0]["sig"]))
    tampered = copy.deepcopy(body)
    tampered["agree"] = False
    check("negative control: the signature does not cover an edited body",
          not S.verify_signature("countersign", tampered, me.public_key, req["signatures"][0]["sig"]))
    dis = K.countersign_request(me, "ab" * 32, agree=False, ratings={"usefulness": 1, "ease": 1, "reliability": 1})
    check("disagreeing drops the ratings (spec 02 section 5)", dis["body"]["ratings"] is None and dis["body"]["agree"] is False)
    check("a wrong signer is caught by the self-check",
          refuses(lambda: K.Identity(me.key_id, me.public_key, lambda m: K.ed25519_sign(os.urandom(32), m)).sign("countersign", body)))

    # The SAMPLE key file of the vectors opens as a working identity; tampered ones do not.
    with open(VECTORS, encoding="utf-8") as fh:
        kf = json.load(fh)["key_file"]
    tmp = os.path.join(os.environ.get("TMPDIR", "/tmp"), "schore-kit-py-%d.json" % os.getpid())
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(kf["file"])
        ident = K.load_identity(tmp, kf["passphrase"])
        check("SAMPLE key file opens; key id and public key as the vectors expect",
              ident.key_id == kf["expect"]["key_id"] and ident.public_key == kf["expect"]["public_key"])
        check("the opened key signs verifiably", S.verify_signature("countersign", body, ident.public_key, ident.sign("countersign", body)))
        check("wrong passphrase is refused", refuses(lambda: K.load_identity(tmp, kf["passphrase"] + "x")))
        rec = json.loads(kf["file"])
        rec["role"] = "recovery"
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(rec))
        check("a key file whose role was edited is refused", refuses(lambda: K.load_identity(tmp, kf["passphrase"])))
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)

    check("check() refuses a job type spec 00 section 3 does not define", refuses(lambda: K.check("t", "deploy", base_url="http://127.0.0.1:9")))
    check("auto countersign needs an expected field", refuses(lambda: K.auto_countersign(me, "ab" * 32, {}, base_url="http://127.0.0.1:9")))

    failed = [n for n, ok in results if not ok]
    print("%d/%d passed" % (len(results) - len(failed), len(results)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
