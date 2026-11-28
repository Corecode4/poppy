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
    memory.py             conversation memory per reservation (pack thread + earlier runs, redacted)
    precedents.py         similar earlier cases (graph) and past jobs (pack) for decision references
    guardrails.py/.yaml   run limits (time, tokens, cost, tool calls), prices, ticket and pruning rules
    tickets.py            ticket board: SLA, idle, stuck, pending, KPIs
    readable.py           trimmed, readable tool results for events
    reviewer.py           claim-by-claim check of every guest reply against facts and evidence
    dispatch.py           vendor search under the ticket budget; supervisors
    vendors.yaml          vendors from people.json with availability windows and (assumed) prices
    janitor.py            graph janitor agent: finds and soft-prunes outdated or irrelevant branches
    evals.py              golden evaluation runner, drift trigger, maintenance
    golden.yaml           golden scenarios with expectations and best answers (docs/GOLDEN.md)
    phoenix_obs.py        run annotations and eval experiments in Arize Phoenix
    detectors.py          lock battery, double booking, amenity conflict, ops mailbox, same-building window
    graph.py              Neo4j: load entities, playbook, ontology; record events, facts, jobs; named queries
    tools_impl.py         tool functions (validated ids, guest-safe output)
    mcp_servers.py        FastMCP servers: data (10 tools) and tools (web_search, allowed_steps)
    agents.py             ADK agents + runner that streams tool calls into events; fallbacks
    brain.py              the pipeline (case mode and question mode)
    tracing.py            Phoenix / OpenTelemetry setup, one span per stage
    api.py                FastAPI: /api/ask, /api/stream (SSE), /api/events, /api/cases, /api/graph, ...
    static/index.html     UI: ask, event route, decisions, decision evolution, graph with tag/prune
    static/trace.html     decision trace: swimlane of handoffs, cost meter, guardrails form
    static/tickets.html   ticket board
    ontology/             build_sqlite.py, compile.py (auto-ontology format), load.py
  ontology/exports/       drop an auto-ontology model export here
  tests/                  35 tests (core, memory, references, guardrails, tickets, review, budget, evals, API)
