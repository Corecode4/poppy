"""A live phone call between a guest and the case brain.

caller audio ─► transport ─► Gradium STT ─► turn detector (VAD pause) ─► Brain.handle(text, reservation)
caller ear  ◄─ transport ◄─ pacer (20 ms frames) ◄─ Gradium TTS ◄──────── reply text (leak-filtered by the brain)

The brain decides what to do and what to say; this module only turns speech into guest messages and replies
back into speech. A transport hides the phone network (Vonage, Twilio) or the browser softphone. While the agent
speaks, new caller speech interrupts it (barge-in). Unknown callers are identified by full name before the
brain sees anything. Transcripts and phone numbers are never logged; the guest message itself is part of the case
record, as for chat.
"""

import asyncio
import contextlib
import json
import logging
import re
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass, field
from typing import Literal, Protocol

from case_brain.application.voice.callbacks import Callbacks, callback_answer, needs_followup
from case_brain.application.voice.turn_taking import (
    COMPLETE_AT,
    ECHO_TAIL_S,
    MAX_HOLD_S,
    AudioWindow,
    EndOfTurn,
    echo_prefix,
    end_of_turn,
    is_backchannel,
    is_echo,
    is_noise,
    wants_the_floor,
    words_of,
)
from case_brain.infrastructure.data_pack import pack
from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.speech.gradium import (
    FRAME_BYTES_20MS,
    VOICES,
    AudioFormat,
    GradiumError,
    SpeechBackend,
    SttFlushed,
    SttPause,
    SttSession,
    SttText,
)

log = logging.getLogger("case_brain.calls")

Direction = Literal["inbound", "outbound", "browser"]
# Time the pacer may run ahead of real time; small, so a barge-in silences the agent quickly.
LEAD_MS = 120
FILLER_AFTER_S = 1.2
MAX_IDENTIFY_ATTEMPTS = 3
MAX_SPOKEN_CHARS = 700


class Transport(Protocol):
    """One call leg's audio, in the format the provider uses on the wire."""

    provider: str
    fmt: AudioFormat

    def audio_in(self) -> AsyncIterator[bytes]: ...
    async def send_audio(self, frame: bytes) -> None: ...
    async def clear(self) -> None: ...
    async def notify(self, role: str, text: str) -> None: ...
    async def hangup(self) -> None: ...


# Answer one guest turn: (text, reservation id) -> (reply, case id) or (reply, case id, steps done on the open case).
# Brain.handle in production; the steps tell the call whether someone else acts, so a call-back makes sense.
AskFn = Callable[[str, str], Awaitable[tuple]]


