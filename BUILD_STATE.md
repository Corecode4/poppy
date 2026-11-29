# Poppy Build State Ledger (`BUILD_STATE.md`)

**Last updated:** 2026-11-29  
**Current Playbook Step:** **Prompt 08A — Verification, closure & non-financial operational reports (LOCAL PG 19 + REAL CHROMIUM PLAYWRIGHT VERIFIED / LIVE STAGING BLOCKED ON `DATABASE_URL` — Prompt 08B Finance strictly DEFERRED per owner directive — awaiting owner approval before Prompt 09)**  
**Safe Working Branch:** `build/platform-foundation` (branched off `poppy` baseline `3bc2efe`, incorporating `3c805a0` WAV finalization; `poppy` remains untouched as rollback point)  
**Verified Checkpoints:**
- `checkpoint/prompt-01-foundation` (`9654e28`) — Prompt 01 baseline, architecture, gap matrix, config validator, autonomy policy, adapters, CI.
- `checkpoint/prompt-02-database-rls-sync` (`c463b68`) — Prompt 02 Postgres schema (24 tables), `FORCE RLS`, private signed storage, atomic RPCs, transactional outbox, dual-org seeds, sync health.
- `checkpoint/prompt-03-agent-brain-tools` (`41b0576`) — Prompt 03 `@google/genai@3.6.1`, bounded 4-handler Master Agent, 14-tool Zod registry, injection/secret/cross-tenant/grounding guards.
- `checkpoint/prompt-04-gradium-voice-calling` (`a647fbd`) — Prompt 04 live DE/EN Gradium verification (`77` est. credits, `0` phone charges), standalone non-Vercel WebSocket Audio Gateway, org-scoped username calling, accessible DE/EN voice UI.
- `checkpoint/prompt-05-intake-triage-policy` (`f4cac69`) — Prompt 05 migration `0005` (`policy_decisions`, `intake_complaint_atomic`, `v_intake_triage_queue`), DE/EN structured intake & photo validation, deterministic 6-trade & emergency safety classifier with configurable org rules, explicit duplicate linking, and accessible DE/EN intake UI.
- `checkpoint/prompt-06-dispatch-durable-workflows` (`b616616`) — Prompt 06 official `inngest@4.27.0` + `inngest/express` durable workflows, migration `0006` (`work_order_offers`, `workflow_runs`, `workflow_dead_letters`, version/slot booking locks, least-privilege access visibility), approved contractor selection, outbox bridge & restart recovery.
- `checkpoint/prompt-07-customer-portals` (`827a3ec`) — Prompt 07 migration `0007` (`notification_preferences`, `organization_invites`, `case_feedback`, DB demo-vs-customer isolation trigger, `v_manager_sla_dashboard`), unified `/api/portal/*` + SSE live-sync hub with safe polling fallback, responsive accessible DE/EN Tenant/Contractor/Manager portals preserving Poppy visual identity, and real Chromium Playwright desktop/mobile/dual-client E2E suite.
- `checkpoint/prompt-08a-verification-closure-reports` — Prompt 08A (Non-Financial Scope) migration `0008` (`case_closure_summaries`, `close_complaint_atomic`, `reopen_or_dispute_case_atomic`, `v_ops_report_org_overview`, `v_ops_report_by_category`), premature-closure prevention & permanent denied-attempt audit trail, reopen/dispute escalation & superseding, approved manager exception closure pathway, and real-DB non-financial manager operational reports & CSV export (`Prompt 08B Finance` strictly deferred).

**Customer Access Status:** **DISABLED** (`FEATURE_CUSTOMER_ACCESS=false`)  
**Owner Scope Directive (2026-11-29):** Financing, invoicing, payment processing, and accounting exports are **explicitly skipped/deferred** (`FEATURE_FINANCE_MODULE=false`, `finance_scope_status='deferred_by_owner'`).

---

## 1. Prompt 08A Changes & Artifacts (Verification, Closure & Non-Financial Operational Reports)

### Added Files
- `supabase/migrations/20261129000800_verification_closure_and_operational_reports.sql` — Adds `public.case_closure_summaries` (`FORCE RLS`, `finance_scope_status = 'deferred_by_owner'`, partial unique active-summary index), atomic RPC `public.close_complaint_atomic(...)` (enforcing contractor completion evidence + tenant verification OR approved `exception_closure` approval + zero unresolved reopen/dispute; compiling `actions_timeline`, `evidence_references`, `resolution_duration_minutes`, `sla_met`; recording status event, tenant/contractor notifications, audit event, and outbox atomically), atomic RPC `public.reopen_or_dispute_case_atomic(...)` (superseding active closures, attaching optional `dispute_evidence`, logging `case_feedback`, escalating complaint & work order, opening pending manager approval, notifying managers, auditing & emitting outbox), and `security_invoker = true` non-financial report views `public.v_ops_report_org_overview` & `public.v_ops_report_by_category`.
- `src/closure/service.ts`, `src/closure/router.ts`, `src/closure/index.ts` — Exception closure approval workflow (`requestExceptionClosureApproval`, `approveExceptionClosure`), `closeVerifiedComplaint` (including permanent `complaint.close_denied` audit events outside rolled-back transactions), `reopenOrDisputeComplaint`, `getCaseClosureSummary`, `getManagerOperationalReports`, strictly non-financial RFC 4180 CSV exporter `formatOperationalReportCsv`, and Express router mounted at `/api/closure`.
- `tests/closure-reports.test.js` — 3 comprehensive real PostgreSQL 19 test suites covering migration `0008` upgrade & org/role isolation, premature closure blocking & permanent audit trail + finance deferral lock, and full E2E verified completion -> atomic non-financial closure summary -> idempotent duplicate replay -> reopen/dispute blocking re-closure -> pending vs approved manager exception closure -> real-DB operational reports & non-financial CSV export.

