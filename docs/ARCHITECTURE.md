# Case brain: architecture, workflow and status

Branch `feat/case-brain-agent`, folder `brain/`. Status as of Sat 28 Nov 2026. Diagrams for team discussion:
`arbio/system-design.html` sections 12–15 (planning workspace, not in this repo).

## 1. What it does

A guest message or an operator question runs through one pipeline. Every step appends an event to a log, and the case
is rebuilt from those events. Code owns the structure: who, which scope, which SLA, what is allowed. Models handle
language: classify, extract, investigate, choose among allowed steps, write. Every model step has a deterministic
fallback, so the demo runs without keys.

## 2. Repository structure

```
brain/
  compose.yaml            neo4j, phoenix, seed, mcp-data, mcp-tools, brain
  Dockerfile              one image for brain, both MCP servers and the seed job (non-root)
  Makefile                env, up, down, logs, seed, reset, test, lint, dev, ontology-*
  .env.example            GEMINI_API_KEY, OPENROUTER_API_KEY, TAVILY_API_KEY, NEO4J_PASSWORD, PHOENIX_*
  spare_key/
    config.py             settings from the environment
    data.py               read-only view of the Arbio pack, hierarchy resolver, guest-safe views
    events.py             append-only SQLite event log, SSE fan-out, case projection (pure fold)
    playbook.yaml/.py     case types, allowed steps, teams, SLA, guards
    classifier.py         Jev (OpenRouter) -> local MiniLM -> keywords
    detectors.py          lock battery, double booking, amenity conflict, ops mailbox, same-building window
    graph.py              Neo4j: load entities, playbook, ontology; record events, facts, jobs; named queries
    tools_impl.py         tool functions (validated ids, guest-safe output)
    mcp_servers.py        FastMCP servers: data (10 tools) and tools (web_search, allowed_steps)
    agents.py             ADK agents + runner that streams tool calls into events; fallbacks
    brain.py              the pipeline (case mode and question mode)
    tracing.py            Phoenix / OpenTelemetry setup, one span per stage
    api.py                FastAPI: /api/ask, /api/stream (SSE), /api/events, /api/cases, /api/graph, ...
    static/index.html     UI: ask, event route, decision evolution, knowledge graph
    ontology/             build_sqlite.py, compile.py (auto-ontology format), load.py
  ontology/exports/       drop an auto-ontology model export here
  tests/                  14 tests (core behaviour + end-to-end through the API)
```

## 3. Agentic workflow (guest message)

| #   | Step                    | Actor (event `actor`) | Model?                    | Technology                                      | Events                                                 |
| --- | ----------------------- | --------------------- | ------------------------- | ----------------------------------------------- | ------------------------------------------------------ |
| 1   | Receive                 | `guest`               | no                        | FastAPI + pydantic validation                   | `message.received`                                     |
| 2   | Resolve                 | `resolver`            | no                        | data pack, unit → building → property → city    | `entity.resolved`                                      |
| 3   | Categorise              | `classifier`          | System One decision model | TypeSafe Jev via OpenRouter; local MiniLM       | `classified`                                           |
| 4   | Triage                  | `triage_agent`        | Gemini (fast)             | ADK `LlmAgent`, `output_schema=Triage`          | `agent.output`, `fact.recorded`                        |
| 5   | Open, link, widen       | `case_manager`        | no                        | event log, playbook window (90 min)             | `case.opened`, `scope.widened`                         |
| 6   | Detect                  | `detector:*`          | no                        | rules over the pack                             | `detector.fired`, `conflict.detected`, `fact.recorded` |
| 7   | Investigate             | `investigator_agent`  | Gemini                    | ADK + `McpToolset` → FastMCP data/tools servers | `tool.called`, `tool.result`, `agent.output`           |
| 8   | Plan (+ required steps) | `planner_agent`       | Gemini                    | ADK `output_schema=Plan`, allowed steps only    | `step.proposed`                                        |
| 9   | Guard                   | `guards`              | no                        | playbook guards, building-incident dedupe       | `guard.passed`, `guard.blocked`                        |
| 10  | Act                     | `actuator`            | no                        | jobs and notices (simulated)                    | `job.created`, `step.executed`                         |
| 11  | Reply                   | `writer_agent`        | Gemini (fast)             | ADK, then leak filter                           | `reply.sent`                                           |
| 12  | Project                 | `projection`          | no                        | `events.apply()`                                | `case.state`, `run.completed`                          |

Operator questions: steps 1, 3 and 7, then `answer.sent`. No case is opened.

Every event is also written to Neo4j as `(:Event)` with `NEXT` (order), `TOUCHED` (entities it used) and
`HAS_EVENT` (from its case). The UI and Phoenix show the same route.

## 4. Components and tech stack

