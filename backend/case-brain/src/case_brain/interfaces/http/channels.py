"""Communication channels as plug-in adapters.

A channel connects a guest to the case brain. Every channel implements the same small interface, so the call
session, the brain and the routes never know which network carried the call:

    verify(request)   is this webhook really from the channel?
    caller(request)   the caller's number (inbound)
    answer(grant)     the channel's answer document that points the call audio at our WebSocket
    dial(to, grant)   place an outbound call that connects to our WebSocket
    accept(ws)        the media handshake -> (Transport, grant)
    message(...)      optional text in / reply out

Channels today:
- `vonage`, `twilio`: hosted telephony (PSTN numbers).
- `selfhosted`: an open protocol for our own infrastructure (Asterisk/FreeSWITCH bridge, SIP gateway, chat server).
  Signed HTTP (X-Poppy-Timestamp / X-Poppy-Signature) plus plain WebSocket media. See docs/CHANNELS.md.
- `browser`: the softphone page; speaks the same open media protocol as `selfhosted`.

Adding a channel = one subclass of ChannelAdapter plus one line in `build_registry`. Nothing else changes.
"""

import base64
import contextlib
import hashlib
import hmac
import json
import os
import time
import uuid
from abc import ABC, abstractmethod
from collections.abc import AsyncIterator, Awaitable, Callable
from html import escape
from pathlib import Path
from typing import ClassVar, get_args

import httpx
import jwt
from fastapi import Request
from fastapi.responses import JSONResponse, Response
from starlette.websockets import WebSocket, WebSocketDisconnect

from case_brain.application.voice.grants import VoiceSettings, digits
from case_brain.infrastructure.speech.gradium import AudioFormat
from case_brain.shared.signing import sign, signature_ok

OPEN_FORMATS: tuple[str, ...] = get_args(AudioFormat)


class ChannelError(RuntimeError):
    """A channel is not configured or cannot do what was asked."""


# ======================= transports (media over WebSocket) =======================
async def _recv(ws: WebSocket) -> str | bytes | None:
    """Next frame, or None when the peer hung up."""
    try:
        msg = await ws.receive()
    except WebSocketDisconnect:
        return None
    if msg["type"] == "websocket.disconnect":
        return None
    if msg.get("bytes") is not None:
        return msg["bytes"]
    return msg.get("text") or ""


async def _json_frame(ws: WebSocket) -> dict | None:
    while True:
        frame = await _recv(ws)
        if frame is None:
            return None
        if isinstance(frame, str) and frame:
            try:
                data = json.loads(frame)
            except json.JSONDecodeError:
                continue
            if isinstance(data, dict):
                return data


