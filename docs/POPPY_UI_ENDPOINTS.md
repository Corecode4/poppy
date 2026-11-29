# Poppy UI ↔ backend endpoint map

**Scope:** The current Poppy web UI in `frontend/poppy-web/poppy-app.html` (public agent), `frontend/poppy-web/poppy.html` (operator CRM), and `frontend/poppy-web/poppy-staff.html` (staff and worker app). This maps requests the UI actually makes, the local server routes that answer them, and capabilities an existing backend would still need to provide. It does not describe the separate Reservation Details fragment, which was incomplete.

**Base URL:** same origin as the UI; API paths begin with `/api`. JSON is used unless a row says `audio/wav` or image bytes. The operator and staff routes use the HTTP session cookie set by email verification. The public agent has no account sign-in.

**Source of truth checked:** [`frontend/poppy-web/poppy-app.js`](../frontend/poppy-web/poppy-app.js), [`frontend/poppy-web/poppy-crm.js`](../frontend/poppy-web/poppy-crm.js), [`frontend/poppy-web/poppy-calendar.js`](../frontend/poppy-web/poppy-calendar.js), [`frontend/poppy-web/poppy-staff.js`](../frontend/poppy-web/poppy-staff.js), [`frontend/poppy-web/poppy-transport.js`](../frontend/poppy-web/poppy-transport.js), [`frontend/poppy-web/poppy-voice.js`](../frontend/poppy-web/poppy-voice.js), and the matching routes in [`backend/poppy-api/src/`](../backend/poppy-api/src/). The paths below describe the current local implementation, not a commitment that another backend already exposes the same URLs.

## 1. Public Poppy agent (`/` or `/poppy-app.html`)

| UI trigger | Current method and path | Request | Response used by UI | Access |
| --- | --- | --- | --- | --- |
| Page opens; show voice readiness | `GET /api/poppy-public/status` | None | `{ "voice": true \| false }` | Public |
| Tap voice orb, then finish speaking | `POST /api/poppy-public/voice/stt` | `{ "audio": "<base64 WAV>" }` | `{ "text": "recognized words" }` | Public; rate limited |
| Poppy reads a reply aloud | `POST /api/poppy-public/voice/tts` | `{ "text": "reply, max 500 chars" }` | `audio/wav` bytes | Public; rate limited |
| Submit issue or complaint, optionally with photo | `POST /api/poppy-public/cases` | `{ "propertyCode": "BER-204", "guestName": "...", "problem": "...", "imageData": "data:image/jpeg;base64,..." }` | `201 { "reference": "P-1234ABCD", "token": "<private code>", "status": "Received", "role": "Plumbing", "officeConnected": true }` | Public; rate limited |
| Check case from chat or Check my case form | `POST /api/poppy-public/cases/lookup` | `{ "reference": "P-1234ABCD", "token": "<private code>" }` | `{ "reference", "propertyCode", "status", "updatedAt", "updates": [{ "body", "created_at" }] }` | Public, but requires both case reference and private code; rate limited |

The browser stores the latest `{reference, token}` under `localStorage.poppy_case`. The token is returned only at case creation and must be kept private. `propertyCode` alone cannot retrieve a case. Image input accepts JPEG, PNG, or WebP, up to 2 MB. The public UI shows a local preview; the image is included in the case request only when the report is sent. The UI currently records speech as WAV and sends it at the end of an utterance, rather than opening a continuous public audio session.

**Public UI actions with no API call:** opening/closing dialogs, typing chat, attaching or previewing a photo, and deciding whether a message should open the report form or case lookup. That decision is currently deterministic browser code in `frontend/poppy-web/poppy-app.js`; there is no server-side chat/intent endpoint. Spoken output uses Gradium, but Poppy's public reply logic is not an open-ended LLM conversation.

## 2. Operator CRM (`/poppy.html`)

The page itself requires a signed-in session. `POPPY_OFFICE_EMAIL` must designate the office account for public cases to enter its queue. Until that account is connected, public reports are saved as pending and the public UI says they have not reached the office.

