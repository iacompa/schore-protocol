"""Run the Python implementation against vectors/test-vectors.json.

Usage:  python3 reference/python/test_vectors.py [path/to/test-vectors.json]

Every check prints nothing on success; failures are listed. A summary of
counts is printed at the end. Exit status is 0 only if every check passed.

Three groups of checks:
  1. Known-answer tests from the primitives' own standards (FIPS 197,
     SP 800-38D, RFC 8032), so the crypto is checked independently of
     the Schore vectors.
  2. The Schore vectors: byte-for-byte equality and successful verification.
  3. Negative controls: inputs that MUST fail. If any of these passes, the
     implementation is accepting everything and the positive results above
     mean nothing.
"""

import copy
import json
import os
import sys
import unicodedata

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import schore as S  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_VECTORS = os.path.join(HERE, "..", "..", "vectors", "test-vectors.json")

counts = {}
failures = []


def check(group, name, ok):
    total, passed = counts.get(group, (0, 0))
    counts[group] = (total + 1, passed + (1 if ok else 0))
    if not ok:
        failures.append("%s: %s" % (group, name))


def refuses(fn):
    """True if fn() raises SchoreError (a refusal); returns (bool, message)."""
    try:
        fn()
    except S.SchoreError as exc:
        return True, str(exc)
    return False, None


def flip(b, i=0):
    b = bytearray(b)
    b[i] ^= 0x01
    return bytes(b)


# --- helpers used only by negative controls: GCM encryption --------------