class OpenMediaTransport:
    """Poppy open media protocol v1 (selfhosted bridges, browser softphone).

    client -> server: text {"type":"start","grant":"…","format":"pcm_16000"}, then binary audio frames
                      (any size; 20 ms recommended), optional text {"type":"stop"},
                      text {"type":"talk","down":true|false} (push-to-talk: press and release; from the first one
                      on, releasing the button ends the turn instead of a detected pause)
    server -> client: binary audio frames in the same format (20 ms each, real-time paced),
                      text {"type":"clear"} (stop playback now: the guest interrupted),
                      text {"type":"transcript","role":"guest|agent","text":"…"} (if enabled),
                      text {"type":"hangup"}
    """

    def __init__(self, ws: WebSocket, provider: str, fmt: AudioFormat, transcripts: bool) -> None:
        self.ws = ws
        self.provider = provider
        self.fmt: AudioFormat = fmt
        self.transcripts = transcripts
        self.on_control: Callable[[dict], Awaitable[None]] | None = None

    @classmethod
    async def accept(cls, ws: WebSocket, provider: str, transcripts: bool) -> tuple["OpenMediaTransport", str | None]:
        start = await _json_frame(ws)
        if not start or start.get("type") != "start" or start.get("format") not in OPEN_FORMATS:
            return cls(ws, provider, "pcm_16000", transcripts), None
        fmt: AudioFormat = start["format"]
        return cls(ws, provider, fmt, transcripts), str(start.get("grant") or "") or None

    async def audio_in(self) -> AsyncIterator[bytes]:
        while True:
            frame = await _recv(self.ws)
            if frame is None:
                return
            if isinstance(frame, bytes):
                yield frame
                continue
            try:
                msg = json.loads(frame)
            except json.JSONDecodeError:
                continue
            if not isinstance(msg, dict) or msg.get("type") == "stop":
                return
            if msg.get("type") == "talk" and self.on_control:
                await self.on_control({"type": "talk", "down": bool(msg.get("down"))})

    async def send_audio(self, frame: bytes) -> None:
        await self.ws.send_bytes(frame)

    async def clear(self) -> None:
        await self.ws.send_text(json.dumps({"type": "clear"}))

    async def notify(self, role: str, text: str) -> None:
        if self.transcripts:
            await self.ws.send_text(json.dumps({"type": "transcript", "role": role, "text": text}))

    async def hangup(self) -> None:
        try:
            await self.ws.send_text(json.dumps({"type": "hangup"}))
            await self.ws.close()
        except (RuntimeError, WebSocketDisconnect):
            pass


class VonageTransport:
    """Vonage Voice WebSocket: first a JSON text frame (our `grant` header is in it), then raw L16 16 kHz frames."""

    provider = "vonage"
    fmt: AudioFormat = "pcm_16000"

    def __init__(self, ws: WebSocket) -> None:
        self.ws = ws

    @classmethod
    async def accept(cls, ws: WebSocket) -> tuple["VonageTransport", str | None]:
        first = await _json_frame(ws) or {}
        headers = first.get("headers") if isinstance(first.get("headers"), dict) else {}
        return cls(ws), str(first.get("grant") or headers.get("grant") or "") or None

    async def audio_in(self) -> AsyncIterator[bytes]:
        while True:
            frame = await _recv(self.ws)
            if frame is None:
                return
            if isinstance(frame, bytes):
                yield frame

    async def send_audio(self, frame: bytes) -> None:
        await self.ws.send_bytes(frame)

    async def clear(self) -> None:
        await self.ws.send_text(json.dumps({"action": "clear"}))

    async def notify(self, role: str, text: str) -> None:
        return None

    async def hangup(self) -> None:
        with contextlib.suppress(RuntimeError):
            await self.ws.close()


class TwilioTransport:
    """Twilio Media Streams: JSON events, base64 mu-law 8 kHz in `media.payload`, `clear` to stop playback."""

    provider = "twilio"
    fmt: AudioFormat = "ulaw_8000"

    def __init__(self, ws: WebSocket, stream_sid: str) -> None:
        self.ws = ws
        self.stream_sid = stream_sid

    @classmethod
    async def accept(cls, ws: WebSocket) -> tuple["TwilioTransport", str | None]:
        while True:
            msg = await _json_frame(ws)
            if msg is None:
                return cls(ws, ""), None
            if msg.get("event") == "start":
                start = msg.get("start") or {}
                params = start.get("customParameters") or {}
                return cls(ws, str(start.get("streamSid") or msg.get("streamSid") or "")), params.get("grant")

    async def audio_in(self) -> AsyncIterator[bytes]:
        while True:
            msg = await _json_frame(self.ws)
            if msg is None or msg.get("event") == "stop":
                return
            if msg.get("event") == "media":
                yield base64.b64decode((msg.get("media") or {}).get("payload") or "")

    async def send_audio(self, frame: bytes) -> None:
        payload = base64.b64encode(frame).decode()
        msg = {"event": "media", "streamSid": self.stream_sid, "media": {"payload": payload}}
        await self.ws.send_text(json.dumps(msg))

    async def clear(self) -> None:
        await self.ws.send_text(json.dumps({"event": "clear", "streamSid": self.stream_sid}))

    async def notify(self, role: str, text: str) -> None:
        return None

    async def hangup(self) -> None:
        with contextlib.suppress(RuntimeError):
            await self.ws.close()


