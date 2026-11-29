# Poppy Build State Ledger (`BUILD_STATE.md`)

**Last updated:** 2026-11-29  
**Current Playbook Step:** **Prompt 02 — Database, identity & continuous synchronization (LOCAL PG VERIFIED / STAGING APPLY BLOCKED ON CREDENTIALS — awaiting owner approval before Prompt 03)**  
**Safe Working Branch:** `build/platform-foundation` (branched off `poppy` baseline `3bc2efe`, incorporating `3c805a0` WAV finalization; `poppy` remains untouched as rollback point)  
**Latest Verified Checkpoints:**
- `checkpoint/prompt-01-foundation` (`9654e28`) — Prompt 01 baseline, architecture, gap matrix, config validator, autonomy policy, adapters, CI.
- `checkpoint/prompt-02-database-rls-sync` (pending commit of Prompt 02 below).

**Customer Access Status:** **DISABLED** (`FEATURE_CUSTOMER_ACCESS=false`)  
**Owner Scope Directive (2026-11-29):** Financing, invoicing, payment processing, and accounting exports are **explicitly skipped/deferred** (`FEATURE_FINANCE_MODULE=false`, hard-blocked in autonomy policy; `invoices` and `payment_references` tables intentionally excluded).

---

## 1. Repository Audit Summary (Baseline Preserved)

- **Repository path:** `C:\Users\ifsab\Desktop\poppy` (`origin`: `https://github.com/Corecode4/poppy.git`, branch `poppy`)
- **Runtime:** Node.js `v22.23.2` (native TS strip support), npm `10.9.8`
- **All existing working Poppy modules preserved intact:** Express 5 routes, SQLite/Turso pilot adapter, Android WebAuthn passkeys/FCM/WAV finalization (`finalizeWav`), existing three portals, and all 13 legacy tests remain green.
- **Pre-existing untracked local files** (`Poppy App.apk`, `Poppy v6.apk`, `Poppy-1.0.5.apk`, `android/.idea/`, `google-services.json`, `server/cloudflare.js`, `wrangler.jsonc`) remain untouched and excluded from Git commits.

---

## 2. Prompt 02 Changes & Artifacts (Database, Identity & Continuous Synchronization)

