# 08 · Acceptance checklist

## Function

- [ ] Stage, guest pages and Inbox read live data from the case brain (no hard-coded cases except named mocks).
- [ ] `/api/ask` with a client `run_id`, live progress from `/api/stream?run_id=`, stream closed afterwards.
- [ ] Voice: record → `/api/speech/stt` → `/api/ask` → `/api/speech/tts`; step timeline from `timings`.
- [ ] Replay scrubber renders the case state at the chosen time; play 60×; live updates pause while scrubbing.
- [ ] Building case (S02 + S04) outlines the front building; S02 lock shows PREVENTED once its job is done.
- [ ] Approve on a proposal calls `POST /api/cases/{id}/action` and the UI updates from the response.
- [ ] Lens switcher changes visible fields; hidden fields are absent from the DOM, not just hidden.
- [ ] Every mock is in `mock/*.json` and listed in the PR.

## UX test (someone who has not seen the app, 15 min, timed)

1. Find who is fixing the heating in Loft 31 and by when. (target < 15 s)
2. Answer the guest using a suggestion. (target < 20 s)
3. Tell from the stage screen which problem was prevented and why. (target < 20 s)
4. As the guest on a phone: report "no hot water" by voice and say when it will be fixed. (target < 60 s)
5. Approve a learned rule. (target < 15 s)

Fix the three biggest confusions before submitting.

## Visual

- [ ] Matches `poppy-ui-studio.html` and `screenshots/` in layout and hierarchy (improvements welcome, regressions not).
- [ ] Colour only for state, same meaning everywhere; violet only for Poppy.
- [ ] Guest screens next to `reference/arbio-reservation-page.png` look like the same product.
- [ ] Light and dark ops themes; stage dark; no overlapping text at 1440 px; guest pages at 390 px.
- [ ] Empty, loading (skeletons) and error states designed for every list and panel.

## Accessibility and safety

- [ ] Keyboard: all actions reachable, visible focus, Esc closes overlays, ⌘K palette.
- [ ] Contrast AA for text and state chips in both themes.
- [ ] `prefers-reduced-motion` removes transforms and pulses.
- [ ] Guest and model text rendered as text (no `innerHTML` with untrusted strings).
- [ ] No access codes, phone numbers or e-mails displayed unless the API returned them for that lens.

## Performance

- [ ] First screen interactive < 2 s on a laptop; event list virtualised above 200 rows.
- [ ] SSE reconnects after a drop; no duplicate events (dedupe by `seq`).

## Repo gates

- Case brain: `make -C backend/case-brain test lint` stays green (UI work must not break it).
- Formatting: the repo uses `oxfmt` for HTML/CSS/JS/MD in other projects; keep files formatted (Prettier-compatible).
- Plain, specific commit messages; no secrets; `.env` never committed.
