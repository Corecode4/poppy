# Poppy UI ↔ backend endpoint map

**Scope:** The current Poppy web UI in `public/poppy-app.html` (public agent), `public/poppy.html` (operator CRM), and `public/poppy-staff.html` (staff and worker app). This maps requests the UI actually makes, the local server routes that answer them, and capabilities an existing backend would still need to provide. It does not describe the separate Reservation Details fragment, which was incomplete.

**Base URL:** same origin as the UI; API paths begin with `/api`. JSON is used unless a row says `audio/wav` or image bytes. The operator signs in with the standalone office password. Invited workers choose a username and enroll their own passkey. Successful sign-in sets a private HTTP session cookie. The public agent has no account sign-in.

**Source of truth checked:** [`public/poppy-app.js`](public/poppy-app.js), [`public/poppy-crm.js`](public/poppy-crm.js), [`public/poppy-calendar.js`](public/poppy-calendar.js), [`public/poppy-staff.js`](public/poppy-staff.js), [`public/poppy-transport.js`](public/poppy-transport.js), [`public/poppy-voice.js`](public/poppy-voice.js), and the matching routes in [`server/`](server/). The paths below describe the current local implementation, not a commitment that another backend already exposes the same URLs.

## 1. Public Poppy agent (`/` or `/poppy-app.html`)

| UI trigger | Current method and path | Request | Response used by UI | Access |
| --- | --- | --- | --- | --- |
| Page opens; show voice readiness | `GET /api/poppy-public/status` | None | `{ "voice": true \| false }` | Public |
| Tap voice orb, then finish speaking | `POST /api/poppy-public/voice/stt` | `{ "audio": "<base64 WAV>" }` | `{ "text": "recognized words" }` | Public; rate limited |
| Poppy reads a reply aloud | `POST /api/poppy-public/voice/tts` | `{ "text": "reply, max 500 chars" }` | `audio/wav` bytes | Public; rate limited |
| Submit issue or complaint, optionally with photo | `POST /api/poppy-public/cases` | `{ "propertyCode": "BER-204", "guestName": "...", "problem": "...", "imageData": "data:image/jpeg;base64,..." }` | `201 { "reference": "P-1234ABCD", "token": "<private code>", "status": "Received", "role": "Plumbing", "officeConnected": true }` | Public; rate limited |
| Check case from chat or Check my case form | `POST /api/poppy-public/cases/lookup` | `{ "reference": "P-1234ABCD", "token": "<private code>" }` | `{ "reference", "propertyCode", "status", "updatedAt", "updates": [{ "body", "created_at" }] }` | Public, but requires both case reference and private code; rate limited |
| Dictate or type a message for the assigned worker and review before sending | `POST /api/poppy-public/cases/message` | `{ "reference": "P-1234ABCD", "token": "<private code>", "message": "Please bring a replacement tap." }` | `201 { "saved": true, "workerAssigned": true }` | Public, but requires the private case code; 1,000 characters max; 10 requests/hour/IP. Saves worker and office updates, sends a generic push alert to subscribed worker devices, and speaks the latest message on the next accepted worker call. |

The browser stores the latest `{reference, token}` under `localStorage.poppy_case`. The token is returned only at case creation and must be kept private. `propertyCode` alone cannot retrieve a case. Image input accepts JPEG, PNG, or WebP, up to 2 MB. The public UI shows a local preview; the image is included in the case request only when the report is sent. The UI currently records speech as WAV and sends it at the end of an utterance, rather than opening a continuous public audio session.

**Public UI actions with no API call:** opening/closing dialogs, typing chat, attaching or previewing a photo, and deciding whether a message should open the report, worker message, or case lookup form. That decision is currently deterministic browser code in `public/poppy-app.js`; there is no server-side chat/intent endpoint. Spoken output uses Gradium, but Poppy's public reply logic is not an open-ended LLM conversation.

## 2. Operator CRM (`/poppy.html`)

The page itself requires a signed-in session. `POPPY_OFFICE_EMAIL` must designate the office account for public cases to enter its queue. Until that account is connected, public reports are saved as pending and the public UI says they have not reached the office.

