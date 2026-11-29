"""Turn-taking on a call: the agent lets the caller finish, does not stop for 'mhm' or its own echo, stops for a
real interruption, and never answers a sentence the caller has already moved past. Scripted speech, real timing."""

import asyncio
from collections.abc import AsyncIterator

import numpy as np

from case_brain.application.voice.call_session import CallContext, CallSession
from case_brain.application.voice.turn_taking import (
    AudioWindow,
    EndOfTurn,
    echo_prefix,
    is_backchannel,
    is_echo,
    is_noise,
    text_says_finished,
    to_float16k,
    wants_the_floor,
    whisper_features,
    words_of,
)
from case_brain.infrastructure.speech.gradium import SttFlushed, SttPause, SttText

SARAH = "rsv-03585cf0370c"


# ---------------- rules ----------------
def test_acknowledgements_and_echo_do_not_take_the_floor():
    agent = "Hi Sarah, this is the Poppy guest line. How can I help you?"
    assert is_backchannel(words_of("mhm")) and is_backchannel(words_of("ok yeah")) and is_backchannel(["ja", "genau"])
    assert not is_backchannel(words_of("no wait")) and not is_backchannel([])
    for heard in (
        "M.H.M.",
        "M. H. M.",
        "M.A.M.",
        "Mm-hmm.",
        "Hmm",
        "Uh-huh",
        "mmhm",
        "Ah.",
    ):  # how speech-to-text writes them
        assert is_backchannel(words_of(heard)), heard
    assert is_noise(words_of("M.")) and is_noise(words_of("uh mhm")) and not is_noise(words_of("ok"))
    assert is_echo(words_of("poppy guest line"), agent) and not is_echo(words_of("guest poppy"), agent)
    assert not wants_the_floor(words_of("mhm okay"), agent)
    assert not wants_the_floor(words_of("the poppy guest line how can"), agent), "its own voice coming back"
    assert wants_the_floor(words_of("sorry the heating is broken"), agent)
    assert echo_prefix(["Poppy", "guest", "line", "my", "shower"], agent) == 3


def test_a_trailing_sentence_does_not_count_as_finished():
    assert text_says_finished("the heating is not working and") < 0.5
    assert text_says_finished("die Heizung geht nicht weil") < 0.5
    assert text_says_finished("um") < 0.5
    assert text_says_finished("When does the technician come?") > 0.5
    assert text_says_finished("the radiator is cold") > 0.5


def test_audio_is_converted_and_windowed_for_smart_turn():
    assert len(to_float16k(b"\xff" * 800, "ulaw_8000")) == 1600, "8 kHz phone audio is upsampled to 16 kHz"
    assert abs(to_float16k(b"\xff" * 10, "ulaw_8000")).max() < 1e-3, "ulaw 0xff is silence"
    w = AudioWindow("pcm_16000")
    for _ in range(600):  # 12 s of 20 ms frames
        w.add(b"\x01\x00" * 320)
    assert len(w.samples()) == 8 * 16000, "only the last 8 s are kept"
    tone = np.sin(2 * np.pi * 440 * np.arange(16000 * 3) / 16000).astype(np.float32)
    feats = whisper_features(tone)
    assert feats.shape == (1, 80, 800) and feats.dtype == np.float32 and np.isfinite(feats).all()
    assert EndOfTurn(model=None).source == "text"


# ---------------- a call ----------------
class Stt:
    def __init__(self) -> None:
        self.q: asyncio.Queue = asyncio.Queue()

    def say(self, text: str) -> None:
        for w in text.split():
            self.q.put_nowait(SttText(w, 0.0))

    async def send(self, audio: bytes) -> None:
        return None

    async def flush(self, flush_id: int) -> None:
        self.q.put_nowait(SttFlushed(flush_id))

    async def events(self) -> AsyncIterator:
        while True:  # a VAD step every 40 ms saying "silence", like Gradium between words
            try:
                yield await asyncio.wait_for(self.q.get(), 0.04)
            except TimeoutError:
                yield SttPause(0.95)

    async def close(self) -> None:
        return None


