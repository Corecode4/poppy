"""Turn-taking for phone-style calls: when the caller has finished, and when they really want to interrupt.

Two rules make a call feel natural (the same split Pipecat and LiveKit use):

1. End of turn is not the same as a pause. People pause mid-sentence ("my heating is... not working"). A short
   silence only makes us *ask* whether the turn is over; Smart Turn v3 (pipecat-ai/smart-turn, BSD-2, an 8 MB
   int8 ONNX model on CPU) listens to the last 8 s of audio and says whether the speaker sounds finished. Without
   the model file a text check stands in (a turn ending in "and", "because", "um" is not finished). If the caller
   sounds unfinished we keep listening, up to a hard limit.
2. Not every sound is an interruption. "mhm", "ok", "ja" while the agent talks are backchannels, and words that
   repeat what the agent is saying are its own voice coming back through the caller's speaker. Neither stops the
   agent; a real sentence does.

Nothing here logs what the caller said.
"""

import logging
import os
import re
from pathlib import Path

import numpy as np

log = logging.getLogger("case_brain.calls")

SAMPLE_RATE = 16_000
WINDOW_S = 8
# Silence after the last word before we give up waiting for an unfinished sentence.
# Counted from the last word that arrived; the flush that collects late words already took ~1 s of the pause.
MAX_HOLD_S = float(os.environ.get("TURN_MAX_HOLD_S", "1.6"))
# Words heard this long after the agent stops may still be its own voice (speech-to-text runs ~1 s behind).
ECHO_TAIL_S = 1.2
COMPLETE_AT = 0.5

BACKCHANNEL = {
    # en
    "mhm", "mm", "mmm", "hm", "uh", "um", "hmm", "uh-huh", "uhhuh", "aha", "ah", "oh", "ok", "okay", "yeah", "yes",
    "yep", "right",
    "sure", "cool", "great", "alright", "fine", "i", "see",
    # de, fr, es, it, nl
    "ja", "genau", "jo", "achso", "klar", "gut", "oui", "d'accord", "si", "sí", "vale", "claro", "va", "bene", "certo",
    "jawel", "prima",
}  # fmt: skip
UNFINISHED = re.compile(
    r"(?:\b(?:and|or|but|so|because|then|the|a|an|my|to|with|of|in|um+|uh+|er+|erm|like|und|oder|aber|weil|dass|"
    r"also|der|die|das|ein|eine|mein|meine|äh+|ähm+|et|mais|parce|que|le|la|les|mon|ma|euh|y|pero|porque|el|mi|"
    r"e|ma|perché|il|en|maar|omdat|de|het)|,|\.\.\.|…)$",
    re.IGNORECASE,
)
_WORD = re.compile(r"[\w'-]+", re.UNICODE)
_SPELLED = re.compile(r"\b(?:\w\.\s?){2,}")  # STT writes "mhm" as "M.H.M." (or "M. H. M." over several events)
_HUM = re.compile(r"^(?:m+h*m+|h+m+|mm+-?hm+|uh+-?huh|u+h+|a+h+a*|o+h+)$")


def words_of(text: str) -> list[str]:
    # Up to three spelled letters is a hum STT could not place ("M.H.M.", "M.A.M."); only decisions use this,
    # the brain still gets the words as heard.
    text = _SPELLED.sub(
        lambda m: (lambda s: "mhm " if len(s) <= 3 else s + " ")(re.sub(r"[.\s]", "", m.group(0))), text
    )
    return ["mhm" if _HUM.match(w) else w for w in (w.lower() for w in _WORD.findall(text))]


def is_backchannel(words: list[str]) -> bool:
    """Only acknowledgement words, and few of them: 'mhm', 'ok yeah', 'ja genau'."""
    return 0 < len(words) <= 3 and all(w in BACKCHANNEL for w in words)


def is_noise(words: list[str]) -> bool:
    """Hums and stray letters ('mhm', 'M.', 'uh'): never a turn on their own, whenever they are said."""
    return bool(words) and all(w == "mhm" or w in {"uh", "um", "er", "erm", "äh", "ähm", "euh"} or len(w) == 1
                               for w in words)  # fmt: skip


