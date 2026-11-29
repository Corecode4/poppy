# 01 · Product: problem, people, concept

## Arbio and the challenge

Arbio runs furnished apartments for travellers and business guests (about 2,000 units in Germany and Austria;
AI-native, $36M Series A in Oct 2025). When a guest has a problem today, a person reads the whole conversation,
opens cases, sends them to the right teams and keeps track of all of them.

The challenge (their words): _fix the guest's problem without a person if you can. When you cannot, take the grunt
work off the person who steps in, and chase the fix through the teams until it is actually done._ Three suggested
layers:

1. Solve the guest problem without a person (chat or voice).
2. Help the person who takes over (listen, suggest, look things up).
3. Manage everything behind the problem (cases that know who still has to do what, and change when something new
   happens).

Their own gap, as stated to us: **decision knowledge** (what to do next lives in people's heads) and
**orchestration** across teams. They have seen plenty of auto-replies already.

Arbio's rules that the UI must make visible (from `HOW_WE_WORK.md`):

- Fix first, compensate second.
- Hand over to a **team**, not a person. Guest Communication stays responsible for the guest.
- How fast: urgent at once, high within 2 h, medium same working day, low within 24 h.
- **A case is done only when the fix is confirmed and the guest has been told.**
- Compensation within limits; above them Guest Experience approves; very large needs senior people and Finance.
- Owners talk only to Property Management; over budget or changes need written owner consent.
- Nights and weekends: one Guest Communication person on the night phone, Property Management on call.

## The people (who the UI is for)

| Party                               | Where / when                                                         | The one question the UI must answer                     |
| ----------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------- |
| **Guest**                           | phone, own language, inside Arbio's reservation page; voice at night | Is someone on it, and when is it fixed?                 |
| **Guest Communication** (e.g. Lena) | desk, 07:00–23:00, owns the guest relationship                       | What do I say and do next?                              |
| **Night phone** (e.g. Marek)        | one person, a phone, a stressed guest at 23:47                       | What is the one thing to do right now?                  |
| **Property Management** DE/AT       | local team, only team that talks to owners                           | Which jobs, which budget, do I need the owner?          |
| **Technician / cleaner** (external) | on the road                                                          | Where, what, how do I get in, by when?                  |
| **Guest Experience**                | compensation, refunds, reviews                                       | Is this compensation within limits? Approve?            |
| **Central Ops**                     | calendars, relocations, listings                                     | Who moves where, and are both cleanings right?          |
| **Owner**                           | at home, rarely                                                      | Do I have to decide or pay something?                   |
| **Building management** (external)  | runs central heating, house door, lift                               | (not a user) called, logged, chased every 15 min        |
| **Judges**                          | 3 minutes on stage                                                   | Is it real, is it safe, is it better than what we have? |

## Concept

> **One case. Every party. One truth.**
> Poppy keeps one living case per problem and shows it to every party through their own lens: only what they need,
> and always what happens next.

Three ways into the same case:

- **Space**: a building twin (city → property → building → flat). A building-wide outage is obvious at a glance.
- **Time**: a replay clock. Past events solid, future events drawn as ghosts, SLA rings shrink, promises are pins.
- **Work**: one lane per team, handoffs between them, exactly one owner team, close = fixed + guest told.

## Pitch line

> "Others automate replies. Poppy automates the next move, and shows every party the same truth."

## What the backend already does (so the UI can show it)

- Every guest message runs a pipeline: resolve guest → classify → triage → open or continue a case (with building
  scope when neighbours report the same) → detectors (lock battery, double booking, conflicting facts, unread ops
  mail) → investigator with tools → planner picks only playbook-allowed steps → guards (money, night, safety) →
  actions (jobs, notices) → writer → claim review → leak filter → reply.
- Every step is an event with a timestamp, actor and payload: the UI can replay, explain and time everything.
- Speech in and out (Gradium), live calls in the browser and on the phone, per-step timings.

## Competitive frame (what judges compare us to)

Guesty, Hostaway AI, HostBuddy, HostReply automate guest messaging and create tasks. Intercom Fin, Decagon, Sierra
lead generic AI support. None show a scope model (reservation / flat / building), self-updating cases with a why,
or one shared truth across external parties. Most hackathon teams will demo a chatbot. We demo the next move.
