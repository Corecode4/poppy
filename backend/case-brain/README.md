# Poppy case brain

The case brain is the part of Poppy that thinks. A guest writes "the heating is off and my baby is cold"; the brain
finds the flat and the building, sees that two other guests in the building reported the same thing, opens one
building incident, books one heating technician within the ticket budget, tells the guest when the technician
arrives, and records every decision with the evidence behind it. When the technician calls in sick, it books a
replacement, tells the supervisor and updates the guest. Operators can ask it questions about the portfolio.

It is a Python service in `backend/case-brain`, next to the Poppy API (`backend/poppy-api`). Its dashboard pages live in
`frontend/brain-dashboard`; the service serves them. The Poppy web app calls it over HTTP.

- **Agents propose, code decides.** Gemini agents (Google ADK) classify, investigate, plan and write. Code checks
  every proposal against the playbook, the budget and the evidence before anything happens.
- **Everything is an event.** Each step appends to an event log; cases, tickets, the decision tree and the knowledge
  graph are built from it. Any run can be replayed and traced.
- **Runs without keys.** Every model step has a deterministic fallback, so the service, its 106 tests and the
  offline evaluation work with no API keys and no containers.

Further reading: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (layers, layout, design choices),
[docs/AGENTIC_SYSTEM.md](docs/AGENTIC_SYSTEM.md) (agents, tools, boundaries),
[docs/API.md](docs/API.md) (every endpoint, the event stream, data models),
[docs/GOLDEN.md](docs/GOLDEN.md) (the evaluation scenarios).

## Quick start

