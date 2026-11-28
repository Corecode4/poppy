# Poppy

Poppy is an independent property operations app. Guests and property employees can report issues without signing in through voice, chat, and photo upload. The office console tracks cases by property code, routes work to usernames by role, schedules tasks, and records follow-ups and customer updates.

## Local setup

Use Node.js 22. Run `npm ci`, copy `.env.example` to `.env`, add your Gradium key and the office email, then run `npm start`. Open `http://localhost:3100/` for the public assistant, `/poppy-staff.html` for employee sign-in, and `/poppy.html` for the office console.

The office email must be set before public cases can be claimed by the office account. In local development, sign-in codes appear in the staff app. Production email delivery and closed-app outbound calls are not configured. See [POPPY_UI_ENDPOINTS.md](POPPY_UI_ENDPOINTS.md) for the integration contract.

Poppy now stores dispatch calls, retries, worker responses, visit times, and follow-up jobs in its own SQLite database. The office Calls view shows the queue and escalations. `npm test` exercises the guest-to-worker-to-office flow. Worker calls require an opted-in username with the Poppy staff app open; production email delivery, closed-app calls, and external guest messages are not configured. See [POPPY_UI_ENDPOINTS.md](POPPY_UI_ENDPOINTS.md) for the full endpoint map.

Credentials and local case data stay in ignored local files.

## Case brain (`brain/`)

`brain/` is the Python agent from Spare Key (`Sy-D/berlin-big-hack`, branch `feat/case-brain-ops`), added with its
git history. It reads the Arbio data pack, opens and updates cases, runs Gemini agents (triage, investigator, planner,
writer, reviewer, vision) with MCP tools, and records every decision in an event log and a knowledge graph. It also
has the morning check (cases from the data before any guest writes, with jobs assigned to people on shift), guest
photo analysis, and a stress lab. Poppy does not call it yet; Poppy's own files are unchanged.

Run it from `brain/` with Python 3.12 and uv. The Arbio data pack is read from `../../arbio-bbh-2026/data` or from
`DATA=/path/to/data`. `make test` runs the 102 tests without keys or containers; `make env` and `make up` start the
full stack. Put `GEMINI_API_KEY` in `brain/.env` for the agents. Details: [brain/README.md](brain/README.md); every
route is in [brain/docs/API.md](brain/docs/API.md).

Where it fits the gaps listed in [POPPY_UI_ENDPOINTS.md](POPPY_UI_ENDPOINTS.md):

| Poppy today | Brain endpoint |
| --- | --- |
| The public chat has no server-side agent | `POST /api/ask` with `role: guest`, a reservation id, the text and an optional photo; returns the reply, the case id and what the agent saw in the photo |
| Issue photos are stored but not read | `POST /api/photos/extract`: damage, visible text such as error codes, safety risk, whether the photo matches the message, related knowledge and earlier jobs |
| The office chat answers from the snapshot only | `POST /api/ask` with `role: operator` (tools for bookings, flats, people on shift, knowledge, mailbox) |

To let Poppy's pages call the brain from the browser, set `CORS_ORIGINS=http://localhost:3100` in `brain/.env`.
Open point: Poppy identifies a case by property code (`BER-204`), the brain by Arbio reservation ids (`rsv-…`);
connecting them needs a mapping.
