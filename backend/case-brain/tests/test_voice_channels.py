"""Channels and calls end to end, with a scripted speech backend instead of Gradium (no keys, no network).

The fake speech backend is injected through app.state (dependency injection), the brain is the real one on its
deterministic path, and the call runs over a real WebSocket through the open media protocol.
"""

import asyncio
import json
import time
from collections.abc import AsyncIterator

import pytest

from case_brain.application.voice.grants import GRANTS, Grant
from case_brain.infrastructure.speech.gradium import AudioFormat, SttFlushed, SttPause, SttText
from case_brain.shared.signing import sign, signature_ok

SARAH = "rsv-03585cf0370c"  # S04, Lindenhof Balcony 21, guest Sarah Whitfield


class ScriptedStt:
    """Turns each caller audio chunk tagged b"say:<text>" into text + a pause, like Gradium's text + step VAD."""

    def __init__(self) -> None:
        self.queue: asyncio.Queue = asyncio.Queue()

    async def send(self, audio: bytes) -> None:
        text = audio.rstrip(b"\x00").decode(errors="ignore")
        if text.startswith("say:"):
            for word in text[4:].split():
                await self.queue.put(SttText(word, 0.0))
            await self.queue.put(SttPause(0.95))

    async def flush(self, flush_id: int) -> None:
        await self.queue.put(SttText("(late)", 0.0))  # words still in the delay window arrive before `flushed`
        await self.queue.put(SttFlushed(flush_id))

    async def events(self) -> AsyncIterator:
        while True:  # like Gradium: a VAD step every 80 ms when nothing else happens
            try:
                yield await asyncio.wait_for(self.queue.get(), 0.08)
            except TimeoutError:
                yield SttPause(0.95)

    async def close(self) -> None:
        return None


class ScriptedSpeech:
    def __init__(self) -> None:
        self.spoken: list[str] = []

    async def open_stt(self, fmt: AudioFormat, language: str) -> ScriptedStt:
        return ScriptedStt()

    async def synthesize(self, text: str, fmt: AudioFormat, language: str) -> AsyncIterator[bytes]:
        self.spoken.append(text)
        yield b"\x00" * 640  # 20 ms of pcm_16000 silence


def _speech(client) -> ScriptedSpeech:
    speech = ScriptedSpeech()
    client.app.state.speech = speech
    client.app.state.speech_enabled = True
    return speech


def _say(text: str) -> bytes:
    """One 80 ms pcm_16000 chunk (what the session forwards to STT) carrying the scripted utterance."""
    return f"say:{text}".encode().ljust(2560, b"\x00")


def _until(ws, want: str) -> list[dict]:
    seen = []
    while True:
        msg = ws.receive()
        if msg.get("text"):
            data = json.loads(msg["text"])
            seen.append(data)
            if data.get("type") == "transcript" and data["role"] == "agent" and want in data["text"]:
                return seen
            if data.get("type") == "hangup":
                return seen


def test_browser_call_turns_speech_into_a_case_and_speaks_the_reply(client):
    speech = _speech(client)
    session = client.post("/api/channels/browser/session", json={"reservation_id": SARAH}).json()
    with client.websocket_connect(session["ws_path"]) as ws:
        ws.send_text(json.dumps({"type": "start", "grant": session["grant"], "format": "pcm_16000"}))
        _until(ws, "Sarah")
        ws.send_bytes(_say("The shower is cold, no hot water since this morning"))
        seen = _until(ws, "")
        guest = [m["text"] for m in seen if m.get("type") == "transcript" and m["role"] == "guest"]
        assert guest == ["The shower is cold, no hot water since this morning (late)"], "late words stay in the turn"
        ws.send_bytes(_say("ok bye"))
        _until(ws, "Goodbye")
    deadline = time.time() + 5
    while time.time() < deadline:
        events = client.get("/api/events").json()
        if any(e["type"] == "call.ended" for e in events):
            break
        time.sleep(0.05)
    types = [e["type"] for e in events]
    assert "call.started" in types and "call.turn" in types and "call.ended" in types
    assert "case.opened" in types, "the spoken message must open a case like a chat message"
    ended = next(e for e in events if e["type"] == "call.ended")
    assert ended["payload"]["turns"] == 2 and ended["payload"]["case_ids"]
    assert speech.spoken[0].startswith("Hi Sarah")
    assert not any("+" in e["summary"] for e in events if e["type"].startswith("call.")), "no numbers in events"


