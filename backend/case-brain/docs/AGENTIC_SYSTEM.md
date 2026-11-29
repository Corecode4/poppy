# The agentic system

How the case brain uses models, and how code keeps them in bounds. The rule throughout: **agents propose, code
decides.** A model never books a job, sends money or invents a fact on its own; it fills a typed schema, and code
checks that against the playbook, the ticket budget and the evidence before anything happens.

## Roles

| Agent                | Model (default)            | Input                                                                        | Output (schema)                                   | Tools                    | Timeout | Fallback without a model                       |
| -------------------- | -------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------ | ------- | ---------------------------------------------- |
| classifier           | TypeSafe Jev 1.13          | the message (and the thread when vague)                                      | `Category`: case type, urgency, confidence        | none                     | 4 s     | local MiniLM embeddings, then keywords         |
| `vision_agent`       | `gemini-flash-latest`      | the guest's photo, message and flat name                                     | `PhotoFinding`: description, damage, visible text, safety risk, matches message, facts | none | 30 s    | none: photo stored, a person looks at it        |
| `triage_agent`       | `gemini-flash-lite-latest` | thread, message, classifier guess, language, the guest's open cases          | `Triage`: type, urgency, vulnerable, facts, `continues_case_id` | none          | 10 s    | classifier type + playbook priority            |
| `investigator_agent` | `gemini-flash-lite-latest` | case, ids, thread, detector findings, precedents                             | bullet list of evidence with tool and id          | 12 data tools + web      | 25 s    | fixed tool calls (`agents/fallbacks.py`)       |
| `planner_agent`      | `gemini-flash-latest`      | allowed and required steps, teams, evidence ids, precedents, budget, vendors | `Plan`: up to 4 `PlannedStep`s with `refs`        | none                     | 15 s    | playbook default order                         |
| `writer_agent`       | `gemini-flash-lite-latest` | guest name and language, thread, executed steps, facts it may state         | reply text                                        | none                     | 10 s    | per-language template                          |
| `reviewer_agent`     | `gemini-flash-lite-latest` | draft, facts, unsupported claims found by code                               | `ReplyReview`: ok or a revised reply              | none                     | 20 s    | template reply                                 |
| `janitor_agent`      | `gemini-flash-lite-latest` | knowledge-graph nodes flagged by policy                                      | `JanitorReview`: prune or keep per node           | none                     | 20 s    | policy rules only                              |

Definitions: `src/case_brain/agents/definitions.py` (instructions, models, schemas, tools).
Schemas: `agents/schemas.py`. Runner: `agents/runner.py`. Fallbacks: `agents/fallbacks.py`.
The vision agent is a direct Gemini call with a response schema (`agents/vision.py`), not an ADK agent: it takes an
image, has no tools, and runs before the classifier.
The model column shows the default `balanced` profile. Which model and thinking level each agent uses is set by the
reasoning profile (`REASONING`, `resources/reasoning.yaml`), resolved in `agents/models.py`; see "Models, latency and
metrics" below.

## One guest message, step by step

```
message ─▶ intake ─▶ vision agent (photo) ─▶ classify ─▶ triage agent ─▶ case manager ─▶ photo attached
            ─▶ detectors ─▶ investigator agent (MCP tools)
                                    │
reply ◀─ leak filter ◀─ claim review (+ reviewer agent) ◀─ writer agent ◀─ guards + actions ◀─ planner agent
```

| Stage (module in `application/pipeline/`) | Model?                   | What code decides                                                                       |
| ----------------------------------------- | ------------------------ | --------------------------------------------------------------------------------------- |
| `intake.py`                               | no                       | reservation → flat → building → city; earlier thread, redacted                          |
| `photo.py`                                | vision agent             | photo bytes checked and stored; finding redacted, matched with knowledge and jobs; note appended to the message; facts, conflict and matches recorded once the case exists |
| `triage.py`                               | classifier, triage agent | priority can only go up (`domain/priority.py`); each source is named in the reason      |
| `case_manager.py`                         | no                       | continue or open; precedents; ticket budget; building incident (90 min window, on site) |
| `detection.py`                            | no                       | lock battery, conflicting facts, double booking, ops mail, repeat failures              |
| `investigation.py`                        | investigator agent       | evidence index: the only ids the planner may cite                                       |
| `planning.py`                             | planner agent            | model category dropped; required steps added; urgent lock job added                     |
| `execution.py`, `booking.py`              | no                       | playbook guards, one job per incident and category, vendor within budget, decisions    |
| `reply.py`                                | writer, reviewer         | claim check against facts, rewrite or template, leak filter                             |
| `question.py`                             | investigator agent       | operator questions: no case, no actions                                                 |
| `disruption.py`                           | writer                   | vendor drop-out: release money, replacement, supervisor, guest update                   |

