# Poppy Security Audit, Threat Model & Reliability Report

**Last updated:** 2026-11-29  
**Scope:** Prompt 09 — Adversarial security review, threat model, negative testing, telemetry, kill switches, backup/restore drill, and observed synthetic concurrency benchmark.  
**Owner Scope Note:** Financing, invoicing, payment execution, and accounting exports (`Prompt 08B`) remain strictly disabled (`FEATURE_FINANCE_MODULE=false`).

---

## 1. Executive Security Posture & Honest Gate Status

| Domain | Control Implemented & Verified | Verification Mode | Residual Risk / Launch Blocker |
| --- | --- | --- | --- |
| **Authentication & Sessions** | `httpOnly`, `sameSite=lax`, `secure` (in `production`) opaque 256-bit `poppy_session` cookies stored as SHA-256 digests; `scrypt` password hashes + `timingSafeEqual`; one-use 32-char invite tokens; production `/email/start` fails closed (`503`) unless email delivery is configured. | Local Express + Playwright E2E + unit tests | Live staging Supabase Auth / verified transactional email provider still pending staging credentials. |
| **Authorization & Tenant Isolation** | PostgreSQL `FORCE ROW LEVEL SECURITY` across all operational tables; server-derived `memberships` lookup (never trusts JWT `user_metadata`); DB trigger `trg_memberships_demo_isolation` blocks demo accounts from real customer orgs; cross-role `403` enforced on HTTP APIs & UI. | Real PG 19 (PGlite) + Playwright E2E | Live staging Supabase RLS verification awaits authorized `DATABASE_URL`. |
| **Private Storage** | Single private bucket (`poppy-private-evidence`), org-prefixed paths, MIME/size/magic-byte validation (`JPEG/PNG/WebP/PDF <= 5 MB`), RLS-gated short-lived signed URLs (`<= 900s`, zero public buckets). | Real PG 19 + unit tests | Live Supabase Storage signed-URL smoke test awaits staging Supabase credentials. |
| **AI Tool Permissions & Prompt Injection** | `.strict()` Zod v4 (`4.6.7`) tool schemas, deterministic policy check before every tool, `register_invoice` fail-closed (`FINANCE_DEFERRED`), injection detector & secret redactor on user/document/tool outputs, bounded steps/tokens/timeout, hallucinated-success claim blocker. | Real PG 19 + scripted Gemini turns | Live Gemini API staging verification awaits `GEMINI_API_KEY` + paid-tier billing verification. |
| **Webhook Signatures** | `/api/inngest` uses official `inngest@4.27.0` + `inngest/express` verifying HMAC-SHA256 `x-inngest-signature` (unsigned & forged requests return `401`). | Real Express + Inngest SDK | Live Inngest Cloud signing & delivery awaits staging `INNGEST_EVENT_KEY` & `INNGEST_SIGNING_KEY`. |
| **XSS / Clickjacking (CSP)** | Helmet strict CSP (`default-src 'self'`, `script-src 'self'`, `script-src-attr 'none'`, `object-src 'none'`, `frame-ancestors 'none'`, `base-uri 'self'`, `form-action 'self'`); all inline `<script>` removed from `public/poppy-intake.html` & `public/poppy-voice-call.html`; new portals use strictly `document.createElement` + `textContent`. | Automated HTTP + Playwright Chromium E2E | Legacy `public/poppy-*.js` pages retain escaped `innerHTML` templates (`safe()`/`esc()`); strict `script-src 'self'` blocks inline script execution defense-in-depth. |
| **CSRF** | `createCsrfOriginGuard` rejects cross-origin `Origin` headers and `Sec-Fetch-Site: cross-site` on all state-changing HTTP methods (`POST`/`PUT`/`PATCH`/`DELETE`), paired with `SameSite=Lax` cookies; exempts HMAC-signed `/api/inngest`. | Automated HTTP negative tests (`403`) | Ensure `ORIGIN` env var matches exact deployed staging/production origin. |
| **SSRF** | `validateSafeExternalUrl` blocks cloud metadata (`169.254.169.254`, `metadata.google.internal`), RFC1918 (`10/8`, `172.16/12`, `192.168/16`), loopback (`127.0.0.0/8`, `::1`, `localhost`) outside `local`, embedded URL credentials, non-allowlisted protocols, and non-TLS in `production`; wired into `src/config/env.ts`. | Automated unit + config validator tests | If dynamic outbound webhooks are added later, also enforce DNS-resolution IP pinning prior to socket connect. |
| **Rate Limits & DoS** | Fixed-window memory-bounded API rate limiter (`RateLimit-Limit`, `RateLimit-Remaining`, `Retry-After`, HTTP `429`), 6 MB JSON body limit, 4 MB WS audio limit, daily AI token & Gradium credit budget ceilings, and 20-attempt auth throttling. | Automated burst tests (`429`) | For multi-instance horizontal scaling in production, back rate-limit counters with shared Redis/edge WAF rate limiting. |
| **Secret Scanning & Log Redaction** | `npm run security:secret-scan` scanned **169 repository files with 0 findings**; `redactString`/`redactValue` strip runtime secrets, API keys (`gd_`, `AIza`, `sk-`, `signkey-`, JWTs, PEM blocks), Bearer tokens, `poppy_session` cookies, Postgres URLs, emails, phones, and IBANs from telemetry and error responses. | Automated CLI & unit tests | Local gitignored folder `poppy-private-archive/` is excluded from git; an initial pre-filter scan flagged a Gradium-key pattern at `poppy-private-archive/tests/gradium.test.js:9` (never read/printed) — owner should audit/scrub that local archive and rotate if ever exposed. |
| **Dependency Vulnerabilities** | `minimatch` ReDoS (`GHSA-g3hv-75wg-m249`, moderate) **RESOLVED** via exact `overrides.minimatch = "11.0.9"` (verified `@vercel/queue` still imports cleanly). Remaining `npm audit --omit=dev`: **0 critical, 0 moderate, 4 high** — all 4 paths stem from upstream transitive `zod@3.25.76` (`GHSA-mrhx-c7xc-m3w5`) inside `inngest@4.27.0` and legacy `@vercel/queue@0.11.0 -> @vercel/oidc -> @vercel/cli-config`. | `npm audit --omit=dev` (2026-11-29) | **OPEN LAUNCH GATE ITEM:** Direct app code already runs patched `zod@4.6.7`, `/api/inngest` requires valid HMAC-SHA256 before parsing, JSON payloads are capped at 6 MB, and `@vercel/queue` is unused by the platform plane. Upgrade `inngest` when upstream releases Zod v4 / patched Zod 3.x support, and remove legacy `@vercel/queue` when migrating off legacy Vercel cron. |

