# Poppy Autonomous Residential Maintenance Platform — Acceptance Matrix

**Last updated:** 2026-11-29  
**Baseline commit:** `3bc2efe` (`poppy`, plus `3c805a0` WAV finalization) → working branch `build/platform-foundation`  
**Owner Scope Directive:** Financing, invoicing, payment processing, and accounting exports are **explicitly skipped/deferred** for this build. All other playbook gates remain mandatory.

---

## Legend

- **Gate Status:** `PASS` | `IN_PROGRESS` | `PENDING` | `BLOCKED` | `DEFERRED`
- **Verification Mode:** `UNIT/LOCAL` (mocked/local synthetic fixtures) vs. `LIVE STAGING` (verified real provider/database integration) — never conflated.

---

## Master Prompt Acceptance Matrix (Prompts 01–10)

| Prompt | Milestone | Required Acceptance Gate Evidence | Verification Method | Live vs. Mocked | Status | Evidence / Blocker Notes |
| --- | --- | --- | --- | --- | --- | --- |
| **01** | **Repository audit & foundation** | Existing functionality preserved; architecture and gap matrix saved; clean baseline or documented pre-existing failures; reproducible local build; environment readiness checklist; default safe autonomy, budgets, kill switches, customer access disabled. | `npm run verify` (`lint`, `typecheck`, `build`, `test`), GitHub Actions CI, `architecture.md`, `acceptance-matrix.md`, `BUILD_STATE.md`. | Local/unit tests (`UNIT/LOCAL`); provider adapters report honest `unconfigured` / `mock` / `live` readiness without faking live calls. | **PASS** | 18/18 tests pass (13 existing + 5 foundation), 0 lint/typecheck/build errors; missing Supabase/Gemini/Inngest credentials recorded as blockers for Prompts 02/03/06. |
| **02** | **Database, identity & continuous synchronization** | Fresh database and upgrade path both pass; cross-organization access denied; duplicate events produce one logical change; refresh/reconnect restores committed state; staging migration ledger recorded. | Versioned SQL migrations, local + staging Postgres RLS tests (tenant/manager/contractor + cross-org negative tests), idempotent outbox/replay tests, sync health view check. | `UNIT/LOCAL` verified against **real PostgreSQL 19 (PGlite)**; `LIVE STAGING` apply **BLOCKED (missing staging credentials)**. | **PASS (LOCAL PG) / BLOCKED (LIVE STAGING)** | All 4 versioned migrations, fresh+upgrade paths, tenant/manager/contractor/cross-org RLS, private signed storage, idempotency, optimistic concurrency, append-only audit, retention purge, outbox replay, and reconnect restore passed on real PG 19 (`tests/database-rls-sync.test.js`). Live staging apply awaits authorized Supabase/Postgres `DATABASE_URL`. |
| **03** | **Agent brain & guarded execution tools** | Tool schema tests; policy denial tests; prompt-injection and cross-tenant tests; agent creates a real staging complaint from a text conversation; no unverified success claims. *(Note: `register_invoice` tool excluded/disabled per owner Finance deferral.)* | Zod tool schema unit tests, deterministic policy denial tests, prompt-injection & cross-tenant negative tests, live staging Gemini API conversation test. | `UNIT/LOCAL` verified against **real PostgreSQL 19 (PGlite) + scripted Gemini turns**; `LIVE STAGING` (`@google/genai`) **BLOCKED (missing `GEMINI_API_KEY`)**. | **PASS (LOCAL PG + MOCK GEMINI) / BLOCKED (LIVE GEMINI)** | All 14 named tools (13 active + `register_invoice` fail-closed `FINANCE_DEFERRED`), modular 4-handler Master Agent, injection/secret/cross-tenant guards, bounds, emergency short-circuit, real PG complaint creation, and unverified-claim blocking pass in `tests/agent-brain.test.js`. Live `@google/genai` staging test awaits `GEMINI_API_KEY` + verified billing entitlement. |
| **04** | **Gradium voice & username calling** | Real staging Gradium voice test in both DE and EN where supported; no telephone charges; microphone-denied and disconnect cases pass; interrupted speech does not duplicate actions; call state survives refresh. | Dedicated Audio Gateway integration tests, browser mic-denied/disconnect/interruption/refresh tests, live DE/EN Gradium STT+TTS roundtrip, latency & credit measurement. | **LIVE Gradium DE/EN TTS+ASR verified** (`77` est. credits, `0` phone charges); Audio Gateway, org directory, RLS session persistence, interruption, mic-denied & outage fallback verified locally + Real PG 19; persistent hosted Audio Gateway deployment awaits Prompt 10 staging target. | **PASS (LIVE DE/EN GRADIUM + LOCAL GATEWAY/PG) / PENDING (HOSTED GATEWAY DEPLOY)** | Live DE (`3,951 ms`, `40` est. credits) & EN (`4,061 ms`, `37` est. credits) exact transcription match verified (`npm run gradium:verify`); all 4 `tests/voice-gateway.test.js` suites pass; owner's total remaining credit balance & commercial plan terms remain to be confirmed in Gradium dashboard before launch. |
| **05** | **Complaint intake, triage & policy** | Live staging intake creates and persists cases; routine, emergency, incomplete, duplicate, and malicious requests are covered; every route has an expected status, audit event, and SLA or escalation record. | Deterministic safety classifier tests (fire/gas/electrical/flood), configurable org rules, DE/EN intake templates, duplicate linking tests, missing-data completion, photo validation, atomic commit + outbox tests. | `UNIT/LOCAL` verified against **real PostgreSQL 19 (PGlite)**; `LIVE STAGING` apply **BLOCKED (missing staging `DATABASE_URL`)**. | **PASS (LOCAL PG) / BLOCKED (LIVE STAGING)** | Migration `0005` (`policy_decisions`, `intake_complaint_atomic`, `v_intake_triage_queue`) + all 4 `tests/intake-triage-policy.test.js` suites pass covering all 6 trades, fire/gas/electrical/flood emergency routes, missing-data completion, explicit duplicate linking, malicious/XSS/cross-tenant blocks, and configurable emergency contacts. |
| **06** | **Contractor dispatch & durable workflow** | End-to-end staging contractor offer/accept/book flow works; forced timeout and duplicate event tests pass; concurrent bookings cannot double-book; restart resumes from durable state; manager exception queue receives failures. | Inngest workflow tests (`inngest/express`), concurrent booking lock tests, forced timeout & duplicate event idempotency tests, outbox reconciliation tests. | `UNIT/LOCAL` verified against **real PostgreSQL 19 (PGlite) + official `inngest@4.27.0` Express signed endpoint**; `LIVE STAGING` (Inngest Cloud + Supabase) **BLOCKED (missing staging `DATABASE_URL` & `INNGEST_*`)**. | **PASS (LOCAL PG + INNGEST SDK) / BLOCKED (LIVE STAGING)** | Migration `0006` (`work_order_offers`, `workflow_runs`, `workflow_dead_letters`, active-slot & single-accept booking locks, least-privilege access visibility) + all 6 `tests/dispatch-workflows.test.js` suites pass covering approved selection, E2E offer/accept/reschedule/confirm/evidence/resolve, forced timeout, duplicate idempotency, concurrent double-book lock, crash/restart recovery, dead-letter replay, and HMAC-SHA256 `/api/inngest` signature verification. |
| **07** | **Customer portals & live operations** | Playwright role-based user journeys pass on desktop and mobile; cross-role access denied; two simultaneous clients see consistent persisted changes; no placeholder buttons in supported journeys; accessible critical flows; DE/EN support; autonomy switch per org/case. | Playwright E2E suite (desktop & mobile viewports), dual-client Realtime/fallback sync tests, cross-role RBAC tests, accessibility checks (`axe`/keyboard nav). | `UNIT/LOCAL` verified with **real Chromium Playwright + real PostgreSQL 19 (PGlite) + SSE live sync**; `LIVE STAGING` (Supabase Realtime) **BLOCKED (missing staging Supabase credentials)**. | **PASS (LOCAL PG + REAL PLAYWRIGHT E2E) / BLOCKED (LIVE STAGING)** | Migration `0007` (`notification_preferences`, `organization_invites`, `case_feedback`, DB demo-isolation trigger, `v_manager_sla_dashboard`) + unified DE/EN Tenant/Contractor/Manager portals preserving Poppy visual identity + `tests/portals-e2e.test.js` pass desktop (`1280×800`) & mobile (`390×844`) journeys, cross-role 403 denials, dual-client live sync, keyboard nav, zero `localStorage` business data, and logout SSE unsubscribe. |
| **08A** | **Verification, closure & operational reports** *(Non-Financial Scope)* | Unverified repairs cannot be silently closed; contractor evidence + tenant verification (or approved exception) enforced; reopen/dispute and audit trail tested; atomic closure summary + notification; real DB operational reports (open cases, resolution time, SLA/exceptions). | Integration & E2E tests for completion evidence, tenant confirm/reopen/dispute, premature-closure prevention, atomic closure summary, and DB report queries. | `UNIT/LOCAL` verified against **real PostgreSQL 19 (PGlite) + Chromium Playwright**; `LIVE STAGING` apply **BLOCKED (missing staging `DATABASE_URL`)**. | **PASS (LOCAL PG + PLAYWRIGHT) / BLOCKED (LIVE STAGING)** | Migration `0008` (`case_closure_summaries`, `close_complaint_atomic`, `reopen_or_dispute_case_atomic`, `v_ops_report_org_overview`, `v_ops_report_by_category`) + all 3 `tests/closure-reports.test.js` suites + Playwright Manager Reports tab verified; premature closure blocked & audited, reopen/dispute supersedes closures & blocks re-close until re-verified or approved exception, non-financial CSV & UI verified. Finance/invoicing (`08B`) stays strictly deferred. |
| **08B** | **Finance, invoicing & payment execution** | Invoice intake/extraction/matching, payment adapter, webhook signatures, ledger references, accounting exports. | N/A — explicitly excluded from current build. | N/A | **DEFERRED** | **Skipped per Owner Directive (2026-11-29).** `FEATURE_FINANCE_MODULE=false`; policy engine hard-blocks financial/payment actions. Re-enable only with explicit owner authorization. |
| **09** | **Reliability, privacy & security hardening** | No unresolved critical/high security issues for enabled features; mandatory journey and isolation tests pass; backup/restore demonstrated; actual observed pilot & concurrency metrics and privacy/GDPR compliance gaps documented; failed gates block launch. | Adversarial security audit, threat model, negative tests (injection, exfiltration, privilege escalation, races, outages), backup/restore drill, synthetic load test, GDPR inventory/runbook. | `UNIT/LOCAL` + `LIVE STAGING`. | **PENDING** | Legal/compliance items flagged for qualified review (no self-certification). |
| **10** | **Release candidate, deployment & handover** | Verified preview/staging URL and commit, actual test evidence, migration ledger, backup/rollback plan, clear go/no-go checklist. Production customer release ONLY if all gates pass, commercial hosting/plans are active, and explicit owner authorization is confirmed. | Fresh `npm ci`, full `verify` + E2E + security checks, staging deployment smoke test on authorized preview/staging URL + audio gateway + Inngest endpoint, handover runbook. | `LIVE STAGING` (and `PRODUCTION` only upon explicit go/no-go approval). | **PENDING** | Hard launch block: Vercel Hobby is non-commercial; never onboard customers on Hobby/Free tiers. |

