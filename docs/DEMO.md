# Demo on one laptop

Everything runs locally: the Poppy API and web app, the case brain with its dashboard, two MCP servers, Neo4j and
Phoenix. The guest's phone is either an Android emulator or a second Chrome window. Plan about 15 minutes.

## Before the demo

```bash
make env                 # .env files, shared brain token, Web Push keys (keys stay in ignored files)
make up                  # build and start 7 containers on 127.0.0.1
make guest-reset         # optional: forget guest usernames from earlier runs
```

Keys in `backend/case-brain/.env`: `GEMINI_API_KEY` (agents), `GRADIUM_API_KEY` (speech), optionally
`OPENROUTER_API_KEY` (Jev classifier) and `TAVILY_API_KEY` (web search). `make env` copies the Gradium key to the
Poppy API if it has none. Check: http://localhost:8000/api/channels shows `"speech": "gradium"` and
`poppy` with `"ready": true`.

The phone, pick one:

- **Android emulator** (looks like a phone). Once: `make phone-setup` (downloads about 1.5 GB). Then `make phone`
  boots it, forwards ports 3100 and 8000 to the laptop and opens the guest app in Chrome. The emulator needs about
  2 GB of free memory next to the stack. In Chrome on the phone, "Add to home screen" installs the guest app.
- **Second Chrome window**: an incognito window or another Chrome profile, so it has its own sign-in. Open the
  invite link there.

Allow the microphone and notifications on the phone when asked.

## The story

1. **A guest writes or talks** (http://localhost:8000/guest). Pick a reservation, press the mic and describe a
   problem ("there is a leak in the bathroom"). Every step is timed: speech to text, each agent, text to speech.
   Follow up with a correction and "when does the technician come?": the brain stays on the same case, does not
   greet again, does not book a second job, and answers the status question in about 2 seconds.
2. **What the brain decided** (http://localhost:8000/). The run's decision tree: evidence, precedents, the
   playbook guards, the booked vendor and budget. **Tickets** (http://localhost:8000/tickets) shows the case.
3. **A photo**: on `/guest`, pick Anna and press **Boiler F.28** (or **Photo** for your own), then send. The card
   under the message shows what the vision agent read, where the photo is stored and what it was linked to.
   **Note with a hidden instruction** shows that text in an image is never followed and codes never leak.
   `make -C backend/case-brain photo-check` runs the same use case automatically
   (`backend/case-brain/docs/PHOTO_USECASE.md`).
4. **The guest gets the app, without a phone number.** On http://localhost:8000/voice pick the same guest and press
   **Invite guest to the app**. Open the link on the phone (emulator: `make phone LINK='<link>'`, quote it).
   The guest picks a username and turns on call notifications.
5. **The brain calls the guest.** Back on `/voice`, press **Call guest in the app**. The phone rings (with the app
   closed it rings through a notification). Accept and talk: "is the technician still coming today?". The answer
   comes from the case. Say "thanks, bye" to end. The call and its turns appear in the case's events.
6. **The guest calls Poppy**: on the phone, **Call Poppy**, then hold the talk button while speaking. Report a new
   problem ("water is leaking under the kitchen sink"). The answer ends with "Would you like us to call you back?":
   - say **yes**: `/voice` lists the call-back under "Booked call-backs"; it rings after 2 minutes, or press
     **Ring now**. The call opens with the case's latest status.
   - say **no**: a voice message with the status arrives in the app (notification, player on the home screen).
   `make -C backend/case-brain call-check ARGS=--ptt=yes` (or `no`) runs the same flow with a scripted caller.
7. **The team side** (http://localhost:3100/poppy-staff.html and `/poppy.html`): the Poppy office console and the
   field app from the `poppy` branch: tasks by property code, workers by username, username calls to workers,
   follow-ups. Local sign-in shows the email code on screen; the office email is `POPPY_OFFICE_EMAIL` in
   `backend/poppy-api/.env`.
8. **Observability**: http://localhost:6006 (Phoenix) has a trace per run with a span per agent (model, tokens,
   tokens per second); http://localhost:8000/api/metrics/inference summarises latency and cost per stage and agent;
   http://localhost:7474 shows the knowledge graph.

## If something does not work

| Symptom                                   | Fix                                                                       |
| ----------------------------------------- | ------------------------------------------------------------------------- |
| "speech is off: set GRADIUM_API_KEY"      | add the key to `backend/case-brain/.env`, `make env`, `make up`           |
| "The guest has not joined the Poppy app"  | send the invite and open it on the phone first                            |
| "The guest app is offline …"              | open the guest app on the phone, or turn on call notifications there      |
| phone shows "site can't be reached"       | `make phone` again (it re-runs `adb reverse`)                             |
| no ring with the app closed               | emulator needs the Google Play image (the default); allow notifications   |
| mic blocked                               | the page must be on `localhost` or HTTPS; `10.0.2.2` does not count       |
| the agent talks over you or answers late  | `make -C backend/case-brain call-check` runs a scripted caller and times it; use a headset so the agent's voice does not reach the mic |
