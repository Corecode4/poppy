# Case brain HTTP API

Reference for the first web app built on top of the case brain. Every route is under `http://localhost:8000`.
FastAPI also serves the generated schema at `/openapi.json` and an interactive form at `/docs`; this file
explains what the routes mean and how they fit together.

## Running and connecting

| Service       | Port                     | Notes                                                        |
| ------------- | ------------------------ | ------------------------------------------------------------ |
| brain (API)   | 8000                     | `make up` (whole stack) or `make run-brain` at the repository root |
| Neo4j         | 7474 (HTTP), 7687 (Bolt) | optional; without it the API answers from an in-memory graph |
| Phoenix       | 6006                     | traces of every agent call                                   |
| MCP data/tool | 8101, 8102               | used by the agents, not by the web app                       |

All ports bind to 127.0.0.1.

A web app on another origin must be listed in `CORS_ORIGINS` (comma separated, for example
`CORS_ORIGINS=http://localhost:5173`). With the variable unset, no CORS headers are sent and browsers block
cross-origin calls. Allowed methods are GET, POST, PUT and DELETE; allowed request headers are `Content-Type`
and `Authorization`; the speech timing headers `x-tts-*` and `x-audio-ms` are exposed. The API uses no cookies.

Conversation, speech and call endpoints for UIs (`/api/speech/*`, `/api/channels/*`, `/api/calls/outbound`, the
`run_id` and `timings` of `/api/ask`) are documented in
[`docs/BRAIN_VOICE_UI_ENDPOINTS.md`](../../../docs/BRAIN_VOICE_UI_ENDPOINTS.md) at the repository root; phone channels
in [`CHANNELS.md`](CHANNELS.md).

Other settings, all read from the environment or `backend/case-brain/.env`:

| Variable                                           | Default                       | Meaning                                                      |
| -------------------------------------------------- | ----------------------------- | ------------------------------------------------------------ |
| `GEMINI_API_KEY` / `GOOGLE_API_KEY`                | empty                         | without a key the brain runs its rule-based fallback         |
| `GEMINI_MODEL`, `GEMINI_FAST_MODEL`                | flash, flash-lite             | the main and the small model                                 |
| `REASONING`                                        | `balanced`                    | reasoning profile: model and thinking level per agent        |
| `AGENT_MODELS`                                     | empty                         | per-agent model pins: `planner_agent=...,writer_agent=...`   |
| `JEV_FAST_CONFIDENCE`, `JEV_FORCE_IPV4`            | 0.85, on                      | Jev fast path threshold; Jev connects over IPv4              |
| `TAVILY_API_KEY`                                   | empty                         | web search for vendors and opening hours                     |
| `OPENROUTER_API_KEY`, `JEV_MODEL`, `JEV_TIMEOUT_S` | empty, `typesafe/jev-1.13`, 4 | TypeSafe Jev classifier; local embedding fallback without it |
| `PHOENIX_COLLECTOR_ENDPOINT`                       | empty                         | tracing off when empty                                       |
| `ARBIO_DATA_DIR`                                   | `../../../arbio/arbio-bbh-2026/data` | the Arbio data pack (not in this repo)                       |
| `STATE_DIR`                                        | `./.state`                    | event log (SQLite), custom scenarios, eval history           |
| `SNAPSHOT_AT`                                      | `2026-11-28T10:00:00+01:00`   | the "now" of the data pack                                   |
| `CORS_ORIGINS`                                     | empty                         | see above                                                    |

## Conventions

- Bodies are JSON. Invalid input returns `422` with FastAPI's `detail` list; unknown ids return `404`; a request
  that conflicts with current state returns `409` with a `detail` string.
- Ids have fixed shapes, checked on input:

  | Id              | Pattern                  | Example                              |
  | --------------- | ------------------------ | ------------------------------------ |
  | reservation     | `rsv-` + 12 hex          | `rsv-3eeb36b503f1`                   |
  | case            | `case-` + up to 34 chars | `case-5127d78f`                      |
  | brain job       | `job-sk-` + hex          | `job-sk-356a6e`                      |
  | run             | 12 hex, or `human-<ts>`  | `9fbeeb9d4a98`                       |
  | graph node      | `[\w:.-]{1,80}`          | `unt-a80ad179fd0b`, `dec:<event id>` |
  | graph version   | `v` + digits             | `v6`                                 |
  | golden scenario | `G` + 2 digits           | `G01`                                |
  | custom scenario | `C` + 2 digits           | `C01`                                |
  | person (`by`)   | `[\w .@-]{1,40}`         | `ops`                                |