---

## 2. STRIDE Threat Model

| Threat Category | Attack Scenario | Mitigations in Code | Automated Negative Test Coverage |
| --- | --- | --- | --- |
| **Spoofing** | Forged JWT `user_metadata.role = "manager"` or spoofed `organizationId` in tool call or API request. | RLS helper functions query `public.memberships` directly (`SECURITY DEFINER`), ignoring `user_metadata`; `.strict()` tool schemas reject `organizationId` arguments; portal resolves role strictly server-side from Postgres. | `tests/database-rls-sync.test.js`, `tests/agent-brain.test.js`, `tests/portals-e2e.test.js` |
| **Tampering** | Mutating or deleting immutable `audit_events`; tampering with a logical database backup; forged Inngest webhook payload; bypassing tenant verification to close a case. | PostgreSQL `BEFORE UPDATE OR DELETE` trigger locks `audit_events`; SHA-256 manifest verification on logical backups; HMAC-SHA256 `x-inngest-signature` check on `/api/inngest`; `close_complaint_atomic` rejects unverified/disputed cases & logs permanent `complaint.close_denied`. | `tests/database-rls-sync.test.js`, `tests/dispatch-workflows.test.js`, `tests/closure-reports.test.js`, `tests/gdpr-privacy-backup.test.js` |
| **Repudiation** | Silent status edits, premature case closures, manual overrides, or DSAR exports without actor attribution. | Every mutation writes `audit_events` + `status_events` + `correlation_id` / `X-Trace-Id`; DSAR operations write `privacy_requests` + `audit_events`. | `tests/closure-reports.test.js`, `tests/gdpr-privacy-backup.test.js` |
| **Information Disclosure** | Cross-organization data leaks, cross-tenant DSAR export, contractor seeing apartment access instructions before tenant confirms appointment, secret leaks via prompt injection or error logs, hidden AI reasoning persisted in DB. | `FORCE RLS` across all 33 operational tables; `v_contractor_work_orders` masks `access_notes` until `access_instructions_visible = true`; `agent_runs`/`tool_calls` CHECK constraints reject `reasoning`/`private_reasoning`; `redactString` scrubs errors/logs; `detectPromptInjection` blocks exfiltration attempts. | `tests/database-rls-sync.test.js`, `tests/agent-brain.test.js`, `tests/dispatch-workflows.test.js`, `tests/security-hardening.test.js`, `tests/gdpr-privacy-backup.test.js` |
| **Denial of Service** | Request flooding, unbounded AI agent loops, AI token/Gradium credit exhaustion, double-booking race conditions, interrupted voice retries creating duplicate complaints. | Fixed-window API rate limiter (`429`), bounded agent steps/timeout/tokens, daily token & Gradium credit budget fail-closed ceilings, partial unique DB booking lock indexes, `turnId` & `idempotency_key` deduplication, runtime kill switches (`POST /api/platform/kill-switches`). | `tests/agent-brain.test.js`, `tests/voice-gateway.test.js`, `tests/dispatch-workflows.test.js`, `tests/security-hardening.test.js`, `tests/reliability-load.test.js` |
| **Elevation of Privilege** | Tenant calling manager portal/API, contractor closing work orders or registering invoices, demo fixture account accessing a real customer organization. | Server-side role checks (`403`), DB trigger `trg_memberships_demo_isolation`, `FEATURE_FINANCE_MODULE=false` + `register_invoice` fail-closed `FINANCE_DEFERRED`, office-only guard on `/api/platform/*`. | `tests/portals-e2e.test.js`, `tests/closure-reports.test.js`, `tests/security-hardening.test.js` |