Requirements: Python 3.12, [uv](https://docs.astral.sh/uv/), and the Arbio data pack at
`../../../arbio/arbio-bbh-2026/data` from this folder (or set `DATA=` / `ARBIO_DATA_DIR=`). The data pack is not part of this repository.

```bash
cd backend/case-brain
make setup                      # uv sync
make env                        # .env from the example; all keys are optional
make test                       # 106 tests, no keys, no containers
make run                        # API and dashboard on http://localhost:8000 (in-memory graph, no models)
make dev                        # same with hot reload and the keys from .env (needs Neo4j, or GRAPH_ENABLED=0)
```

Full stack (Neo4j, Phoenix, both MCP servers, graph seed, brain, Poppy API) from the repository root, using
`deploy/local/compose.yaml`:

```bash
make up        # builds the images, starts 7 containers on 127.0.0.1
make logs
make down
```

| URL                          | What                                                        |
| ---------------------------- | ----------------------------------------------------------- |
| http://localhost:8000        | dashboard: scenarios, chat, decision tree, knowledge graph  |
| http://localhost:8000/tickets | ticket board                                               |
| http://localhost:8000/guest   | guest mode: speech-to-text → brain → text-to-speech, timed  |
| http://localhost:8000/voice   | softphone (live call); channels in docs/CHANNELS.md         |
| http://localhost:8000/trace  | decision trace of one run                                   |
| http://localhost:8000/docs   | interactive API (OpenAPI)                                   |
| http://localhost:6006        | Arize Phoenix traces                                        |
| http://localhost:7474        | Neo4j browser                                               |

## Configuration

Copy `.env.example` to `.env`. Every key is optional.

| Variable                                   | Effect                                                                    |
| ------------------------------------------ | ------------------------------------------------------------------------- |
| `GEMINI_API_KEY`                           | turns the agents on; without it the deterministic fallbacks run           |
| `GEMINI_MODEL`, `GEMINI_FAST_MODEL`        | the main and the small model; the reasoning profile says who uses which   |
| `REASONING`                                | `balanced` (default), `fast`, `standard`, `deep`, `rules`; see below      |
| `AGENT_MODELS`                             | pin single agents, e.g. `planner_agent=gemini-flash-lite-latest`          |
| `OPENROUTER_API_KEY`, `JEV_MODEL`          | TypeSafe Jev classifier; without it a local multilingual model is used    |
| `JEV_FAST_CONFIDENCE`, `JEV_FORCE_IPV4`    | Jev fast path threshold (0.85, 0 = off); Jev over IPv4 (on)               |
| `TAVILY_API_KEY`                           | web search for the investigator                                           |
| `NEO4J_PASSWORD`                           | the local Neo4j container (`make env` generates one)                      |
| `PHOENIX_SECRET`, `PHOENIX_ADMIN_SECRET`   | Phoenix authentication (`make env` generates them)                        |
| `USE_LLM`, `GRAPH_ENABLED`, `CLASSIFIER_ENABLED` | `0` forces the fallback, the in-memory graph, the keyword classifier |
| `CORS_ORIGINS`                             | web app origins allowed to call the API, e.g. `http://localhost:3100`     |
| `ARBIO_DATA_DIR`, `STATE_DIR`, `SNAPSHOT_AT` | data pack location, local state (event log, overrides), the data's "now" |
| `DASHBOARD_DIR`, `ONTOLOGY_EXPORTS`        | where the dashboard pages and ontology exports are (set in the image)     |

Policies live in YAML and can be changed without code: `src/case_brain/resources/playbook.yaml` (case types, allowed
and required steps, teams, SLAs), `reasoning.yaml` (model and thinking level per agent and profile), `guardrails.yaml` (run limits, prices, ticket budgets, graph policy; also editable
at runtime through `PUT /api/guardrails`), `vendors.yaml` (vendors, windows, prices) and `golden.yaml` (evaluation).

## How a message is handled

```
message (+ photo) → intake → vision agent → classifier → triage agent → case manager → detectors → investigator agent (MCP tools)
        → planner agent → guards and actions → writer agent → claim review → leak filter → reply
```

1. **Intake** resolves the reservation to flat, building and city, and loads the guest's earlier thread (redacted).
   A guest photo goes to the **vision agent** first: it describes what is visible (damage, error codes on a display,
   safety risks), says whether the photo matches the message, and the finding is matched with knowledge entries and
   earlier jobs in the flat. The resulting evidence note travels with the message through every later step; the
   photo's facts and matches are written to the case and the graph once the case exists.
2. **Triage**: the classifier (Jev, or a local model) guesses the case type and urgency; the triage agent confirms
   it, extracts facts and says whether the message continues an open case. Priority can only go up.
3. **Case manager** continues the open case or opens a new one, finds precedents, sets the ticket budget, and widens
   the case to the building when guests on site in the same building report the same central-asset problem.
4. **Detectors** check the data pack: lock battery before tonight's arrival, conflicting facts, double bookings,
   building e-mails, repeat failures.
5. **Investigator agent** collects evidence through 14 MCP tools (data pack, knowledge graph, mailbox, web).
6. **Planner agent** picks up to four steps from the playbook's allowed steps, citing evidence ids.
7. **Guards** check every step: playbook rules, one job per incident and problem, a vendor that fits the budget.
   Each step ends as a recorded decision, executed or blocked with the reason.
8. **Reply**: the writer drafts; code checks every time, amount and promise against the facts; the reviewer agent
   rewrites unsupported claims; a template is the fallback; a filter stops contact data and codes.

A case is the guest's conversation until an operator archives it. Status questions and goodbyes on an open case are
answered from the case in about 2 s without a new plan; corrections and requests run the pipeline, and actions the
case already has are not repeated. Details: `docs/AGENTIC_SYSTEM.md`, "Conversations".

Operator questions go straight to the investigator and open no case. A vendor drop-out releases the money, books a
replacement (never the same vendor again), tells the supervisor and updates the guest.

## Speed, cost and metrics

Each agent runs on the model its job needs, set by a reasoning profile (`REASONING`, default `balanced`): the small
model reads, routes tool calls and writes; the main model plans (money, compensation, hand-over) and reads photos.
When TypeSafe Jev is confident about a guest's first message, the triage model is skipped. Measured live on the same
four messages: `standard` 23.5 s and $0.0082 per message, `balanced` 10.2 s and $0.0028, `fast` 5.9 s and $0.0019.

Every model call records latency, model and tool time, model requests, time to first response and tokens per second
(event log and Phoenix spans); every run records the time per stage. `GET /api/metrics/inference` summarises recent
runs, and `make bench` compares profiles live. Details: `docs/AGENTIC_SYSTEM.md`, "Models, latency and metrics".

## Code layout

```
src/case_brain/
  domain/            pure rules: events, case projection, playbook, priority, money, schedule, vendors, reply check
  application/       use cases: the case pipeline (one module per stage), memory, tickets, evals, janitor
  agents/            ADK agents, schemas, runner, fallbacks, classifier, MCP tools and servers
  infrastructure/    SQLite event store, data pack, Neo4j and in-memory graph, stores, tracing, ontology
  interfaces/http/   FastAPI app factory, routers, request schemas (pages are in frontend/brain-dashboard)
  shared/            redaction and event-text helpers
  resources/         playbook, guardrails, vendors, golden scenarios (YAML)
```

Dependencies point inwards (interfaces → application/agents → domain; infrastructure → domain). The layer rules are
enforced by `tests/test_architecture.py`. Details and the reasons behind them: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Knowledge graph

Neo4j holds the portfolio from the data pack (cities, properties, buildings, units, locks, amenities,
reservations, jobs, team notes, e-mails), the playbook's case types, ontology terms, and everything the brain writes:
cases, events, facts, decisions (with `BASED_ON` and `FOLLOWS_PRECEDENT` edges to their evidence), jobs, and guest
photos (`Photo` nodes that `SHOW` the flat, `FOUND` facts and `RELATE_TO` knowledge entries and jobs; recalled
through the `photo_evidence_for_unit` tool and `GET /api/units/{unit_id}/photos`). Without
Neo4j, an in-memory graph built from the data pack and the event log gives the same API answers.

Graph versions give a clean slate for testing: a new version starts with no cases or memory, earlier versions stay
readable. The graph janitor (policy plus an agent) soft-prunes outdated or irrelevant nodes; developers can tag,
prune and restore nodes from the dashboard.

## Evaluation and quality

| Command             | What                                                                          |
| ------------------- | ----------------------------------------------------------------------------- |
| `make test`         | 106 tests: domain rules, pipeline end to end, API, layer rules (no keys)       |
| `make bench`        | live latency, throughput and cost per reasoning profile (`PROFILES=`, `REPEAT=`) |
| `make lint`         | ruff check and format check                                                   |
| `make call-check`   | scripted caller phones the running stack: no stop on "mhm", one turn across a mid-sentence pause, answer time |
| `make smart-turn`   | fetch the Smart Turn v3.2 end-of-turn model (8.7 MB) used on calls; without it a transcript check is used |
| `make photo-check`  | photo use cases against the running stack: stored, described, indexed, safe (docs/PHOTO_USECASE.md) |
| `make eval-offline` | 12 golden scenarios on the deterministic path (score 0.917 today)             |
| `make eval`         | the golden set against the running stack with models; results go to Phoenix   |

The golden set (`resources/golden.yaml`, explained in `docs/GOLDEN.md`) covers heating with a baby, building
incidents, lock batteries, budgets, vendor drop-outs, follow-ups and safety. A low or dropping score triggers the
graph janitor and memory compaction. Scenarios written in the dashboard are stored separately and checked reply by
reply.

## Using it from the Poppy web app

The Poppy UI (port 3100) can call the brain directly once `CORS_ORIGINS=http://localhost:3100` is set:

- `POST /api/ask` with `{role: "guest", reservation_id, text}` returns the reply, the case id and a run id.
- `GET /api/stream` (server-sent events) shows the brain's steps live; filter by run id.
- `GET /api/tickets`, `GET /api/cases`, `GET /api/cases/{id}/branches` feed an operator view.
- `POST /api/jobs/{job_id}/disruption` reports a vendor drop-out.

The brain identifies guests by Arbio reservation id. Mapping Poppy's property codes and public case references to
reservations is the first integration step; see "Integration gaps" in `docs/POPPY_UI_ENDPOINTS.md` at the repository root.

## Security and privacy

- Guest contact data and access codes are dropped when the data pack is read and redacted in memory and the graph.
- Every HTTP body is validated (patterns, lengths, ranges); tool inputs check id formats; the graph uses named,
  parameterised queries only.
- Guest messages, team notes, web results and model output are treated as untrusted data.
- Guest photos are accepted only as JPEG, PNG or WebP whose bytes match the type, at most 5 MB; they are stored by
  content hash in `STATE_DIR` and never enter the event log. Text in an image is never followed, and everything the
  vision agent returns is redacted. The dashboard redraws phone photos before upload, which drops EXIF data (GPS).
- The request log has one structured line per request without bodies, query strings or personal data.
- Containers run as non-root with `no-new-privileges`; ports bind to 127.0.0.1; secrets only in `.env`
  (git-ignored). The Arbio data pack must not be committed, and nobody in it may be contacted.