def test_media_socket_without_a_valid_grant_is_closed(client):
    _speech(client)
    with client.websocket_connect("/api/channels/browser/ws") as ws:
        ws.send_text(json.dumps({"type": "start", "grant": "forged", "format": "pcm_16000"}))
        assert ws.receive()["type"] == "websocket.close"


def test_a_grant_works_once_and_only_on_its_own_channel():
    token = GRANTS.mint(Grant("browser", SARAH, "browser", "call-x", None, time.time() + 60))
    assert GRANTS.redeem(token, "twilio") is None, "a browser grant must not open a phone channel"
    token = GRANTS.mint(Grant("browser", SARAH, "browser", "call-y", None, time.time() + 60))
    assert GRANTS.redeem(token, "browser") is not None
    assert GRANTS.redeem(token, "browser") is None, "replaying a grant must fail"


def test_selfhosted_signature_rejects_tampering_and_replay():
    body = b'{"caller":"+490000000"}'
    now = int(time.time())
    sig = sign("s3cret-for-tests", str(now), body)
    assert signature_ok("s3cret-for-tests", str(now), body, sig)
    assert not signature_ok("s3cret-for-tests", str(now), body + b" ", sig), "tampered body"
    assert not signature_ok("s3cret-for-tests", str(now - 3600), body, sign("s3cret-for-tests", str(now - 3600), body))


@pytest.fixture
def selfhosted(client, monkeypatch):
    monkeypatch.setenv("SELFHOSTED_SECRET", "s3cret-for-tests")
    from case_brain.interfaces.http.routers import voice

    voice.setup(client.app)
    _speech(client)
    return client


def _signed(body: dict) -> tuple[bytes, dict]:
    raw = json.dumps(body).encode()
    ts = str(int(time.time()))
    return raw, {
        "content-type": "application/json",
        "x-poppy-timestamp": ts,
        "x-poppy-signature": sign("s3cret-for-tests", ts, raw),
    }


def test_selfhosted_inbound_call_needs_a_signature_and_returns_a_grant(selfhosted):
    raw, headers = _signed({"caller": "+44 0000 000000"})
    assert selfhosted.post("/api/channels/selfhosted/answer", content=raw).status_code == 403
    bad = dict(headers, **{"x-poppy-signature": "v1=00"})
    assert selfhosted.post("/api/channels/selfhosted/answer", content=raw, headers=bad).status_code == 403
    answer = selfhosted.post("/api/channels/selfhosted/answer", content=raw, headers=headers).json()
    assert answer["grant"] and answer["ws_url"].endswith("/api/channels/selfhosted/ws")
    assert "pcm_16000" in answer["formats"] and "ulaw_8000" in answer["formats"]


def test_selfhosted_text_message_reaches_the_brain(selfhosted):
    raw, headers = _signed({"reservation_id": SARAH, "text": "The shower is cold, no hot water since this morning"})
    out = selfhosted.post("/api/channels/selfhosted/messages", content=raw, headers=headers).json()
    assert out["matched"] and out["case_id"] and out["reply"]


def test_unconfigured_channels_are_not_reachable(client):
    _speech(client)
    assert client.post("/api/channels/vonage/answer", json={"from": "1"}).status_code == 404
    assert client.post("/api/channels/selfhosted/messages", json={}).status_code == 404
    status = client.get("/api/channels").json()
    assert status["channels"]["browser"]["ready"] and not status["channels"]["twilio"]["ready"]


