# Poppy Build State Ledger (`BUILD_STATE.md`)

**Last updated:** 2026-11-29  
**Current Playbook Step:** **Prompt 05 — Complaint intake, triage & policy (LOCAL PG 19 VERIFIED / STAGING APPLY BLOCKED ON `DATABASE_URL` — awaiting owner approval before Prompt 06)**  
**Safe Working Branch:** `build/platform-foundation` (branched off `poppy` baseline `3bc2efe`, incorporating `3c805a0` WAV finalization; `poppy` remains untouched as rollback point)  
**Verified Checkpoints:**
- `checkpoint/prompt-01-foundation` (`9654e28`) — Prompt 01 baseline, architecture, gap matrix, config validator, autonomy policy, adapters, CI.
- `checkpoint/prompt-02-database-rls-sync` (`c463b68`) — Prompt 02 Postgres schema (24 tables), `FORCE RLS`, private signed storage, atomic RPCs, transactional outbox, dual-org seeds, sync health.
- `checkpoint/prompt-03-agent-brain-tools` (`41b0576`) — Prompt 03 `@google/genai@3.6.1`, bounded 4-handler Master Agent, 14-tool Zod registry, injection/secret/cross-tenant/grounding guards.
- `checkpoint/prompt-04-gradium-voice-calling` (`a647fbd`) — Prompt 04 live DE/EN Gradium verification (`77` est. credits, `0` phone charges), standalone non-Vercel WebSocket Audio Gateway, org-scoped username calling, accessible DE/EN voice UI.
- `checkpoint/prompt-05-intake-triage-policy` — Prompt 05 migration `0005` (`policy_decisions`, `intake_complaint_atomic`, `v_intake_triage_queue`), DE/EN structured intake & photo validation, deterministic 6-trade & emergency safety classifier with configurable org rules, explicit duplicate linking, and accessible DE/EN intake UI.

**Customer Access Status:** **DISABLED** (`FEATURE_CUSTOMER_ACCESS=false`)  
**Owner Scope Directive (2026-11-29):** Financing, invoicing, payment processing, and accounting exports are **explicitly skipped/deferred** (`FEATURE_FINANCE_MODULE=false`).

---

## 1. Prompt 05 Changes & Artifacts (Complaint Intake, Triage & Policy)

### Added Files
- `supabase/migrations/20261129000500_intake_triage_policy_and_escalation.sql` — Adds `public.policy_decisions` (with `FORCE RLS` & no-hidden-reasoning CHECK), atomic coupled-write `public.intake_complaint_atomic(...)` RPC (atomically persisting `complaints`, `policy_decisions`, optional private `attachments`, `status_events`, escalation `approvals`, append-only `audit_events`, and `transactional_outbox`), and `public.v_intake_triage_queue` (`security_invoker = true`) surfacing tenant and manager triage views.
- `src/intake/templates.ts` — DE/EN localized category labels, missing-data follow-up questions, approved emergency safety templates (gas, fire, electrical danger, flooding, generic — never offering unsafe DIY), duplicate prompt templates, malicious rejection notices, and `containsUnsafeDiyInstruction()` safety guard.
- `src/intake/policy-triage.ts` — Deterministic safety & trade classifier (`evaluateIntakeTriage`) backed by configurable company rules (`public.policies.rules`: extra emergency/urgent keywords, category urgency overrides, required facts before dispatch, configurable emergency/urgent/routine SLA windows) supporting all 6 maintenance trades (`water_leak`, `heating`, `electrical`, `locks`, `appliances`, `general_maintenance`) plus `emergency_hazard`.
- `src/intake/duplicates.ts` — Same-unit open complaint duplicate detector (`detectDuplicateComplaints`) returning explicit candidates for linking (`duplicate_of_complaint_id`) rather than silently merging.
- `src/intake/service.ts` — Verified account tenancy/unit context resolution, optional Gemini + deterministic DE/EN fact extraction, private photo validation (JPEG/PNG/WebP ≤ 5 MB, SHA-256, org-prefixed path), critical prompt-injection blocking + audit logging, `submitStructuredIntake`, `completeMissingIntakeFacts`, `listIntakeTriageQueue`, and manager-only `updatePropertyEmergencyContact`.
- `src/intake/router.ts` & `src/intake/index.ts` — Authenticated Express router (`/api/intake/cases`, `/api/intake/complaints`, `/api/intake/complaints/:id/complete-facts`, `/api/intake/properties/:propertyId/emergency-contact`).
- `public/poppy-intake-client.js` & `public/poppy-intake.html` — Accessible DE/EN intake UI with client photo validation & preview, emergency alert banner, duplicate-linking prompt, and missing-data feedback.
- `tests/intake-triage-policy.test.js` — Real PostgreSQL 19 tests proving migration `0005` upgrade path, all 6 categories + configurable org rules + unsafe-DIY block, routine complete intake with photo + tenant/manager queue visibility, all 4 emergency routes (gas/fire/electrical/flood) + configurable property emergency contacts + escalation approvals, incomplete missing-data completion flow, duplicate detection + explicit linking, and malicious prompt-injection/SVG/cross-tenant/contractor denials.

