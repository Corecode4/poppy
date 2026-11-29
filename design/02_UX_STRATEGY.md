# 02 · UX strategy

## Principles

1. **Next move first.** Every screen's first line says what happens next, who does it, by when.
2. **One case, many lenses.** Same truth, filtered per party. Hidden fields are not sent, not just hidden.
3. **The why, with receipts.** Every automated step has a why chip that opens its source: the email of 20 Nov, the
   lock telemetry, the playbook rule, the earlier repair note.
4. **Time is a material.** A clock, SLA rings, future events drawn as ghosts, and a replay scrubber.
5. **Prevented is a state.** Problems that never happened get a green PREVENTED stamp. It is the value nobody sees
   today (the lock at 9% swapped before the 23:40 arrival).
6. **Calm until it matters.** Grey by default. Colour only means state and means the same thing everywhere.
7. **Poppy is a colleague with a badge.** Violet marks what the AI did or proposes. Money, moves and safety show a
   human gate (approve button, named approver).
8. **The guest lives in Arbio's world.** Arbio's tokens, warm and short, a delivery tracker instead of a ticket, and
   always the next time they will hear from us ("never ask a guest to wait without saying until when").

## Colour semantics (both worlds)

| Meaning                | Token      | Hex       | Used for                                                  |
| ---------------------- | ---------- | --------- | --------------------------------------------------------- |
| Poppy acted / proposes | `--violet` | `#6D3FC0` | AI chips, drafts, proposed next move, why chips           |
| Needs a human          | `--red`    | `#E5484D` | approval needed, safety, SLA breach, blocked              |
| Waiting on someone     | `--amber`  | `#E69A0E` | waiting on owner, building management, part, guest answer |
| A team is working      | `--blue`   | `#2F6FED` | job accepted, technician on the way, owner team pill      |
| Done or prevented      | `--green`  | `#18A058` | done, kept promise, PREVENTED                             |
| Guest world highlight  | `--lime`   | `#DDF299` | Arbio brand: eyebrow pills, current step, guest offers    |

## Information architecture

```
Poppy (ops world)
├─ Today            next-move bar ("3 things need you"), KPI ribbon, live feed
├─ Cases            Inbox + Copilot (Guest Communication), filters: needs you / Poppy handling / waiting
│   └─ Case         tabs: Conversation · Story (team lanes) · Evidence · Jobs · What the guest sees
├─ Jobs             by team (exactly one owner), drag to reassign
├─ Buildings        building twin per property, incident halos, locks, jobs
├─ Calendar         arrivals, departures, cleanings, repairs, conflicts (double booking)
├─ Playbook         rules graph, learned-rule inbox, open questions where Arbio's pages disagree
└─ Stage            full-screen demo view with replay scrubber (hidden in nav, ⌘⇧S)

Guest (Arbio world, inside the reservation page)
├─ Your request     live section on the reservation page (tracker, offer, talk to us)
├─ Talk to us       voice orb or chat, any language
└─ Report an issue  Arbio's 3-step flow, every category leads somewhere

Field (phones)      technician job card · cleaner route · night phone card · owner decision card
```

## Signature components (reuse everywhere)

| Component               | What it shows                                      | Notes                                                                        |
| ----------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------- |
| Next-move bar           | The 1–3 decisions that need this person now        | Dark bar at the top of ops screens                                           |
| SLA ring                | Time left against the priority target              | Conic ring, label inside (P1, 2h), colour by state                           |
| Scope badge             | Reservation · Flat · Building                      | Mono uppercase, outline                                                      |
| Owner team pill         | Exactly one owner team                             | Blue                                                                         |
| Why chip                | Why Poppy did this, opens evidence                 | Violet dashed border, mono text `why · rule 7.3`                             |
| Evidence card           | Source type, quote, time, trust                    | job notes · email · telemetry · knowledge (with "outdated" flag)             |
| Conflict chip           | Two sources disagree                               | Red; e.g. auto-reply said washing machine works, unit data says out of order |
| Promise pin             | A promise made to the guest, due time              | kept / due / missed                                                          |
| PREVENTED stamp         | A problem avoided                                  | Green, rotated −6°                                                           |
| Waiting-on chip         | Who the case waits for                             | Amber                                                                        |
| Lens switcher           | Which party's view                                 | `Lens: Property Mgmt ▾`                                                      |
| Replay scrubber         | Time travel through events                         | Ticks at real event times, knob, play 60×                                    |
| Voice pipeline timeline | speech→text · brain stages · text→speech durations | From `/api/ask` `timings`                                                    |
| Guest tracker           | Delivery-style steps with times                    | Arbio style; next update time always visible                                 |

## Moments that win the room

1. **Building twin lights up**: two flats report cold water, both turn into one building case, with the 20 Nov
   email as evidence.
2. **PREVENTED**: scrub to 18:30, the lock-battery alarm fires, it was already handled at 15:00.
3. **The case rewrites itself**: technician says "part on Monday", ETA, offer and owner job update live.
4. **Lens switch**: same case as guest, technician, owner. One truth, nothing leaked.
5. **Voice**: the guest speaks German into the phone, the step timeline shows the run live.
