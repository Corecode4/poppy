# Poppy

Poppy is an independent property operations app. Guests and property employees report issues without signing in through voice, chat, and photo upload. The office console tracks cases by property code, routes work to usernames by role, schedules tasks, and records follow-ups and customer updates.

## Local setup

Use Node.js 22. Run `npm ci`, copy `.env.example` to `.env`, add the Poppy-only Gradium key and office email, then run `npm start`. Open `http://localhost:3100/` for the public assistant, `/poppy-staff.html` for employee sign-in, and `/poppy.html` for the office console.

Local development stores case data in an ignored SQLite file. The local sign-in flow displays development codes in the staff app. `npm test` covers guest reporting, dispatch, backup workers, follow-ups, production invitations, and offline device alerts. See [POPPY_UI_ENDPOINTS.md](POPPY_UI_ENDPOINTS.md) for the endpoint map.

## Poppy pilot

Download [Poppy Guest for Android](https://poppy-property-ops.vercel.app/android/releases/poppy-guest-1.0.8.apk) for voice, chat, photos, and case updates without sign-in. Download [Poppy Worker for Android](https://poppy-property-ops.vercel.app/android/releases/poppy-1.0.10.apk) for passkey sign-in, incoming calls, assigned tasks, and guest messages. The [operator console](https://poppy-property-ops.vercel.app/poppy.html) is private.

In the console, open **Workers → Add worker**, assign the username and role, and copy the one-time setup code. The worker opens Poppy Worker, enters the assigned username and setup code, creates a phone passkey, and enables native calls. Later sign-ins use the username and passkey. Subsequent app releases use the same signing identity. Android asks the user to approve installation.

Poppy uses the Vercel site for the public pages and APKs, and forwards API requests to its existing Netlify backend. Turso stores cases, invites, call states, device registrations, and schedules. The backend uses Firebase Cloud Messaging for native Android call and message alerts. After the worker answers, Gradium reads the task and transcribes spoken feedback. The scheduler retries missed calls and follows up on open tasks.

Guests can use their case reference and access code to leave a message for the assigned worker. Poppy saves the message on the case, sends a generic notification to the registered device, and can read it on the next accepted task call.

See [POPPY_ACCOUNTS_AND_EXIT.md](POPPY_ACCOUNTS_AND_EXIT.md) for account ownership and project removal.

## Operational checks

Netlify Free creates new projects as private. In the project's dashboard, choose **Make public**, or **Project configuration → General → Visitor access → Project visibility → Public**. This allows guests and workers to reach Poppy without a Netlify account; the office API still requires Poppy sign-in. Then check `/api/health` returns `{ "ok": true }` and `/api/status` reports Gradium enabled. In the Netlify Functions view, confirm `poppy-tick` shows a scheduled badge and a next run. Create the office account, invite a worker, enable notifications on an Android phone, close the worker app, submit a guest issue for a routed role, and verify the notification, accepted call, case timeline, and follow-up in the office console. Watch Netlify credit usage and Turso usage; do not rely on a free pilot for emergency dispatch or a guaranteed service level.