---

## 3. Telemetry, Observability & Kill Switches

- **Trace Propagation:** `createTraceIdMiddleware` accepts safe `X-Trace-Id` / `X-Correlation-Id` headers or issues `trc_<ts>_<hex>`, returns `X-Trace-Id` on every response, and attaches it to redacted telemetry logs and error responses.
- **Health & Backlog Endpoint:** `GET /api/platform/telemetry` (strictly restricted to `POPPY_OFFICE_EMAIL`, `Cache-Control: no-store`) reports:
  - Active kill-switch states (`autonomy`, `ai`, `voice`, `dispatch`)
  - Daily AI token & Gradium credit usage vs. configured limits with `>= 80%` warn and `>= 100%` exhausted alerts
  - Observed route-group latency percentiles (`count`, `errors`, `p50Ms`, `p95Ms`, `p99Ms`, `maxMs`)
  - PostgreSQL workflow & outbox health (`workflow_runs`, open `workflow_dead_letters`, `v_data_sync_health` pending/stale/dead-letter alerts)
  - Recent secret-redacted structured logs
- **Runtime Kill Switches:** `POST /api/platform/kill-switches` allows authorized office operators to trip (`true`) or clear runtime-tripped (`false`) switches for `autonomy`, `ai`, `voice`, or `dispatch` immediately (environment-locked `KILL_SWITCH_*=true` flags remain immutable fail-closed and return `409` if someone tries to clear them at runtime).

