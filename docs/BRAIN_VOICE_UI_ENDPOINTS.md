# Case brain conversation and voice: UI integration guide

**For:** anyone wiring a UI (the Poppy public agent, the staff app, the office console, or a new page) to the case
brain's conversation, speech and call endpoints. It answers integration gap 6 of
[`POPPY_UI_ENDPOINTS.md`](POPPY_UI_ENDPOINTS.md): a server-side conversation API that returns grounded replies.

**Working reference UI:** `frontend/brain-dashboard/guest.html` (served at http://localhost:8000/guest) does every
flow below in plain JavaScript, with no build step. `frontend/brain-dashboard/voice.html` (`/voice`) is the live call
softphone. Copy from them.

**Backend code:** routes in `backend/case-brain/src/case_brain/interfaces/http/routers/voice.py`,
`messages.py`, `events.py`; channel and telephony details in
[`backend/case-brain/docs/CHANNELS.md`](../backend/case-brain/docs/CHANNELS.md).

## 1. One guest turn, end to end

```
mic ──► POST /api/speech/stt ──► POST /api/ask ──────────────► POST /api/speech/tts ──► speaker
        (16 kHz PCM → text)      (text → case + reply)         (reply → WAV)
                                   │
                                   └─ GET /api/stream?run_id=… (SSE) shows each brain step live while it runs
```

Typed messages skip the first step, and muted replies skip the last. The brain is the slow part (10 to 40 s with
the LLM on, measured below), so **always show live progress** during `/api/ask`.

## 2. Connecting

| Item          | Value                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------- |
| Base URL      | `http://localhost:8000` (case brain). The Poppy API on `:3100` is a different service.                  |
| Cross-origin  | add the UI origin to `CORS_ORIGINS` in `backend/case-brain/.env` (default `http://localhost:3100`)      |
| CORS details  | methods GET, POST, PUT, DELETE; request headers `Content-Type`, `Authorization`; exposed response headers `x-tts-ms`, `x-tts-first-audio-ms`, `x-audio-ms` |
| Auth          | none on these routes (same as `/api/ask`); `POST /api/calls/outbound` needs `Authorization: Bearer <VOICE_ADMIN_TOKEN>` when that variable is set |
| Speech switch | `GRADIUM_API_KEY` enables speech. `VOICE_BROWSER_ENABLED=0` turns off `/api/speech/*` and the softphone; do that on any public deployment until auth exists |
| Errors        | FastAPI style: `{"detail": "message"}` or a `422` `detail` list for invalid fields (Poppy API uses `{"error": …}`) |

## 3. Endpoints used by a UI

| UI need                       | Method and path                         | Request                                       | Response                                        |
| ----------------------------- | --------------------------------------- | --------------------------------------------- | ----------------------------------------------- |
| Is speech on? Which channels? | `GET /api/channels`                     | none                                          | `{speech: "gradium"\|"off", channels: {...}}`   |
| Pick a stay (demo identity)   | `GET /api/reservations`                 | none                                          | `{reservations: [{id, guestFirstName, unitName, language, arrival, departure, state, ...}]}` |
| Speech → text                 | `POST /api/speech/stt?language=de`      | raw 16 kHz 16-bit mono PCM bytes, ≤ 60 s      | `{text, ms, audio_ms, connect_ms, transcribe_ms}` |
| Ask the brain                 | `POST /api/ask`                         | `{role, reservation_id, text, run_id?}`       | `{run_id, case_id, answer, mode, llm, meter, timings, ...}` |
| Follow the run live           | `GET /api/stream?run_id=<run_id>`       | SSE                                           | `event: brain`, `data: Event` per pipeline step |
| Text → speech                 | `POST /api/speech/tts`                  | `{text, language}`                            | `audio/wav` + timing headers                    |
| Live call in the browser      | `POST /api/channels/browser/session`, then `WS /api/channels/browser/ws` | `{reservation_id \| null}` | grant, then the open media protocol (section 8) |
| Call a guest (operator UI)    | `POST /api/calls/outbound`              | `{reservation_id, channel?, message?}`        | `{call_id, channel, call_ref}`                  |
| Page links                    | `GET /guest`, `GET /voice`              |                                               | HTML                                            |

### GET /api/channels

```json
{
  "speech": "gradium",
  "public_url": false,
  "outbound_destination": null,
  "channels": {
    "vonage": { "ready": false, "answer": false, "dial": false, "text": false, "webhook": "/api/channels/vonage/answer" },
    "twilio": { "ready": false, "answer": false, "dial": false, "text": false, "webhook": "/api/channels/twilio/answer" },
    "selfhosted": { "ready": false, "answer": false, "dial": false, "text": false, "webhook": "/api/channels/selfhosted/answer" },
    "browser": { "ready": true, "answer": false, "dial": false, "text": false, "webhook": null }
  }
}
```

Hide the mic and the "read aloud" switch when `speech` is `"off"`.

## 4. Text turn: POST /api/ask

```json
{
  "role": "guest",
  "reservation_id": "rsv-03585cf0370c",
  "text": "The heating has been off since this morning.",
  "run_id": "4f0c9a1b2e3d"
}
```

| Field            | Rules                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------ |
| `text`           | 2 to 2000 characters                                                                             |
| `role`           | `"guest"` (opens or continues a case) or `"operator"` (question, no case)                        |
| `reservation_id` | required for guests, `rsv-` + 12 hex                                                             |
| `run_id`         | optional, 12 lowercase hex, chosen by the UI so it can open the live stream **before** the call; reused id → `409` |

Response (fields the UI uses):

```json
{
  "run_id": "4f0c9a1b2e3d",
  "case_id": "case-ab1fb137",
  "answer": "Hi Sarah, I am so sorry ... an electric heater right away ...",
  "mode": "case",
  "llm": true,
  "meter": { "tokens": 24802, "cost_usd": 0.0105, "seconds": 26.25 },
  "timings": {
    "total_ms": 21556,
    "stages": [
      { "stage": "intake", "label": "Find guest, stay and history", "ms": 18, "model_ms": 0, "tools": 0, "events": 3 },
      { "stage": "classifier", "label": "Fast classifier", "ms": 406, "model_ms": 387, "tools": 0, "events": 2 },
      { "stage": "triage", "label": "Triage agent", "ms": 989, "model_ms": 950, "tools": 0, "events": 5 },
      { "stage": "investigator", "label": "Investigator (evidence via tools)", "ms": 14066, "model_ms": 14040, "tools": 10, "events": 22 },
      { "stage": "planner", "label": "Planner (choose steps)", "ms": 5351, "model_ms": 5300, "tools": 0, "events": 7 },
      { "stage": "writer", "label": "Reply writer", "ms": 656, "model_ms": 650, "tools": 0, "events": 3 }
    ]
  }
}
```

`answer` has already passed the claim review and the leak filter (no e-mails, phone numbers or codes). Show it as
plain text, never as HTML. `timings.stages` adds up to `timings.total_ms`; possible `stage` keys are `intake`,
`classifier`, `triage`, `case`, `investigator`, `planner`, `actions`, `writer`, `review`, `finish`. Network time is
`client-measured − total_ms`.

## 5. Live progress: GET /api/stream?run_id=…

Open it before calling `/api/ask` with the same `run_id`. Each pipeline step arrives as one SSE message:

```
event: brain
data: {"seq": 812, "at": "2026-11-29T09:12:03.512+00:00", "type": "agent.started", "actor": "investigator_agent",
       "summary": "Investigator collects evidence via MCP", "run_id": "4f0c9a1b2e3d", "case_id": "case-ab1fb137", ...}
```

Show `summary` as "now: …" next to a running timer. `ping` events arrive every 15 s; close the stream after
`/api/ask` returns (the last event of a run is `run.completed`).

```js
const runId = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, "0")).join("");
const es = new EventSource(`${BRAIN}/api/stream?run_id=${runId}`);
es.addEventListener("brain", (e) => showNow(JSON.parse(e.data).summary));
try {
  const r = await fetch(`${BRAIN}/api/ask`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ role: "guest", reservation_id, text, run_id: runId }),
  });
  const out = await r.json();
  if (!r.ok) throw new Error(out.detail || r.status);
  render(out.answer, out.timings);
} finally {
  es.close();
}
```

## 6. Voice turn

### Capture: 16 kHz, 16-bit, mono PCM

Let the browser resample: create the `AudioContext` at 16 kHz and collect samples with an `AudioWorklet`.

```js
const ctx = new AudioContext({ sampleRate: 16000 });
const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([`
  registerProcessor("tap", class extends AudioWorkletProcessor {
    process([input]) {
      const ch = input[0];
      if (ch) {
        const out = new Int16Array(ch.length);
        for (let i = 0; i < ch.length; i++) out[i] = Math.max(-1, Math.min(1, ch[i])) * 0x7fff;
        this.port.postMessage(out.buffer, [out.buffer]);
      }
      return true;
    }
  });`], { type: "text/javascript" })));
const node = new AudioWorkletNode(ctx, "tap");
const chunks = [];
node.port.onmessage = (e) => chunks.push(new Int16Array(e.data));
ctx.createMediaStreamSource(mic).connect(node);
// on stop: mic.getTracks().forEach((t) => t.stop()); await ctx.close(); concatenate chunks into one Int16Array
```

### POST /api/speech/stt?language=xx

Body: the raw PCM bytes, `Content-Type: application/octet-stream`. `language` is the guest's language (`en`, `de`,
`fr`, `es`, `pt`; anything else auto-detects). Limit 60 s (1,920,000 bytes); the byte count must be even.