### Modified Files
- `src/db/types.ts` — Added `CaseClosureSummaryRow`, `OpsReportOverviewRow`, `OpsReportCategoryRow`.
- `src/index.ts` — Re-exported `src/closure/index.ts`.
- `server/app.js` — Mounted `/api/closure`.
- `src/portal/router.ts` — Added `GET /api/portal/manager/reports` (JSON + `?format=csv`), `POST /api/portal/manager/cases/:complaintId/close`, `POST /api/portal/cases/:complaintId/reopen-dispute`, `GET /api/portal/cases/:complaintId/closure-summary` with live SSE broadcast.
- `public/poppy-portal-i18n.js` & `public/poppy-portal-app.js` — Added Manager "Operational Reports" / "Betriebsberichte" tab with live DB KPIs, category breakdown table, CSV export link, deferred-finance notice, Manager "Close verified case" control in Case Detail, and wired Tenant "Reopen / Dispute" to `POST /api/portal/cases/:id/reopen-dispute` (including reopened closed cases).
- `tests/portals-e2e.test.js` — Extended Playwright Manager tab verification loop to include `'reports'`.
- `acceptance-matrix.md` & `BUILD_STATE.md` — Updated Prompt 08A verification ledger and migration table.

---

## 2. Versioned Migration Ledger (8 Migrations on Disk)

| Migration ID | Local PG 19 (Fresh) | Local PG 19 (Upgrade) | Live Staging Supabase |
| --- | --- | --- | --- |
| `20261129000100_foundation_core_schema` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000200_rls_and_private_storage` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000300_atomic_rpcs_outbox_and_sync_health` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000400_sync_health_indexes_and_tool_call_rpc` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000500_intake_triage_policy_and_escalation` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000600_contractor_dispatch_locking_and_workflows` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000700_portal_preferences_invites_and_live_ops` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000800_verification_closure_and_operational_reports` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |

---

## 3. Exact Commands & Observed Verification Results

| Command | Result | Mode | Details |
| --- | --- | --- | --- |
| `npm run lint` | **PASS** (exit `0`) | Local | 0 errors, 0 warnings across `src/`, `server/`, `api/`, `netlify/`, `scripts/`, `tests/`. |
| `npm run typecheck` | **PASS** (exit `0`) | Local | Strict TypeScript check passed with 0 errors. |
| `npm run build` | **PASS** (exit `0`) | Local | Clean emit to `dist/`. |
| `npm test` | **PASS** (exit `0`) | **Local + Real PG 19 + Real Chromium Playwright + Local WS + Inngest Express** | **46 / 46 tests passed** (`13` baseline Poppy + `5` Prompt 01 + `4` Prompt 02 + `5` Prompt 03 + `4` Prompt 04 + `4` Prompt 05 + `6` Prompt 06 + `2` Prompt 07 + `3` Prompt 08A suites; 0 failures, 0 skipped; 37.9 s). |

---

## 4. Remaining Risks & Open Blockers

1. **Missing staging Supabase (`DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`), Gemini (`GEMINI_API_KEY`), and Inngest (`INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`) credentials** remain the live-staging blockers; all 8 migrations, RLS policies, closure/report RPCs & views, portal APIs, SSE live sync, and Playwright desktop/mobile E2E journeys are verified locally against real PostgreSQL 19.
2. **Transitive dependency advisories:** Pre-existing `@vercel/queue@0.11.0` (`minimatch` + `@vercel/cli-config` `zod`) plus `inngest@4.27.0` bundled `zod@3.25.0`; scheduled for Prompt 09 security audit & hardening.
3. **Gradium Studio balance/EU-pinning check** and **hosted Audio Gateway + commercial web hosting (non-Vercel Hobby)** remain tracked for Prompts 09–10.
4. **Prompt 08B (Finance, invoicing, payment execution, accounting exports)** remains **DEFERRED** per owner directive (`FEATURE_FINANCE_MODULE=false`).

---

## 5. Next Step

**Awaiting explicit owner confirmation** to proceed to **Prompt 09 — Reliability, privacy & security hardening** (adversarial security audit across auth/sessions/RLS/storage/tools/webhooks/XSS/CSRF/SSRF/rate-limits/dependencies, threat model, automated negative & race/outage tests, redacted structured telemetry with trace IDs & kill switches, automated PostgreSQL backup/restore drill, synthetic E2E lifecycle & observed concurrency benchmark, and GDPR data inventory/DSAR export-delete/retention/DPA/incident compliance package with legal review items honestly flagged).
