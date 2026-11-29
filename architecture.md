# Poppy Autonomous Residential Maintenance Platform — Architecture & Gap Matrix

**Last updated:** 2026-11-29  
**Baseline commit audited:** `3bc2efe` (branch `poppy`, plus `3c805a0` WAV finalization)  
**Working branch:** `build/platform-foundation`  
**Customer access status:** **DISABLED** (`FEATURE_CUSTOMER_ACCESS=false`)

---

## 1. Executive Summary & Scope Boundary

Poppy is an existing standalone property operations prototype built on **Node.js 22 (ESM)**, **Express 5**, **SQLite / Turso (`@libsql/client`)**, **Gradium REST STT/TTS**, **Web Push + Firebase Cloud Messaging (FCM)**, **Android WebAuthn passkeys**, and three web portals (`public/poppy-app.html`, `public/poppy.html`, `public/poppy-staff.html`) plus Android clients (`android/`).

Our target is a **customer-ready German/English (`de`/`en`) residential maintenance management platform** that automates routine administrative work using bounded autonomy, a real multi-tenant Postgres database (Supabase), guarded Gemini AI orchestration, real-time Gradium in-app username voice calling (no PSTN/Twilio), and durable background workflows (Inngest), while keeping physical repairs with human contractors and escalating emergency, legal, and exceptional actions safely.

> **Owner Scope Directive (2026-11-29) — Financing / Invoicing Deferred:**  
> Per explicit owner instruction, **financing, invoice intake/extraction, invoice-to-work-order matching, payment adapters, money movement, and accounting exports are skipped/deferred** for the current build.
> - `FEATURE_FINANCE_MODULE` defaults to `false` and is enforced off in configuration.
> - Autonomy policy hard-blocks all `financial_payment`, `unapproved_spending`, and `external_purchase` actions.
> - Prompt 08 is scoped to **Physical Completion Verification, Reopen/Dispute Handling, Atomic Case Closure Summary, and Non-Financial Operational Reports**.

---

## 2. Stack Adoption Decision (Preserve vs. Evolve)

| Layer | Existing Poppy Baseline | Adopted Target Architecture | Rationale |
| --- | --- | --- | --- |
| Runtime & Language | Node.js `22.x` ESM JavaScript (`server/*.js`) | **Node.js `>=22.18 <23` + strict TypeScript (`src/*.ts` → `dist/`)** | Preserves working Express modules & 12 passing tests while adding strict static typechecking (`tsc --noEmit`), build compilation (`tsc`), and Zod runtime validation. |
| Web & API Server | Express `5.1.0`, Helmet `8.1.0`, vanilla HTML/CSS/JS portals (`public/`) | **Express 5 Trusted Backend** + progressive DE/EN portal upgrade preserving Poppy visual identity (`#281641`/`#3d216d`) | Avoids unnecessary rewrite of working routes, Android WebView/APK endpoints, and UI identity in Prompt 01. Cleanly supports `inngest/express`, `@supabase/supabase-js`, and `@google/genai`. Next.js web frontend remains an optional shell for Vercel Pro deployment if desired in Prompt 07 without duplicating backend logic. |
| System of Record | Local SQLite (`data/poppy.sqlite`) / Turso (`@libsql/client`) | **Supabase / PostgreSQL** with RLS, atomic RPCs/transactions, append-only audit logs, private storage, and transactional outbox (Prompt 02); SQLite adapter retained for legacy tests until cutover | Required for authoritative multi-organization isolation, Postgres RLS, Realtime subscriptions, signed private storage, and transactional outbox reconciliation. |
| AI Orchestration | Deterministic browser intent classifier + regex `agent-brain.js` | **Gemini API (`@google/genai`)** with typed function calling, Zod structured outputs, deterministic pre-execution policy engine (Prompt 03) | Replaces brittle regex heuristics with bounded, auditable AI reasoning while keeping deterministic safety & authorization outside model control. |
| Voice & Calling | Gradium REST WAV (`POST /speech/asr`, `POST /speech/tts`) + 2s HTTP event polling | **Gradium real-time WebSocket STT/TTS** via dedicated **Audio Gateway** + authenticated username signaling + REST WAV / text fallback (Prompt 04) | Eliminates turn-based polling latency, supports barge-in/interruption, DE/EN switching, and keeps permanent keys off browsers and serverless functions. |
| Durable Workflows | In-process 10s `setInterval` + Netlify cron + Vercel Queue rehearsal | **Inngest (`inngest/express`)** driven by committed Postgres outbox events (Prompt 06) | Guarantees durable steps, signed requests, bounded concurrency, dead-letter handling, and restart-safe scheduling even when users log out. |
| Mobile / Closed-App Push | Web Push (`web-push`) + Android FCM (`native-push.js`) + Android Passkeys (`@simplewebauthn/server`) | **Preserved & scoped** to organization/contractor RBAC in Prompts 02, 04, and 06 | Working closed-app worker alert infrastructure is preserved rather than rebuilt. |

