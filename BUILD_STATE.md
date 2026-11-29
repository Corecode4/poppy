# Poppy Build State Ledger (`BUILD_STATE.md`)

**Last updated:** 2026-11-29  
**Current Playbook Step:** **Prompt 07 — Customer portals & live operations (LOCAL PG 19 + REAL CHROMIUM PLAYWRIGHT DESKTOP/MOBILE/DUAL-CLIENT E2E VERIFIED / LIVE STAGING BLOCKED ON `DATABASE_URL` — awaiting owner approval before Prompt 08A)**  
**Safe Working Branch:** `build/platform-foundation` (branched off `poppy` baseline `3bc2efe`, incorporating `3c805a0` WAV finalization; `poppy` remains untouched as rollback point)  
**Verified Checkpoints:**
- `checkpoint/prompt-01-foundation` (`9654e28`) — Prompt 01 baseline, architecture, gap matrix, config validator, autonomy policy, adapters, CI.
- `checkpoint/prompt-02-database-rls-sync` (`c463b68`) — Prompt 02 Postgres schema (24 tables), `FORCE RLS`, private signed storage, atomic RPCs, transactional outbox, dual-org seeds, sync health.
- `checkpoint/prompt-03-agent-brain-tools` (`41b0576`) — Prompt 03 `@google/genai@3.6.1`, bounded 4-handler Master Agent, 14-tool Zod registry, injection/secret/cross-tenant/grounding guards.
- `checkpoint/prompt-04-gradium-voice-calling` (`a647fbd`) — Prompt 04 live DE/EN Gradium verification (`77` est. credits, `0` phone charges), standalone non-Vercel WebSocket Audio Gateway, org-scoped username calling, accessible DE/EN voice UI.
- `checkpoint/prompt-05-intake-triage-policy` (`f4cac69`) — Prompt 05 migration `0005` (`policy_decisions`, `intake_complaint_atomic`, `v_intake_triage_queue`), DE/EN structured intake & photo validation, deterministic 6-trade & emergency safety classifier with configurable org rules, explicit duplicate linking, and accessible DE/EN intake UI.
- `checkpoint/prompt-06-dispatch-durable-workflows` (`b616616`) — Prompt 06 official `inngest@4.27.0` + `inngest/express` durable workflows, migration `0006` (`work_order_offers`, `workflow_runs`, `workflow_dead_letters`, version/slot booking locks, least-privilege access visibility), approved contractor selection, outbox bridge & restart recovery.
- `checkpoint/prompt-07-customer-portals` — Prompt 07 migration `0007` (`notification_preferences`, `organization_invites`, `case_feedback`, DB demo-vs-customer isolation trigger, `v_manager_sla_dashboard`), unified `/api/portal/*` + SSE live-sync hub with safe polling fallback, responsive accessible DE/EN Tenant/Contractor/Manager portals preserving Poppy visual identity, and real Chromium Playwright desktop/mobile/dual-client E2E suite.

**Customer Access Status:** **DISABLED** (`FEATURE_CUSTOMER_ACCESS=false`)  
**Owner Scope Directive (2026-11-29):** Financing, invoicing, payment processing, and accounting exports are **explicitly skipped/deferred** (`FEATURE_FINANCE_MODULE=false`).

---

## 1. Prompt 07 Changes & Artifacts (Customer Portals & Live Operations)

### Added Dev Dependencies
- `playwright-core@1.65.1` (exact pinned `devDependency` only — zero new production vulnerabilities; executes real headless Chromium/Chrome E2E tests).

### Added Files
- `supabase/migrations/20261129000700_portal_preferences_invites_and_live_ops.sql` — Adds `profiles.is_demo_account` + trigger `trg_memberships_demo_isolation` preventing demo accounts from ever entering real customer organizations, `public.notification_preferences`, `public.organization_invites`, `public.case_feedback` (all with `FORCE RLS`), and `public.v_manager_sla_dashboard` (`security_invoker = true`).
- `src/portal/realtime-hub.ts` — Organization-scoped SSE broadcast hub (`PortalRealtimeHub`) emitting lightweight invalidation signals strictly AFTER PostgreSQL commit so clients refetch authoritative RLS-scoped state, cleanly unsubscribing on logout/disconnect.
- `src/portal/service.ts`, `src/portal/router.ts`, `src/portal/index.ts` — Unified server-authoritative portal backend (`/api/portal/*`) with server-derived membership resolution, strict cross-role `403` enforcement, DB-backed search/filter/pagination, messaging, evidence upload, tenant verification/reopen/feedback, contractor inbox/availability/offers/execution, manager SLA dashboard, org & per-case autonomy switches, properties/units, invites/memberships, vendor directory, policy/budget editor, exception queue decisions/replays, manual status override, and audit trail.
- `public/poppy-portal.html`, `public/poppy-portal.css`, `public/poppy-portal-i18n.js`, `public/poppy-portal-sync.js`, `public/poppy-portal-app.js` — Responsive, accessible DE/EN Tenant (`/portal/tenant`), Contractor (`/portal/contractor`), and Manager (`/portal/manager`) portals preserving Poppy's plum/ivory visual identity, keyboard arrow navigation, skip-link, zero `localStorage` business records, distinct `pending`/`confirmed`/`failed` mutation banners, SSE live sync + safe polling fallback + reconnect refetch + logout unsubscribe, and zero placeholder buttons (finance/invoicing explicitly noted as deferred).
- `tests/portals-e2e.test.js` — Migration `0007` upgrade + demo-isolation trigger test AND real Chromium Playwright E2E suite verifying mobile `390×844` Tenant journey, desktop `1280×800` Contractor & Manager journeys, cross-role UI & API `403` denials, per-org & per-case autonomy switches, dual simultaneous browser client live sync, zero placeholder buttons, keyboard accessibility, and logout SSE unsubscribe.