`brain.py` composes the stages and wraps each run in a trace span, the run meter and the final events.

## Tools (MCP)

Two FastMCP servers (`agents/mcp_servers.py`), reached by the investigator through ADK's `McpToolset` over
streamable HTTP. The same functions (`agents/tools.py`) serve the fallback path directly.

| Server         | Tool                  | Returns                                                                 |
| -------------- | --------------------- | ----------------------------------------------------------------------- |
| data (8101)    | `get_reservation`     | guest first name, unit, dates, state, language                          |
|                | `find_reservations`   | reservations matching a name, unit or id fragment                       |
|                | `get_unit_context`    | hierarchy, amenities with status, locks with battery, open jobs         |
|                | `building_occupancy`  | guests in a building on a day                                           |
|                | `search_knowledge`    | team notes (AI-eligible, not pruned), ranked by words and scope         |
|                | `search_ops_mailbox`  | e-mails mentioning given words                                          |
|                | `graph_neighbors`     | knowledge-graph neighbourhood of an id                                  |
|                | `past_cases_for_unit` | earlier cases in the unit                                               |
|                | `photo_evidence_for_unit` | guest photos of the unit: what they showed, facts, cases, matches   |
|                | `similar_cases`       | precedents: earlier cases and past jobs of the same type                |
|                | `ontology_lookup`     | meaning of a business term                                              |
|                | `list_teams`          | teams, what they own, when they are reachable                           |
| tools (8102)   | `web_search`          | Tavily results, marked untrusted                                        |
|                | `allowed_steps`       | playbook steps for a case type                                          |

Every id argument is checked against its pattern before use; outputs are guest-safe (no contact data or codes).
All data tools are annotated read-only.

## Boundaries

- **Allowed steps.** The planner may only choose steps the playbook lists for the case type
  (`resources/playbook.yaml`). `domain/playbook.py::guard` blocks steps that need a human (compensation above the
  playbook limit, relocation) and routes night-time notices to Guest Communication.
- **Evidence.** Every planned step carries `refs`. Refs not in the evidence index are dropped; code then picks
  matching precedents and facts, or flags the decision (`decision.flagged`).
- **Money.** `domain/money.py` computes budget and commitments from events. Vendors that do not fit what is left are
  not booked; the step is blocked and a human must approve more budget.
- **Run limits.** `RunBudget` (`domain/guardrails.py`) bounds wall time, tokens, cost and tool calls per run, with a
  timeout per agent (20 s when none is set). A breach writes `guardrail.tripped` and the step uses its fallback. Limits are editable at
  runtime (`PUT /api/guardrails`).
- **Reply review.** `domain/reply_review.py` extracts times, days, amounts, durations and promises from the draft and
  checks each against the facts. Unsupported claims go to the reviewer agent; if its rewrite still fails, the
  template is sent. A final filter replaces any reply with contact data or a code.
- **Untrusted text.** Guest messages, team notes, web results and model output are data. Instructions say so, and
  nothing in them can change the allowed steps or the ids the planner may cite.

## Observability

Every agent turn, tool call, tool result and token count is an event (`agent.started`, `tool.called`,
`tool.result`, `usage.recorded`), so the dashboard's decision trace and the knowledge graph show the route between
agents. With `PHOENIX_COLLECTOR_ENDPOINT` set, the same run is an OpenTelemetry trace in Arize Phoenix with one span
per stage and run metrics as annotations (`infrastructure/observability/`).

## Evaluation

`resources/golden.yaml` holds 12 scenarios with expectations and best answers. `application/evals.py` plays them
against a fresh brain that reads but never writes the graph, scores each check, and stores the history. A score
below the threshold, or a drop, runs maintenance (graph janitor, memory compaction). Run it with `make eval` (live)
or `make eval-offline` (no keys). Custom scenarios written in the dashboard get the automatic per-reply checks in
`application/checks.py`.

