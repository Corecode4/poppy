# Poppy Deployment, Migration Rollout & Rollback Runbook

**Last updated:** 2026-11-29  
**Release Candidate Branch:** `build/platform-foundation` (rollback baseline `poppy` at `3bc2efe` untouched)  
**Customer Access Default:** **DISABLED** (`FEATURE_CUSTOMER_ACCESS=false`)  
**Finance Scope (`Prompt 08B`):** **DEFERRED** (`FEATURE_FINANCE_MODULE=false`)

---

## 1. Deployment Topology (4-Plane Separation)

1. **Web Application & Trusted API Plane (`server/index.js` / `server/app.js`):**
   - Hosts DE/EN Tenant, Contractor, and Manager Portals (`/portal/*`), intake UI (`/poppy-intake.html`), voice console (`/poppy-voice-call.html`), legacy Poppy routes, `/api/portal/*`, `/api/intake/*`, `/api/voice/*`, `/api/dispatch/*`, `/api/closure/*`, `/api/privacy/*`, `/api/inngest`, and `/api/platform/*`.
   - **Commercial Requirement:** Deploy to an authorized **commercial web hosting tier** (e.g., **Vercel Pro** in EU `fra1` or a managed EU Node 22 container). **Vercel Hobby is strictly personal/non-commercial and prohibited for customer onboarding.**
2. **Stateful Real-Time Audio Gateway Plane (`scripts/audio-gateway.mjs` / `src/audio-gateway/server.ts`):**
   - Long-lived WebSocket server (`/ws/voice` + `/health`) authenticating short-lived HMAC tickets (`VOICE_GATEWAY_SIGNING_SECRET`) while keeping `GRADIUM_API_KEY` strictly server-side.
   - **Must run on a stateful EU persistent container host** (e.g., Fly.io `fra`, GCP Cloud Run `europe-west3` with WS enabled, or EU Docker host). **Never deploy WebSocket Audio Gateway to Vercel serverless functions.**
3. **Authoritative Database, Private Storage & Realtime Plane (Supabase / PostgreSQL 19):**
   - Separate **Staging** and **Production** Supabase projects pinned to **EU Frankfurt (`eu-central-1`)**.
   - Single private evidence bucket `poppy-private-evidence` (signed URLs `<= 900s`, zero public buckets).
   - Commercial **Supabase Pro + PITR add-on** required before production customer launch.
4. **Durable Workflow Plane (Inngest):**
   - Separate **Staging** (`INNGEST_APP_ID=poppy-maintenance-staging`) and **Production** (`INNGEST_APP_ID=poppy-maintenance-production`) Inngest environments synced against signed `https://<host>/api/inngest` (`x-inngest-signature` HMAC-SHA256 verified).

---

## 2. Environment Separation Rules (Zero Secret Printing)