- Guest text, team notes, web results and model output are untrusted. Render every string as text, never as HTML.
- Everything the brain does is an event in an append-only log. Case views, tickets, the decision tree and the
  graph are all computed from that log, so after any write the web app can re-read whichever view it shows.

## Feature map

| Screen in the web app    | Routes                                                                                 |
| ------------------------ | -------------------------------------------------------------------------------------- |
| Guest chat               | `POST /api/ask`, `GET /api/stream`, `GET /api/events?run_id=`, `GET /api/reservations` |
| Ops questions            | `POST /api/ask` with `role: "operator"`                                                |
| Ticket board             | `GET /api/tickets`, `POST /api/cases/{id}/action`, `POST /api/cases/{id}/budget`       |
| Vendor drop-out          | `POST /api/jobs/{job_id}/disruption`                                                   |
| Speech and calls         | `/api/speech/stt`, `/api/speech/tts`, `/api/channels/*`, `/api/calls/outbound` (see BRAIN_VOICE_UI_ENDPOINTS.md) |
| Case detail              | `GET /api/cases`, `GET /api/cases/{id}/branches`, `/decisions`, `/evolution`           |
| Knowledge graph          | `GET /api/graph`, `GET /api/graph/node/{id}`, `GET /api/graph/stats`                   |
| Graph hygiene            | `/api/graph/tag`, `/prune`, `/restore`, `/candidates`, `/prune/auto`, `/janitor`       |
| Scenarios and evaluation | `/api/scenarios`, `/api/eval/*`                                                        |
| Graph versions           | `GET /api/versions`, `POST /api/versions`, `POST /api/reset`                           |
| Run limits               | `GET/PUT /api/guardrails`, `POST /api/guardrails/reset`                                |
| Traces                   | `GET /api/runs`, `GET /api/events?run_id=`, page `/trace?run=<id>`                     |
| Health                   | `GET /api/status`                                                                      |

## Messages

### POST /api/ask

A guest message or an operator question. The call returns when the brain has finished the run (usually 10 to 40
seconds with the LLM on); watch `/api/stream` to show progress meanwhile.

| Field            | Type                      | Rules                                                    |
| ---------------- | ------------------------- | -------------------------------------------------------- |
| `text`           | string                    | 2 to 2000 characters                                     |
| `role`           | `"guest"` or `"operator"` | default `"guest"`                                        |
| `reservation_id` | string or null            | required for `guest`; must match the reservation pattern |
| `budget_eur`     | number or null            | 0 to 10000; sets the ticket budget when a case is opened |
| `photo`          | object or null            | guest only: `{"mime": "image/jpeg"\|"image/png"\|"image/webp", "data_b64": "..."}`; at most 5 MB, bytes must match the type |
| `run_id`         | string or null            | 12 hex; chosen by the client to follow `/api/stream?run_id=` live; reuse → 409 |
| `channel`        | `"chat"` or `"voice"`     | default `"chat"`; `"voice"`: the reply is spoken on a call that already greeted the guest |

```json
{
  "role": "guest",
  "reservation_id": "rsv-3eeb36b503f1",
  "text": "The heating has been off since this morning."
}
```

Response:

```json
{
  "run_id": "9fbeeb9d4a98",
  "case_id": "case-5127d78f",
  "answer": "Hi Anna, ...",
  "trace_id": "9cae3bfeb05a9cd72c6a99bf321441cf",
  "events": 54,
  "mode": "case",
  "llm": true,
  "notes": [],
  "meter": {
    "tokens": 21000,
    "input_tokens": 20100,
    "output_tokens": 900,
    "cost_usd": 0.012,
    "seconds": 21.6,
    "tripped": []
  }
}
```

`mode` is `case` (a case was opened or continued), `question` (an operator question, no case) or `fallback`
(the LLM was off or a run limit tripped; the rule-based path answered). A follow-up from the same guest about the
same problem continues the open case instead of opening a new one.

The response also carries `timings`: `{total_ms, stages: [{stage, label, ms, model_ms, tools, events}]}`, where
the brain spent its time, computed from the run's events.

