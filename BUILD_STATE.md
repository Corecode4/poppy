# Poppy Build State Ledger (`BUILD_STATE.md`)

**Last updated:** 2026-11-29  
**Current Playbook Step:** **Prompt 06 — Contractor dispatch & durable workflow (LOCAL PG 19 + INNGEST v4.27.0 SDK VERIFIED / LIVE STAGING BLOCKED ON `DATABASE_URL` & `INNGEST_*` — awaiting owner approval before Prompt 07)**  
**Safe Working Branch:** `build/platform-foundation` (branched off `poppy` baseline `3bc2efe`, incorporating `3c805a0` WAV finalization; `poppy` remains untouched as rollback point)  
**Verified Checkpoints:**
- `checkpoint/prompt-01-foundation` (`9654e28`) — Prompt 01 baseline, architecture, gap matrix, config validator, autonomy policy, adapters, CI.
- `checkpoint/prompt-02-database-rls-sync` (`c463b68`) — Prompt 02 Postgres schema (24 tables), `FORCE RLS`, private signed storage, atomic RPCs, transactional outbox, dual-org seeds, sync health.
- `checkpoint/prompt-03-agent-brain-tools` (`41b0576`) — Prompt 03 `@google/genai@3.6.1`, bounded 4-handler Master Agent, 14-tool Zod registry, injection/secret/cross-tenant/grounding guards.
- `checkpoint/prompt-04-gradium-voice-calling` (`a647fbd`) — Prompt 04 live DE/EN Gradium verification (`77` est. credits, `0` phone charges), standalone non-Vercel WebSocket Audio Gateway, org-scoped username calling, accessible DE/EN voice UI.
- `checkpoint/prompt-05-intake-triage-policy` (`f4cac69`) — Prompt 05 migration `0005` (`policy_decisions`, `intake_complaint_atomic`, `v_intake_triage_queue`), DE/EN structured intake & photo validation, deterministic 6-trade & emergency safety classifier with configurable org rules, explicit duplicate linking, and accessible DE/EN intake UI.
- `checkpoint/prompt-06-dispatch-durable-workflows` — Prompt 06 official `inngest@4.27.0` + `inngest/express` durable workflows, migration `0006` (`work_order_offers`, `workflow_runs`, `workflow_dead_letters`, version/slot booking locks, least-privilege access visibility), approved contractor selection, outbox bridge & restart recovery.

**Customer Access Status:** **DISABLED** (`FEATURE_CUSTOMER_ACCESS=false`)  
**Owner Scope Directive (2026-11-29):** Financing, invoicing, payment processing, and accounting exports are **explicitly skipped/deferred** (`FEATURE_FINANCE_MODULE=false`).

---

## 1. Prompt 06 Changes & Artifacts (Contractor Dispatch & Durable Workflow)

### Added Dependencies
- `inngest@4.27.0` (exact pinned runtime dependency; official Inngest v4 SDK & `inngest/express` serve adapter).
  - *Audit note:* `npm audit --omit=dev` shows `inngest@4.27.0` currently bundles transitive `zod@3.25.0` (advisory `GHSA-mrhx-c7xc-m3w5` on `zod < 4.6.6`), alongside the pre-existing pilot `@vercel/queue@0.11.0` transitive advisories; tracked for hardening in Prompt 09.

### Added Files
- `supabase/migrations/20261129000600_contractor_dispatch_locking_and_workflows.sql` — Extends `work_orders` & `appointments` with least-privilege `access_instructions_visible`, completion/no-show/cancel fields, `availability_slot_id`, unique active-slot index (`idx_appointments_unique_active_slot`), and adds `public.work_order_offers` (with unique single-accepted index `idx_work_order_offers_single_accepted`), `public.workflow_runs` (with no-hidden-reasoning CHECK), `public.workflow_dead_letters`, `FORCE RLS`, 5 atomic RPCs (`create_work_order_and_offer_atomic`, `respond_to_work_order_offer_atomic`, `manage_appointment_atomic`, `advance_work_order_execution_atomic`, `escalate_dispatch_exception_atomic`), and `security_invoker = true` views (`v_contractor_work_orders`, `v_manager_exception_queue`).
- `src/dispatch/contractor-selector.ts` — Deterministic approved-vendor selection filtering by approved list, active membership, trade skill, property postal service prefixes, non-expired/verified insurance, required qualification metadata, policy/skill preauthorized spend limits, and verified non-overlapping future availability slots (never invents availability).
- `src/dispatch/service.ts` — Typed wrappers for offer creation (default strictly `in_app` to authorized registered contractors), offer accept/decline/expire, appointment confirm/reschedule/cancel/no-show, work order execution (`in_progress` → `awaiting_verification` with completion evidence → `resolved`, blocking contractor self-verification), escalation, least-privilege contractor inbox, manager exception queue, and dead-letter replay.
- `src/dispatch/inngest-client.ts` — Official `Inngest` v4.27.0 client with environment-specific `eventKey`/`signingKey`/`signingKeyFallback` and typed `eventType(...)` schemas.
- `src/dispatch/inngest-workflows.ts` — Durable `executeContractorDispatchWorkflow` + 3 official `inngest.createFunction(...)` workflows (`poppy-contractor-dispatch-workflow` with `idempotency`, bounded per-org/per-complaint `concurrency`, `retries: 4`, `step.waitForEvent` deadlines, and `onFailure` dead-lettering; `poppy-outbox-reconciler` cron + event trigger; `poppy-dead-letter-recovery`).
- `src/dispatch/outbox-dispatcher.ts` — `reconcileOutboxToInngest` bridge forwarding committed `transactional_outbox` events with stable idempotency keys & persisted external references, plus `resumeInterruptedWorkflows` crash/restart durable checkpoint recovery.
- `src/dispatch/router.ts` & `src/dispatch/index.ts` — Official `inngest/express` `serve(...)` middleware mounted at `/api/inngest` (enforcing signed requests via `x-inngest-signature` when `INNGEST_SIGNING_KEY` is configured) and authenticated `/api/dispatch/*` operational endpoints.
- `scripts/verify-inngest.mjs` — Credential & readiness check (`npm run inngest:verify`, exits cleanly with code `2` reporting blocker when live `INNGEST_EVENT_KEY`/`INNGEST_SIGNING_KEY` are absent).
- `tests/dispatch-workflows.test.js` — 6 real PostgreSQL 19 + Express + Inngest v4 test suites proving migration `0006` upgrade, all contractor selection filters, end-to-end offer/accept/reschedule/confirm/least-privilege access unlock+revoke/completion evidence/resolve, forced timeout + decline fallback + escalation to Manager Exception Queue (zero fabricated appointments), concurrent slot double-booking race protection, crash/restart durable recovery, dead-letter replay, and cryptographic `x-inngest-signature` enforcement on `/api/inngest`.

