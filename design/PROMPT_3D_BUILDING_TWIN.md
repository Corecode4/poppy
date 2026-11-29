# Prompt for the UI coding agent: 3D building twin

Copy everything below the line into the agent.

---

You are building the **3D building twin** for Poppy, an AI case manager for Arbio's holiday apartments. It is the
centrepiece of the stage screen the judges see, and the "Buildings" page staff use. It must look like a premium
architectural render, be navigable down to each apartment and room, and show live case state from our backend.

## Read first (in this repo)

1. `design/AGENT_BRIEF.md`: overall rules, colour meanings, stack choice, definition of done.
2. `design/03_SCREENS.md` §1 (Stage) and §2 (Buildings): where the twin lives and what surrounds it.
3. `design/04_DESIGN_SYSTEM.md` + `design/tokens/poppy-tokens.css`: colours, type, motion.
4. `design/05_INSPIRATION.md` pattern 10: FORMA's 3D rack viewer (`UI-examples/openai-devday-hackathon-oct-berlin/components/dsx/rack-viewer.tsx`,
   `rack-geometry.ts`, `rack-viewer.module.css`). Reuse its techniques: render on demand, DOM hotspot buttons
   projected from 3D anchors, 2D schematic fallback, focus lerp, reduced motion, theme colours from CSS variables.
5. `design/06_DATA_AND_API.md` + `design/samples/*.json`: real API responses.
6. `design/screenshots/01-stage.png`: the stage layout. Note: its flat drawing places Loft 31 in the front
   building. **That is wrong. Follow the building data below.**

## The property (real data from Arbio's pack, do not invent other flats)

**Lindenhof**, Lindenhofer Straße 38, 10437 Berlin (Prenzlauer Berg). "A classic Berlin Altbau with a front building
and a quiet back building around a green courtyard."

```
STREET (Lindenhofer Straße)
│
├─ Courtyard gate ── pin pad lock "Lindenhof gate" (sml-66f47d830895, mains powered)
│
├─ FRONT BUILDING (Vorderhaus, building 7201, bld id from API) · 4–5 storeys, street facade, central heating
│    of the building run by the building management (HV Brandl) · house door pin pad "Lindenhof front building door"
│    (sml-32265bcdf9fd)
│    ├─ 1st floor, door on the LEFT  · Studio 11 (unt-04d1cfc2733a) · studio 31 m² · 1 room + shower room · street view
│    │     smart lock "Lindenhof 11" (sml-a8eb8ee4c426, battery 9 % at 10:00 → 5 % at 18:30)
│    └─ 2nd floor, door on the RIGHT · Balcony 21 (unt-6afae923ccc8) · 54 m² · bedroom, living room, kitchen,
│          bathroom · 1 balcony · smart lock "Lindenhof 21" (sml-8a4cbabb6d8b, 64 %)
│
├─ COURTYARD (green, trees, bike room with the backup key box, bins)
│
└─ BACK BUILDING (Hinterhaus, building 7202) · 4 storeys, no lift, each flat has its own gas boiler
     · back building door pin pad "Lindenhof back building door" (sml-7d15f3398ab7)
     ├─ ground floor, door straight ahead · Garden Flat 02 (unt-f781c5368a2e) · 72 m² · 2 bedrooms, living room,
     │     kitchen, bathroom · Vaillant ecoTEC plus boiler · smart lock "Lindenhof 02" (sml-f0c86cef95ce, 81 %)
     └─ 3rd floor (top), no lift · Loft 31 (unt-a80ad179fd0b) · 58 m² · bedroom, gallery under the roof,
           living room with kitchen, bathroom with the Vaillant ecoTEC gas boiler (built 2009, fault F.28)
           · smart lock "Lindenhof 31" (sml-988bfcce9a22, 47 %)
```

Other floors and flats exist in a real building but are not Arbio's: render them as neutral, unlabelled volumes.

The same data model covers the other properties (Kanalblick in Berlin; Hofgarten Residenz and Stadtbahnbogen in
Vienna). Build Lindenhof first, but make the twin **data-driven** (one JSON per property) so others can be added
without code changes.

## The story the twin must tell (Saturday 28 Nov 2026, from 10:00)

