# Channels: calls and messages between guests and the case brain

UI integration (requests, responses, browser code): [`docs/BRAIN_VOICE_UI_ENDPOINTS.md`](../../../docs/BRAIN_VOICE_UI_ENDPOINTS.md).

Every way a guest reaches us is a **channel adapter** (`src/case_brain/interfaces/http/channels.py`). The call session
(`src/case_brain/application/voice/call_session.py`), the brain and the routes (`src/case_brain/interfaces/http/routers/voice.py`) never know which network carried
the call. Speech is Gradium (`src/case_brain/infrastructure/speech/gradium.py`): streaming speech-to-text in, streaming text-to-speech out, in
the channel's own audio format, so audio is never resampled.

```
guest phone ─► Vonage / Twilio ─┐                         ┌─► Gradium STT ─► pause detected ─► Brain.handle(text, reservation)
our PBX/SIP ─► selfhosted bridge ┼─► /api/channels/{ch}/ws ┤                                      │ (same pipeline as chat)
browser     ─► softphone /voice ─┘   (one Transport each)  └◄─ 20 ms paced audio ◄─ Gradium TTS ◄─┘ reply, leak-filtered
```

| Channel      | Inbound                                    | Outbound                    | Text | Audio on the wire          | Webhook auth                           |
| ------------ | ------------------------------------------ | --------------------------- | ---- | -------------------------- | -------------------------------------- |
| `vonage`     | answer webhook → NCCO `connect` websocket  | Voice API `POST /v1/calls`  | –    | L16 16 kHz (`pcm_16000`)   | signed webhook JWT (HS256) + body hash |
| `twilio`     | answer webhook → TwiML `<Connect><Stream>` | REST `Calls.json`           | –    | mu-law 8 kHz (`ulaw_8000`) | `X-Twilio-Signature`                   |
| `selfhosted` | signed `POST …/answer` → grant + ws_url    | signed `POST` to the bridge | yes  | chosen by the bridge       | `X-Poppy-Signature` (HMAC-SHA256)   |
| `browser`    | `POST /api/channels/browser/session`       | –                           | –    | `pcm_16000`                | local only                             |

## A call, step by step

1. **Answer.** The channel's webhook arrives and is verified. The caller's number is matched to their current stay
   (or next one). We mint a **single-use grant** (expires in 3 minutes, bound to that channel) and answer with the
   channel's document, which tells it to open our media WebSocket and present the grant.
2. **Media.** The WebSocket handshake carries the grant (Vonage: a custom header in the first frame; Twilio: a
   `<Parameter>`; open protocol: the `start` frame). No grant, a used grant or another channel's grant: closed with 1008. Grants never appear in URLs.
3. **Talk.** Caller audio streams to Gradium STT in 80 ms chunks. A pause in the voice-activity signal
   (`GRADIUM_VAD_HORIZON_INDEX`, `GRADIUM_VAD_THRESHOLD`) only raises the question whether the caller has
   finished (see turn-taking below). When they have, a Gradium `flush` collects the words still inside the model's
   delay window (about 1 s behind the audio) and the words become one guest message for `Brain.handle`, exactly
   like chat. If the brain needs more than 1.2 s and the caller is quiet, the agent says a short filler. The reply
   is stripped of formatting, spoken with a voice in the guest's language (en, de, fr, es, pt; others hear
   English), and paced in 20 ms frames.
4. **Turn-taking** (`application/voice/turn_taking.py`):
   - *Let the caller finish.* At a pause, Smart Turn v3.2 (pipecat-ai, BSD-2, 8.7 MB ONNX on CPU, 23 languages)
     listens to the last 8 s of audio and says whether the caller sounds finished. Without the model file
     (`make smart-turn` fetches it) a transcript check stands in: a sentence ending in "and", "because", "um",
     "weil" … is not finished. An unfinished turn is held until more words come or `TURN_MAX_HOLD_S` (1.6 s) of
     silence passes.
   - *Only real interruptions stop the agent.* Two or more words that are not acknowledgements stop playback
     and clear the channel buffer. "mhm", "ok", "ja genau" do not, and they do not become a turn.
   - *Ignore its own voice.* Words that repeat what the agent is saying, while it speaks and for 1.2 s after (STT
     lag), are its audio coming back through the caller's speaker and are dropped. Browser clients also ask for
     echo cancellation.
   - *Stay in sync.* Turns that arrive while the brain works are answered together. A reply the caller has
     already talked past is not spoken (`call.reply_dropped`); the case has the message and the next answer
     builds on it.
