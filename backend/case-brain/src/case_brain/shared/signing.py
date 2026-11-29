"""Request signatures for self-hosted channels: HMAC-SHA256 over "<timestamp>.<raw body>" with a replay window."""

import hashlib
import hmac
import time

SIGNATURE_WINDOW_S = 300


def sign(secret: str, timestamp: str, body: bytes) -> str:
    """`v1=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>`, sent as X-Poppy-Signature."""
    mac = hmac.new(secret.encode(), timestamp.encode() + b"." + body, hashlib.sha256).hexdigest()
    return f"v1={mac}"


def signature_ok(secret: str, timestamp: str, body: bytes, signature: str, now: float | None = None) -> bool:
    """Constant-time check plus a replay window, so a captured request cannot be sent again later."""
    if not (secret and timestamp.isdigit() and signature):
        return False
    if abs((now or time.time()) - int(timestamp)) > SIGNATURE_WINDOW_S:
        return False
    return hmac.compare_digest(sign(secret, timestamp, body), signature)
