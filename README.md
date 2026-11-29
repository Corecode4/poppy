# Poppy

Poppy is an independent property operations app. Guests and property employees report issues without signing in through voice, chat, and photo upload. The office console tracks cases by property code, routes work to usernames by role, schedules tasks, and records follow-ups and customer updates.

## Local setup

Use Node.js 22. Run `npm ci`, copy `.env.example` to `.env`, add the Poppy-only Gradium key and office email, then run `npm start`. Open `http://localhost:3100/` for the public assistant, `/poppy-staff.html` for employee sign-in, and `/poppy.html` for the office console.

Local development stores case data in an ignored SQLite file. The local sign-in flow displays development codes in the staff app. `npm test` covers guest reporting, dispatch, backup workers, follow-ups, production invitations, and offline device alerts. See [POPPY_UI_ENDPOINTS.md](POPPY_UI_ENDPOINTS.md) for the endpoint map.

## Zero-fee hosted pilot

This build targets a **new Poppy-only Netlify Free site** and a **new Poppy-only Turso Free database**. Netlify serves the public and worker pages over HTTPS, runs the API on demand, and triggers the follow-up queue every minute. Turso stores cases, invitations, call states, schedules, and push subscriptions. The source is in the `Corecode4/poppy` repository; the Netlify site has no GitHub connection. Publish only with `scripts/deploy-clean.ps1`: it stages tracked Poppy files, checks the function archives for private files, and then deploys. Do not run `netlify deploy` directly from this working folder because the Netlify scheduler bundler can include ignored local `data/` files. No payment method or paid plan is required for the published free allowances, but usage is capped; reaching Netlify's hard credit limit stops service until the next cycle.

In Netlify site environment variables set `NODE_ENV=production`, `POPPY_OFFICE_EMAIL=abhishekarora.germany@gmail.com`, `POPPY_SETUP_TOKEN`, `GRADIUM_API_KEY`, `PUSH_PUBLIC_KEY`, `PUSH_PRIVATE_KEY`, `TURSO_DATABASE_URL`, and `TURSO_AUTH_TOKEN`. Copy the existing Poppy-only setup token and push keys from the ignored local `.env`; never commit them. Use the new Turso database URL and token. Leave `DB_PATH` unset in Netlify. The `POPPY_SETUP_TOKEN` is used once by the office owner at `/poppy-staff.html`; the office then creates one-use worker invitations. Workers sign in, install the staff page on Android, enable agent calls and closed-app alerts, and allow notifications. Guests open `/` without an account.

The worker's browser must be registered for push notifications. A closed app can receive a Poppy alert, but the worker must tap it and accept before the Gradium voice interaction starts. This is an in-app call, **not** a phone-network call. Gradium API usage remains subject to its own account allowance. External SMS, phone dialing, and email delivery are not connected. Backups receive the task after a missed primary attempt; unresolved calls escalate to the office. Follow-ups run on the minute schedule, so timing is approximate.

A guest with a private case reference and access code can dictate a message to Poppy, review it, and send it to the assigned worker and office. The worker sees it in Updates; a subscribed device receives a generic closed-app message alert; and Poppy speaks the latest message on the next accepted task or follow-up call. Messages saved before assignment become visible to the assigned worker later. A saved message alone does not trigger an immediate new call.

See [POPPY_ACCOUNTS_AND_EXIT.md](POPPY_ACCOUNTS_AND_EXIT.md) for account boundaries, access ownership, and safe project removal.

## Operational checks

Netlify Free creates new projects as private. In the project's dashboard, choose **Make public**, or **Project configuration → General → Visitor access → Project visibility → Public**. This allows guests and workers to reach Poppy without a Netlify account; the office API still requires Poppy sign-in. Then check `/api/health` returns `{ "ok": true }` and `/api/status` reports Gradium enabled. In the Netlify Functions view, confirm `poppy-tick` shows a scheduled badge and a next run. Create the office account, invite a worker, enable notifications on an Android phone, close the worker app, submit a guest issue for a routed role, and verify the notification, accepted call, case timeline, and follow-up in the office console. Watch Netlify credit usage and Turso usage; do not rely on a free pilot for emergency dispatch or a guaranteed service level.