class Speech:
    def __init__(self, stt: Stt, seconds: float = 1.0) -> None:
        self.stt, self.seconds, self.spoken = stt, seconds, []

    async def open_stt(self, fmt, language):
        return self.stt

    async def synthesize(self, text, fmt, language) -> AsyncIterator[bytes]:
        self.spoken.append(text)
        for _ in range(int(self.seconds / 0.02)):
            yield b"\x00" * 640


class Line:
    provider, fmt = "test", "pcm_16000"

    def __init__(self) -> None:
        self.clears, self.said, self.closed = 0, [], asyncio.Event()

    async def audio_in(self) -> AsyncIterator[bytes]:
        await self.closed.wait()
        if False:
            yield b""

    async def send_audio(self, frame: bytes) -> None:
        return None

    async def clear(self) -> None:
        self.clears += 1

    async def notify(self, role: str, text: str) -> None:
        self.said.append((role, text))

    async def hangup(self) -> None:
        self.closed.set()


def _call(client, ask_delay: float = 0.0, speech_s: float = 1.0):
    stt, line, asked = Stt(), Line(), []

    async def ask(text: str, rid: str):
        asked.append(text)
        await asyncio.sleep(ask_delay)
        return f"Answer to: {text}", None

    session = CallSession(
        CallContext("call-test", "browser", SARAH),
        line,
        Speech(stt, speech_s),
        ask,
        client.app.state.store,
        turns=EndOfTurn(model=None),
    )
    return session, stt, line, asked


async def _run(session, script):
    task = asyncio.create_task(session.run())
    try:
        await script()
    finally:
        session._done.set()
        await asyncio.wait_for(task, 5)


def test_mhm_and_echo_while_the_agent_talks_change_nothing(client):
    session, stt, line, asked = _call(client)

    async def script():
        await asyncio.sleep(0.3)  # greeting is playing
        stt.say("mhm")
        await asyncio.sleep(0.2)
        stt.say("Poppy guest line")
        await asyncio.sleep(2.0)  # greeting ends, echo tail passes

    asyncio.run(_run(session, script))
    assert line.clears == 0 and session.stats.barge_ins == 0
    assert asked == [], "neither became a turn"


def test_a_real_sentence_stops_the_agent_and_is_answered(client):
    session, stt, line, asked = _call(client, speech_s=2.0)

    async def script():
        await asyncio.sleep(0.3)
        stt.say("sorry the heating is broken")
        await asyncio.sleep(1.0)

    asyncio.run(_run(session, script))
    assert session.stats.barge_ins == 1 and line.clears == 1
    assert asked == ["sorry the heating is broken"]


def test_an_unfinished_sentence_is_held_until_the_caller_goes_on(client):
    session, stt, line, asked = _call(client, speech_s=0.2)

    async def script():
        await asyncio.sleep(1.8)  # greeting and its echo tail are over
        stt.say("my heating is not working and")
        await asyncio.sleep(0.8)
        assert asked == [], "a pause after 'and' is not the end of the turn"
        stt.say("the radiator is cold.")
        await asyncio.sleep(0.6)

    asyncio.run(_run(session, script))
    assert asked == ["my heating is not working and the radiator is cold."]
    assert session.stats.held_turns >= 1


def test_a_reply_the_caller_has_moved_past_is_not_spoken(client):
    session, stt, line, asked = _call(client, ask_delay=0.8, speech_s=0.2)

    async def script():
        await asyncio.sleep(1.8)
        stt.say("the shower is cold.")
        await asyncio.sleep(0.3)  # the brain is still working on it
        stt.say("and the wifi is down too.")
        await asyncio.sleep(2.5)

    asyncio.run(_run(session, script))
    assert asked == ["the shower is cold.", "and the wifi is down too."]
    replies = [t for r, t in line.said if r == "agent" and t.startswith("Answer to")]
    assert replies == ["Answer to: and the wifi is down too."], "the stale answer would talk over the caller"
    assert session.stats.dropped_replies == 1