Use [.env.staging.example](file:///C:/Users/ifsab/Desktop/poppy/.env.staging.example) for staging and [.env.production.example](file:///C:/Users/ifsab/Desktop/poppy/.env.production.example) for production.

- **Strict Credential Isolation:** Staging and Production MUST use separate `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `GEMINI_API_KEY`, `INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`, `VOICE_GATEWAY_SIGNING_SECRET`, and `POPPY_SETUP_TOKEN`.
- **Safe Defaults Enforced by [src/config/env.ts](file:///C:/Users/ifsab/Desktop/poppy/src/config/env.ts):**
  - `FEATURE_CUSTOMER_ACCESS=false` (hard-blocked unless `APP_ENV=production` AND `COMMERCIAL_HOSTING_VERIFIED=true`)
  - `FEATURE_FINANCE_MODULE=false` (hard-blocked per owner scope directive)
  - `FEATURE_DEMO_FIXTURES=false` in production (plus DB trigger `trg_memberships_demo_isolation`)
  - `AUDIO_GATEWAY_HOST_RUNTIME=persistent_container` (blocks `vercel_serverless` with WebSocket transport)
  - SSRF outbound URL guard blocks private/loopback/cloud-metadata URLs and enforces TLS (`https://`, `wss://`) in production
- **Verify targets without printing secrets:**
  ```bash
  npm run release:check
  ```

---

## 3. Backward-Compatible Migration Rollout (`0001..0009`)

All 9 versioned migrations live in `supabase/migrations/` and are tracked in `public.poppy_schema_migrations` with SHA-256 checksums:

| # | Migration ID | Summary |
| --- | --- | --- |
| 1 | `20261129000100_foundation_core_schema` | 24 core operational tables, composite org FKs, CHECKs, indexes |
| 2 | `20261129000200_rls_and_private_storage` | `FORCE RLS` policies, `SECURITY DEFINER` membership helpers, private bucket guards |
| 3 | `20261129000300_atomic_rpcs_outbox_and_sync_health` | Atomic complaint/status RPCs, transactional outbox, `v_data_sync_health`, retention purge |
| 4 | `20261129000400_sync_health_indexes_and_tool_call_rpc` | Outbox indexes + `record_tool_call_atomic` |
| 5 | `20261129000500_intake_triage_policy_and_escalation` | `policy_decisions`, `intake_complaint_atomic`, `v_intake_triage_queue` |
| 6 | `20261129000600_contractor_dispatch_locking_and_workflows` | `work_order_offers`, `workflow_runs`, `workflow_dead_letters`, booking locks, least-privilege access views |
| 7 | `20261129000700_portal_preferences_invites_and_live_ops` | `notification_preferences`, `organization_invites`, `case_feedback`, `trg_memberships_demo_isolation`, `v_manager_sla_dashboard` |
| 8 | `20261129000800_verification_closure_and_operational_reports` | `case_closure_summaries`, `close_complaint_atomic`, `reopen_or_dispute_case_atomic`, non-financial report views |
| 9 | `20261129000900_gdpr_dsar_and_security_hardening` | `privacy_requests`, GDPR Art. 15 export, Art. 17 erasure/anonymization, `purge_expired_operational_data` |

### Expand-Contract Rollout Procedure (Authorized Staging / Production Only)

1. **Take Pre-Migration Backup & Verify Checksum:**
   ```bash
   pg_dump --format=custom --no-owner --no-privileges "$DATABASE_URL" > "backup-pre-migrate-$(date -u +%Y%m%dT%H%M%SZ).dump"
   sha256sum backup-pre-migrate-*.dump
   ```
2. **Dry-Run Migration Check:**
   ```bash
   npm run db:migrate:dry-run
   ```
3. **Apply Versioned Migrations:**
   ```bash
   npm run db:migrate:staging
   ```
4. **Verify Ledger & Sync Health:**
   ```bash
   npm run db:migrate:check
   ```
   And inspect `GET /api/platform/sync-health` (authenticated as `POPPY_OFFICE_EMAIL`) confirming `checksumMismatches: []` and `pendingIds: []`.
5. **Backward Compatibility Policy:** All migrations `0001..0009` are strictly additive (new tables, nullable/defaulted columns, `CREATE OR REPLACE` views/RPCs). Never drop columns or tighten `CHECK` constraints in the same release as code reading old shapes; always use two-phase expand-then-contract migrations.

---

## 4. Staging Deployment & Post-Deploy Smoke Test Procedure

Execute ONLY after authorized staging credentials, preview/staging URL, and persistent Audio Gateway URL are provisioned:

1. **Deploy Web App** to authorized staging target (commercial tier) with staging env vars (`FEATURE_CUSTOMER_ACCESS=false`, `APP_ENV=staging`).
2. **Deploy Stateful Audio Gateway** (`node scripts/audio-gateway.mjs`) to EU persistent container host; verify `GET https://<audio-gateway-host>/health` returns `{ "ok": true, "runtime": "stateful_node_ws" }`.
3. **Register Inngest Staging App** pointing to `https://<staging-web-url>/api/inngest` with staging `INNGEST_SIGNING_KEY`; confirm `401` on unsigned requests and `200` on signed Inngest Cloud sync (`4` registered functions).
4. **Verify Real Providers (Zero Secret Printing):**
   ```bash
   npm run gemini:verify
   npm run gradium:verify
   npm run inngest:verify
   ```
5. **Execute Staging Smoke Checks:**
   - `GET https://<staging-web-url>/api/health` -> `200 { "ok": true }` + `X-Trace-Id` + strict CSP header.
   - Office-authenticated `GET /api/platform/readiness`, `GET /api/platform/sync-health`, `GET /api/platform/telemetry`.
   - Synthetic tenant intake (DE + EN) -> DB commit -> Inngest dispatch offer -> contractor accept -> tenant confirm -> completion evidence -> tenant confirm -> atomic closure -> reopen -> operational report & CSV export.
   - Verify dual-browser live sync, cross-role `403`, and GDPR DSAR export on synthetic staging user.
   - Record deployed URL, Git commit SHA, migration ledger snapshot, and redacted evidence in `BUILD_STATE.md`.

---

## 5. Rollback & Emergency Recovery Strategy

### Immediate Incident Containment (< 2 minutes — No Redeploy Required)
- Trip individual kill switches via office-authenticated `POST /api/platform/kill-switches` (`autonomy`, `ai`, `voice`, `dispatch`) or set `KILL_SWITCH_*=true` in host env vars and restart.
- Verify containment via `GET /api/platform/telemetry`.

### Application Rollback (< 5 minutes)
- Re-deploy the previous verified checkpoint tag on `build/platform-foundation` (`checkpoint/prompt-09-security-privacy-reliability`, `checkpoint/prompt-08a-verification-closure-reports`, etc.) or roll back completely to the untouched legacy Poppy baseline branch `poppy` (`3bc2efe`).
- Because migrations `0001..0009` are additive, previous application versions remain schema-compatible during rollback.

### Database Recovery (Corruption or Failed Release)
- **Preferred (Production Supabase Pro):** Use Supabase **Point-in-Time Recovery (PITR)** to restore to the exact second before the incident into a verification branch first, validate row counts & RLS, then promote.
- **Backup Dump Restore:** Restore from the pre-migration `pg_dump` custom archive (`pg_restore --clean --if-exists --no-owner --no-privileges --dbname="$TARGET_DATABASE_URL" backup.dump`) and verify with `npm run db:migrate:check` and RLS smoke queries.
- **Local Automated Drill Verification:** `npm run drill:backup-restore` verifies SHA-256 manifest integrity, tamper rejection, and 100% row parity across all 33 operational tables.
