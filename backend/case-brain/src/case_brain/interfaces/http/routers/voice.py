"""Voice and channel routes. The registry in `interfaces/http/channels.py` decides what each channel can do.

POST /api/channels/{channel}/answer     inbound call webhook (verified) -> answer document with a stream grant
POST /api/channels/{channel}/event      call status webhook (verified), acknowledged
WS   /api/channels/{channel}/ws         call media; needs a single-use grant in the handshake
POST /api/channels/{channel}/messages   text in, reply out (channels with text support, e.g. selfhosted)
POST /api/channels/browser/session      softphone session for a reservation (local demo)
POST /api/calls/outbound                call a guest about their reservation
GET  /api/channels                      what is configured (no secrets)
POST /api/speech/stt                    recorded clip (pcm_16000) -> text   (guest page, before the brain)
POST /api/speech/tts                    reply text -> WAV                   (guest page, after the brain)
"""

import io
import json
import logging
import time
import wave

import httpx
from fastapi import APIRouter, FastAPI, HTTPException, Path, Query, Request, WebSocket
from fastapi.responses import Response

from case_brain.application.voice.call_session import CallContext, CallSession, for_speech, phrase, speech_language
from case_brain.application.voice.callbacks import CALLBACK_AFTER_S, Callbacks
from case_brain.application.voice.grants import (
    GRANTS,
    VoiceSettings,
    destination_for,
    load_voice_settings,
    new_grant,
    reservation_for_caller,
)
from case_brain.config import SETTINGS
from case_brain.domain.case import current
from case_brain.domain.reply_review import LEAK
from case_brain.infrastructure.data_pack import pack
from case_brain.infrastructure.speech.gradium import (
    GradiumBackend,
    GradiumError,
    SpeechBackend,
    load_config,
    synthesize_bytes,
    transcribe,
)
from case_brain.interfaces.http.channels import (
    ChannelAdapter,
    ChannelError,
    PoppyChannel,
    build_registry,
    pick_dialer,
)
from case_brain.interfaces.http.schemas import BrowserSession, Outbound, Speak, TextIn

log = logging.getLogger("case_brain.voice")
router = APIRouter()


def setup(app: FastAPI) -> None:
    """Called from the API lifespan. Tests replace app.state.speech with a scripted backend."""
    cfg = load_config()
    app.state.voice = load_voice_settings()
    app.state.channels = build_registry(app.state.voice)
    app.state.speech = GradiumBackend(cfg)
    app.state.speech_enabled = cfg.enabled
    app.state.vad_threshold = cfg.vad_threshold
    app.state.callbacks = _callbacks(app)


def _adapter(request: Request | WebSocket, name: str) -> ChannelAdapter:
    adapter = request.app.state.channels.get(name)
    if not adapter or not adapter.ready():
        raise HTTPException(404, "channel not configured")
    return adapter


def _admin(request: Request) -> None:
    token = request.app.state.voice.admin_token
    if token and request.headers.get("authorization", "") != f"Bearer {token}":
        raise HTTPException(401, "admin token required")


def _event(channel: str, event: str, **fields: str | int | bool | None) -> None:
    log.info(json.dumps({"event": event, "channel": channel, **fields}))


async def _ask(app: FastAPI, text: str, rid: str) -> tuple[str, str | None, set[str]]:
    result = await app.state.brain.handle(text, rid, "guest", channel="voice")
    # Steps done on the case while it is open: a guest still waiting on a technician or the team (from this turn
    # or an earlier one) is offered a call-back once per call.
    events = app.state.store.list(case_id=result.case_id) if result.case_id else []
    closed = current(result.case_id, events).status in ("resolved", "archived") if result.case_id else True
    steps = set() if closed else {str(e.payload.get("step")) for e in events if e.type == "step.executed"}
    return result.answer, result.case_id, steps


# ---------------- status ----------------
@router.get("/api/channels")
def channel_status(request: Request) -> dict:
    voice: VoiceSettings = request.app.state.voice
    return {
        "speech": "gradium" if request.app.state.speech_enabled else "off",
        "public_url": bool(voice.public_url),
        "outbound_destination": "demo number" if voice.demo_to_number else ("guest" if voice.dial_guests else None),
        "channels": {name: a.status() for name, a in request.app.state.channels.items()},
    }


