# Poppy Build State Ledger (`BUILD_STATE.md`)

**Last updated:** 2026-11-29  
**Current Playbook Step:** **Prompt 04 — Gradium voice & username calling (LIVE DE/EN GRADIUM + LOCAL GATEWAY/PG VERIFIED — awaiting owner approval before Prompt 05)**  
**Safe Working Branch:** `build/platform-foundation` (branched off `poppy` baseline `3bc2efe`, incorporating `3c805a0` WAV finalization; `poppy` remains untouched as rollback point)  
**Verified Checkpoints:**
- `checkpoint/prompt-01-foundation` (`9654e28`) — Prompt 01 baseline, architecture, gap matrix, config validator, autonomy policy, adapters, CI.
- `checkpoint/prompt-02-database-rls-sync` (`c463b68`) — Prompt 02 Postgres schema (24 tables), `FORCE RLS`, private signed storage, atomic RPCs, transactional outbox, dual-org seeds, sync health.
- `checkpoint/prompt-03-agent-brain-tools` (`41b0576`) — Prompt 03 `@google/genai@3.6.1`, bounded 4-handler Master Agent, 14-tool Zod registry, injection/secret/cross-tenant/grounding guards.
- `checkpoint/prompt-04-gradium-voice-calling` (pending commit of Prompt 04 below).

**Customer Access Status:** **DISABLED** (`FEATURE_CUSTOMER_ACCESS=false`)  
**Owner Scope Directive (2026-11-29):** Financing, invoicing, payment processing, and accounting exports are **explicitly skipped/deferred** (`FEATURE_FINANCE_MODULE=false`).

---

## 1. Prompt 04 Changes & Artifacts (Gradium Voice & Username Calling)

### Added Files
- `src/audio-gateway/session-token.ts` — Short-lived HMAC-SHA256 signed session tickets (`signVoiceGatewayTicket`, `verifyVoiceGatewayTicket`, 120s default / 300s max TTL, timing-safe check) so permanent `GRADIUM_API_KEY` NEVER touches the browser.
- `src/audio-gateway/server.ts` & `src/audio-gateway/index.ts` — Dedicated standalone stateful Node.js WebSocket Audio Gateway (`ws`) for non-Vercel persistent runtimes: authenticates upgrades with signed tickets, emits DE/EN AI disclosure on connect, supports `language.select` (`de`/`en`), separate `recording.opt_in`, `audio.chunk` partial status, `audio.commit` + `turn.interrupt` / `turn.cancel` epoch isolation + `turnId` deduplication (interrupted speech cannot duplicate actions), graceful `fallback.text_only` degradation on Gradium outage without losing confirmed complaint IDs, and per-turn latency + credit telemetry (`telemetry.metrics`).
- `src/voice/directory.ts` — Authenticated organization-scoped username calling directory (`@poppy_ai` + opted-in active org members; zero PSTN/Twilio/phone numbers; prevents cross-org lookup/dialing, self-calls, role-restricted unwanted tenant-to-contractor calls, opted-out calls, and busy double-ringing).
- `src/voice/call-sessions.ts` — Persistent PostgreSQL `call_sessions` state machine (`connecting` → `ringing` → `active` → `completed | missed | declined | failed | cancelled`) with optimistic concurrency, idempotency, AI disclosure timestamp recording, separate explicit `setCallRecordingOptIn()` (default `false`), idempotent `linkTranscriptSegmentToComplaint()` with minimized retention, and `restoreCallSessionsForActor()` so call state survives page refresh/reconnect.
- `src/voice/router.ts` & `src/voice/index.ts` — Authenticated Express router (`/api/voice/directory`, `/api/voice/sessions`, `/api/voice/sessions/active`, `/api/voice/sessions/:id`, `/api/voice/sessions/:id/transition`, `/api/voice/sessions/:id/recording-opt-in`, `/api/voice/sessions/:id/transcript-link`).
- `public/poppy-voice-client.js` & `public/poppy-voice-call.html` — Accessible DE/EN in-app username calling UI & browser controller (`PoppyVoiceCallController`) handling microphone permissions, mic-denied text fallback, connect/ringing/active/reconnecting/ended states, interruption/cancellation epochs, refresh state restoration, clear AI disclosure, separate recording opt-in checkbox, and always-available text fallback.
- `scripts/audio-gateway.mjs` (`npm run audio-gateway`) — Runnable standalone non-Vercel Audio Gateway entry point (refuses `vercel_serverless`).
- `scripts/verify-gradium.mjs` (`npm run gradium:verify`) — Minimal-credit live DE/EN Gradium TTS + `finalizeWav` + ASR roundtrip probe measuring real latency and credit consumption without printing secrets or buying credits.
- `tests/voice-gateway.test.js` — Automated tests for org-scoped directory & unwanted-call denial, PostgreSQL call session persistence & refresh restore, recording opt-in separation, idempotent transcript linking, signed WS gateway auth, DE/EN turns, interrupted-speech non-duplication, outage fallback preservation of confirmed complaints, and browser mic-denied/disconnect handling.