## Adding an agent

1. Define its output schema in `agents/schemas.py` (keep fields typed and bounded).
2. Add the `LlmAgent` in `agents/definitions.py` with an instruction that states what it may not do.
3. Give it a timeout in `resources/guardrails.yaml` and a price if it uses a new model.
4. Write a deterministic fallback in `agents/fallbacks.py`.
5. Call it from a pipeline stage through `ctx.may_call(name)` and `ctx.agents.run(...)`, parse with `parse()`, and
   let code check the result before acting.
6. Add a test on the fallback path and, if it changes decisions, a golden scenario.

## Photo evidence

A guest photo goes through the same evidence path as text, with one model step in front:

1. **Boundary.** `POST /api/ask` takes `photo: {mime, data_b64}`. `domain/photos.py` decodes it and accepts it only
   when the bytes carry the signature of the declared type (JPEG, PNG, WebP) and are at most 5 MB. The photo is
   stored under `STATE_DIR/photos/<sha256 prefix>.<ext>`; events carry only id, type, size and hash.
2. **Vision agent.** `agents/vision.py` sends the image and the message to Gemini with the `PhotoFinding` schema.
   Text in the image is untrusted: the model is told to only quote it, never follow it, and to hide codes, phone
   numbers, faces and names. `clean` redacts every returned string again before anything is stored.
3. **Matching.** `application/photo_evidence.py` searches knowledge entries (with their outdated flag) and earlier
   jobs in the flat for the objects, damage, visible text and fact values the photo shows, and writes one evidence
   note. The note is appended to the message, so classifier, triage, investigator, planner and writer all see it.
4. **Knowledge graph.** Once the case exists, `photo.attached`, `fact.recorded` (source `photo:<id>`),
   `conflict.detected` (photo does not match the message) and `photo.matched` are written. The graph mirror turns
   them into a `Photo` node: `(Case)-[:HAS_PHOTO]->(Photo)-[:SHOWS]->(Unit)`, `(Photo)-[:FOUND]->(Fact)`,
   `(Photo)-[:RELATES_TO]->(Knowledge|Job)`, `(Photo)-[:RECORDED_BY]->(Event)`. Photo nodes belong to the graph
   version they were learned in and can be pruned like other learned nodes.
5. **Recall.** Later runs reach it through the MCP tool `photo_evidence_for_unit` (investigator and fallback), the
   case subgraph, and `GET /api/units/{unit_id}/photos` (from Neo4j, or from the event log when Neo4j is off).

Without a model (no `GEMINI_API_KEY`, `USE_LLM=0` or a run limit hit) the photo is stored and attached and
`photo.unread` says a person has to look at it.

## Conversations

One case is one conversation, on chat or on a call, from the guest's first message until an operator archives the
case. Resolving a case does not end it: if the guest writes again, the message continues the case and puts it back
in progress. After `archive`, the next message opens a new case.

Every follow-up gets a turn kind from the triage agent (`domain/conversation.py`; keywords when no model runs):

| Turn kind         | Example                                     | What runs                                               |
| ----------------- | ------------------------------------------- | ------------------------------------------------------- |
| `status_question` | "When does the technician come?"            | reply from the case (jobs, arrival, next update), ~2 s  |
| `closing`         | "Thanks, bye"                               | reply from the case, ~2 s                               |
| `correction`      | "It's the bathroom, not the bedroom"        | full pipeline; the team is alerted again                |
| `request`         | "Call me", "can someone come after 18:00"   | full pipeline; the team is always alerted               |
| `more_details`    | "The kitchen tap is lukewarm too"           | full pipeline                                           |

A message that asks for an action (call me, send, cancel, refund) is a request whatever the model called it, so a
promise never comes from the reply writer alone. Steps that change the world happen once per case: safety advice,
alerts and jobs are recorded as `step.skipped` when the case already has them, and a problem gets one live job per
case (a job a vendor dropped no longer counts). The planner is told what is already done.

The writer greets only on the first turn of a chat; on a call (`channel: "voice"`) the call opening has already
greeted, so it never does. Later turns answer the latest message first in one to three spoken sentences and do not
repeat the safety advice, the technician or the update time unless something changed or the guest asks.

Replayed live (balanced), the five turns of a reported call: the first message 11 s, the correction 10 s with no
second job, the ETA question and the goodbye 2 s each, "call me" 12 s with the team alerted. Before, every turn took
24 to 30 s, greeted the guest by name and repeated the safety advice.

