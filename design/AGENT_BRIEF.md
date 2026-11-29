# Brief for the UI coding agent

You are building the user interface of **Poppy**, an AI case manager for Arbio, a company that runs about 2,000
furnished holiday apartments. Judges from Arbio score the result at a hackathon. UX counts as much as function.

## The job in one paragraph

When a guest has a problem, many parties are involved: the guest, Guest Communication, the night phone, Property
Management, technicians, cleaners, Guest Experience, Central Ops, owners and the external building management.
Each sees a different slice. Poppy keeps **one living case** and shows it to each party through **their own
lens**, always leading with **what happens next, who does it, by when**. The backend (the "case brain") already
exists and works. Your job is the interface that makes it understandable to every party and unforgettable on stage.

## What to build, in priority order

1. **Design tokens and core components** for two visual worlds: the ops world (Poppy) and the guest world (Arbio's
   own style). Tokens are ready in [`tokens/`](tokens/). Spec: [`04_DESIGN_SYSTEM.md`](04_DESIGN_SYSTEM.md).
2. **Stage screen** (studio tab 1): guest phone + building twin + case thread + replay scrubber + KPI ribbon.
   This is what the judges see. Spec: [`03_SCREENS.md`](03_SCREENS.md) §1.
3. **Guest experience inside Arbio's reservation page** (studio tabs 5 and 6): live request section, report flow
   without dead ends, voice orb, tracker. §5, §6.
4. **Guest Communication workspace** (studio tab 3, "Inbox + Copilot"): case list, conversation, copilot. §3.
5. **Case detail as team lanes** (studio tab 4, "Case Story") and **Buildings** page (studio tab 2). §2, §4.
6. **Lens switcher** (studio tab 7), **field cards** (tab 7 → §7), **playbook inbox** (tab 9).

Ship 1–3 polished before starting 4. A working, beautiful 1–3 beats a half-built 1–6.

## Visual source of truth

Open [`poppy-ui-studio.html`](poppy-ui-studio.html) in a browser. Tabs:
0 Strategy · 1 Stage · 2 Ops A Mission Control · 3 Ops B Inbox + Copilot · 4 Ops C Case Story · 5 Guest journey ·
6 Arbio reservation page · 7 Field & owner · 8 Lenses · 9 Playbook · 10 Design system · 11 Decide.
Screenshots of each tab are in [`screenshots/`](screenshots/). The team may have edited the studio (moved blocks,
notes, votes): **check tab 11 "Decide" for their votes and notes, they override this brief.**

## Stack decision

The repository currently serves plain HTML from `frontend/` with no build step. Two options:

|         | A. Plain HTML + CSS tokens + small JS (recommended if time < 6 h) | B. Vite + React + TypeScript + Tailwind v4 + shadcn (recommended for polish)                                                                                        |
| ------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where   | `frontend/brain-dashboard/*.html`, served by the case brain       | new `frontend/poppy-console/`, `vite build` → `dist/` served statically by the case brain                                                                           |
| Matches | current repo, zero setup                                          | our earlier projects (see [`05_INSPIRATION.md`](05_INSPIRATION.md)): shadcn `base-maia` on Base UI, tw-animate-css keyframes, NumberFlow, Sonner, custom ⌘K palette |
| Risk    | less component reuse                                              | build step, one more thing to deploy                                                                                                                                |

Pick one and say which in your first commit message. Either way: the tokens in `tokens/poppy-tokens.css` are the
single source for colours, radius, type and motion.

## Data

All data comes from the case brain on `http://localhost:8000` (start: `make run` at the repo root, or
`make -C backend/case-brain run`). Contracts: [`06_DATA_AND_API.md`](06_DATA_AND_API.md) and
`docs/BRAIN_VOICE_UI_ENDPOINTS.md`. Key calls: `GET /api/cases`, `GET /api/tickets`, `GET /api/events`,
`GET /api/stream` (SSE), `POST /api/ask`, `POST /api/speech/stt|tts`, `GET /api/reservations`.
Use the demo scenarios (S01 Anna, S02 Daniel, S04 Sarah, all Lindenhof) listed in `06_DATA_AND_API.md`.
**Never invent data that the brain or the Arbio pack does not provide.** Where a screen needs something the API
lacks, mock it in one clearly named file (`mock/*.json`) and list it in your PR description.

## Rules

- Colour is meaning. Violet = Poppy (AI) acted or proposes. Red = needs a human. Amber = waiting on someone.
  Blue = a team is working. Green = done or prevented. Lime = guest world highlight. Nothing else gets colour.
- Every automated action shows a **why chip** that opens its evidence (source, time, rule).
- Every screen answers "what happens next, who, by when" in its first line.
- Guest screens use Arbio's tokens and wording. No ops words for guests (case, job, P1, SLA, escalated).
- Show text from guests and models as text, never as HTML (XSS). Never display access codes, phone numbers or
  e-mails the API did not explicitly return for that lens.
- Light and dark themes. `prefers-reduced-motion` respected. Keyboard reachable. Contrast AA.
- Live but calm: new items animate in (150–240 ms), no layout shift, no spinners longer than 300 ms without text.
- The brain takes 10–40 s per message with the LLM on. Always show live progress (`/api/stream?run_id=`).

## Definition of done

See [`08_ACCEPTANCE.md`](08_ACCEPTANCE.md). In short: the 3-minute demo in [`07_DEMO_SCRIPT.md`](07_DEMO_SCRIPT.md)
runs end to end against the real backend, both themes look right at 1440 px and on a 390 px phone, the UX test
tasks pass, and the repo gates are green.

## What not to do

- A chat window as the hero screen. Chat is one input, not the product.
- Dashboards of numbers without a next move.
- Decorative gradients, emoji as icons, stock illustrations.
- Copying Arbio's licensed fonts into the repo (use the font stacks in the tokens).
- Touching the backend. If you need an endpoint, write it down in your PR.