PHRASES: dict[str, dict[str, str]] = {
    "en": {
        "greeting": "Hi {name}, this is the Poppy guest line. How can I help you?",
        "greeting_unknown": "Hi, this is the Poppy guest line. To find your booking, please tell me your "
        "first and last name.",
        "identified": "Thank you, I found your booking. How can I help you?",
        "not_found": "Sorry, I could not find a booking under that name. Please say your first and last name again.",
        "handoff": "I could not find your booking. A colleague from our guest team will call you back shortly. "
        "Goodbye.",
        "filler": "One moment, I am checking that for you.",
        "error": "Sorry, something went wrong on my side. A colleague will follow up with you shortly.",
        "goodbye": "Thank you for calling. Goodbye.",
        "offer_callback": "Would you like us to call you back when there is news?",
        "callback_booked": "Alright, we will call you back in about {minutes} minutes.",
        "voice_message": "No problem. I will send you a short voice message with the update instead.",
        "outbound": "Hi {name}, this is Poppy calling about your stay.",
    },
    "de": {
        "greeting": "Hallo {name}, hier ist die Gästehotline von Poppy. Wie kann ich helfen?",
        "greeting_unknown": "Hallo, hier ist die Gästehotline von Poppy. Bitte nennen Sie mir Ihren Vor- und "
        "Nachnamen, damit ich Ihre Buchung finde.",
        "identified": "Danke, ich habe Ihre Buchung gefunden. Wie kann ich helfen?",
        "not_found": "Ich konnte unter diesem Namen keine Buchung finden. Bitte nennen Sie noch einmal Vor- und "
        "Nachnamen.",
        "handoff": "Ich konnte Ihre Buchung nicht finden. Eine Kollegin aus dem Gästeteam ruft Sie gleich zurück. "
        "Auf Wiederhören.",
        "filler": "Einen Moment, ich schaue nach.",
        "error": "Entschuldigung, bei mir ist ein Fehler aufgetreten. Eine Kollegin meldet sich gleich bei Ihnen.",
        "goodbye": "Danke für Ihren Anruf. Auf Wiederhören.",
        "offer_callback": "Sollen wir Sie zurückrufen, sobald es Neuigkeiten gibt?",
        "callback_booked": "Gut, wir rufen Sie in etwa {minutes} Minuten zurück.",
        "voice_message": "Kein Problem. Ich schicke Ihnen stattdessen eine kurze Sprachnachricht mit dem Stand.",
        "outbound": "Hallo {name}, hier ist Poppy, wir rufen wegen Ihres Aufenthalts an.",
    },
    "fr": {
        "greeting": "Bonjour {name}, ici la ligne client de Poppy. Comment puis-je vous aider ?",
        "greeting_unknown": "Bonjour, ici la ligne client de Poppy. Pour trouver votre réservation, "
        "dites-moi votre prénom et votre nom.",
        "identified": "Merci, j'ai trouvé votre réservation. Comment puis-je vous aider ?",
        "not_found": "Je ne trouve pas de réservation à ce nom. Pouvez-vous répéter votre prénom et votre nom ?",
        "handoff": "Je ne trouve pas votre réservation. Un collègue vous rappelle rapidement. Au revoir.",
        "filler": "Un instant, je vérifie.",
        "error": "Désolé, une erreur s'est produite. Un collègue vous recontacte rapidement.",
        "goodbye": "Merci de votre appel. Au revoir.",
        "offer_callback": "Voulez-vous que nous vous rappelions dès qu'il y a du nouveau ?",
        "callback_booked": "Très bien, nous vous rappelons dans environ {minutes} minutes.",
        "voice_message": "Pas de souci. Je vous envoie plutôt un court message vocal avec les nouvelles.",
        "outbound": "Bonjour {name}, ici Poppy, nous vous appelons au sujet de votre séjour.",
    },
    "es": {
        "greeting": "Hola {name}, le atiende la línea de huéspedes de Poppy. ¿En qué puedo ayudarle?",
        "greeting_unknown": "Hola, le atiende la línea de huéspedes de Poppy. Para encontrar su reserva, "
        "dígame su nombre y apellido.",
        "identified": "Gracias, he encontrado su reserva. ¿En qué puedo ayudarle?",
        "not_found": "No encuentro una reserva con ese nombre. Por favor, repita su nombre y apellido.",
        "handoff": "No encuentro su reserva. Un compañero le llamará en breve. Adiós.",
        "filler": "Un momento, lo compruebo.",
        "error": "Lo siento, ha ocurrido un error. Un compañero le contactará en breve.",
        "goodbye": "Gracias por llamar. Adiós.",
        "offer_callback": "¿Quiere que le llamemos cuando haya novedades?",
        "callback_booked": "De acuerdo, le llamaremos en unos {minutes} minutos.",
        "voice_message": "No hay problema. Le enviaré un breve mensaje de voz con la novedad.",
        "outbound": "Hola {name}, le llamamos de Poppy por su estancia.",
    },
    "pt": {
        "greeting": "Olá {name}, aqui é a linha de hóspedes da Poppy. Como posso ajudar?",
        "greeting_unknown": "Olá, aqui é a linha de hóspedes da Poppy. Para encontrar a sua reserva, "
        "diga o seu nome e apelido.",
        "identified": "Obrigado, encontrei a sua reserva. Como posso ajudar?",
        "not_found": "Não encontro uma reserva com esse nome. Repita, por favor, o seu nome e apelido.",
        "handoff": "Não encontro a sua reserva. Um colega liga-lhe em breve. Adeus.",
        "filler": "Um momento, vou verificar.",
        "error": "Desculpe, ocorreu um erro. Um colega entra em contacto em breve.",
        "goodbye": "Obrigado pela chamada. Adeus.",
        "offer_callback": "Quer que lhe liguemos de volta quando houver novidades?",
        "callback_booked": "Muito bem, ligamos de volta dentro de cerca de {minutes} minutos.",
        "voice_message": "Sem problema. Envio-lhe antes uma curta mensagem de voz com a novidade.",
        "outbound": "Olá {name}, fala a Poppy sobre a sua estadia.",
    },
}

