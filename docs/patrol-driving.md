# Patrol driving (#61)

What an officer's patrol car does on the road that a truck does not, and how the traffic around it reacts. Who may
ask (an officer on duty, in a department vehicle, driving, lights on) is the authority's to decide and is described in
[multiplayer.md](multiplayer.md#patrol-controls); this page is the road mechanics behind it: `src/sim/patrol-rules.ts`
(the manoeuvres), `src/traffic.ts` (yielding, and a car travelling against the traffic) and `Driver` in
`src/sim/sim.ts` (handling and upkeep). Everything runs on the authority; a client runs the same code as its
prediction.

## Handling

The patrol car is quicker, faster and shorter-stopping than any truck and is never loaded. A truck is unchanged:
`calculateHandling` still gives its limits from cab, engine and payload, and its trailers still follow the load.

| | patrol car | standard truck, empty | same truck, 2 trailers loaded |
| --- | --- | --- | --- |
| cruise at speed setting 3 | 269 | 215 | 215 |
| acceleration `aMax` | 135 | 90 | 39.7 |
| service braking `bComf` | 210 | 150 | 88.7 |
| hardest braking `maxBrake` | 520 | 380 | 224.7 |
| 0 to 200 | 1.58 s | 2.86 s | 6.50 s |
| full stop from cruise | 0.72 s, 97 units (from 269) | 0.82 s, 87 units (from 215) | 1.38 s, 148 units |
| one lane change at 200 | 0.70 s | 0.70 s | 0.70 s |

Lane changes are the lane model's (75 units a second sideways) and are the same for both. An officer on duty is not
warned or stopped for speed. The car collides, queues and is held up like any ship.

## Traffic gives way

AI ships clear the way for a patrol car with its emergency lights on that is coming up behind them in their lane
(`Traffic.priorityBehind`, `giveWay`):

- they react within `YIELD.range` (420) of the car plus `YIELD.lead` (1.4 s) of its speed; with the siren on,
  `YIELD.sirenRange` (760);
- a ship signals and moves one lane over: towards its own exit if it is about to take one, otherwise outwards, then
  inwards. It moves at once into a safe gap; with no gap but nobody alongside, it signals and waits for one;
- with ships alongside on both sides (or the lanes beside it closed) it **holds**: keeps its lane and its speed. It
  never brakes for the car, never takes the emergency lane or the shoulder, and never moves into the car's path;
- the moment the car has passed, drops back or switches its lights off, the ship is an ordinary ship again: an
  unstarted move is dropped, and nothing of the yield remains. Ships do not move back in front of the car
  (discretionary lane changes are checked against it).

Other players are never moved: only AI traffic yields.

## Manoeuvres

Every manoeuvre is an ordinary lane change onto a reserved strip, or the car standing still and turning round where it
stands. `check` changes nothing and returns the reason for a refusal; `apply` makes the move through the lane model.

| manoeuvre | allowed when | refused, for example |
| --- | --- | --- |
| `shoulder` | in the outside running lane, a hard shoulder is there, clear alongside, no slip road or end of the shoulder within 700 ahead | `move to the outside lane first`, `the shoulder is not clear`, `junction ahead: the shoulder ends` |
| `emergency` | the same from the inside lane onto a super-spaceway's emergency lane | `no emergency lane on this road`, `the emergency lane ends ahead` |
| `contraflow` | standing (12 or slower) on a reserved strip, the opposite carriageway alongside on the same deck, no junction or section end within 700 on either, nothing coming along the strip (300 plus 3 s of its speed) | `take the shoulder or the emergency lane first`, `stop first`, `too close to a junction`, `the strip is not clear behind you` |
| `uturn` | standing on the median-side strip (the emergency lane; the inside lane on a road without one), the same road conditions as contraflow, and nothing coming in the strip it turns into | `take the emergency lane first`, `stop first`, `the other carriageway is not clear` |
| `rejoin` | from a strip: a gap in the running lane beside it. From contraflow: standing; the car turns back to face the traffic on its strip first | `no gap to rejoin yet`, `stop first` |

On a reserved strip the car carries `Veh.emergency` (flag 16 on the wire, as for responders), which is what admits it
there. While the lights are on and the strip carries on it stays there, driving past lay-bys. It heads back into the
running lane by itself when the lights go off or within `rejoinAhead` (450) of a slip road or the strip's end, and
waits `holdShort` (40) short of that point if there is no gap. Back in the running lanes the flag clears.

**Against the traffic** the car moves along the strip only, at no more than `contraSpeed` (90), and not at all with
its lights off. It stops for anything on the strip, short of slip roads and of the ends of the section. A ship on the
strip coming the other way brakes for it; if they still meet, both are stopped and the officer is at fault. Ships do
not pull onto the strip in front of it.

**How it is represented.** A car travelling against the traffic is indexed on the opposite carriageway's section, at
its true place on the ground, with a lane position far beyond that carriageway's median-side edge (`isAcross`). It so
always moves forward along its section, and odometer, snapshots and prediction need nothing new. The traffic model
finds which carriageway it is physically on each step (`Veh.across`) and uses that for everything that meets it. The
turn itself is recorded as a section join (`prevSeg`), so the authority's odometer runs on and no `epoch` is spent.
The car turns within its own length: its nose ends where its tail was, so it takes up exactly the ground it already
stood on and swings into nothing. A car standing nose to nose with a ship, or queued behind one, can always turn
round without touching it. On every page the car stays where it stood and only its heading changes. A client takes such a turn from the authority
at once (`NetClient.reconcile`), without counting a correction.

Normal vehicles keep regular routing: `Seg.admits` is unchanged, and only `Veh.emergency` (responders, and a patrol
car on a manoeuvre) opens a reserved strip.

The clear-distance checks (a ship coming along the strip, or in the lane a U-turn ends in) read the section the car
is on and the one before it, over the join.

## Against the traffic: stations, disconnects and restarts

- The car never docks or leaves a station while against the traffic: the section it is indexed on is not the road it
  is on. It holds `CONTRA_HOLD` (60) short of the start of its own section and can `rejoin` from there.
- A returning driver's car (`Authority.release`) is checked against the space it really takes up on its own
  carriageway. If a ship now stands there it is put back along its strip, the way it came, to the first place with
  `Authority.ROOM` (20) to spare, which counts as an outright move (`epoch`).
- A checkpoint keeps the car as standing on its own carriageway, turned within its length, on the strip it is on
  (`Authority.placeOf`). After a restart it is there, facing the traffic; its lights are off, so it then moves into the
  running lane beside it by itself.

## Lights and siren on the road

`roofLamp` (`src/sim/patrol.ts`) decides the roof lamp every page draws: an officer's patrol car shows the red and
blue lamp only while the authority has its emergency lights on, brighter with the siren; patrol AI ships and the amber
lamp of tow trucks and responders are as before. An officer's car has two lamps side by side on the roof, red and
blue, flashing in turn, each throwing its colour onto the road on its own side (`PATROL_LAMP`: lamp radius 4.2, glow
48, 76 with the siren), so the lights are plain to see at driving zoom. The lamps switch `PATROL_LAMP_SWITCH_HZ` (5)
times a second in both modes, so each colour flashes 2.5 times a second, under the three a second limit for
photosensitive players (WCAG 2.3.1, `MAX_FLASH_HZ`); the siren shows as the wider, brighter glow, not a faster flash. `sirenLevel` gives how loud patrol sirens are for a driver: full in
the officer's own car, falling to nothing at `SIREN_EARSHOT` (1600) for other officers' cars. `Sfx.patrolSiren` holds
the two-tone siren at that level each frame; it is silent when paused, muted, out of drive mode or once the siren is off.

## Tuning

`PATROL_CAR` in `src/sim/patrol.ts`: `speed` 1.25, `aMax` 135, `bComf` 210, `maxBrake` 520, `junctionClear` 700,
`rejoinAhead` 450, `holdShort` 40, `standstill` 12, `contraSpeed` 90, `clearBase` 300, `clearTime` 3.
`YIELD` in `src/traffic.ts`: `range` 420, `sirenRange` 760, `lead` 1.4, `alongside` 60. `CONTRA_HOLD` 60.

## Tests

`src/sim/patrol-moves.test.ts` (handling beside a truck; yielding on a three-lane road and through a ten-lane queue,
boxed in, lights off; each manoeuvre allowed and refused), `src/multiplayer/patrol-road.test.ts` (two clients and the
authority through one drive: lights, yielding, blocked shoulder, junction, contraflow, U-turn, collision, normal
running), `src/multiplayer/patrol-edge.test.ts` (QA's: disconnect, restart, section start, two patrol cars, a 250 ms link) and `src/multiplayer/patrol.test.ts` (who may ask). With `PATROL_EVIDENCE=<dir>` the first two write their
measurements there.