| Layer            | Component                                                | Tech                                                   | Notes                                                             |
| ---------------- | -------------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------- |
| UI               | Ask, event route, decision evolution, graph              | Plain HTML/JS, SSE, Cytoscape.js                       | Dev and ops view. The guest page in Arbio's design is still open  |
| API              | `/api/*`                                                 | FastAPI, sse-starlette, pydantic                       | Wide-event request log without bodies or query strings            |
| Orchestration    | Case brain pipeline                                      | Python 3.12, asyncio                                   | Agents propose, code decides                                      |
| Event sourcing   | Event log + projection                                   | SQLite (WAL), pure fold                                | Replay gives the same case                                        |
| Fast decisions   | Case type + urgency                                      | **TypeSafe Jev 1.13** via OpenRouter Decisions API     | Typed choice with probabilities; falls back to the local model    |
| Local classifier | Fallback                                                 | fastembed ONNX `paraphrase-multilingual-MiniLM-L12-v2` | Offline, CPU, prefetched in the image                             |
| Agents           | triage, investigator, planner, writer                    | **Google ADK** 2.15 `LlmAgent`, **Gemini**             | `gemini-flash-latest` / `gemini-flash-lite-latest` (configurable) |
| Tool protocol    | data server (10 tools), tools server (2)                 | **FastMCP** 4.2, MCP streamable HTTP; ADK `McpToolset` | Read-only annotations; any MCP client can connect                 |
| Web search       | `web_search` tool                                        | **Tavily**                                             | Results marked untrusted                                          |
| Knowledge graph  | Entities, playbook, ontology terms, cases, events, facts | **Neo4j** 2026.10 community                            | Named, parameterised Cypher only                                  |
| Ontology         | Model in auto-ontology format                            | **NVIDIA auto-ontology** (SQLite source + model YAML)  | Bootstrap model validates against its schema; a real run is open  |
| Observability    | Traces of runs, stages, agents, model and tool calls     | **Arize Phoenix** 22, OpenTelemetry, OpenInference ADK | Auth on, API key from `.env`                                      |
| Runtime          | 6 containers                                             | Docker Compose, Makefile, uv                           | Ports bound to 127.0.0.1, non-root, `no-new-privileges`           |

## 5. TypeSafe Jev via OpenRouter (fast typed decisions)

Jev is TypeSafe's first System One model. It answers typed questions (`choice`, `score`, ...) with a choice and
calibrated probabilities, not prose. That fits the routing step: the case type must be one of the playbook's nine
values, quickly and the same way every time. Docs: https://docs.typesafe.ai/concepts/system-one.

On OpenRouter, Jev uses the Decisions API, not chat completions:

```
POST https://openrouter.ai/api/alpha/decisions
Authorization: Bearer $OPENROUTER_API_KEY
{
  "model": "typesafe/jev-1.13",
  "state": "<guest message>",
  "questions": {
    "case_type": {"type": "choice", "instructions": "Which kind of guest problem ...?",
                  "criteria": {"heating_hot_water": "Heating or hot water. Signals: ...", "...": "..."}},
    "urgency":   {"type": "choice", "instructions": "How urgent ...?",
                  "criteria": {"P1": "Act at once: ...", "P2": "...", "P3": "...", "P4": "..."}}
  }
}
```

Answer (confirmed live with jev-1.13 on 28 Nov):
`{"answers": {"case_type": {"type": "choice", "choice": "...", "probabilities": {...}, "confidence": 0.93}, ...}}`.

How the brain uses it (`spare_key/classifier.py`):

- One request asks both questions; Jev evaluates them in parallel.
- `case_type` sets the category. `urgency` can raise the playbook priority. It never lowers it.
- Fail closed: an HTTP error, a timeout (4 s by default), a `refusal` or a missing answer is "not answered". The local
  MiniLM + keyword classifier decides instead. Jev is never treated as a negative verdict.
- The event `classified` records the method (`jev`, `embedding`, `keywords`), confidence, runner-up, probabilities
  and latency, so the team can compare backends on the 14 situations.
- Configuration: `OPENROUTER_API_KEY` (with a key, `CLASSIFIER_BACKEND` defaults to `jev`), `JEV_MODEL`
  (default `typesafe/jev-1.13`; `typesafe/jev-1.14` is newer), `JEV_TIMEOUT_S`, `CLASSIFIER_BACKEND=local` to turn it off.
- Price on OpenRouter: $0.042 per million input tokens, nothing for output.

Measured live (28 Nov, Sarah S04 and Daniel S02): `heating_hot_water` with confidence 1.0, urgency `P2`, 320–610 ms
per request including the network round trip. Not available: EU `in-region` routing for jev-1.13 on OpenRouter.

## 6. Knowledge graph and ontology

