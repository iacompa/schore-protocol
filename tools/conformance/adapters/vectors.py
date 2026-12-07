"""Vectors contract (tools/conformance/README.md), implemented with reference/python.

  python3 tools/conformance/adapters/vectors.py <vectors-input.json>

Reads {public_key, items: [{kind, body, signature}], chain: [...]} and prints
{key_id, items: [{canonical, message_hex, signature_valid}], chain: [entry_hash, ...]}.
Python 3.10+, standard library only.
"""
import json
import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "reference", "python"))
import schore as S  # noqa: E402


def main(path):
    with open(path, encoding="utf-8") as fh:
        v = S.parse_json(fh.read())
    out = {
        "key_id": S.key_id(S.b64url_decode(v["public_key"], 32)),
        "items": [
            {
                "canonical": S.canonical(it["body"]),
                "message_hex": S.message(it["kind"], it["body"]).hex(),
                "signature_valid": S.verify_signature(it["kind"], it["body"], v["public_key"], it["signature"]),
            }
            for it in v["items"]
        ],
        "chain": [
            S.entry_hash(e["prev_hash"], e["seq"], e["kind"], e["recorded_at"], e["body"], e["signatures"])
            for e in v["chain"]
        ],
    }
    sys.stdout.write(json.dumps(out) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