GOODBYE = re.compile(
    r"\b(bye|goodbye|that'?s all|tschüss|tschüs|auf wiederhören|auf wiedersehen|das war'?s|au revoir|adiós|adios|"
    r"adeus|ciao|arrivederci)\b",
    re.I,
)
MARKDOWN = re.compile(r"[*_#`>|]+|\[([^\]]*)\]\([^)]*\)")
URL = re.compile(r"https?://\S+")


def speech_language(lang: str | None) -> str:
    """The language the agent speaks: the guest's if Gradium has a voice for it, otherwise English."""
    return lang if lang in VOICES else "en"


def phrase(lang: str, key: str, **kw: str) -> str:
    return PHRASES.get(lang, PHRASES["en"])[key].format(**kw)


def for_speech(text: str) -> str:
    """Strip chat formatting and cap the length at a sentence boundary so the reply sounds natural."""
    t = URL.sub("", text)
    t = MARKDOWN.sub(lambda m: m.group(1) or " ", t)
    t = re.sub(r"^\s*[-•]\s+", "", t, flags=re.M)
    t = re.sub(r"\s+", " ", t).strip()
    if len(t) <= MAX_SPOKEN_CHARS:
        return t
    cut = t[:MAX_SPOKEN_CHARS]
    end = max(cut.rfind(". "), cut.rfind("! "), cut.rfind("? "))
    return cut[: end + 1] if end > 200 else cut


def identify_by_name(text: str) -> str | None:
    """A reservation whose guest first AND last name both occur in the utterance, if exactly one matches.

    Only reservations around the snapshot (during the stay or upcoming) count. The caller is told only that a
    booking was found, never which unit, so a guessed name reveals nothing.
    """
    words = set(re.findall(r"[\wÀ-ÿ'-]+", text.lower()))
    hits = []
    for rid, r in pack().reservations.items():
        if r.get("lifecycleState") not in ("during_stay", "pre_checkin", "confirmed"):
            continue
        g = r.get("guest") or {}
        first, last = str(g.get("firstName") or "").lower(), str(g.get("lastName") or "").lower()
        if first and last and first in words and all(part in words for part in last.split()):
            hits.append(rid)
    return hits[0] if len(hits) == 1 else None


@dataclass
class CallContext:
    call_id: str
    direction: Direction
    reservation_id: str | None = None
    opening: str | None = None  # outbound: what we called about, spoken first


@dataclass
class CallStats:
    turns: int = 0
    barge_ins: int = 0
    case_ids: set[str] = field(default_factory=set)
    turn_checks: int = 0
    held_turns: int = 0  # pauses where the caller sounded unfinished, so we kept listening
    dropped_replies: int = 0
    outcome: str = "completed"
    error: str | None = None


def new_call_id() -> str:
    return "call-" + uuid.uuid4().hex[:12]