- L1 entities (seeded): City 2, Property 4, Building 5, Unit 10, Reservation 95, SmartLock 11, Amenity 40, Job 99,
  Knowledge 18, Team 10, Email 5.
- L2: CaseType 9 and Step 19 from the playbook, plus 13 ontology `Term` nodes linked to `Table` nodes (`REPRESENTS`),
  to each other (`RELATES_TO`) and to their instances (`INSTANCE_OF`).
- L3 (written at runtime): `Case`, `Event`, `Fact` (with source and confidence), `Job`, all linked to the entities
  they touch.
- auto-ontology: `make ontology-sqlite` writes the source database; a real export in `ontology/exports/` replaces the
  bootstrap model on the next `make seed`.

## 7. Latency (live run, 28 Nov)

| Setting                                                         | Guest message end to end |
| --------------------------------------------------------------- | ------------------------ |
| Gemini 3.8 Flash default thinking, no tool budget               | 64 s                     |
| `GEMINI_THINKING_LEVEL=low` (ADK `BuiltInPlanner`), tool budget | 21–25 s                  |
| Fallback path (no LLM)                                          | under 1 s                |

Most of the remaining time is the investigator's tool rounds and its final answer. `gemini-flash-latest` resolves
to Gemini 3.8 Flash and `gemini-flash-lite-latest` to Gemini 3.5 Flash Lite (0.7 s per call). Next step: the
investigator on the lite model, or tool results trimmed further.

## 8. Security and privacy

- Guest e-mail addresses, phone numbers and access codes are dropped in `data.py`. Nothing downstream can leak them.
- Tool inputs: id format checks. Graph: named queries only. API: pydantic models with length and pattern limits.
- Planner limited to the playbook's allowed steps. Money, relocation and night-team steps need a human. One job per
  building incident. Reply leak filter.
- Containers: non-root, read-only filesystems for the MCP servers, localhost ports. Secrets only in `brain/.env`.
- Gates run on the new files: ruff, pytest, oxfmt, oxlint, Trivy (0 high/critical), gitleaks (0 leaks).

## 9. Done

| Item                                                                                                                    | Evidence                                                        |
| ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Branch `feat/case-brain-agent` with `brain/`                                                                            | commit `46e85a7` and the follow-up commit                       |
| Event log + case projection, SSE stream                                                                                 | `tests/test_core.py::test_projection_follows_events`            |
| Neo4j seeded with entities, playbook, ontology                                                                          | seed output (counts in section 6)                               |
| auto-ontology source DB + bootstrap model (validates against `AutoOntologyModelDocument`)                               | 13 terms, 11 joins, 11 foreign keys                             |
| FastMCP data + tools servers, used by ADK `McpToolset`                                                                  | 10 + 1 tools listed through ADK                                 |
| ADK agents (4) with deterministic fallbacks                                                                             | agents build; fallback path in all end-to-end tests             |
| Detectors: 9% lock + late arrival, Kanalblick 1.2 double booking, out-of-order washing machine, mailbox, repeat failure | `tests/test_core.py`                                            |
| Building scope widening with one job per incident                                                                       | `tests/test_e2e.py` (Sarah S04 + Daniel S02)                    |
| Jev via OpenRouter Decisions API with fail-closed fallback, verified live (320–610 ms, conf 1.0)                        | `tests/test_core.py::test_jev_decision_is_parsed_...`, live run |
| Live Gemini run of S04 + S02: building scope, 1 job, second job blocked, lock 9% found, replies sent                    | live run 28 Nov, 21–25 s per message                            |
| Required playbook steps: code adds `create_job` / `reply_guest` when the planner leaves them out                        | `tests/test_core.py::test_required_steps_...`                   |
| Gemini thinking level (default low) through ADK `BuiltInPlanner`; investigator tool budget                              | 64 s → 21–25 s                                                  |
| Tavily key wired (`/api/status` tavily: true)                                                                           | `web_search` tool                                               |
| Local multilingual classifier in the image                                                                              | `/api/status` shows `embedding`                                 |
| Phoenix traces with auth                                                                                                | spans for run, stages and HTTP in project `spare-key`           |
| Docker Compose (6 services), Makefile, UI                                                                               | `make up`, headless UI run without errors                       |

## 10. Open