---

## Prompt 01 Detailed Acceptance Checklist

| Check ID | Requirement | Verification Target | Status |
| --- | --- | --- | --- |
| `P01-01` | Existing Poppy features, routes, UI, Android compatibility, and 13 baseline tests preserved | `tests/flow.test.js`, `tests/automation.test.js`, `tests/agent-autonomy.test.js`, `tests/auth-production.test.js`, `tests/native-workers.test.js`, `tests/push.test.js`, `tests/gradium-wav.test.js` | **PASS** |
| `P01-02` | Architecture, 4-plane separation, runtime limits, audio gateway choice, and gap matrix saved | `architecture.md` | **PASS** |
| `P01-03` | Acceptance matrix saved with owner Finance deferral explicitly documented | `acceptance-matrix.md` | **PASS** |
| `P01-04` | Strict typed config validator, feature flags, environment separation templates | `src/config/env.ts`, `src/config/feature-flags.ts`, `.env.example`, `.env.staging.example`, `.env.production.example` | **PASS** |
| `P01-05` | Default safe autonomy policy, configurable budgets, and independent kill switches | `src/policy/autonomy.ts` + `tests/platform-foundation.test.js` | **PASS** |
| `P01-06` | Provider adapters (Database, Gemini, Gradium, Inngest, Audio Gateway) distinguishing live/mock/unconfigured | `src/adapters/*` + `/api/platform/readiness` (non-secret, office-protected) | **PASS** |
| `P01-07` | Customer access disabled by default and guarded | `FEATURE_CUSTOMER_ACCESS=false` default + config guard tests | **PASS** |
| `P01-08` | Reproducible install, lint, typecheck, build, unit tests, CI workflow, and safe Git checkpoint | `package.json`, `tsconfig.json`, `eslint.config.js`, `.github/workflows/ci.yml`, branch `build/platform-foundation` | **PASS** |
| `P01-09` | `BUILD_STATE.md` populated with changed files, commands, actual test results, blockers, and next step | `BUILD_STATE.md` | **PASS** |

