# Case brain demo

Architecture, workflow, tech stack and done/open tasks: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).
HTTP API for web apps (every route, the event stream, data models, settings): [`docs/API.md`](docs/API.md).

An event-sourced case brain for the Arbio track. A guest message or an operator question runs through a pipeline
in which every step is an event. Agents propose, code decides. The UI shows the route between components and
agents, how the case changes after each event, and what the run touched in the knowledge graph.

```
guest message ─► resolver ─► fast classifier ─► triage_agent ─► case manager ─► detectors
                                                                (open, link,     (lock battery, double booking,
                                                                 widen scope)     amenity conflict, ops mailbox,
                                                                                  repeat failure)
           ─► investigator_agent ──MCP──► data server (pack + Neo4j)  /  tools server (Tavily)
           ─► planner_agent (allowed playbook steps only) ─► guards ─► actions (jobs, notices)
           ─► writer_agent ─► leak filter ─► reply
operator question ─► classifier ─► investigator_agent (MCP) ─► answer
```

| Part                            | Technology                                                                                                                                                     | Where                                    |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Event store and case projection | SQLite append-only log, pure `apply()` fold                                                                                                                    | `spare_key/events.py`                    |
| Knowledge graph                 | Neo4j: Arbio entities (L1), playbook and ontology terms (L2), cases, events and facts with provenance (L3)                                                     | `spare_key/graph.py`                     |
| Ontology                        | Model YAML in the NVIDIA auto-ontology format, loaded into Neo4j as `Term` / `Table` nodes                                                                     | `spare_key/ontology/`                    |
| Agents                          | Google ADK `LlmAgent` on Gemini: triage, investigator, planner, writer                                                                                         | `spare_key/agents.py`                    |
| Tools                           | Two FastMCP servers over streamable HTTP, used by ADK through `McpToolset`                                                                                     | `spare_key/mcp_servers.py`               |
| Web search                      | Tavily, exposed as the MCP tool `web_search` (results marked untrusted)                                                                                        | `spare_key/tools_impl.py`                |
| Fast typed decisions            | TypeSafe Jev 1.13 via the OpenRouter Decisions API (case type + urgency as typed choices), falling back to a multilingual MiniLM (fastembed, CPU) and keywords | `spare_key/classifier.py`                |
| Playbook and guards             | YAML from `HOW_WE_WORK.md`; deterministic guards for allowed steps, money, night and duplicate jobs                                                            | `spare_key/playbook.yaml`, `playbook.py` |
| Tracing                         | Arize Phoenix (OpenTelemetry + OpenInference ADK instrumentation, plus one span per pipeline stage)                                                            | `spare_key/tracing.py`                   |

## Run it

The Arbio data pack is mounted read-only and never copied into the repo. By default it is expected at
`../../arbio-bbh-2026/data`; otherwise pass `DATA=/path/to/data`.

```bash
cd brain
make env      # creates .env with random NEO4J_PASSWORD and Phoenix secrets
# put GEMINI_API_KEY, OPENROUTER_API_KEY (Jev) and TAVILY_API_KEY into .env (all optional, see below)
make up       # builds the image and starts neo4j, phoenix, seed, mcp-data, mcp-tools, brain
```

| URL                                  | What                                                                              |
| ------------------------------------ | --------------------------------------------------------------------------------- |
| http://localhost:8000                | UI: golden scenarios, decision branches with checked evidence, 2D/3D/All graph    |
| http://localhost:8000/trace          | Decision trace: handoffs between agents, token cost meter, guardrails             |
| http://localhost:8000/tickets        | Ticket board: SLA, budget, vendors, drop-outs, golden eval, graph janitor         |
| http://localhost:6006                | Phoenix traces (first login `admin@localhost` / `admin`, then set a new password) |
| http://localhost:7474                | Neo4j browser (user `neo4j`, password in `.env`)                                  |
| http://localhost:8101/mcp, :8102/mcp | MCP servers (connect any MCP client)                                              |