def is_echo(words: list[str], agent_text: str) -> bool:
    """The words appear in order inside what the agent is saying: its voice leaking back into the caller's mic.
    Acknowledgement words are ignored on both sides, so 'mhm' mixed into the echo does not hide it."""
    words = [w for w in words if w not in BACKCHANNEL]
    if not words or not agent_text:
        return False
    said = words_of(agent_text)
    i = 0
    for w in said:
        if i < len(words) and w == words[i]:
            i += 1
    return i == len(words)


def echo_prefix(chunks: list[str], agent_text: str) -> int:
    """How many leading chunks of what was heard only repeat the agent."""
    k = 0
    for i in range(1, len(chunks) + 1):
        if is_echo(words_of(" ".join(chunks[:i])), agent_text):
            k = i
    return k


def wants_the_floor(words: list[str], agent_text: str) -> bool:
    """Caller speech while the agent talks that should stop the agent: two or more real words, not echo."""
    real = [w for w in words if w not in BACKCHANNEL and len(w) > 1]
    return len(real) >= 2 and not is_echo(real, agent_text)


def text_says_finished(text: str) -> float:
    """Fallback end-of-turn guess from the transcript alone."""
    t = text.strip()
    if not t:
        return 0.0
    if UNFINISHED.search(t):
        return 0.15
    if t.endswith(("?", ".", "!")):
        return 0.9
    return 0.7


# ---------------- audio ----------------
def _ulaw_table() -> np.ndarray:
    u = ~np.arange(256, dtype=np.int32) & 0xFF
    sign, exp, mant = u & 0x80, (u >> 4) & 0x07, u & 0x0F
    mag = (((mant << 3) + 0x84) << exp) - 0x84
    return np.where(sign, -mag, mag).astype(np.float32) / 32768.0


def _alaw_table() -> np.ndarray:
    a = np.arange(256, dtype=np.int32) ^ 0x55
    sign, exp, mant = a & 0x80, (a >> 4) & 0x07, a & 0x0F
    mag = np.where(exp == 0, (mant << 4) + 8, ((mant << 4) + 0x108) << np.maximum(exp - 1, 0))
    return np.where(sign, mag, -mag).astype(np.float32) / 32768.0


_ULAW, _ALAW = _ulaw_table(), _alaw_table()