---

## Prompt 02 Detailed Acceptance Checklist

| Check ID | Requirement | Verification Target | Mode | Status |
| --- | --- | --- | --- | --- |
| `P02-01` | Versioned Postgres schema (24 operational tables; UUIDs, composite org-scoped FKs, UTC timestamps, version fields, explicit lifecycle CHECKs, indexes; finance tables deferred per owner) | `supabase/migrations/20261129000100_foundation_core_schema.sql` | Real PG 19 (local) | **PASS** |
| `P02-02` | Fresh DB path AND incremental upgrade path (0001..0003 → live data → 0004) both pass with checksum-verified ledger | `src/db/migrator.ts`, `tests/database-rls-sync.test.js` | Real PG 19 (local) | **PASS** |
| `P02-03` | Tenant, Manager, Contractor RLS least privilege + cross-org & same-org cross-tenant/contractor denial + JWT `user_metadata` spoof resistance | `supabase/migrations/20261129000200_rls_and_private_storage.sql`, `tests/database-rls-sync.test.js` | Real PG 19 (local) | **PASS** |
| `P02-04` | Private storage bucket & signed-URL-only access gated by RLS | `src/db/storage.ts`, `tests/database-rls-sync.test.js` | Real PG 19 (local) | **PASS** |
| `P02-05` | Atomic coupled writes, idempotency (duplicate events produce ONE logical change), optimistic concurrency, append-only audit immutability, no hidden reasoning stored, minimized audio/transcript retention | `supabase/migrations/20261129000300_*.sql`, `000400_*.sql`, `src/db/queries.ts` | Real PG 19 (local) | **PASS** |
| `P02-06` | Transactional outbox reconciliation, stale/dead-letter alerts (`v_data_sync_health`), manager replay recovery, and refresh/reconnect committed state restoration | `src/db/queries.ts`, `server/app.js` (`/api/platform/sync-health`), `tests/database-rls-sync.test.js` | Real PG 19 (local) | **PASS** |
| `P02-07` | Synthetic seed fixtures for two isolated organizations (`alpenblick-wohnbau`, `nordstern-hausverwaltung`) | `src/db/seed.ts` | Real PG 19 (local) | **PASS** |
| `P02-08` | Apply migrations to verified authorized staging Supabase/Postgres after dry-run & record staging migration ledger | `npm run db:migrate:dry-run` / `npm run db:migrate:staging` | **LIVE STAGING** | **BLOCKED** (`DATABASE_URL` / Supabase staging credentials missing; dry-run exits cleanly with blocker) |

