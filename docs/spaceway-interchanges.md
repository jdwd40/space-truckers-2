# Super-spaceway interchanges and shortcuts (#52)

M1 (Terra Nova ↔ Jove Gasport) and M2 (Kestrel Station ↔ Vesta Colony) carry the super-spaceway cross-section of
[ADR 0003](adr/0003-super-spaceway-cross-section.md): ten running lanes each way, an emergency lane by the median and a
hard shoulder outside. They cross at the central interchange, which is now a four-level stack. The layout choice is in
[ADR 0004](adr/0004-central-stack-interchange.md). Terms are in [GLOSSARY.md](../GLOSSARY.md).

Everything here is measured from the built network (`new Network()`), not from the drawings. `src/interchange.test.ts`
repeats every check below; the drive evidence is deterministic per seed.

## Cross-section along the trunk

Each carriageway is three sections: a nine-lane station approach, the ten-lane trunk through the interchange, and a
nine-lane approach to the far station. One lane is gained on the outer side entering the trunk and dropped again leaving it
(`TAPER` 600 m painted taper, `drop`/`gain` markings). The emergency lane and shoulder run the whole length.

| Carriageway | Approach | Trunk | Approach | Total |
| --- | --- | --- | --- | --- |
| M1 East | 9 lanes, 8.8 km | 10 lanes, 11.9 km | 9 lanes, 10.2 km | 30.9 km |
| M1 West | 9 lanes, 9.6 km | 10 lanes, 10.8 km | 9 lanes, 10.5 km | 30.9 km |
| M2 South | 9 lanes, 8.9 km | 10 lanes, 12.2 km | 9 lanes, 10.0 km | 31.2 km |
| M2 North | 9 lanes, 9.7 km | 10 lanes, 10.9 km | 9 lanes, 10.4 km | 31.0 km |

Posted limits are unchanged: 5 (345) on the open road, 4 (280) within 4.3 km of the crossing, 3 (215) in the station zones
and on every slip road's exit lane. Right-turn slips are posted 3, flyovers 4.

## The central stack

Every connection leaves and rejoins on the outer (shoulder) side, so nothing crosses the emergency lane or the median.
Distances are along the host carriageway from the crossing point (`STACK_*` in `src/network.ts`).

| Connection | Exit | Exit lane | Merge onto the crossing road | Deck | Limit |
| --- | --- | --- | --- | --- | --- |
| Bypass (Meridian on M1, Zenith on M2) | −3.6 km | 900 m | returns to the same carriageway at +3.7 km | 0 | 4 |
| Left turn (flyover) | −2.3 km | 1.1 km | +2.3 km | 2 (E→N, W→S) or 3 (N→W, S→E) | 4 |
| Right turn | −1.1 km | 1.1 km | +1.1 km | 1 | 3 |

So on each approach the order is bypass, then the left-turn flyover, then the right turn: the first exit is the one that
avoids the interchange, the last is the tight one. The exit lanes and merge lanes are at least 60 m apart (`validate()`
reports no overlaps and no exit lane crossing a section taper).

Turn connections, with the deck each ramp runs on where it crosses the others:

| From | Right turn (deck 1) | Left turn |
| --- | --- | --- |
| M1 East (from Terra Nova) | Vesta Colony via M2 South | Kestrel Station via M2 North, deck 2 |
| M1 West (from Jove Gasport) | Kestrel Station via M2 North | Vesta Colony via M2 South, deck 2 |
| M2 South (from Kestrel Station) | Terra Nova via M1 West | Jove Gasport via M1 East, deck 3 |
| M2 North (from Vesta Colony) | Jove Gasport via M1 East | Terra Nova via M1 West, deck 3 |

Ramp geometry: right turns have a minimum radius of about 344 m (comfortable at the posted 215); flyovers are about 4.5 km
long with a minimum radius near 1.4 km. No two ramps on the same deck come within a carriageway width of each other.

### Signs

Two advance gantries stand 4.5 km and 2.5 km before the first turn exit (`SPACEWAY_SIGN_ADVANCE`). Each has three
panels: left panel, the second exit ("2nd exit right"); centre, the road ahead ("Straight on"); right panel, the first turn
exit ("Exit right") with the distance. The bypass has its own pair of gantries 1.7 km and 700 m before its exit
("Avoid central interchange"). A side sign stands 50 m past each exit; the one at the flyover names the right turn as the
next exit.

## Turn-backs, services, lay-bys and HQ

Each carriageway keeps two turn-back loops, moved clear of the stack: one in the first approach section and one in the
last. Positions along the carriageway: M1 East 4.4 and 22.0 km, M1 West 7.4 and 23.3 km, M2 South 4.4 and 22.2 km,
M2 North 8.0 and 23.7 km. The loops' handles scale with the width of the road so the U-turn still clears both shoulders.

Fuel and services stay where they were (Nebula Services and Orion Rest on M1, Comet, Rocky, Crater and Halo Fuel on M2);
each has its 1 km gantry, an exit lane and a merge lane. Lay-bys are signed 500 m ahead on every carriageway. Highway
Patrol HQ is reached from Kestrel Link as before: M2 North to Kestrel Station, then the link; routing to the HQ did not
change.

## Route costs and alternatives

`compareRoutes` on the built network, fastest route then the fastest that avoids its main road (legal time, no traffic):

