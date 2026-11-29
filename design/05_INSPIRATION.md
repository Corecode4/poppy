# 05 · Inspiration

Three sources, all on the team machine (not committed here):

| Source                                            | Path (team machine)                                        | What it is                                                                                                                                       |
| ------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **S** Supplier Risk (Siemens hackathon, Oct 2026) | `UI-examples/suppler-risk-intelligence-siemens-hackathon/` | Supplier risk dashboard + research agent. Best source for dashboard patterns                                                                     |
| **F** FORMA (OpenAI DevDay hackathon, Oct 2026)   | `UI-examples/openai-devday-hackathon-oct-berlin/`          | Fork of S plus 3D rack viewer, live incidents (SSE), delivery copilot, decisions that reopen. Best source for live / spatial / decision patterns |
| **Arbio** reservation page mock                   | `UI-examples/guest-reservation-page-mock.html`             | Arbio's real guest page design. Source of the guest world. Screenshots in [`reference/`](reference/)                                             |

## Shared stack of S and F (copy-ready)

Next.js 16 · React 19 · Tailwind v4 · shadcn CLI with preset **`base-maia` / Zinc / lucide** (primitives are **Base
UI** `@base-ui/react`, not Radix: use `render={<Link/>}` instead of `asChild`) · `tw-animate-css` · `@number-flow/react`
· `border-beam` (animated input border) · `sonner` · `next-themes` · `lucide-react` · `zod` · `react-markdown` ·
Leaflet + MapLibre (map) · `three` (F only, no React Three Fiber). Fonts: Geist + Geist Mono, `tabular-nums` for
every number. **Not used:** framer-motion/Motion, recharts, Radix. `cmdk` is installed but the palette is custom.

Recommended starting files if you choose stack B: F's `app/globals.css`, `components/ui/button.tsx`,
`components/ui/card.tsx` (they add elevation, motion tokens and 44 px touch targets over S), and `components.json`.

## Design tokens worth taking (F `app/globals.css`)

- Elevation: `--elevation-raised: 0 0 0 1px rgb(0 0 0/.06), 0 1px 3px rgb(0 0 0/.04), 0 4px 10px -4px rgb(0 0 0/.04)`
  (dark: a 1 px white/10 ring), exposed as `shadow-panel`. Cards `rounded-2xl`, buttons and inputs pill.
- One easing everywhere: `cubic-bezier(0.23,1,0.32,1)`. Keyframes: `detail-in` 240 ms (fade + 5 px rise),
  `row-in` 220 ms, `overlay-in` 180 ms (−6 px, scale .98), `dock-in` 340 ms (24 px, scale .98, ease
  `cubic-bezier(0.32,0.72,0,1)`), `bar-grow` 420 ms, `risk-fill` 260 ms, `aurora` 6 s blob drift.
  Every use is `motion-safe:`; a global `prefers-reduced-motion` kill switch on `[data-slot]`.
- Semantic risk scale in oklch with separate dark values (`--risk-low/medium/high/critical`, lines 63–66 and
  103–106). Status tints: `color-mix(in oklab, var(--risk-critical) 7%, var(--card))` for backgrounds, 40 % for borders.
  For Poppy we map these to our state colours (needs human / waiting / team / done).
- Dark mode via class; **press "d" anywhere** toggles theme (`components/theme-provider.tsx`). Canvas and 3D read
  CSS variables so drawings follow the theme.
- Touch: `pointer-coarse:min-h-11 min-w-11` (44 px), buttons `motion-safe:active:scale(0.96)`.

## Top patterns to reuse, ranked, with Poppy mapping

