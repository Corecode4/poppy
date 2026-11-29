"""Push-to-talk, the call-back offer, scheduled call-backs and voice messages (scripted speech, no network)."""

import asyncio

from case_brain.application.voice.call_session import CallContext, CallSession
from case_brain.application.voice.callbacks import Callbacks, callback_answer, needs_followup
from case_brain.application.voice.turn_taking import EndOfTurn
from test_turn_taking import SARAH, Line, Speech, Stt


class PttLine(Line):
    def __init__(self) -> None:
        super().__init__()
        self.on_control = None


def _session(client, tmp_path, steps=(), dial_error: Exception | None = None, send_error: Exception | None = None):
    stt, line, asked, dialed, sent = Stt(), PttLine(), [], [], []

    async def ask(text, rid):
        asked.append(text)
        return f"Answer to: {text}", None, set(steps)

    async def dial(rid, message):
        if dial_error:
            raise dial_error
        dialed.append((rid, message))
        return "call-xyz"

    async def send(rid, text, wav, seconds):
        if send_error:
            raise send_error
        sent.append((rid, text, wav[:4]))
        return "m1"

    speech = Speech(stt, 0.2)
    cbs = Callbacks(client.app.state.store, lambda: speech, dial, send, tmp_path)
    client.app.state.callbacks = cbs  # the voice message endpoints read from the app's instance
    session = CallSession(
        CallContext("call-cb", "browser", SARAH), line, speech, ask, client.app.state.store,
        turns=EndOfTurn(model=None), callbacks=cbs,
    )  # fmt: skip
    return session, stt, line, asked, cbs, dialed, sent


async def _run(session, script):
    task = asyncio.create_task(session.run())
    try:
        await script()
    finally:
        session._done.set()
        await asyncio.wait_for(task, 5)


def _types(client, rid=SARAH):
    return [e["type"] for e in client.get("/api/events").json() if rid in e.get("refs", [])]


def test_yes_no_and_followup_rules():
    assert callback_answer("Yes please") == "yes" and callback_answer("ja gerne") == "yes"
    assert callback_answer("No thanks, a message is fine") == "no" and callback_answer("nein danke") == "no"
    assert callback_answer("when does the technician come") is None
    assert callback_answer("ok no problem, call me") == "yes"
    assert needs_followup({"reply_guest", "create_job"}) and not needs_followup({"reply_guest"})


def test_holding_the_button_decides_the_turn(client, tmp_path):
    session, stt, line, asked, *_ = _session(client, tmp_path)

    async def script():
        await asyncio.sleep(0.05)
        await line.on_control({"type": "talk", "down": True})  # pressed during the greeting: it stops
        stt.say("my heating is not working and")  # trails off, but the button is still held: no turn
        await asyncio.sleep(0.6)
        assert asked == []
        stt.say("the radiator is cold")
        await line.on_control({"type": "talk", "down": False})
        await asyncio.sleep(0.4)
        stt.say("stray words while nobody holds the button")
        await asyncio.sleep(0.6)

    asyncio.run(_run(session, script))
    assert session.stats.barge_ins == 1 and line.clears == 1
    assert asked == ["my heating is not working and the radiator is cold"]


def test_yes_books_a_callback_that_rings_with_the_status(client, tmp_path):
    session, stt, line, asked, cbs, dialed, sent = _session(client, tmp_path, steps={"create_job"})

    async def script():
        await asyncio.sleep(0.05)
        await line.on_control({"type": "talk", "down": True})
        stt.say("the shower is cold")
        await line.on_control({"type": "talk", "down": False})
        await asyncio.sleep(0.8)
        await line.on_control({"type": "talk", "down": True})
        stt.say("yes please")
        await line.on_control({"type": "talk", "down": False})
        await asyncio.sleep(0.8)

    asyncio.run(_run(session, script))
    agent = [t for r, t in line.said if r == "agent"]
    assert any(t.startswith("Answer to: the shower is cold") and "call you back" in t for t in agent)
    assert any("we will call you back in about 2 minutes" in t for t in agent)
    assert asked == ["the shower is cold"], "the answer to the offer is not a brain turn"
    [cb] = cbs.pending()
    asyncio.run(cbs.tick(now=cb.due - 1))
    assert dialed == [], "not before it is due"
    asyncio.run(cbs.tick(now=cb.due + 1))
    assert dialed and dialed[0][0] == SARAH and "promised to call you back" in dialed[0][1]
    assert cbs.pending() == []
    assert {"call.callback_offered", "callback.scheduled", "callback.placed"} <= set(_types(client))


def test_no_sends_a_voice_message_to_the_app(client, tmp_path):
    session, stt, line, asked, cbs, dialed, sent = _session(client, tmp_path, steps={"notify_team"})

    async def script():
        await asyncio.sleep(0.05)
        for words in ("the wifi is down", "no thanks"):
            await line.on_control({"type": "talk", "down": True})
            stt.say(words)
            await line.on_control({"type": "talk", "down": False})
            await asyncio.sleep(0.8)

    asyncio.run(_run(session, script))
    assert any("voice message" in t for r, t in line.said if r == "agent")
    assert sent and sent[0][0] == SARAH and sent[0][2] == b"RIFF" and "Sarah" in sent[0][1]
    [msg] = client.get(f"/api/reservations/{SARAH}/voice-messages").json()["messages"]
    assert msg["delivered"] == "poppy_app"
    wav = client.get(f"/api/voice-messages/{msg['id']}")
    assert wav.status_code == 200 and wav.headers["content-type"] == "audio/wav" and wav.content[:4] == b"RIFF"
    assert client.get("/api/voice-messages/vm-00000000000000000000").status_code == 404
    assert client.get("/api/voice-messages/..%2f..%2fsecret").status_code == 404


def test_no_offer_without_handed_off_work_and_a_failed_callback_becomes_a_message(client, tmp_path):
    session, stt, line, asked, cbs, *_ = _session(client, tmp_path, steps={"reply_guest"})

    async def script():
        await asyncio.sleep(0.05)
        await line.on_control({"type": "talk", "down": True})
        stt.say("when is check out")
        await line.on_control({"type": "talk", "down": False})
        await asyncio.sleep(0.8)

    asyncio.run(_run(session, script))
    assert not any("call you back" in t for r, t in line.said if r == "agent")

    _, _, _, _, cbs, _, sent = _session(client, tmp_path, dial_error=RuntimeError("The guest app is offline"),
                                        send_error=RuntimeError("not joined"))  # fmt: skip
    cbs.schedule(SARAH, None, "en", "call-cb")
    asyncio.run(cbs.tick(now=float("inf")))
    msgs = client.get(f"/api/reservations/{SARAH}/voice-messages").json()["messages"]
    assert msgs[0]["delivered"] == "stored", "not in the app: kept for the guest page"
    assert "callback.failed" in _types(client) and cbs.pending() == []