# ---------------- inbound calls ----------------
@router.post("/api/channels/{channel}/answer")
async def answer(channel: str, request: Request) -> Response:
    adapter = _adapter(request, channel)
    if not adapter.can_answer:
        raise HTTPException(404, "channel has no answer webhook")
    body = await request.body()
    if not await adapter.verify(request, body):
        _event(channel, "voice.webhook_rejected", reason="signature")
        raise HTTPException(403, "bad signature")
    if not request.app.state.speech_enabled:
        _event(channel, "voice.call_rejected", reason="speech_off")
        return adapter.reject()
    rid = reservation_for_caller(adapter.caller(request, body))
    grant, g = new_grant(channel, rid, "inbound")
    _event(channel, "voice.call_answered", call_id=g.call_id, reservation_id=rid, known_caller=bool(rid))
    return adapter.answer(grant, g.call_id)


@router.post("/api/channels/{channel}/event", status_code=204)
async def call_event(channel: str, request: Request) -> Response:
    adapter = _adapter(request, channel)
    body = await request.body()
    if not await adapter.verify(request, body):
        raise HTTPException(403, "bad signature")
    _event(channel, "voice.status_webhook", bytes=len(body))
    return Response(status_code=204)


@router.websocket("/api/channels/{channel}/ws")
async def media(channel: str, ws: WebSocket) -> None:
    adapter = ws.app.state.channels.get(channel)
    if not adapter or not adapter.ready():
        await ws.close(code=1008)
        return
    await ws.accept()
    transport, token = await adapter.accept(ws)
    grant = GRANTS.redeem(token, channel)
    if not grant:
        _event(channel, "voice.grant_rejected")
        await ws.close(code=1008)
        return
    ctx = CallContext(grant.call_id, grant.direction, grant.reservation_id, grant.opening)
    app = ws.app
    session = CallSession(
        ctx,
        transport,
        app.state.speech,
        lambda text, rid: _ask(app, text, rid),
        app.state.store,
        vad_threshold=app.state.vad_threshold,
        barge_in=app.state.voice.barge_in,
        callbacks=app.state.callbacks,
    )
    await session.run()
    await transport.hangup()


# ---------------- softphone ----------------


@router.post("/api/channels/browser/session")
def browser_session(body: BrowserSession, request: Request) -> dict:
    _adapter(request, "browser")
    if not request.app.state.speech_enabled:
        raise HTTPException(503, "speech is off: set GRADIUM_API_KEY")
    if body.reservation_id and not pack().reservation_view(body.reservation_id):
        raise HTTPException(404, "reservation not found")
    grant, g = new_grant("browser", body.reservation_id, "browser")
    return {"call_id": g.call_id, "grant": grant, "ws_path": "/api/channels/browser/ws", "format": "pcm_16000"}


# ---------------- Poppy app: username calls ----------------


def _poppy(request: Request) -> PoppyChannel:
    adapter = request.app.state.channels.get("poppy")
    if not isinstance(adapter, PoppyChannel) or not adapter.ready():
        raise HTTPException(404, "poppy channel not configured: set POPPY_API_URL and POPPY_BRAIN_TOKEN")
    return adapter


@router.post("/api/channels/poppy/session")
def poppy_session(body: BrowserSession, request: Request) -> dict:
    """The guest calls in from the Poppy app. Only the Poppy API may ask (shared token); it vouches for the user."""
    adapter = _poppy(request)
    if not adapter.authorized(request):
        raise HTTPException(401, "poppy token required")
    if not request.app.state.speech_enabled:
        raise HTTPException(503, "speech is off: set GRADIUM_API_KEY")
    if not body.reservation_id or not pack().reservation_view(body.reservation_id):
        raise HTTPException(404, "reservation not found")
    grant, g = new_grant("poppy", body.reservation_id, "inbound")
    _event("poppy", "voice.app_call", call_id=g.call_id, reservation_id=body.reservation_id)
    return {"call_id": g.call_id, "grant": grant, "ws_url": adapter.ws_url, "format": "pcm_16000"}


@router.post("/api/channels/poppy/invite")
async def poppy_invite(body: BrowserSession, request: Request) -> dict:
    """A one-use link for the guest to join the Poppy app with a username (no phone number, no e-mail)."""
    _admin(request)
    adapter = _poppy(request)
    res = pack().reservation_view(body.reservation_id or "")
    if not res:
        raise HTTPException(404, "reservation not found")
    try:
        out = await adapter.invite(body.reservation_id or "", res.get("guestFirstName") or "")
    except (ChannelError, httpx.HTTPError) as exc:
        raise HTTPException(502, f"Poppy refused the invitation: {str(exc)[:120]}") from exc
    _event("poppy", "voice.invite", reservation_id=body.reservation_id)
    return {"link": out.get("link"), "expires_at": out.get("expiresAt"), "joined": out.get("joined", False)}


# ---------------- text channels ----------------