### Modified Files
- `package.json` & `package-lock.json` — Installed exact `ws`, `@types/ws`, and `@types/express`; added `gradium:verify` and `audio-gateway` scripts.
- `src/index.ts` — Re-exported `src/voice/index.ts` and `src/audio-gateway/index.ts`.
- `server/app.js` — Mounted `/api/voice` router preserving all existing routes and legacy `/api/poppy-public/voice/*` fallback.
- `.env.example`, `.env.staging.example`, `.env.production.example` — Added `VOICE_GATEWAY_SIGNING_SECRET`.
- `acceptance-matrix.md` & `BUILD_STATE.md` — Recorded Prompt 04 live Gradium DE/EN evidence and automated suite results.

### Database Migrations
- **No new schema migrations required in Prompt 04** — Prompt 02 migrations already provisioned `call_sessions`, `status_events`, `audit_events`, and `CHECK (recording_opt_in OR audio_storage_path IS NULL)`.

---

## 2. Exact Commands & Observed Verification Results

| Command | Result | Mode | Details |
| --- | --- | --- | --- |
| `npm run lint` | **PASS** (exit `0`) | Local | 0 errors, 0 warnings across `src/`, `server/`, `api/`, `netlify/`, `scripts/`, `tests/`. |
| `npm run typecheck` | **PASS** (exit `0`) | Local | Strict TypeScript check passed with 0 errors. |
| `npm run build` | **PASS** (exit `0`) | Local | Compiled `src/` cleanly into `dist/`. |
| `npm test` | **PASS** (exit `0`) | **Local + Real PG 19 + Local WS** | **31 / 31 tests passed** (`13` baseline Poppy + `5` Prompt 01 + `4` Prompt 02 + `5` Prompt 03 + `4` Prompt 04 voice/gateway/directory/interruption/outage/mic-denied/refresh tests; 0 failures). |
| `npm run gradium:verify` | **PASS** (exit `0`) | **LIVE GRADIUM API** | Verified **both English & German** on owner's Gradium account (`https://api.gradium.ai/api`, voice `Bla6SbVMczYnOhfK`, 48 kHz WAV, `0` phone charges, `77` total est. credits):<br>• **EN:** `"The kitchen sink is leaking."` → `"the kitchen sink is leaking"` (`tts: 1,253 ms`, `stt: 2,808 ms`, `roundtrip: 4,061 ms`, `37` est. credits)<br>• **DE:** `"Die Heizung im Bad bleibt kalt."` → `"Die Heizung im Bad bleibt kalt."` (`tts: 1,148 ms`, `stt: 2,802 ms`, `roundtrip: 3,951 ms`, `40` est. credits). |

---

## 3. Integration Status: Local / Mocked vs. Live Staging

| Integration | Current Mode | Live Verified? | Blocker / Next Action |
| --- | --- | --- | --- |
| Gradium Voice (DE + EN TTS & ASR) | **LIVE verified via `npm run gradium:verify`** (mocked inside unit tests) | **YES (DE + EN exact match)** | Confirm exact remaining credit pool & commercial plan terms in Gradium Studio dashboard and switch base URL to `https://eu.api.gradium.ai/api` for EU GDPR residency before production. |
| Standalone WebSocket Audio Gateway | **Local stateful WS verified** | Staging container pending | Deploy `scripts/audio-gateway.mjs` to a persistent non-Vercel host (Fly.io / Railway / Render / Cloud Run) in Prompt 10. |
| PostgreSQL Schema, RLS, Call Sessions, Outbox | **Real PostgreSQL 19 (PGlite local/CI)** | **NO (blocked on `DATABASE_URL`)** | Supply authorized staging Supabase/Postgres credentials to apply the 4 versioned migrations on staging. |
| Gemini API (`@google/genai`) | **Scripted mock verified** | **NO (blocked on `GEMINI_API_KEY`)** | Supply staging `GEMINI_API_KEY` + verify paid API billing tier/DPA. |
| Inngest Durable Workflows | `legacy_bridge` | **NO (blocked on Inngest keys)** | Supply staging `INNGEST_EVENT_KEY` + `INNGEST_SIGNING_KEY` for Prompt 06. |

---

## 4. Remaining Risks & Open Blockers

1. **Gradium account balance & EU residency check:** Live DE/EN STT+TTS works cleanly with the current key (`77` est. credits used in probe), but exact remaining balance out of the owner's 100k credits, commercial tier eligibility, and `eu.api.gradium.ai` EU residency pinning should be verified in Gradium Studio before customer launch.
2. **Hosted Audio Gateway target:** Local stateful WebSocket gateway passes all tests, but staging deployment on a persistent non-Vercel container host is still needed before Prompt 10 staging E2E.
3. **Missing staging Supabase (`DATABASE_URL`), Gemini (`GEMINI_API_KEY`), and Inngest credentials** remain recorded from Prompts 01–03.

---

## 5. Next Step

**Awaiting explicit owner confirmation** to proceed to **Prompt 05 — Complaint intake, triage & policy** (structured DE/EN intake across authenticated voice, text, and existing channels; deterministic safety classifier + configurable org rules + Gemini fact extraction; water leaks, heating, electrical, locks, appliances, general maintenance; emergency/urgent/routine routes + SLA deadlines + property emergency contacts; duplicate detection with explicit linking rather than silent merging; accessible photo upload + missing-data flows; atomic complaint + history + policy + outbox commit).