---

## Prompt 03 Detailed Acceptance Checklist

| Check ID | Requirement | Verification Target | Mode | Status |
| --- | --- | --- | --- | --- |
| `P03-01` | Official `@google/genai@3.6.1` SDK client with verified `FunctionDeclaration.parametersJsonSchema` & credential/model verification check | `src/agent/gemini-client.ts`, `scripts/verify-gemini.mjs` (`npm run gemini:verify`) | SDK verified locally / live check honest blocker | **PASS (LOCAL) / BLOCKED (LIVE KEY)** |
| `P03-02` | Master agent with explicit modular `communication`, `decision`, `operations`, `monitoring` handlers (single bounded control loop; finance deferred) | `src/agent/handlers.ts`, `src/agent/master-agent.ts` | Local + Real PG 19 | **PASS** |
| `P03-03` | Typed `.strict()` Zod registry for all 14 Prompt 03 tools (13 active + fail-closed `register_invoice`), rejecting unknown args & invented UUIDs | `src/agent/tools.ts`, `tests/agent-brain.test.js` | Real PG 19 | **PASS** |
| `P03-04` | Deterministic policy denials (deferred finance, over-budget spend, premature closure, role escalation, kill switches) audited in `tool_calls` + `audit_events` | `src/agent/tools.ts`, `tests/agent-brain.test.js` | Real PG 19 | **PASS** |
| `P03-05` | Prompt-injection, untrusted uploaded document, secret-disclosure, and cross-tenant/cross-org negative tests | `src/agent/security.ts`, `tests/agent-brain.test.js` | Real PG 19 | **PASS** |
| `P03-06` | Bounded steps, wall-clock timeout, tokens & cost; deterministic emergency short-circuit; structured decision summaries (zero private reasoning); unverified success claim blocker | `src/agent/master-agent.ts`, `src/agent/security.ts`, `tests/agent-brain.test.js` | Real PG 19 | **PASS** |
| `P03-07` | Agent creates real complaint from text conversation (persisted across `complaints`, `status_events`, `agent_runs`, `tool_calls`, `audit_events`, `transactional_outbox`) | `tests/agent-brain.test.js` (Real PG 19 + scripted Gemini turns); live staging Gemini API blocked on `GEMINI_API_KEY` | **LOCAL PG PASS / LIVE GEMINI BLOCKED** | **PASS (LOCAL) / BLOCKED (LIVE STAGING)** |