@router.post("/api/channels/{channel}/messages")
async def text_message(channel: str, request: Request) -> dict:
    adapter = _adapter(request, channel)
    if not adapter.supports_text:
        raise HTTPException(404, "channel has no text support")
    body = await request.body()
    if not await adapter.verify(request, body):
        _event(channel, "voice.webhook_rejected", reason="signature")
        raise HTTPException(403, "bad signature")
    msg = TextIn.model_validate_json(body)
    rid = msg.reservation_id or reservation_for_caller(msg.sender or "")
    if not rid:
        _event(channel, "channel.message_unmatched")
        return {"reply": None, "case_id": None, "matched": False}
    reply, case_id, _ = await _ask(request.app, msg.text, rid)
    _event(channel, "channel.message", reservation_id=rid, case_id=case_id)
    return {"reply": reply, "case_id": case_id, "matched": True}


# ---------------- outbound ----------------


class DialError(Exception):
    def __init__(self, status: int, detail: str) -> None:
        super().__init__(detail)
        self.status, self.detail = status, detail


async def place_call(app: FastAPI, reservation_id: str, channel: str | None, message: str | None) -> dict:
    """Ring a guest about their stay; used by the outbound endpoint and by scheduled call-backs."""
    voice: VoiceSettings = app.state.voice
    if not app.state.speech_enabled:
        raise DialError(503, "speech is off: set GRADIUM_API_KEY")
    res = pack().reservation_view(reservation_id)
    if not res:
        raise DialError(404, "reservation not found")
    if message and LEAK.search(message):
        raise DialError(422, "message must not contain contact data or codes")
    try:
        adapter = pick_dialer(app.state.channels, channel, voice.default_channel)
    except ChannelError as exc:
        raise DialError(503, str(exc)) from exc
    if isinstance(adapter, PoppyChannel):
        to = reservation_id  # the Poppy API maps it to the guest's username; no number anywhere
    else:
        if not voice.public_url:
            raise DialError(503, "VOICE_PUBLIC_URL is not set")
        to = destination_for(reservation_id, voice)
        if not to:
            raise DialError(409, "no destination: set VOICE_DEMO_TO_NUMBER or VOICE_DIAL_GUESTS=1")
    lang = speech_language(res.get("language"))
    opening = phrase(lang, "outbound", name=res.get("guestFirstName") or "") + (f" {message}" if message else "")
    grant, g = new_grant(adapter.name, reservation_id, "outbound", opening)
    try:
        if isinstance(adapter, PoppyChannel):
            call_ref = await adapter.dial(to, grant, g.call_id, opening)
        else:
            call_ref = await adapter.dial(to, grant, g.call_id)
    except ChannelError as exc:  # Poppy says why (no username yet, nobody reachable); never a number or a key
        GRANTS.redeem(grant, adapter.name)
        _event(adapter.name, "voice.dial_failed", call_id=g.call_id, error="refused")
        raise DialError(409 if isinstance(adapter, PoppyChannel) else 502, str(exc)[:160]) from exc
    except Exception as exc:  # provider errors must not leak numbers or keys back to the caller
        GRANTS.redeem(grant, adapter.name)
        _event(adapter.name, "voice.dial_failed", call_id=g.call_id, error=type(exc).__name__)
        raise DialError(502, "the channel refused the call") from exc
    app.state.store.append(
        "call.dialing",
        run_id=g.call_id,
        actor=f"voice:{adapter.name}",
        summary=f"Calling {res.get('guestFirstName') or 'the guest'} via {adapter.name}",
        payload={"call_id": g.call_id, "channel": adapter.name, "reservation_id": reservation_id},
        refs=[reservation_id],
    )
    _event(adapter.name, "voice.dialing", call_id=g.call_id, reservation_id=reservation_id)
    return {"call_id": g.call_id, "channel": adapter.name, "call_ref": call_ref}


@router.post("/api/calls/outbound")
async def outbound(body: Outbound, request: Request) -> dict:
    _admin(request)
    try:
        return await place_call(request.app, body.reservation_id, body.channel, body.message)
    except DialError as exc:
        raise HTTPException(exc.status, exc.detail) from exc


# ---------------- call-backs and voice messages ----------------
def _callbacks(app: FastAPI) -> Callbacks:
    async def dial(rid: str, message: str) -> str:
        poppy = app.state.channels.get("poppy")
        channel = "poppy" if poppy and poppy.ready() else None
        return (await place_call(app, rid, channel, message))["call_id"]

    async def send(rid: str, text: str, wav: bytes, seconds: float) -> str:
        poppy = app.state.channels.get("poppy")
        if not (isinstance(poppy, PoppyChannel) and poppy.ready()):
            raise ChannelError("the Poppy app channel is off")
        return await poppy.send_voice_message(rid, text, wav, seconds)

    return Callbacks(app.state.store, lambda: app.state.speech, dial, send, SETTINGS.state_dir)