def to_float16k(data: bytes, fmt: str) -> np.ndarray:
    """Caller audio in the transport's format to float32 mono at 16 kHz."""
    if fmt == "ulaw_8000":
        x, rate = _ULAW[np.frombuffer(data, np.uint8)], 8000
    elif fmt == "alaw_8000":
        x, rate = _ALAW[np.frombuffer(data, np.uint8)], 8000
    else:
        rate = int(fmt.split("_")[1])
        x = np.frombuffer(data[: len(data) // 2 * 2], "<i2").astype(np.float32) / 32768.0
    if rate == SAMPLE_RATE or not len(x):
        return x
    n = int(len(x) * SAMPLE_RATE / rate)
    return np.interp(np.linspace(0, len(x) - 1, n), np.arange(len(x)), x).astype(np.float32)


class AudioWindow:
    """The last 8 s of caller audio, kept as raw bytes and converted only when asked."""

    def __init__(self, fmt: str) -> None:
        self.fmt = fmt
        bytes_per_s = {"ulaw_8000": 8000, "alaw_8000": 8000}.get(fmt) or int(fmt.split("_")[1]) * 2
        self.cap = bytes_per_s * WINDOW_S
        self.buf = bytearray()

    def add(self, frame: bytes) -> None:
        self.buf.extend(frame)
        if len(self.buf) > self.cap:
            del self.buf[: len(self.buf) - self.cap]

    def samples(self) -> np.ndarray:
        return to_float16k(bytes(self.buf), self.fmt)


# ---------------- Smart Turn v3 ----------------
def _mel_filters(n_mels: int = 80, n_fft: int = 400, sr: int = SAMPLE_RATE) -> np.ndarray:
    """Slaney mel filterbank, as librosa.filters.mel / Whisper's feature extractor build it."""

    def hz_to_mel(f: np.ndarray) -> np.ndarray:
        f = np.asarray(f, dtype=np.float64)
        return np.where(
            f >= 1000.0, 15.0 + np.log(np.maximum(f, 1e-10) / 1000.0) / (np.log(6.4) / 27.0), f / (200.0 / 3)
        )

    def mel_to_hz(m: np.ndarray) -> np.ndarray:
        return np.where(m >= 15.0, 1000.0 * np.exp((np.log(6.4) / 27.0) * (m - 15.0)), m * (200.0 / 3))

    fft_f = np.linspace(0, sr / 2, n_fft // 2 + 1)
    mel_f = mel_to_hz(np.linspace(hz_to_mel(0.0), hz_to_mel(sr / 2), n_mels + 2))
    fdiff = np.diff(mel_f)
    ramps = mel_f[:, None] - fft_f[None, :]
    lower = -ramps[:-2] / fdiff[:-1, None]
    upper = ramps[2:] / fdiff[1:, None]
    weights = np.maximum(0, np.minimum(lower, upper))
    weights *= (2.0 / (mel_f[2:] - mel_f[:-2]))[:, None]
    return weights.astype(np.float32)


_MEL = _mel_filters()
_HANN = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(400) / 400)).astype(np.float32)  # periodic, like torch


def whisper_features(audio: np.ndarray) -> np.ndarray:
    """(1, 80, 800) log-mel input for Smart Turn: the last 8 s, zero padded in front, as WhisperFeatureExtractor
    (chunk_length=8, do_normalize=True) builds it."""
    n = SAMPLE_RATE * WINDOW_S
    x = audio[-n:].astype(np.float32)
    x = np.pad(x, (n - len(x), 0))
    x = (x - x.mean()) / np.sqrt(x.var() + 1e-7)
    x = np.pad(x, 200, mode="reflect")
    frames = np.lib.stride_tricks.sliding_window_view(x, 400)[::160]
    power = np.abs(np.fft.rfft(frames * _HANN, axis=-1)) ** 2
    mel = _MEL @ power[:-1].T
    log_spec = np.log10(np.maximum(mel, 1e-10))
    log_spec = np.maximum(log_spec, log_spec.max() - 8.0)
    return ((log_spec + 4.0) / 4.0)[None].astype(np.float32)


DEFAULT_MODEL = Path(os.environ.get("SMART_TURN_MODEL", "models/smart-turn-v3.2-cpu.onnx"))


class EndOfTurn:
    """Smart Turn v3 when the ONNX file is there, the transcript check otherwise."""

    def __init__(self, model: Path | None = DEFAULT_MODEL) -> None:
        self.session = None
        self.source = "text"
        if model and model.is_file():
            try:
                import onnxruntime as ort

                opts = ort.SessionOptions()
                opts.inter_op_num_threads = 1
                opts.intra_op_num_threads = 2
                opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
                self.session = ort.InferenceSession(str(model), opts, providers=["CPUExecutionProvider"])
                self.input = self.session.get_inputs()[0].name
                self.source = "smart-turn-v3"
            except Exception as exc:  # a broken file must not break calls
                log.warning("smart turn model not loaded: %s", type(exc).__name__)

    def probability(self, audio: np.ndarray, text: str) -> float:
        """Probability that the caller has finished their turn (blocking; run it in a thread)."""
        if self.session is None or len(audio) < SAMPLE_RATE // 4:
            return text_says_finished(text)
        out = self.session.run(None, {self.input: whisper_features(audio)})
        p = float(np.asarray(out[0]).reshape(-1)[0])
        # A transcript that plainly trails off overrides a confident audio guess.
        return min(p, 0.3) if UNFINISHED.search(text.strip()) else p


_SHARED: EndOfTurn | None = None


def end_of_turn() -> EndOfTurn:
    global _SHARED
    if _SHARED is None:
        _SHARED = EndOfTurn()
        log.info("end of turn detection: %s", _SHARED.source)
    return _SHARED