---

## Prompt 04 Detailed Acceptance Checklist

| Check ID | Requirement | Verification Target | Mode | Status |
| --- | --- | --- | --- | --- |
| `P04-01` | Live Gradium voice test in BOTH German (DE) and English (EN) using existing credits only (no extra purchases, zero telephone charges) | `scripts/verify-gradium.mjs` (`npm run gradium:verify`) | **LIVE GRADIUM API** | **PASS** (EN: 4,061 ms / 37 est. credits; DE: 3,951 ms / 40 est. credits; 100% exact roundtrip match; 0 phone charges) |
| `P04-02` | Authenticated organization-scoped username directory & unwanted-call prevention (no PSTN/Twilio) | `src/voice/directory.ts`, `tests/voice-gateway.test.js` | Real PG 19 | **PASS** |
| `P04-03` | Dedicated standalone stateful WebSocket Audio Gateway (non-Vercel) with short-lived HMAC tickets (permanent `GRADIUM_API_KEY` stays server-side) | `src/audio-gateway/server.ts`, `src/audio-gateway/session-token.ts`, `scripts/audio-gateway.mjs` | Local WS + Real PG 19 | **PASS** (hosted staging container target scheduled in Prompt 10) |
| `P04-04` | Mic-denied, disconnect, reconnect, timeout, text fallback, DE/EN selection & accessible controls | `public/poppy-voice-client.js`, `public/poppy-voice-call.html`, `tests/voice-gateway.test.js` | Automated unit + WS | **PASS** |
| `P04-05` | Interrupted speech & duplicate `turnId` commits do NOT duplicate actions | `src/audio-gateway/server.ts`, `tests/voice-gateway.test.js` | Automated WS | **PASS** |
| `P04-06` | Clear AI disclosure, separate recording opt-in (default OFF), minimized transcript retention & complaint linking, outage preservation of confirmed complaints, call state survives refresh | `src/voice/call-sessions.ts`, `src/voice/router.ts`, `tests/voice-gateway.test.js` | Real PG 19 + WS | **PASS** |

---

## Prompt 05 Detailed Acceptance Checklist

