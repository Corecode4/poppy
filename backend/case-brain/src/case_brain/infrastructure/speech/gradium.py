"""Gradium speech: streaming speech-to-text and text-to-speech over WebSocket.

Protocol (docs.gradium.ai, API reference "tts-websocket" and "stt-websocket"):
- auth header `x-api-key`; the first client message is `setup`, the server answers `ready`
- audio travels base64 in the `audio` field of JSON messages
- STT emits `text` (transcribed words), `end_text`, and `step` every 80 ms with voice activity
  (`vad[i].inactivity_prob` for horizons 0.5/1/2/3 s), which we use to detect the end of a turn
- TTS takes `text` messages, then `end_of_stream`, and streams `audio` back until its own `end_of_stream`

Telephony formats are native on both sides (`ulaw_8000`, `pcm_8000`, `pcm_16000`, ...), so no resampling here.
Transcripts and audio are never logged.
"""

import base64
import contextlib
import json
import logging
import os
import time
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Literal, Protocol

import websockets
from websockets.asyncio.client import ClientConnection

log = logging.getLogger("case_brain.speech")

AudioFormat = Literal["ulaw_8000", "alaw_8000", "pcm_8000", "pcm_16000", "pcm_24000"]

# Bytes per 20 ms frame, used for pacing audio to the caller.
FRAME_BYTES_20MS: dict[str, int] = {
    "ulaw_8000": 160,
    "alaw_8000": 160,
    "pcm_8000": 320,
    "pcm_16000": 640,
    "pcm_24000": 960,
}

STT_LANGUAGES = {"en", "fr", "es", "pt", "de"}

# One catalogue voice per language Gradium speaks (docs voice list). Other languages fall back to English.
VOICES: dict[str, str] = {
    "en": "Bla6SbVMczYnOhfK",  # Marlowe
    "de": "MxhgvuHuUER7qjmL",  # Jule
    "fr": "0fvH6XAKvA748v2v",  # Tiphaine
    "es": "zQ07ICK7Zqh1EGIq",  # Sibilia
    "pt": "PFqBlOXTW2ah2iBK",  # Tainá
}


class GradiumError(RuntimeError):
    """The Gradium server returned an `error` message or closed the session early."""


@dataclass(frozen=True)
class GradiumConfig:
    api_key: str
    tts_url: str = "wss://api.gradium.ai/api/speech/tts"
    stt_url: str = "wss://api.gradium.ai/api/speech/asr"
    tts_model: str = "default"
    stt_model: str = "default"
    # STT latency/accuracy trade-off (docs: 7..55, 16 is the suggested start).
    stt_delay_in_frames: int = 16
    # Which VAD horizon ends a turn (index into vad[]: 0=0.5 s, 1=1 s, 2=2 s, 3=3 s) and the probability needed.
    vad_horizon_index: int = 1
    vad_threshold: float = 0.6
    voice_overrides: dict[str, str] = field(default_factory=dict)

    @property
    def enabled(self) -> bool:
        return bool(self.api_key)

    def voice_for(self, lang: str) -> str:
        return self.voice_overrides.get(lang) or VOICES.get(lang) or VOICES["en"]


def load_config() -> GradiumConfig:
    overrides = {
        lang: os.environ[f"GRADIUM_VOICE_{lang.upper()}"]
        for lang in VOICES
        if os.environ.get(f"GRADIUM_VOICE_{lang.upper()}")
    }
    return GradiumConfig(
        api_key=os.environ.get("GRADIUM_API_KEY", ""),
        tts_url=os.environ.get("GRADIUM_TTS_URL", GradiumConfig.tts_url),
        stt_url=os.environ.get("GRADIUM_STT_URL", GradiumConfig.stt_url),
        tts_model=os.environ.get("GRADIUM_TTS_MODEL", "default"),
        stt_model=os.environ.get("GRADIUM_STT_MODEL", "default"),
        stt_delay_in_frames=int(os.environ.get("GRADIUM_STT_DELAY_FRAMES", "16")),
        vad_horizon_index=int(os.environ.get("GRADIUM_VAD_HORIZON_INDEX", "1")),
        vad_threshold=float(os.environ.get("GRADIUM_VAD_THRESHOLD", "0.6")),
        voice_overrides=overrides,
    )


# ---------------- events the STT stream yields ----------------
@dataclass(frozen=True)
class SttText:
    text: str
    start_s: float


@dataclass(frozen=True)
class SttPause:
    """End-of-turn signal: the caller has likely stopped speaking."""

    inactivity_prob: float


@dataclass(frozen=True)
class SttFlushed:
    """Every word for the audio sent before the flush request has been emitted."""

    flush_id: int


SttEvent = SttText | SttPause | SttFlushed


class SttSession(Protocol):
    async def send(self, audio: bytes) -> None: ...
    async def flush(self, flush_id: int) -> None: ...
    def events(self) -> AsyncIterator[SttEvent]: ...
    async def close(self) -> None: ...


class SpeechBackend(Protocol):
    """What a call needs from a speech vendor. Gradium in production, a scripted fake in tests."""

    async def open_stt(self, fmt: AudioFormat, language: str) -> SttSession: ...
    def synthesize(self, text: str, fmt: AudioFormat, language: str) -> AsyncIterator[bytes]: ...


def _check(msg: dict) -> dict:
    if msg.get("type") == "error":
        raise GradiumError(f"gradium error {msg.get('code')}: {str(msg.get('message'))[:200]}")
    return msg


async def _recv_json(ws: ClientConnection) -> dict:
    raw = await ws.recv()
    return _check(json.loads(raw))


