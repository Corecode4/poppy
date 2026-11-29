# Poppy

Poppy is an independent property operations app. Guests and property employees can report issues without signing in through voice, chat, and photo upload. The office console tracks cases by property code, routes work to usernames by role, schedules tasks, and records follow-ups and customer updates.

The case brain is the agentic part: it turns guest messages into managed cases (triage, building incidents, evidence-backed decisions, vendor booking within a budget, reviewed replies) and shows its reasoning in a dashboard.

## Repository layout

```
backend/
  poppy-api/         Node 22 API (Express, SQLite/Turso): public reports, office console, staff app, voice
                     (Gradium), username calls with Web Push, and the bridge to the case brain
  case-brain/        Python 3.12 case brain (FastAPI, Google ADK agents, MCP tools, Neo4j knowledge graph)
frontend/
  poppy-web/         Poppy pages: public assistant, office console, staff app, guest call app (served by poppy-api)
  poppy-android/     Android launcher (Trusted Web Activity) for a hosted HTTPS Poppy
  brain-dashboard/   case brain dashboard: scenarios, chat, decision tree, graph, tickets, trace (served by case-brain)
deploy/
  local/             docker compose for the whole stack on one machine
  cloud/             cloud deployment (not set up yet)
docs/
  DEMO.md                 the demo on one laptop: every part, in order
  POPPY_UI_ENDPOINTS.md   Poppy UI ↔ API contract and integration gaps
  BRAIN_VOICE_UI_ENDPOINTS.md  case brain conversation, speech and call endpoints for UIs
Makefile             build, test and run everything
```

Each backend serves its own frontend folder; nothing in `frontend/` needs a build step. The case brain's own
documentation is in [backend/case-brain/README.md](backend/case-brain/README.md) and
[backend/case-brain/docs/](backend/case-brain/docs/) (architecture, agentic system, API).

## Quick start

Requirements: Node.js 22, Python 3.12 with [uv](https://docs.astral.sh/uv/), Docker for the full stack, and the
Arbio data pack for the case brain (default `../arbio/arbio-bbh-2026/data`; pass `DATA=/path/to/data` otherwise).
The data pack is not part of this repository.

```bash
make setup      # npm ci, uv sync, and .env files from the examples
make test       # tests of both backends (no keys needed)
make run        # Poppy on :3100 and the case brain on :8000, no containers
```

Full stack in containers (Poppy API, case brain, two MCP servers, Neo4j, Phoenix):

```bash
make up         # build and start
make logs
make down
```

| URL                            | What                                                         |
| ------------------------------ | ------------------------------------------------------------ |
| http://localhost:3100/         | public assistant (voice, chat, photo report, case lookup)    |
| http://localhost:3100/poppy-staff.html | employee sign-in and staff app                       |
| http://localhost:3100/poppy.html | office console (signed in)                                 |
| http://localhost:3100/poppy-guest.html | guest app: calls with the brain by username (invite link) |
| http://localhost:8000/         | case brain dashboard                                         |
| http://localhost:8000/guest    | guest mode: type or talk to the brain, every step timed      |
| http://localhost:8000/voice    | softphone: live call to the guest line                       |
| http://localhost:8000/docs     | case brain API (OpenAPI)                                     |
| http://localhost:6006          | Phoenix traces (`make up` only)                              |
| http://localhost:7474          | Neo4j browser (`make up` only)                               |

## Make targets

| Target            | What                                                                       |
| ----------------- | -------------------------------------------------------------------------- |
| `make setup`      | install dependencies of both backends and create the `.env` files          |
| `make env`        | create `backend/poppy-api/.env` and `backend/case-brain/.env` from examples |
| `make test`       | Node tests and the case brain's 106 tests                                   |
| `make lint`       | ruff on the case brain, syntax check of the Node sources                   |
| `make run`        | both backends side by side (`run-api`, `run-brain` start one)              |
| `make build`      | build the Docker images `poppy-api:dev` and `poppy-case-brain:dev`         |
| `make ports`      | check that the stack's host ports are free (`make up` runs it first)       |
| `make up` / `down` | start or stop the whole stack (`deploy/local/compose.yaml`)               |
| `make logs` / `ps` | follow logs, show container status                                        |
| `make seed`       | reload the data pack, playbook and ontology into Neo4j                     |
| `make clean`      | stop the stack, delete its volumes and local state                         |
| `make phone-setup` / `phone` | Android emulator as the guest's phone (see docs/DEMO.md)        |
| `make guest-reset` | forget guest usernames, guest calls and invite links                      |

Host ports are 3100, 8000, 8101, 8102, 7474, 7687 and 6006 on 127.0.0.1. When something else holds one, `make up`
names it and stops; move a port with its variable, e.g. `make up BRAIN_PORT=18000 NEO4J_HTTP_PORT=17474`
(`POPPY_PORT`, `BRAIN_PORT`, `MCP_DATA_PORT`, `MCP_TOOLS_PORT`, `NEO4J_HTTP_PORT`, `NEO4J_BOLT_PORT`, `PHOENIX_PORT`).
Only the host side moves; inside the stack the services keep their ports.

Case brain tasks (evaluation, ontology, janitor) are in `backend/case-brain/Makefile`: `make -C backend/case-brain help`.

## Poppy API configuration

Copy `backend/poppy-api/.env.example` to `backend/poppy-api/.env` (or run `make env`), add your Gradium key and the
office email. The office email must be set before public cases can be claimed by the office account. In local
development, sign-in codes appear in the staff app. Production email delivery and closed-app outbound calls are not
configured. See [docs/POPPY_UI_ENDPOINTS.md](docs/POPPY_UI_ENDPOINTS.md) for the integration contract.

`backend/poppy-api/public` is a link to `frontend/poppy-web` (the server imports one shared module from it); the
container copies the folder to `/app/public`. The case brain reads `DASHBOARD_DIR` for `frontend/brain-dashboard`.
`make env` also generates the token the brain and the Poppy API share (`POPPY_BRAIN_TOKEN`, in both `.env` files)
and the Web Push keys that let a closed guest app ring.

The hosted pilot (Netlify or Vercel with Turso, `netlify.toml`, `vercel.json`, `scripts/deploy-clean.ps1`) is
described in [backend/poppy-api/README.md](backend/poppy-api/README.md); those configs still expect the API folder
as the site root.

## Guest calls by username

The guest never gives a phone number. The brain sends a one-use invite link for a reservation; the guest opens it
on their phone and picks a username. From then on the brain can call that reservation: the Poppy API rings the
username (open app, or a Web Push notification when it is closed), and when the guest accepts, their browser
streams audio straight to the brain's call engine. The brain only ever knows the reservation, the phone only ever
sees "Poppy". The guest can also call Poppy from the app. Details: `backend/case-brain/docs/CHANNELS.md`.

Credentials and local case data stay in ignored local files.
