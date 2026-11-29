"""Call-backs and voice messages: what happens after the agent asks "shall we call you back when there is news?".

Yes  -> a call-back is scheduled (`callback.scheduled`) and placed when due through the guest's app channel; the
        call opens with the case's latest status and then continues as a normal conversation.
No   -> a short voice message with the same status is recorded now (`voice_message.created`) and sent to the
        guest's Poppy app; if they have not joined it, it waits on the guest page.
A call-back that cannot be placed (app offline, no channel) becomes a voice message, so the guest always hears.

The event log is the schedule: a restart keeps every pending call-back. Times are wall clock (the data pack's
simulated "now" is for case logic, not for ringing a phone).
"""

import asyncio
import io
import logging
import os
import re
import time
import uuid
import wave
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

from case_brain.domain import vendors
from case_brain.domain.case import current
from case_brain.infrastructure.data_pack import pack, snapshot_now
from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.speech.gradium import SpeechBackend, synthesize_bytes

log = logging.getLogger("case_brain.calls")

# Demo default: ring back after two minutes. A real line would use the case's next update time.
CALLBACK_AFTER_S = int(os.environ.get("CALLBACK_AFTER_S", "120"))
TICK_S = 5
# Steps after which the guest is waiting on someone else, so news will follow.
OFFER_AFTER = {"create_job", "notify_team", "escalate_to_human", "call_out"}
MESSAGE_ID = re.compile(r"^vm-[0-9a-f]{20}$")

YES = re.compile(
    r"\b(yes|yeah|yep|sure|please|ok(ay)?|of course|go ahead|call me|that would be great|ja|gerne|bitte|klar|"
    r"oui|volontiers|sí|si|claro|vale|certo|graag)\b",
    re.IGNORECASE,
)
NO = re.compile(
    r"\b(no|nope|not necessary|don'?t|do not|no need|rather not|message|text me|nein|nicht|lieber nicht|"
    r"non|pas besoin|nada|niente|nee)\b",
    re.IGNORECASE,
)


def callback_answer(text: str) -> str | None:
    """'yes', 'no' or None (the guest said something else, which is answered as a normal turn)."""
    no, yes = bool(NO.search(text)), bool(YES.search(text))
    if no and not re.search(r"\bno problem\b", text, re.IGNORECASE):
        return "no"
    return "yes" if yes else None


def needs_followup(steps: set[str]) -> bool:
    return bool(steps & OFFER_AFTER)


def spoken_status(store: EventStore, case_id: str | None) -> str:
    """The case as one or two plain sentences: who comes when, or what the team is doing."""
    if not case_id:
        return "Our team is looking into it."
    view = current(case_id, store.list(case_id=case_id))
    if view.status in ("resolved", "archived"):
        return "Your issue is marked as solved."
    now = snapshot_now()
    replaced = {j.get("replaces") for j in view.jobs}
    live = [
        j
        for j in view.jobs
        if j.get("job_id") not in replaced and j.get("status") not in ("cancelled", "sick", "no_show")
    ]
    parts = []
    for j in live[:2]:
        when = vendors.fmt_when(datetime.fromisoformat(j["eta"]), now) if j.get("eta") else "as soon as possible"
        what = (j.get("title") or "the repair").rstrip(".")
        parts.append(f"A technician is booked for {what}, arriving {when}.")
    if not parts:
        parts.append("Our team has your request and is working on it.")
    return " ".join(parts)


@dataclass
class Pending:
    callback_id: str
    reservation_id: str
    case_id: str | None
    due: float
    lang: str


Dial = Callable[[str, str], Awaitable[str]]  # (reservation id, message) -> call id; raises when it cannot ring
Send = Callable[[str, str, bytes, float], Awaitable[str]]  # (reservation id, text, wav, seconds) -> message id