5. **Push-to-talk.** The guest app, the dashboard softphone and the guest page use "hold to talk" (button or
   space bar). The client sends `{"type":"talk","down":true}` on press and `false` on release; the mic is silent
   in between. Pressing stops the agent at once, and releasing ends the turn: no pause detection, no guessing.
   Phone lines (Vonage, Twilio, selfhosted) keep the hands-free turn-taking above.
6. **Call-back offer.** Once per call, when the open case has work handed to someone else (a booked job,
   `notify_team`, `escalate_to_human`, `call_out`), the answer ends with "Would you like us to call you back when
   there is news?". The next turn decides (`application/voice/callbacks.py`):
   - *yes*: `callback.scheduled`, rung after `CALLBACK_AFTER_S` (120 s for the demo) through the Poppy app. The call
     opens with the case's latest status and continues as a normal conversation. `GET /api/callbacks` lists the
     booked ones; `POST /api/callbacks/{id}/now` rings one at once (the "Ring now" button on `/voice`).
   - *no*: a voice message with the same status is recorded (`voice_message.created`) and sent to the guest's
     Poppy app (push notification "Voice message from Poppy", player on the home screen). Guests who have not
     joined the app find it on `/guest` for their stay.
   - A call-back that cannot ring (app offline, not joined) becomes a voice message, so the guest always hears.
   - Anything else is answered as a normal turn and the offer lapses.
7. **Unknown callers** are asked for first and last name; a unique match among current and upcoming stays
   identifies them. They are told only that a booking was found. After three misses the call is handed to the
   guest team (`call.handoff`).
8. **End.** "Bye" (any supported language), the caller hanging up, or a handoff. The event log gets
   `call.started`, `call.turn` (linked to the case), `call.ended` (duration, turns, barge-ins, held turns, dropped replies, end-of-turn source, cases).

Outbound: `POST /api/calls/outbound {"reservation_id": "rsv-…", "channel": "selfhosted", "message": "…"}`. The
destination is never taken from the request: it is `VOICE_DEMO_TO_NUMBER`, or the guest's own number when
`VOICE_DIAL_GUESTS=1`. The message may not contain contact data or codes. The call opens with a greeting in the
guest's language plus the message, then continues as a normal conversation.

## The Poppy app channel: calls by username

`poppy` needs no phone network, no number and no SIM card on either side. It is meant for guests who only have
internet, and it keeps contact data out of the brain entirely.

```
brain                         Poppy API (backend/poppy-api)           guest's phone (poppy-guest.html)
POST /api/channels/poppy/invite ─► POST /api/brain/passes ─► one-use link (#pass=…, 7 days)
                                                              guest picks a username ◄─ opens link
POST /api/calls/outbound {channel: "poppy"}
  grant + ws URL + opening ──► POST /api/brain/calls ──► rings @username: event feed, or Web Push
                                                              when the app is closed
                                                       ◄──── accept (POST /api/signal)
                                  GET /api/tenant/calls/:id/media ─► {wsUrl, grant}, once
/api/channels/poppy/ws ◄─────────────────────────────────── open media protocol (16 kHz PCM), live
```

- The brain dials a **reservation**; only the Poppy API maps it to a username. Responses to the brain never contain
  the username, and the phone only sees "Poppy".
- Brain and Poppy API trust each other through `POPPY_BRAIN_TOKEN` (at least 32 characters, the same in both
  `.env` files; `make env` generates it). Without it the channel reports not ready and its endpoints answer 404.
- Guests call in from the app: the Poppy API asks `POST /api/channels/poppy/session` (token) for a grant for the
  guest's reservation and hands the browser the WebSocket URL. The call starts with the usual greeting.
- A ring lasts 45 s, then the call is marked missed. A guest can be on one Poppy call at a time. The media grant is
  handed out once, only after accepting, and expires after 3 minutes like every grant.
- `POPPY_MEDIA_URL` is the brain's address as the guest's browser sees it (`ws://localhost:8000` locally; behind
  HTTPS use `wss://`). Browsers allow the microphone and Web Push only on HTTPS or `localhost`; the demo
  emulator uses `adb reverse` for that (`docs/DEMO.md` at the repository root).
- Guest accounts are users of the Poppy API with a username and no password, email or phone. The staff schema needs
  an email, so guests get an internal placeholder that is never shown or mailed. `make guest-reset` forgets them.

## The self-hosted channel protocol (v1)

For our own infrastructure: an Asterisk/FreeSWITCH bridge (AudioSocket, `mod_audio_stream`), a SIP gateway, or a
chat server. The bridge needs one shared secret, `SELFHOSTED_SECRET`.

### Signing

Every HTTP request in either direction carries:

```
X-Poppy-Timestamp: <unix seconds>
X-Poppy-Signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>
```

Requests older than 5 minutes are rejected (replay protection). Verify with a constant-time compare.

### Inbound call

```http
POST /api/channels/selfhosted/answer
{"caller": "+49 30 1234567"}

200 {"call_id": "call-…", "grant": "…", "ws_url": "wss://…/api/channels/selfhosted/ws",
     "formats": ["ulaw_8000", "alaw_8000", "pcm_8000", "pcm_16000", "pcm_24000"]}
```

### Outbound call

We send to `SELFHOSTED_DIAL_URL` (signed the same way):

```json
{ "call_id": "call-…", "to": "+49…", "grant": "…", "ws_url": "wss://…/api/channels/selfhosted/ws", "formats": [ … ] }
```

The bridge dials, replies `{"call_ref": "<its id>"}`, and when the callee answers opens `ws_url` with the grant.

### Media WebSocket

| Direction       | Frame                                                         | Meaning                                          |
| --------------- | ------------------------------------------------------------- | ------------------------------------------------ |
| bridge → server | text `{"type":"start","grant":"…","format":"ulaw_8000"}`      | first frame; format from `formats`               |
| bridge → server | binary                                                        | caller audio in that format (20 ms recommended)  |
| bridge → server | text `{"type":"stop"}`                                        | caller hung up (closing the socket also works)   |
| server → bridge | binary                                                        | agent audio, 20 ms frames, paced in real time    |
| server → bridge | text `{"type":"clear"}`                                       | drop any buffered agent audio now (barge-in)     |
| server → bridge | text `{"type":"transcript","role":"guest\|agent","text":"…"}` | live transcript (`SELFHOSTED_TRANSCRIPTS=0` off) |
| server → bridge | text `{"type":"hangup"}`                                      | the agent ended the call; hang up the leg        |

`pcm_*` is 16-bit signed little-endian mono. mu-law/A-law are 8-bit, 8 kHz.

### Text messages

```http
POST /api/channels/selfhosted/messages
{"sender": "+49 30 1234567", "text": "The heating is off"}     (or "reservation_id": "rsv-…" instead of sender)

200 {"reply": "…", "case_id": "case-…", "matched": true}
```

An unmatched sender returns `{"matched": false}` and nothing reaches the brain.

## Adding a channel

Subclass `ChannelAdapter` (`ready`, `verify`, `caller`, `answer`, `reject`, `dial`, `accept`), return one of the
transports (or a new one with `audio_in`, `send_audio`, `clear`, `notify`, `hangup`), and add it to
`build_registry`. The routes, the call session, grants, events and tests stay as they are. A bridge that can speak
the open protocol above needs no code here at all.

## Try it

- **Guest mode:** http://localhost:8000/guest. Pick a stay, type or press Mic. Each turn runs
  `mic → POST /api/speech/stt → POST /api/ask → POST /api/speech/tts → speaker`. Under each message a timeline
  shows every step: recording, speech-to-text (connect / transcribe / network), each brain stage (from the run's
  event log, `src/case_brain/application/timings.py`; live "now: …" while it runs via `/api/stream?run_id=`), text-to-speech (first
  audio / rest / network), and how long the guest waited until they heard the answer. Measured live (wifi
  message, Gemini on): brain 21.6 s, of which investigator 14.1 s (10 tool calls) and planner 5.4 s; Gradium
  first audio after 0.3 s, full synthesis 1.8 s.

- **Browser:** `make up` at the repository root, set `GRADIUM_API_KEY` in `backend/case-brain/.env`, open http://localhost:8000/voice, pick a reservation, press Call.
- **Speech check:** `curl -X POST localhost:8000/api/speech/tts -H 'content-type: application/json' -d '{"text":"Hallo","language":"de"}' -o hi.wav`
- **Phone:** expose port 8000 (`ngrok http 8000`), set `VOICE_PUBLIC_URL`, configure the channel's answer webhook
  as `POST <VOICE_PUBLIC_URL>/api/channels/<channel>/answer`. `GET /api/channels` shows what is ready.

## Limits and open points

- Grants live in process memory: one API instance per call (Cloud Run needs session affinity).
- Checked live (29 Nov): Gradium TTS → STT round trip in `pcm_16000` and `ulaw_8000`, full sentence with
  flush, TTS about 2.3 s for a 5 s sentence. Not yet checked: the Vonage `clear` action, which pause window (`vad[1]` vs
  `vad[2]`/`vad[3]`) works best for turn-taking, and Gradium's latency on 8 kHz input. All three are settings.
- The spoken guest message is stored in the case like a chat message. Audio and transcripts are never logged.