| Check ID | Requirement | Verification Target | Mode | Status |
| --- | --- | --- | --- | --- |
| `P05-01` | Versioned migration `20261129000500_intake_triage_policy_and_escalation.sql` (`policy_decisions`, `intake_complaint_atomic`, `v_intake_triage_queue`) passes fresh + upgrade path | `supabase/migrations/20261129000500_*.sql`, `tests/intake-triage-policy.test.js` | Real PG 19 (local) | **PASS** |
| `P05-02` | Deterministic safety classifier backed by configurable company policy rules covering all 6 trades + fire/gas/electrical/flood emergency routes & SLAs (zero unsafe DIY) | `src/intake/policy-triage.ts`, `src/intake/templates.ts`, `tests/intake-triage-policy.test.js` | Real PG 19 | **PASS** |
| `P05-03` | Routine complete intake + private photo upload commits complaint, status history, policy decision, audit, and outbox atomically; surfaces in tenant & manager views | `src/intake/service.ts`, `src/intake/router.ts`, `tests/intake-triage-policy.test.js` | Real PG 19 | **PASS** |
| `P05-04` | Incomplete intake blocks premature dispatch (`intake`) and advances via missing-data completion flow; duplicate detection links explicitly (`duplicate_of_complaint_id`) rather than silently merging | `src/intake/duplicates.ts`, `src/intake/service.ts`, `tests/intake-triage-policy.test.js` | Real PG 19 | **PASS** |
| `P05-05` | Malicious prompt-injection, invalid SVG photo, cross-tenant unit spoofing, and contractor intake attempts blocked & audited; configurable emergency contacts per property verified | `src/intake/service.ts`, `public/poppy-intake.html`, `tests/intake-triage-policy.test.js` | Real PG 19 | **PASS** |
| `P05-06` | Live staging database intake verification | Awaits authorized staging Supabase `DATABASE_URL` | **LIVE STAGING** | **BLOCKED (missing staging `DATABASE_URL`)** |

---

## Prompt 06 Detailed Acceptance Checklist

| Check ID | Requirement | Verification Target | Mode | Status |
| --- | --- | --- | --- | --- |
| `P06-01` | Versioned migration `20261129000600_contractor_dispatch_locking_and_workflows.sql` (`work_order_offers`, `workflow_runs`, `workflow_dead_letters`, booking lock indexes, atomic RPCs, least-privilege views) passes fresh + upgrade path | `supabase/migrations/20261129000600_*.sql`, `tests/dispatch-workflows.test.js` | Real PG 19 (local) | **PASS** |
| `P06-02` | Official `inngest@4.27.0` + `inngest/express` `/api/inngest` enforces `x-inngest-signature` HMAC-SHA256 (rejects unsigned/forged `401`, accepts valid signed `200` with 3 workflows + 1 `onFailure` handler, zero secret leak) | `src/dispatch/inngest-client.ts`, `src/dispatch/inngest-workflows.ts`, `src/dispatch/router.ts`, `tests/dispatch-workflows.test.js` | Real Express + Inngest v4 SDK | **PASS** |
| `P06-03` | Approved contractor selection enforces vendor list, trade, postal service area, non-expired insurance, qualification metadata, policy budget, and verified availability (never invents availability) | `src/dispatch/contractor-selector.ts`, `tests/dispatch-workflows.test.js` | Real PG 19 | **PASS** |
| `P06-04` | End-to-end offer/accept/reschedule/confirm/start/completion evidence/resolve with explicit states & least-privilege access instructions (hidden while offered/accepted, unlocked on confirm, revoked on completion/cancel/no-show) | `src/dispatch/service.ts`, `src/dispatch/inngest-workflows.ts`, `tests/dispatch-workflows.test.js` | Real PG 19 | **PASS** |
| `P06-05` | Forced timeout, decline fallback, duplicate event idempotency, concurrent double-booking prevention (strictly 1 succeeds on shared slot), crash/restart durable checkpoint resumption, and Manager Exception Queue + dead-letter replay | `src/dispatch/outbox-dispatcher.ts`, `src/dispatch/inngest-workflows.ts`, `tests/dispatch-workflows.test.js` | Real PG 19 | **PASS** |
| `P06-06` | Live staging Inngest Cloud + Supabase outbox workflow verification | `npm run inngest:verify` (exits cleanly code `2` with blocker) | **LIVE STAGING** | **BLOCKED (missing staging `DATABASE_URL`, `INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`)** |

---

## Prompt 07 Detailed Acceptance Checklist

