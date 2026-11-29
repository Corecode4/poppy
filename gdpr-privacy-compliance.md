# Poppy GDPR Privacy, Data Inventory & Compliance Package

**Last updated:** 2026-11-29  
**Important Legal Disclaimer (Non-Self-Certification):** This document provides technical architecture, data inventory, implemented DSAR/retention tooling, and operational runbooks to support GDPR readiness. **Engineering work and documentation do NOT constitute legal advice or GDPR certification.** All items marked **[REQUIRES QUALIFIED LEGAL / DPO REVIEW]** MUST be reviewed and signed off by qualified EU/German privacy counsel or an appointed Data Protection Officer (Datenschutzbeauftragter) before onboarding real customers.

---

## 1. Roles, Scope & Data Minimization

- **Data Controller (Verantwortlicher):** Each customer property management company (`organization`) operating Poppy for its residential portfolio. **[REQUIRES QUALIFIED LEGAL / DPO REVIEW: confirm Controller vs. Processor (Art. 28 AVV) contract templates.]**
- **Data Processor (Auftragsverarbeiter):** The Poppy platform operator.
- **Explicit Scope Exclusion (Owner Directive):** Finance, invoicing, bank details (IBAN/BIC), payment processing, and accounting exports are disabled (`FEATURE_FINANCE_MODULE=false`). No financial/bank PII is collected in this build.
- **Data Minimization Implemented Technically:**
  - **No PSTN telephone numbers** on `public.profiles` (in-app username calling only).
  - **Zero hidden AI model reasoning** stored (`agent_runs`, `tool_calls`, `workflow_runs`, `privacy_requests` DB `CHECK` constraints reject `reasoning`/`private_reasoning` keys).
  - **Voice recording OFF by default** (`call_sessions.recording_opt_in = false` with DB `CHECK (recording_opt_in OR audio_storage_path IS NULL)`).
  - **Contractor access instructions masked** (`v_contractor_work_orders`) until the tenant explicitly confirms the appointment, and immediately revoked on completion/cancellation/no-show.
  - **Zero business records in browser `localStorage`.**

---

## 2. Personal Data Inventory & Purpose / Legal Basis Review

| Table / Store | Personal Data Fields | Data Subject Categories | Processing Purpose | Candidate GDPR Legal Basis *(Requires Legal Review)* | Default Retention / Purge Control |
| --- | --- | --- | --- | --- | --- |
| `public.profiles` | `email`, `username`, `full_name`, `preferred_language` | Tenants, Contractors, Managers | Account authentication, org-scoped username calling, portal localization | Art. 6(1)(b) Contract performance / Art. 6(1)(f) Legitimate interest | Active account duration; anonymized via `anonymize_user_personal_data_atomic` on Art. 17 erasure |
| `public.memberships` | `organization_id`, `user_id`, `role`, `status` | All portal users | RBAC & strict multi-tenant organization isolation | Art. 6(1)(b) / Art. 6(1)(f) | Suspended on erasure; membership history retained anonymized |
| `public.tenancies`, `public.units` | `tenant_user_id`, `unit_code`, `access_notes`, `starts_at`, `ends_at` | Tenants | Verifying tenancy ownership & least-privilege repair access | Art. 6(1)(b) Lease / maintenance fulfillment | Duration of tenancy + statutory property management retention **[LEGAL REVIEW]** |
| `public.complaints`, `public.case_closure_summaries` | `title`, `description`, `status`, timeline, evidence refs | Tenants, Managers | Maintenance triage, emergency escalation, repair tracking, verified closure | Art. 6(1)(b) / Art. 6(1)(d) Vital interests (fire/gas emergency) | Active lifecycle + statutory warranty/civil-claim retention (`BGB` / `HGB`) **[LEGAL REVIEW]** |
| `public.attachments` (private bucket `poppy-private-evidence`) | Repair photos, completion evidence, dispute evidence | Tenants, Contractors | Documenting physical defects and completed repairs | Art. 6(1)(b) / Art. 6(1)(f) | Signed URLs expire `<= 900s`; `retention_expires_at` supported |
| `public.conversation_messages` | Chat text (`body`) | Tenants, Managers, Contractors | Case communication & clarification | Art. 6(1)(b) | `retention_expires_at = 90 days`; auto-redacted by `purge_expired_operational_data()` |
| `public.call_sessions` | Minimized `transcript_summary`, optional `audio_storage_path` | Tenants, Staff | In-app voice intake & username calling | Art. 6(1)(b) (call); **Art. 6(1)(a) Explicit opt-in consent** (optional recording only) | `transcript_retention_expires_at = 30 days`; `audio_retention_expires_at` short-lived; auto-purged by `purge_expired_operational_data()` |
| `public.contractors`, `public.contractor_skills`, `public.contractor_availability` | `company_name`, `service_postal_prefixes`, `insurance_verified_until`, slots | Contractors | Approved vendor dispatch & verified scheduling | Art. 6(1)(b) | Active vendor relationship |
| `public.case_feedback`, `public.notifications`, `public.notification_preferences`, `public.organization_invites` | Ratings, comments, notification content, invitee email | All users | Completion verification, dispute handling, delivery preferences, onboarding | Art. 6(1)(b) / Art. 6(1)(f) | Overdue invites expired by `purge_expired_operational_data()`; feedback comments & notifications scrubbed on Art. 17 erasure |
| `public.audit_events`, `public.privacy_requests` | `actor_user_id`, `action`, `outcome`, `correlation_id`, non-PII metadata | All actors | Security accountability, non-repudiation, DSAR proof | Art. 6(1)(c) Legal obligation / Art. 5(2) Accountability / Art. 17(3)(b),(e) | Append-only immutable ledger; preserved pseudonymized/anonymized after profile erasure **[LEGAL REVIEW for exact retention years]** |