def test_outbound_refuses_codes_unconfigured_channels_and_missing_destinations(client, monkeypatch):
    monkeypatch.setenv("VOICE_PUBLIC_URL", "https://voice.example.test")
    monkeypatch.setenv("SELFHOSTED_SECRET", "s3cret-for-tests")
    monkeypatch.setenv("SELFHOSTED_DIAL_URL", "https://bridge.example.test/dial")
    from case_brain.interfaces.http.routers import voice

    voice.setup(client.app)
    _speech(client)
    r = client.post("/api/calls/outbound", json={"reservation_id": SARAH, "message": "Your door code is 4711#"})
    assert r.status_code == 422, "codes are never read out on a call"
    r = client.post("/api/calls/outbound", json={"reservation_id": SARAH, "channel": "twilio"})
    assert r.status_code == 503, "an unconfigured channel cannot dial"
    r = client.post("/api/calls/outbound", json={"reservation_id": SARAH, "channel": "selfhosted"})
    assert r.status_code == 409, "without a demo number or VOICE_DIAL_GUESTS nobody is dialled"
    r = client.post("/api/calls/outbound", json={"reservation_id": SARAH, "to": "+19005550100"})
    assert r.status_code == 409, "the request cannot choose the destination"


def test_guest_page_voice_turn_runs_stt_then_brain_then_tts(client):
    """The guest page's pipeline: recorded clip -> /api/speech/stt -> /api/ask -> /api/speech/tts -> WAV."""
    speech = _speech(client)
    assert "guest" in client.get("/guest").text.lower()
    stt = client.post(
        "/api/speech/stt?language=en",
        content=_say("The shower is cold, no hot water since this morning"),
        headers={"content-type": "application/octet-stream"},
    ).json()
    assert stt["text"] == "The shower is cold, no hot water since this morning (late)"
    assert {"ms", "audio_ms", "connect_ms", "transcribe_ms"} <= stt.keys()
    out = client.post(
        "/api/ask", json={"role": "guest", "reservation_id": SARAH, "text": stt["text"], "run_id": "0123456789ab"}
    ).json()
    assert out["case_id"] and out["answer"] and out["run_id"] == "0123456789ab"
    stages = {s["stage"]: s for s in out["timings"]["stages"]}
    assert {"intake", "classifier", "triage", "planner", "writer"} <= stages.keys(), "every brain stage is timed"
    assert sum(s["ms"] for s in stages.values()) == out["timings"]["total_ms"], "stage times add up to the run"
    wav = client.post("/api/speech/tts", json={"text": "**Sorry** about that.", "language": "en"})
    assert wav.status_code == 200 and wav.content[:4] == b"RIFF"
    assert {"x-tts-ms", "x-tts-first-audio-ms", "x-audio-ms"} <= wav.headers.keys()
    assert speech.spoken[-1] == "Sorry about that.", "chat formatting is stripped before speaking"


def test_speech_endpoints_reject_bad_audio_and_need_a_speech_key(client):
    _speech(client)
    assert client.post("/api/speech/stt", content=b"\x00").status_code == 422, "odd byte count is not 16-bit PCM"
    too_long = b"\x00" * (16000 * 2 * 61)
    assert client.post("/api/speech/stt", content=too_long).status_code == 422
    client.app.state.speech_enabled = False
    assert client.post("/api/speech/tts", json={"text": "hi"}).status_code == 503


def test_a_run_id_cannot_be_reused(client):
    body = {"role": "guest", "reservation_id": SARAH, "text": "Where is the hair dryer?", "run_id": "abcdefabcdef"}
    assert client.post("/api/ask", json=body).status_code == 200
    assert client.post("/api/ask", json=body).status_code == 409


