# Poppy Build State Ledger (`BUILD_STATE.md`)

**Last updated:** 2026-11-29  
**Current Playbook Step:** **Prompt 03 — Agent brain & guarded execution tools (LOCAL PG + MOCK GEMINI VERIFIED / LIVE GEMINI BLOCKED ON `GEMINI_API_KEY` — awaiting owner approval before Prompt 04)**  
**Safe Working Branch:** `build/platform-foundation` (branched off `poppy` baseline `3bc2efe`, incorporating `3c805a0` WAV finalization; `poppy` remains untouched as rollback point)  
**Verified Checkpoints:**
- `checkpoint/prompt-01-foundation` (`9654e28`) — Prompt 01 baseline, architecture, gap matrix, config validator, autonomy policy, adapters, CI.
- `checkpoint/prompt-02-database-rls-sync` (`c463b68`) — Prompt 02 Postgres schema (24 tables), `FORCE RLS`, private signed storage, atomic RPCs, transactional outbox, dual-org seeds, sync health.
- `checkpoint/prompt-03-agent-brain-tools` (pending commit of Prompt 03 below).

**Customer Access Status:** **DISABLED** (`FEATURE_CUSTOMER_ACCESS=false`)  
**Owner Scope Directive (2026-11-29):** Financing, invoicing, payment processing, and accounting exports are **explicitly skipped/deferred** (`FEATURE_FINANCE_MODULE=false`, `register_invoice` tool fails closed with `FINANCE_DEFERRED` for all roles).

---

## 1. Prompt 03 Changes & Artifacts (Agent Brain & Guarded Execution Tools)

### Added Files
- `src/agent/security.ts` — Per-role authoritative tool allowlist (`ROLE_TOOL_ALLOWLIST` derived strictly from DB `memberships`; `register_invoice` blocked for all roles), `<untrusted_data>` framing for user messages/uploaded documents/tool outputs, deterministic prompt-injection detector (`detectPromptInjection`), secret redaction filter (`redactSecrets`, `collectRuntimeSecretsFromEnv`), and grounded-claim checker (`verifyNoUnverifiedSuccessClaims`) that intercepts hallucinated references or unverified mutation claims.
- `src/agent/tools.ts` — Typed `.strict()` Zod registry for all 14 Prompt 03 tools (`get_my_tenancy`, `get_policy`, `create_complaint`, `request_details`, `classify_case`, `list_eligible_contractors`, `propose_appointment`, `create_work_order`, `send_notification`, `update_status`, `request_approval`, `verify_completion`, fail-closed `register_invoice`, `close_complaint`), `buildFunctionDeclarationsForRole()` using Zod `z.toJSONSchema()` for `@google/genai`, deterministic maintenance/emergency safety classifier (`classifyMaintenanceDeterministically`), and `executeGuardedTool()` enforcing role checks, schema checks, invented-ID rejection, deterministic autonomy/budget policy checks, PostgreSQL `FORCE RLS` execution, and atomic `tool_calls` + `audit_events` logging.
- `src/agent/handlers.ts` — Modular single-loop responsibility router (`communication`, `decision`, `operations`, `monitoring`; finance deferred) generating bounded DE/EN system instructions and untrusted input blocks.
- `src/agent/gemini-client.ts` — Official `@google/genai@3.6.1` client (`createLiveGeminiModelClient`), credential/model verification (`verifyLiveGeminiCredentials`), and conservative cost estimator (`estimateGeminiCostUsd`).
- `src/agent/master-agent.ts` — Single bounded Master Agent loop (`runMasterAgent`) with server-derived membership lookup, deterministic emergency short-circuit (immediate `112` + property emergency contact without LLM diagnosis), kill-switch halt, hard step/timeout/token/cost bounds, grounded response verification, structured `agent_runs` summaries (zero hidden reasoning), and fail-closed honest error replies.
- `src/agent/index.ts` — Barrel exports for `src/agent/*`.
- `scripts/verify-gemini.mjs` — Credential & model availability verifier (`npm run gemini:verify`) that never prints secrets and reports missing `GEMINI_API_KEY` honestly.
- `tests/agent-brain.test.js` — Real PostgreSQL 19 + Master Agent tests covering tool schema/unknown-arg/invented-ID rejection, policy denials (deferred finance, over-budget spend, premature closure, role escalation, kill switches), prompt-injection + untrusted document + secret redaction + cross-tenant/cross-org attacks, deterministic DE gas-leak emergency escalation, real text-to-Postgres complaint creation, and bounded steps/tokens + unverified success claim blocking.

