"""Live turn-taking check: a scripted caller (Gradium text to speech) phones the running brain over the browser
softphone channel and the call is timed like a person would feel it. Needs `make up` and GRADIUM_API_KEY.

  1. says "mhm" while the greeting plays          -> the agent keeps talking (no clear)
  2. "the heating stopped this morning and" ... 1.2 s pause ... "the radiator in the living room is cold."
                                                   -> one guest turn, not two
  3. the time from the end of the caller's speech to the first audio of the answer
  4. "thanks, bye"                                 -> the call ends

    uv run python scripts/call_check.py [--brain http://127.0.0.1:8000]
"""

import argparse
import asyncio
import contextlib
import json
import os
import sys
import time
from pathlib import Path

import httpx
import websockets

HERE = Path(__file__).resolve().parent
ANNA = "rsv-3eeb36b503f1"
FRAME = 640  # 20 ms of pcm_16000


def _load_env() -> None:
    env = HERE.parent / ".env"
    for line in env.read_text().splitlines() if env.exists() else []:
        key, _, value = line.partition("=")
        if key.startswith("GRADIUM_") and value and key not in os.environ:
            os.environ[key] = value.strip().strip('"')


async def _speech(texts: list[str]) -> dict[str, bytes]:
    from case_brain.infrastructure.speech.gradium import GradiumBackend, load_config

    tts = GradiumBackend(load_config())
    out = {}
    for t in texts:
        buf = bytearray()
        async for chunk in tts.synthesize(t, "pcm_16000", "en"):
            buf.extend(chunk)
        out[t] = bytes(buf)
    return out


