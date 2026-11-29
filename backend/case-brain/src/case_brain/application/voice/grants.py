"""Channel-independent call plumbing: settings, single-use stream grants and caller lookup.

Channel specifics (Vonage, Twilio, the self-hosted bridge, the browser) live in `interfaces/http/channels.py`.

Security:
- Webhooks are verified by each channel. Unsigned webhooks are accepted only with VOICE_ALLOW_UNSIGNED=1 (local dev).
- Media WebSockets need a single-use grant that expires in minutes; the grant never appears in a URL.
- Outbound calls dial only a reservation's own guest number (VOICE_DIAL_GUESTS=1) or one fixed demo number
  (VOICE_DEMO_TO_NUMBER). A request can never choose the destination, so the endpoint cannot be used for toll fraud.
- Phone numbers are never logged or written to events.
"""

import os
import secrets
import time
import uuid
from dataclasses import dataclass
from typing import Literal

from case_brain.infrastructure.data_pack import pack, snapshot_now

GRANT_TTL_S = 180
Direction = Literal["inbound", "outbound", "browser"]


def _flag(name: str, default: str = "0") -> bool:
    return os.environ.get(name, default).strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class VoiceSettings:
    public_url: str  # https://… where channels reach this API (ngrok / Cloud Run)
    allow_unsigned: bool
    admin_token: str
    demo_to_number: str
    dial_guests: bool
    browser_enabled: bool
    barge_in: bool
    default_channel: str
    # Poppy app: calls by username over the internet, no phone number on either side
    poppy_api_url: str = ""  # server to server, e.g. http://poppy-api:3100
    poppy_token: str = ""  # shared secret, also set as POPPY_BRAIN_TOKEN in the Poppy API
    poppy_media_url: str = ""  # where the guest's browser reaches this API, e.g. ws://localhost:8000

    def wss(self, path: str) -> str:
        base = self.public_url.rstrip("/")
        return base.replace("https://", "wss://", 1).replace("http://", "ws://", 1) + path

    def http(self, path: str) -> str:
        return self.public_url.rstrip("/") + path


def load_voice_settings() -> VoiceSettings:
    return VoiceSettings(
        public_url=os.environ.get("VOICE_PUBLIC_URL", ""),
        allow_unsigned=_flag("VOICE_ALLOW_UNSIGNED"),
        admin_token=os.environ.get("VOICE_ADMIN_TOKEN", ""),
        demo_to_number=os.environ.get("VOICE_DEMO_TO_NUMBER", ""),
        dial_guests=_flag("VOICE_DIAL_GUESTS"),
        browser_enabled=_flag("VOICE_BROWSER_ENABLED", "1"),
        barge_in=_flag("VOICE_BARGE_IN", "1"),
        default_channel=os.environ.get("VOICE_CHANNEL", ""),
        poppy_api_url=os.environ.get("POPPY_API_URL", "").rstrip("/"),
        poppy_token=os.environ.get("POPPY_BRAIN_TOKEN", ""),
        poppy_media_url=os.environ.get("POPPY_MEDIA_URL", "ws://localhost:8000").rstrip("/"),
    )


# ---------------- single-use stream grants ----------------
@dataclass(frozen=True)
class Grant:
    channel: str
    reservation_id: str | None
    direction: Direction
    call_id: str
    opening: str | None
    expires_at: float


class Grants:
    """In-memory, single-use, short-lived. One API instance owns its calls (Cloud Run: session affinity)."""

    def __init__(self) -> None:
        self._grants: dict[str, Grant] = {}

    def mint(self, grant: Grant) -> str:
        now = time.time()
        self._grants = {k: g for k, g in self._grants.items() if g.expires_at > now}
        token = secrets.token_urlsafe(24)
        self._grants[token] = grant
        return token

    def redeem(self, token: str | None, channel: str) -> Grant | None:
        """The grant, once, and only on the channel it was minted for."""
        if not token:
            return None
        grant = self._grants.pop(token, None)
        if not grant or grant.expires_at <= time.time() or grant.channel != channel:
            return None
        return grant


GRANTS = Grants()


def new_grant(
    channel: str, reservation_id: str | None, direction: Direction, opening: str | None = None
) -> tuple[str, Grant]:
    grant = Grant(
        channel, reservation_id, direction, "call-" + uuid.uuid4().hex[:12], opening, time.time() + GRANT_TTL_S
    )
    return GRANTS.mint(grant), grant


# ---------------- phone number <-> reservation ----------------
def digits(number: str) -> str:
    d = "".join(c for c in number if c.isdigit())
    return d[2:] if d.startswith("00") else d


def reservation_for_caller(number: str) -> str | None:
    """The caller's current or next stay. Shared numbers (repeat guests) prefer the active stay."""
    want = digits(number)
    if len(want) < 8:
        return None
    today = snapshot_now().date().isoformat()
    candidates = []
    for rid, r in pack().reservations.items():
        if digits(str((r.get("guest") or {}).get("phone") or "")) != want:
            continue
        state = r.get("lifecycleState")
        if state == "during_stay":
            candidates.append((0, "", rid))
        elif state in ("pre_checkin", "confirmed") and r["arrivalDate"] >= today:
            candidates.append((1, r["arrivalDate"], rid))
    return min(candidates)[2] if candidates else None


def destination_for(rid: str, settings: VoiceSettings) -> str | None:
    if settings.demo_to_number:
        return settings.demo_to_number
    if settings.dial_guests:
        phone = digits(str(((pack().reservations.get(rid) or {}).get("guest") or {}).get("phone") or ""))
        return "+" + phone if phone else None
    return None