| Flat                    | Guest                  | State                                            | What the twin shows                                                                                             |
| ----------------------- | ---------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Loft 31 (back, 3rd)     | Anna, partner, son 2 y | **red: needs a human**                           | boiler fault F.28 again (same flat failed 10–14 Nov), 15 °C inside; technician 16:00; "part on Monday" at 16:45 |
| Balcony 21 (front, 2nd) | Sarah                  | **amber: waiting**                               | cold shower: the building's central heating is under maintenance (email of 20 Nov nobody passed on)             |
| Studio 11 (front, 1st)  | Daniel, arrives 23:40  | amber at 10:00 → **green PREVENTED** after 15:00 | lock battery 9 %, batteries swapped by the cleaner at 15:00, before the 18:30 alarm                             |
| Front building          | (all guests in it)     | **building case, amber outline**                 | central heating maintenance affects every front-building flat; Studio 11 and Balcony 21 are linked              |
| Garden Flat 02          | (no case)              | neutral                                          |                                                                                                                 |

Colour meanings (never use colour for anything else): violet `#6D3FC0` = Poppy (AI) acted/proposes, red `#E5484D` =
needs a human, amber `#E69A0E` = waiting, blue `#2F6FED` = a team is working, green `#18A058` = done/prevented,
lime `#DDF299` = what the guest sees.

## What to build

### 1. Render quality: "architect's maquette at golden hour", not a game

- Clay/white-model style: matte off-white walls (`#F2F0EA`), slightly darker roofs and slabs, thin dark window
  frames, frosted glass. The state colours are the only saturated colours: flats glow from inside (emissive
  window panes + a soft inner point light in the state colour), never painted walls.
- Physically based lighting: ACES filmic tone mapping, sRGB output, an environment map (soft studio/city HDRI or
  `RoomEnvironment`), one warm directional sun with soft shadows (PCF soft / VSM, 2048 map), hemisphere fill.
- Ambient occlusion (SSAO/N8AO) and a subtle contact-shadow ground plane; a very light depth fog to the
  background. Optional thin outline pass on the selected volume. Antialiasing (MSAA or SMAA).
- Details that sell it: Altbau facade rhythm (tall windows, cornices between floors, a pitched or mansard roof on the
  front building), courtyard with a few low-poly trees, cobbles, bike shelter, bins, the gate in a wall to the street.
  All procedural (boxes, extrusions, instancing); no external models required. Optional: one small GLB for trees.
- **Day / night follows the replay clock**: sun angle and colour from the scene time (10:00 bright, 16:45 low warm
  sun, 23:40 night with warm lit windows and a street lamp). Smooth transition when scrubbing.
- Dark stage theme and light product theme: background, fog and ground follow the CSS tokens.

### 2. Navigation: from city block to a single room

Four zoom levels with smooth camera flights (ease-out, ~800 ms; instant under `prefers-reduced-motion`):

1. **Property**: whole block from a 3/4 aerial angle, slow idle orbit (stops on interaction). Hotspots on flats
   with cases, on the gate and building doors (lock status), and on the building-case outline.
2. **Building**: front or back building isolated (the other fades to 15 % ghost). **Cutaway / exploded view**: the
   roof lifts and floors separate vertically (like FORMA's Exploded view) so every Arbio flat is visible; neutral
   flats stay as plain slabs.
3. **Flat**: the selected flat's ceiling is removed; walls at 1/2 height; the **room layout from the data** (e.g. Loft
   31: bedroom, gallery under the roof, living room with kitchen, bathroom) as labelled floor zones with simple
   furniture blocks (bed, sofa, kitchen counter). **Equipment hotspots** where they matter: the boiler in Loft 31's
   bathroom (red, "F.28 · repeat"), radiators (cold blue when the heating is out), the smart lock on the flat door
   (battery %), the second electric heater (delivered 12:18).
4. **Detail**: clicking an equipment hotspot opens the evidence side panel (the case's facts, the 14 Nov repair note,
   the lock telemetry, the email), not a new camera move.

Controls: orbit/pan/zoom with limits (no going under the ground, no clipping into walls); click a flat or hotspot to
fly to it; **breadcrumb** `Lindenhof › Back building › Loft 31 › Bathroom` to go back up; Esc = up one level;
arrow keys cycle flats; "Reset view" button; a mini compass/axis gizmo. A floor slider (0–4) on the building level.

### 3. Hotspots and labels (accessible)