| UI trigger | Current method and path | Request | Response used by UI | Access |
| --- | --- | --- | --- | --- |
| Open CRM and refresh while visible | `GET /api/poppy/snapshot` | None | `{ "user": {"handle"}, "issues": Issue[], "routes": Route[], "updates": Update[], "jobs": Job[], "sampleProperties": [{ "code", "name", "district" }] }` | Signed-in user; visibility limited to owned, assigned-worker, or guest-linked issues |
| Save or clear a visit address in Properties | `POST /api/poppy/properties/address` | `{ "propertyCode": "BER-204", "address": "Street, postal code and city" }` | `{ "saved": true }` | Operator only. An empty address clears the existing value. |
| New guest issue form | `POST /api/poppy/issues` | `{ "propertyCode", "guestName", "problem", "role"?, "urgency": "normal" \| "urgent", "guestHandle"?, "imageData"? }` | `201 { "issue": Issue }` | Signed-in user; creator owns case |
| Change trade → username route | `POST /api/poppy/routes` | `{ "role": "Plumbing", "handle": "worker_name", "backupHandle"?: "backup_name" }` | `{ "role", "handle", "backupHandle" }` | Signed-in route owner; usernames must be existing Poppy users |
| Write customer update | `POST /api/poppy/issues/{id}/update` | `{ "body": "..." }` | `{ "queuedInApp": boolean, "deliveredExternally": false }` | Case owner |
| Reschedule next follow-up | `POST /api/poppy/issues/{id}/followup` | `{ "when": "2026-12-01T10:00:00.000Z" }` | `{ "scheduled": true, "nextFollowupAt": 1796119200000 }` | Case owner; within next 90 days |
| Retry an escalated worker call | `POST /api/poppy/issues/{id}/retry` | `{}` | `{ "queued": true }` | Case owner; open issue with an assigned worker |
| Schedule/reschedule work appointment | `POST /api/poppy/issues/{id}/schedule` | `{ "when": "2026-12-01T10:00:00.000Z" }` | `{ "scheduled": true, "taskScheduledAt": 1796119200000 }` | Case owner; within next year; completed cases rejected |
| Open attached issue photo | `GET /api/poppy/issues/{id}/image` | None | Image bytes with `Content-Type: image/jpeg`, `image/png`, or `image/webp` | Owner, assigned worker, or linked guest |

### Staff enrollment, username calling and guest voice

| Action | Request | Result |
| --- | --- | --- |
| Sign in to the operator console | `POST /api/auth/office-password` with email and password | Operator session |
| Invite a worker who chooses their own username | `POST /api/native-workers/invitations` from the office session with a role and slot, or an empty object for later assignment | One-time private code carried in the worker link fragment |
| Enroll or sign in with a worker passkey | `POST /api/native-workers/web/options` then `POST /api/native-workers/web/verify`. Native Android uses `/options` and `/verify` under the same prefix. | Worker session after credential verification |
| Call the worker from an assigned case | `POST /api/signal` with `type=dial`, worker handle and issue ID | A call to the selected worker, subject to call permissions |
| Speak or interrupt during a guest conversation | `POST /api/voice-stream/stt?format=pcm&language=auto` for audio input and `POST /api/voice-stream/tts` for spoken replies | Transcription and streamed PCM audio. Short utterances can retry with WAV. |
| Read back a draft or teach a phrase | Local dialogue in the guest tab | The current draft and up to 24 explicitly taught phrases survive a reload in that tab. Filing a report or sending a worker note still requires confirmation. |

The office snapshot includes ten sample properties. They have a code, name and district and appear independently of real cases. The office can save a street address under Properties. Each assigned worker sees the address through their authorized case snapshot and can open directions in Maps. A worker-scoped snapshot returns an empty sample directory.

### `Issue` fields used in operator and staff screens

```json
{
  "id": "UUID",
  "propertyCode": "BER-204",
  "guestName": "Guest name",
  "guestHandle": null,
  "problem": "Bathroom tap leaking",
  "role": "Plumbing",
  "workerHandle": "worker_name",
  "urgency": "normal",
  "state": "waiting",
  "nextFollowupAt": 1796119200000,
  "followupDue": false,
  "taskScheduledAt": 1796119200000,
  "createdAt": 1796100000000,
  "updatedAt": 1796100000000,
  "hasImage": true,
  "canUpdateGuest": true
}
```

`role`, `workerHandle`, `guestHandle`, `nextFollowupAt`, and `taskScheduledAt` can be `null`. `state` is `waiting`, `progress`, or `done`; `urgency` is `normal` or `urgent`. `Route` is `{role, handle, backupHandle}`. Poppy switches to the backup username after the first failed primary attempt. `Update` is `{id, issueId, audience, kind, body, createdAt}`. Timestamps are Unix milliseconds in the snapshot; `when` writes accept an ISO 8601 date-time string.

`Job` is `{job_key, issue_id, kind, state, run_at, attempts, last_result}`. `kind` is `dispatch` or `followup`; `state` is `pending`, `running`, `waiting`, `done`, or `needs_attention`. The Calls view shows active jobs, retries, and office escalations. Poppy stores jobs and call events in SQLite and processes due jobs every ten seconds while the server runs. An unanswered call is retried twice, then flagged for office attention. A worker's confirmed visit time updates the task calendar and the guest-visible case. The next worker follow-up is scheduled from that response. Jobs remain after a server restart.