```json
{ "text": "hi, the heating in my apartment is not working and it is very cold.", "ms": 2388, "audio_ms": 4600, "connect_ms": 310, "transcribe_ms": 2070 }
```

An empty `text` means nothing was understood: ask the guest to repeat, do not call `/api/ask`.

> The Poppy API's `POST /api/poppy-public/voice/stt` takes base64 **WAV** in JSON. The brain's endpoint takes raw
> **PCM** bytes (about 25% smaller, no encoding step). They are separate services; pick one per UI.

### POST /api/speech/tts

```json
{ "text": "<the brain's answer>", "language": "de" }
```

Returns `audio/wav` (16 kHz mono). Chat formatting (`**`, links, bullets) is stripped before speaking. Languages
without a Gradium voice (for example `it`) are spoken in English. Timing headers:

| Header                  | Meaning                                          |
| ----------------------- | ------------------------------------------------ |
| `x-tts-first-audio-ms`  | until Gradium produced the first audio           |
| `x-tts-ms`              | whole synthesis                                  |
| `x-audio-ms`            | length of the speech                             |

```js
const a = await fetch(`${BRAIN}/api/speech/tts`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ text: out.answer, language }),
});
const audio = new Audio(URL.createObjectURL(await a.blob()));
audio.onplaying = () => markHeard(performance.now()); // "you heard the answer after X s"
audio.play();
```