Transport = OpenMediaTransport | VonageTransport | TwilioTransport


# ======================= adapters =======================
class ChannelAdapter(ABC):
    name: ClassVar[str]
    can_answer: ClassVar[bool] = True
    supports_text: ClassVar[bool] = False

    def __init__(self, settings: VoiceSettings) -> None:
        self.settings = settings

    @property
    def ws_url(self) -> str:
        return self.settings.wss(f"/api/channels/{self.name}/ws")

    @abstractmethod
    def ready(self) -> bool: ...

    @property
    def can_dial(self) -> bool:
        return self.ready()

    @abstractmethod
    async def verify(self, request: Request, body: bytes) -> bool: ...

    @abstractmethod
    def caller(self, request: Request, body: bytes) -> str: ...

    @abstractmethod
    def answer(self, grant: str, call_id: str) -> Response: ...

    @abstractmethod
    def reject(self) -> Response: ...

    @abstractmethod
    async def dial(self, to: str, grant: str, call_id: str) -> str: ...

    @abstractmethod
    async def accept(self, ws: WebSocket) -> tuple[Transport, str | None]: ...

    def status(self) -> dict:
        return {
            "ready": self.ready(),
            "answer": self.can_answer and self.ready(),
            "dial": self.can_dial,
            "text": self.supports_text and self.ready(),
            "webhook": self.settings.http(f"/api/channels/{self.name}/answer") if self.can_answer else None,
        }


class VonageChannel(ChannelAdapter):
    name = "vonage"

    def __init__(self, settings: VoiceSettings) -> None:
        super().__init__(settings)
        self.application_id = os.environ.get("VONAGE_APPLICATION_ID", "")
        self.private_key_path = os.environ.get("VONAGE_PRIVATE_KEY_PATH", "")
        self.number = os.environ.get("VONAGE_NUMBER", "")
        self.signature_secret = os.environ.get("VONAGE_SIGNATURE_SECRET", "")

    def ready(self) -> bool:
        return bool(self.application_id and self.private_key_path and self.number)

    async def verify(self, request: Request, body: bytes) -> bool:
        """Signed webhooks: `Authorization: Bearer <JWT HS256>` (signature secret), payload_hash = sha256(body)."""
        if not self.signature_secret:
            return self.settings.allow_unsigned
        auth = request.headers.get("authorization", "")
        if not auth.lower().startswith("bearer "):
            return False
        try:
            claims = jwt.decode(auth[7:], self.signature_secret, algorithms=["HS256"], options={"require": ["iat"]})
        except jwt.PyJWTError:
            return False
        want = claims.get("payload_hash")
        return want is None or hmac.compare_digest(str(want), hashlib.sha256(body).hexdigest())

    def caller(self, request: Request, body: bytes) -> str:
        # Configure the answer webhook as POST (JSON) so numbers never appear in URLs or access logs.
        try:
            return str(json.loads(body or b"{}").get("from") or "")
        except json.JSONDecodeError:
            return ""

    def ncco(self, grant: str) -> list[dict]:
        return [
            {
                "action": "connect",
                "endpoint": [
                    {
                        "type": "websocket",
                        "uri": self.ws_url,
                        "content-type": "audio/l16;rate=16000",
                        "headers": {"grant": grant},
                    }
                ],
            }
        ]

    def answer(self, grant: str, call_id: str) -> Response:
        return JSONResponse(self.ncco(grant))

    def reject(self) -> Response:
        return JSONResponse([{"action": "talk", "text": "Sorry, this line is not available."}])

    async def dial(self, to: str, grant: str, call_id: str) -> str:
        now = int(time.time())
        token = jwt.encode(
            {"application_id": self.application_id, "iat": now, "exp": now + 300, "jti": uuid.uuid4().hex},
            Path(self.private_key_path).read_bytes(),
            algorithm="RS256",
        )
        async with httpx.AsyncClient(timeout=10) as http:
            resp = await http.post(
                "https://api.nexmo.com/v1/calls",
                headers={"Authorization": f"Bearer {token}"},
                json={
                    "to": [{"type": "phone", "number": digits(to)}],
                    "from": {"type": "phone", "number": digits(self.number)},
                    "ncco": self.ncco(grant),
                    "event_url": [self.settings.http("/api/channels/vonage/event")],
                    "event_method": "POST",
                },
            )
            resp.raise_for_status()
            return str(resp.json().get("uuid", ""))

    async def accept(self, ws: WebSocket) -> tuple[Transport, str | None]:
        return await VonageTransport.accept(ws)