@router.get("/api/callbacks")
def pending_callbacks(request: Request) -> dict:
    now = time.time()
    return {
        "after_s": CALLBACK_AFTER_S,
        "pending": [
            {"callback_id": c.callback_id, "reservation_id": c.reservation_id, "case_id": c.case_id,
             "due_in_s": max(0, round(c.due - now))}
            for c in request.app.state.callbacks.pending()
        ],
    }  # fmt: skip


@router.post("/api/callbacks/{callback_id}/now")
async def callback_now(request: Request, callback_id: str = Path(pattern=r"^cb-[0-9a-f]{12}$")) -> dict:
    """Demo: place a booked call-back now instead of waiting for it."""
    _admin(request)
    cbs: Callbacks = request.app.state.callbacks
    if not any(c.callback_id == callback_id for c in cbs.pending()):
        raise HTTPException(404, "no pending call-back with that id")
    await cbs.tick(now=float("inf"))
    return {"placed": callback_id}


@router.get("/api/reservations/{reservation_id}/voice-messages")
def voice_messages(request: Request, reservation_id: str = Path(pattern=r"^rsv-[a-z0-9]{6,40}$")) -> dict:
    return {"messages": request.app.state.callbacks.messages_for(reservation_id)}


@router.get("/api/voice-messages/{message_id}")
def voice_message_audio(request: Request, message_id: str = Path(pattern=r"^vm-[0-9a-f]{20}$")) -> Response:
    wav = request.app.state.callbacks.audio(message_id)
    if wav is None:
        raise HTTPException(404, "voice message not found")
    return Response(wav, media_type="audio/wav", headers={"cache-control": "private, no-store"})


# ---------------- speech layer for the guest page: STT before the brain, TTS after it ----------------
MAX_CLIP_BYTES = 16000 * 2 * 60  # 60 s of pcm_16000


def _speech_on(request: Request) -> SpeechBackend:
    if not request.app.state.voice.browser_enabled:
        raise HTTPException(404, "speech endpoints are off")
    if not request.app.state.speech_enabled:
        raise HTTPException(503, "speech is off: set GRADIUM_API_KEY")
    return request.app.state.speech


@router.post("/api/speech/stt")
async def speech_to_text(request: Request, language: str = Query("any", pattern=r"^[a-z]{2,3}$")) -> dict:
    """Body: raw pcm_16000 (16-bit LE mono, 16 kHz), at most 60 s. Returns the transcript."""
    speech = _speech_on(request)
    audio = await request.body()
    if not audio or len(audio) > MAX_CLIP_BYTES or len(audio) % 2:
        raise HTTPException(422, "send 16 kHz 16-bit mono PCM, at most 60 s")
    t0 = time.perf_counter()
    try:
        tr = await transcribe(speech, audio, "pcm_16000", language)
    except GradiumError as exc:
        raise HTTPException(502, "speech-to-text failed") from exc
    ms = round((time.perf_counter() - t0) * 1000)
    audio_ms = len(audio) // 32
    timing = {"ms": ms, "audio_ms": audio_ms, "connect_ms": tr.connect_ms, "transcribe_ms": tr.transcribe_ms}
    log.info(json.dumps({"event": "speech.stt", "words": len(tr.text.split()), **timing}))
    return {"text": tr.text, **timing}


@router.post("/api/speech/tts")
async def text_to_speech(body: Speak, request: Request) -> Response:
    """Speak a reply in the guest's language (English if Gradium has no voice for it). Returns WAV."""
    speech = _speech_on(request)
    try:
        out = await synthesize_bytes(speech, for_speech(body.text), "pcm_16000", speech_language(body.language))
    except GradiumError as exc:
        raise HTTPException(502, "text-to-speech failed") from exc
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(out.audio)
    audio_ms = len(out.audio) // 32
    log.info(
        json.dumps(
            {
                "event": "speech.tts",
                "ms": out.total_ms,
                "first_audio_ms": out.first_audio_ms,
                "audio_ms": audio_ms,
                "chars": len(body.text),
            }
        )
    )
    return Response(
        buf.getvalue(),
        media_type="audio/wav",
        headers={
            "x-tts-ms": str(out.total_ms),
            "x-tts-first-audio-ms": str(out.first_audio_ms),
            "x-audio-ms": str(audio_ms),
            "access-control-expose-headers": "x-tts-ms, x-tts-first-audio-ms, x-audio-ms",
        },
    )