| #   | Pattern                                                                                                                                                                         | Source                                                                                                                    | In Poppy                                                                                                                                                                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | **Decision that reopens when evidence changes** ("Saved decision needs review", old decision kept below for comparison, manual "Reopen for review")                             | F `components/procurement/procurement-workbench.tsx` 476–483, 775–822; `plan-state.ts`                                    | A resolved case reopens (amber banner) when a new event changes its evidence: technician note, new guest message, lock telemetry. Matches the brain's `case.reopened` / `decision.flagged` |
| 2   | **Status-derived next-action hero + priority rail** (`data-status` drives colour; top 3 tiles)                                                                                  | F `components/dsx/live-dsx-dashboard.tsx` 64–110, 170–244; `use-delivery-overview.ts` 87–123                              | Next-move bar "3 things need you" + top 3 case tiles; order: needs human > new > waiting > working > done                                                                                  |
| 3   | **Live feed over one shared SSE store** (keep last good data, stale timer, `{added, updated}` diff, sr-only `aria-live`, 3 px severity accent card)                             | F `components/incidents/use-live-incidents.ts`, `incident-primitives.tsx`                                                 | `/api/stream` store for the stage thread, inbox and twin; announce "2 new events" politely; never blank on reconnect                                                                       |
| 4   | **Chat dock with template prompts** (bottom-centre, BorderBeam input, voice, `{placeholder}` pills with inline typeahead, ids auto-chipped)                                     | S `components/dashboard/chat-dock.tsx`                                                                                    | Ops copilot: "Assign {case} to {team}", "What happened in {flat}?"; auto-chip `case-…`, `rsv-…`                                                                                            |
| 5   | **Copilot sheet launched from anywhere with proposed changes, Apply and Undo** (CustomEvent opener, preload on hover, "Checked N steps", Stop while busy, before → after cards) | F `components/procurement/delivery-chat-entry.tsx`, `delivery-chat.tsx`                                                   | `poppy:open-copilot` event; Poppy proposes case changes (team, ETA, offer) as before → after with Apply / Undo; "Working on: Loft 31 · case-…"                                             |
| 6   | **Type-anywhere palette that falls through to AI** (keystroke seeds the palette, last row "Ask …", ⌘Enter asks)                                                                 | S `components/dashboard/command-search.tsx`; listener in `supplier-dashboard.tsx` 142–166                                 | Typing "31" finds Loft 31, Anna, her case; last row "Ask Poppy: …"                                                                                                                         |
| 7   | **Answer blocks that reference ids only** (zod union: text, stat, mini_table, chips, callout, source_note; UI looks up real values)                                             | S `lib/analyst/schema.ts`, `components/analyst/*`                                                                         | Copilot answers never invent ETAs or amounts: blocks carry `case_id`/`job_id`, the UI reads the values from `/api/cases`                                                                   |
| 8   | **Evidence panel with a certainty ladder** (verified / company-documented / unverified, source links, researched time, `<details>`)                                             | F `components/dsx/part-provenance.tsx`; S `ResearchDialog` evidence + favicons                                            | Why chips → evidence: email of 20 Nov (verified), knowledge entry (outdated flag), auto-reply (conflict)                                                                                   |
| 9   | **Risk bar + one-colour badge** (`currentColor` drives text, border, dot; 25/50/75 ticks; WAAPI value animation; focusable tooltip)                                             | S `components/dashboard/risk-bar.tsx`, `risk-badge.tsx`                                                                   | SLA consumed bar and state badges                                                                                                                                                          |
| 10  | **Spatial view with DOM hotspots + 2D fallback** (numbered, status-coloured, pulsing buttons projected on the model; legend; search synced with list)                           | F `components/dsx/rack-viewer.tsx`, `rack-geometry.ts` (2D `RackSchematic`); S `risk-landscape.tsx` (canvas, drag-select) | Building twin as SVG elevation/floor plan with flat hotspots as real buttons (keyboard accessible); skip three.js                                                                          |
| 11  | **Sticky detail card → Sheet below 1280 px; sticky selection bar** (re-key by id to replay `detail-in`)                                                                         | S `components/dashboard/supplier-detail.tsx`, `supplier-dashboard.tsx` 958–994                                            | Case drawer; "3 cases selected · Assign to team →"                                                                                                                                         |
| 12  | **Number and motion polish** (NumberFlow count-up on first view, IntersectionObserver mount, aurora blob on metric cards, staggered rows)                                       | S `components/dashboard/animated-number.tsx`, `MetricCard` in `supplier-dashboard.tsx` 1051–1115                          | KPI ribbon on the stage (open cases, prevented, leaks 0)                                                                                                                                   |

Also: step navigation `01 / … 04 /` (F `procurement-workbench.tsx` 761–774) → guest report flow and case
lifecycle; removable filter chips (F `incidents-dashboard.tsx` 470–490); sonner toasts that morph loading → success
with a "View" action (S `lib/use-research-queue.ts`) → long brain runs; honest empty states that say the next step.

## Copy and demo lessons (F `docs/DEMO.md`)

- Colour carries the plot: in FORMA red = needs review, amber = needs a plan, green = reviewed. Poppy uses the
  same idea with its own states.
- Honest small print: "No order, payment or transport booking was made." For Poppy: "Draft only, not sent" on
  proposals; "replayed from the event log" on the stage.
- Eyebrows `01 / SOURCE … 04 / DECISION`; short headlines ("Incidents, in focus.").
- Pre-stage everything; one linear story; read values on screen, never promise a live event; a reset button exists
  to restore the red state between rehearsals (we need the same: "Reset demo" on the stage).

## Arbio reservation page (guest world)

Screenshots: [`reference/arbio-reservation-page.png`](reference/arbio-reservation-page.png),
[`reference/arbio-reservation-page-mobile.png`](reference/arbio-reservation-page-mobile.png),
[`reference/arbio-report-issue-step1.png`](reference/arbio-report-issue-step1.png).

- Tokens (`--ark-*`): brand `#DDF299`, ink `#121212`, secondary `#F3F3F3`, soft `#E2E2E2`, muted `#939393`, radius
  1.25rem / 0.75rem / 0.5rem, ease `cubic-bezier(0.4,0,0.2,1)`, light and dark themes, EN/DE.
- Type: Neue Haas Grotesk Display (light, very tight tracking at large sizes, "Your Trip"), ABC Monument Grotesk
  Mono uppercase for labels and buttons. Both are licensed and embedded in the mock: **do not copy them**; use the
  stacks in `tokens/` (Inter Tight / JetBrains Mono fallback).
- Patterns: lime eyebrow pill ("YOUR STAY"), sections with a lime dot + mono label + title + one muted line,
  full-width black pill buttons, outline secondary, accordions with chevrons, check-in / check-out split.
- Their **Report Issue** flow: 3 steps (category → issue → details with message, consent, photos). 8 categories:
  Cleaning, Maintenance, Access, Noise & Environment, Payment, Safety & Security, Miscellaneous Requests, Amenities.
  Only Cleaning, Maintenance and some Amenities issues create a case; the other five end with "please contact us via
  the platform you used to book your stay, or give us a call". **This dead end is our guest entry point.**
- Other screens in the mock (switch with its "☰ Screens" tab): check-in guide, parking guide, FAQ, survey,
  confirmations, online check-in, city tax, invoices, share access. Keep Poppy additions consistent with them.