async def call(brain: str) -> int:
    lines = ["mhm", "The heating stopped this morning and", "the radiator in the living room is cold.", "Thanks, bye."]
    clips = await _speech(lines)
    session = httpx.post(f"{brain}/api/channels/browser/session", json={"reservation_id": ANNA}, timeout=10).json()
    ws_url = brain.replace("http", "ws", 1) + session["ws_path"]
    t0 = time.monotonic()
    log: list[tuple[float, str, str]] = []
    state = {"agent_audio_at": 0.0, "clears": 0, "hangup": False, "first_audio_after": None}
    mark = {"spoke_until": None}

    def at() -> float:
        return round(time.monotonic() - t0, 2)

    async with websockets.connect(ws_url, max_size=None) as ws:
        await ws.send(json.dumps({"type": "start", "grant": session["grant"], "format": "pcm_16000"}))
        outgoing: asyncio.Queue[bytes] = asyncio.Queue()

        async def mic() -> None:  # a real phone sends audio all the time: speech when queued, silence otherwise
            start = time.monotonic()
            n = 0
            while not state["hangup"]:
                frame = outgoing.get_nowait() if not outgoing.empty() else b"\x00" * FRAME
                await ws.send(frame)
                n += 1
                await asyncio.sleep(max(0, start + n * 0.02 - time.monotonic()))

        async def ear() -> None:
            async for msg in ws:
                if isinstance(msg, bytes):
                    state["agent_audio_at"] = time.monotonic()
                    if mark["spoke_until"] and state["first_audio_after"] is None:
                        state["first_audio_after"] = round(time.monotonic() - mark["spoke_until"], 2)
                    continue
                data = json.loads(msg)
                if data["type"] == "clear":
                    state["clears"] += 1
                    log.append((at(), "clear", ""))
                elif data["type"] == "transcript":
                    log.append((at(), data["role"], data["text"]))
                elif data["type"] == "hangup":
                    state["hangup"] = True
                    return

        def speak(clip: bytes) -> float:
            for i in range(0, len(clip), FRAME):
                outgoing.put_nowait(clip[i : i + FRAME].ljust(FRAME, b"\x00"))
            return len(clip) / 32000

        async def agent_quiet(for_s: float = 1.0, limit: float = 30) -> None:
            end = time.monotonic() + limit
            while time.monotonic() < end and time.monotonic() - state["agent_audio_at"] < for_s:
                await asyncio.sleep(0.1)

        tasks = [asyncio.create_task(mic()), asyncio.create_task(ear())]
        while not any(r == "agent" for _, r, _ in log):
            await asyncio.sleep(0.05)
        await asyncio.sleep(0.8)  # into the greeting
        speak(clips["mhm"])
        await agent_quiet(1.5)
        await asyncio.sleep(1.5)
        clears_after_mhm = state["clears"]

        guest_before = sum(1 for _, r, _ in log if r == "guest")
        d = speak(clips[lines[1]])
        outgoing_silence = int(1.2 / 0.02)
        for _ in range(outgoing_silence):
            outgoing.put_nowait(b"\x00" * FRAME)
        d += 1.2 + speak(clips[lines[2]])
        await asyncio.sleep(d)
        mark["spoke_until"] = time.monotonic()

        def answers() -> list[str]:
            return [t for _, r, t in log if r == "agent" and not t.startswith("One moment")]

        before = len(answers())
        for _ in range(600):  # wait for the answer (not the filler), then for its audio to finish
            if len(answers()) > before:
                break
            await asyncio.sleep(0.1)
        await agent_quiet(1.5, limit=60)
        await asyncio.sleep(1.5)
        guest_turns = [t for _, r, t in log if r == "guest"][guest_before:]

        speak(clips[lines[3]])
        for _ in range(150):
            if state["hangup"]:
                break
            await asyncio.sleep(0.1)
        state["hangup"] = True
        for t in tasks:
            t.cancel()

    print("\ncall timeline (s):")
    for t, role, text in log:
        print(f"  {t:6.2f}  {role:6} {text[:100]}")
    ended: dict = {}
    for _ in range(30):
        events = httpx.get(f"{brain}/api/events", params={"run_id": session["call_id"]}, timeout=10).json()
        ended = next((e["payload"] for e in events if e["type"] == "call.ended"), {})
        if ended:
            break
        await asyncio.sleep(0.2)
    checks = [
        ("'mhm' during the greeting did not stop it", clears_after_mhm == 0, f"{clears_after_mhm} clear(s)"),
        ("pause after 'and' kept one turn", len(guest_turns) == 1, f"{len(guest_turns)} turn(s): {guest_turns}"),
        ("answer starts within 15 s of the caller finishing", (state["first_audio_after"] or 99) < 15,
         f"{state['first_audio_after']} s (filler or answer)"),
        ("'thanks, bye' ended the call", ended.get("outcome") == "goodbye", str(ended.get("outcome"))),
    ]  # fmt: skip
    print(f"\nend of turn: {ended.get('end_of_turn')}, held turns: {ended.get('held_turns')}, "
          f"barge-ins: {ended.get('barge_ins')}, dropped replies: {ended.get('dropped_replies')}")  # fmt: skip
    failed = 0
    for name, ok, detail in checks:
        failed += not ok
        print(f"  {'pass' if ok else 'FAIL'}  {name}  · {detail}")
    return 1 if failed else 0


