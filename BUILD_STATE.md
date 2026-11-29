# Poppy Build State Ledger (`BUILD_STATE.md`)

**Last updated:** 2026-11-29  
**Current Playbook Step:** **Prompt 01 — Repository audit & foundation (COMPLETE — awaiting owner approval before Prompt 02)**  
**Safe Working Branch:** `build/platform-foundation` (branched off `poppy` baseline `3bc2efe`, incorporating `3c805a0` WAV finalization; `poppy` remains untouched as rollback point)  
**Customer Access Status:** **DISABLED** (`FEATURE_CUSTOMER_ACCESS=false`)  
**Owner Scope Directive (2026-11-29):** Financing, invoicing, payment processing, and accounting exports are **explicitly skipped/deferred** (`FEATURE_FINANCE_MODULE=false`, hard-blocked in autonomy policy).

---

## 1. Repository Audit Summary (Baseline Preserved)

- **Repository path:** `C:\Users\ifsab\Desktop\poppy` (`origin`: `https://github.com/Corecode4/poppy.git`, branch `poppy`)
- **Runtime:** Node.js `v22.23.2` (native TS strip support), npm `10.9.8`
- **Existing working modules preserved intact:**
  - `server/app.js`, `server/auth.js`, `server/calls.js`, `server/automation.js`, `server/agent-brain.js`, `server/poppy-ops.js`, `server/poppy-public.js`, `server/push.js`, `server/native-push.js`, `server/native-workers.js`, `server/database.js`, `server/database-adapter.js`, `server/database-remote.js`, `server/gradium-wav.js`, `server/minute-queue.js`, `server/vercel-api.js`
  - Existing deployment endpoints (`api/*`, `netlify/functions/*`, `vercel.json`, `netlify.toml`, `scripts/*`) and Android app (`android/`)
  - Existing three portals & Poppy visual identity (`public/poppy-app.html`, `public/poppy.html`, `public/poppy-staff.html`, plus JS/CSS/PWA assets)
  - Existing pre-commit untracked local files (`Poppy App.apk`, `Poppy v6.apk`, `Poppy-1.0.5.apk`, `android/.idea/`, `google-services.json`, `server/cloudflare.js`, `wrangler.jsonc`) left untouched and excluded from Git commits.

---

## 2. Prompt 01 Changes & Artifacts

### Added Files
- `architecture.md` — 4-plane architecture (Browser, Trusted Backend, Durable Jobs, Real-Time Audio Transport), stack adoption decision, validated provider limits & plan terms, audio gateway choice, full Gap Matrix, safe autonomy/kill-switch design, and environment readiness checklist.
- `acceptance-matrix.md` — Playbook acceptance gates for Prompts 01–10 (with Prompt 08 split into `08A` non-financial verification/closure and `08B` deferred finance).
- `BUILD_STATE.md` — This living build state ledger.
- `tsconfig.json` — Strict TypeScript 6 compilation config (`src/` → `dist/`, `erasableSyntaxOnly: true`, `rewriteRelativeImportExtensions: true`).
- `eslint.config.js` — Flat ESLint config covering `src/**/*.ts`, `server/**/*.js`, `api/**/*.js`, `netlify/**/*.mjs`, `tests/**/*.{js,mjs}`.
- `.github/workflows/ci.yml` — Automated CI pipeline on Node 22 (`npm ci`, `lint`, `typecheck`, `build`, `test`).
- `.env.staging.example`, `.env.production.example` — Secret-free environment separation templates.
- `src/index.ts` — Platform foundation barrel exports.
- `src/config/env.ts` — Strict Zod configuration validator (`validatePlatformConfig`, `parsePlatformConfig`, `summarizeSafeConfig`) enforcing environment separation, non-Vercel audio gateway constraint, customer-access commercial gate, deferred finance guard, and zero secret exposure.
- `src/config/feature-flags.ts` — Typed feature flags with fail-closed kill-switch cross-checks.
- `src/policy/autonomy.ts` — Default safe autonomy policy (`routine_preauthorized_only`), hard blocks on legal/hazardous/emergency self-diagnosis/unapproved spending/finance/external purchases, configurable budgets, and fail-closed `RuntimeKillSwitchStore`.
- `src/adapters/types.ts`, `src/adapters/database.ts`, `src/adapters/gemini.ts`, `src/adapters/gradium.ts`, `src/adapters/inngest.ts`, `src/adapters/audio-gateway.ts`, `src/adapters/registry.ts` — Provider adapters across all four architectural planes, honestly distinguishing `live`, `mock`, `disabled`, `unconfigured`, and `legacy_bridge`.
- `tests/platform-foundation.test.js` — Unit & integration tests for config validation, secret redaction, feature flags, autonomy/budget/kill-switch policy, provider adapters, and office-protected `/api/platform/readiness`.

### Modified Files
- `package.json` & `package-lock.json` — Added pinned `zod@4.6.7` and devDependencies (`typescript@6.0.3`, `@types/node@26.6.11`, `eslint@10.16.0`, `@eslint/js@10.0.1`, `globals@17.14.0`, `typescript-eslint@8.74.0`); added `lint`, `typecheck`, `build`, and `verify` scripts while preserving `start` and `test`.
- `.env.example` — Preserved all existing local Poppy variables and added clearly separated platform, provider, feature-flag, autonomy budget, and kill-switch variables.
- `.gitignore` — Added `dist/`, `coverage/`, and `.env.*` (except `!.env.example`, `!.env.staging.example`, `!.env.production.example`) to prevent accidental secret or build artifact commits.
- `server/app.js` — Wired `createPlatformFoundation(env, { finalizeWav })` for Gradium WAV synthesis/ASR (preserving Android WAV finalization and all existing routes) and added office-authenticated `GET /api/platform/readiness` (`Cache-Control: no-store`, strictly secret-free).