### Modified Files
- `package.json` & `package-lock.json` — Installed exact `@google/genai@3.6.1`; added `"gemini:verify"` npm script.
- `src/adapters/types.ts`, `src/adapters/gemini.ts`, `src/adapters/registry.ts` — Wired `@google/genai` verification and fail-closed `createModelClient()` into `GeminiAdapter`.
- `src/index.ts` — Re-exported `src/agent/index.ts`.
- `server/app.js` — Added authenticated `POST /api/agent/turn` endpoint failing closed (`503`) with explicit blockers when live `DATABASE_URL` or `GEMINI_API_KEY` is unconfigured (preserving all existing Poppy routes).
- `tests/platform-foundation.test.js` — Updated Gemini adapter fail-closed check to match wired `createModelClient()`.
- `acceptance-matrix.md` & `BUILD_STATE.md` — Recorded Prompt 03 acceptance evidence and blockers.

### Database Migrations
- **No new schema migrations required in Prompt 03** — Prompt 02 migrations (`20261129000100` through `20261129000400`) already provisioned `agent_runs`, `tool_calls`, `approvals`, `notifications`, `audit_events`, `transactional_outbox`, and `record_tool_call_atomic`.

---

## 2. Exact Commands & Observed Verification Results

| Command | Result | Details |
| --- | --- | --- |
| `npm run lint` | **PASS** (exit `0`) | 0 errors, 0 warnings across `src/`, `server/`, `api/`, `netlify/`, `scripts/`, `tests/`. |
| `npm run typecheck` | **PASS** (exit `0`) | Strict TypeScript check passed with 0 errors against `@google/genai@3.6.1` definitions. |
| `npm run build` | **PASS** (exit `0`) | Compiled `src/` (including `src/agent/`) cleanly into `dist/`. |
| `npm test` | **PASS** (exit `0`) | **27 / 27 tests passed** (`13` preserved baseline Poppy tests + `5` Prompt 01 foundation tests + `4` Prompt 02 real-PG 19 DB/RLS/sync tests + `5` Prompt 03 agent-brain schema/policy/security/grounding/DB complaint tests; 0 failures). |
| `npm run gemini:verify` | **HONEST BLOCKER** (exit `2`) | Reported `verified: false`, `mode: "unconfigured"`, `error: "GEMINI_API_KEY is not configured."` plus consumer AI Ultra warning without printing secrets or faking success. |
| `npm audit --omit=dev` | **UNCHANGED BASELINE** | Same 5 pre-existing transitive vulnerabilities inside `@vercel/queue@0.11.0`; `@google/genai@3.6.1` added 0 new vulnerabilities. |

---

## 3. Integration Status: Local / Mocked vs. Live Staging

| Integration | Current Mode | Live Staging Verified? | Blocker / Next Action |
| --- | --- | --- | --- |
| Master Agent & 14-Tool Registry | **Real PostgreSQL 19 (PGlite) + Scripted/Mock Model Turns** | **NO (blocked on staging keys)** | Supply staging `GEMINI_API_KEY` + staging `DATABASE_URL`, run `npm run gemini:verify`, verify paid API tier & rate limits, and run live staging text-to-complaint test. |
| PostgreSQL Schema, RLS, RPCs, Outbox | **Real PostgreSQL 19.0 (PGlite local/CI)** | **NO (blocked on `DATABASE_URL`)** | 4 versioned migrations verified locally (fresh + upgrade); live staging apply awaits Supabase staging credentials. |
| Legacy Poppy Backend & Android WAV/Passkey | Preserved local tests pass (`13/13`) | Pilot unchanged | Zero regressions. |
| Gradium Voice | Local key set; mocked in unit tests | Not live-called yet | Verify 100k credits, DE/EN quality, WebSocket/ephemeral auth, and Audio Gateway in **Prompt 04**. |
| Inngest Durable Workflows | `legacy_bridge` (mock tested) | **NO** | Blocker for Prompt 06 live staging (`INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`). |

---

## 4. Remaining Risks & Open Blockers

1. **Missing `GEMINI_API_KEY` & unverified API billing entitlement:** Live Gemini staging conversation test and rate-limit/model verification remain blocked until a staging `GEMINI_API_KEY` is provided. Consumer Google AI Ultra does not supply developer API quota, and Free API tier training terms are unsuitable for customer PII.
2. **Missing staging `DATABASE_URL` / Supabase credentials:** Live staging migration apply and live staging complaint creation remain blocked until authorized staging Supabase credentials are supplied.
3. **Commercial hosting & pre-existing `@vercel/queue` audit findings** remain tracked for Prompts 06, 09, and 10.

---

## 5. Next Step

**Awaiting explicit owner confirmation** to proceed to **Prompt 04 — Gradium voice & username calling** (verify Gradium account capabilities/languages/credits using existing credits only — no extra purchases — implement dedicated stateful Audio Gateway & authenticated organization-scoped username calling, DE/EN switching, interruption/reconnect/mic-denied/text-fallback handling, AI disclosure & separate recording opt-in, call session persistence, and latency/credit measurement).