| Item                                                                                                                                                                  | Why it matters                                      | Suggested owner |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | --------------- |
| Latency under 10 s: investigator on the lite model or fewer tool rounds                                                                                               | 21–25 s per guest message now                       | Brain / AI      |
| Lock battery job swallowed: planner used `create_job` for the 9% lock and the incident dedupe blocked it; add a job category so dedupe only blocks same-incident jobs | Daniel's arrival tonight is at risk                 | Brain / AI      |
| Compare Jev vs local classifier on S01–S14 (accuracy, latency)                                                                                                        | Evidence for the routing choice                     | Data / eval     |
| Test the S09 outage question through `web_search` (Tavily)                                                                                                            | Web search has not been exercised by the agent yet  | Brain / AI      |
| Run the real auto-ontology stack on `arbio.sqlite`; export; `make seed`                                                                                               | Bootstrap model only so far                         | Data            |
| Replay clock: play `situations.json` timed events through `/api/ask`                                                                                                  | Demo engine and eval harness                        | Backend         |
| "Works again?" follow-up, case close and reopen with evidence (demo beats 140–160 s)                                                                                  | Close rule: fixed and the guest confirms            | Backend         |
| What-if replay: change the 90-minute window, replay, show changed outcomes (demo beat 160–175 s)                                                                      | Mentor beat                                         | Backend         |
| Guest page in Arbio's design (replace the dead-end "Report an issue")                                                                                                 | Current UI is a dev/ops view                        | Frontend        |
| Vonage step-up, Gradium voice, ClickHouse counts                                                                                                                      | Partner tech in the demo script                     | Platform        |
| CI job for `brain/` (pytest + ruff); decide on Python next to the TypeScript workspaces                                                                               | `AGENTS.md` says TypeScript; CI runs only Bun tests | Team decision   |
| Integration with `feat/playbook-engine` (TS): brain as a service behind the TS app, or port                                                                           | Avoid two playbooks                                 | Team decision   |
| Phoenix persistence and Neo4j hardening before any shared deployment                                                                                                  | Traces live in tmpfs; local passwords               | Platform        |
| Eval report: S01–S14 through the replay → KPI table                                                                                                                   | Proof for the jury                                  | Data / eval     |

## 11. Branch `feat/case-brain-ops`: fixes and the ops engine

Fixes (each has a regression test in `tests/test_fixes.py` that fails on `feat/case-brain-agent`):

- Party size: `reservation_view` read `guest.adults`; the pack stores it under `guest.composition`. Agents now see
  guests, adults, children, infants, pets and the booking's guest notes.
- Mailbox scope: e-mails were matched by the property's first word, so the front-building heating notice reached the
  back building (own boilers). `DataPack.email_units` links an e-mail by street and house number, then front/back
  building, floor ("3. OG") or "Top N".
- Repeat failures: the detector searched for the case type's first word ("broken", "safety"), which never matched
  "Washing machine does not spin" or "Anti mould treatment". It now uses the playbook keywords.
- Leak filter: any 4-6 digit number replaced the reply with a template, including years, prices and postcodes. It now
  blocks e-mail addresses, phone numbers, written codes and every code that exists in the data.
- Clock: night rules used the snapshot (10:00), so a message at 23:47 was not night. `/api/ask` takes an optional
  `at` (with timezone); it drives the night guard, the building window and due times.
- Lock-battery job swallowed (open item in section 10): building-incident dedupe now blocks only a second job of the
  same kind, and code adds a battery job when a lock is low and a guest arrives within the day.
- Knowledge: entries older than a repair that replaced what they describe, or naming another wifi network than the
  unit data, carry a `stale` reason and rank last. The pipeline records them as conflicts.
- Chat history: the pipeline reads the conversation. New detectors: an automatic reply that promised a broken amenity,
  and a team promise with no follow-up after 48 hours (Owen, S12).

New parts:

- `spare_key/ops/`: the deterministic ops engine from the analysis repo: 16 morning-check rules with evidence, cases
  with jobs from HOW_WE_WORK.md, availability parsed from `people.json`, dispatch (earliest deadline first, one job
  at a time per person), move search (same building first), replay of the timed events with our reading of the
  "If ..." conditions, cost model and stress scenarios.
- `POST /api/morning-check` and a `Morning check` button: the engine's plan written as events (`case.opened` with
  `source: morning_check`, `detector.fired`, `job.created` with assignee and planned time). Runs once until reset.
- MCP tools: `get_conversation`, `who_can_act`, `free_flats`.
- `make eval`: KPI table for S01-S14 and the stress scenarios (closes the "Eval report" open item).

Measured with `make eval` on the pack: without the morning check 8 of 8 "if nothing is done" outcomes happen; with
it 0 of 8, assuming the planned jobs are done when the dispatch plan finishes them. Six problems are found from the
data before any guest writes, a median 13.8 hours ahead. 24 of 62 jobs miss Arbio's response times with the weekend
staff on shift. At five times the flats with the same staff, 16 of 40 outcomes still happen; one extra person per
weekend role brings it to 5.

Not run locally: `bun run fmt:check` (no Bun here), gitleaks, Trivy. `ruff check`, `ruff format --check` and the 50
tests pass.