class Callbacks:
    def __init__(
        self,
        store: EventStore,
        speech: Callable[[], SpeechBackend],
        dial: Dial | None,
        send: Send | None,
        state_dir: Path,
    ) -> None:
        self.store = store
        self.speech = speech
        self.dial = dial
        self.send = send
        self.dir = state_dir / "voice_messages"
        self._lock = asyncio.Lock()

    def _emit(self, type_: str, summary: str, payload: dict, case_id: str | None, rid: str) -> None:
        self.store.append(
            type_,
            run_id=payload.get("callback_id") or payload.get("message_id") or "callbacks",
            actor="voice:callbacks",
            summary=summary,
            case_id=case_id,
            payload=payload,
            refs=[rid],
        )

    # ---------------- yes: schedule ----------------
    def schedule(self, rid: str, case_id: str | None, lang: str, call_id: str) -> int:
        """Book a call-back; returns the delay in seconds (spoken as "in about two minutes")."""
        cid = "cb-" + uuid.uuid4().hex[:12]
        due = time.time() + CALLBACK_AFTER_S
        self._emit(
            "callback.scheduled",
            f"Call-back booked in {CALLBACK_AFTER_S // 60 or 1} min at the guest's request",
            {"callback_id": cid, "reservation_id": rid, "due_at": round(due), "language": lang, "from_call": call_id},
            case_id,
            rid,
        )
        return CALLBACK_AFTER_S

    def pending(self) -> list[Pending]:
        open_: dict[str, Pending] = {}
        for ev in self.store.list():
            p = ev.payload
            if ev.type == "callback.scheduled":
                open_[p["callback_id"]] = Pending(
                    p["callback_id"], p["reservation_id"], ev.case_id, float(p["due_at"]), p.get("language", "en")
                )
            elif ev.type in ("callback.placed", "callback.failed", "callback.cancelled"):
                open_.pop(p.get("callback_id", ""), None)
        return sorted(open_.values(), key=lambda x: x.due)

    async def tick(self, now: float | None = None) -> None:
        async with self._lock:  # one tick at a time, so a slow dial never places a call twice
            now = time.time() if now is None else now
            for cb in self.pending():
                if cb.due <= now:
                    await self._place(cb)

    async def run(self) -> None:
        while True:
            try:
                await self.tick()
            except Exception as exc:  # the loop must survive any single failure
                log.warning("callback tick failed: %s", type(exc).__name__)
            await asyncio.sleep(TICK_S)

    async def _place(self, cb: Pending) -> None:
        # The channel adds the greeting ("Hi Anna, this is Poppy calling about your stay.").
        message = f"We promised to call you back. {spoken_status(self.store, cb.case_id)}"
        payload = {"callback_id": cb.callback_id, "reservation_id": cb.reservation_id}
        try:
            if not self.dial:
                raise RuntimeError("no channel can place calls")
            call_id = await self.dial(cb.reservation_id, message + " Is there anything else I can do for you?")
        except Exception as exc:
            reason = str(exc)[:120] if "guest" in str(exc).lower() else type(exc).__name__
            self._emit("callback.failed", f"Call-back could not ring: {reason}", {**payload, "reason": reason},
                       cb.case_id, cb.reservation_id)  # fmt: skip
            await self.voice_message(cb.reservation_id, cb.case_id, cb.lang, reason="callback_failed")
            return
        self._emit("callback.placed", "Call-back is ringing", {**payload, "call_id": call_id}, cb.case_id,
                   cb.reservation_id)  # fmt: skip

    # ---------------- no: a voice message ----------------
    async def voice_message(self, rid: str, case_id: str | None, lang: str, reason: str = "declined_callback") -> dict:
        res = pack().reservation_view(rid) or {}
        name = res.get("guestFirstName") or ""
        text = (
            (f"Hi {name}, this is Poppy with an update on your stay. " if name else "Hi, this is Poppy. ")
            + spoken_status(self.store, case_id)
            + " If anything changes, just call us from the Poppy app. Bye for now."
        )
        mid = "vm-" + uuid.uuid4().hex[:20]
        out = await synthesize_bytes(self.speech(), text, "pcm_16000", lang)
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(16000)
            w.writeframes(out.audio)
        wav, seconds = buf.getvalue(), round(len(out.audio) / 32000, 1)
        self.dir.mkdir(parents=True, exist_ok=True)
        (self.dir / f"{mid}.wav").write_bytes(wav)
        delivered = "stored"
        if self.send:
            try:
                await self.send(rid, text, wav, seconds)
                delivered = "poppy_app"
            except Exception as exc:  # not in the app yet: the guest page still has it
                log.info("voice message kept for the guest page: %s", type(exc).__name__)
        payload = {"message_id": mid, "reservation_id": rid, "text": text, "seconds": seconds,
                   "delivered": delivered, "reason": reason}  # fmt: skip
        summary = f"Voice message ({seconds:.0f} s) " + (
            "sent to the guest's app" if delivered == "poppy_app" else "saved"
        )
        self._emit("voice_message.created", summary, payload, case_id, rid)
        return payload

    def audio(self, message_id: str) -> bytes | None:
        if not MESSAGE_ID.match(message_id):
            return None
        f = self.dir / f"{message_id}.wav"
        return f.read_bytes() if f.is_file() else None

    def messages_for(self, rid: str) -> list[dict]:
        out = [
            {"id": e.payload["message_id"], "at": e.at, "text": e.payload["text"], "seconds": e.payload["seconds"],
             "delivered": e.payload["delivered"]}
            for e in self.store.list()
            if e.type == "voice_message.created" and e.payload.get("reservation_id") == rid
        ]  # fmt: skip
        return list(reversed(out))[:10]