## 7. Showing where the time goes

The guest page shows one timeline per turn. Build it from:

| Row                          | Source                                                                             |
| ---------------------------- | ---------------------------------------------------------------------------------- |
| Your recording               | client: recording start → stop (not counted as waiting)                            |
| Speech → text                | client round trip; sub-rows `connect_ms`, `transcribe_ms`, network = round trip − `ms` |
| Case brain                   | client round trip; sub-rows `timings.stages[]` (`label`, `ms`, `model_ms`, `tools`), network = round trip − `total_ms` |
| Text → speech                | client round trip; sub-rows `x-tts-first-audio-ms`, rest of synthesis, network      |
| Summary                      | stop pressed → `audio.onplaying`; name the slowest row                              |

Measured live on 29 Nov (Gemini on, wifi complaint): speech-to-text 2.4 s for 4.6 s of speech; brain 21.6 s, of which
the investigator 14.1 s (10 tool calls) and the planner 5.4 s; text-to-speech first audio 0.3 s, full 1.8 s.

## 8. Live call in the browser (optional)

A continuous conversation (barge-in, turn detection) instead of push-to-talk.

1. `POST /api/channels/browser/session` with `{"reservation_id": "rsv-…"}` (or `null`: the agent then asks for the
   guest's first and last name) → `{"call_id", "grant", "ws_path": "/api/channels/browser/ws", "format": "pcm_16000"}`.
   The grant works once, for 3 minutes.
2. Open `ws(s)://<brain>/api/channels/browser/ws`, send `{"type":"start","grant":"…","format":"pcm_16000"}`.
3. Send microphone audio as binary frames (16 kHz PCM, 20 ms = 640 bytes recommended).
4. Receive binary agent audio (same format, paced in real time) and text frames:
   `{"type":"transcript","role":"guest"|"agent","text":"…"}`, `{"type":"clear"}` (stop playback now: the guest
   interrupted), `{"type":"hangup"}`.
5. Send `{"type":"stop"}` or close the socket to hang up.

Each spoken turn goes through the same `/api/ask` pipeline internally. The event log gets `call.started`,
`call.turn` (with the case id) and `call.ended`, so the dashboard and tickets show phone cases like chat cases.

## 9. Operator UI: call a guest

`POST /api/calls/outbound` (`Authorization: Bearer <VOICE_ADMIN_TOKEN>` when set):

```json
{ "reservation_id": "rsv-03585cf0370c", "channel": "twilio", "message": "The technician arrives at 11:30." }
```

The destination is never taken from the request: it is `VOICE_DEMO_TO_NUMBER`, or the guest's own number with
`VOICE_DIAL_GUESTS=1`. `message` may not contain phone numbers, e-mails or codes (`422`). Needs `VOICE_PUBLIC_URL`
and a configured channel; see CHANNELS.md for Vonage, Twilio and the self-hosted bridge.

## 10. Errors

| Status | When                                                                                                |
| ------ | --------------------------------------------------------------------------------------------------- |
| `401`  | outbound call without the admin token (when one is set)                                             |
| `404`  | speech endpoints off (`VOICE_BROWSER_ENABLED=0`), unknown reservation, unconfigured channel          |
| `409`  | `run_id` already used; outbound call without a safe destination                                     |
| `422`  | invalid fields; audio empty, odd-sized or longer than 60 s; outbound message with contact data/codes |
| `502`  | Gradium failed (`speech-to-text failed` / `text-to-speech failed`) or the phone provider refused the call |
| `503`  | speech off (`GRADIUM_API_KEY` missing); outbound without `VOICE_PUBLIC_URL` or a channel that can dial |

## 11. Wiring it into the Poppy web app

| Poppy screen                     | Today                                                          | With the brain                                                                 |
| -------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Public agent chat (`poppy-app.js`) | browser keyword routing → report form or case lookup          | send each message to `/api/ask`, show `answer`, keep the report form as fallback |
| Public agent voice orb (`poppy-voice.js`) | WAV → Poppy STT, deterministic reply → Poppy TTS        | either keep Poppy STT/TTS and call `/api/ask` in between, or switch to `/api/speech/*` (sections 6–7) |
| Office console chat (`poppy-crm.js`) | answers from the in-memory snapshot                          | `/api/ask` with `role: "operator"` (no `reservation_id`)                      |
| Office console: call guest       | none                                                           | `/api/calls/outbound` (section 9)                                              |

**Open decision: guest identity.** The brain needs a `reservation_id`; the Poppy public agent knows only a typed
`propertyCode` and guest name. Until Poppy has reservations, either let the UI pick from `GET /api/reservations`
(demo), or open a browser live call with `reservation_id: null`, where the agent identifies the guest by first and
last name. Do not guess a reservation from a property code: the brain would act on the wrong guest's case.

Recommended order:

1. Office console chat → `/api/ask` as operator (no identity question, read only).
2. Public agent text chat → `/api/ask` as guest, with live progress (section 5), once identity is decided.
3. Voice orb → STT, ask, TTS with the timeline (sections 6–7).
4. Live calls and phone channels (section 8, CHANNELS.md).