---

## 3. Implemented Data Subject Rights (DSAR) & Retention Tooling

Implemented in Migration `0009` ([20261129000900_gdpr_dsar_and_security_hardening.sql](file:///C:/Users/ifsab/Desktop/poppy/supabase/migrations/20261129000900_gdpr_dsar_and_security_hardening.sql)) and [src/privacy/](file:///C:/Users/ifsab/Desktop/poppy/src/privacy/router.ts), verified by [tests/gdpr-privacy-backup.test.js](file:///C:/Users/ifsab/Desktop/poppy/tests/gdpr-privacy-backup.test.js):

1. **Right of Access & Data Portability (GDPR Art. 15 / Art. 20):**
   - Endpoint: `POST /api/privacy/dsar/export` -> RPC `public.export_user_personal_data_atomic(...)`
   - Authorization: Data subject (self) or active organization manager only; cross-tenant and cross-org requests are denied (`403`/`404`).
   - Output: Machine-readable JSON (`gdpr-dsar-export.v1`) containing strictly the data subject's own profile, membership, tenancies, complaints, authored messages, call summaries, feedback, notifications, preferences, and uploaded attachment metadata (zero other-tenant PII, zero secrets). Logged in `privacy_requests` + `audit_events`.
2. **Right to Erasure / Anonymization (GDPR Art. 17):**
   - Endpoint: `POST /api/privacy/dsar/erase` -> RPC `public.anonymize_user_personal_data_atomic(...)`
   - Behavior: Redacts authored `conversation_messages`, wipes `call_sessions.transcript_summary` and `audio_storage_path`, scrubs `case_feedback.comment`, deletes `notifications` & `notification_preferences`, revokes pending invites, suspends org membership, and anonymizes `profiles` (`erased-<id>@anonymized.invalid`, `full_name = 'Erased User'`, `is_active = false`, `allow_ai_calls = false`) when no active memberships remain in other organizations. Preserves anonymized immutable `audit_events` and property maintenance history under Art. 17(3)(b)/(e).
   - **Operational note:** Binary storage blobs in Supabase Storage referenced by cleared `audio_storage_path` or expired `attachments` must also be deleted via a scheduled Storage cleanup job once live Supabase Storage is provisioned.
3. **Automated Retention Purge:**
   - Endpoint (Manager only): `POST /api/privacy/retention/purge` -> RPC `public.purge_expired_operational_data()`
   - Redacts expired messages (`> 90 days`), expired call transcripts (`> 30 days`), expired audio pointers, and marks overdue `organization_invites` as `expired`.

---

## 4. Provider DPA, Subprocessor & International Transfer Checklist

**[ALL ROWS REQUIRE QUALIFIED LEGAL / DPO REVIEW & SIGNED DPA (ART. 28) BEFORE CUSTOMER LAUNCH]**

| Subprocessor / Provider | Role & Data Processed | EU Residency / Transfer Mechanism to Verify | Open Pre-Launch Legal / Commercial Action |
| --- | --- | --- | --- |
| **Supabase (PostgreSQL + Auth + Storage + Realtime)** | Primary operational DB, private evidence storage, auth | Pin project region to **EU (Frankfurt `eu-central-1`)**; verify Supabase DPA & SCCs if US sub-processors apply. | Provision dedicated EU staging & production projects on commercial **Pro/Team** plan; execute DPA; enable PITR. |
| **Google Gemini API (`@google/genai`)** | Structured maintenance triage & tool-calling turns (user complaint text, non-secret metadata) | Verify **Paid Tier** API terms (confirm **zero training on customer prompts/outputs**), DPA / Cloud Data Processing Addendum (CDPA), and EU processing endpoint options. | Confirm paid API billing entitlement (do NOT rely on AI Ultra consumer subscription or unpaid tier); sign CDPA. |
| **Gradium (`api.gradium.ai`)** | Real-time DE/EN STT & TTS voice processing (ephemeral audio + short utterance text) | Verify Gradium DPA, data retention (zero-retention streaming), EU server pinning (`eu-west` / EU endpoint), and commercial plan terms. | Confirm remaining credit balance, credit-to-minute conversion, commercial terms, and EU residency in Gradium Studio. |
| **Inngest** | Durable dispatch workflow orchestration (event IDs, org/complaint/work-order IDs — minimize PII in event payloads!) | Verify Inngest DPA, EU region availability or EU-US DPF / SCCs, and payload retention period. | Keep event payloads strictly ID-only (avoid tenant names/addresses in Inngest payloads); provision commercial plan + sign DPA. |
| **Commercial Web Host (e.g., Vercel Pro / EU Container Host) & Persistent Audio Gateway Host** | Web frontend/API + stateful WebSocket Audio Gateway | **Vercel Hobby is strictly non-commercial.** Pin web & Audio Gateway compute to **EU region (`fra1` Frankfurt)**. | Provision commercial web plan + EU stateful container host (e.g., Fly.io `fra`, Railway EU, or GCP Cloud Run `europe-west3`) + sign DPA. |
| **Web Push / Firebase Cloud Messaging (Optional)** | Push notification delivery tokens & short generic titles | Minimize PII in push notification titles/bodies (no personal details on lock screens); verify Google Firebase DPA. | Configure only if push delivery is enabled for customer orgs; keep push notifications generic ("New maintenance update"). |

---

## 5. AI Transparency Disclosure (EU AI Act & GDPR Art. 13/14/22)

- **Mandatory User-Facing AI Disclosure:** Every voice call session (`AI_DISCLOSURE_TEXT` in DE & EN) and portal AI call screen explicitly discloses that the user is interacting with the Poppy AI assistant (`@poppy_ai`), with separate default-OFF consent for optional audio recording.
- **No Solely Automated Legal/Significant Decisions (GDPR Art. 22):** Default safe autonomy (`routine_preauthorized_only`) restricts AI to routine administrative maintenance tasks. Legal decisions, lease disputes, hazardous actions, emergencies, unapproved spending, and deferred financial actions are deterministically escalated to humans or emergency services (`112`).
- **[REQUIRES QUALIFIED LEGAL / DPO REVIEW]:** Confirm final German/English Privacy Notice (`Datenschutzerklärung`), Impressum, Terms of Service, and EU AI Act Art. 50 transparency wording with legal counsel before onboarding customers.

---

## 6. Personal Data Breach & Security Incident Runbook (GDPR Art. 33 / 34)

1. **Detect & Contain (0–1 hour):**
   - Monitor `/api/platform/telemetry` (`401`/`403`/`429` spikes, secret-scanner alerts, dead-letter spikes).
   - Immediately trip affected kill switches via `POST /api/platform/kill-switches` (`autonomy`, `ai`, `voice`, `dispatch`) or lock `KILL_SWITCH_*=true` in environment config.
   - Rotate compromised session secrets, API keys (`GEMINI_API_KEY`, `GRADIUM_API_KEY`, `INNGEST_SIGNING_KEY`, `VOICE_GATEWAY_SIGNING_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`), and invalidate sessions.
2. **Assess Scope (1–12 hours):**
   - Query immutable `public.audit_events` and redacted logs by `correlation_id` / `X-Trace-Id` to determine affected organizations, data subjects, and record categories.
   - Preserve forensic logs without tampering; do NOT delete `audit_events`.
3. **Notify Controllers & Authorities (<= 72 hours per GDPR Art. 33):**
   - Notify affected customer organizations (Data Controllers) **without undue delay** so they can meet the 72-hour supervisory authority notification deadline (e.g., relevant German *Landesdatenschutzbeauftragte*).
   - If high risk to individuals' rights and freedoms exists, assist Controllers with direct data-subject notification (Art. 34). **[REQUIRES QUALIFIED LEGAL / DPO REVIEW BEFORE EXTERNAL DISPATCH.]**
4. **Remediate & Post-Mortem:**
   - Patch root cause, add regression negative tests, run `npm run security:secret-scan` + `npm run verify`, and update `security-threat-model.md`.

---

## 7. Commercial Plan Requirements & Cost Assumptions (Non-Binding Estimates)

*Actual vendor pricing must be verified directly in each provider's commercial dashboard prior to signing customer contracts; no services have been purchased.*

| Component | Minimum Commercial Requirement | Free/Hobby Tier Allowed for Customers? | Cost Assumption / Scaling Driver |
| --- | --- | --- | --- |
| **Web Hosting (Vercel Pro or EU Container PaaS)** | Commercial tier (e.g., Vercel Pro or managed EU Node container) | **NO** — Vercel Hobby is strictly personal/non-commercial | Base seat/instance fee + bandwidth/function invocations |
| **Persistent Audio Gateway (Stateful WS Node Host)** | EU persistent container (e.g., Fly.io `fra` / Cloud Run / Hetzner+Docker) | **NO** — Vercel serverless cannot host persistent WebSockets | Always-on lightweight container (~1–2 vCPU / 512 MB–1 GB RAM per ~100 concurrent WS streams) |
| **Database & Storage (Supabase Pro + PITR)** | Commercial Pro/Team in `eu-central-1` with daily backups + PITR | **NO** — Free tier pauses and lacks PITR/SLA | Base project fee + PITR add-on + DB/private photo storage GB |
| **Gemini API (Google AI / Vertex Paid Tier)** | Commercial Paid Tier with zero-training terms verified | **NO** — AI Ultra consumer plan ≠ unlimited API entitlement | Per-1M input/output tokens; bounded by `AUTONOMY_MAX_DAILY_AI_TOKENS` (default `250,000`/day) |
| **Gradium Voice (STT + TTS)** | Commercial plan + verified credit conversion rate | Verify terms of existing `100,000` credits first | Observed Prompt 04 live sample: ~`37–40` est. credits per short roundtrip (`1` credit/TTS char, `3` credits/STT sec); bounded by `AUTONOMY_MAX_DAILY_GRADIUM_CREDITS` (default `5,000`/day) |
| **Inngest Durable Workflows** | Commercial plan (staging + production isolated envs) | Local Dev only; commercial plan for production | Per workflow step execution; bounded retries & concurrency |
| **Transactional Email (e.g., Postmark / Resend EU)** | Commercial SMTP/API with SPF/DKIM/DMARC | Required before enabling production sign-in/invites | Per 1,000 transactional emails |
