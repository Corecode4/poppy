# Poppy Build State Ledger (`BUILD_STATE.md`)

**Last updated:** 2026-11-29  
**Current Playbook Step:** **Prompt 09 — Reliability, privacy & security hardening (LOCAL PG 19 + CHROMIUM PLAYWRIGHT + BACKUP/RESTORE DRILL + 20x CONCURRENCY BENCHMARK VERIFIED / OPEN UPSTREAM TRANSITIVE `zod` ADVISORY & LIVE STAGING BLOCKERS RECORDED HONESTLY — awaiting owner approval before Prompt 10)**  
**Safe Working Branch:** `build/platform-foundation` (branched off `poppy` baseline `3bc2efe`, incorporating `3c805a0` WAV finalization; `poppy` remains untouched as rollback point)  
**Verified Checkpoints:**
- `checkpoint/prompt-01-foundation` (`9654e28`) — Prompt 01 baseline, architecture, gap matrix, config validator, autonomy policy, adapters, CI.
- `checkpoint/prompt-02-database-rls-sync` (`c463b68`) — Prompt 02 Postgres schema (24 tables), `FORCE RLS`, private signed storage, atomic RPCs, transactional outbox, dual-org seeds, sync health.
- `checkpoint/prompt-03-agent-brain-tools` (`41b0576`) — Prompt 03 `@google/genai@3.6.1`, bounded 4-handler Master Agent, 14-tool Zod registry, injection/secret/cross-tenant/grounding guards.
- `checkpoint/prompt-04-gradium-voice-calling` (`a647fbd`) — Prompt 04 live DE/EN Gradium verification (`77` est. credits, `0` phone charges), standalone non-Vercel WebSocket Audio Gateway, org-scoped username calling, accessible DE/EN voice UI.
- `checkpoint/prompt-05-intake-triage-policy` (`f4cac69`) — Prompt 05 migration `0005` (`policy_decisions`, `intake_complaint_atomic`, `v_intake_triage_queue`), DE/EN structured intake & photo validation, deterministic 6-trade & emergency safety classifier with configurable org rules, explicit duplicate linking, and accessible DE/EN intake UI.
- `checkpoint/prompt-06-dispatch-durable-workflows` (`b616616`) — Prompt 06 official `inngest@4.27.0` + `inngest/express` durable workflows, migration `0006` (`work_order_offers`, `workflow_runs`, `workflow_dead_letters`, version/slot booking locks, least-privilege access visibility), approved contractor selection, outbox bridge & restart recovery.
- `checkpoint/prompt-07-customer-portals` (`827a3ec`) — Prompt 07 migration `0007` (`notification_preferences`, `organization_invites`, `case_feedback`, DB demo-vs-customer isolation trigger, `v_manager_sla_dashboard`), unified `/api/portal/*` + SSE live-sync hub with safe polling fallback, responsive accessible DE/EN Tenant/Contractor/Manager portals preserving Poppy visual identity, and real Chromium Playwright desktop/mobile/dual-client E2E suite.
- `checkpoint/prompt-08a-verification-closure-reports` (`002ad3a`) — Prompt 08A (Non-Financial Scope) migration `0008` (`case_closure_summaries`, `close_complaint_atomic`, `reopen_or_dispute_case_atomic`, `v_ops_report_org_overview`, `v_ops_report_by_category`), premature-closure prevention & audit trail, reopen/dispute, approved exception closure, and real-DB operational reports & CSV (`Prompt 08B Finance` strictly deferred).
- `checkpoint/prompt-09-security-privacy-reliability` — Prompt 09 adversarial security audit & hardening (strict CSP with zero inline scripts, CSRF origin/fetch-site guard, rate limiting, SSRF outbound URL guard, secret scanner, `minimatch@11.0.9` override), redacted structured telemetry with `X-Trace-Id`, usage budgets & live kill switches, migration `0009` GDPR Art. 15 DSAR export / Art. 17 erasure / operational retention purge, SHA-256 verified PostgreSQL backup/restore drill, full synthetic lifecycle & observed 20-concurrency benchmark, `security-threat-model.md`, and `gdpr-privacy-compliance.md`.

**Customer Access Status:** **DISABLED** (`FEATURE_CUSTOMER_ACCESS=false`)  
**Owner Scope Directive (2026-11-29):** Financing, invoicing, payment processing, and accounting exports are **explicitly skipped/deferred** (`FEATURE_FINANCE_MODULE=false`, `finance_scope_status='deferred_by_owner'`).

