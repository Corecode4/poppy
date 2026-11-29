# Poppy Autonomous Residential Maintenance Platform — Release Candidate Handover

**Last updated:** 2026-11-29  
**Git Branch:** `build/platform-foundation` (untouched rollback baseline: `poppy` at `3bc2efe`)  
**Overall Customer Launch Verdict:** **NO-GO (BLOCKED — Staging Deployment, Commercial Hosting, Live Provider Credentials, Legal/DPO Sign-Off, and Upstream `zod` Advisory Open)**  
**Local Release Candidate Engineering Verdict:** **PASS** (all local builds, 9 versioned migrations, security controls, GDPR tooling, backup/restore drill, 20-concurrency synthetic benchmark, and full test suite pass with 0 failures)

---

## 1. Local Setup & Developer Onboarding Guide

### Prerequisites
- **Node.js `22.x`** (`engines.node: "22.x"`)
- **Chrome / Chromium / Edge** (for local Playwright E2E portal tests; auto-detected by [tests/portals-e2e.test.js](file:///C:/Users/ifsab/Desktop/poppy/tests/portals-e2e.test.js))

### Clean Reproducible Setup
```bash
git checkout build/platform-foundation
npm ci
cp .env.example .env
```

### Key Local Commands
| Command | Purpose |
| --- | --- |
| `npm start` | Start Poppy web server (`http://127.0.0.1:3100`) |
| `npm run audio-gateway` | Start standalone stateful WebSocket Audio Gateway (`ws://127.0.0.1:3200/ws/voice`) |
| `npm run verify` | Full quality gate: `lint` + `typecheck` + `build` + `security:secret-scan` + `release:check` + `test` |
| `npm run drill:backup-restore` | Run automated SHA-256 PostgreSQL 19 backup & clean-instance restore drill |
| `npm run benchmark:pilot` | Run 20-concurrency full synthetic lifecycle benchmark against real PG 19 |
| `npm run db:migrate:dry-run` | Dry-run migration check against staging `DATABASE_URL` |
| `npm run gemini:verify` | Verify live Gemini API credentials & model availability (honest blocker if unconfigured) |
| `npm run gradium:verify` | Verify live DE/EN Gradium TTS + ASR roundtrip (0 phone charges) |
| `npm run inngest:verify` | Verify staging Inngest credentials (honest blocker if unconfigured) |

### Synthetic Seed Accounts (Local / Staging Demo Only — Physically Blocked in Production)
- **Org Alpha (`alpenblick-wohnbau`):** `manager@alpenblick.test`, `tenant1@alpenblick.test`, `tenant2@alpenblick.test`, `plumber@alpenblick.test`
- **Org Beta (`nordstern-hausverwaltung`):** `manager@nordstern.test`, `tenant1@nordstern.test`, `electrician@nordstern.test`
- Portals: `/portal/tenant`, `/portal/contractor`, `/portal/manager`, `/poppy-intake.html`, `/poppy-voice-call.html` (plus all legacy Poppy routes preserved at `/`, `/poppy.html`, `/poppy-staff.html`).

---

## 2. Implemented Scope vs. Deferred Scope

- **Implemented & Verified Locally (Prompts 01–09):**
  - 9 versioned PostgreSQL migrations (`0001..0009`), 33 operational tables with `FORCE RLS`, private signed storage, atomic RPCs, transactional outbox & sync health view.
  - `@google/genai@3.6.1` bounded 4-handler Master Agent + 14-tool `.strict()` Zod registry (13 active + fail-closed `register_invoice`) + injection/secret/cross-tenant/grounding guards.
  - Live DE/EN Gradium STT+TTS verification (`77` est. credits, `0` phone charges) + standalone non-Vercel WebSocket Audio Gateway + org-scoped username calling (zero PSTN).
  - Deterministic 6-trade & DE/EN emergency safety classifier + configurable org rules + explicit duplicate linking + photo validation.
  - Official `inngest@4.27.0` + `inngest/express` HMAC-SHA256 signed durable workflows, approved vendor selection, booking locks, least-privilege access visibility, dead-letter recovery.
  - Responsive accessible DE/EN Tenant, Contractor, and Manager portals preserving Poppy visual identity + SSE live sync with polling fallback + Playwright desktop/mobile/dual-client E2E tests.
  - Non-financial completion verification, premature-closure prevention & permanent denied-attempt audit trail, reopen/dispute, approved manager exception closure, and real-DB operational reports & CSV export.
  - Strict zero-inline-script CSP, CSRF guard, API rate limiting, SSRF guard, secret scanner, redacted telemetry with `X-Trace-Id`, runtime kill switches, GDPR Art. 15 export / Art. 17 erasure / retention purge, SHA-256 backup/restore drill, and 20x concurrency synthetic benchmark.
- **Explicitly Deferred per Owner Directive (`Prompt 08B`):**
  - Financing, invoice submission/extraction/matching, payment execution, bank details, and accounting exports are disabled (`FEATURE_FINANCE_MODULE=false`, `register_invoice` denied with `FINANCE_DEFERRED`, `finance_scope_status='deferred_by_owner'`).

---

## 3. Known Limitations

1. **No Live Staging Deployment Executed Yet:** Authorized staging credentials/targets for Supabase, Gemini API, Inngest Cloud, commercial web hosting, and hosted persistent Audio Gateway have not been supplied; therefore live staging URL smoke tests remain open blockers.
2. **In-Memory Rate Limiter & SSE Hub:** Current `createRateLimiter` and `PortalRealtimeHub` are single-node in-memory implementations; multi-instance production deployments should use Supabase Realtime channels + edge WAF / Redis-backed rate limits.
3. **Legacy Poppy SQLite Compatibility:** Legacy Poppy routes (`/api/poppy/*`, `/api/auth/*`, `server/minute-queue.js`) are preserved intact so all 13 baseline tests pass; full production cutover should retire legacy SQLite/Turso & `@vercel/queue` in favor of Supabase Auth + Inngest.
4. **Upstream Transitive `zod@3.25.76` Advisory (`GHSA-mrhx-c7xc-m3w5`):** `inngest@4.27.0` and legacy `@vercel/queue@0.11.0` bundle `zod@3.25.76` (`npm audit --omit=dev` reports 4 high paths, 0 critical, 0 moderate). Mitigated on enabled routes via direct `zod@4.6.7`, HMAC-SHA256 signature auth on `/api/inngest`, and 6 MB JSON cap, but tracked for upstream upgrade before production launch.
5. **Local Gitignored Archive Hygiene:** An initial pre-filter secret scan flagged `poppy-private-archive/tests/gradium.test.js:9` (gitignored, never committed, never read or printed); owner should inspect/scrub locally.

---

## 4. Provider Quota & Commercial Cost Assumption Table

*No services have been purchased. Verify exact live contract pricing and quotas directly in each vendor console before customer onboarding.*

| Provider / Layer | Required Commercial Plan | Quota / Budget Guard in Code | Live Verification Status |
| --- | --- | --- | --- |
| **Web Hosting (Vercel Pro or EU Node PaaS)** | Commercial tier pinned to EU (`fra1`) — **NOT Vercel Hobby** | `COMMERCIAL_HOSTING_VERIFIED=true` gate | **BLOCKED (Not provisioned)** |
| **Audio Gateway (EU Persistent Container)** | Stateful container (e.g., Fly.io `fra` / Cloud Run EU / Docker) | `AUDIO_GATEWAY_HOST_RUNTIME=persistent_container`; 4 MB/turn cap | **BLOCKED (Local WS verified; hosted container not provisioned)** |
| **Supabase (PostgreSQL + Private Storage + Realtime)** | Commercial **Pro + PITR** in `eu-central-1` | 9 migrations + `FORCE RLS` + signed URLs `<= 900s` | **BLOCKED (Verified locally on PG 19; no staging `DATABASE_URL`)** |
| **Google Gemini API (`@google/genai@3.6.1`)** | Commercial **Paid Tier** with zero-training CDPA | `AUTONOMY_MAX_DAILY_AI_TOKENS` (default `250,000`/day) + step/timeout caps | **BLOCKED (SDK verified locally; no `GEMINI_API_KEY`)** |
| **Gradium Voice (`api.gradium.ai`)** | Commercial plan + EU residency confirmed | `AUTONOMY_MAX_DAILY_GRADIUM_CREDITS` (default `5,000`/day); observed ~`37–40` est. credits/short turn | **PARTIAL (Live DE/EN roundtrip verified `77` est. credits; remaining balance & commercial terms unverified)** |
| **Inngest (`inngest@4.27.0`)** | Commercial plan (separate staging & production apps) | Bounded concurrency, retries, dead-letter queue, HMAC-SHA256 `/api/inngest` | **BLOCKED (SDK + signed Express verified locally; no staging keys)** |
| **Transactional Email (Postmark / Resend EU)** | Commercial plan with SPF/DKIM/DMARC | Production `/api/auth/email/start` fails closed (`503`) until wired | **BLOCKED (Not configured)** |

---

## 5. Final Go / No-Go Release Checklist

| Gate | Requirement | Status | Blocking Customer Launch? |
| --- | --- | --- | --- |
| **G1** | Clean Git working tree, exact pinned dependencies, fresh `npm ci`, `lint`, `typecheck`, `build`, `security:secret-scan`, `release:check`, and full test suite pass | **PASS** | No |
| **G2** | All 9 migrations (`0001..0009`) pass fresh, upgrade, checksum, and RLS isolation verification locally | **PASS (Local PG 19)** | No (local) |
| **G3** | Automated PostgreSQL backup & clean-instance restore drill + 20-concurrency synthetic pilot benchmark pass | **PASS (Local PG 19)** | No (local) |
| **G4** | Live staging Supabase (`eu-central-1`), Gemini Paid Tier, Inngest Cloud, commercial web host, and hosted EU Audio Gateway deployed & smoke-tested on verified preview/staging URL | **FAIL / BLOCKED** | **YES — HARD BLOCK** |
| **G5** | Gradium Studio remaining credit balance, conversion rate, EU residency, and commercial terms verified | **FAIL / BLOCKED** | **YES — HARD BLOCK** |
| **G6** | Zero unresolved high/critical `npm audit --omit=dev` advisories (resolve upstream `zod@3.25.76` in `inngest` / retire legacy `@vercel/queue`) | **OPEN (4 high upstream transitive)** | **YES — HARD BLOCK** |
| **G7** | Commercial hosting verified (`COMMERCIAL_HOSTING_VERIFIED=true`; zero onboarding on Vercel Hobby) | **FAIL / BLOCKED** | **YES — HARD BLOCK** |
| **G8** | Qualified legal / DPO sign-off on GDPR DPAs, Controller/Processor AVVs, DE/EN Privacy Notice, statutory retention schedules, and EU AI Act Art. 50 disclosure | **PENDING LEGAL REVIEW** | **YES — HARD BLOCK** |
| **G9** | Explicit owner authorization for target production rollout & feature flags (`FEATURE_CUSTOMER_ACCESS` stays `false` until G1–G9 are ALL `PASS`) | **PENDING** | **YES — HARD BLOCK** |

**Final Verdict:** **LOCAL RELEASE CANDIDATE READY (`PASS`)** | **STAGING DEPLOY: BLOCKED (awaiting credentials/targets)** | **PRODUCTION CUSTOMER LAUNCH: NO-GO (`FEATURE_CUSTOMER_ACCESS=false`)**.
