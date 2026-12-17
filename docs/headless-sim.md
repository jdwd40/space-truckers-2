# The headless driving simulation (#46)

The driving rules live in `src/sim` and run without a browser: no Phaser, no `window`, no `localStorage`, no audio.
The solo game is one host of that simulation; a Node process is another. `src/sim/headless-deps.test.ts` holds the
module graph to this, and `npm run sim:headless -- <seconds> <seed> <drivers>` runs two scripted drivers in plain Node
and prints what happened.

## Shape

| Piece | Where | What it holds |
| --- | --- | --- |
| `Sim` | `src/sim/sim.ts` | the world: `Network`, `Traffic`, `Incidents`, `Roadworks`, the clock, the seeded `Rng`, the drivers. `step(dt)` advances everything by one fixed step (`STEP`, 50 Hz). |
| `Driver` | `src/sim/sim.ts` | one rig and the rules that drive it: speed and brake settings, lane changes, exits, docking, loading, passengers, fuel and repair stops, police, contracts, the sat-nav. It implements `PlayerCtl` for its own `Veh`. |
| `DriverState` | `src/sim/sim.ts` | the career a driver carries: money, fuel, job, mode, passengers, upgrades. The solo globals `G` satisfy it, so the solo HUD reads the same object the rules write. |
| `SimEvent` | `src/sim/sim.ts` | what a presentation should show or do: toasts, hints, sounds, camera shake, the job board, police, repair quotes, saves, telemetry, docking, departures, rig and route changes. Drained from `Driver.events` after each step. |
| `rules.ts`, `dock.ts`, `rng.ts` | `src/sim` | tuning tables and pure helpers (speeds, haul classes, ranks, upgrades, cargo, the docking edge), and the seeded random source. |
| `bot.ts`, `headless.ts` | `src/sim` | a scripted driver and the Node host. |

`Traffic`, `Incidents` and `Roadworks` draw their randomness from the `Sim`'s `Rng`; the `Network` is built once and
its signal phases and waiting passengers are redrawn from the seed. Drawing randomness (sparks, smoke) stays unseeded on
purpose so that rendering never consumes a simulation draw.

## Per-driver state

What used to be `WorldScene` fields, the global `G` and the single `Traffic.player` is now explicit:

- `Traffic.players[]` and `Traffic.views[]`: every rig the simulation drives, and the places traffic is kept alive
  around. Spawning, level of detail, recycling and the local population run per view. `Traffic.player` and
  `Traffic.view` remain as accessors for the first driver.
- `Veh.ctl`: the controller of a rig (its `Driver`), so each rig follows its own driver's settings.
- `Veh.bumpCool`: the collision cool-down, per rig.
- `Incidents` takes the rig in every hook (`bump(rig, …)`), picks the driver an incident is staged for in turn, and
  dispatches responders and traffic stops relative to the nearest view. `playerIncident(rig)` and
  `playerBreakdown(rig)` take the rig.
- World time is `Sim.clk`; a driver's timers (`after`) run on it and freeze when the host pauses.

## Adapter boundaries

`WorldScene` (`src/world.ts`) is the solo adapter. It owns drawing, the camera, zones, favours, outposts and set
pieces, the escort sprite, telemetry and the HUD bus. It creates the `Sim`, adds the one driver bound to `G`, and
each frame steps the simulation in fixed steps, then applies the drained events (`handle`). Its former rule methods
are thin delegates to the `Driver` so the UI, radio, sector map and route panel keep calling `scene.setSpeed`,
`scene.acceptJob`, `scene.routeComparison` and the rest unchanged.

The headless tests build the same scene around a `Sim` with Phaser stubbed (`src/test-world.ts`), so what the HUD
reads is what the simulation holds. `src/sim/parity.test.ts` runs one seeded input trace through the bare `Sim` and
through the adapter and compares, step by step: position, lane and pending lane change, speed, trailers, the
driver's state, the lanes closed by roadworks and incidents, the traffic around the rig, the incident list and every
event. `src/sim/two-drivers.test.ts` runs two drivers on different roads in one world.

## Presentation-only differences

These are intentional and are not covered by the parity run:

- **The view.** The solo scene keeps traffic alive around the camera (`Driver.followView = false`, the scene sets
  `driver.view` from the camera each frame); a headless driver's view follows its rig. The parity run uses the
  rig-following view on both sides.
- **Frame pacing.** The scene steps the simulation in whole fixed steps with an accumulator, at most two a frame,
  then a partial step; the headless host steps at exactly `STEP`. The rules are the same per step.
- **Favours, outposts, set pieces, zones, the escort sprite and telemetry** stay in the scene and are solo-only.
- **Drawing randomness** is unseeded (see above).
- **The job board's shuffle** now comes from the seed (`Rng.shuffle`) instead of `Phaser.Utils.Array.Shuffle`.
- **Save and load** (`spacetrucker-v1`) stay in `src/state.ts`; the simulation emits a `save` event and the adapter
  writes the profile.

## Tuning values

No gameplay tuning changed. The one behavioural change is that the AI traffic's per-vehicle draws (variant, decision
timer, route refresh, desired speed) now come from the seeded source in the same order as before, so a seeded run is
reproducible.