### Modified Files
- `src/agent/tools.ts` — Expanded deterministic maintenance classifier keywords (`heizkörper`, German/English appliance vocabulary) and prioritized specific appliance matching ahead of generic plumbing/drain keywords while keeping emergency hazards highest priority.
- `src/index.ts` — Re-exported `src/intake/index.ts`.
- `server/app.js` — Mounted `/api/intake` router preserving all existing Poppy endpoints.
- `tests/database-rls-sync.test.js` & `tests/platform-foundation.test.js` — Generalized migration count assertions to track versioned migrations dynamically (`>= 5`).
- `acceptance-matrix.md` & `BUILD_STATE.md` — Updated Prompt 05 verification ledger and migration table.

---

## 2. Versioned Migration Ledger (5 Migrations on Disk)

| Migration ID | Local PG 19 (Fresh) | Local PG 19 (Upgrade) | Live Staging Supabase |
| --- | --- | --- | --- |
| `20261129000100_foundation_core_schema` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000200_rls_and_private_storage` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000300_atomic_rpcs_outbox_and_sync_health` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000400_sync_health_indexes_and_tool_call_rpc` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |
| `20261129000500_intake_triage_policy_and_escalation` | **PASS** | **PASS** | **PENDING (Blocker: no `DATABASE_URL`)** |

---

## 3. Exact Commands & Observed Verification Results

| Command | Result | Mode | Details |
| --- | --- | --- | --- |
| `npm run lint` | **PASS** (exit `0`) | Local | 0 errors, 0 warnings across `src/`, `server/`, `api/`, `netlify/`, `scripts/`, `tests/`. |
| `npm run typecheck` | **PASS** (exit `0`) | Local | Strict TypeScript check passed with 0 errors. |
| `npm run build` | **PASS** (exit `0`) | Local | Clean emit to `dist/`. |
| `npm test` | **PASS** (exit `0`) | **Local + Real PG 19 + Local WS** | **35 / 35 tests passed** (`13` baseline Poppy + `5` Prompt 01 + `4` Prompt 02 + `5` Prompt 03 + `4` Prompt 04 + `4` Prompt 05 intake/triage/policy tests; 0 failures). |

---

## 4. Remaining Risks & Open Blockers

1. **Missing staging Supabase (`DATABASE_URL`), Gemini (`GEMINI_API_KEY`), and Inngest credentials** remain the live-staging blockers for Prompts 02, 03, 05, and 06; all 5 versioned migrations and logic are fully verified locally against real PostgreSQL 19.
2. **Gradium Studio balance/EU-pinning check** and **hosted Audio Gateway + commercial web hosting (non-Vercel Hobby)** remain tracked for Prompts 09–10.

---

## 5. Next Step

**Awaiting explicit owner confirmation** to proceed to **Prompt 06 — Contractor dispatch & durable workflow** (`inngest` SDK + `inngest/express` durable workflows triggered by committed outbox events, signed requests, bounded concurrency, retries & dead-letter recovery, approved contractor selection by trade/service area/availability/insurance/SLA/budget, explicit work-order states, version-locked booking concurrency preventing double-booking, durable event waits/deadlines, escalation to manager exception queue, and outbox reconciliation recovery after restarts).