---

## 1. Prompt 09 Changes & Artifacts (Reliability, Privacy & Security Hardening)

### Added Files
- `supabase/migrations/20261129000900_gdpr_dsar_and_security_hardening.sql` — Adds `public.privacy_requests` (`FORCE RLS`), GDPR Art. 15 atomic access/export RPC `public.export_user_personal_data_atomic`, GDPR Art. 17 retention-safe erasure/anonymization RPC `public.anonymize_user_personal_data_atomic`, and operational retention purge RPC `public.purge_expired_operational_data`.
- `src/security/redaction.ts`, `src/security/ssrf-guard.ts`, `src/security/secret-scanner.ts`, `src/security/telemetry.ts`, `src/security/http-hardening.ts`, `src/security/index.ts` — Deep secret/PII redaction, SSRF outbound URL validator, repository secret scanner, `PlatformTelemetry` (route latency p50/p95/p99, daily AI token & Gradium credit budget ceilings, workflow/outbox health alerts), `X-Trace-Id` middleware, CSRF origin/fetch-site guard, fixed-window rate limiter (`429` + `Retry-After`), and strict zero-inline-script Helmet CSP options.
- `src/privacy/service.ts`, `src/privacy/router.ts`, `src/privacy/index.ts` — Authenticated `/api/privacy/*` DSAR export, Art. 17 erasure, privacy request ledger, and manager retention purge endpoints.
- `src/reliability/backup-restore.ts`, `src/reliability/pilot-benchmark.ts`, `src/reliability/index.ts` — Deterministic SHA-256 logical PostgreSQL backup/restore verifier across all 33 operational tables + 20-concurrency synthetic maintenance lifecycle benchmark engine.
- `scripts/secret-scan.mjs`, `scripts/backup-restore-drill.mjs`, `scripts/run-pilot-benchmark.mjs` — CLI automation scripts (`npm run security:secret-scan`, `npm run drill:backup-restore`, `npm run benchmark:pilot`).
- `public/poppy-intake-page.js`, `public/poppy-voice-call-page.js` — Extracted page scripts so strict `script-src 'self'` CSP runs across 100% of HTML pages with zero `'unsafe-inline'` scripts.
- `tests/security-hardening.test.js`, `tests/gdpr-privacy-backup.test.js`, `tests/reliability-load.test.js` — 8 new automated adversarial security, GDPR DSAR/erasure, backup/restore drill, full synthetic lifecycle, and 20-concurrency pilot benchmark tests.
- `security-threat-model.md` & `gdpr-privacy-compliance.md` — Complete STRIDE threat model, observed security/load/restore evidence, GDPR data inventory, DPA/subprocessor checklist, AI disclosure, 72-hour breach runbook, legal-review flags (zero self-certification), and commercial plan/cost assumptions.

### Modified Files
- `package.json` & `package-lock.json` — Added `overrides.minimatch = "11.0.9"` (eliminated moderate `GHSA-g3hv-75wg-m249`), added `security:secret-scan`, `drill:backup-restore`, `benchmark:pilot` scripts, and included secret scan in `npm run verify`.
- `server/app.js` — Enabled strict Helmet CSP, `X-Trace-Id`, CSRF origin/fetch-site guard, API rate limiter, redacted error handler, `GET /api/platform/telemetry`, `POST /api/platform/kill-switches`, and `/api/privacy`.
- `src/config/env.ts` — Wired SSRF outbound URL validation for provider endpoints (blocks cloud metadata everywhere; blocks private/loopback/cleartext outside `local`).
- `src/agent/tools.ts` — Hardened emergency hazard classifier after Prompt 09 adversarial lifecycle testing caught `"gas smell"` phrasing (`gas smell/odor/hissing`, `carbon monoxide`, `smoke alarm`, `burning outlet`, `water gushing`).
- `src/db/client.ts` & `src/index.ts` — Refined `PgliteTransactionLike` type and re-exported `security`, `privacy`, and `reliability`.
- `public/poppy-intake.html`, `public/poppy-voice-call.html`, `tests/agent-brain.test.js`, `tests/dispatch-workflows.test.js` — Removed inline scripts for strict CSP and tagged two synthetic test fixture secret strings.
- `acceptance-matrix.md` & `BUILD_STATE.md` — Updated Prompt 09 ledger, observed metrics, and open launch gates.