| Pair | Fastest | Alternative |
| --- | --- | --- |
| Terra Nova → Jove Gasport | M1, 107 s, 30.6 km, 1 camera | Cinder Road, Slag Highway, Ore Road through Ember Refinery and Vesta Colony, 212 s |
| Kestrel Station → Vesta Colony | M2, 107 s, 30.9 km, 1 camera | Frost Line, Ice Road, Ore Road through Glacier Outpost and Jove Gasport, 213 s |
| Terra Nova → Kestrel Station | M1 then the E→N flyover onto M2, 111 s, 30.5 km, no camera | Aurora Way and Harbor Run through Harbor Prime, 128 s |
| Terra Nova → Vesta Colony | M1 then the E→S right turn onto M2, 105 s, 29.8 km | Cinder Road, Slag Highway through Ember Refinery, 110 s |
| Jove Gasport → Vesta Colony | Ore Road, 74 s, 22.9 km, no camera | M1 then M2 via the stack, 102 s |
| Harbor Prime → Glacier Outpost | Polar Express, 107 s, 33.9 km, 2 cameras | Harbor Run and Frost Line through Kestrel Station, 128 s |

The narrower roads keep their point: Ore Road beats the spaceways between Jove and Vesta by half a minute, the Harbor–Glacier
choice between Polar Express and Harbor Run is unchanged, and the Ember and Glacier shortcuts are within a few seconds of the
stack for the diagonal pairs. All 56 ordered station pairs are reachable. The camera on each spaceway sits in the last
section (M1 East at 19.3 km, signed "Speed check" 800 m before), so a stack turn made before it crosses no camera.

A blocked approach reroutes: with the E→N flyover itself coned off, `route(..., avoidTraffic)` from 7 km before its exit
still reaches Kestrel Station without that ramp, at under 2.5 times the direct cost, by way of the bypass and a turn-back,
a dock pass-through or the right turn to Vesta Colony, whichever is quicker.

## Drive evidence

All in `src/interchange.test.ts`, headless, with the sim's random incidents and traffic stops disabled so the runs stay
deterministic (`Sim.inc.spawnT = stopT = Infinity`), ordinary seeded traffic left on.

- **Through drives, both directions** (seed 5): a loaded Road train driven by the bot from each station approach, through
  the gain, the ten-lane trunk, the drop and the dock at the far station. Checks: top speed above 95 % of 345, both 9 and
  10 running lanes used, no AI ship on the emergency lane or outside its lanes, nobody left in a dropped lane past its taper,
  and the rig never beyond the edges.
- **Eight turns** (seed 9): a loaded Road train from 5 km before each of the eight turn exits, three lanes in from the
  outer edge, takes the slip road and carries on past the merge on the crossing road.
- **Far-lane approach** (seeds 1 to 3, five flyovers and right turns): the Road train joins the median lane 4 km before the
  first gantry, so ordinary traffic has built up around it, then changes one lane at a time towards the exit from the first
  gantry on, waiting for each change to settle and never while one is pending. Measured across 40 runs (8 turns × 5 seeds,
  Road train and Small load): every run took its exit; the rig reached the outer lane between 1.8 km and 4.3 km before the
  exit, typically about 4.1 km; not one lane change was refused for lack of a gap. The test requires the outer lane at least
  200 m before the exit lane opens. No geometry change was needed after these runs; the figure that moved was the AI
  lookahead below.
- **Emergency access** (seed 4): a responder runs the emergency lane of each trunk through both section joins past a wall
  of stopped ships in all ten lanes and a breakdown on the shoulder.
- **Breakdown** from lane 0 to the shoulder on the ten-lane trunk, then a responder past it.
- **Determinism**: two networks built from the same code have the same sections, exits and merges.

The bot the tests drive with (`src/sim/bot.ts`) now pre-positions for the sat-nav's exit: from twice the AI per-lane
distance out it changes towards the exit side one lane at a time, arms the exit lane 1.1 km out, and leaves a coned-off lane
when the HUD would tell a player to.

## Tuning values

| Value | Where | Setting | Note |
| --- | --- | --- | --- |
| `SPACEWAY_APPROACH_LANES` | `src/network.ts` | 9 | station approach sections; the trunk carries `SPACEWAY_LANES` (10), one-lane drop at the join |
| `STACK_RIGHT` / `STACK_LEFT` / `STACK_BYPASS` / `STACK_RETURN` | `src/network.ts` | 1100 / 2300 / 3600 / 3700 | distances from the crossing to each exit and merge |
| `SPACEWAY_EXIT_LANE` | `src/network.ts` | 1100 | exit lane length at the stack's turn exits |
| `SPACEWAY_SIGN_ADVANCE` | `src/network.ts` | 4500, 2500 | advance gantries before the first turn exit |
| `EXIT_LANE_TIME` | `src/traffic.ts` | 3 s | AI exit lookahead: per lane still to cross, at current speed, never under 500 m a lane or 2.8 km in all. 2.4 s left ships missing exits from the far lanes of a ten-lane road under traffic |
| Turn-back positions | `src/network.ts` | see above | moved out of the 4.7 km before and 4.3 km after the crossing that the stack occupies |

Not checked by eye: the flyover drawing (`level` 1 to 3) uses the existing flyover renderer; the gantry panels are the
existing three-panel gantries. Rendering is UI's.