| Check ID | Requirement | Verification Target | Mode | Status |
| --- | --- | --- | --- | --- |
| `P07-01` | Versioned migration `20261129000700_portal_preferences_invites_and_live_ops.sql` (`notification_preferences`, `organization_invites`, `case_feedback`, demo-vs-customer isolation trigger, `v_manager_sla_dashboard`) passes fresh + upgrade path | `supabase/migrations/20261129000700_*.sql`, `tests/portals-e2e.test.js` | Real PG 19 (local) | **PASS** |
| `P07-02` | Responsive DE/EN Tenant, Contractor, and Manager portals preserving Poppy visual identity with search, filters, pagination, loading/empty/error states, zero placeholder buttons, and zero `localStorage` business records | `public/poppy-portal.*`, `src/portal/*`, `tests/portals-e2e.test.js` | Real Chromium Playwright (desktop `1280×800` & mobile `390×844`) | **PASS** |
| `P07-03` | Cross-role access denied at both HTTP API (`403`) and UI (`role-denied`), plus DB trigger & session guard separating demo fixtures from customer accounts | `src/portal/router.ts`, `tests/portals-e2e.test.js` | Real Chromium Playwright + Real PG 19 | **PASS** |
| `P07-04` | Dual simultaneous browser clients see committed database changes live via SSE stream (with safe polling fallback, reconnect refetch, distinct `pending`/`confirmed`/`failed` badges, and clean unsubscribe on logout) | `src/portal/realtime-hub.ts`, `public/poppy-portal-sync.js`, `tests/portals-e2e.test.js` | Real Chromium Playwright (2 concurrent contexts) | **PASS** |
| `P07-05` | Notification preferences & unread state, per-organization AND per-case autonomy switches, keyboard navigation (`ArrowRight` tablist, skip link, mobile no-overflow), and deferred finance notice | `public/poppy-portal-app.js`, `tests/portals-e2e.test.js` | Real Chromium Playwright | **PASS** |
| `P07-06` | Live staging Supabase Realtime verification | Awaits staging `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY` | **LIVE STAGING** | **BLOCKED (missing staging Supabase credentials)** |

---

## Prompt 08A Detailed Acceptance Checklist (Non-Financial Scope; 08B Finance Deferred)

| Check ID | Requirement | Verification Target | Mode | Status |
| --- | --- | --- | --- | --- |
| `P08A-01` | Versioned migration `20261129000800_verification_closure_and_operational_reports.sql` (`case_closure_summaries`, `close_complaint_atomic`, `reopen_or_dispute_case_atomic`, `v_ops_report_org_overview`, `v_ops_report_by_category`) passes fresh + upgrade path & org/role RLS isolation | `supabase/migrations/20261129000800_*.sql`, `tests/closure-reports.test.js` | Real PG 19 (local) | **PASS** |
| `P08A-02` | Premature or unauthorized closure of unverified repairs (missing contractor completion evidence, missing tenant confirmation/approved exception, or non-manager actor) is hard-blocked & permanently recorded in `audit_events` (`complaint.close_denied`) | `src/closure/service.ts`, `tests/closure-reports.test.js` | Real PG 19 (local) | **PASS** |
| `P08A-03` | Atomic non-financial case closure summary persists dates, resolution duration, SLA evaluation, actions timeline, private evidence references, tenant/contractor notifications, audit event, outbox event, and idempotent replay (`finance_scope_status='deferred_by_owner'`) | `src/closure/service.ts`, `supabase/migrations/20261129000800_*.sql`, `tests/closure-reports.test.js` | Real PG 19 (local) | **PASS** |
| `P08A-04` | Reopen/dispute flow supersedes active closures, stores optional `dispute_evidence`, escalates complaint & work order, opens pending manager approval, blocks immediate re-closure, and supports documented approved `exception_closure` approval pathway | `src/closure/service.ts`, `src/portal/router.ts`, `public/poppy-portal-app.js`, `tests/closure-reports.test.js` | Real PG 19 (local) | **PASS** |
| `P08A-05` | Real-DB manager operational reports (open/closed/escalated cases, avg & median resolution time, SLA compliance, reopen rate, exceptions, category breakdown) + non-financial CSV export + Playwright-verified Manager Operational Reports UI; finance deferral remains locked | `src/closure/service.ts`, `public/poppy-portal-app.js`, `tests/closure-reports.test.js`, `tests/portals-e2e.test.js` | Real PG 19 + Chromium Playwright | **PASS** |
| `P08A-06` | Live staging database closure & report verification | Awaits authorized staging Supabase `DATABASE_URL` | **LIVE STAGING** | **BLOCKED (missing staging `DATABASE_URL`)** |