### Added Files
- `supabase/config.toml` — Standard Supabase project config pointing to versioned migrations and 10 MiB private storage limit.
- `supabase/migrations/20261129000100_foundation_core_schema.sql` — 24 PostgreSQL tables (`organizations`, `profiles`, `memberships`, `properties`, `units`, `tenancies`, `contractors`, `contractor_skills`, `contractor_availability`, `policies`, `complaints`, `work_orders`, `appointments`, `attachments`, `conversations`, `conversation_messages`, `call_sessions`, `status_events`, `agent_runs`, `tool_calls`, `approvals`, `notifications`, `audit_events`, `transactional_outbox`) with UUIDs, composite organization-scoped foreign keys, UTC `timestamptz`, `version` optimistic-concurrency columns, explicit lifecycle `CHECK` constraints, DB-level no-hidden-reasoning `CHECK` constraints, minimized audio/transcript retention columns, and append-only `audit_events` immutability trigger (`trg_audit_events_append_only`).
- `supabase/migrations/20261129000200_rls_and_private_storage.sql` — `poppy_authenticated` role (conditionally granted to Supabase `authenticated` role), authoritative server-derived `current_actor_id()` and `public.memberships` helper functions (never trusting user-editable JWT `user_metadata`), `ENABLE` + `FORCE ROW LEVEL SECURITY` on all 24 tables, least-privilege policies for `manager`/`owner`, `tenant`, and `contractor`, plus conditional Supabase private storage bucket (`poppy-private-evidence`, `public = false`).
- `supabase/migrations/20261129000300_atomic_rpcs_outbox_and_sync_health.sql` — Atomic coupled-write `SECURITY DEFINER` RPCs with actor-spoof guards (`create_complaint_atomic`, `transition_complaint_status_atomic`), durable outbox lifecycle RPCs (`claim_outbox_events` with `FOR UPDATE SKIP LOCKED`, `mark_outbox_published`, `fail_outbox_event`, `replay_outbox_events`), retention cleanup (`purge_expired_ephemeral_media`), and committed derived views (`v_case_operational_summary`, `v_data_sync_health`).
- `supabase/migrations/20261129000400_sync_health_indexes_and_tool_call_rpc.sql` — Incremental upgrade migration adding composite reconciliation indexes, PostgreSQL `security_invoker = true` on operational views, and atomic `record_tool_call_atomic` RPC.
- `src/db/types.ts`, `src/db/client.ts`, `src/db/migrator.ts`, `src/db/queries.ts`, `src/db/storage.ts`, `src/db/seed.ts`, `src/db/index.ts` — Typed Postgres (`pg` + PGlite test wrapper) & Supabase (`@supabase/supabase-js`) clients, `asActor()` transaction-scoped RLS executor, SHA-256 checksum-verified migration runner, typed atomic query wrappers, hidden-reasoning guard, private signed-URL access controller, outbox reconciliation & replay, and synthetic dual-organization fixtures (`alpenblick-wohnbau` & `nordstern-hausverwaltung`).
- `scripts/db-migrate.mjs` — Safe CLI migration checker, dry-run, and staging/production applier (never prints credentials; requires explicit `--confirm-production` for prod; reports missing `DATABASE_URL` cleanly).
- `tests/database-rls-sync.test.js` — Real PostgreSQL 19 (PGlite) integration tests for fresh DB & incremental upgrade path, role & cross-org RLS, metadata-spoof resistance, private signed URL gating, idempotency, optimistic concurrency, append-only audit immutability, hidden-reasoning rejection, media retention purge, outbox dead-letter alerts + manager replay, and refresh/reconnect state restoration.

### Modified Files
- `package.json` & `package-lock.json` — Added pinned `pg`, `@supabase/supabase-js` (runtime) and `@types/pg`, `@electric-sql/pglite` (dev); added `db:migrate:check`, `db:migrate:dry-run`, and `db:migrate:staging` scripts.
- `src/index.ts` — Re-exported `src/db/index.ts`.
- `eslint.config.js` — Added `scripts/**/*.mjs` to lint coverage.
- `server/app.js` — Added office-authenticated `GET /api/platform/sync-health` reporting honest `unconfigured` status when `DATABASE_URL` is absent or live migration/sync-health data when connected.
- `tests/platform-foundation.test.js` — Added auth and honest-status tests for `GET /api/platform/sync-health`.
- `acceptance-matrix.md` & `BUILD_STATE.md` — Updated Prompt 02 verification evidence and migration ledger.

---

## 3. Versioned Migration Ledger