---

## 3. Four-Plane Architectural Separation

```mermaid
flowchart LR
  subgraph P1["1. Browser & Mobile Client Plane (Untrusted)"]
    T["Tenant Portal (DE/EN)"]
    M["Manager Console (DE/EN)"]
    C["Contractor Portal & Android App"]
  end

  subgraph P2["2. Trusted Backend Plane (Express 5 + TypeScript)"]
    AUTH["Auth, Org RBAC & Session Guard"]
    POL["Deterministic Policy, Budgets & Kill Switches"]
    AGENT["Master Agent & Guarded Tool Registry (Gemini API)"]
    API["REST / RPC API & Outbox Writer"]
  end

  subgraph P3["3. Durable Jobs Plane (Inngest)"]
    OUTBOX["Outbox Relay & Reconciliation"]
    ING["Inngest Workflows (Dispatch, Wait, Retry, Escalate)"]
  end

  subgraph P4["4. Real-Time Audio Transport Plane (Stateful Gateway)"]
    GW["Persistent WebSocket Audio Gateway (Non-Vercel)"]
    GRAD["Gradium Real-Time STT/TTS"]
  end

  subgraph DATA["Authoritative Data Plane (Supabase / Postgres)"]
    PG["Postgres + RLS + Audit + Transactional Outbox"]
    ST["Private Storage (Signed URLs)"]
    RT["Authorized Supabase Realtime"]
  end

  P1 -->|"HTTPS + Auth Cookie/JWT"| P2
  P1 <-->|"Authenticated WSS Audio"| GW
  GW <-->|"Server-side API Key / Ephemeral Auth"| GRAD
  GW -->|"Verified Transcripts & Call State"| API
  P2 -->|"Atomic Tx + RLS"| PG
  P2 -->|"Signed Upload/Read"| ST
  PG -->|"Post-Commit"| RT
  RT -->|"Authorized Updates"| P1
  PG -->|"Committed Outbox Events"| OUTBOX
  OUTBOX -->|"Signed Events"| ING
  ING -->|"Idempotent Callbacks"| API
```

### Trust Boundaries & Invariants
1. **Browser / Mobile Client Plane (`public/`, `android/`):** Untrusted. Never stores permanent API keys, service-role database keys, or authoritative business state in `localStorage`/static arrays.
2. **Trusted Backend Plane (`server/`, `src/`):** Single server-side authority for configuration validation, identity derivation, organization membership checks, policy checks, budget enforcement, kill switches, Gemini API calls, and atomic database commits.
3. **Durable Jobs Plane (`src/jobs/` → Inngest):** Runs asynchronously via signed HTTP invocations (`/api/inngest`), triggered strictly from committed outbox events. All steps use stable idempotency keys and optimistic concurrency/locking.
4. **Real-Time Audio Transport Plane (`src/audio-gateway/`):** Must run on a **persistent stateful host** (e.g., Fly.io, Railway, Render, or Cloud Run with WebSocket support) — **never** inside Vercel serverless functions. Falls back to existing REST WAV (`POST /api/poppy-public/voice/*`) and text chat if the gateway or Gradium is unavailable.

