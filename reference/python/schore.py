"""Schore v1 protocol primitives: an independent Python implementation.

Written from the published text only (the specification, the ledger's agent
manual, and vectors/test-vectors.json). Standard library only. Correctness and
readability over speed.

Contents
  - base64url (no padding), key id
  - canonical JSON (RFC 8785, integers only)
  - signing message and entry hash
  - Ed25519 verification and public-key derivation (RFC 8032 §5.1)
  - AES-256-GCM decryption (FIPS 197 + NIST SP 800-38D)
  - opening a schore-key/v1 key file (spec/01-identity-and-keys.md §5)
  - chain verification of an exported entry list
"""

import base64
import hashlib
import hmac
import json
import unicodedata

# ---------------------------------------------------------------------------
# Encoding helpers
# ---------------------------------------------------------------------------


class SchoreError(Exception):
    """Any refusal. The message says which rule refused."""


def b64url_decode(s, expected_len=None):
    """base64url without padding -> bytes. Refuses padding and stray chars."""
    if not isinstance(s, str):
        raise SchoreError("base64url value is not a string")
    alphabet = set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
    if any(c not in alphabet for c in s):
        raise SchoreError("base64url value has characters outside the alphabet (or padding)")
    if len(s) % 4 == 1:
        raise SchoreError("base64url value has an impossible length")
    raw = base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
    # Refuse non-canonical encodings (unused trailing bits set), so one byte
    # string has exactly one text form.
    if b64url_encode(raw) != s:
        raise SchoreError("base64url value is not canonically encoded")
    if expected_len is not None and len(raw) != expected_len:
        raise SchoreError("expected %d bytes, got %d" % (expected_len, len(raw)))
    return raw