**Calendar:** There is no `/calendar` endpoint. `public/poppy-calendar.js` derives work events from `taskScheduledAt`, follow-ups from `nextFollowupAt`, and an unscheduled list from open issues without a work appointment. Month navigation, selected day, filters, status colors, and case-link navigation are browser-only operations over the latest snapshot. The CRM refreshes its snapshot while visible.

**Current CRM chat:** The operator chat currently answers a small set of questions from the in-memory snapshot. It does not send chat messages to a backend agent. The photo picker in this CRM chat is not wired to an issue upload; issue photos enter through public or staff report forms. These controls need separate integration work if they are to persist conversation or attachments.

## 3. Staff and worker app (`/poppy-staff.html`)

| UI trigger | Current method and path | Request | Response used by UI | Access |
| --- | --- | --- | --- | --- |
| Restore existing session | `GET /api/auth/me` | None | `{ "user": User | null }` | Public request; cookie inspected |
| Read sign-in mode | `GET /api/auth/config` | None | `{ "production", "officeReady", "officeEmail" }` | Public |
| Request local sign-in code | `POST /api/auth/email/start` | `{ "email" }` | `{ "sent": true, "devCode": "123456" }` in development | Public; production email delivery pending |
| Verify code / create account | `POST /api/auth/email/verify` | `{ "email", "code": "123456", "handle"?: "username" }` | `{ "user": User }` and `Set-Cookie`, or `{ "needsHandle": true }` | Public; code required |
| One-time office setup on hosted Poppy | `POST /api/auth/setup` | `{ "email", "handle", "password", "setupToken" }` | `{ "user": User }` and session cookie | Production; configured office email and private setup token; only before office account exists |
| Sign in to hosted staff app | `POST /api/auth/password` | `{ "email", "password" }` | `{ "user": User }` and session cookie | Production; rate limited |
| Create one-use worker invitation | `POST /api/auth/invites` | `{}` | `{ "code", "expiresAt" }` | Office account only |
| Join hosted staff app | `POST /api/auth/register` | `{ "email", "handle", "password", "inviteCode" }` | `{ "user": User }` and session cookie | Production; unused invitation required |
| Read service status and voice capability | `GET /api/status` | None | `{ "gradium": { "enabled": true \| false } }` | Public |
| Read/refresh assigned issues and updates | `GET /api/poppy/snapshot` | None | Same snapshot contract as operator CRM | Signed-in user |
| Transcribe staff speech | `POST /api/poppy-public/voice/stt` | `{ "audio": "<base64 WAV>" }` | `{ "text": "recognized words" }` | Public voice route; rate limited |
| Speak staff reply | `POST /api/poppy-public/voice/tts` | `{ "text" }` | `audio/wav` bytes | Public voice route; rate limited |
| Read agent-call opt-in | `GET /api/settings` | None | `{ "allowAI": boolean }` | Signed-in user |
| Change agent-call opt-in | `PATCH /api/settings` | `{ "allowAI": true \| false }` | Updated settings | Signed-in user |
| Read closed-app call setup | `GET /api/push/config` | None | `{ "enabled": boolean, "publicKey": string \| null }` | Signed-in user |
| Register worker device for closed-app alerts | `POST /api/push/subscribe` | `{ "subscription": { "endpoint", "keys": { "p256dh", "auth" } } }` | `{ "subscribed": true }` | Signed-in user; HTTPS browser push endpoint |
| Remove a worker device | `POST /api/push/unsubscribe` | `{ "endpoint" }` | `{ "subscribed": false }` | Signed-in subscription owner |
| Check a worker username before calling | `POST /api/lookup` | `{ "handle": "worker_name" }` | `{ "user": { "handle", "online", "allowAI", "closedAppCalls" } }` | Signed-in user |
| Recover a ringing call after opening an alert | `GET /api/calls/incoming` | None | `{ "calls": Call[] }` | Signed-in worker |
| Staff report, role mapping, guest update, worker status | `/api/poppy/issues`, `/api/poppy/routes`, `/api/poppy/issues/{id}/update`, `/api/poppy/issues/{id}/status` | See above; status body is `{ "state": "progress" \| "done" }` | Status route returns `{ "issue": Issue }` | Signed-in user; only assigned worker may confirm `done` |
| Display issue photo | `GET /api/poppy/issues/{id}/image` | None | Image bytes | Case participant |

### Username call signaling used by the staff app