---

## 4. Provider Runtime Limits, Plan Terms & Audio Gateway Decision

Verified against current official documentation (2026-11-29). Unverified account-specific entitlements are explicitly flagged and must be verified before customer launch.

| Provider | Verified Plan Terms & Runtime Limits | Current Account / Credential Status | Launch Requirement / Architectural Decision |
| --- | --- | --- | --- |
| **Vercel** | **Hobby plan is strictly non-commercial** (personal/non-commercial testing only). Serverless functions are ephemeral with tight execution caps (10–60s on Hobby; up to ~300s on Pro) and **do not support persistent long-lived WebSocket servers**. | Pilot site exists (`poppy-property-ops`, team `poppy-4606`); commercial plan status **UNVERIFIED**. | Do **not** onboard commercial customers on Vercel Hobby. Commercial launch requires **Vercel Pro** (or equivalent commercial host) AND offloading persistent audio sockets to a separate Audio Gateway. |
| **Audio Gateway (Chosen)** | Dedicated persistent Node.js WebSocket Audio Gateway (`src/audio-gateway/`) hosted on a stateful WebSocket-capable runtime (Fly.io / Railway / Render / Cloud Run), with optional LiveKit upgrade path if multi-party WebRTC is later needed. | Not yet deployed (interface & adapter scaffolded in Prompt 01; live integration in Prompt 04). | Decouples long-lived Gradium audio connections from serverless timeouts and keeps permanent Gradium credentials strictly server-side. |
| **Gradium** | Real-time bidirectional WebSocket STT (with Semantic VAD) & TTS plus REST endpoints; supports **EN, DE, FR, ES, PT** (DE/EN natively supported). Credit model: **1 credit = 1 TTS character**, **3 credits = 1 second of STT**. Free tier (45k credits/mo) is non-commercial sandbox. | `GRADIUM_API_KEY` present in local `.env` (existing REST WAV verified in pilot). Owner's **100,000 existing credits, commercial terms, and WebSocket/ephemeral token capabilities are UNVERIFIED**. | Verify live account quota, credit burn, DE/EN synthesis/recognition quality, and WebSocket auth in Prompt 04 without purchasing extra credits. |
| **Supabase / Postgres** | Free tier: **500 MB DB**, 1 GB storage, 5 GB egress, 200 concurrent Realtime connections, **no automated daily backups**, and **auto-pauses after 7 days of inactivity**. RLS fully supported on all tiers. Pro plan ($25/mo): 8 GB DB, 100 GB storage, 500 Realtime connections, daily backups, no auto-pause. | **BLOCKER (for Prompt 02 staging apply):** No `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, or `DATABASE_URL` configured yet. | Develop & verify migrations locally first; require dedicated staging project (and Pro plan with backups + DPA for commercial production). |
| **Gemini API (`@google/genai`)** | Unified official SDK (`@google/genai`) supporting function calling and Zod structured outputs. **Consumer Google AI Ultra / Pro subscriptions do NOT provide unlimited developer API quota or cover API billing.** Free API tier permits data use for product improvement (unsuitable for GDPR customer PII). | **BLOCKER (for Prompt 03 live test):** No `GEMINI_API_KEY` configured yet; API billing tier & model entitlement **UNVERIFIED**. | Verify API key, paid billing tier, model availability, rate limits, and zero-training/DPA terms before sending real customer data. |
| **Inngest** | First-class Node/Express middleware (`inngest/express`) and Next.js (`inngest/next`). Bills by executions (`1` run + `1` per `step.*`). Free tier: **50,000 executions/mo**, **5 concurrent steps**, 24h trace retention, **hard pause when limit reached** (no overage). | **BLOCKER (for Prompt 06 live staging):** No `INNGEST_EVENT_KEY` or `INNGEST_SIGNING_KEY` configured yet. | Use local Inngest Dev Server + unit tests during development; require separate staging/production keys and commercial plan for production SLA. |
| **Legacy Pilot Infra (Netlify / Turso / Cloudflare / Firebase Spark)** | Existing live pilot runs on Netlify (`poppy-arbio-ops`), Turso (`poppy-live`), Vercel proxy, and Firebase Spark FCM (`poppy-android-verification`). | Present & untouched. | Do **not** modify production pilot resources during foundation builds; preserve compatibility until Prompt 10 staged cutover. |

---

## 5. Gap Matrix: Existing Poppy vs. Customer-Ready DE/EN Platform

| Domain | Existing Poppy Implementation | Target Customer-Ready DE/EN Platform | Gap Severity | Planned Prompt |
| --- | --- | --- | --- | --- |
| **1. Identity & Multi-Org Tenancy** | Single `POPPY_OFFICE_EMAIL` admin, `users` + `sessions` SQLite tables, dev 6-digit email codes, prod password/invite + Android WebAuthn passkeys. No organizations, no tenant accounts, no multi-tenant isolation. | Multi-organization schema (`organizations`, `memberships`, `users/profiles`), authenticated **Tenants**, **Property Managers**, and **Contractors**, server-derived role claims, strict RLS cross-org isolation. | **Critical** | Prompt 02 |
| **2. Database & Continuous Sync** | SQLite/Turso (`@libsql/client`), runtime `CREATE TABLE IF NOT EXISTS`, base64 images stored directly in DB, no versioned migrations, no transactional outbox, no append-only audit log. | Supabase/Postgres versioned migrations, typed queries, UUIDs, UTC timestamps, optimistic concurrency versions, private Storage signed URLs, append-only `audit_events`, `transactional_outbox` with replay & sync-health view. | **Critical** | Prompt 02 |
| **3. AI Agent Brain & Guarded Tools** | Browser-side Naive Bayes (`poppy-intent.js`) + regex turn machine (`poppy-dialogue.js`) + regex worker feedback parser (`agent-brain.js`). No LLM, no tool registry, no prompt-injection defense. | Gemini API (`@google/genai`) master agent with modular communication/decision/operations/monitoring handlers (finance handler excluded), typed Zod tool registry, deterministic policy checks, fail-closed errors, bounded steps/tokens/cost, structured decision summaries (no hidden reasoning stored). | **Critical** | Prompt 03 |
| **4. Gradium Voice & Username Calling** | Turn-based WAV upload (`POST /voice/stt`, `POST /voice/tts`) + 2s HTTP event polling (`/api/events`, `/api/signal`) + Web Push/FCM alerts. English-only TTS; no real-time streaming, no barge-in, no AI disclosure/recording opt-in separation, no credit metering. | Dedicated Audio Gateway for Gradium real-time streaming STT/TTS + authenticated org-scoped username calling (AI agent & platform users), DE/EN selection, connect/ringing/active/end states, interruption safety, reconnect, text fallback, AI disclosure, separate recording opt-in, latency & credit telemetry. | **High** | Prompt 04 |
| **5. Complaint Intake, Triage & Safety Policy** | Public anonymous form/voice intake (`propertyCode`, `guestName`, `problem`, optional base64 photo) with simple urgent regex (`/flood\|fire\|smoke\|gas leak.../i`). No verified tenancy lookup, no emergency safety script/routing, no duplicate linking, mostly English. | Authenticated DE/EN structured intake (voice/text/existing channels) bound to verified tenant + unit; deterministic safety classifier + configurable org rules + Gemini fact extraction; immediate emergency safety guidance & property emergency contacts (never self-diagnosing or unsafe DIY); duplicate detection with linking; atomic commit to complaint + history + policy + outbox. | **Critical** | Prompt 05 |
| **6. Work Orders, Contractor Dispatch & Durable Workflows** | `poppy_automation_jobs` polled every 10s (or 1m Netlify cron), primary/backup route switch after 1 failed attempt, escalation note after 3 attempts, 44m overlap check in `calls.js`. No Inngest, no dead-letter recovery, no contractor skills/area/insurance/budget matching. | Inngest durable workflows triggered by committed outbox events; signed requests, exponential retries, bounded concurrency, dead-letter recovery; approved contractor matching (trade, service area, availability, qualification, SLA, budget); explicit work-order states (`awaiting_assignment` → `resolved`), version-locked bookings, durable waits/deadlines, manager exception queue. | **Critical** | Prompt 06 |
| **7. Customer Portals & Live Operations** | 3 English-only vanilla HTML/JS portals (`poppy-app.html`, `poppy.html`, `poppy-staff.html`), 10–20s snapshot polling, `localStorage.poppy_case` for anonymous guest tracking, static CRM chat stub, no pagination, no DE/EN switcher, no per-org/case autonomy switch. | Responsive, accessible **DE/EN** Tenant, Contractor, and Manager portals preserving Poppy visual identity; authorized Supabase Realtime + safe polling fallback; search, filters, pagination, loading/empty/error states, mobile keyboard nav; notification preferences & unread state; per-org & per-case autonomy switch; demo fixtures isolated from customer accounts. | **High** | Prompt 07 |
| **8. Verification, Closure & Non-Financial Reports** | Assigned worker can set `done`; guest can submit resolved/unresolved feedback to close or reopen. No contractor completion evidence workflow, no structured closure summary, no real DB operational reports. | Contractor completion evidence + tenant verification (or approved manager exception); reopen/dispute protection against premature closure; atomic closure summary + notification + audit event; real DB manager reports (open cases, resolution time, SLA/exceptions). | **High** | Prompt 08 (non-financial scope) |
| **9. Finance, Invoicing & Payments** | Not implemented. | **EXPLICITLY DEFERRED / SKIPPED per Owner Directive (2026-11-29).** Feature flag hard-off; autonomy policy denies financial/payment actions. | **Deferred** | Deferred (excluded from current build) |
| **10. Security, Privacy (GDPR), Telemetry & Release** | Basic Helmet (CSP disabled), in-memory rate limits, SHA-256 token hashing, scrypt passwords, `deploy-clean.ps1` secret path check. No CSP/CSRF audit, no rate-limit store, no redacted structured telemetry, no GDPR inventory/export/deletion, no backup/restore drill, no CI pipeline. | Full adversarial security review, threat model, negative tests (prompt injection, exfiltration, escalation, races), redacted structured telemetry & trace IDs, outbox alerts, kill switches, backup/restore drill, synthetic load metrics, GDPR inventory/retention/DPA checklist/incident runbook, CI + staged release gates. | **Critical** | Prompts 01, 09, 10 |

---

## 6. Default Safe Autonomy, Configurable Budgets & Kill Switches

Implemented in [`src/policy/autonomy.ts`](src/policy/autonomy.ts) and [`src/config/feature-flags.ts`](src/config/feature-flags.ts):

1. **Default Safe Autonomy Mode (`routine_preauthorized_only`):**
   - **Allowed (when enabled and not kill-switched):** Routine maintenance intake, structured follow-up questions, deterministic triage/classification, status notifications, proposing appointments, dispatching preapproved routine work orders within configured bounds.
   - **Hard-Blocked (fail-closed — always denied or escalated to human/emergency):**
     - `legal_decision` (lease termination, rent reduction/Mietminderung, eviction, liability claims)
     - `hazardous_action` (gas, fire, live electrical, structural collapse DIY instructions or unattended mitigation)
     - `emergency_self_diagnosis` (immediate hazards must surface approved emergency instructions and on-call/112 contacts without delay)
     - `unapproved_spending` (any spend above `AUTONOMY_MAX_PREAUTH_MAINTENANCE_CENTS`, which defaults to `0` — i.e., explicit manager authorization required)
     - `financial_payment` / `invoice_settlement` (hard-disabled per owner directive)
     - `external_purchase` (no purchasing services/parts externally)
2. **Configurable Budgets (validated by Zod at startup):**
   - `AUTONOMY_MAX_AGENT_STEPS` (default `8`, range `1..25`)
   - `AUTONOMY_MAX_DAILY_AI_TOKENS` (default `250000`)
   - `AUTONOMY_MAX_DAILY_GRADIUM_CREDITS` (default `5000`, protecting existing 100k pool)
   - `AUTONOMY_MAX_PREAUTH_MAINTENANCE_CENTS` (default `0`, EUR minor units; requires explicit approval unless raised by org policy)
3. **Independent Kill Switches (server-side, fail-closed):**
   - `KILL_SWITCH_AUTONOMY` — halts all autonomous state-changing actions immediately
   - `KILL_SWITCH_AI` — disables Gemini LLM calls (falls back to deterministic safe intake/escalation)
   - `KILL_SWITCH_VOICE` — disables Gradium STT/TTS and real-time voice sessions (falls back to text)
   - `KILL_SWITCH_DISPATCH` — halts automated contractor offers/calls (routes to manager exception queue)
4. **Customer Access Gate:**
   - `FEATURE_CUSTOMER_ACCESS` defaults to `false`. Configuration validation prevents enabling customer access unless environment is explicitly configured for commercial hosting (`COMMERCIAL_HOSTING_VERIFIED=true`).

---

## 7. Environment Separation & Readiness Checklist

Three isolated environment profiles are enforced via `APP_ENV` (`local`, `staging`, `production`) and separate env templates (`.env.example`, `.env.staging.example`, `.env.production.example`):

| Requirement | Local (`APP_ENV=local`) | Staging (`APP_ENV=staging`) | Production (`APP_ENV=production`) | Current Status |
| --- | --- | --- | --- | --- |
| Node.js `>=22.18 <23` & reproducible `npm ci` | Required | Required | Required | **READY** (`v22.23.2`, lockfile updated) |
| Lint / Typecheck / Build / Unit Tests + CI | Required | Required | Required | **READY** (Prompt 01) |
| Legacy SQLite local DB (`data/poppy.sqlite`) | Present | Do not use | Prohibited | **READY (local only)** |
| Dedicated Supabase/Postgres staging project & credentials | Local Postgres/Supabase CLI or mock | Separate staging project required | Separate Pro+ project with daily backups | **BLOCKER (missing credentials)** |
| Gemini API key & verified paid/DPA entitlement | Mock or dev key | Dedicated staging key | Dedicated paid key + DPA | **BLOCKER (missing credentials)** |
| Gradium API key & verified quota/terms | Present in `.env` (unverified terms) | Dedicated staging budget cap | Verified commercial quota | **PARTIAL (local key set; quota/terms unverified)** |
| Dedicated Audio Gateway (non-Vercel WebSocket host) | Local Node process | Staging stateful host | Commercial HA stateful host | **PENDING (Prompt 04)** |
| Inngest event & signing keys | Local Inngest Dev Server | Separate staging environment | Separate Pro+ environment | **BLOCKER (missing credentials)** |
| Commercial web hosting (non-Vercel Hobby) | Localhost | Preview/Staging (no customers) | Vercel Pro or equivalent commercial host | **BLOCKED FOR LAUNCH (Hobby is non-commercial)** |
| Customer access enabled (`FEATURE_CUSTOMER_ACCESS`) | `false` | `false` | `false` until Prompt 10 Go/No-Go | **SAFELY DISABLED** |