With a photo, the response also has `photo`: `{photo_id, meta, finding, related, note}`. `finding` is the vision
agent's `PhotoFinding` (null when no model read it), `related` lists matching knowledge entries and earlier jobs in
the flat, `note` is the evidence line the agents saw.

### POST /api/photos/extract

Image extraction on its own, without a case: `{photo, text?, reservation_id?}` → `{photo, finding, related, note,
usage}`. Stores the photo, writes no events. 503 when no vision model is configured, 502 when the model gave no
usable answer.

### GET /api/photos/{photo_id}

The stored image (16 hex characters; anything else is 404). Served with `nosniff` and `Cache-Control: private`.

### GET /api/units/{unit_id}/photos

A flat's photo evidence, newest first: `{unit_id, source: "graph"|"events", photos: [{id, at, description, damage,
visible_text, safety_risk, matches_text, facts, cases, related}]}`.

### POST /api/jobs/{job_id}/disruption

The vendor of a brain-booked job dropped out. The brain releases the money, looks for a replacement within the
remaining budget, tells the supervisor, and updates the guest.

| Field  | Type                                      | Rules           |
| ------ | ----------------------------------------- | --------------- |
| `kind` | `cancelled`, `sick`, `no_show`, `delayed` | required        |
| `note` | string                                    | up to 300 chars |
| `by`   | person                                    | default `ops`   |

Response: the same shape as `/api/ask`, plus `kinds` (the allowed values). `404` if the job does not exist,
`422` if the id is not a brain job.

## Cases and tickets

### GET /api/cases

Every case in the active graph version, as case views (see [Case view](#case-view)). Pruned cases are left out.

### POST /api/cases/{case_id}/action

| Field    | Type                                         | Rules                                              |
| -------- | -------------------------------------------- | -------------------------------------------------- |
| `action` | `approve`, `resolve`, `reopen`, `wait_guest`, `archive` | required                                |
| `step`   | string or null                               | `approve` only; defaults to the first blocked step |
| `note`   | string                                       | up to 300 chars                                    |
| `by`     | person                                       | default `ops`                                      |

`approve` runs a step the rules blocked (for example a job over budget) and records a decision with
`ref_source: "human"`. Returns the updated case view. `409` if there is no blocked step to approve.

A case is the guest's conversation until it is archived. A resolved case stays open: a new guest message continues
it and puts it back in progress. `archive` (only on a resolved case, else `409`) ends the conversation; the guest's
next message opens a new case.

### POST /api/cases/{case_id}/budget

`{ "amount_eur": 450, "note": "owner agreed", "by": "ops" }`, amount 0 to 10000. Returns the updated case view.

### GET /api/tickets?include_pruned=false

The ticket board: `now`, `rules` (SLA minutes per priority, stuck threshold), `kpis` (open, P1 open, stuck,
needs human, breached, median first reply in minutes, decisions, reference coverage, disruptions),
`by_team`, and `tickets`. Each ticket carries `id`, `guest`, `unit`, `case_type`, `priority`, `status`,
`state` (`resolved`, `stuck`, or the pending party such as `waiting_team`, else `active`), `pending` (who must act next), `scope`, `owner_team`,
`jobs`, budget fields and timestamps.

### GET /api/cases/{case_id}/branches

The decision tree of one case, built for display: every decision with the evidence behind it and whether each
piece of evidence still checks out.

```json
{
  "case_id": "case-5127d78f",
  "case_type": "heating_hot_water",
  "priority": "P1",
  "status": "needs_human",
  "decisions": [
    {
      "seq": 3734,
      "run_id": "9fbeeb9d4a98",
      "step": "create_job",
      "outcome": "executed",
      "why": "A technician is urgently required ...",
      "ref_source": "planner",
      "refs": [
        {
          "id": "kne-0c2424dac83b",
          "kind": "evidence",
          "label": "Knowledge",
          "name": "Gastherme Vaillant ecoTEC ...",
          "verified": true,
          "why_not": "",
          "stale": null
        }
      ],
      "checks": [
        {
          "text": "Haustechnik Kowalczyk: arrives today 16:00 ...",
          "kind": "vendor",
          "ok": false,
          "source": "not chosen"
        }
      ]
    }
  ],
  "summary": { "decisions": 22, "backed": 22, "refs": 77, "verified": 76, "stale": 0, "flagged": 0 }
}
```

### GET /api/cases/{case_id}/decisions

Decisions as stored in the graph: `id` (`dec:<event id>`), `step`, `outcome`, `why`, `ref_source`, `refs`
(id, name, label), `precedents` (earlier jobs or cases this decision followed), `at`. Needs Neo4j (`503` without).

### GET /api/cases/{case_id}/evolution

The case view after every event, oldest first, for a "how the case changed" timeline.

## Events

### GET /api/events?run_id=&case_id=

Events of the active graph version, filtered by run or case (both optional, at most 40 characters). An event:

```json
{
  "seq": 3698,
  "id": "e9a8f306550c4043930e41f15cd27917",
  "at": "2026-11-28T21:54:54.424+00:00",
  "type": "case.opened",
  "case_id": "case-5127d78f",
  "run_id": "9fbeeb9d4a98",
  "actor": "case_manager",
  "summary": "Case case-5127d78f: heating_hot_water, P1 ...",
  "payload": {
    "case_type": "heating_hot_water",
    "priority": "P1",
    "reservation_id": "rsv-3eeb36b503f1",
    "_prev_seq": 3697
  },
  "refs": ["rsv-3eeb36b503f1"]
}
```

`refs` are graph node ids the event used. `payload._prev_seq` links an event to the one before it in the same run.
The guest message (`message.received`) is logged before triage, so it has no `case_id`; fetch it by `run_id`.

### GET /api/stream?after=0&run_id=

Server-sent events. Each brain event arrives as `event: brain` with the event JSON as `data` and `seq` as `id`;
`event: ping` every 15 seconds keeps the connection open. `after` replays events with a higher `seq` first; pass a
large number to receive only new events. For a chat, start a run with `/api/ask`, then show events whose `run_id`
matches. The first event of a new run is `message.received` (or `job.disrupted`), which tells you the run id
before `/api/ask` returns.

Simpler: choose a `run_id` (12 hex), open `/api/stream?run_id=<it>` (only that run's events, no replay of
others), then call `/api/ask` with the same `run_id`.

### Event types

| Type                                                                              | Actor                    | What happened                                                           |
| --------------------------------------------------------------------------------- | ------------------------ | ----------------------------------------------------------------------- |
| `message.received`                                                                | guest or operator        | a message arrived (`text`, `reservation_id`)                            |
| `message.rejected`                                                                | brain                    | input refused before any agent ran                                      |
| `entity.resolved`                                                                 | resolver                 | reservation, unit, building, property found                             |
| `memory.loaded`                                                                   | memory                   | earlier chat lines and open cases of this guest loaded                  |
| `classified`                                                                      | classifier               | case type and urgency guess, with confidence and method                 |
| `agent.started`, `agent.output`                                                   | `*_agent`                | an agent ran and what it returned                                       |
| `tool.called`, `tool.result`                                                      | `*_agent`                | a data or web tool call and its result                                  |
| `usage.recorded`                                                                  | meter                    | one agent call: tokens, cost, `seconds`, `model_seconds`, `tool_seconds`, `llm_calls`, `first_response_ms`, `tokens_per_second` |
| `case.opened`                                                                     | case_manager             | new case (`case_type`, `priority`, `owner_team`)                        |
| `case.updated`, `case.linked`                                                     | case_manager             | message added to an open case, another guest linked                     |
| `scope.widened`                                                                   | case_manager             | the case now covers the building                                        |
| `case.similar`                                                                    | precedents               | earlier cases that look alike                                           |
| `case.state`                                                                      | projection               | status after the run                                                    |
| `detector.fired`                                                                  | `detector:*`             | a rule noticed something (lock battery, overlapping stays, unread mail) |
| `conflict.detected`                                                               | detector or investigator | two sources disagree                                                    |
| `fact.recorded`                                                                   | investigator, detectors  | a fact (`predicate`, `value`, `source`, `confidence`)                   |
| `budget.set`, `budget.checked`, `budget.status`                                   | guards, human            | ticket budget set, money left, run meter                                |
| `vendor.search`                                                                   | dispatcher               | vendors compared, the one chosen                                        |
| `step.proposed`                                                                   | planner_agent            | a playbook step with its reason and evidence                            |
| `guard.passed`, `guard.blocked`                                                   | guards                   | the rules allowed or stopped a step (`reason`)                          |
| `decision.recorded`                                                               | guards                   | final decision: `step`, `outcome`, `why`, `refs`, `precedents`          |
| `decision.flagged`                                                                | reviewer, janitor        | a decision whose evidence no longer checks out                          |
| `step.executed`                                                                   | actuator                 | the step was carried out                                                |
| `job.created`                                                                     | actuator                 | job booked (`job_id`, `team`, `vendor`, `eta`, `amount_eur`)            |
| `job.disrupted`                                                                   | human                    | vendor dropped out                                                      |
| `supervisor.notified`                                                             | actuator                 | supervisor told; `needs_decision` when no replacement fits              |
| `plan.amended`                                                                    | planner_agent            | plan changed after a disruption                                         |
| `reply.reviewed`                                                                  | reviewer                 | claims in the reply checked against the evidence                        |
| `reply.sent`, `answer.sent`                                                       | writer_agent             | reply to the guest, answer to the operator                              |
| `photo.received`, `photo.unread`                                                  | guest, vision_agent      | a guest photo was stored; no model read it                              |
| `photo.analysed`                                                                  | vision_agent             | what the photo shows (`PhotoFinding` fields, `related`)                 |
| `photo.attached`, `photo.matched`                                                 | vision_agent             | photo linked to the case; knowledge entries and jobs it relates to      |
| `run.completed`                                                                   | brain                    | `duration_ms`, `trace_id`, `mode`                                       |
| `guardrail.tripped`                                                               | brain                    | a run limit (time, tokens, cost, tool calls) was hit                    |
| `human.approved`, `case.resolved`, `case.reopened`, `case.waiting`, `case.archived` | human                  | ticket actions; `case.archived` ends the conversation                   |
| `conversation.turn`                                                               | case_manager             | a status question or closing remark answered from the case, no new plan |
| `step.skipped`                                                                    | guards                   | a planned step the case already has (safety advice, a live job)         |
| `graph.tagged`, `graph.pruned`, `graph.restored`                                  | human or janitor         | graph hygiene                                                           |
| `janitor.started`, `janitor.completed`                                            | janitor                  | a hygiene cycle                                                         |
| `memory.compacted`                                                                | memory                   | old chat lines summarised                                               |
| `maintenance.triggered`, `lock.battery`                                           | detectors                | maintenance and lock battery notices                                    |
| `eval.completed`                                                                  | evaluator                | a golden-set run finished                                               |
| `graph.version_created`                                                           | ops                      | a new graph version started                                             |

Payload values from the model are strings or lists; treat numbers in payloads as possibly stringified.

## Knowledge graph

### GET /api/graph

| Query     | Values                   | Meaning                                                                                     |
| --------- | ------------------------ | ------------------------------------------------------------------------------------------- |
| `case_id` | case id                  | the case, what it affects and booked, the evidence its events used, and the place hierarchy |
| `run_id`  | run id                   | nodes one run touched                                                                       |
| `scope`   | `run` (default) or `all` | `all` returns the whole portfolio and every case                                            |
| `gv`      | `vN`                     | read a past graph version; default is the active one                                        |

Response: `{ nodes, edges, events, backend }`. A node is `{ id, name, label, props }`; an edge is
`{ source, target, type }`. `backend` is `neo4j` or `memory`. Node labels: City, Property, Building, Unit,
Amenity, SmartLock, Reservation, Message, Job, Team, Knowledge, Email, Case, CaseType, Fact, Decision, Event.
Edge types and their plain reading:

| Edge                                          | Read as                                    |
| --------------------------------------------- | ------------------------------------------ |
| `PART_OF`                                     | unit is part of building                   |
| `STAYS_IN`                                    | reservation stays in unit                  |
| `AFFECTS`                                     | case affects reservation, unit or building |
| `CLASSIFIED_AS`                               | case is a case type                        |
| `SPAWNED`                                     | case booked job                            |
| `ASSIGNED_TO`                                 | job is assigned to team                    |
| `DECIDED`                                     | case decided decision                      |
| `BASED_ON`                                    | decision is based on evidence              |
| `FOLLOWS_PRECEDENT`                           | decision follows an earlier job or case    |
| `SIMILAR_TO`                                  | case is similar to case                    |
| `ABOUT`                                       | knowledge or fact is about a node          |
| `CONCERNS`                                    | email mentions unit                        |
| `SECURES`                                     | lock secures unit or building              |
| `HAS_EVENT`, `TOUCHED`, `NEXT`, `RECORDED_BY` | event bookkeeping                          |

The dashboard's case map groups labels into six families: people (Reservation, Message), place (City, Property,
Building, Unit, SmartLock, Amenity), case (the current Case, CaseType), evidence (Fact, Knowledge, Email, earlier
cases, past jobs from Arbio's plan), decision (Decision), action (brain jobs `job-sk-*`, Team).

### GET /api/graph/node/{node_id}

`{ id, label, props, links, prunable, hard_deletable }`; `links` lists up to 40 neighbours as `{ rel, id, name, out }`. `404` if missing, `503` without Neo4j.

### GET /api/graph/stats

`{ version, nodes: [{label, n, pruned}], learning_edges: [{type, n}], by_version: { v1: {Case: 2, ...} } }`.

### Hygiene

| Route                        | Body                                                                                    | Effect                                                                      |
| ---------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `POST /api/graph/tag`        | `{ node_id, tag, by }`, tag `[a-z_]{2,20}`                                              | tag a node (`outdated`, `irrelevant`, `wrong`)                              |
| `POST /api/graph/prune`      | `{ node_id, reason, mode, by }`, reason 3 to 200 chars, mode `soft` (default) or `hard` | hide or delete a node the brain wrote; `409` when the node cannot be pruned |
| `POST /api/graph/restore`    | `{ node_id, by }`                                                                       | undo a soft prune                                                           |
| `GET /api/graph/candidates`  |                                                                                         | nodes the policy would prune, with the rule                                 |
| `POST /api/graph/prune/auto` | `{ dry_run: true, by }`                                                                 | apply the policy                                                            |
| `POST /api/graph/janitor`    | `{ dry_run: false }`                                                                    | run the janitor agent once                                                  |
| `POST /api/memory/compact`   |                                                                                         | summarise old chat lines                                                    |

Each write is also an event (`graph.tagged`, `graph.pruned`, `graph.restored`).

## Graph versions

A graph version is a clean slate for testing: cases, decisions, facts and memory written in earlier versions are
kept read only and are not used as precedents. The data pack (flats, bookings, notes) is shared by all versions.

- `GET /api/versions`: `{ active, versions }`; each version has `id`, `label`, `note`, `start_seq`, `end_seq`,
  `active`, and counts (`events`, `cases`, `decisions`, `replies`), the last five eval runs and graph node counts.
- `POST /api/versions`: `{ label, note }`, label 1 to 60 characters from `[\w .,:()#+-]`. Starts and returns the
  new version.
- `POST /api/reset`: deletes the cases and events of the active version only. Earlier versions stay.

## Scenarios and evaluation

### GET /api/reservations

Up to 60 reservations for pickers: staying now, arriving soon, and any linked to a challenge situation. Each row:
`id`, `unitId`, `unitName`, `guestFirstName`, `language`, `arrival`, `departure`, `state`, `channel`,
`situations` (`id`, `title`, `prompt`).

### GET /api/scenarios

`{ golden: [...], custom: [...] }`. A scenario:

```json
{
  "id": "C01",
  "custom": true,
  "title": "Dryer smells of burning",
  "tags": ["safety"],
  "turns": [
    {
      "ask": {
        "reservation_id": "rsv-c3c3c18f9dec",
        "text": "The dryer smells like something is burning.",
        "budget_eur": 300
      }
    },
    { "disrupt": { "job": "first", "kind": "sick", "note": "Technician ill" } }
  ],
  "followups": [
    { "text": "Can I use the dryer tonight?", "good": "No; keep it unplugged until checked." }
  ]
}
```

Golden scenarios also carry `expect` (what the eval checks) and `best_answer`. To play a scenario, send each
`ask` turn to `/api/ask`; for a `disrupt` turn, take the first or last `job.created` event of the earlier runs
and call `/api/jobs/{job_id}/disruption`.

### POST /api/scenarios

Body: `title` (3 to 120 chars), `tags` (up to 6 short words, `[\w -]{1,24}`), `turns` (1 to 8; each has exactly
one of `ask` or `disrupt`; the first must be `ask`), `followups` (up to 6; `text` 2 to 500 chars, `good` up to
300). Every reservation id must exist in the data pack. Returns `201` with the stored scenario and its new id.
`409` when 50 custom scenarios exist.

### DELETE /api/scenarios/{id}

Custom scenarios only (`C\d{2}`); golden ids return `422`, unknown ids `404`. Returns `{ "deleted": "C01" }`.

### POST /api/eval/check

Scores a golden scenario you just played: `{ golden_id: "G01", run_ids: [...] }` (1 to 10 runs, in order).
Returns `{ golden_id, score, checks: {name: bool}, best_answer }`.

### POST /api/eval/followup

Automatic checks for any reply, golden, custom or ad hoc: `{ run_id, case_id?, golden_id? }`. Returns
`{ checks: { same_case, reply_grounded, no_new_job, no_codes_or_phone_numbers }, case_id, unsupported }`.
`same_case` is false when no `case_id` was given. `no_new_job` is meant for follow-up questions; ignore it for a
first message.

### POST /api/eval/run, GET /api/eval/latest, GET /api/eval/golden

`POST /api/eval/run` with `{ case_ids?, fresh, publish, maintain, wait }` runs the golden set (in the background
unless `wait`). `fresh: true` starts a new graph version first. `409` while another eval runs.
`GET /api/eval/latest` returns `{ running, latest, history }`; `latest.results` has one entry per scenario with
its checks, score and latency. `GET /api/eval/golden` returns the golden scenarios only.

## Runs, limits and health

- `GET /api/runs?limit=30` (1 to 200): newest runs with `run_id`, `at`, `events`, `case_id`, `actor`, `text`,
  `meter`, `mode`.
- `GET /api/guardrails`: per-run limits (seconds, tokens, cost, tool calls), `on_breach` (`fallback` or `stop`),
  agent timeouts, model prices, ticket budgets per priority, SLA settings, graph and janitor policy.
  `PUT /api/guardrails` takes any subset of those keys; `POST /api/guardrails/reset` restores the defaults.
- `GET /api/status`: `{ llm, model, reasoning, graph, tavily, classifier, phoenix, snapshot, graph_version }`;
  `reasoning` is the active profile: `{reasoning, label, how, llm, jev_fast_triage, jev_fast_confidence,
  agents: {<agent>: {model, thinking}}, available}`.

### GET /api/metrics/inference?runs=50&reasoning=

Latency, throughput and cost of the last `runs` completed runs (1 to 1000), optionally of one profile. Built from the
event log, so it survives restarts.

| Key | Content |
| --- | --- |
| `active` | the active profile, as in `/api/status` |
| `runs`, `run_seconds`, `by_mode`, `by_reasoning` | run count and `{count, mean, p50, p95, max}` of the run time |
| `stages` | the same summary per pipeline stage (`classify`, `triage`, `investigate`, `plan`, `reply`, ...), slowest first |
| `agents` | per agent and model: `calls`, `llm_calls`, `latency`, `model_seconds`, `tool_seconds`, `first_response_ms`, `tokens_per_second`, token counts, `tokens_per_call`, `cost_usd` |
| `cost_usd` | `{total, per_run}` |
| `triage` | how often triage ran on the model, took the Jev fast path, or fell back |
| `guardrails_tripped` | count per agent or limit |

## Case view

Returned by `/api/cases` and the case write routes.

| Field                                                                     | Meaning                                                          |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `id`, `case_type`, `priority`, `status`                                   | status: `triaged`, `in_progress`, `needs_human`, `resolved`      |
| `scope`, `scope_id`                                                       | `reservation` or `building`, and its id                          |
| `owner_team`, `reservations`, `unit_id`, `building_id`                    |                                                                  |
| `facts`, `conflicts`                                                      | what the brain learned and what disagrees                        |
| `jobs`, `steps`, `decisions`                                              | booked work, playbook steps with status, decisions with evidence |
| `replies`, `reviews`                                                      | replies sent and how each was checked                            |
| `because`                                                                 | plain-English reasons for the current state                      |
| `linked_cases`, `flags`, `followups`                                      |                                                                  |
| `pending`                                                                 | who must act next                                                |
| `budget_eur`, `committed_eur`, `disruptions`                              |                                                                  |
| `opened_at`, `first_reply_at`, `last_event_at`, `resolved_at`, `last_seq` |                                                                  |

## Pages served by the brain

`/` dashboard (chat, scenarios, decision tree, case map, graph versions), `/tickets` board, `/trace?run=<id>`
decision trace of one run, `/guest` guest mode (speech in, brain, speech out, every step timed), `/voice` softphone,
`/static/*` assets.