def gcm_encrypt(key, iv, pt, aad):
    rk = S._aes256_expand_key(key)
    out = bytearray()
    counter = 2
    for i in range(0, len(pt), 16):
        ks = S._aes_encrypt_block(rk, list(iv + counter.to_bytes(4, "big")))
        out += bytes(a ^ b for a, b in zip(pt[i : i + 16], ks))
        counter += 1
    h = int.from_bytes(S._aes_encrypt_block(rk, [0] * 16), "big")
    s = S._ghash(h, aad, bytes(out))
    tag = bytes(a ^ b for a, b in zip(s.to_bytes(16, "big"), S._aes_encrypt_block(rk, list(iv + b"\x00\x00\x00\x01"))))
    return bytes(out) + tag


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_VECTORS
    with open(path, "r", encoding="utf-8") as fh:
        v = S.parse_json(fh.read())

    # ------------------------------------------------------------------
    # 1. Known-answer tests for the primitives
    # ------------------------------------------------------------------
    g = "1 primitive KATs"
    # FIPS 197 Appendix C.3 (AES-256).
    check(g, "FIPS 197 C.3", S.aes256_encrypt_block(bytes(range(32)), bytes.fromhex("00112233445566778899aabbccddeeff")).hex()
          == "8ea2b7ca516745bfeafc49904b496089")
    # GCM spec (McGrew & Viega) test case 14: K=0^256, IV=0^96, P=0^128.
    ct = bytes.fromhex("cea7403d4d606b6e074ec5d3baf39d18") + bytes.fromhex("d0d1c8a799996bf0265b98b5d48ab919")
    try:
        check(g, "GCM TC14 decrypt", S.aes256_gcm_decrypt(bytes(32), bytes(12), ct, b"") == bytes(16))
    except S.SchoreError:
        check(g, "GCM TC14 decrypt", False)
    # GCM test case 13: empty plaintext, tag only.
    try:
        check(g, "GCM TC13 tag", S.aes256_gcm_decrypt(bytes(32), bytes(12), bytes.fromhex("530f8afbc74536b9a963b4f1c4cb738b"), b"") == b"")
    except S.SchoreError:
        check(g, "GCM TC13 tag", False)
    # RFC 8032 §7.1 TEST 1 (empty message).
    seed = bytes.fromhex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
    pub = bytes.fromhex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
    sig = bytes.fromhex("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b")
    check(g, "RFC 8032 TEST 1 pubkey", S.ed25519_public_from_seed(seed) == pub)
    check(g, "RFC 8032 TEST 1 verify", S.ed25519_verify(pub, b"", sig))

    # ------------------------------------------------------------------
    # 2. Schore vectors
    # ------------------------------------------------------------------
    pk_b64 = v["public_key"]
    pk = S.b64url_decode(pk_b64, 32)
    check("2a key id", "top-level key_id", S.key_id(pk) == v["key_id"])

    for it in v["items"]:
        n = it["kind"]
        check("2b canonical strings", n, S.canonical(it["body"]) == it["canonical"])
        check("2c message hex", n, S.message(it["kind"], it["body"]).hex() == it["message_hex"])
        check("2d item signatures", n, S.verify_signature(it["kind"], it["body"], pk_b64, it["signature"]))

    chain = v["chain"]
    prev = S.GENESIS_PREV_HASH
    for e in chain:
        n = "seq %d" % e["seq"]
        check("2e chain prev_hash", n, e["prev_hash"] == prev)
        h = S.entry_hash(prev, e["seq"], e["kind"], e["recorded_at"], e["body"], e["signatures"])
        check("2f chain entry hashes", n, h == e["entry_hash"])
        for s in e["signatures"]:
            check("2g chain signatures", n, S.verify_signature(e["kind"], e["body"], s["key"], s["sig"]))
        prev = h
    head, problems = S.verify_chain(chain)
    check("2h verify_chain()", "whole chain", not problems and head == chain[-1]["entry_hash"])

    kf = v["key_file"]
    exp = kf["expect"]
    try:
        r = S.open_key_file(kf["file"], kf["passphrase"])
        check("2i key file opens", "NFC passphrase",
              r["key_id"] == exp["key_id"] and r["public_key"] == exp["public_key"] and r["role"] == exp["role"])
        sample_seed = r["seed"]
    except S.SchoreError as exc:
        check("2i key file opens", "NFC passphrase (%s)" % exc, False)
        sample_seed = None
    nfd = bytes.fromhex(kf["passphrase_nfd_hex"])
    # Prove the NFD input really differs from the NFC bytes, so this check is not a repeat.
    check("2i key file opens", "NFD bytes differ from NFC bytes", nfd != kf["passphrase"].encode("utf-8")
          and unicodedata.normalize("NFC", nfd.decode("utf-8")) == kf["passphrase"])
    try:
        r = S.open_key_file(kf["file"], nfd)
        check("2i key file opens", "NFD passphrase", r["key_id"] == exp["key_id"] and r["public_key"] == exp["public_key"])
    except S.SchoreError as exc:
        check("2i key file opens", "NFD passphrase (%s)" % exc, False)

    for case in kf["must_refuse"]:
        ok, msg = refuses(lambda: S.open_key_file(case["file"], case["passphrase"]))
        check("2j must_refuse", case["why"], ok)
        print("  refused [%s]: %s" % (case["why"], msg))

    # ------------------------------------------------------------------
    # 3. Negative controls (each MUST fail / be refused)
    # ------------------------------------------------------------------
    g = "3 negative controls"
    for it in v["items"]:
        sig = S.b64url_decode(it["signature"], 64)
        for pos in (0, 31, 32, 63):  # bytes in R and in S
            check(g, "flipped sig byte %d (%s)" % (pos, it["kind"]),
                  not S.verify_signature(it["kind"], it["body"], pk_b64, S.b64url_encode(flip(sig, pos))))
        check(g, "wrong kind (%s)" % it["kind"], not S.verify_signature(it["kind"] + "x", it["body"], pk_b64, it["signature"]))
        body2 = copy.deepcopy(it["body"])
        body2["__extra"] = 1
        check(g, "edited body (%s)" % it["kind"], not S.verify_signature(it["kind"], body2, pk_b64, it["signature"]))
        check(g, "other public key (%s)" % it["kind"],
              not S.verify_signature(it["kind"], it["body"], kf["expect"]["public_key"], it["signature"]))
        # Malleability: S + L is the same scalar mod L but must be refused (RFC 8032 requires S < L).
        s_int = int.from_bytes(sig[32:], "little") + S.L
        if s_int < 2**256:
            check(g, "S+L malleated sig (%s)" % it["kind"],
                  not S.verify_signature(it["kind"], it["body"], pk_b64, S.b64url_encode(sig[:32] + s_int.to_bytes(32, "little"))))
    check(g, "RFC 8032 TEST 1 with 1-byte message", not S.ed25519_verify(pub, b"\x00", bytes.fromhex(
        "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b")))

    # Canonical JSON refusals and order independence.
    check(g, "float refused", refuses(lambda: S.canonical({"a": 1.5}))[0])
    check(g, "1.0 refused (float, even if integral)", refuses(lambda: S.canonical(S.parse_json('{"a":1.0}')))[0])
    check(g, "unsafe integer refused", refuses(lambda: S.canonical(2**53))[0])
    check(g, "duplicate key refused", refuses(lambda: S.parse_json('{"a":1,"a":2}'))[0])
    check(g, "lone surrogate refused", refuses(lambda: S.canonical(S.parse_json('"\\ud800"')))[0])
    nested = v["items"][2]
    reordered = S.parse_json(json.dumps(nested["body"], sort_keys=True, indent=3))
    check("2b canonical strings", "nested_example after re-ordering input keys", S.canonical(reordered) == nested["canonical"])
    check(g, "control char escaped as \\u001f", S.canonical("\x1f") == '"\\u001f"')
    # RFC 8785 §3.2.3 sorts keys by UTF-16 code units, which differs from
    # code-point order only when a key outside the BMP (here U+1F9FE) meets a
    # key in U+E000..U+FFFF (here U+FB01). The published vectors do not cover
    # this case, so it is checked here against the RFC rule itself.
    check(g, "UTF-16 key order (not code-point order)",
          S.canonical({"ﬁ": 1, "\U0001f9fe": 2}) == '{"\U0001f9fe":2,"ﬁ":1}')

    # Chain tampering.
    t = copy.deepcopy(chain)
    t[1]["body"]["entries"] = 2
    check(g, "tampered body in chain detected", len(S.verify_chain(t)[1]) > 0)
    t = copy.deepcopy(chain)
    t[1], t[2] = t[2], t[1]
    check(g, "reordered chain detected", len(S.verify_chain(t)[1]) > 0)
    t = copy.deepcopy(chain)
    t[2]["prev_hash"] = "0" * 64
    check(g, "broken prev_hash detected", len(S.verify_chain(t)[1]) > 0)
    t = copy.deepcopy(chain)
    t[0]["signatures"][0]["role"] = "source"
    check(g, "edited signature role (hashed) detected", len(S.verify_chain(t)[1]) > 0)

    # Key-file refusals beyond the published must_refuse list.
    base = S.parse_json(kf["file"])
    pw = kf["passphrase"]

    def variant(**edits):
        f = copy.deepcopy(base)
        for k, val in edits.items():
            if "." in k:
                a, b = k.split(".")
                f[a][b] = val
            else:
                f[k] = val
        return f

    for name, f in [
        ("format v2", variant(format="schore-key/v2")),
        ("iterations above 10,000,000", variant(**{"kdf.iterations": 10_000_001})),
        ("iterations as string", variant(**{"kdf.iterations": "600000"})),
        ("salt 15 bytes", variant(**{"kdf.salt": S.b64url_encode(bytes(15))})),
        ("iv 16 bytes", variant(**{"cipher.iv": S.b64url_encode(bytes(16))})),
        ("identity edited", variant(identity="sc1aaaaaaaaaaaaaaaaaaaaaaaaaa")),
        ("key_id edited", variant(key_id="sc1aaaaaaaaaaaaaaaaaaaaaaaaaa")),
        ("wrong passphrase (empty)", None),
    ]:
        if f is None:
            ok, _ = refuses(lambda: S.open_key_file(kf["file"], ""))
        else:
            ok, _ = refuses(lambda f=f: S.open_key_file(f, pw))
        check(g, "key file: " + name, ok)

    # §3.3: wrong passphrase, edited header and damaged file give ONE message.
    msgs = set()
    for case in kf["must_refuse"]:
        if "below 600000" in case["why"]:
            continue
        msgs.add(refuses(lambda: S.open_key_file(case["file"], case["passphrase"]))[1])
    check(g, "key file: one message for all step-3 failures", msgs == {S.DECRYPT_FAILED})

    # §3.4: a file whose header is self-consistent (AAD matches) but whose
    # encrypted key is a different key must be refused at step 4. Built here
    # by re-encrypting the sample seed under a header naming another key.
    if sample_seed is not None:
        other_pub = S.ed25519_public_from_seed(bytes(32))
        f = copy.deepcopy(base)
        f["public_key"] = S.b64url_encode(other_pub)
        f["key_id"] = S.key_id(other_pub)
        salt = S.b64url_decode(f["kdf"]["salt"])
        k = __import__("hashlib").pbkdf2_hmac("sha256", pw.encode("utf-8"), salt, 600000, 32)
        f["ciphertext"] = S.b64url_encode(gcm_encrypt(k, S.b64url_decode(f["cipher"]["iv"]),
                                                      S.ED25519_PKCS8_PREFIX + sample_seed, S.key_file_aad(f)))
        ok, msg = refuses(lambda: S.open_key_file(f, pw))
        check(g, "key file: step 4 mismatch refused", ok and "does not match public_key" in (msg or ""))
        # Positive twin of the control above: same construction with the true header must open,
        # which proves the helper encryption is right and the refusal is due to step 4.
        f2 = copy.deepcopy(base)
        f2["ciphertext"] = S.b64url_encode(gcm_encrypt(k, S.b64url_decode(f2["cipher"]["iv"]),
                                                       S.ED25519_PKCS8_PREFIX + sample_seed, S.key_file_aad(f2)))
        check("2i key file opens", "re-encrypted positive twin", f2["ciphertext"] == base["ciphertext"]
              and S.open_key_file(f2, pw)["key_id"] == exp["key_id"])

    # ------------------------------------------------------------------
    print()
    grand_t = grand_p = 0
    for grp in sorted(counts):
        t_, p_ = counts[grp]
        grand_t += t_
        grand_p += p_
        print("%-34s %3d / %3d" % (grp, p_, t_))
    print("%-34s %3d / %3d" % ("TOTAL", grand_p, grand_t))
    if failures:
        print("\nFAILURES:")
        for f_ in failures:
            print("  " + f_)
        return 1
    print("ALL PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