| Purpose | Method and path | Contract |
| --- | --- | --- |
| Receive call events | `GET /api/events?after={cursor}` | Returns `{ "cursor", "events": [...] }`; staff app polls every 2 seconds |
| Send call action | `POST /api/signal` | Dial: `{ "type":"dial", "issueId", "handle" }`; the server builds task instructions from the issue. Other actions: `{ "type":"accept" \| "decline" \| "end", "callId" }` and `{ "type":"ai-reply", "callId", "reply", "appointmentAt"? }`. `appointmentAt` is an optional ISO 8601 visit time. Success returns the call ID or status. |

The worker must have a Poppy account, enable `allowAI`, and accept the call before task details are spoken. A worker with the app open receives the call through polling. A worker who installed the Poppy worker app and allowed notifications receives a Web Push alert when the page is closed; tapping it opens the ringing call. The server stores push subscriptions in Poppy's SQLite database and removes expired endpoints. Calls, events, online presence, and follow-up jobs are also durable. This is an in-app agent call, not a phone-network call. Closed-app alerts require a publicly reachable HTTPS server, browser notification permission, a live push subscription, and a running Poppy backend. On iPhone, Poppy must be installed to the Home Screen. A push service accepting a message does not prove the device displayed it or that the worker answered.

## Error and access behavior to preserve

- JSON errors use `{ "error": "human-readable message" }`; UI displays that message in a toast.
- Protected `/api/poppy/*`, staff calling, and settings return `401` without a session. Public case lookup intentionally returns `404` for either an unknown reference or a bad private code. Production staff accounts use passwords and one-use invitations; development-only sign-in codes are disabled there.
- Invalid fields generally return `400`; missing worker usernames or images return `404`; completing someone else's task returns `403`; scheduling a completed task returns `409`; rate limits return `429`; unavailable Gradium voice returns `503`.
- Public case creation has a per-IP limit of 5/hour; lookup 20/minute; public STT 8/minute; public TTS 12/minute. These are local in-memory limits, not a distributed production control.
- Public reports are associated with the configured `POPPY_OFFICE_EMAIL` account. When that email is not configured or has not joined, reports are saved in a pending queue and `officeConnected` is `false`.

## Integration gaps / decisions for the existing backend

The following are **required capabilities, not implemented endpoints**. Map them to existing backend routes before changing the UI; do not treat the suggested resource names as live API paths.

1. **Identity and tenancy:** determine the authoritative organization, property IDs, office roles, worker roles, and guest/reservation identity. The current office owner is a single configured email, and a case can be submitted with a typed property code. Cross-property access rules need an authoritative backend source.
2. **Property and reservation context:** provide property search, address, unit, guest stay, access instructions, and worker availability. The CRM presently groups property codes from issues; it has no property-catalog or reservation endpoint.
3. **Always-on dispatch:** local dispatch jobs, retries, escalation, and closed-app Web Push alerts are implemented. Production needs a continuously running Poppy server on public HTTPS, device testing, delivery receipts, and an alternate-worker policy. Phone-network calls require a separate Poppy-only telephony account and verified worker numbers.
4. **Customer delivery:** send updates through the agreed channel and record delivery status. The current update endpoint only saves in-app text; `deliveredExternally` is always `false`. Anonymous visitors must reopen their case with the private code to see updates.
5. **Follow-up engine:** SQLite stores due jobs, stable job keys, retry counts, worker responses, and office escalations. The local server executes due work while it is running. Production still needs a continuously running Poppy worker or managed scheduler and backup/monitoring for the database.
6. **Conversational agent:** if free-form chat/voice management is required, define a server-side conversation/session API that returns grounded replies and explicit proposed actions. Present public speech-to-text and text-to-speech endpoints do not interpret complex intents; simple intent routing lives in the browser.
7. **Calendar breadth:** the calendar currently covers Poppy issue work appointments and next follow-ups only. If the existing backend owns housekeeping, check-ins, reservations, inspections, or recurring tasks, expose those as typed events with start/end, time zone, property, assignee, status, and source ID. Specify conflict and reschedule rules before combining them in the UI.
8. **Media storage:** replace base64 image strings in JSON/SQLite with a dedicated upload and access-controlled media URL if the existing backend has object storage.

## Recommended integration order

1. Map the existing backend's user, organization, property, reservation, issue, task, and worker identifiers to `Issue` and the public case reference. Confirm who may read and update each record.
2. Wire one end-to-end path: anonymous report → office case → assigned worker → confirmed status → guest-visible update. Keep the current private case code until a guest identity mechanism is agreed.
3. Connect appointment and follow-up data to the calendar, then add the other backend task types with explicit time zones.
4. Add dispatch, delivery, and durable follow-up automation with event IDs so retries cannot create duplicate calls or messages.
