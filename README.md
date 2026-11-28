# Poppy

Poppy is an independent property operations app. Guests and property employees can report issues without signing in through voice, chat, and photo upload. The office console tracks cases by property code, routes work to usernames by role, schedules tasks, and records follow-ups and customer updates.

## Local setup

Use Node.js 22. Run `npm ci`, copy `.env.example` to `.env`, add your Gradium key and the office email, then run `npm start`. Open `http://localhost:3100/` for the public assistant, `/poppy-staff.html` for employee sign-in, and `/poppy.html` for the office console.

The office email must be set before public cases can be claimed by the office account. In local development, sign-in codes appear in the staff app. Production email delivery and closed-app outbound calls are not configured. See [POPPY_UI_ENDPOINTS.md](POPPY_UI_ENDPOINTS.md) for the integration contract.

Poppy now stores dispatch calls, retries, worker responses, visit times, and follow-up jobs in its own SQLite database. The office Calls view shows the queue and escalations. `npm test` exercises the guest-to-worker-to-office flow. Worker calls require an opted-in username with the Poppy staff app open; production email delivery, closed-app calls, and external guest messages are not configured. See [POPPY_UI_ENDPOINTS.md](POPPY_UI_ENDPOINTS.md) for the full endpoint map.

Credentials and local case data stay in ignored local files.
