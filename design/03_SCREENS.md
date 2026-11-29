# 03 · Screens

Each screen: who, purpose, layout, data, states, interactions, acceptance. Studio tab numbers refer to
`poppy-ui-studio.html` (screenshots in `screenshots/`). Endpoint details: `06_DATA_AND_API.md`.

---

## §1 Stage (studio tab 1) · priority 1

**Who:** judges, on a projector, driven by the presenter. **Purpose:** show cause → effect across parties in one view.

**Layout (1440 × 900, dark):**

- Top ribbon: logo, property chip ("Lindenhof · Berlin"), replay chip; KPIs (open cases, steps done by Poppy,
  prevented, SLA at risk, leaks to guests); big clock (current replay time).
- Three columns: **guest phone** (300 px, Arbio style, live chat + tracker strip) · **building twin** (flexible) ·
  **case thread** (360 px).
- Bottom: **replay scrubber** across the day with ticks at real event times; buttons ◀◀, ▶ Play 60×, God mode.

**Building twin (3D, full prompt in [`PROMPT_3D_BUILDING_TWIN.md`](PROMPT_3D_BUILDING_TWIN.md)):** front building
(Vorderhaus: Studio 11 1st floor left, Balcony 21 2nd floor right, central heating), courtyard with gate and bike
room, back building (Hinterhaus: Garden Flat 02 ground floor, Loft 31 3rd floor top with its own gas boiler). The
studio mockup draws Loft 31 in the front building: that is wrong. Each flat coloured by its case state (red / amber / green / grey). A dashed
amber outline around the building when a building-scope case exists, labelled with its cause. Evidence callout
(violet) linked to the flat. Red flats pulse a halo. Toggles: Flats · Cases · Locks · Jobs.

**Case thread:** scope badge + owner team pill + SLA ring; events as rows (time · text · why chip); future events
faded with "?" (from the scenario's "what can still happen"); "Close when" checklist (fixed ○ / guest told ●).

**Data:** `GET /api/cases`, `GET /api/events` (fold by time), `GET /api/stream` (live), `GET /api/reservations`.
Twin geometry: static per building (hand-authored JSON is fine), state from cases (`unit_id`, `building_id`, `scope`).
Scrubber: events sorted by `at`; dragging sets a "now" and the UI renders the case views as of that time
(`GET /api/cases/{id}/evolution` gives the case after each event).

**States:** empty (no cases yet: twin grey, "Poppy is watching 3 buildings"), live (new event slides into the
thread, the affected flat flashes), replay (scrubber active, live paused).

**Interactions:** click a flat → case thread switches to it; drag scrubber; space = play/pause; why chip → evidence
popover; ⌘⇧G god mode (inject an event from the scenario list).

**Acceptance:** at 16:45 the stage shows Loft 31 red, Balcony 21 amber, Studio 11 green PREVENTED, building outline,
KPI numbers from real data, no overlapping labels at 1440 px.

---

## §2 Buildings / Mission Control (studio tab 2, alternative A)

**Who:** Property Management, team lead. **Purpose:** space-first overview; building-wide incidents at a glance.

**Layout:** left nav (Today, Cases, Jobs, Buildings, Calendar, Playbook, Insights; property list with state dots) ·
centre: next-move bar, building card (flats grid with SLA rings, owner avatars, state chips), jobs by team (one
column per team) · right: case drawer (scope, next move proposal with Approve, evidence list, "what the guest sees").

**Data:** `/api/cases`, `/api/tickets`, `/api/cases/{id}/decisions`, `/api/cases/{id}/branches`.

**Interactions:** Approve / alternative on the proposal (`POST /api/cases/{id}/action` `approve`), drag a job to
another team (mock until an endpoint exists), lens pill.

---

## §3 Inbox + Copilot (studio tab 3, alternative B) · priority 4

**Who:** Guest Communication (Lena), night phone. **Purpose:** the minute-to-minute desk.

**Layout:** case list (320 px; filters: needs you · Poppy handling · waiting; each row: guest, flat, case type,
last message, SLA ring) · conversation (guest bubbles, Poppy action rows inline in violet with why chip, guard rows
in red, Poppy draft card with "R to send") · copilot (summary, next best actions as buttons, compare table for
options, live call card with waveform and timings, facts, sentiment trend).

**Data:** `/api/cases`, `/api/events?case_id=`, `POST /api/ask` (role guest from the guest side; role operator for
questions), `/api/stream`.

**Keyboard:** J/K next/previous case, R send draft, E escalate, A approve, ⌘K command palette, / playbook step.

**Acceptance:** UX test task "answer the guest using a suggestion" done in < 20 s by someone new.

---

## §4 Case Story (studio tab 4, alternative C) · priority 5

**Who:** leads, handovers, judges; also the "Story" tab of a case. **Purpose:** who still has to do what, over time.

**Layout:** header (scope, title, case id, time range, toggles "show future", "show why"); swimlanes: Guest, Poppy,
Guest Comm (owner, tinted), CleanCrew, Technician, Property Mgmt, Owner; time axis; nodes per event (violet = Poppy,
red = needs human, green = done, dashed = future); vertical NOW line. Below: "Why did the case change at …",
Promises, auto handover note for the night phone.

**Data:** `/api/events?case_id=` mapped to lanes by `actor` (`guest`, `*_agent` → Poppy, `human:*`, `actuator` jobs by
`team`), future nodes from the scenario events.

**Acceptance:** no overlapping nodes at 1440 px (collapse close nodes into a "+2" cluster).

---

## §5 Guest journey (studio tab 5) · priority 3

**Who:** guests on their phone. **Style:** Arbio guest world (tokens `--ark-*`). **Four phones:**

1. **Report issue**: eyebrow "Report issue", Arbio's 8 categories as choice rows (Cleaning, Maintenance, Access,
   Noise & Environment, Payment, Safety & Security, Miscellaneous Requests, Amenities); a black "Just tell us"
   voice bar at the bottom.