| Migration ID | Purpose | Local PG 19 (Fresh) | Local PG 19 (Upgrade) | Live Staging Supabase |
| --- | --- | --- | --- | --- |
| `20261129000100_foundation_core_schema` | Core 24 tables, composite org FKs, constraints, append-only audit trigger | **APPLIED & VERIFIED** | **APPLIED & VERIFIED** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000200_rls_and_private_storage` | `FORCE RLS` on all tables, role policies, private storage bucket | **APPLIED & VERIFIED** | **APPLIED & VERIFIED** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000300_atomic_rpcs_outbox_and_sync_health` | Atomic RPCs, outbox claim/fail/replay, retention purge, sync health views | **APPLIED & VERIFIED** | **APPLIED & VERIFIED** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000400_sync_health_indexes_and_tool_call_rpc` | Incremental upgrade: reconciliation indexes, `security_invoker` views, `record_tool_call_atomic` | **APPLIED & VERIFIED** | **APPLIED & VERIFIED** | **PENDING (Blocker: no `DATABASE_URL`)** |

---

## 4. Exact Commands & Observed Verification Results

| Command | Result | Details |
| --- | --- | --- |
| `npm run lint` | **PASS** (exit `0`) | 0 errors, 0 warnings across `src/`, `server/`, `api/`, `netlify/`, `scripts/`, `tests/`. |
| `npm run typecheck` | **PASS** (exit `0`) | Strict `tsc --noEmit -p tsconfig.json` with 0 errors. |
| `npm run build` | **PASS** (exit `0`) | Compiled `src/` (including `src/db/`) cleanly into `dist/`. |
| `npm test` | **PASS** (exit `0`) | **22 / 22 tests passed** (`13` preserved baseline Poppy tests + `5` Prompt 01 foundation tests + `4` Prompt 02 real-PostgreSQL 19 migration/RLS/idempotency/outbox/reconnect suites; 0 failures). |
| `npm run db:migrate:dry-run` | **HONEST BLOCKER** (exit `2`) | Listed all 4 versioned migrations with SHA-256 checksums and exited cleanly reporting missing staging `DATABASE_URL` without faking success. |
| `npm audit --omit=dev` | **UNCHANGED BASELINE** | Same 5 pre-existing transitive vulnerabilities inside `@vercel/queue@0.11.0`; zero new vulnerabilities added by `pg` or `@supabase/supabase-js`. |

---

## 5. Integration Status: Local / Mocked vs. Live Staging

| Integration | Current Verification Mode | Live Staging Verified? | Blocker / Next Action |
| --- | --- | --- | --- |
| PostgreSQL Schema, RLS, RPCs, Outbox | **Real PostgreSQL 19.0 (PGlite local/CI)** | **NO (blocked on credentials)** | Supply authorized staging `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, run `npm run db:migrate:dry-run`, back up staging, and apply `npm run db:migrate:staging`. |
| Private Storage Signed Access | **Local HMAC signed preview gated by real PG RLS** | **NO (blocked on credentials)** | Wire live `SUPABASE_SERVICE_ROLE_KEY` for `supabase.storage.from('poppy-private-evidence').createSignedUrl(...)` on staging. |
| Legacy SQLite (`@libsql/client`) | `legacy_bridge` (local tests pass) | Local verified | Preserved without regression. |
| Gemini API (`@google/genai`) | `unconfigured` (mock tested) | **NO** | Blocker for Prompt 03 live test (`GEMINI_API_KEY` + API entitlement unverified). |
| Gradium Voice | Local key set; mocked in unit tests | Not live-called | Verify existing 100k credits, DE/EN quality, and WebSocket/ephemeral auth in Prompt 04. |
| Inngest Durable Workflows | `legacy_bridge` (mock tested) | **NO** | Blocker for Prompt 06 live staging (`INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`). |

---

## 6. Remaining Risks & Open Blockers

1. **Staging Supabase/Postgres credentials missing:** All independent Prompt 02 work is complete and proven against real PostgreSQL 19 locally, but live staging migration application and staging migration ledger recording remain blocked until an authorized staging Supabase project is provided.
2. **Supabase Auth `auth.users` linkage:** `public.profiles.id` uses UUIDs ready to mirror `auth.users(id)` via trigger/provisioning on hosted Supabase; once staging Supabase is connected, add an auth-sync trigger or server-side provisioning flow without trusting JWT `user_metadata`.
3. **Commercial plan & compliance gates (unchanged from Prompt 01):** Vercel Hobby (non-commercial), Supabase Free (7-day auto-pause, no daily backups), Gemini Free tier (training policy), Gradium 100k credit terms, Inngest Free (hard pause at 50k executions), and pre-existing `@vercel/queue@0.11.0` transitive audit findings remain tracked launch blockers.

---

## 7. Next Step

**Awaiting explicit owner confirmation** to proceed to **Prompt 03 — Agent brain & guarded execution tools** (`@google/genai` SDK, master agent with modular communication/decision/operations/monitoring handlers — finance handler/invoice tool excluded per owner directive — Zod tool registry, deterministic policy checks, prompt-injection & cross-tenant negative tests, bounded steps/tokens/costs, and fail-closed responses).