### Modified Files
- `package.json` & `package-lock.json` — Added exact `playwright-core` devDependency.
- `src/db/types.ts` — Added `NotificationPreferenceRow`, `OrganizationInviteRow`, `CaseFeedbackRow`.
- `src/index.ts` — Re-exported `src/portal/index.ts`.
- `server/app.js` — Mounted `/api/portal`, `/portal`, `/portal/tenant`, `/portal/contractor`, `/portal/manager`, wired `PortalRealtimeHub`, and added optional `postgresExecutor` injection for real-Postgres local/E2E runs while preserving all legacy Poppy endpoints and pages.
- `acceptance-matrix.md` & `BUILD_STATE.md` — Updated Prompt 07 verification ledger and migration table.

---

## 2. Versioned Migration Ledger (7 Migrations on Disk)

| Migration ID | Local PG 19 (Fresh) | Local PG 19 (Upgrade) | Live Staging Supabase |
| --- | --- | --- | --- |
| `20261129000100_foundation_core_schema` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000200_rls_and_private_storage` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000300_atomic_rpcs_outbox_and_sync_health` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000400_sync_health_indexes_and_tool_call_rpc` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000500_intake_triage_policy_and_escalation` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000600_contractor_dispatch_locking_and_workflows` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000700_portal_preferences_invites_and_live_ops` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |

---

## 3. Exact Commands & Observed Verification Results

| Command | Result | Mode | Details |
| --- | --- | --- | --- |
| `npm run lint` | **PASS** (exit `0`) | Local | 0 errors, 0 warnings across `src/`, `server/`, `api/`, `netlify/`, `scripts/`, `tests/`. |
| `npm run typecheck` | **PASS** (exit `0`) | Local | Strict TypeScript check passed with 0 errors. |
| `npm run build` | **PASS** (exit `0`) | Local | Clean emit to `dist/`. |
| `npm test` | **PASS** (exit `0`) | **Local + Real PG 19 + Real Chromium Playwright + Local WS + Inngest Express** | **43 / 43 tests passed** (`13` baseline Poppy + `5` Prompt 01 + `4` Prompt 02 + `5` Prompt 03 + `4` Prompt 04 + `4` Prompt 05 + `6` Prompt 06 + `2` Prompt 07 migration & Playwright E2E suites; 0 failures). |

---

## 4. Remaining Risks & Open Blockers

1. **Missing staging Supabase (`DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`), Gemini (`GEMINI_API_KEY`), and Inngest (`INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`) credentials** remain the live-staging blockers; all 7 migrations, RLS policies, portal APIs, SSE live sync, and Playwright desktop/mobile E2E journeys are verified locally against real PostgreSQL 19.
2. **Transitive dependency advisories:** Pre-existing `@vercel/queue@0.11.0` (`minimatch` + `@vercel/cli-config` `zod`) plus `inngest@4.27.0` bundled `zod@3.25.0`; tracked for Prompt 09 security hardening.
3. **Gradium Studio balance/EU-pinning check** and **hosted Audio Gateway + commercial web hosting (non-Vercel Hobby)** remain tracked for Prompts 09–10.

---

## 5. Next Step

**Awaiting explicit owner confirmation** to proceed to **Prompt 08A — Verification, closure & non-financial operational reports** (physical completion verification collecting contractor evidence + tenant confirmation or approved manager exception; reopen/dispute handling preventing premature closure; atomic non-financial case closure summary with dates, actions, and evidence references + notification + audit event; and real DB manager operational reports for open cases, resolution time, SLA compliance, and exceptions — with all financing/invoicing/payment execution kept strictly disabled per owner directive).