Other targets: `make logs`, `make seed`, `make reset` (delete cases and events), `make test`, `make lint`,
`make dev` (local API with reload), `make down`, `make clean`.

Without `GEMINI_API_KEY` (or with `USE_LLM=0`) every agent step uses its deterministic fallback: the same tool calls
as fixed steps, the playbook's default order and reply templates. The demo then runs offline, and the UI header shows
"LLM off". Without `TAVILY_API_KEY` the `web_search` tool reports that it is unavailable.

## Try it

0. On the main page, pick a golden scenario card (G01 to G12) and press "Run scenario". The chat shows the guest
   message, what the brain is doing while it works, the case and job notes, the reply with its review badge, and the
   golden checks (✔/✖). Tick "run on a fresh graph version" to test without earlier cases or memory, then click one
   of the suggested follow-ups under the chat; each reply is checked for staying on the case and being grounded.
   "New scenario" writes a new interaction (guest, messages, vendor drop-outs, follow-ups); run it in the chat or
   save it under "Your scenarios". `make eval` with a fresh version:
   `curl -X POST localhost:8000/api/eval/run -H 'Content-Type: application/json' -d '{"fresh": true}'`.
1. Guest message as Sarah (`[S04] Sarah · Lindenhof Balcony 21`): "The shower is cold, no hot water since this
   morning." This opens a case and creates one job for property management. The detectors find the forwarded
   front-building heating email.
2. Guest message as Daniel (`[S02] Daniel · Lindenhof Studio 11`): "No hot water in the shower, it is cold." Same
   building, same category, inside the 90-minute window, so both cases widen from unit to building scope. The
   guards block a second job. The lock detector reports `Lindenhof 11` at 9% battery with Daniel arriving tonight.
3. Click `scope.widened` in the event list to highlight the building in the graph. Drag the decision-evolution slider
   to see the case after each event. Open Phoenix to see the same run as a trace.
4. Operator question: "Is the washing machine in Kanalblick Loft working? Compare the unit data with the knowledge
   entries."
5. Click `Morning check` before any message. The ops engine reads the whole pack at Sat 10:00 and opens 17 cases with
   62 jobs, each assigned to a person who works at that hour: the 9% lock before Daniel's arrival (Sophie, on call),
   the Kanalblick 1.2 double booking with a free flat in the same building, the unread front-building e-mail, the
   outdated router note, Owen's promise from two weeks ago, and more. Codes never reach the UI.

`make eval` replays the 14 situations with and without the morning check and prints the KPIs, then the stress
scenarios (staff sick, cold weekend, five times the flats) with the bill per scenario. Every cost assumption and its
basis is in `spare_key/ops/assumptions.py`.

## Ontology with NVIDIA auto-ontology