class GradiumStt:
    """One streaming transcription session per caller audio stream."""

    def __init__(self, ws: ClientConnection, cfg: GradiumConfig) -> None:
        self._ws = ws
        self._cfg = cfg
        self.request_id = ""

    @classmethod
    async def open(cls, cfg: GradiumConfig, fmt: AudioFormat, language: str) -> "GradiumStt":
        ws = await websockets.connect(cfg.stt_url, additional_headers={"x-api-key": cfg.api_key}, max_size=2**22)
        session = cls(ws, cfg)
        await ws.send(
            json.dumps(
                {
                    "type": "setup",
                    "model_name": cfg.stt_model,
                    "input_format": fmt,
                    "json_config": {
                        "language": language if language in STT_LANGUAGES else "any",
                        "delay_in_frames": cfg.stt_delay_in_frames,
                    },
                }
            )
        )
        ready = await _recv_json(ws)
        if ready.get("type") != "ready":
            await ws.close()
            raise GradiumError(f"expected ready, got {ready.get('type')}")
        session.request_id = str(ready.get("request_id", ""))
        return session

    async def send(self, audio: bytes) -> None:
        await self._ws.send(json.dumps({"type": "audio", "audio": base64.b64encode(audio).decode()}))

    async def flush(self, flush_id: int) -> None:
        """Ask for the words still in the model's delay window; answered by `flushed` (SttFlushed)."""
        await self._ws.send(json.dumps({"type": "flush", "flush_id": flush_id}))

    async def events(self) -> AsyncIterator[SttEvent]:
        idx = self._cfg.vad_horizon_index
        async for raw in self._ws:
            msg = _check(json.loads(raw))
            kind = msg.get("type")
            if kind == "text" and msg.get("text"):
                yield SttText(str(msg["text"]), float(msg.get("start_s") or 0.0))
            elif kind in ("step", "vad"):
                vad = msg.get("vad") or []
                if len(vad) > idx:
                    yield SttPause(float(vad[idx].get("inactivity_prob", 0.0)))
            elif kind == "flushed":
                yield SttFlushed(int(msg.get("flush_id") or 0))
            elif kind == "end_of_stream":
                return

    async def close(self) -> None:
        with contextlib.suppress(websockets.ConnectionClosed):
            await self._ws.send(json.dumps({"type": "end_of_stream"}))
        await self._ws.close()


class GradiumBackend:
    def __init__(self, cfg: GradiumConfig) -> None:
        self.cfg = cfg

    async def open_stt(self, fmt: AudioFormat, language: str) -> SttSession:
        return await GradiumStt.open(self.cfg, fmt, language)

    async def synthesize(self, text: str, fmt: AudioFormat, language: str) -> AsyncIterator[bytes]:
        """Stream speech for one utterance. Cancelling the consumer closes the socket (barge-in)."""
        async with websockets.connect(
            self.cfg.tts_url, additional_headers={"x-api-key": self.cfg.api_key}, max_size=2**22
        ) as ws:
            await ws.send(
                json.dumps(
                    {
                        "type": "setup",
                        "model_name": self.cfg.tts_model,
                        "voice_id": self.cfg.voice_for(language),
                        "output_format": fmt,
                    }
                )
            )
            ready = await _recv_json(ws)
            if ready.get("type") != "ready":
                raise GradiumError(f"expected ready, got {ready.get('type')}")
            await ws.send(json.dumps({"type": "text", "text": text}))
            await ws.send(json.dumps({"type": "end_of_stream"}))
            async for raw in ws:
                msg = _check(json.loads(raw))
                if msg.get("type") == "audio" and msg.get("audio"):
                    yield base64.b64decode(msg["audio"])
                elif msg.get("type") == "end_of_stream":
                    return


@dataclass(frozen=True)
class Speech:
    audio: bytes
    first_audio_ms: int  # request start until the first audio chunk: what a listener waits before hearing anything
    total_ms: int


async def synthesize_bytes(backend: SpeechBackend, text: str, fmt: AudioFormat, language: str) -> Speech:
    """Whole utterance as one buffer (guest page), with time to first audio and total synthesis time."""
    t0 = time.perf_counter()
    first = 0
    out = bytearray()
    async for chunk in backend.synthesize(text, fmt, language):
        if not out:
            first = round((time.perf_counter() - t0) * 1000)
        out.extend(chunk)
    return Speech(bytes(out), first, round((time.perf_counter() - t0) * 1000))


@dataclass(frozen=True)
class Transcript:
    text: str
    connect_ms: int  # open the socket, setup, wait for `ready`
    transcribe_ms: int  # stream the clip, flush, wait for `flushed`


async def transcribe(backend: SpeechBackend, audio: bytes, fmt: AudioFormat, language: str) -> Transcript:
    """One recorded clip to text: stream it in 80 ms chunks, flush, and collect words until `flushed`."""
    t0 = time.perf_counter()
    stt = await backend.open_stt(fmt, language)
    t1 = time.perf_counter()
    try:
        chunk = FRAME_BYTES_20MS[fmt] * 4
        for i in range(0, len(audio), chunk):
            await stt.send(audio[i : i + chunk])
        await stt.flush(1)
        words: list[str] = []
        async for ev in stt.events():
            if isinstance(ev, SttText):
                words.append(ev.text)
            elif isinstance(ev, SttFlushed):
                break
        text = " ".join(" ".join(words).split())
        return Transcript(text, round((t1 - t0) * 1000), round((time.perf_counter() - t1) * 1000))
    finally:
        await stt.close()
