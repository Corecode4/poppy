# Poppy UI handoff

Everything a designer or a UI coding agent needs to build the Poppy interface for the Arbio track
("From guest problem to fixed", BIG BERLIN HACK, 28–29 Nov 2026), without having been in the room.

**UI agent: start with [`AGENT_BRIEF.md`](AGENT_BRIEF.md).** It is the task, the rules and the definition of done.

## Reading order

| #   | File                                                                | What it gives you                                                                         | Time   |
| --- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------ |
| 1   | [`AGENT_BRIEF.md`](AGENT_BRIEF.md)                                  | The job, stack decision, constraints, deliverables, definition of done                    | 5 min  |
| 2   | [`poppy-ui-studio.html`](poppy-ui-studio.html)                      | **Visual source of truth.** Open in a browser: 12 tabs of strategy and mockups, editable  | 10 min |
| 3   | [`01_PRODUCT.md`](01_PRODUCT.md)                                    | Arbio's problem, the parties involved, our concept and pitch                              | 5 min  |
| 4   | [`02_UX_STRATEGY.md`](02_UX_STRATEGY.md)                            | Principles, colour semantics, information architecture, signature components              | 5 min  |
| 5   | [`03_SCREENS.md`](03_SCREENS.md)                                    | Every screen: user, purpose, layout, data, states, interactions, acceptance               | 15 min |
| 6   | [`04_DESIGN_SYSTEM.md`](04_DESIGN_SYSTEM.md) + [`tokens/`](tokens/) | Two visual worlds (ops = Poppy, guest = Arbio), tokens, type, motion, components, words   | 10 min |
| 7   | [`05_INSPIRATION.md`](05_INSPIRATION.md)                            | What to take from our earlier projects and from Arbio's own reservation page              | 10 min |
| 8   | [`06_DATA_AND_API.md`](06_DATA_AND_API.md)                          | Backend endpoints, event stream, case model, the demo scenarios with ids                  | 10 min |
| 9   | [`07_DEMO_SCRIPT.md`](07_DEMO_SCRIPT.md)                            | The 3-minute stage demo, beat by beat                                                     | 3 min  |
| 10  | [`08_ACCEPTANCE.md`](08_ACCEPTANCE.md)                              | Checklist: function, UX test, accessibility, performance, repo gates                      | 3 min  |
| 11  | [`PROMPT_3D_BUILDING_TWIN.md`](PROMPT_3D_BUILDING_TWIN.md)          | Ready-to-paste prompt: 3D building twin with navigation down to rooms, live state, replay | 5 min  |

## Folder

```
design/
  README.md, AGENT_BRIEF.md, 01…08 *.md
  poppy-ui-studio.html      interactive strategy + mockups (edit text, move blocks, notes, votes, download)
  tokens/poppy-tokens.css   CSS custom properties for both worlds (drop-in)
  tokens/tokens.json        the same tokens as JSON (Tailwind / Figma import)
  screenshots/              one PNG per studio tab (+ Inbox in dark mode)
  reference/                Arbio's reservation page and report-issue screen (desktop + mobile screenshots)
  samples/                  real JSON responses from the case brain (cases, tickets, events, ask, reservations)
```

## Elsewhere in this repo

| Path                                  | Why                                                                                 |
| ------------------------------------- | ----------------------------------------------------------------------------------- |
| `docs/BRAIN_VOICE_UI_ENDPOINTS.md`    | UI ↔ case brain contract: ask, live stream, speech in/out, live calls, timings      |
| `docs/POPPY_UI_ENDPOINTS.md`          | Existing Poppy web app ↔ Poppy API contract                                         |
| `backend/case-brain/docs/API.md`      | Full case brain API (cases, tickets, events, graph, scenarios)                      |
| `backend/case-brain/docs/CHANNELS.md` | Phone and self-hosted channels                                                      |
| `frontend/brain-dashboard/`           | Current brain dashboard (plain HTML): `/`, `/trace`, `/tickets`, `/guest`, `/voice` |
| `frontend/poppy-web/`                 | Current Poppy web app (public assistant, office console, staff app)                 |

Outside this repo (on the team machine): the Arbio data pack `arbio-bbh-2026/` (README, `HOW_WE_WORK.md`,
`SITUATIONS.md`, `data/*.json`), Arbio's `guest-reservation-page-mock.html`, and the example projects in
`UI-examples/`. They are not committed here: the data pack belongs to Arbio and the mock embeds licensed fonts.