Like FORMA: hotspots are real DOM `<button>`s positioned from projected 3D anchors every frame, not canvas
sprites. Each shows a small numbered dot in the state colour (red ones pulse; nothing else animates in a loop), a
label on hover/focus ("Loft 31 · Anna · heating out · P1"), `aria-pressed`, a full `aria-label`, keyboard focus
order by floor. Labels never overlap (hide lower-priority labels when crowded). Flats that are neutral get no hotspot.

### 4. Live state binding

- Geometry/layout: `twin/lindenhof.json` (hand-authored from the data above: buildings, floors, flat positions, room
  zones, equipment anchors, lock anchors, ids).
- State: from the case brain (`http://localhost:8000`): `GET /api/cases` (map `unit_id` / `building_id` / `scope`
  / `status` / `pending` to colours; `scope: "building"` draws the amber outline around the whole front building),
  `GET /api/events` and `GET /api/stream` (SSE) for live changes (`detector.fired`, `lock.battery`, `job.created`,
  `scope.widened`, `case.resolved`). When an event arrives, the affected flat flashes once and the camera does
  **not** move unless the user is idle on the stage.
- Replay: the stage's scrubber sets a scene time; the twin renders the state as of that time (fold events up to
  that time, or use `GET /api/cases/{id}/evolution`). PREVENTED: when a `lock.battery` / detector risk had a job
  completed before the risk time, show a green check badge and a short "PREVENTED" stamp animation on Studio 11.
- Clicking a flat emits `poppy:select-case` (`{caseId, unitId}`) so the case thread / drawer next to the twin
  follows. The twin also listens for `poppy:focus-unit` to fly to a flat when the thread is clicked.
- Never show access codes, phone numbers or e-mails. Lock hotspots show battery % and online state only.

### 5. Fallbacks and performance

- No WebGL or `prefers-reduced-motion`: a clean 2D isometric SVG schematic with the same hotspots and colours
  (it doubles as the print/screenshot version).
- 60 fps on a 2022 laptop at 1440 px; render on demand (only when the camera moves, state changes, or the sun
  animates); pause when the tab is hidden; device pixel ratio capped at 1.75; shadows off below 700 px width;
  total twin assets < 2 MB; first frame < 1.5 s.
- Lazy-load the 3D bundle; show a skeleton "Preparing the building…" (≤ 300 ms before text).

## Stack

- Stack B (Vite + React + TS): `three` + `@react-three/fiber` + `@react-three/drei` (`Environment`,
  `ContactShadows`, `CameraControls`, `Html` or projected DOM buttons, `Bvh`) + `@react-three/postprocessing`
  (N8AO or SSAO, SMAA, optional Outline). Camera flights with `CameraControls.setLookAt(..., true)`.
- Stack A (plain HTML): vanilla `three` from a pinned CDN version with `OrbitControls`, `RoomEnvironment`,
  `EffectComposer` + `SSAOPass`/`OutputPass`, following FORMA's `rack-viewer.tsx` structure.
- Put the twin in its own module/component (`BuildingTwin`) with props `{ property, cases, sceneTime, theme,
  selectedUnitId, onSelect }` so the stage and the Buildings page share it.

## Done when

- [ ] At scene time 16:45 the render shows: Loft 31 (back building, top) glowing red with a pulsing hotspot; Balcony 21
      (front, 2nd) amber; the front building outlined amber with the label "Building case · central heating
      maintenance"; Studio 11 green with PREVENTED; warm low sun; no overlapping labels.
- [ ] Property → building (exploded) → Loft 31 → bathroom boiler hotspot → evidence panel, and back via
      breadcrumb and Esc, all by mouse **and** keyboard.
- [ ] Scrubbing 10:00 → 23:40 changes light (day → night) and flat states smoothly; Studio 11 turns green after 15:00.
- [ ] A new SSE event updates the right flat within 1 s without a camera jump.
- [ ] 2D fallback works with WebGL disabled; reduced motion removes flights and pulses.
- [ ] Looks right in the dark stage theme and the light product theme; screenshots at 1440 × 900 attached to the PR.
- [ ] No invented flats, guests or numbers: everything comes from `twin/lindenhof.json` (which only restates the
      data above) or the API.

Start by writing `twin/lindenhof.json` and a 2D schematic from it (30 min), then the 3D massing (property level),
then lighting and post-processing, then navigation levels, then live binding and replay. Show me screenshots after
the massing and after lighting before going further.