### Database Migrations
- **Migration IDs applied in Prompt 01:** `None` (no schema changes made in Prompt 01; versioned Postgres/Supabase migrations start in Prompt 02).

---

## 3. Exact Commands & Observed Verification Results

| Command | Result | Details |
| --- | --- | --- |
| `npm run lint` | **PASS** (exit `0`) | 0 errors, 0 warnings across `src/`, `server/`, `api/`, `netlify/`, `tests/`. |
| `npm run typecheck` | **PASS** (exit `0`) | Strict `tsc --noEmit -p tsconfig.json` with 0 errors. |
| `npm run build` | **PASS** (exit `0`) | `tsc -p tsconfig.json` emitted compiled JS + `.d.ts` + sourcemaps to `dist/`. |
| `npm test` | **PASS** (exit `0`) | **18 / 18 tests passed** (`13` preserved baseline Poppy tests including `gradium-wav.test.js` + `5` new `platform-foundation.test.js` suites; 0 failures, 0 skipped). |
| `npm audit --omit=dev` | **DOCUMENTED BASELINE FINDING** | 5 pre-existing transitive vulnerabilities (2 moderate, 3 high) exclusively inside existing pilot dependency `@vercel/queue@0.11.0` (`minimatch` + `@vercel/oidc` → `@vercel/cli-config` → nested `zod <4.6.6`). Our direct `zod@4.6.7` is unaffected. Deferred to Prompt 06/09 when `@vercel/queue` is replaced by Inngest. |

---

## 4. Integration Status: Mocked/Local vs. Live

| Integration | Current Mode | Live Verified? | Notes / Blockers |
| --- | --- | --- | --- |
| Legacy SQLite (`@libsql/client`) | `legacy_bridge` (local in-memory/file) | Local verified (tests pass) | Retained for baseline compatibility until Prompt 02 Postgres migration. |
| Supabase / PostgreSQL | `unconfigured` | **NO** | **Blocker for Prompt 02 live staging apply:** `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `DATABASE_URL` not yet supplied. Free tier 7-day auto-pause & no backups require Pro for production. |
| Gemini API (`@google/genai`) | `unconfigured` (mock tested in unit tests) | **NO** | **Blocker for Prompt 03 live test:** `GEMINI_API_KEY` not configured; developer API billing tier & DPA unverified (consumer AI Ultra does not cover API quota). |
| Gradium Voice | `live` key present in local `.env` (mocked in unit tests) | Not live-called in Prompt 01 | Existing REST WAV preserved; owner's 100k credit balance, commercial terms, and WebSocket/ephemeral auth remain **UNVERIFIED** (verify in Prompt 04 without purchasing credits). |
| Real-Time Audio Gateway | `legacy_bridge` (`rest_wav_fallback`) | **NO** | Dedicated persistent non-Vercel WebSocket gateway runtime not yet provisioned (scheduled for Prompt 04). |
| Inngest Durable Workflows | `legacy_bridge` (mock tested in unit tests) | **NO** | **Blocker for Prompt 06 live staging:** `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY` not yet supplied. |
| Commercial Web Hosting | Pilot only (`FEATURE_CUSTOMER_ACCESS=false`) | **NO** | **Launch blocker:** Vercel Hobby is strictly non-commercial; commercial hosting plan required before Prompt 10 customer onboarding. |

---

## 5. Remaining Risks & Open Blockers

1. **Missing staging credentials** for Supabase/Postgres (Prompt 02), Gemini API (Prompt 03), and Inngest (Prompt 06). Independent local work (migrations, unit/integration tests, adapters) can proceed locally, but live staging gates require authorized staging credentials.
2. **Pre-existing `@vercel/queue@0.11.0` transitive vulnerabilities** (`minimatch`, nested `zod <4.6.6`) — do not remove prematurely while existing Vercel queue rehearsal files remain; retire cleanly when Inngest replaces queue scheduling in Prompt 06 or resolve in Prompt 09.
3. **Provider commercial plan & GDPR compliance gates:** Vercel Hobby (non-commercial), Supabase Free (7-day auto-pause, no backups), Gemini Free tier (training policy), Gradium 100k credit conversion/terms, and Inngest Free (hard pause at 50k executions) must all be verified/upgraded before customer launch.
4. **Pre-existing uncommitted local files** in working folder (`Poppy App.apk`, `Poppy v6.apk`, `Poppy-1.0.5.apk`, `android/.idea/`, `google-services.json`, `server/cloudflare.js`, `wrangler.jsonc`) remain untracked so nothing private or unintended enters Git.

---

## 6. Next Step

**Awaiting explicit owner confirmation** to proceed to **Prompt 02 — Database, identity & continuous synchronization** (versioned Postgres/Supabase schema, RLS tenant isolation for tenants/managers/contractors, private storage policies, append-only audit trail, transactional outbox & reconciliation, typed queries, synthetic dual-organization seed fixtures, and data-sync health view).