class CallSession:
    def __init__(
        self,
        ctx: CallContext,
        transport: Transport,
        speech: SpeechBackend,
        ask: AskFn,
        store: EventStore,
        *,
        vad_threshold: float = 0.6,
        barge_in: bool = True,
        turns: EndOfTurn | None = None,
        callbacks: Callbacks | None = None,
    ) -> None:
        self.ctx = ctx
        self.t = transport
        self.speech = speech
        self.ask = ask
        self.store = store
        self.vad_threshold = vad_threshold
        self.barge_in = barge_in
        self.stats = CallStats()
        res = pack().reservation_view(ctx.reservation_id) if ctx.reservation_id else None
        self.guest_name = (res or {}).get("guestFirstName") or ""
        self.lang = speech_language((res or {}).get("language"))
        self._stt_lang = (res or {}).get("language") or "any"
        self._words: list[str] = []
        self._turns: asyncio.Queue[str] = asyncio.Queue()
        self._playback: asyncio.Task[None] | None = None
        self._speak_lock = asyncio.Lock()
        self._identify_attempts = 0
        self._flush_id = 0
        self._flushing: int | None = None
        self._done = asyncio.Event()
        # turn-taking state (see turn_taking.py)
        self.eot = turns or end_of_turn()
        self._audio = AudioWindow(transport.fmt)
        self._last_word = 0.0
        self._judged = False  # end of turn already asked for this silence
        self._overlap: list[str] = []  # words heard while the agent talks, not yet given to the turn
        self._agent_text = ""
        self._agent_until = 0.0  # when the agent's audio ended, for the echo tail
        self._overlapped = False  # the turn being built started while the agent was talking
        # push-to-talk: once the client sends {"type":"talk"}, the button decides when a turn starts and ends
        self.ptt = False
        self._holding = False
        self._stt: SttSession | None = None
        if hasattr(transport, "on_control"):
            transport.on_control = self._control
        # call-back offer
        self.callbacks = callbacks
        self._offered = False
        self._offer_case: str | None = None
        self._offer_open = False
        self._background: set[asyncio.Task] = set()

    # ---------------- event log ----------------
    def _emit(self, type_: str, summary: str, payload: dict, case_id: str | None = None) -> None:
        self.store.append(
            type_,
            run_id=self.ctx.call_id,
            actor=f"voice:{self.t.provider}",
            summary=summary,
            case_id=case_id,
            payload={"call_id": self.ctx.call_id, **payload},
            refs=[self.ctx.reservation_id] if self.ctx.reservation_id else (),
        )

    # ---------------- main loop ----------------
    async def run(self) -> CallStats:
        t0 = time.monotonic()
        self._emit(
            "call.started",
            f"{self.ctx.direction.capitalize()} call via {self.t.provider}"
            + (f" with {self.guest_name}" if self.guest_name else " from an unknown caller"),
            {
                "direction": self.ctx.direction,
                "provider": self.t.provider,
                "reservation_id": self.ctx.reservation_id,
                "language": self.lang,
            },
        )
        stt: SttSession | None = None
        tasks: list[asyncio.Task[None]] = []
        try:
            stt = await self.speech.open_stt(self.t.fmt, self._stt_lang)
            self._stt = stt
            tasks = [
                asyncio.create_task(self._pump(stt), name="pump"),
                asyncio.create_task(self._listen(stt), name="listen"),
                asyncio.create_task(self._work(), name="work"),
            ]
            await self._say(self._opening())
            await self._done.wait()
        except (GradiumError, OSError) as exc:
            self.stats.outcome, self.stats.error = "failed", type(exc).__name__
        finally:
            for task in tasks:
                task.cancel()
            for task in tasks:
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await task
            if self._playback:
                self._playback.cancel()
            if stt:
                with contextlib.suppress(Exception):
                    await stt.close()
            duration = round(time.monotonic() - t0, 1)
            self._emit(
                "call.ended",
                f"Call ended after {duration:.0f}s, {self.stats.turns} turn(s)",
                {
                    "duration_s": duration,
                    "turns": self.stats.turns,
                    "barge_ins": self.stats.barge_ins,
                    "held_turns": self.stats.held_turns,
                    "dropped_replies": self.stats.dropped_replies,
                    "end_of_turn": self.eot.source,
                    "case_ids": sorted(self.stats.case_ids),
                    "outcome": self.stats.outcome,
                },
            )
            log.info(
                json.dumps(
                    {
                        "event": "call.ended",
                        "call_id": self.ctx.call_id,
                        "provider": self.t.provider,
                        "direction": self.ctx.direction,
                        "reservation_id": self.ctx.reservation_id,
                        "language": self.lang,
                        "duration_s": duration,
                        "turns": self.stats.turns,
                        "barge_ins": self.stats.barge_ins,
                        "case_ids": sorted(self.stats.case_ids),
                        "outcome": self.stats.outcome,
                        "error": self.stats.error,
                    }
                )
            )
        return self.stats

    def _opening(self) -> str:
        if self.ctx.opening:
            return self.ctx.opening
        if self.ctx.reservation_id:
            return phrase(self.lang, "greeting", name=self.guest_name)
        return phrase(self.lang, "greeting_unknown")

    async def _pump(self, stt: SttSession) -> None:
        """Caller audio to STT in ~80 ms chunks (Gradium's frame size). Ends the call when the caller hangs up."""
        chunk = FRAME_BYTES_20MS[self.t.fmt] * 4
        buf = bytearray()
        async for frame in self.t.audio_in():
            self._audio.add(frame)
            buf.extend(frame)
            while len(buf) >= chunk:
                await stt.send(bytes(buf[:chunk]))
                del buf[:chunk]
        self._done.set()

    async def _listen(self, stt: SttSession) -> None:
        """Words accumulate until a pause. A pause triggers a flush, which collects the words still in the model's
        delay window (STT runs ~1.3 s behind the audio, so "...and" may not have arrived yet). Only then do we ask
        whether the caller sounds finished; if not, we keep listening until new words or MAX_HOLD_S of quiet."""
        async for ev in stt.events():
            if isinstance(ev, SttText):
                await self._heard(ev.text)
            elif isinstance(ev, SttPause):
                if self.ptt or not self._words or self._flushing is not None or ev.inactivity_prob < self.vad_threshold:
                    continue
                if not self._judged:
                    self._flush_id += 1
                    self._flushing = self._flush_id
                    await stt.flush(self._flush_id)
                elif time.monotonic() - self._last_word >= MAX_HOLD_S:
                    await self._end_turn()
            elif isinstance(ev, SttFlushed) and ev.flush_id == self._flushing:
                self._flushing = None
                if self.ptt or await self._turn_is_over():  # with the button, letting go is the end of the turn
                    await self._end_turn()
        self._done.set()

    async def _control(self, msg: dict) -> None:
        """Push-to-talk from the client: {"type":"talk","down":true} on press, false on release."""
        if msg.get("type") != "talk":
            return
        self.ptt = True
        if msg.get("down"):
            self._holding = True
            self._overlap.clear()
            if self._agent_audible():  # pressing the button is an explicit interruption
                await self._interrupt()
            return
        self._holding = False
        if self._stt and self._flushing is None:
            self._flush_id += 1
            self._flushing = self._flush_id
            await self._stt.flush(self._flush_id)

    async def _end_turn(self) -> None:
        text = re.sub(r"\s+", " ", " ".join(self._words)).strip()
        words = words_of(text)
        overlapped, self._overlapped = self._overlapped, False
        self._words.clear()
        self._judged = False
        if not text or is_noise(words) or (overlapped and is_backchannel(words)):
            return  # a hum or a cough, or 'mhm' said over the agent: not something to answer
        await self._turns.put(text)

    def _agent_audible(self) -> bool:
        return bool(self._playback and not self._playback.done())

    async def _heard(self, text: str) -> None:
        """A recognised word. While the agent talks, words wait in `_overlap`: a real sentence stops the agent and
        starts the caller's turn; 'mhm' does not. Just after it stops, its own voice may still come back from the
        caller's speaker (speech-to-text runs ~1 s behind), so words that only repeat it are dropped."""
        now = time.monotonic()
        if self.ptt:  # only what is said while the button is held (or still arriving for it) counts
            if self._holding or self._flushing is not None:
                self._words.append(text)
                self._last_word = now
            return
        audible = self._agent_audible()
        tail = not audible and now - self._agent_until < ECHO_TAIL_S and not self._words
        if not (audible or tail):
            self._words.append(text)
        else:
            self._overlap.append(text)
            words = words_of(" ".join(self._overlap))
            if audible:
                if not wants_the_floor(words, self._agent_text):
                    return
                if self.barge_in:
                    await self._interrupt()
                self._overlapped = True
                self._words.extend(self._overlap)
            else:
                if is_echo(words, self._agent_text):
                    return
                self._words.extend(self._overlap[echo_prefix(self._overlap, self._agent_text) :])
            self._overlap.clear()
        self._last_word, self._judged = now, False

    def _settle_overlap(self) -> None:
        """When the agent stops: words heard during its speech that were neither acknowledgement nor echo
        ('bye' on its own) start the caller's turn."""
        words = words_of(" ".join(self._overlap))
        if words and not is_backchannel(words) and not is_echo(words, self._agent_text):
            self._words.extend(self._overlap)
            self._last_word, self._judged = time.monotonic(), False
        self._overlap.clear()

    async def _turn_is_over(self) -> bool:
        """All words of the pause are in: does the caller sound finished? Asked once per pause."""
        silent = time.monotonic() - self._last_word
        self._judged = True
        text = " ".join(self._words)
        audio = self._audio.samples()
        p = await asyncio.to_thread(self.eot.probability, audio, text)
        self.stats.turn_checks += 1
        if p < COMPLETE_AT:
            self.stats.held_turns += 1
        return p >= COMPLETE_AT or silent >= MAX_HOLD_S

    def _caller_is_talking(self) -> bool:
        """Real words are being collected for a new turn, or one is already waiting."""
        if not self._turns.empty():
            return True
        words = words_of(" ".join(self._words))
        return bool(words) and not is_backchannel(words)

    async def _work(self) -> None:
        while True:
            text = await self._turns.get()
            while not self._turns.empty():  # the caller said more while we were busy: answer it all at once
                text = f"{text} {self._turns.get_nowait()}"
            self.stats.turns += 1
            await self.t.notify("guest", text)
            if self._offer_open and await self._offer_answered(text):
                if GOODBYE.search(text):
                    await self._say(phrase(self.lang, "goodbye"))
                    await self._finish("goodbye")
                    return
                continue
            if GOODBYE.search(text) and len(text.split()) <= 6:
                await self._say(phrase(self.lang, "goodbye"))
                await self._finish("goodbye")
                return
            if not self.ctx.reservation_id:
                if not await self._identify(text):
                    return
                continue
            await self._answer(text, self.ctx.reservation_id)

    async def _identify(self, text: str) -> bool:
        rid = identify_by_name(text)
        self._identify_attempts += 1
        self._emit(
            "call.identify",
            "Caller identified by name" if rid else f"Caller not identified (attempt {self._identify_attempts})",
            {"matched": bool(rid), "attempt": self._identify_attempts},
        )
        if rid:
            self.ctx.reservation_id = rid
            res = pack().reservation_view(rid) or {}
            self.guest_name = res.get("guestFirstName") or ""
            self.lang = speech_language(res.get("language"))
            await self._say(phrase(self.lang, "identified"))
            return True
        if self._identify_attempts >= MAX_IDENTIFY_ATTEMPTS:
            self._emit("call.handoff", "Unknown caller handed to the guest team for a call-back", {})
            await self._say(phrase(self.lang, "handoff"))
            await self._finish("handoff")
            return False
        await self._say(phrase(self.lang, "not_found"))
        return True

    async def _answer(self, text: str, rid: str) -> None:
        job = asyncio.create_task(self.ask(text, rid))
        done, _ = await asyncio.wait({job}, timeout=FILLER_AFTER_S)
        if not done and not self._caller_is_talking():
            await self._say(phrase(self.lang, "filler"))
        try:
            out = await job
            reply, case_id = out[0], out[1]
            steps: set[str] = set(out[2]) if len(out) > 2 else set()
        except Exception as exc:  # the caller must hear something, whatever failed inside the brain
            self.stats.error = type(exc).__name__
            log.warning(
                json.dumps({"event": "call.brain_failed", "call_id": self.ctx.call_id, "error": type(exc).__name__})
            )
            await self._say(phrase(self.lang, "error"))
            return
        if case_id:
            self.stats.case_ids.add(case_id)
        self._emit(
            "call.turn",
            f"Spoken turn {self.stats.turns} answered" + (f" on {case_id}" if case_id else ""),
            {"turn": self.stats.turns, "words": len(text.split())},
            case_id=case_id,
        )
        if self._caller_is_talking():
            # The caller moved on while the brain worked; answering the old sentence now would talk over them and
            # sound out of sync. The case already has it, and the next turn's answer is built on the same case.
            self.stats.dropped_replies += 1
            self._emit("call.reply_dropped", "Reply held back: the caller kept talking", {"turn": self.stats.turns})
            return
        spoken = for_speech(reply) or phrase(self.lang, "error")
        if self.callbacks and not self._offered and needs_followup(steps):
            # Someone else acts now (a technician, the team): offer to ring back with the news, once per call.
            self._offered, self._offer_open, self._offer_case = True, True, case_id
            spoken = f"{spoken} {phrase(self.lang, 'offer_callback')}"
            self._emit("call.callback_offered", "Offered to call the guest back", {}, case_id=case_id)
        await self._say(spoken)

    async def _offer_answered(self, text: str) -> bool:
        """The turn right after the offer: yes books a call-back, no sends a voice message, anything else is a
        normal turn (the offer lapses)."""
        self._offer_open = False
        ans = callback_answer(text)
        if ans is None or not self.callbacks or not self.ctx.reservation_id:
            return False
        rid, case_id = self.ctx.reservation_id, self._offer_case
        if ans == "yes":
            delay = self.callbacks.schedule(rid, case_id, self.lang, self.ctx.call_id)
            await self._say(phrase(self.lang, "callback_booked", minutes=str(max(1, round(delay / 60)))))
        else:
            await self._say(phrase(self.lang, "voice_message"))
            task = asyncio.create_task(self.callbacks.voice_message(rid, case_id, self.lang))
            self._background.add(task)
            task.add_done_callback(self._background.discard)
        self._emit("call.callback_answer", f"Guest answered the call-back offer: {ans}", {"answer": ans},
                   case_id=case_id)  # fmt: skip
        return True

    async def _finish(self, outcome: str) -> None:
        self.stats.outcome = outcome
        await self.t.hangup()
        self._done.set()

    # ---------------- speaking ----------------
    async def _say(self, text: str) -> None:
        async with self._speak_lock:
            await self.t.notify("agent", text)
            self._agent_text, self._overlap = text, []
            self._playback = asyncio.create_task(self._play(text))
            with contextlib.suppress(asyncio.CancelledError):
                await self._playback
            self._agent_until = time.monotonic()
            self._settle_overlap()

    async def _play(self, text: str) -> None:
        frame = FRAME_BYTES_20MS[self.t.fmt]
        buf = bytearray()
        start = time.monotonic()
        sent_ms = 0
        async for chunk in self.speech.synthesize(text, self.t.fmt, self.lang):
            buf.extend(chunk)
            while len(buf) >= frame:
                ahead = sent_ms - (time.monotonic() - start) * 1000
                if ahead > LEAD_MS:
                    await asyncio.sleep((ahead - LEAD_MS) / 1000)
                await self.t.send_audio(bytes(buf[:frame]))
                del buf[:frame]
                sent_ms += 20
        if buf:
            await self.t.send_audio(bytes(buf).ljust(frame, b"\xff" if self.t.fmt == "ulaw_8000" else b"\x00"))
            sent_ms += 20
        # Hold the speaking state until the caller has heard the audio, so barge-in still works at the end.
        remaining = sent_ms - (time.monotonic() - start) * 1000
        if remaining > 0:
            await asyncio.sleep(remaining / 1000)

    async def _interrupt(self) -> None:
        if self._playback and not self._playback.done():
            self._playback.cancel()
            self._playback = None  # silent from now on, even before the task has finished cancelling
            self.stats.barge_ins += 1
            await self.t.clear()