---

## 4. Backup & Restore Drill Evidence (Actual Observed Run)

**Command executed:** `npm run drill:backup-restore` (and automated in `tests/gdpr-privacy-backup.test.js`)  
**Engine:** Local PostgreSQL 19 (PGlite) clean-instance restore  
**Observed Result (2026-11-29):**
- Format: `poppy-logical-backup.v1` with SHA-256 integrity manifest (`f8d3cf18d78a6335…`)
- Migrations applied on clean target: `9 / 9` (`0001..0009`)
- Tables checked: `33 / 33` operational tables (`mismatchedTables: []`)
- Rows restored with 100% parity: `45 / 45`
- Restore duration: **`280.91 ms`**
- Negative tamper test: Mutated backup payload rejected before restore with `SHA-256 manifest mismatch`
- Post-restore verification: Org Alpha (`2` complaints) & Org Beta (`1` complaint) RLS isolation verified intact on the restored database

**Staging / Production Procedure (for Prompt 10 once Supabase staging is provisioned):**
1. Enable Supabase automated daily backups + Point-in-Time Recovery (PITR, requires commercial Pro + PITR add-on).
2. Before every staging/production migration rollout, execute `pg_dump --format=custom --no-owner --no-privileges "$DATABASE_URL" > pre-migration-<timestamp>.dump` and verify checksum.
3. Run `npm run db:migrate:dry-run` before `npm run db:migrate:staging`, and test quarterly restore drills into an isolated staging branch.

---

## 5. Measurable Pilot Targets & Observed Load Benchmark (Zero Invented Numbers)

All figures below are **directly observed** from real automated runs on 2026-11-29 — clearly distinguishing local PostgreSQL 19 synthetic runs from live staging.

| Metric | Pilot Target | Observed Value | Environment / Mode | Gate Verdict |
| --- | --- | --- | --- | --- |
| Concurrent full synthetic lifecycles (intake -> offer -> accept -> confirm -> complete -> verify -> atomic closure) | `20` concurrent | **`20 / 20` succeeded (`100%`, `0` failed)** | Local PG 19 (PGlite) synthetic (`npm run benchmark:pilot`) | **PASS (Local)** |
| End-to-end synthetic lifecycle p95 latency (7 DB transactions/lifecycle under 20x concurrency) | `<= 5,000 ms` | **`p50: 522.01 ms`, `p95: 541.71 ms`, `p99: 543.56 ms`, `max: 543.56 ms`** | Local PG 19 (PGlite) synthetic | **PASS (Local)** |
| Total wall-clock / throughput (20 concurrent lifecycles) | Observed | **`547.04 ms` (`36.56` lifecycles/sec)** | Local PG 19 (PGlite) synthetic | **OBSERVED** |
| Concurrent double-bookings & duplicate closures | `0` / `0` | **`0` double-bookings, `0` duplicate closures** | Local PG 19 (PGlite) synthetic | **PASS (Local)** |
| Legacy SQLite queue drain stress (baseline regression check) | `240 / 240`, `0` duplicate calls | **`240 / 240` closed, `0` duplicate calls, tick `p95: 311.6 ms`** | Local SQLite simulated delivery | **PASS (Local)** |
| Live Gradium DE & EN roundtrip (TTS + ASR) | Working DE + EN, `0` PSTN charges | **DE: `3,951 ms` (`40` est. credits), EN: `4,061 ms` (`37` est. credits), `0` phone charges** | **LIVE Gradium API** (Prompt 04) | **PASS (Live Gradium)** |
| Staging Supabase + Gemini + Inngest + Hosted Audio Gateway load test | Required before customer pilot | **NOT YET MEASURED** | Live Staging | **BLOCKED (Missing staging credentials & hosted gateway target)** |