async def ptt_call(brain: str, answer: str) -> int:
    """Push-to-talk call: a new problem, then the call-back offer answered with `answer` ("yes" or "no")."""
    lines = ["There is water leaking under the kitchen sink.", "Yes please." if answer == "yes" else "No thanks.",
             "Thanks, bye."]  # fmt: skip
    clips = await _speech(lines)
    before = len(httpx.get(f"{brain}/api/reservations/{ANNA}/voice-messages").json()["messages"])
    session = httpx.post(f"{brain}/api/channels/browser/session", json={"reservation_id": ANNA}, timeout=10).json()
    log: list[tuple[float, str, str]] = []
    t0 = time.monotonic()
    done = asyncio.Event()
    async with websockets.connect(brain.replace("http", "ws", 1) + session["ws_path"], max_size=None) as ws:
        await ws.send(json.dumps({"type": "start", "grant": session["grant"], "format": "pcm_16000"}))
        holding = {"on": False, "queue": bytearray()}

        async def mic() -> None:
            start, n = time.monotonic(), 0
            while not done.is_set():
                q = holding["queue"]
                frame = bytes(q[:FRAME]).ljust(FRAME, b"\x00") if q else b"\x00" * FRAME
                del q[:FRAME]
                await ws.send(frame)
                n += 1
                await asyncio.sleep(max(0, start + n * 0.02 - time.monotonic()))

        async def ear() -> None:
            async for msg in ws:
                if isinstance(msg, bytes):
                    continue
                data = json.loads(msg)
                if data["type"] == "transcript":
                    log.append((round(time.monotonic() - t0, 2), data["role"], data["text"]))
                elif data["type"] == "hangup":
                    done.set()
                    return

        async def press_and_say(clip: bytes) -> None:
            await ws.send(json.dumps({"type": "talk", "down": True}))
            holding["queue"].extend(clip + b"\x00" * 6400)  # 0.2 s after the last word, like a real thumb
            while holding["queue"]:
                await asyncio.sleep(0.02)
            await ws.send(json.dumps({"type": "talk", "down": False}))

        async def agent_says(n: int, limit: float = 60) -> str:
            end = time.monotonic() + limit
            while time.monotonic() < end:
                said = [t for _, r, t in log if r == "agent" and not t.startswith("One moment")]
                if len(said) >= n:
                    return said[n - 1]
                await asyncio.sleep(0.1)
            return ""

        tasks = [asyncio.create_task(mic()), asyncio.create_task(ear())]
        await agent_says(1)
        await asyncio.sleep(0.5)
        await press_and_say(clips[lines[0]])
        reply = await agent_says(2)
        await asyncio.sleep(len(reply) / 14)  # let the answer play out
        await press_and_say(clips[lines[1]])
        confirm = await agent_says(3, 20)
        await asyncio.sleep(len(confirm) / 14)
        await press_and_say(clips[lines[2]])
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(done.wait(), 15)
        done.set()
        for task in tasks:
            task.cancel()
    print(f"\npush-to-talk call, answer '{answer}' (s):")
    for at, role, text in log:
        print(f"  {at:6.2f}  {role:6} {text[:110]}")
    checks = [("the agent offered a call-back", "call you back" in reply, reply[-70:])]
    if answer == "yes":
        pending = [c for c in httpx.get(f"{brain}/api/callbacks").json()["pending"] if c["reservation_id"] == ANNA]
        checks.append(("a call-back is booked", bool(pending), f"{len(pending)} pending"))
        if pending:
            httpx.post(f"{brain}/api/callbacks/{pending[-1]['callback_id']}/now", timeout=60)
            evs = httpx.get(f"{brain}/api/events", params={"run_id": pending[-1]["callback_id"]}).json()
            outcome = [e["summary"] for e in evs if e["type"] in ("callback.placed", "callback.failed")]
            checks.append(
                ("ringing it now placed it, or fell back to a voice message", bool(outcome), "; ".join(outcome))
            )
    if answer == "no" or any("could not ring" in c[2] for c in checks):
        msgs: list = []
        for _ in range(40):
            msgs = httpx.get(f"{brain}/api/reservations/{ANNA}/voice-messages").json()["messages"]
            if len(msgs) > before:
                break
            await asyncio.sleep(0.5)
        new = len(msgs) > before
        checks.append(("a new voice message was recorded", new, msgs[0]["text"][:90] if new else "none"))
    failed = 0
    for name, ok, detail in checks:
        failed += not ok
        print(f"  {'pass' if ok else 'FAIL'}  {name}  · {detail}")
    return 1 if failed else 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--brain", default="http://127.0.0.1:8000")
    ap.add_argument("--ptt", choices=["yes", "no"], help="push-to-talk call that answers the call-back offer")
    args = ap.parse_args()
    _load_env()
    if args.ptt:
        return asyncio.run(ptt_call(args.brain, args.ptt))
    return asyncio.run(call(args.brain))


if __name__ == "__main__":
    sys.exit(main())
