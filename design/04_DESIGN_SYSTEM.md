# 04 · Design system

Tokens: [`tokens/poppy-tokens.css`](tokens/poppy-tokens.css) (drop-in CSS variables) and
[`tokens/tokens.json`](tokens/tokens.json). Live gallery: studio tab 10.

## Two worlds, one family

|              | Ops world (Poppy)                                                       | Guest world (Arbio)                                                                        |
| ------------ | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Who          | Arbio staff, field partners, owners, judges                             | guests                                                                                     |
| Feel         | calm, dense, Linear × Front × delivery tracker                          | Arbio's own reservation page, warm and spacious                                            |
| Base         | warm paper `#F5F5F1`, white cards, soft elevation                       | white, hairline dividers, `#F3F3F3` tiles                                                  |
| Display font | Space Grotesk 500–700, tracking −0.02em                                 | Neue Haas Grotesk Display (fallback Inter Tight) 300–400, tracking −0.04em                 |
| Body         | DM Sans 400–600, 14 px                                                  | display font at 13–17 px, muted `#717171` sublines                                         |
| Mono         | JetBrains Mono for ids, times, rules                                    | ABC Monument Grotesk Mono (fallback JetBrains Mono), uppercase, 0.08em, labels and buttons |
| Buttons      | 10 px radius; primary ink, AI violet, approve                           | full-width pills; black primary, outline secondary, lime brand                             |
| Brand accent | Poppy violet `#6D3FC0` (= the AI)                                       | Arbio lime `#DDF299` (highlights only)                                                     |
| Shared       | state colours (red, amber, blue, green) and the same component meanings |

The Poppy brand (violet circle "p", `frontend/poppy-web/poppy-icon.svg`) becomes the AI's badge: wherever Poppy
acted, there is violet. Arbio's lime marks what the guest sees, also inside ops screens ("What the guest sees"
preview is a lime card).

## Type scale (ops)

| Role                     | Font           | Size / weight                    |
| ------------------------ | -------------- | -------------------------------- |
| Stage clock, KPI numbers | Space Grotesk  | 44 / 600, 26 / 600               |
| Page title               | Space Grotesk  | 30 / 600                         |
| Card title               | Space Grotesk  | 18 / 600                         |
| Body                     | DM Sans        | 14 / 400, 13 in dense lists      |
| Eyebrow                  | JetBrains Mono | 11 / 600 uppercase 0.08em, muted |
| Ids, times, rule refs    | JetBrains Mono | 11–12 / 500                      |

## Motion

- Ease-out `cubic-bezier(0.23, 1, 0.32, 1)`; 150 ms controls, 220 ms panels, 340 ms dock/drawers.
- New case or event: fade + 5 px rise; list re-order with layout animation (no jumps).
- Numbers count to their new value (NumberFlow or equivalent), initial render static.
- Halo pulse only on red (needs human). Nothing else loops.
- `prefers-reduced-motion`: no transforms, no pulses, instant state changes.

## Components (ops)

| Component       | Anatomy                                                            | States                                           |
| --------------- | ------------------------------------------------------------------ | ------------------------------------------------ |
| Card            | radius 14, `--shadow`, padding 16                                  | default, selected (2 px violet outline)          |
| Chip            | pill, 11.5 px, soft background + strong text                       | ai, red, amber, blue, green, lime, neutral       |
| Why chip        | mono 11 px, violet text, dashed violet border, radius 6            | hover shows evidence popover                     |
| Scope badge     | mono 10.5 px uppercase, outline                                    | Reservation, Flat, Building                      |
| SLA ring        | 30 px conic gradient, inner label (P1 / 2h / ok)                   | colour by state; shrinks as time passes          |
| Avatar          | 24 px circle, initials, team colour                                | Poppy avatar is violet "P"                       |
| Next-move bar   | ink background, bold title, up to 3 chips, ⌘K hint                 |                                                  |
| Case row        | name, flat · type, last message, SLA ring                          | needs you (red tint), Poppy handling, waiting    |
| Event row       | mono time · text · why chip                                        | past, now, future (55 % opacity, "?" after time) |
| Swimlane        | 170 px label column, 58 px rows, nodes absolutely placed by time   | node: ai, red, green, ghost                      |
| Evidence item   | source chip + quote + time                                         | conflict variant (red chip)                      |
| PREVENTED stamp | Space Grotesk 700, letter-spacing 0.12em, green border, rotate −6° |                                                  |
| Phone frame     | 300 × 620, radius 44, notch                                        | light (Arbio), dark (night)                      |

## Components (guest, Arbio)

| Component        | Spec (from Arbio's mock)                                                                                                |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Eyebrow pill     | height 1.5rem, padding 0 .625rem, radius .5rem, lime background, mono 10.5 px uppercase                                 |
| Section          | hairline top divider, label with 6 px lime dot + mono uppercase, title 17–22 px, one muted line, chevron for accordions |
| Primary button   | full-width pill, min-height 2.5–3rem, black, white mono uppercase 11.5 px, tracking .08em                               |
| Secondary button | same, transparent with 1 px ink border                                                                                  |
| Brand button     | lime background, ink text                                                                                               |
| Choice row       | 1 px divider border, radius .75rem, 11–14 px padding; selected = ink border + inset ink ring; check icon right          |
| Tile             | `#F3F3F3`, radius 1.25rem, padding 16                                                                                   |
| Stepper          | 4 px bars, done = ink, now = lime, todo = `#E2E2E2`; mono labels under each                                             |
| Header           | "Arbio" wordmark, EN/DE segmented pill, black "Business stays" pill, lime avatar circle                                 |

## Words

- Staff: _case_, _job_, team names exactly as Arbio writes them (Guest Communication, Property Management, Guest
  Experience, Central Ops, FinOps, CleanCrew, Sauber & Co, Hausverwaltung).
- Guest: "your request", "we", real times ("by Mon 08:00"), never P1, SLA, escalated, ticket.
- Poppy speaks in the first person plural to guests ("we are on it") and is named "Poppy" to staff.
- Short, friendly, second person (Arbio's tone). German and English at least; voice also FR, ES, PT.

## Icons

Lucide (stroke 1.75–2). No emoji as icons. The microphone, chevrons and check marks are the only icons the guest
world needs.