2. **Talk to Poppy**: voice orb (violet), live transcript in the guest's language, "Poppy is on it" steps.
3. **Live tracker**: big headline ("Heating fixed by Mon 08:00"), vertical steps with times, offer card (lime)
   with Move me / Refund, "It's still not working" link.
4. **Night lockout** (dark): call screen, spoken instruction, key box code reveal after name check, "Marek is
   listening in".

**Data:** `/api/speech/stt` → `/api/ask` (with `run_id` + `/api/stream?run_id=`) → `/api/speech/tts`; tracker from
the case view (`status`, `jobs[].eta`, `followups`). Working reference: `frontend/brain-dashboard/guest.html`.

**Acceptance:** every guest screen shows when they hear from us next; no ops words; works at 390 px.

---

## §6 Arbio reservation page (studio tab 6) · priority 3

**Who:** guests. **Purpose:** Poppy lives inside Arbio's existing page, not next to it.

**Layout (Arbio's page, unchanged except the tagged parts):** header (Arbio wordmark, EN/DE, Business stays pill,
avatar) · "Your stay" eyebrow + "Your Trip" display title + flat name and address · check-in / check-out ·
**NEW "Your request" section** (lime-dot label, title, next update time, 5-step progress with mono labels, offer
tile with pill buttons, "Talk to us") · Access · Things to know · **changed Support section** ("Talk to us now"
first, then Report an issue, FAQ).

**Report flow:** Arbio's 3 steps kept (category → issue → details), plus "Talk or type, any language" on step 1.
After submit: tracker ("We're on it") instead of Arbio's current "please contact us via the platform" for 5 of 8
categories.

**Acceptance:** side by side with Arbio's mock (`reference/arbio-reservation-page.png`) it looks like the same
product; the only visual differences are the tagged sections.

---

## §7 Field & owner cards (studio tab 7)

Phone cards, one decision each:

- **Technician**: job title, address and floor, flat history (repeat failure), access window (code sent on accept),
  budget cap, "do not promise dates or money to guests", slot buttons.
- **Cleaner**: today's route, stops with deadlines, "Done · add photo".
- **Night phone**: "Do this now" (one action), Why (telemetry), Then (follow-up), Send code / Take call.
- **Owner**: one decision (replace boiler?), options with cost, consent note, Approve / Call me first.

---

## §8 Lenses (studio tab 8)

A table (and a live lens switcher on the case) showing the same case per party: headline, next move, guest name,
access code, money, internal notes, language. Hidden values are redacted bars and are not in the payload.

---

## §9 Playbook & learning (studio tab 9)

Graph of a playbook (React Flow or SVG): nodes coloured by type (Poppy step violet, human gate red, done green,
waiting amber), open-question node (dashed amber) where Arbio's own pages disagree. Right column: learned-rule card
(from a takeover: Approve / Edit / Reject), mentor-interview rule with quote and timestamp, knowledge conflict card
with decision buttons.

---

## Global

- **⌘K / type-anywhere search** over guests, flats, cases, jobs.
- **Toasts** only for things that need attention.
- **Empty states** written ("No cases. Poppy is watching 3 buildings."), skeletons for loading, inline errors with
  a retry.
- **Themes:** ops light and dark; Stage dark; guest world light (Arbio supports dark too).