| UI trigger | Current method and path | Request | Response used by UI | Access |
| --- | --- | --- | --- | --- |
| Open CRM; automatic refresh every 20 seconds | `GET /api/poppy/snapshot` | None | `{ "user": {"handle"}, "issues": Issue[], "routes": Route[], "updates": Update[] }` | Signed-in user; visibility limited to owned, assigned-worker, or guest-linked issues |
| New guest issue form | `POST /api/poppy/issues` | `{ "propertyCode", "guestName", "problem", "role"?, "urgency": "normal" \| "urgent", "guestHandle"?, "imageData"? }` | `201 { "issue": Issue }` | Signed-in user; creator owns case |
| Change trade → username route | `POST /api/poppy/routes` | `{ "role": "Plumbing", "handle": "worker_name" }` | `{ "role", "handle" }` | Signed-in route owner; handle must be an existing Poppy user |
| Write customer update | `POST /api/poppy/issues/{id}/update` | `{ "body": "..." }` | `{ "queuedInApp": boolean, "deliveredExternally": false }` | Case owner |
| Reschedule next follow-up | `POST /api/poppy/issues/{id}/followup` | `{ "when": "2026-12-01T10:00:00.000Z" }` | `{ "scheduled": true, "nextFollowupAt": 1796119200000 }` | Case owner; within next 90 days |
| Schedule/reschedule work appointment | `POST /api/poppy/issues/{id}/schedule` | `{ "when": "2026-12-01T10:00:00.000Z" }` | `{ "scheduled": true, "taskScheduledAt": 1796119200000 }` | Case owner; within next year; completed cases rejected |
| Open attached issue photo | `GET /api/poppy/issues/{id}/image` | None | Image bytes with `Content-Type: image/jpeg`, `image/png`, or `image/webp` | Owner, assigned worker, or linked guest |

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

`role`, `workerHandle`, `guestHandle`, `nextFollowupAt`, and `taskScheduledAt` can be `null`. `state` is `waiting`, `progress`, or `done`; `urgency` is `normal` or `urgent`. `Route` is `{role, handle}`. `Update` is `{id, issueId, audience, kind, body, createdAt}`. Timestamps are Unix milliseconds in the snapshot; `when` writes accept an ISO 8601 date-time string.

**Calendar:** There is no `/calendar` endpoint. `frontend/poppy-web/poppy-calendar.js` derives work events from `taskScheduledAt`, follow-ups from `nextFollowupAt`, and an unscheduled list from open issues without a work appointment. Month navigation, selected day, filters, status colors, and case-link navigation are browser-only operations over the latest snapshot. The CRM refreshes its snapshot every 20 seconds while visible.

**Current CRM chat:** The operator chat currently answers a small set of questions from the in-memory snapshot. It does not send chat messages to a backend agent. The photo picker in this CRM chat is not wired to an issue upload; issue photos enter through public or staff report forms. These controls need separate integration work if they are to persist conversation or attachments.

## 3. Staff and worker app (`/poppy-staff.html`)

| UI trigger | Current method and path | Request | Response used by UI | Access |
| --- | --- | --- | --- | --- |
| Restore existing session | `GET /api/auth/me` | None | `{ "user": User | null }` | Public request; cookie inspected |
| Request local sign-in code | `POST /api/auth/email/start` | `{ "email" }` | `{ "sent": true, "devCode": "123456" }` in development | Public; production email delivery pending |
| Verify code / create account | `POST /api/auth/email/verify` | `{ "email", "code": "123456", "handle"?: "username" }` | `{ "user": User }` and `Set-Cookie`, or `{ "needsHandle": true }` | Public; code required |
| Read service status and voice capability | `GET /api/status` | None | `{ "gradium": { "enabled": true \| false } }` | Public |
| Read/refresh assigned issues and updates | `GET /api/poppy/snapshot` | None | Same snapshot contract as operator CRM | Signed-in user |
| Transcribe staff speech | `POST /api/poppy-public/voice/stt` | `{ "audio": "<base64 WAV>" }` | `{ "text": "recognized words" }` | Public voice route; rate limited |
| Speak staff reply | `POST /api/poppy-public/voice/tts` | `{ "text" }` | `audio/wav` bytes | Public voice route; rate limited |
| Read agent-call opt-in | `GET /api/settings` | None | `{ "allowAI": boolean }` | Signed-in user |
| Change agent-call opt-in | `PATCH /api/settings` | `{ "allowAI": true \| false }` | Updated settings | Signed-in user |
| Check a worker username before calling | `POST /api/lookup` | `{ "handle": "worker_name" }` | `{ "user": { "handle", "online", "allowAI" } }` | Signed-in user |
| Staff report, role mapping, guest update, worker status | `/api/poppy/issues`, `/api/poppy/routes`, `/api/poppy/issues/{id}/update`, `/api/poppy/issues/{id}/status` | See above; status body is `{ "state": "progress" \| "done" }` | Status route returns `{ "issue": Issue }` | Signed-in user; only assigned worker may confirm `done` |
| Display issue photo | `GET /api/poppy/issues/{id}/image` | None | Image bytes | Case participant |