def test_brain_timings_attribute_gaps_to_stages():
    from case_brain.application.timings import brain_timings
    from case_brain.domain.events import Event

    def ev(sec: float, type_: str, actor: str, payload: dict | None = None) -> Event:
        return Event(0, "x", f"2026-11-29T10:00:{sec:06.3f}+00:00", type_, None, "r", actor, "", payload or {}, [])

    t = brain_timings(
        [
            ev(0, "message.received", "guest"),
            ev(0.5, "classified", "classifier"),
            ev(0.6, "agent.started", "investigator_agent"),
            ev(4.6, "tool.called", "investigator_agent"),
            ev(4.9, "tool.result", "get_unit_context"),
            ev(9.6, "usage.recorded", "meter", {"agent": "investigator_agent", "seconds": 9.0}),
            ev(9.7, "step.executed", "actuator"),
        ]
    )
    rows = {r["stage"]: r for r in t["stages"]}
    assert t["total_ms"] == 9700
    assert rows["investigator"]["ms"] == 9100 and rows["investigator"]["model_ms"] == 9000
    assert rows["investigator"]["tools"] == 1, "tool results count toward the agent that called them"
    assert rows["classifier"]["ms"] == 500 and rows["actions"]["ms"] == 100


POPPY_TOKEN = "p" * 40


@pytest.fixture
def poppy(client, monkeypatch):
    monkeypatch.setenv("POPPY_API_URL", "http://poppy-api.test")
    monkeypatch.setenv("POPPY_BRAIN_TOKEN", POPPY_TOKEN)
    monkeypatch.setenv("POPPY_MEDIA_URL", "ws://localhost:8000")
    from case_brain.interfaces.http.routers import voice

    voice.setup(client.app)
    _speech(client)
    return client


def test_poppy_app_calls_dial_a_reservation_never_a_number(poppy, monkeypatch):
    from case_brain.interfaces.http.channels import PoppyChannel

    dialled = {}

    async def fake_post(self, path, body):
        dialled.update(path=path, **body)
        return {"callId": "c-1"}

    monkeypatch.setattr(PoppyChannel, "_post", fake_post)
    r = poppy.post("/api/calls/outbound", json={"reservation_id": SARAH, "channel": "poppy"})
    assert r.status_code == 200, r.text
    assert dialled["path"] == "/api/brain/calls" and dialled["reservationId"] == SARAH
    assert dialled["wsUrl"] == "ws://localhost:8000/api/channels/poppy/ws" and dialled["opening"].startswith("Hi Sarah")
    assert not any(ch.isdigit() for ch in dialled["opening"]), "no number is ever read out or sent"


def test_poppy_inbound_session_needs_the_shared_token_and_streams_on_the_poppy_channel(poppy):
    body = {"reservation_id": SARAH}
    assert poppy.post("/api/channels/poppy/session", json=body).status_code == 401
    bad = {"authorization": "Bearer " + "x" * 40}
    assert poppy.post("/api/channels/poppy/session", json=body, headers=bad).status_code == 401
    ok = {"authorization": f"Bearer {POPPY_TOKEN}"}
    session = poppy.post("/api/channels/poppy/session", json=body, headers=ok).json()
    assert session["ws_url"] == "ws://localhost:8000/api/channels/poppy/ws"
    with poppy.websocket_connect("/api/channels/poppy/ws") as ws:
        ws.send_text(json.dumps({"type": "start", "grant": session["grant"], "format": "pcm_16000"}))
        assert any(m.get("role") == "agent" for m in _until(ws, "Sarah"))


def test_poppy_channel_is_off_without_a_long_token(client, monkeypatch):
    monkeypatch.setenv("POPPY_API_URL", "http://poppy-api.test")
    monkeypatch.setenv("POPPY_BRAIN_TOKEN", "short")
    from case_brain.interfaces.http.routers import voice

    voice.setup(client.app)
    assert client.post("/api/channels/poppy/session", json={"reservation_id": SARAH}).status_code == 404
    assert not client.get("/api/channels").json()["channels"]["poppy"]["ready"]