class TwilioChannel(ChannelAdapter):
    name = "twilio"

    def __init__(self, settings: VoiceSettings) -> None:
        super().__init__(settings)
        self.account_sid = os.environ.get("TWILIO_ACCOUNT_SID", "")
        self.auth_token = os.environ.get("TWILIO_AUTH_TOKEN", "")
        self.number = os.environ.get("TWILIO_NUMBER", "")

    def ready(self) -> bool:
        return bool(self.account_sid and self.auth_token and self.number)

    @staticmethod
    def _form(body: bytes) -> dict[str, str]:
        from urllib.parse import parse_qsl

        return dict(parse_qsl(body.decode("utf-8", "replace"), keep_blank_values=True))

    async def verify(self, request: Request, body: bytes) -> bool:
        """X-Twilio-Signature = base64(HMAC-SHA1(auth token, public URL + sorted POST params name+value))."""
        if not self.auth_token:
            return self.settings.allow_unsigned
        params = self._form(body)
        url = self.settings.http(request.url.path)
        data = url + "".join(k + params[k] for k in sorted(params))
        mac = base64.b64encode(hmac.new(self.auth_token.encode(), data.encode(), hashlib.sha1).digest()).decode()
        return hmac.compare_digest(mac, request.headers.get("x-twilio-signature", ""))

    def caller(self, request: Request, body: bytes) -> str:
        return self._form(body).get("From", "")

    def twiml(self, grant: str) -> str:
        return (
            '<?xml version="1.0" encoding="UTF-8"?><Response><Connect>'
            f'<Stream url="{escape(self.ws_url)}"><Parameter name="grant" value="{escape(grant)}"/></Stream>'
            "</Connect></Response>"
        )

    def answer(self, grant: str, call_id: str) -> Response:
        return Response(self.twiml(grant), media_type="application/xml")

    def reject(self) -> Response:
        return Response(
            '<?xml version="1.0" encoding="UTF-8"?><Response><Reject/></Response>', media_type="application/xml"
        )

    async def dial(self, to: str, grant: str, call_id: str) -> str:
        async with httpx.AsyncClient(timeout=10) as http:
            resp = await http.post(
                f"https://api.twilio.com/2010-04-01/Accounts/{self.account_sid}/Calls.json",
                auth=(self.account_sid, self.auth_token),
                data={
                    "To": to,
                    "From": self.number,
                    "Twiml": self.twiml(grant),
                    "StatusCallback": self.settings.http("/api/channels/twilio/event"),
                },
            )
            resp.raise_for_status()
            return str(resp.json().get("sid", ""))

    async def accept(self, ws: WebSocket) -> tuple[Transport, str | None]:
        return await TwilioTransport.accept(ws)


