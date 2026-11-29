# 06 · Data and API

The UI reads everything from the **case brain** (`backend/case-brain`, FastAPI, default `http://localhost:8000`).
Full references: `backend/case-brain/docs/API.md` (all routes, event types, case view) and
`docs/BRAIN_VOICE_UI_ENDPOINTS.md` (ask + live stream + speech + calls, with browser code).
**Real response samples** generated from the running brain are in [`samples/`](samples/).

## Run the backend

```bash
make setup                         # once, at the repo root
make run                           # Poppy API :3100 and case brain :8000 (offline: no keys, deterministic)
# with models and voice: put GEMINI_API_KEY, GRADIUM_API_KEY in backend/case-brain/.env, then
make -C backend/case-brain dev
```

A UI on another origin (e.g. Vite on :5173) must be listed in `CORS_ORIGINS` in `backend/case-brain/.env`.

## Endpoints per screen

| Screen                     | Read                                                                                                             | Write / live                                                                                                         |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Stage                      | `GET /api/cases`, `GET /api/events`, `GET /api/cases/{id}/evolution`, `GET /api/reservations`, `GET /api/status` | `GET /api/stream` (SSE)                                                                                              |
| Today / Buildings          | `GET /api/tickets` (`now`, `rules`, `kpis`, `by_team`, `tickets`), `GET /api/cases`                              | `POST /api/cases/{id}/action` (`approve`, `resolve`, `reopen`, `wait_guest`)                                         |
| Inbox + Copilot            | `GET /api/cases`, `GET /api/events?case_id=`                                                                     | `POST /api/ask` (`role: guest` / `operator`), `GET /api/stream?run_id=`                                              |
| Case Story                 | `GET /api/events?case_id=`, `GET /api/cases/{id}/decisions`, `GET /api/cases/{id}/branches`                      |                                                                                                                      |
| Guest pages                | `GET /api/reservations`, `GET /api/cases` (filter by reservation)                                                | `POST /api/speech/stt`, `POST /api/ask`, `POST /api/speech/tts`, live call `POST /api/channels/browser/session` + WS |
| Vendor drop-out (god mode) |                                                                                                                  | `POST /api/jobs/{job_id}/disruption` (`cancelled`, `sick`, `no_show`, `delayed`)                                     |
| Budget                     |                                                                                                                  | `POST /api/cases/{id}/budget`                                                                                        |
| Trace / timings            | `GET /api/runs`, `/api/ask` → `timings`                                                                          |                                                                                                                      |

## Case view (`GET /api/cases`, sample: `samples/cases.json`)

| Field                                                                                                 | UI use                                                    |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `id`, `case_type`, `priority` (P1–P3), `status` (`triaged`, `in_progress`, `needs_human`, `resolved`) | header, SLA ring, filters                                 |
| `scope` (`reservation` / `building`), `scope_id`, `unit_id`, `building_id`, `reservations`            | scope badge, twin colouring, linked guests                |
| `owner_team`                                                                                          | owner team pill (one)                                     |
| `pending` (`needs_human`, `waiting_team`, `waiting_guest`, …)                                         | next-move bar, waiting-on chip                            |
| `jobs[]` (`team`, `vendor`, `eta`, `sla_minutes`, `due`, `est_cost_eur`, `budget_left_eur`)           | jobs by team, technician card, tracker steps              |
| `steps[]`, `decisions[]` (with `why`, `refs`)                                                         | why chips, evidence                                       |
| `facts[]`, `conflicts[]`                                                                              | evidence list, conflict chips                             |
| `because[]`                                                                                           | plain-English reasons (use for "why did the case change") |
| `replies[]`, `reviews[]`                                                                              | conversation, "0 leaks" receipt                           |
| `followups[]`                                                                                         | promise pins                                              |
| `budget_eur`, `committed_eur`, `disruptions`                                                          | money line                                                |
| `opened_at`, `first_reply_at`, `last_event_at`, `resolved_at`                                         | timeline, SLA                                             |

Team ids → labels: `guest_comm_de_at` Guest Communication · `property_management_de` / `_at` Property Management
Berlin / Vienna · `guest_experience` Guest Experience · `central_ops` Central Ops · `finops` FinOps.

## Events (sample: `samples/events_one_run.json`)

Every pipeline step is one event: `{seq, id, at, type, case_id, run_id, actor, summary, payload, refs}`.
`summary` is human readable: show it as the row text. Map to UI:

| Event type                                                                        | Lane / colour    | UI                                                                  |
| --------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------- |
| `message.received`                                                                | Guest            | guest bubble                                                        |
| `entity.resolved`, `memory.loaded`, `classified`                                  | Poppy (violet)   | "found your booking", case type chip                                |
| `agent.started` / `agent.output` (`actor` `*_agent`)                              | Poppy            | live "now: …" line                                                  |
| `tool.called` / `tool.result`                                                     | Poppy            | evidence collection (count)                                         |
| `case.opened`, `case.updated`, `case.linked`, `scope.widened`                     | Poppy            | scope badge change, twin outline                                    |
| `detector.fired`, `lock.battery`, `maintenance.triggered`                         | Poppy            | proactive card; PREVENTED when its job is done before the risk time |
| `conflict.detected`, `fact.recorded`                                              | Poppy            | evidence, conflict chip                                             |
| `step.proposed`                                                                   | Poppy            | next-move proposal                                                  |
| `guard.passed` / `guard.blocked`                                                  | Poppy / red      | gate row ("needs Guest Experience")                                 |
| `decision.recorded`                                                               | Poppy            | why chip with `refs`                                                |
| `job.created`, `vendor.search`                                                    | team lane (blue) | job card, technician card                                           |
| `job.disrupted`, `plan.amended`, `supervisor.notified`                            | red → violet     | the case rewriting itself                                           |
| `reply.reviewed`, `reply.sent`                                                    | Poppy → Guest    | reply bubble, "0 leaks"                                             |
| `human.approved`, `case.resolved`, `case.reopened`, `case.waiting`, `case.closed` | human            | owner lane                                                          |
| `call.started`, `call.turn`, `call.ended`                                         | Guest (voice)    | call badge, transcript link                                         |
| `run.completed`, `budget.status`                                                  |                  | timings, cost meter                                                 |

Payload numbers from models may be strings. Treat all text as untrusted: render as text.

## Ask and live progress

```js
const runId = crypto
  .getRandomValues(new Uint8Array(6))
  .reduce((s, b) => s + b.toString(16).padStart(2, "0"), "");
const es = new EventSource(`${BRAIN}/api/stream?run_id=${runId}`);
es.addEventListener("brain", (e) => showNow(JSON.parse(e.data).summary));
const out = await (
  await fetch(`${BRAIN}/api/ask`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      role: "guest",
      reservation_id: "rsv-3eeb36b503f1",
      text,
      run_id: runId,
    }),
  })
).json();
es.close(); // out.answer, out.case_id, out.timings.stages[]
```

Sample: `samples/ask_response.json` (offline run; with Gemini on, `timings` shows investigator ≈ 12–14 s, planner
≈ 5–7 s, total 20–25 s).

## Demo scenarios (Arbio data pack, snapshot Sat 28 Nov 2026 10:00 Europe/Berlin)

| Id      | Who                              | Flat                 | Reservation        | Unit               | What makes it good for the UI                                                                                                                                                      |
| ------- | -------------------------------- | -------------------- | ------------------ | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **S01** | Anna Zielińska, partner, son 2 y | Lindenhof Loft 31    | `rsv-3eeb36b503f1` | `unt-a80ad179fd0b` | repeat boiler failure (F.28, same flat 10–14 Nov), technician options today 16:00 +€180 vs Monday, owner out of office, "part on Monday" at 16:45, guest asks to move or get money |
| **S02** | Daniel Okafor                    | Lindenhof Studio 11  | `rsv-198d6c3f0eda` | `unt-04d1cfc2733a` | lock at 9 % at 10:00, critical 18:30, arrival 23:40 → PREVENTED; lockout path at 23:47 with night phone (Marek)                                                                    |
| **S04** | Sarah Whitfield                  | Lindenhof Balcony 21 | `rsv-03585cf0370c` | `unt-6afae923ccc8` | cold shower; email of 20 Nov announced central heating maintenance in the front building → building case with S02                                                                  |
| S05     | five friends by car              | Kanalblick Loft      | `rsv-7d4f21c4d58c` | `unt-01c572fed84c` | auto-reply vs unit data conflict (washing machine), new house door code from 1 Dec                                                                                                 |
| S08     | Robert / Mei                     | Kanalblick 1.2       | `rsv-e4c67947410e` | `unt-467bd4d4d64f` | double booking 3–6 vs 4–7 Dec (proactive)                                                                                                                                          |
| S09     | Henrik                           | Kanalblick 1.2       | `rsv-c3c3c18f9dec` | `unt-467bd4d4d64f` | outdated knowledge (Vodafone vs FRITZ!Box), fiber outage until 13:00                                                                                                               |
| S12     | Owen                             | Lindenhof Loft 31    | `rsv-4008fed7aa7f` | `unt-a80ad179fd0b` | forgotten promise → promise tracker                                                                                                                                                |
| S14     | Italian guest                    | Wien                 | `rsv-0a334b7e3d49` | `unt-a3bd2dc97b50` | multilingual, item requests, 01:00 arrival                                                                                                                                         |

Timed events for S01/S02/S04 (for the scrubber and future ghosts): S01 10:20 guest message · 11:40 technician
call · 12:10 owner out-of-office · 13:30 child unwell, hotel? · 16:45 part on Monday · 17:10 move or money ·
Mon 09:15 owner wants a call. S02 18:30 lock critical (5 %) · 22:10 delay to 23:40 · 23:41 gate · 23:44 house door ·
23:46 keypad not reachable · 23:47 guest locked out · 23:52 call to night phone · 00:15 key box · 00:40 cold, no hot
water. Source: `arbio-bbh-2026/SITUATIONS.md` and `data/situations.json` (not in this repo).

Guest-safe fields only: the brain's views drop phone numbers, e-mails and access codes. The UI must not try to
show them.