---

## 2. Versioned Migration Ledger (9 Migrations on Disk)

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
| `20261129000900_gdpr_dsar_and_security_hardening` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |

---

## 3. Exact Commands & Observed Verification Results

| Command | Result | Mode | Details |
| --- | --- | --- | --- |
| `npm run lint` | **PASS** (exit `0`) | Local | 0 errors, 0 warnings across `src/`, `server/`, `api/`, `netlify/`, `scripts/`, `tests/`. |
| `npm run typecheck` | **PASS** (exit `0`) | Local | Strict TypeScript check passed with 0 errors. |
| `npm run build` | **PASS** (exit `0`) | Local | Clean emit to `dist/`. |
| `npm run security:secret-scan` | **PASS** (exit `0`) | Local | **169 files scanned, 0 findings**. |
| `npm audit --omit=dev` | **4 high, 0 moderate, 0 critical** | Local | Moderate `minimatch` fixed via `11.0.9` override; remaining 4 paths are upstream transitive `zod@3.25.76` (`GHSA-mrhx-c7xc-m3w5`) inside `inngest@4.27.0` & legacy `@vercel/queue@0.11.0`. Direct app code runs patched `zod@4.6.7`. |
| `npm run drill:backup-restore` | **PASS** (exit `0`) | Real PG 19 (local) | 9 migrations, **33/33 tables**, **45/45 rows** restored in **`280.91 ms`**, SHA-256 verified, tamper rejected, RLS intact. |
| `npm run benchmark:pilot` | **PASS** (exit `0`) | Real PG 19 (local synthetic) | **20/20 concurrent lifecycles (100%)**, `547.04 ms` wall-clock (**`36.56`/sec**), `p50: 522.01 ms`, **`p95: 541.71 ms`**, `p99: 543.56 ms`, `0` double bookings, `0` duplicate closures. |
| `npm test` | **PASS** (exit `0`) | **Local + Real PG 19 + Chromium Playwright + WS + Inngest** | **54 / 54 tests passed** (0 failures, 0 skipped). |

---

## 4. Remaining Risks & Open Launch Blockers (Failed Gates Block Customer Launch)

1. **Missing staging credentials & hosted deployment targets:** Staging Supabase (`DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`), Gemini (`GEMINI_API_KEY` + paid-tier billing confirmation), Inngest (`INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`), commercial web hosting (non-Vercel Hobby), and persistent EU Audio Gateway container target remain unprovisioned.
2. **Upstream transitive dependency advisory (`GHSA-mrhx-c7xc-m3w5`):** `inngest@4.27.0` and legacy `@vercel/queue@0.11.0` bundle `zod@3.25.76` (`high`). Mitigated in enabled routes by direct `zod@4.6.7`, HMAC-SHA256 `/api/inngest` signature auth, and 6 MB payload cap, but remains an explicitly tracked release gate item until upstream updates (or legacy `@vercel/queue` removal).
3. **Qualified Legal / DPO Review Required (No Self-Certification):** Signed DPAs (Supabase, Google Gemini Paid Tier, Gradium, Inngest, EU host), Controller/Processor AVV templates, final DE/EN Privacy Notice (`Datenschutzerklärung`), retention periods (`BGB`/`HGB`), and EU AI Act Art. 50 disclosure wording require sign-off from qualified legal counsel before customer onboarding.
4. **Local Archive Hygiene Note:** Gitignored local folder `poppy-private-archive/` is excluded from git; an initial pre-filter scan flagged a `gradium_api_key` pattern at `poppy-private-archive/tests/gradium.test.js:9` (never read/printed). Owner should inspect/scrub that local archive file.
5. **Gradium Commercial Balance & EU Residency Check:** Verify remaining credit balance, commercial terms, and EU endpoint pinning in Gradium Studio.

---

## 5. Next Step

**Awaiting explicit owner confirmation** to proceed to **Prompt 10 — Release candidate, deployment & handover** (review `BUILD_STATE.md` & `acceptance-matrix.md` against the repo, pin reviewed dependencies, clean Git status, fresh `npm ci`, full lint/typecheck/unit/integration/E2E/security/build verification, backward-compatible migration & rollback runbook, setup/onboarding guide, provider quota/cost table, clear go/no-go checklist, and honest staging deployment/blocker handover without ever claiming production readiness while launch gates remain open).