class SelfHostedChannel(ChannelAdapter):
    """Our own infrastructure behind one shared secret: a PBX bridge, SIP gateway or chat server.

    Inbound call:  bridge POSTs signed {"caller": "+49…"} to /api/channels/selfhosted/answer
                   -> {"call_id","grant","ws_url","formats"}; bridge opens ws_url and speaks the open media protocol.
    Outbound call: we POST signed {"call_id","to","grant","ws_url","formats"} to SELFHOSTED_DIAL_URL; the bridge
                   dials, and when answered opens ws_url the same way. It replies {"call_ref": "…"}.
    Text:          bridge POSTs signed {"sender": "+49…" | "reservation_id": "rsv-…", "text": "…"} to
                   /api/channels/selfhosted/messages -> {"reply","case_id"} (same brain as chat and calls).
    """

    name = "selfhosted"
    supports_text = True

    def __init__(self, settings: VoiceSettings) -> None:
        super().__init__(settings)
        self.secret = os.environ.get("SELFHOSTED_SECRET", "")
        self.dial_url = os.environ.get("SELFHOSTED_DIAL_URL", "")
        self.transcripts = os.environ.get("SELFHOSTED_TRANSCRIPTS", "1") == "1"

    def ready(self) -> bool:
        return bool(self.secret)

    @property
    def can_dial(self) -> bool:
        return bool(self.secret and self.dial_url)

    async def verify(self, request: Request, body: bytes) -> bool:
        return signature_ok(
            self.secret,
            request.headers.get("x-poppy-timestamp", ""),
            body,
            request.headers.get("x-poppy-signature", ""),
        )

    def caller(self, request: Request, body: bytes) -> str:
        try:
            return str(json.loads(body or b"{}").get("caller") or "")
        except json.JSONDecodeError:
            return ""

    def answer(self, grant: str, call_id: str) -> Response:
        return JSONResponse({"call_id": call_id, "grant": grant, "ws_url": self.ws_url, "formats": OPEN_FORMATS})

    def reject(self) -> Response:
        return JSONResponse({"error": "rejected"}, status_code=403)

    async def dial(self, to: str, grant: str, call_id: str) -> str:
        body = json.dumps(
            {"call_id": call_id, "to": to, "grant": grant, "ws_url": self.ws_url, "formats": OPEN_FORMATS}
        ).encode()
        ts = str(int(time.time()))
        async with httpx.AsyncClient(timeout=10) as http:
            resp = await http.post(
                self.dial_url,
                content=body,
                headers={
                    "content-type": "application/json",
                    "x-poppy-timestamp": ts,
                    "x-poppy-signature": sign(self.secret, ts, body),
                },
            )
            resp.raise_for_status()
            return str(resp.json().get("call_ref", call_id))

    async def accept(self, ws: WebSocket) -> tuple[Transport, str | None]:
        return await OpenMediaTransport.accept(ws, self.name, self.transcripts)


class BrowserChannel(ChannelAdapter):
    """The softphone page. No phone network: sessions are minted by POST /api/channels/browser/session."""

    name = "browser"
    can_answer = False

    def ready(self) -> bool:
        return self.settings.browser_enabled

    @property
    def can_dial(self) -> bool:
        return False

    async def verify(self, request: Request, body: bytes) -> bool:
        return False

    def caller(self, request: Request, body: bytes) -> str:
        return ""

    def answer(self, grant: str, call_id: str) -> Response:
        raise ChannelError("browser has no answer webhook")

    def reject(self) -> Response:
        return JSONResponse({"error": "rejected"}, status_code=403)

    async def dial(self, to: str, grant: str, call_id: str) -> str:
        raise ChannelError("browser cannot dial")

    async def accept(self, ws: WebSocket) -> tuple[Transport, str | None]:
        return await OpenMediaTransport.accept(ws, self.name, transcripts=True)


