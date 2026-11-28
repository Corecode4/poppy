# Poppy

Poppy is an independent property operations app. Guests and property employees can report issues without signing in through voice, chat, and photo upload. The office console tracks cases by property code, routes work to usernames by role, schedules tasks, and records follow-ups and customer updates.

## Local setup

Use Node.js 22. Run `npm ci`, copy `.env.example` to `.env`, add your Gradium key and the office email, then run `npm start`. Open `http://localhost:3100/` for the public assistant, `/poppy-staff.html` for employee sign-in, and `/poppy.html` for the office console.

The office email must be set before public cases can be claimed by the office account. In local development, sign-in codes appear in the staff app. Production email delivery and closed-app outbound calls are not configured. See [POPPY_UI_ENDPOINTS.md](POPPY_UI_ENDPOINTS.md) for the integration contract.

Poppy stores dispatch calls, retries, worker responses, visit times, push subscriptions, and follow-up jobs in its own SQLite database. The office Calls view shows the queue and escalations. Each role can have a primary and backup username; Poppy moves to the backup after the first failed attempt. `npm test` exercises the guest-to-worker-to-office flow and an offline worker call through a registered device. A worker can enable closed-app alerts from the Poppy field app. Alerts require public HTTPS hosting, notification permission, and an installed Home Screen app on iPhone. A worker still opens and accepts the call before Poppy speaks the task through Gradium. Phone-network calls, production email delivery, and external guest messages are not configured. See [POPPY_UI_ENDPOINTS.md](POPPY_UI_ENDPOINTS.md) for the full endpoint map.

Credentials and local case data stay in ignored local files.

## Hosted Android pilot

Use a new Poppy-only Railway account with one always-running web service and a persistent volume mounted at `/data`. Connect only the `Corecode4/poppy` repository. Set `NODE_ENV=production`, `HOST=0.0.0.0`, `DB_PATH=/data/poppy.sqlite`, `POPPY_OFFICE_EMAIL`, `POPPY_SETUP_TOKEN`, `GRADIUM_API_KEY`, `PUSH_PUBLIC_KEY`, and `PUSH_PRIVATE_KEY` as private service variables. Do not set a fixed `PORT`; Railway supplies one. The setup token and push keys in the local ignored `.env` are for Poppy only. The one-time office setup form appears at `/poppy-staff.html`; the office then creates one-use worker invitations. Workers install that page as a Home Screen app, sign in, enable agent calls and closed-app alerts, and allow Android notifications. The anonymous guest page stays at `/`.

The Railway Free plan sleeps when idle and can exhaust its monthly resource credit. It is suitable for a short device test, not unattended dispatch. An always-on plan or another continuously running Poppy-only host is needed for real operations. Keep one server instance with the SQLite volume; multiple replicas need a shared database and separate job coordination.