### Username call signaling used by the staff app

| Purpose | Method and path | Contract |
| --- | --- | --- |
| Receive call events | `GET /api/events?after={cursor}` | Returns `{ "cursor", "events": [...] }`; staff app polls every 2 seconds |
| Send call action | `POST /api/signal` | Dial: `{ "type":"dial", "handle", "instructions", "language":"en" }`. Other actions: `{ "type":"accept" \| "decline" \| "end", "callId" }` and `{ "type":"ai-reply", "callId", "reply" }`. Success returns the call ID or status. |

The worker must have a Poppy account, enable `allowAI`, be online in the staff app, and accept the call before task details are spoken. The browser uses `frontend/poppy-web/poppy-transport.js` for polling and signaling. Call events carry `ringing`, `accepted`, `completed`, `declined`, or `ended` state. Call state and online presence are currently held in server memory; they need durable storage for production.

## Error and access behavior to preserve

- JSON errors use `{ "error": "human-readable message" }`; UI displays that message in a toast.
- Protected `/api/poppy/*`, staff calling, and settings return `401` without a session. Public case lookup intentionally returns `404` for either an unknown reference or a bad private code.
- Invalid fields generally return `400`; missing worker usernames or images return `404`; completing someone else's task returns `403`; scheduling a completed task returns `409`; rate limits return `429`; unavailable Gradium voice returns `503`.
- Public case creation has a per-IP limit of 5/hour; lookup 20/minute; public STT 8/minute; public TTS 12/minute. These are local in-memory limits, not a distributed production control.
- Public reports are associated with the configured `POPPY_OFFICE_EMAIL` account. When that email is not configured or has not joined, reports are saved in a pending queue and `officeConnected` is `false`.

## Integration gaps / decisions for the existing backend

The following are **required capabilities, not implemented endpoints**. Map them to existing backend routes before changing the UI; do not treat the suggested resource names as live API paths.

1. **Identity and tenancy:** determine the authoritative organization, property IDs, office roles, worker roles, and guest/reservation identity. The current office owner is a single configured email, and a case can be submitted with a typed property code. Cross-property access rules need an authoritative backend source.
2. **Property and reservation context:** provide property search, address, unit, guest stay, access instructions, and worker availability. The CRM presently groups property codes from issues; it has no property-catalog or reservation endpoint.
3. **Reliable dispatch:** persist a dispatch job when a role is mapped, retry or escalate an unanswered username call, and record acceptance/decline against the issue. Current calls are initiated by an open staff app and do not constitute unattended dispatch.
4. **Customer delivery:** send updates through the agreed channel and record delivery status. The current update endpoint only saves in-app text; `deliveredExternally` is always `false`. Anonymous visitors must reopen their case with the private code to see updates.
5. **Durable follow-up engine:** store due jobs, retries, idempotency keys, worker responses, escalation policy, and audit history. The current server checks due reminders while running; it does not place autonomous follow-up calls or messages.
6. **Conversational agent:** if free-form chat/voice management is required, define a server-side conversation/session API that returns grounded replies and explicit proposed actions. The case brain now offers one (text, speech in and out, live progress, live calls): see [`BRAIN_VOICE_UI_ENDPOINTS.md`](BRAIN_VOICE_UI_ENDPOINTS.md). Present public speech-to-text and text-to-speech endpoints do not interpret complex intents; simple intent routing lives in the browser.
7. **Calendar breadth:** the calendar currently covers Poppy issue work appointments and next follow-ups only. If the existing backend owns housekeeping, check-ins, reservations, inspections, or recurring tasks, expose those as typed events with start/end, time zone, property, assignee, status, and source ID. Specify conflict and reschedule rules before combining them in the UI.
8. **Media storage:** replace base64 image strings in JSON/SQLite with a dedicated upload and access-controlled media URL if the existing backend has object storage.

## Recommended integration order

1. Map the existing backend's user, organization, property, reservation, issue, task, and worker identifiers to `Issue` and the public case reference. Confirm who may read and update each record.
2. Wire one end-to-end path: anonymous report → office case → assigned worker → confirmed status → guest-visible update. Keep the current private case code until a guest identity mechanism is agreed.
3. Connect appointment and follow-up data to the calendar, then add the other backend task types with explicit time zones.
4. Add dispatch, delivery, and durable follow-up automation with event IDs so retries cannot create duplicate calls or messages.
