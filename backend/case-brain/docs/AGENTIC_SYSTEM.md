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
| `investigator_agent` | `gemini-flash-latest`      | case, ids, thread, detector findings, precedents                             | bullet list of evidence with tool and id          | 12 data tools + web      | 25 s    | fixed tool calls (`agents/fallbacks.py`)       |
| `planner_agent`      | `gemini-flash-latest`      | allowed and required steps, teams, evidence ids, precedents, budget, vendors | `Plan`: up to 4 `PlannedStep`s with `refs`        | none                     | 15 s    | playbook default order                         |
| `writer_agent`       | `gemini-flash-lite-latest` | guest name and language, thread, executed steps, facts it may state         | reply text                                        | none                     | 10 s    | per-language template                          |
| `reviewer_agent`     | `gemini-flash-lite-latest` | draft, facts, unsupported claims found by code                               | `ReplyReview`: ok or a revised reply              | none                     | 20 s    | template reply                                 |
| `janitor_agent`      | `gemini-flash-lite-latest` | knowledge-graph nodes flagged by policy                                      | `JanitorReview`: prune or keep per node           | none                     | 20 s    | policy rules only                              |

Definitions: `src/case_brain/agents/definitions.py` (instructions, models, schemas, tools).
Schemas: `agents/schemas.py`. Runner: `agents/runner.py`. Fallbacks: `agents/fallbacks.py`.
The vision agent is a direct Gemini call with a response schema (`agents/vision.py`), not an ADK agent: it takes an
image, has no tools, and runs before the classifier.
Models are set with `GEMINI_MODEL` and `GEMINI_FAST_MODEL`; `GEMINI_THINKING_LEVEL` (default `low`) sets Gemini's
thinking budget through ADK's `BuiltInPlanner`.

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