### Modified Files
- `package.json` & `package-lock.json` — Added exact `inngest@4.27.0` and `inngest:verify` script.
- `src/adapters/types.ts`, `src/adapters/inngest.ts`, `src/adapters/registry.ts` — Wired official `Inngest` client into `createInngestAdapter` with honest `live`/`mock`/`disabled`/`unconfigured` modes and external receipt references.
- `src/db/types.ts` — Added `WorkOrderOfferRow`, `WorkflowRunRow`, `WorkflowDeadLetterRow`, and extended `WorkOrderRow`/`AppointmentRow` types.
- `src/index.ts` — Re-exported `src/dispatch/index.ts`.
- `server/app.js` — Mounted `/api/inngest` (`inngest/express` `serve`) and `/api/dispatch` preserving all existing Poppy endpoints.
- `tests/intake-triage-policy.test.js` — Scoped Prompt 05 upgrade test explicitly to `0004 → 0005` so subsequent migrations remain cleanly isolated.
- `acceptance-matrix.md` & `BUILD_STATE.md` — Updated Prompt 06 verification ledger and migration table.

---

## 2. Versioned Migration Ledger (6 Migrations on Disk)

| Migration ID | Local PG 19 (Fresh) | Local PG 19 (Upgrade) | Live Staging Supabase |
| --- | --- | --- | --- |
| `20261129000100_foundation_core_schema` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000200_rls_and_private_storage` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000300_atomic_rpcs_outbox_and_sync_health` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000400_sync_health_indexes_and_tool_call_rpc` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000500_intake_triage_policy_and_escalation` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000600_contractor_dispatch_locking_and_workflows` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |

---

## 3. Exact Commands & Observed Verification Results

| Command | Result | Mode | Details |
| --- | --- | --- | --- |
| `npm run lint` | **PASS** (exit `0`) | Local | 0 errors, 0 warnings across `src/`, `server/`, `api/`, `netlify/`, `scripts/`, `tests/`. |
| `npm run typecheck` | **PASS** (exit `0`) | Local | Strict TypeScript check passed with 0 errors. |
| `npm run build` | **PASS** (exit `0`) | Local | Clean emit to `dist/`. |
| `npm test` | **PASS** (exit `0`) | **Local + Real PG 19 + Local WS + Real Inngest Express** | **41 / 41 tests passed** (`13` baseline Poppy + `5` Prompt 01 + `4` Prompt 02 + `5` Prompt 03 + `4` Prompt 04 + `4` Prompt 05 + `6` Prompt 06 dispatch/workflow tests; 0 failures). |
| `npm run inngest:verify` | **BLOCKER** (exit `2`) | Live Staging Check | Honestly reports missing `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY` for live staging without faking live connectivity. |

---

## 4. Remaining Risks & Open Blockers

1. **Missing staging Supabase (`DATABASE_URL`), Gemini (`GEMINI_API_KEY`), and Inngest (`INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`) credentials** remain the live-staging blockers for Prompts 02, 03, 05, and 06; all 6 versioned migrations, RLS policies, atomic RPCs, and Inngest v4 HTTP signing/workflows are fully verified locally against real PostgreSQL 19.
2. **Transitive dependency advisories:** Pre-existing `@vercel/queue@0.11.0` (`minimatch` + `@vercel/cli-config` `zod`) plus `inngest@4.27.0` bundled `zod@3.25.0` (`GHSA-mrhx-c7xc-m3w5`); tracked for dependency audit & remediation in Prompt 09.
3. **Gradium Studio balance/EU-pinning check** and **hosted Audio Gateway + commercial web hosting (non-Vercel Hobby)** remain tracked for Prompts 09–10.

---

## 5. Next Step

**Awaiting explicit owner confirmation** to proceed to **Prompt 07 — Customer portals & live operations** (responsive, accessible DE/EN Tenant, Contractor, and Manager portals preserving existing Poppy visual identity; search, filters, pagination, loading/empty/error states, mobile keyboard nav; authorized live sync / safe polling fallback unsubscribing on logout & refetching on reconnect; DB as source of truth with pending/confirmed/failed states; notification preferences & unread state; per-org and per-case autonomy switch; demo fixtures isolated from customer accounts; Playwright desktop & mobile E2E role-based journeys).