class PoppyChannel(ChannelAdapter):
    """Calls through the Poppy app by username: no phone number, no SIM, only internet.

    The brain dials a reservation; the Poppy API knows which username belongs to it (the brain never sees the
    username) and rings that user's devices (open app, or a Web Push notification when it is closed). When the
    guest accepts, their browser opens this channel's WebSocket with the single-use grant and speaks the open media
    protocol, so the call runs on the same CallSession as the softphone. The guest can also call in from the app:
    the Poppy API then asks for a grant with POST /api/channels/poppy/session.
    """

    name = "poppy"
    can_answer = False

    def ready(self) -> bool:
        return bool(self.settings.poppy_api_url and len(self.settings.poppy_token) >= 32)

    @property
    def ws_url(self) -> str:
        return f"{self.settings.poppy_media_url}/api/channels/{self.name}/ws"

    def authorized(self, request: Request) -> bool:
        """The Poppy API, server to server."""
        supplied = request.headers.get("authorization", "").removeprefix("Bearer ")
        return self.ready() and hmac.compare_digest(supplied.encode(), self.settings.poppy_token.encode())

    async def verify(self, request: Request, body: bytes) -> bool:
        return self.authorized(request)

    def caller(self, request: Request, body: bytes) -> str:
        return ""

    def answer(self, grant: str, call_id: str) -> Response:
        raise ChannelError("poppy calls are answered in the app")

    def reject(self) -> Response:
        return JSONResponse({"error": "rejected"}, status_code=403)

    async def _post(self, path: str, body: dict) -> dict:
        async with httpx.AsyncClient(timeout=10) as client:
            r = await client.post(
                f"{self.settings.poppy_api_url}{path}",
                json=body,
                headers={"authorization": f"Bearer {self.settings.poppy_token}"},
            )
        if r.status_code >= 400:
            detail = ""
            with contextlib.suppress(ValueError):
                detail = str(r.json().get("error") or "")[:120]
            raise ChannelError(detail or f"Poppy answered {r.status_code}")
        return r.json()

    async def dial(self, to: str, grant: str, call_id: str, opening: str = "") -> str:
        """`to` is the reservation id; the Poppy API resolves it to the guest's username."""
        out = await self._post(
            "/api/brain/calls",
            {"reservationId": to, "grant": grant, "callId": call_id, "wsUrl": self.ws_url, "opening": opening},
        )
        return str(out.get("callId") or call_id)

    async def invite(self, reservation_id: str, guest_name: str) -> dict:
        """A one-use link that lets the guest pick a username in the Poppy app, bound to this reservation."""
        return await self._post("/api/brain/passes", {"reservationId": reservation_id, "guestName": guest_name})

    async def send_voice_message(self, reservation_id: str, text: str, wav: bytes, seconds: float) -> str:
        """A recorded message into the guest's app; Poppy finds their username, we never learn it."""
        body = {
            "reservationId": reservation_id,
            "text": text,
            "audio": base64.b64encode(wav).decode(),
            "seconds": seconds,
        }
        out = await self._post("/api/brain/messages", body)
        return str(out.get("messageId") or "")

    async def accept(self, ws: WebSocket) -> tuple[Transport, str | None]:
        return await OpenMediaTransport.accept(ws, self.name, transcripts=True)


def build_registry(settings: VoiceSettings) -> dict[str, ChannelAdapter]:
    adapters: list[ChannelAdapter] = [
        VonageChannel(settings),
        TwilioChannel(settings),
        SelfHostedChannel(settings),
        BrowserChannel(settings),
        PoppyChannel(settings),
    ]
    return {a.name: a for a in adapters}


def pick_dialer(registry: dict[str, ChannelAdapter], wanted: str | None, default: str) -> ChannelAdapter:
    """The requested channel, else VOICE_CHANNEL, else the first one that can dial."""
    for name in (wanted, default):
        if name:
            adapter = registry.get(name)
            if not adapter or not adapter.can_dial:
                raise ChannelError(f"channel {name} cannot dial")
            return adapter
    for adapter in registry.values():
        if adapter.can_dial:
            return adapter
    raise ChannelError("no channel can dial; configure vonage, twilio or selfhosted")
