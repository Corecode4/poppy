# Poppy Build State Ledger (`BUILD_STATE.md`)

## Operator sign-in and worker maps, 30 November 2026

- The hosted operator and worker sign-in layouts were checked at 320, 390 and 1440 px. The live operator password and logout passed. A disposable worker passed invitation, passkey enrollment, returning sign-in, logout and invitation replay rejection.
- Worker 1.0.27 uses the same signed app identity as 1.0.26. The Android Workday opens the web worker’s Home, Tasks, Map, Messages and Settings. Scheduled visits show the task and offer directions when the operator has saved an address. The demo map remains available.
- The signed Worker 1.0.27 passed on a physical Pixel 9 Pro. It displayed all five workday tabs and the demo pins, showed a live assigned visit with directions, received a Firebase username call after the app task was closed, and returned repair confirmation that closed the live CRM case. [Physical test](https://console.firebase.google.com/project/poppy-android-verification/testlab/histories/bh.92a527651e76b508/matrices/7941961338160790250)
- The visit address lives in the operator’s property directory. Assigned workers can read it through their task. The regression test checks assignment visibility, office-only edits and removal.

### Commercial release status

The live environment is a non-commercial pilot on Vercel Hobby. Commercial operations require hosting terms and a Gradium plan that cover commercial use. The production organization portal has customer onboarding disabled. The public privacy notice and processor agreements still need review before launch. The current dependency audit flags the Zod dependency selected by Inngest. See the [Vercel terms](https://vercel.com/legal/terms), [Gradium terms](https://gradium.ai/terms-of-service) and [Zod advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5).

## Hosted property pilot, 30 November 2026

The guest site, worker site, operator console, and signed Android downloads use `poppy-property-ops.vercel.app`. The operator uses an independent Poppy login. Worker onboarding starts with a private one-use invitation. Ten office sample properties can be found by searching for `DEMO-`.

| Verification | Result |
| --- | --- |
| Live guest conversation and office API stress | 600 seconds, 1,200 guest turns in two independent browser sessions, 240 API checks, zero failed checks or unintended case writes. API checks took 347 ms at the 95th percentile. |
| Interruption during streamed Gradium audio | Recorded guest speech stopped playback in 260 ms. Poppy transcribed the interruption and read back the original leaking-sink complaint. |
| Signed guest APK on a physical Pixel 9 Pro, Android 15 | Anonymous entry, property correction, pause, reload, draft recall, cancellation and taught shortcut passed. [Device result](https://console.firebase.google.com/project/poppy-android-verification/testlab/histories/bh.5752a3756643f62d/matrices/8596513690875768735) |
| Worker APK | Production download and local signed 1.0.26 matched the published update hash. The closed-app username ring and acceptance used the same binary in an earlier [physical device run](https://console.firebase.google.com/project/poppy-android-verification/testlab/histories/bh.92a527651e76b508/matrices/6691692824969443562). |
| Backend verification | 72 tests passed. The separate 20-case concurrent benchmark passed with zero duplicate closures or double bookings. The PostgreSQL backup drill restored 33 tables with zero mismatches. |

The hosted property pilot keeps case history in Turso and schedules callbacks through the Vercel queue. The production organization portal's customer-access flag is off. Cross-organization onboarding and Gemini workflow results below belong to the integration environment. Guest phrase learning is scoped to a browser tab.

## Integrated zero-cost pilot, 29 November 2026

The integration branch is `release/arbio-launch-integration`. The checklist below describes the original Antigravity checkpoint.

The desktop configuration holds existing pilot credentials. The new hosted backend requires five Poppy-only services. Verify PostgreSQL by saving and reading back a case, the email sender by redeeming a delivered code, the persistent Gradium voice gateway by completing a spoken turn, Gemini by confirming a permitted agent action, and Inngest by observing a scheduled callback. Run these checks against the hosted integration before customer onboarding.

- A manager created an invitation in Chromium. An invited contractor redeemed it in a separate session. New contractors require approval, trades, a service area and availability before assignment.
- In local case `P-EB02AF29`, the minute scheduler dispatched the plumbing offer. The worker accepted, the tenant confirmed the appointment, the worker submitted the repair, the tenant verified it, and the manager closed it. The operator API returned the closed record.
- Gradium synthesized and transcribed DE and EN samples. A separate live audio turn through the local gateway created `P-9FD0BD4C`, returned a spoken reply, and persisted the ended session. These were synthesized test utterances.
- The local load test completed 20 concurrent synthetic lifecycles with zero double bookings and zero duplicate closures. The 95th-percentile lifecycle time was 1.23 seconds. Backup restoration verified 33 tables and 45 rows.
- The Android worker API uses the same organization work orders as the contractor portal. Tests exercise offers, worker responses and callbacks with an in-process notification sender. The public APKs target the existing hosted pilot.
- **Live Staging Verification (29 November 2026, `https://poppy-arbio-staging.vercel.app` + `https://poppy-arbio-voice-staging.onrender.com`):**
  - **PostgreSQL (Supabase Frankfurt `eu-central-1`):** 10/10 migrations applied with 0 checksum mismatches, RLS cross-org & cross-tenant isolation verified live, full intake → dispatch offer/accept → double-book lock → appointment confirm → premature-closure block + `complaint.close_denied` audit → completion evidence → tenant verification → atomic closure → reopen/dispute → operational reports → GDPR Art. 15 DSAR export passed live.
  - **Persistent Gradium Voice Gateway (Render Frankfurt) + Gemini `gemini-3.5-flash-lite`:** Live EN completion verification (`verify_completion` on `P-ALP001`, agent 1.7s, 1.47 MB WAV), live DE complaint creation (`P-75624799` via `get_my_tenancy` → `classify_case` → `create_complaint`, agent 2.7s, 1.51 MB WAV, plain-text spoken reply), and live DE gas-leak Emergency 112 short-circuit (311ms, zero LLM delay) all passed live.
  - **Inngest Cloud (`poppy-staging-workflows`):** Signed HMAC `/api/inngest` (unsigned rejected 401), scheduled minute cron dispatched closed-app follow-up ring, and live outbox reconciler drained 9/9 events (`publishedCount: 9, failedCount: 0, deadLetteredCount: 0`) forwarding to Inngest Cloud.
  - **Android Worker (Physical Pixel 9 Pro Android 15):** Signed `Poppy-1.0.21` received closed-app dispatch ring (`c242cf13`) and Inngest 1-minute callback ring (`8d6d724e`) on physical Pixel 9 Pro; `QA-918` completed through Gradium STT repair confirmation to CRM `done` (`openJobs: 0`); public guest case `P-3BACC09F` verified reopen (`unresolved` → `waiting`) and final closure (`resolved` → `done`); updated signed `Poppy-1.0.22.apk` (Android 15 insets + voice capture hardening) passed Firebase Test Lab physical Pixel 9 Pro (`caiman-35-en-portrait`, `matrix-22w53bateqm0t`).
  - **Remaining Staging Blocker (1 of 5 services):** Transactional email sender (`RESEND_API_KEY` or `BREVO_API_KEY` + `POPPY_EMAIL_FROM`) is not yet provisioned on `poppy-arbio-staging`, so `/api/auth/email/start` fails closed (`503`) and portal email OTP redemption remains pending credentials.
- Customer access stays closed on the integrated build (`FEATURE_CUSTOMER_ACCESS=false`). Commercial hosting, email sender credentials, legal/DPO sign-off, and the remaining Inngest transitive `zod` advisory are outstanding before customer onboarding. Finance is deferred (`FEATURE_FINANCE_MODULE=false`).

**Last updated:** 2026-11-29  
**Current Playbook Step:** **Prompt 10 — Release candidate, deployment & handover (LOCAL RELEASE CANDIDATE VERIFIED / LIVE STAGING DEPLOY & PRODUCTION CUSTOMER LAUNCH HONESTLY BLOCKED ON CREDENTIALS, COMMERCIAL HOSTING, LEGAL/DPO REVIEW, AND UPSTREAM TRANSITIVE `zod` ADVISORY)**  
**Safe Working Branch:** `build/platform-foundation` (branched off `poppy` baseline `3bc2efe`, incorporating `3c805a0` WAV finalization; `poppy` remains untouched as rollback point)  
**Verified Checkpoints (Prompts 01–10):**
- `checkpoint/prompt-01-foundation` (`9654e28`) — Prompt 01 baseline, architecture, gap matrix, config validator, autonomy policy, adapters, CI.
- `checkpoint/prompt-02-database-rls-sync` (`c463b68`) — Prompt 02 Postgres schema (24 tables), `FORCE RLS`, private signed storage, atomic RPCs, transactional outbox, dual-org seeds, sync health.
- `checkpoint/prompt-03-agent-brain-tools` (`41b0576`) — Prompt 03 `@google/genai@3.6.1`, bounded 4-handler Master Agent, 14-tool Zod registry, injection/secret/cross-tenant/grounding guards.
- `checkpoint/prompt-04-gradium-voice-calling` (`a647fbd`) — Prompt 04 live DE/EN Gradium verification (`77` est. credits, `0` phone charges), standalone non-Vercel WebSocket Audio Gateway, org-scoped username calling, accessible DE/EN voice UI.
- `checkpoint/prompt-05-intake-triage-policy` (`f4cac69`) — Prompt 05 migration `0005` (`policy_decisions`, `intake_complaint_atomic`, `v_intake_triage_queue`), DE/EN structured intake & photo validation, deterministic 6-trade & emergency safety classifier with configurable org rules, explicit duplicate linking, and accessible DE/EN intake UI.
- `checkpoint/prompt-06-dispatch-durable-workflows` (`b616616`) — Prompt 06 official `inngest@4.27.0` + `inngest/express` durable workflows, migration `0006` (`work_order_offers`, `workflow_runs`, `workflow_dead_letters`, version/slot booking locks, least-privilege access visibility), approved contractor selection, outbox bridge & restart recovery.
- `checkpoint/prompt-07-customer-portals` (`827a3ec`) — Prompt 07 migration `0007` (`notification_preferences`, `organization_invites`, `case_feedback`, DB demo-vs-customer isolation trigger, `v_manager_sla_dashboard`), unified `/api/portal/*` + SSE live-sync hub with safe polling fallback, responsive accessible DE/EN Tenant/Contractor/Manager portals preserving Poppy visual identity, and real Chromium Playwright desktop/mobile/dual-client E2E suite.
- `checkpoint/prompt-08a-verification-closure-reports` (`002ad3a`) — Prompt 08A (Non-Financial Scope) migration `0008` (`case_closure_summaries`, `close_complaint_atomic`, `reopen_or_dispute_case_atomic`, `v_ops_report_org_overview`, `v_ops_report_by_category`), premature-closure prevention & audit trail, reopen/dispute, approved exception closure, and real-DB operational reports & CSV (`Prompt 08B Finance` strictly deferred).
- `checkpoint/prompt-09-security-privacy-reliability` (`4a6673f`) — Prompt 09 adversarial security hardening (zero-inline CSP, CSRF guard, rate limiting, SSRF guard, secret scanner, `minimatch@11.0.9` fix), redacted telemetry with `X-Trace-Id` & runtime kill switches, migration `0009` GDPR Art. 15 export / Art. 17 erasure / retention purge, SHA-256 PostgreSQL backup/restore drill, synthetic lifecycle & 20x concurrency benchmark, `security-threat-model.md`, and `gdpr-privacy-compliance.md`.
- `checkpoint/prompt-10-release-candidate-handover` — Prompt 10 release candidate & handover: 100% exact pinned dependencies, clean from-scratch `npm ci`, secret-free `npm run release:check`, upgraded CI workflow, `tests/release-candidate.test.js`, `deployment-runbook.md`, `HANDOVER.md`, and final Go/No-Go checklist (`FEATURE_CUSTOMER_ACCESS=false`).

**Customer Access Status:** **DISABLED** (`FEATURE_CUSTOMER_ACCESS=false`)  
**Production Launch Verdict:** **NO-GO (BLOCKED)** — see `HANDOVER.md` Go/No-Go Checklist.  
**Owner Scope Directive (2026-11-29):** Financing, invoicing, payment processing, and accounting exports (`Prompt 08B`) remain **explicitly deferred** (`FEATURE_FINANCE_MODULE=false`, `finance_scope_status='deferred_by_owner'`).

---

## 1. Prompt 10 Changes & Artifacts (Release Candidate, Deployment & Handover)

### Added Files
- `scripts/release-readiness-check.mjs` — Secret-free release readiness & environment target audit (`npm run release:check`) checking exact dependency pinning, 9 checksum-verified SQL migrations, secret scan, staging vs. production template separation, boolean-only provider readiness, and honest `localReleaseCandidateReady` / `stagingDeployReady` / `productionCustomerLaunchReady` verdicts.
- `tests/release-candidate.test.js` — Automated Prompt 10 verification suite enforcing 100% exact dependency pinning, staging/production env template isolation, fail-closed non-commercial hosting & customer-access guards, secret-free readiness reporting, and fresh + idempotent checksum verification across all 9 migrations (`0001..0009`).
- `deployment-runbook.md` — 4-plane commercial deployment topology, staging/production env separation rules, backward-compatible expand-contract migration rollout (`0001..0009`), staging smoke-test procedure, and application/DB/kill-switch rollback & recovery strategy.
- `HANDOVER.md` — Local setup & developer onboarding guide, implemented vs. deferred scope summary, known limitations, provider quota & cost assumption table, and final **Go / No-Go Release Checklist**.

### Modified Files
- `package.json` & `package-lock.json` — Pinned remaining 5 caret ranges (`@libsql/client@0.18.0`, `express@5.3.0`, `helmet@8.3.0`, `serverless-http@4.0.0`, `web-push@3.6.7`) to exact versions (100% pinned across `dependencies` & `devDependencies`), added `release:check` script, and wired `release:check` into `verify`.
- `.github/workflows/ci.yml` — Added `security:secret-scan`, `release:check`, `drill:backup-restore`, and `benchmark:pilot` alongside `npm ci`, `lint`, `typecheck`, `build`, and `npm test`.
- `acceptance-matrix.md` & `BUILD_STATE.md` — Finalized Prompt 10 verification evidence, migration ledger, and honest Go/No-Go handover state.

---

## 2. Versioned Migration Ledger (9 Migrations on Disk)

| Migration ID | Local PG 19 (Fresh) | Local PG 19 (Upgrade & Idempotent Re-run) | Live Staging Supabase |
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

## 3. Exact Commands & Observed Final Verification Results

| Command | Result | Mode | Details |
| --- | --- | --- | --- |
| Clean `npm ci` (isolated scratch dir against pinned lockfile) | **PASS** (exit `0`) | Local | Verified 100% reproducible install from exact pinned `package.json` + `package-lock.json` *(in-place Windows `node_modules` unlink hit transient lock on `@libsql/win32-x64-msvc/index.node`; isolated scratch `npm ci` succeeded cleanly)*. |
| `npm run lint` | **PASS** (exit `0`) | Local | 0 errors, 0 warnings across `src/`, `server/`, `api/`, `netlify/`, `scripts/`, `tests/`. |
| `npm run typecheck` | **PASS** (exit `0`) | Local | Strict TypeScript check passed with 0 errors. |
| `npm run build` | **PASS** (exit `0`) | Local | Clean emit to `dist/`. |
| `npm run security:secret-scan` | **PASS** (exit `0`) | Local | **173 files scanned, 0 findings**. |
| `npm run release:check` | **PASS** (exit `0`) | Local | `localReleaseCandidateReady: true`, 0 unpinned deps, 9 migrations, all staging/prod templates safe; honestly reports `stagingDeployReady: false` & `productionCustomerLaunchReady: false` with open blockers. |
| `npm run drill:backup-restore` | **PASS** (exit `0`) | Real PG 19 (local) | 9 migrations, **33/33 tables**, **45/45 rows**, SHA-256 manifest verified, tamper rejected, RLS intact. |
| `npm run benchmark:pilot` | **PASS** (exit `0`) | Real PG 19 (local synthetic) | **20/20 concurrent lifecycles (100%)**, `p95: 1780.75 ms` (under `5000 ms` target), `0` double bookings, `0` duplicate closures, `allPassed: true`. |
| `npm test` | **PASS** (exit `0`) | **Local + Real PG 19 + Chromium Playwright + WS + Inngest** | **56 / 56 tests passed** (`13` baseline Poppy + `43` platform/E2E/security/GDPR/backup/benchmark/release-candidate tests; 0 failures, 0 skipped). |
| `npm audit --omit=dev` | **0 critical, 0 moderate, 4 high** | Local | All 4 high paths trace to upstream transitive `zod@3.25.76` (`GHSA-mrhx-c7xc-m3w5`) in `inngest@4.27.0` & legacy `@vercel/queue@0.11.0`; tracked as open production gate. |

---

## 4. Open Launch Blockers (Customer Access Stays `false`)

1. **No authorized staging deployment targets / credentials supplied yet:** Supabase (`eu-central-1`), Gemini Paid Tier API key, Inngest staging keys, commercial web host (non-Vercel Hobby), EU persistent Audio Gateway container host, and transactional email provider.
2. **Upstream transitive `zod@3.25.76` advisory (`GHSA-mrhx-c7xc-m3w5`)** in `inngest@4.27.0` & legacy `@vercel/queue@0.11.0` (mitigated in enabled routes; tracked for upstream patch / legacy queue removal).
3. **Gradium Studio verification:** Confirm remaining account balance, credit-to-minute conversion, EU residency, and commercial terms.
4. **Qualified Legal / DPO Sign-Off:** Signed vendor DPAs, Controller/Processor AVVs, final DE/EN Privacy Notice (`Datenschutzerklärung`), statutory retention schedules, and EU AI Act Art. 50 disclosure text.
5. **Explicit Owner Rollout Approval:** Required before staging deployment or ever enabling `FEATURE_CUSTOMER_ACCESS=true`.

---

## 5. Next Action for Owner

Follow [deployment-runbook.md](file:///C:/Users/ifsab/Desktop/poppy/deployment-runbook.md) and [HANDOVER.md](file:///C:/Users/ifsab/Desktop/poppy/HANDOVER.md) once staging credentials, commercial hosting plans, and legal/DPO sign-off are ready. Do **not** onboard customers on Vercel Hobby or while any Go/No-Go gate (G4–G9) remains open.