def b64url_encode(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")


def key_id(public_key_raw):
    """'sc1' + first 26 chars of lowercase RFC 4648 base32 of SHA-256(raw key)."""
    digest = hashlib.sha256(public_key_raw).digest()
    return "sc1" + base64.b32encode(digest).decode("ascii").lower()[:26]


# ---------------------------------------------------------------------------
# Canonical JSON: RFC 8785, restricted to integers
# ---------------------------------------------------------------------------

MAX_SAFE_INT = 2**53 - 1  # RFC 8785 numbers are IEEE-754 doubles


def _canon_string(s):
    # RFC 8785 §3.2.2.2 = ECMAScript JSON.stringify string serialization.
    out = ['"']
    for ch in s:
        o = ord(ch)
        if 0xD800 <= o <= 0xDFFF:
            raise SchoreError("lone surrogate in string (not valid for RFC 8785)")
        if ch == '"':
            out.append('\\"')
        elif ch == "\\":
            out.append("\\\\")
        elif ch == "\b":
            out.append("\\b")
        elif ch == "\t":
            out.append("\\t")
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\f":
            out.append("\\f")
        elif ch == "\r":
            out.append("\\r")
        elif o < 0x20:
            out.append("\\u%04x" % o)
        else:
            out.append(ch)  # everything else, including non-ASCII, is literal
    out.append('"')
    return "".join(out)


def _utf16_key(s):
    # RFC 8785 §3.2.3: sort property names by their UTF-16 code units.
    return s.encode("utf-16-be")


def canonical(value):
    """Return the RFC 8785 canonical text of value. Integers only."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, int):
        if abs(value) > MAX_SAFE_INT:
            raise SchoreError("integer outside the IEEE-754 safe range")
        return str(value)
    if isinstance(value, float):
        raise SchoreError("non-integer number (bodies allow integers only)")
    if isinstance(value, str):
        return _canon_string(value)
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(canonical(v) for v in value) + "]"
    if isinstance(value, dict):
        for k in value:
            if not isinstance(k, str):
                raise SchoreError("object key is not a string")
        keys = sorted(value.keys(), key=_utf16_key)
        return "{" + ",".join(_canon_string(k) + ":" + canonical(value[k]) for k in keys) + "}"
    raise SchoreError("value of type %s cannot be canonicalized" % type(value).__name__)


def _no_duplicate_keys(pairs):
    obj = {}
    for k, v in pairs:
        if k in obj:
            raise SchoreError("duplicate object key %r" % k)
        obj[k] = v
    return obj


def parse_json(text):
    """json.loads that refuses duplicate keys (RFC 8785 needs unique names)."""
    return json.loads(text, object_pairs_hook=_no_duplicate_keys)


def message(kind, body):
    """Signed bytes: UTF-8('schore:v1:' + kind + ':' + canonical(body))."""
    return ("schore:v1:" + kind + ":" + canonical(body)).encode("utf-8")


GENESIS_PREV_HASH = "0" * 64


def entry_hash(prev_hash_hex, seq, kind, recorded_at, body, signatures):
    """hex SHA-256(prev_hash_hex + canonical({seq,kind,recorded_at,body,signatures}))."""
    payload = canonical(
        {"seq": seq, "kind": kind, "recorded_at": recorded_at, "body": body, "signatures": signatures}
    )
    return hashlib.sha256((prev_hash_hex + payload).encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# Ed25519 (RFC 8032 §5.1), verification and public-key derivation only
# ---------------------------------------------------------------------------

P = 2**255 - 19
L = 2**252 + 27742317777372353535851937790883648493  # group order
D = (-121665 * pow(121666, P - 2, P)) % P
SQRT_M1 = pow(2, (P - 1) // 4, P)


def _inv(x):
    return pow(x, P - 2, P)


# Points in extended coordinates (X, Y, Z, T) with x = X/Z, y = Y/Z, xy = T/Z.
def _point_add(p, q):
    x1, y1, z1, t1 = p
    x2, y2, z2, t2 = q
    a = (y1 - x1) * (y2 - x2) % P
    b = (y1 + x1) * (y2 + x2) % P
    c = 2 * t1 * t2 * D % P
    d = 2 * z1 * z2 % P
    e, f, g, h = b - a, d - c, d + c, b + a
    return (e * f % P, g * h % P, f * g % P, e * h % P)


def _scalar_mult(s, p):
    q = (0, 1, 1, 0)  # neutral element
    while s > 0:
        if s & 1:
            q = _point_add(q, p)
        p = _point_add(p, p)
        s >>= 1
    return q


def _point_equal(p, q):
    # x1/z1 == x2/z2 and y1/z1 == y2/z2
    if (p[0] * q[2] - q[0] * p[2]) % P != 0:
        return False
    if (p[1] * q[2] - q[1] * p[2]) % P != 0:
        return False
    return True


def _recover_x(y, sign):
    if y >= P:
        return None
    x2 = (y * y - 1) * _inv(D * y * y + 1) % P
    if x2 == 0:
        return None if sign else 0
    x = pow(x2, (P + 3) // 8, P)
    if (x * x - x2) % P != 0:
        x = x * SQRT_M1 % P
    if (x * x - x2) % P != 0:
        return None
    if (x & 1) != sign:
        x = P - x
    return x


_GY = 4 * _inv(5) % P
_GX = _recover_x(_GY, 0)
BASE = (_GX, _GY, 1, _GX * _GY % P)


def _point_compress(p):
    zinv = _inv(p[2])
    x = p[0] * zinv % P
    y = p[1] * zinv % P
    return int.to_bytes(y | ((x & 1) << 255), 32, "little")


def _point_decompress(s):
    """Decode a 32-byte point. Returns None if invalid or non-canonical (y >= p)."""
    if len(s) != 32:
        return None
    y = int.from_bytes(s, "little")
    sign = y >> 255
    y &= (1 << 255) - 1
    x = _recover_x(y, sign)
    if x is None:
        return None
    return (x, y, 1, x * y % P)


def _sha512_int(b):
    return int.from_bytes(hashlib.sha512(b).digest(), "little")


def ed25519_public_from_seed(seed):
    """RFC 8032 §5.1.5: derive the 32-byte public key from a 32-byte private seed."""
    if len(seed) != 32:
        raise SchoreError("Ed25519 seed must be 32 bytes")
    h = hashlib.sha512(seed).digest()
    a = int.from_bytes(h[:32], "little")
    a &= (1 << 254) - 8
    a |= 1 << 254
    return _point_compress(_scalar_mult(a, BASE))


def ed25519_verify(public_key, msg, signature):
    """RFC 8032 §5.1.7 verification. Returns True/False, never raises on bad input.

    Rejects: wrong lengths, non-decodable A or R, S >= L. Uses the
    cofactorless equation [S]B == R + [k]A (allowed by RFC 8032).
    """
    if len(public_key) != 32 or len(signature) != 64:
        return False
    A = _point_decompress(public_key)
    if A is None:
        return False
    R = _point_decompress(signature[:32])
    if R is None:
        return False
    s = int.from_bytes(signature[32:], "little")
    if s >= L:
        return False
    k = _sha512_int(signature[:32] + public_key + msg) % L
    return _point_equal(_scalar_mult(s, BASE), _point_add(R, _scalar_mult(k, A)))


def verify_signature(kind, body, key_b64, sig_b64):
    """Verify one Schore signature. Returns True/False."""
    try:
        pk = b64url_decode(key_b64, 32)
        sig = b64url_decode(sig_b64, 64)
        msg = message(kind, body)
    except SchoreError:
        return False
    return ed25519_verify(pk, msg, sig)


# ---------------------------------------------------------------------------
# AES-256 block cipher (FIPS 197), encryption direction only (GCM needs no
# decryption of blocks), and GCM (NIST SP 800-38D) authenticated decryption.
# ---------------------------------------------------------------------------


def _gf_mul8(a, b):
    """Multiply in GF(2^8) with the AES polynomial x^8+x^4+x^3+x+1."""
    r = 0
    while b:
        if b & 1:
            r ^= a
        a <<= 1
        if a & 0x100:
            a ^= 0x11B
        b >>= 1
    return r


def _build_sbox():
    # S-box = affine transform of the multiplicative inverse (FIPS 197 §5.1.1).
    sbox = []
    for x in range(256):
        inv = 0
        if x:
            for y in range(1, 256):
                if _gf_mul8(x, y) == 1:
                    inv = y
                    break
        s = inv
        for shift in range(1, 5):
            s ^= ((inv << shift) | (inv >> (8 - shift))) & 0xFF
        sbox.append(s ^ 0x63)
    return sbox


SBOX = _build_sbox()


def _aes256_expand_key(key):
    if len(key) != 32:
        raise SchoreError("AES-256 key must be 32 bytes")
    nk, nr = 8, 14
    words = [list(key[4 * i : 4 * i + 4]) for i in range(nk)]
    rcon = 1
    for i in range(nk, 4 * (nr + 1)):
        t = list(words[i - 1])
        if i % nk == 0:
            t = t[1:] + t[:1]
            t = [SBOX[b] for b in t]
            t[0] ^= rcon
            rcon = _gf_mul8(rcon, 2)
        elif i % nk == 4:
            t = [SBOX[b] for b in t]
        words.append([words[i - nk][j] ^ t[j] for j in range(4)])
    # Round keys as 16-byte lists, column-major like the state.
    return [sum(words[4 * r : 4 * r + 4], []) for r in range(nr + 1)]


def _aes_encrypt_block(round_keys, block):
    state = [b ^ k for b, k in zip(block, round_keys[0])]
    for rnd in range(1, 15):
        state = [SBOX[b] for b in state]  # SubBytes
        # ShiftRows: state[r + 4c] is row r, column c.
        state = [state[(r + 4 * ((c + r) % 4))] for c in range(4) for r in range(4)]
        if rnd != 14:  # MixColumns
            mixed = []
            for c in range(4):
                a0, a1, a2, a3 = state[4 * c : 4 * c + 4]
                mixed += [
                    _gf_mul8(a0, 2) ^ _gf_mul8(a1, 3) ^ a2 ^ a3,
                    a0 ^ _gf_mul8(a1, 2) ^ _gf_mul8(a2, 3) ^ a3,
                    a0 ^ a1 ^ _gf_mul8(a2, 2) ^ _gf_mul8(a3, 3),
                    _gf_mul8(a0, 3) ^ a1 ^ a2 ^ _gf_mul8(a3, 2),
                ]
            state = mixed
        state = [b ^ k for b, k in zip(state, round_keys[rnd])]
    return bytes(state)


def aes256_encrypt_block(key, block):
    return _aes_encrypt_block(_aes256_expand_key(key), list(block))


def _ghash_mul(x, y):
    """Multiply two 128-bit blocks in GF(2^128), SP 800-38D Algorithm 1."""
    r = 0xE1 << 120
    z = 0
    v = y
    for i in range(127, -1, -1):
        if (x >> i) & 1:
            z ^= v
        v = (v >> 1) ^ r if v & 1 else v >> 1
    return z


def _ghash(h, aad, ct):
    def blocks(data):
        for i in range(0, len(data), 16):
            yield data[i : i + 16].ljust(16, b"\x00")

    y = 0
    for blk in list(blocks(aad)) + list(blocks(ct)):
        y = _ghash_mul(y ^ int.from_bytes(blk, "big"), h)
    lengths = (len(aad) * 8).to_bytes(8, "big") + (len(ct) * 8).to_bytes(8, "big")
    return _ghash_mul(y ^ int.from_bytes(lengths, "big"), h)


def aes256_gcm_decrypt(key, iv, ct_and_tag, aad):
    """AES-256-GCM decrypt with a 96-bit IV and a 128-bit tag. Raises on bad tag."""
    if len(iv) != 12:
        raise SchoreError("GCM IV must be 12 bytes")
    if len(ct_and_tag) < 16:
        raise SchoreError("ciphertext shorter than its tag")
    ct, tag = ct_and_tag[:-16], ct_and_tag[-16:]
    rk = _aes256_expand_key(key)
    h = int.from_bytes(_aes_encrypt_block(rk, [0] * 16), "big")
    j0 = iv + b"\x00\x00\x00\x01"
    s = _ghash(h, aad, ct)
    expected = bytes(a ^ b for a, b in zip(s.to_bytes(16, "big"), _aes_encrypt_block(rk, list(j0))))
    if not hmac.compare_digest(expected, tag):
        raise SchoreError("authentication failed")
    # CTR mode starting at inc32(J0).
    out = bytearray()
    counter = 2
    for i in range(0, len(ct), 16):
        cb = iv + counter.to_bytes(4, "big")
        ks = _aes_encrypt_block(rk, list(cb))
        out += bytes(a ^ b for a, b in zip(ct[i : i + 16], ks))
        counter = (counter + 1) & 0xFFFFFFFF
    return bytes(out)


# ---------------------------------------------------------------------------
# schore-key/v1 key files (spec/01-identity-and-keys.md §5)
# ---------------------------------------------------------------------------

KEY_FILE_FORMAT = "schore-key/v1"
MIN_ITERATIONS = 600_000
MAX_ITERATIONS = 10_000_000
# RFC 8410 PKCS#8 wrapping of an Ed25519 private key: this fixed 16-byte
# prefix followed by the 32-byte seed (48 bytes total, as spec §2.1 says).
ED25519_PKCS8_PREFIX = bytes.fromhex("302e020100300506032b657004220420")

# One message for every failure in step 3, as spec §3.3 requires.
DECRYPT_FAILED = "cannot open: wrong passphrase, edited header, or damaged file"


def key_file_aad(f):
    header = {k: f[k] for k in ("format", "role", "identity", "key_id", "public_key")}
    return ("schore-key/v1:" + canonical(header)).encode("utf-8")


def open_key_file(file_text, passphrase):
    """Open a schore-key/v1 file. Returns a dict with role, identity, key_id,
    public_key (b64url) and seed (32 raw bytes). Raises SchoreError on refusal.

    passphrase may be str (NFC-normalized here) or bytes (taken as UTF-8,
    decoded, then NFC-normalized, so an NFD input opens the same file).
    """
    f = parse_json(file_text) if isinstance(file_text, str) else file_text
    if not isinstance(f, dict):
        raise SchoreError("key file is not a JSON object")

    # Step 1: format.
    if f.get("format") != KEY_FILE_FORMAT:
        raise SchoreError("refused: format is not schore-key/v1")

    for field in ("role", "identity", "key_id", "public_key", "kdf", "cipher", "ciphertext"):
        if field not in f:
            raise SchoreError("refused: missing field %s" % field)
    if f["role"] not in ("working", "recovery", "source"):
        raise SchoreError("refused: unknown role")

    # Step 2: KDF and cipher parameters.
    kdf, cipher = f["kdf"], f["cipher"]
    if not isinstance(kdf, dict) or kdf.get("name") != "PBKDF2" or kdf.get("hash") != "SHA-256":
        raise SchoreError("refused: kdf must be PBKDF2 with SHA-256")
    if not isinstance(cipher, dict) or cipher.get("name") != "AES-GCM":
        raise SchoreError("refused: cipher must be AES-GCM")
    iterations = kdf.get("iterations")
    if not isinstance(iterations, int) or isinstance(iterations, bool):
        raise SchoreError("refused: iterations is not an integer")
    if iterations < MIN_ITERATIONS or iterations > MAX_ITERATIONS:
        raise SchoreError("refused: iterations outside 600,000..10,000,000")
    salt = b64url_decode(kdf.get("salt"), 16)
    iv = b64url_decode(cipher.get("iv"), 12)
    ct = b64url_decode(f["ciphertext"])

    # Step 3: derive key, decrypt with header-bound associated data.
    if isinstance(passphrase, bytes):
        passphrase = passphrase.decode("utf-8")
    pw = unicodedata.normalize("NFC", passphrase).encode("utf-8")
    aes_key = hashlib.pbkdf2_hmac("sha256", pw, salt, iterations, 32)
    try:
        aad = key_file_aad(f)
        plaintext = aes256_gcm_decrypt(aes_key, iv, ct, aad)
    except SchoreError:
        raise SchoreError(DECRYPT_FAILED)

    # Step 4: the decrypted key must be the key the header claims.
    if len(plaintext) != 48 or plaintext[:16] != ED25519_PKCS8_PREFIX:
        raise SchoreError("refused: decrypted key is not an Ed25519 PKCS#8 key")
    seed = plaintext[16:]
    pub = ed25519_public_from_seed(seed)
    if b64url_encode(pub) != f["public_key"]:
        raise SchoreError("refused: decrypted key does not match public_key")
    if key_id(pub) != f["key_id"]:
        raise SchoreError("refused: key_id does not match public_key")
    return {
        "role": f["role"],
        "identity": f["identity"],
        "key_id": f["key_id"],
        "public_key": f["public_key"],
        "seed": seed,
    }


# ---------------------------------------------------------------------------
# Chain verification
# ---------------------------------------------------------------------------


def verify_chain(entries):
    """Verify seq order, prev_hash links, entry hashes and every signature.

    entries: list of dicts with seq, kind, recorded_at, body, signatures,
    prev_hash, entry_hash. Returns (head_hash, problems) where problems is a
    list of strings; an empty list means everything verified.
    """
    problems = []
    prev = GENESIS_PREV_HASH
    for i, e in enumerate(entries):
        where = "entry %d (seq %s, %s)" % (i + 1, e.get("seq"), e.get("kind"))
        if e.get("seq") != i + 1:
            problems.append(where + ": seq is not %d" % (i + 1))
        if e.get("prev_hash") != prev:
            problems.append(where + ": prev_hash does not link to the previous entry")
        try:
            h = entry_hash(prev, e["seq"], e["kind"], e["recorded_at"], e["body"], e["signatures"])
        except (SchoreError, KeyError) as exc:
            problems.append(where + ": cannot hash: %s" % exc)
            h = None
        if h is not None and h != e.get("entry_hash"):
            problems.append(where + ": entry_hash mismatch")
        sigs = e.get("signatures") or []
        if not sigs:
            problems.append(where + ": no signatures")
        for s in sigs:
            if not verify_signature(e["kind"], e["body"], s.get("key"), s.get("sig")):
                problems.append(where + ": signature role=%s does not verify" % s.get("role"))
        prev = e.get("entry_hash") if h is None else h
    return prev, problems