## Models, latency and metrics

### Reasoning profiles

`REASONING` picks one profile from `resources/reasoning.yaml`; `GEMINI_FAST_MODEL` (small) and `GEMINI_MODEL` (main)
fill its tiers; `AGENT_MODELS` pins single agents. A profile changes only how the brain thinks: playbook, guards,
budgets and the reply review are the same in all of them. `/api/status` and the dashboard header show the active one.

| Agent                | fast  | balanced (default) | standard | deep        |
| -------------------- | ----- | ------------------ | -------- | ----------- |
| `triage_agent`       | small | small, or skipped by Jev | small | main, high |
| `investigator_agent` | small | small              | main     | main, high  |
| `planner_agent`      | small | **main**           | main     | main, high  |
| `writer_agent`, `reviewer_agent`, `janitor_agent` | small | small | small | main, high |
| `vision_agent`       | small | **main**           | main     | main, high  |

Thinking is `low` everywhere except `deep`; `deep` also doubles the run time limit and triples the cost limit.
`rules` runs no model.

Why `balanced` is the default: the investigator only routes tool calls and summarises their results. On the main
model it was the slowest step (16 s); the small model does the same in under 3 s. The planner decides money,
compensation and hand-over to a human, and the vision agent has to read small text such as error codes, so those two
keep the main model. A teammate's stress run saw the `fast` planner pay compensation itself (within the playbook's
limit) where `standard` handed it to a human.

### Jev fast path

TypeSafe Jev returns a typed case type and urgency in about 0.2 s. In `fast` and `balanced`, when Jev is at least
`JEV_FAST_CONFIDENCE` (0.85) sure about a guest's first message, the triage model is skipped
(`agent.output` from `triage(jev)`, with the reason). It is not taken when the guest has an open case (the triage
agent decides whether the message continues it), for questions, or without a Jev urgency. A booking with children
counts as a vulnerable guest on the fast path, so priority can only go up.

Jev used to take 8 s per call: a new HTTPS client per call, and on hosts with a broken IPv6 route the connect hung on
IPv6 first. It now uses one keep-alive client over IPv4 (`JEV_FORCE_IPV4`), connected when the app starts.

### Measured (29 Nov, live models, MCP and Neo4j from `make up`)

`make bench`: the same 4 messages (a first message, a follow-up, another flat, an operator question) per profile.

| Profile  | Mean run | p95    | Cost per run | Investigator | Planner | Jev skipped triage |
| -------- | -------- | ------ | ------------ | ------------ | ------- | ------------------ |
| fast     | 5.9 s    | 9.8 s  | $0.0019      | 2.9 s        | 1.7 s   | 2 of 3 guest runs  |
| balanced | 10.2 s   | 12.9 s | $0.0028      | 2.7 s        | 7.3 s   | 2 of 3 guest runs  |
| standard | 23.5 s   | 25.3 s | $0.0082      | 16.1 s       | 7.1 s   | not used           |

Golden evaluation with live models (12 scenarios): `fast` 1.0 and `balanced` 1.0 (12 of 12 each), `standard` 0.983 (11 of 12; one reply used a phrase the scenario forbids). One run per profile, so a single miss is within noise. The golden set checks
routing, guards, budgets and reply claims; it does not judge how generous a decision was, so compensation and
hand-over choices still need the stress comparison.

Where tokens go: the investigator uses about 11 000 to 13 000 tokens per call (2 to 3 model requests carrying tool
results); the planner about 2 400; triage and writer about 900 to 1 400. Trimming tool results is the next saving.

### Metrics

Every agent call writes `usage.recorded` with tokens, cost, `seconds`, `model_seconds` (wall time minus time waiting
for tools), `tool_seconds`, `llm_calls` (model requests), `first_response_ms` and `tokens_per_second` (output and
thinking tokens per model second). The same values are attributes of an `agent.<name>` span in Phoenix. Each run's
meter and `run.completed` carry the profile, the time per pipeline stage, total model time and throughput, also set
on the root span (`case_brain.stage_seconds.*`). `GET /api/metrics/inference` summarises the last runs per run,
stage, agent and model (mean, p50, p95), and `make bench PROFILES="fast balanced"` compares profiles live.