[auto-ontology](https://github.com/NVIDIA/auto-ontology) builds an ontology from a database catalog with models
(Postgres + pgvector + model endpoints, by default NVIDIA's). It ships a SQLite connector, so the pipeline is:

1. `make ontology-sqlite` writes `ontology/arbio.sqlite`: the pack normalised into 13 tables with declared keys,
   without guest contact data or access codes.
2. Run auto-ontology against it (their Docker Compose quickstart, with `CONNECTION_STRINGS=sqlite:////path/arbio.sqlite`
   mounted into the ingestion service). Turn on semantic compilation, review and certify the terms.
3. Export the model YAML (`POST /model/export`, format `auto_ontology`) and save it in `ontology/exports/`.
4. `make seed` loads the newest export into Neo4j (`Term`, `Table`, `REPRESENTS`, `RELATES_TO`, `INSTANCE_OF`). The
   investigator reaches it through the MCP tool `ontology_lookup`.

Until an export exists, `make seed` compiles a bootstrap model in the same format from the SQLite catalog: one term
per table, foreign keys as joins, reviewed descriptions and four SQL attributes. It validates against auto-ontology's
`AutoOntologyModelDocument` schema (13 terms, 11 joins, 11 foreign keys).

## Security notes

- The data layer drops guest e-mails, phone numbers and access codes before anything reaches an agent, a tool, the UI
  or a trace.
- Tool inputs are validated (id formats), and the graph runs only named, parameterised Cypher. Models never write
  queries.
- The planner can only choose steps the playbook allows for the case type. Money, relocation and night-team steps
  need a human. A building incident gets one job.
- Replies pass a leak filter (e-mail, phone, code patterns) and fall back to a template on a hit.
- All ports bind to 127.0.0.1. Containers run as non-root with `no-new-privileges`; the MCP servers use read-only
  filesystems.
- Phoenix traces contain message text. They are for local development only and live in tmpfs.

## Tests

`make test` runs 35 tests without keys or containers: the hierarchy, guest-safe views, guards, the classifier, the
detectors (9% lock, washing machine conflict, Kanalblick 1.2 double booking), the projection, and end-to-end API
flows (two guests → one building incident with one job, input validation, operator questions).

## Quality loop

- `make eval`: golden scenarios (`spare_key/golden.yaml`, best answers in `docs/GOLDEN.md`) against the running
  stack; results in Phoenix (dataset `spare-key-golden`, one experiment per run). A low score runs the graph janitor
  and memory compaction. `make eval-offline` runs the same set without keys or containers.
- `make janitor` (`JANITOR_DRY=true` to preview): the graph janitor agent soft-prunes outdated or irrelevant
  branches; it also runs every 30 minutes (`guardrails.yaml`, `janitor.interval_minutes`).
- Vendor drop-out: `POST /api/jobs/{job_id}/disruption` with `kind` `sick`, `cancelled`, `no_show` or `delayed`.
- Ticket budget: `budget_eur` on `/api/ask`, or `POST /api/cases/{id}/budget`.

## Guest photos and image extraction

A guest can attach a photo of the damage (`photo: {mime, data_b64}` on `POST /api/ask`, or "Attach a photo" in the
custom message form; on a phone it opens the camera). The browser redraws it at most 1600 px as JPEG, which also drops
EXIF data such as GPS.

- `photos.py` accepts JPEG, PNG or WebP up to 5 MB only when the bytes match the declared type, stores the file under
  `STATE_DIR/photos/` and puts only its id, type, size and hash in the event log.
- `vision.py` sends the photo and the message to Gemini and gets a typed finding: description, objects, damage (kind,
  severity, where), visible text such as error codes, safety risk, whether it matches the message, a case type and
  facts. Text in an image is treated as untrusted; codes, phone numbers and e-mail addresses are written as `[hidden]`
  by the model and redacted again in code.
- The finding is read before the classifier, so a message like "look at this" still gets the right case type and
  priority. Once the case exists, the photo is attached (`photo.attached`), its facts are recorded with source
  `photo:<id>`, a photo that contradicts the message raises `conflict.detected`, and knowledge entries and earlier
  jobs in the same flat that mention the same object or error code are linked (`photo.matched`).
- Graph: `Photo` nodes with `HAS_PHOTO` (case), `SHOWS` (unit), `FOUND` (facts) and `RELATES_TO` (knowledge, jobs),
  in Neo4j and in the in-memory graph.
- Image extraction on its own: `POST /api/photos/extract` with `{photo, text?, reservation_id?}` returns the finding,
  the related knowledge and jobs, the note the agents read, and the usage. It writes no events.
  `GET /api/photos/{id}` serves a stored photo.

## Stress lab

`/stress` runs complex scenarios (`spare_key/stress.yaml`) against reasoning techniques (`spare_key/techniques.py`:
rules only, fast, standard, deep thinking, vote of 3) on separate event stores, so the live board and graph never
change. Guests and technicians are scripted or played by an LLM that only knows the persona's facts
(`spare_key/simulate.py`); an LLM judge scores each conversation on understanding, action, safety, honesty,
communication and asking (1-5). Each cell shows checks passed, the judge's grade, cost and time; a cell opens the
conversation, the decisions and the route of events. A batch stops at its cost cap. API: `/api/stress/catalog`,
`run`, `stop`, `status`, `batches`.