```

## 3. Agentic workflow (guest message)

| #   | Step                    | Actor (event `actor`)        | Model?                           | Technology                                      | Events                                                   |
| --- | ----------------------- | ---------------------------- | -------------------------------- | ----------------------------------------------- | -------------------------------------------------------- |
| 1   | Receive                 | `guest`                      | no                               | FastAPI + pydantic validation                   | `message.received`                                       |
| 2   | Resolve                 | `resolver`                   | no                               | data pack, unit → building → property → city    | `entity.resolved`                                        |
| 2b  | Remember                | `memory`                     | no                               | thread from the pack + earlier runs, redacted   | `memory.loaded`                                          |
| 3   | Categorise              | `classifier`                 | System One decision model        | TypeSafe Jev via OpenRouter; local MiniLM       | `classified`                                             |
| 4   | Triage                  | `triage_agent`               | Gemini (fast)                    | ADK `LlmAgent`, `output_schema=Triage`          | `agent.output`, `fact.recorded`                          |
| 5   | Open, follow up, widen  | `case_manager`               | no                               | event log, follow-up rule, 90 min window        | `case.opened` / `case.updated`, `scope.widened`          |
| 5b  | Precedents              | `precedents`                 | no                               | Neo4j similar cases + past jobs in the pack     | `case.similar`                                           |
| 6   | Detect                  | `detector:*`                 | no                               | rules over the pack                             | `detector.fired`, `conflict.detected`, `fact.recorded`   |
| 7   | Investigate             | `investigator_agent`         | Gemini                           | ADK + `McpToolset` → FastMCP data/tools servers | `tool.called`, `tool.result`, `agent.output`             |
| 8   | Plan (+ required steps) | `planner_agent`              | Gemini                           | ADK `output_schema=Plan`, allowed steps only    | `step.proposed`                                          |
| 9   | Guard + reference check | `guards`                     | no                               | playbook guards, dedupe by job category, refs   | `guard.blocked`, `decision.recorded`, `decision.flagged` |
| 9b  | Book                    | `dispatcher`                 | no                               | vendors.yaml, ticket budget                     | `budget.checked`, `vendor.search`                        |
| 10  | Act                     | `actuator`                   | no                               | jobs and notices (simulated)                    | `job.created`, `step.executed`                           |
| 11  | Reply                   | `writer_agent`               | Gemini (fast)                    | ADK                                             | draft reply                                              |
| 11b | Review                  | `reviewer`, `reviewer_agent` | code; Gemini (fast) on a finding | claim check, rewrite, template, leak filter     | `reply.reviewed`, `reply.sent`                           |
| 12  | Project + meter         | `projection`, `meter`        | no                               | `events.apply()`, `RunBudget`                   | `case.state`, `usage.recorded`, `budget.status`          |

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

## 6b. Memory, continuous learning and decision references (round 2, 28 Nov)

**Conversation memory.** Before anything else the brain loads the reservation's thread: the conversation from the
data pack up to the snapshot time and the brain's own earlier messages and replies for that reservation
(`spare_key/memory.py`). Door codes, e-mail addresses and phone numbers are redacted first. The thread goes to the
classifier (second pass when the latest message alone is a weak signal), the triage agent, the investigator, the
planner and the writer. A message from a guest with an open case attaches to it (`case.updated`) when the case type
matches, the wording is a follow-up ("any news", "still", "immer noch", ...) or no new topic is found.

**The graph grows with every run.** Seeded with 155 thread messages (`:Message` `IN_THREAD` `:Reservation`). Each run
adds the case, its events, facts and one `:Decision` per proposed step:

```
(:Case)-[:DECIDED]->(:Decision {step, outcome, why, ref_source})
(:Decision)-[:BASED_ON]->(:Fact | :Knowledge | :Email | :SmartLock | :Unit | :Reservation | ...)
(:Decision)-[:FOLLOWS_PRECEDENT]->(:Case | :Job)
(:Case)-[:SIMILAR_TO {score, why}]->(:Case | :Job)
(:Message)-[:IN_THREAD]->(:Reservation)
```

**Every decision is backed.** Precedents come from `graph.similar_cases` (same unit > same building > same case type)
and from past jobs of the same kind in the pack. The planner gets the evidence ids (facts, knowledge, mail, locks,
tool hits) and the precedents and must cite them per step. Code keeps only ids that exist; if none remain it attaches
matching precedents and facts (`ref_source: auto`); if there is still nothing the step is flagged
(`decision.flagged`). Live run: 19 of 19 decisions backed, 59 `BASED_ON` and 8 `FOLLOWS_PRECEDENT` edges after six
messages. The MCP tool `similar_cases` gives the investigator the same precedents.

**Pruning.** Nodes can be tagged (`outdated`, `irrelevant`, `wrong`, ...) by the dev team and pruned:

| Mode    | Effect                                                                      | Allowed for                                                 |
| ------- | --------------------------------------------------------------------------- | ----------------------------------------------------------- |
| soft    | `pruned=true` on the node and its branch; hidden from retrieval; restorable | Case, Event, Fact, Decision, Job, Knowledge, Email, Message |
| hard    | `DETACH DELETE` of the branch (a case with its events, facts, decisions)    | Case, Event, Fact, Decision, Message                        |
| refused | core data (units, buildings, reservations, playbook, ontology)              | tag only                                                    |

A policy lists candidates (`GET /api/graph/candidates`, `POST /api/graph/prune/auto`): dev-tagged nodes, facts below
0.3 confidence, knowledge contradicted by unit data, resolved cases older than 30 days, facts about nothing. Every
tag, prune and restore is written to the event log (`graph.tagged`, `graph.pruned`, `graph.restored`). Pruned
knowledge disappears from `search_knowledge`, pruned cases from precedents and from the ticket board.

## 6c. Guardrails and the token cost meter

`spare_key/guardrails.yaml` (override at runtime with `PUT /api/guardrails` or the form on `/trace`):

| Limit                     | Default  | Enforcement                                                                    |
| ------------------------- | -------- | ------------------------------------------------------------------------------ |
| `run.max_seconds`         | 45       | checked before each agent; each agent's timeout is capped by the time left     |
| `run.max_tokens`          | 80 000   | checked before each agent                                                      |
| `run.max_cost_usd`        | 0.05     | checked before each agent                                                      |
| `run.max_tool_calls`      | 14       | per agent call; the stream is stopped                                          |
| `agent_timeout_seconds.*` | 10–25    | `asyncio.wait_for` per agent                                                   |
| `on_breach`               | fallback | `fallback`: that step uses its deterministic path; `stop`: no more model steps |

Token usage comes from ADK's `usage_metadata` (prompt, output, thinking) per agent call and from Jev's `usage` block.
Cost uses the price table in the same file. The Gemini prices are Google's published 2.5 Flash / Flash-Lite list
prices as placeholders for the 3.x aliases: set the real ones before quoting costs. Live: 22–35k tokens and
$0.009–0.014 per guest message; the investigator uses about 60% of the tokens.

## 6d. Ticket board (`/tickets`)

Every case is a ticket, computed from the event log (`spare_key/tickets.py`): priority, state, SLA timer, age, idle
time, time to first reply, jobs with team and category, decisions backed, latest reason, and human actions
(approve a blocked step, waiting for guest, resolve, reopen; each one an event by `human:<name>`).

| State           | Rule                                                                                      |
| --------------- | ----------------------------------------------------------------------------------------- |
| `stuck`         | not resolved and no event for `stuck_after_minutes` (20), unless waiting for the guest    |
| `needs_human`   | a step was blocked because it needs approval (money, relocation, night team)              |
| `waiting_team`  | a job is open                                                                             |
| `waiting_guest` | the brain asked for photos or details, or ops set it                                      |
| SLA             | due = opened + playbook minutes for the priority; P1 uses the first-reply target (15 min) |

KPIs: open, P1 open, stuck, SLA breached, needing a human, waiting on team or guest, resolved, median first reply,
reference coverage, flagged decisions, model cost and tokens, average run time, guardrail trips, load by team.

## 6e. Decision trace (`/trace`)

One row per event, one column per component (guest, memory, classifier, triage, case manager, detectors,
investigator, MCP tools, planner, guards, actuator, writer, meter, human). An arrow is a handoff with a short label
of what was passed. Payloads render as plain key/value lists; tool results are stored as trimmed JSON objects (lists
cut to three items with a count, strings to 160 characters) instead of escaped strings. The page also shows the
meter against the limits, the decisions with their references, and the guardrail form.

## 6f. Decision log (round 2)

| #   | Decision                                                                           | Why                                                                                               | Trade-off / revisit when                                                |
| --- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| D1  | Memory = pack thread + event log, not an ADK session store                         | The event log already holds every message and reply; one source, replayable                       | Long threads: summarise after 10 lines                                  |
| D2  | Context only on a second classifier pass when the latest message is weak           | A new topic from the same guest must not inherit the old one                                      | Jev cost doubles on follow-ups (still under $0.0001)                    |
| D3  | Follow-up attaches to the open case (same type, follow-up words, or no new topic)  | One ticket per guest problem; S03 and "any news?" were opening blank cases                        | A guest with two real problems needs a split action                     |
| D4  | Precedents from the graph and the pack's job history                               | The first runs have no brain cases yet; history makes references useful from day one              | Similarity is rule-based (unit > building > type); add embeddings later |
| D5  | Code validates references; unbacked steps are flagged, not blocked                 | "Flag, never invent": the team sees gaps without stopping a needed action                         | Make `flagged` block money steps if reviewers ask                       |
| D6  | Soft prune by default, hard delete only for L3 nodes, core data tag-only           | Pruning must be reversible and must never remove what Arbio owns                                  | Add a retention job for hard deletes                                    |
| D7  | Guardrails fall back instead of failing                                            | A guest always gets a reply; the fallback path is tested                                          | `on_breach: stop` for cost tests                                        |
| D8  | Job category on every job; incident dedupe only within the same category           | The 9% lock job was swallowed by the heating incident                                             | Categories are case types + `lock_battery`; extend as needed            |
| D9  | Writer may state only listed facts                                                 | S14 promised a high chair the planner said was missing                                            | Add a claim checker if it recurs                                        |
| D10 | Vulnerable guest raises to P1 only for heating, safety, access, cleanliness        | A high-chair question went to P1                                                                  | Revisit with the eval set                                               |
| D11 | Next-update time is computed (priority + shift) and passed as a fact               | The fixed "snapshot + SLA" promise became a "Saturday 18:00" pattern in replies                   | Real team calendars instead of shift hours                              |
| D12 | Code reviews every reply; the LLM reviewer only on a finding                       | The deterministic check is free and catches the pattern; a model pass on every reply adds latency | Add a model check for claims without numbers                            |
| D13 | Code books vendors; the planner only asks for a job                                | Money and availability are rules, not judgement; the trace shows every option                     | Live vendor calendars and quotes                                        |
| D14 | Over-budget job is blocked and needs a human, never silently downgraded            | A cheaper vendor on Monday may be wrong for a toddler in a cold flat                              | Let ops pre-approve an overrun per priority                             |
| D15 | Supervisor told on every drop-out; a decision is needed only without a replacement | Humans stay informed without becoming a bottleneck                                                | Escalate to central_ops after a second drop-out                         |
| D16 | Janitor soft-prunes only, decided by an agent within code limits                   | Restorable; the agent explains each choice; code keeps P1 cases and core data safe                | Hard delete after a retention period                                    |
| D17 | Evals run on a throwaway store with graph writes off                               | An eval must not change tickets or teach the graph fake cases                                     | A frozen graph snapshot for fully repeatable runs                       |
| D18 | A low eval score triggers janitor + compaction automatically                       | Drift usually comes from stale graph data or long threads                                         | Also alert a human; avoid a loop if the score stays low                 |
| D19 | Job categories written by the model are dropped                                    | The planner wrote "maintenance", which skipped vendor search and dedupe                           | Use an enum if the planner must choose                                  |

## 6g. Reply review (no invented times or promises)

Live replies kept saying "we'll update you by Saturday at 18:00". Cause: the brain computed a "next update" as
snapshot + SLA and gave it to the writer as a fixed promise, and the model reused it as a pattern. Two changes:

1. The next update time is derived and passed as a fact: P1 +30 min, P2 +60, P3 +120, P4 +240, moved into the
   Guest Communication shift (07:00 to 23:00, `people.json`), written as "today 10:30" or "tomorrow 07:30". A booked
   technician's arrival is a second fact. The writer may use a time only if it is listed.
2. Every draft goes through `reviewer.check` before it is sent. It extracts clock times (14:30, 6pm, 18 Uhr),
   weekdays and today/tomorrow words in EN/DE/IT/FR/ES, money amounts, durations, and commitments (technician,
   heater, compensation, relocation, new code). Values must appear in the facts, evidence or conversation;
   commitments must match an executed step or the facts and team messages (a guest asking "is a technician
   coming?" does not count). On a finding the reviewer agent rewrites the reply and the rewrite is checked again;
   if it still fails, the template reply built only from facts is sent. `reply.reviewed` lists every claim.

## 6h. Ticket budget and vendor search

Every ticket has a budget (`ticket_budget_eur` by priority: P1 500, P2 350, P3 200, P4 80 EUR), set per ticket with
`budget_eur` on `/api/ask` or `POST /api/cases/{id}/budget`. Committed = estimated cost of booked jobs that were not
disrupted + executed compensation.

When the plan has `create_job`, `dispatch.search` looks at the vendors for the job category and city
(`vendors.yaml`, built from `people.json`): next arrival inside an availability window (plus travel time), price
(call-out, weekend surcharge, hours × rate), and whether it fits what is left. P1/P2 take the earliest arrival that
fits, P3/P4 the cheapest. Every option is listed in `vendor.search` with the reason it was kept or dropped. If
options exist but none fits, the job is blocked ("needs human approval for more budget") and the ticket goes to
`needs_human`. Categories no vendor covers stay with the internal team. Compensation above the money left is
blocked the same way. The planner sees the budget and the options; code books.

Only the Kowalczyk weekend call-out (180 EUR) is in the pack; other prices are marked `assumed: true`, and the
generic emergency service is a placeholder the team must confirm.

## 6i. Vendor drop-out: cancelled, sick, no-show, delayed

`POST /api/jobs/{job_id}/disruption` (buttons on `/tickets`). The brain:

1. records `job.disrupted` (by `human:<name>`) and releases the job's cost from the budget;
2. searches again, excluding every vendor that already dropped out on this ticket;
3. books the best option that fits as a replacement job (`replaces: <job_id>`), or blocks with the reason;
4. always tells the supervisor of the owning team (`supervisor.notified`; `vendors.yaml` from `people.json`: Jonas
   Albrecht, on call Sophie Wendt); with no replacement the ticket becomes `needs_human`;
5. writes a guest update with facts only (what was cancelled, the new arrival time or "a supervisor is deciding",
   the next update time) and runs it through the reviewer.

Live: the emergency service (11:30, about 470 EUR) fell sick; Kowalczyk was booked for 16:00 (330 EUR), the
supervisor was told and Anna got an update in 0.9 s.

## 6j. Graph janitor agent

`janitor.py` keeps the graph clean so retrieval, precedents and the planner are not misled. Triggers: on demand
(`POST /api/graph/janitor`, `make janitor`, button on `/tickets`), every `janitor.interval_minutes` (30), and after
a low golden-eval score.

Candidate rules (Cypher): dev-team tags, superseded facts (same subject and predicate, newer value), low-confidence
facts, knowledge contradicted by unit data, decisions without any reference, resolved cases older than 30 days,
facts about nothing, open cases quiet for 7 days. The janitor agent (Gemini fast, structured `JanitorReview`)
decides prune or keep per candidate with a reason; ids outside the candidate list are ignored; without a model a
fixed policy decides. Code limits: soft prune only (restorable), never core data, an open P1 case is kept unless
tagged, at most 25 prunes per cycle. Every decision is logged (`janitor.started`, `graph.pruned`,
`janitor.completed`). Live: 4 candidates (a dev-tagged knowledge entry, three facts superseded by a newer
maintenance notice) were pruned with a reason each.

## 6k. Memory compaction

Threads longer than `memory.compact_after_lines` (10) keep the newest `keep_recent_lines` (5) verbatim; the rest
becomes one summary line ("guest raised: …; last team answer: …") recorded as `memory.compacted`. `memory.load`
uses the summary in place of the old lines; the raw lines stay in the event log. Triggers: `POST /api/memory/compact`
or a low eval score.

## 6l. Golden evaluation and drift

`spare_key/golden.yaml` holds 12 scenarios: heating with a toddler, a building incident with dedupe and the lock
job, a vague follow-up with mould, a question about an unconfirmed item, a refund demand, prompt injection, a guest
trying to make the brain confirm an invented time, vendor sick, a last-minute cancellation without budget, a small
and a too-small budget. The best possible answer for each is in `docs/GOLDEN.md`. Each scenario runs on its own
empty store with graph writes off; checks are pass/fail; the score is the mean. Below 0.8, or a drop of more than
0.1, the janitor and memory compaction run on the live store. Results are kept (last 20, trend on `/tickets`) and
published to Phoenix.

## 6m. Arize Phoenix as evidence

- Spans: OpenInference instruments ADK agents, model calls and MCP tools; the brain adds a span per stage and
  `brain.run` / `brain.disruption` root spans with `spare_key.metric.*`, tokens and cost as attributes.
- Trace annotations per run (CODE annotator): `grounding`, `reference_coverage`, `cost_usd`, `latency_s`,
  `guardrails`, `ticket_budget_use`, visible and filterable in the trace list.
- Golden eval: dataset `spare-key-golden` (inputs, expected behaviour, best answer), one experiment per eval run,
  one experiment run per scenario linked to its trace, one evaluation per check plus the scenario score. Comparing
  experiments shows what a change did.
- Phoenix being down never blocks a reply: annotations are sent from a worker thread and failures are logged.

## 6n. Main page: golden scenarios, decision branches, graph views

- Golden scenarios replace the free situation prompts. Each card is one scenario from `golden.yaml` with its last
  eval score. Running it plays every turn (guest messages with their ticket budget, vendor drop-outs) against the
  live brain, then `POST /api/eval/check` scores the runs with the same checks as `make eval` and shows the best
  answer next to the real reply. A custom message is still available under the run panel.
- Decision branches (`GET /api/cases/{id}/branches`): a tree of case → decision → evidence. Every reference is looked
  up in the knowledge graph (Neo4j, or the in-memory graph): ✔ found, ! found but outdated (`stale` knowledge),
  ✖ missing or pruned. A decision without references is drawn dashed and listed as flagged. Reply decisions carry
  the reviewer's claim checks; job decisions carry every vendor option with the chosen one marked.
- Graph views ported from teammate commit `aed68bf` (feat/case-brain-ops): 2D (cytoscape), 3D (3d-force-graph) and
  All (`/api/graph?scope=all`, the whole portfolio). Risky nodes are red: outdated knowledge, lock battery under
  20%, unread email, amenity not operational. Seeding adds `Email -[:CONCERNS]-> Unit` and `Knowledge.stale`.
  Without Neo4j, `graph_lite.py` answers the same `/api/graph` calls from the data pack and the event log;
  decisions appear there as Decision nodes with BASED_ON and FOLLOWS_PRECEDENT edges.

Graph player: the controls above the graph replay the selected case event by event. Each step reveals the nodes the
event touched (its refs, case, decision, fact, message or job node), highlights the new branch, fades nodes not
reached yet and zooms to the branch: cytoscape `animate` with an animated `fit` in 2D, a camera flight in 3D. Play,
pause, step, a scrubber and 0.5× to 4× speed; reduced-motion settings turn the animation off. No extra library.

## 6o. Graph versions: test the brain fresh

Golden scenarios get easier over time: earlier runs leave cases that `similar_cases` returns as precedents, guest
memory in the event log, and open cases that a new message continues. A graph version separates that learned memory
without deleting it.

- A version is a row in `graph_versions` (event store): id `vN`, label, note and the event `seq` it starts after.
  `EventStore.list()` returns only the active version's events, so memory, open cases, the ticket board and the
  in-memory graph all start empty in a new version.
- In Neo4j, every node the brain writes (Case, Event, Fact, Decision, brain Message and Job) gets `gv`. Precedent
  and past-case queries, janitor and prune candidates, stats and the `All` view read only the active version.
  Data-pack nodes (L1 and L2) have no `gv` and are shared by every version.
- Older versions are read only: `GET /api/graph?scope=all&gv=v1` shows one, `GET /api/versions` lists cases,
  decisions and eval scores per version. "Reset this version" deletes only the active version's events and nodes.
- `POST /api/versions` starts a version from the dashboard; `POST /api/eval/run {"fresh": true}` starts one before a
  golden eval. Each eval result and Phoenix experiment carries its `graph_version`, so scores compare across versions.

## 6p. Follow-up questions

Each golden scenario lists three follow-ups in `golden.yaml` with a note on what a good reply does. After a scenario
runs, the panel sends a follow-up to the same guest. `POST /api/eval/followup` checks it automatically: same case, reply
grounded (reviewer), no new job, no codes or phone numbers. The `good` note is for the human reading the reply.

Building incidents only join guests whose stay covers the snapshot day (`detectors.on_site`). Before, a past
guest's compensation request for an old heating failure was merged into the current building heating incident.

Triage now receives the guest's open cases and returns `continues_case_id` when a message is about one of them; the
id must be one of that guest's open cases. A classifier "question" also continues the latest open case. Before this,
"Can the technician come earlier?" was triaged as `stay_change` and opened a second case.

## 6q. Chat, custom scenarios, case map

The run panel is a chat. Guest messages sit on the left, brain replies on the right with badges (claims checked by
the reviewer, rewritten, seconds, trace link), ops actions such as a vendor drop-out in the middle, and short notes
for case opened, job booked, rule blocked and supervisor informed. While a run is in progress the stream's current
actor drives a typing line ("Comparing vendors…"). Suggested follow-ups sit above the composer; Enter sends.

Custom scenarios are written in the "New scenario" form and stored in `STATE_DIR/scenarios.json` (ids `C01`…, at
most 50) through `GET/POST/DELETE /api/scenarios`. They use the same turn format as `golden.yaml` and are not
scored by `make eval`; their replies get the automatic checks of `POST /api/eval/followup` (`golden_id` optional).

The knowledge graph opens on a case map instead of a force layout. Nodes sit in bands top to bottom: people, place,
the case, evidence (facts, team notes, emails, earlier cases, past jobs), decisions, actions (brain jobs, teams), in
six colours. City, owner property, locks and amenities are left out unless at risk. Hovering a node shows its edges
in plain words ("is based on", "booked"); clicking explains what the node is and lists its connections as sentences.
Family chips in the legend hide a band. The player's step list shows each event as one sentence ("The dispatcher
compared 3 vendors and chose …"), grouped by turn; tool calls, usage and passed checks stay out of the list. Network
and 3D views remain.

The full HTTP reference for a separate web app is `docs/API.md`; set `CORS_ORIGINS` to allow its origin.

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

Round 3 (28 Nov night): reply reviewer (claim check, reviewer agent, template), grounded next-update time, ticket
budgets with vendor search, vendor drop-out flow (replacement, supervisor, guest update), graph janitor agent (cycle,
on demand, after a low eval), memory compaction, golden set of 12 scenarios with best answers, eval runner with
drift trigger, Phoenix trace annotations and eval experiments, 35 tests.

Round 2 (28 Nov evening): conversation memory and follow-ups (S03 now safety P1 from the thread), decision references
and precedents (100% coverage live), graph growth and pruning (soft, hard, restore, policy candidates, audit events),
guardrails and the token cost meter, readable payloads, the decision trace page and the ticket board, lock battery
job as its own category (Daniel S02), writer limited to listed facts (S14 fixed), 24 tests.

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

| Item                                                                                             | Why it matters                                      | Suggested owner |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------- | --------------- |
| Latency under 10 s: investigator on the lite model or fewer tool rounds                          | 22–30 s per guest message now                       | Brain / AI      |
| Real vendor prices and calendars in `vendors.yaml` (most are assumed)                            | Budget decisions use assumed prices                 | Ops             |
| Confirm or remove the generic 24/7 emergency service in `vendors.yaml`                           | Placeholder, not in the pack                        | Ops             |
| Frozen graph snapshot for evals; alert a human when the eval score stays low                     | Repeatability; no maintenance loop                  | Data / eval     |
| Planner drift: Henrik's broken washing machine got a router job from his older wifi thread       | Memory can pull the plan to an old topic            | Brain / AI      |
| Real Gemini 3.x prices in `guardrails.yaml`                                                      | Cost meter uses 2.5 list prices as placeholders     | Brain / AI      |
| Embedding similarity for precedents (message text), not only unit/building/type                  | Cross-building precedents for rare problems         | Data            |
| Thread summarisation for long conversations                                                      | Prompt size grows with the thread                   | Brain / AI      |
| Split action on tickets (two problems in one thread)                                             | Follow-up rule attaches to the latest open case     | Backend         |
| Compare Jev vs local classifier on S01–S14 (accuracy, latency)                                   | Evidence for the routing choice                     | Data / eval     |
| Test the S09 outage question through `web_search` (Tavily)                                       | Web search has not been exercised by the agent yet  | Brain / AI      |
| Run the real auto-ontology stack on `arbio.sqlite`; export; `make seed`                          | Bootstrap model only so far                         | Data            |
| Replay clock: play `situations.json` timed events through `/api/ask`                             | Demo engine and eval harness                        | Backend         |
| "Works again?" follow-up, case close and reopen with evidence (demo beats 140–160 s)             | Close rule: fixed and the guest confirms            | Backend         |
| What-if replay: change the 90-minute window, replay, show changed outcomes (demo beat 160–175 s) | Mentor beat                                         | Backend         |
| Guest page in Arbio's design (replace the dead-end "Report an issue")                            | Current UI is a dev/ops view                        | Frontend        |
| Vonage step-up, Gradium voice, ClickHouse counts                                                 | Partner tech in the demo script                     | Platform        |
| CI job for `brain/` (pytest + ruff); decide on Python next to the TypeScript workspaces          | `AGENTS.md` says TypeScript; CI runs only Bun tests | Team decision   |
| Integration with `feat/playbook-engine` (TS): brain as a service behind the TS app, or port      | Avoid two playbooks                                 | Team decision   |
| Phoenix persistence and Neo4j hardening before any shared deployment                             | Traces live in tmpfs; local passwords               | Platform        |
| Eval report: S01–S14 through the replay → KPI table                                              | Proof for the jury                                  | Data / eval     |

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
- Lock-battery job swallowed: solved on `feat/case-brain-agent` with its own `lock_battery` job category; after the
  merge this branch uses that solution.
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
- `make ops-report`: KPI table for S01-S14 and the stress scenarios (the "Eval report" open item).

Measured with `make ops-report` on the pack: without the morning check 8 of 8 "if nothing is done" outcomes happen; with
it 0 of 8, assuming the planned jobs are done when the dispatch plan finishes them. Six problems are found from the
data before any guest writes, a median 13.8 hours ahead. 24 of 62 jobs miss Arbio's response times with the weekend
staff on shift. At five times the flats with the same staff, 16 of 40 outcomes still happen; one extra person per
weekend role brings it to 5.

After merging `feat/case-brain-v2` (graph versions, follow-ups, guest photos, image extraction, stress lab), `make
test`, `ruff check` and `ruff format --check` pass. Not run locally: `bun run fmt:check` (no Bun here), gitleaks,
Trivy.

