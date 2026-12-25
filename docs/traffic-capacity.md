# Shared traffic capacity (#53)

How the roads are kept busy for every driver at once, how much of it each client is told about, and what that costs.
Tracker #44, Phase 3 (super-spaceways). Builds on the shared world of #48 and the stack interchange of #52. Decision
record: [ADR 0005](adr/0005-shared-traffic-population-and-interest.md).

## Population: neighbourhoods and road classes

Traffic used to be kept alive around *the* camera: a fixed count of ships (108) within the view plus 1.9 km, topped up
from a pool per player. With two players that gave two fills on top of each other where they met, the same count on a
two-lane road as on a ten-lane one, and ships that appeared 250 beyond the view only to be recycled 250 further on.

Now the simulation (`src/traffic.ts`) keeps **neighbourhoods**: one per driver's view, merged into one circle when two
drivers' populated areas overlap (`Traffic.regions()`). Each neighbourhood wants what its roads should hold:

> for every motorway carriageway running through it: `laneDensity[class] × running lanes × kilometres inside`,
> weighted by the hub/quiet factor (`busyAt`) and the road's own `density`, capped at `regionMax`.

`Traffic.regionPlan(region)` computes that and counts what is there (every ship on those stretches, local or
background). `spawnIn` tops it up on the section furthest below its share, at a spot out of every driver's sight
(view radius + 300), clear of merge lanes and signals, and mostly upstream of the neighbourhood's centre, so the ship
drives through it instead of straight out of it. A ship put beside an exit lane whose route needs that exit at once is
refused: ships appear in running lanes, never in the emergency lane, the shoulder or a slip road. The initial fill
(`populate`) uses the same plan, in view included.

| Road class | Rule | Density (ships per lane-km) |
| --- | --- | --- |
| `spaceway` | motorway carriageway with ≥ 8 running lanes (`SPACEWAY_CLASS_LANES`) | 1.15 |
| `motorway` | any other motorway carriageway | 1.6 |
| `trucky` | designated haulage road (`seg.trucky`) | 1.1 |
| `avenue` | colony avenue | 2.0 (avenues are not neighbourhood-filled; the figure is for the background rate) |

Recycling: a local ship is removed once it is beyond `view radius + 2600` of every driver, or beyond the populated
radius (`view radius + interestMargin`) and driving away. Never a **durable** ship (below).

Two drivers in sight of each other therefore share one population at the roads' density; two far apart each get a
neighbourhood, within `maxLocals` overall and `maxVehicles` in all.

## Identity: durable ships

`Veh.durable` names why a ship keeps its identity however far from every driver it is: `'incident'`, `'case'`,
`'freight'` or `'mission'`. `Traffic.pin(v, why)` / `unpin(v)` set it; `Traffic.durableOf(v)` also reports an
incident's casualties and crews and a patrol case (the stopped ship and its patrol car) without a pin. A durable ship
is never recycled for distance: it is simulated coarsely when far (every fourth step) and leaves the world only by
arriving where it was going. The authority sends a durable ship within the outer interest radius in every snapshot.

Freight and dispatch (future issues) are expected to `pin` the vehicles they hand out and `unpin` them when the job
is done. Nothing here creates such jobs.

`Incidents.pileUp(seg, s, lanes)` stages one accident with a wreck in each of `lanes` (for tests and set pieces).

## Replication: interest management

`src/multiplayer/interest.ts` decides what each driver is told about (`selectInterest`), and the authority's
`snapshot()` uses it:

| Setting | Value | Meaning |
| --- | --- | --- |
| `inner` | 2200 | every ship within this of the rig is in every snapshot, nearest first |
| `outer` | 4400 (`LIMITS.aoiRadius`) | ships out to here are sent too, thinned |
| `outerEvery` | 3 | a ship in the ring is in one snapshot in three (by id, so the load spreads) |
| `cap` | 220 (`LIMITS.maxSnapshotVehicles`) | the most ships in one snapshot; cuts the ring, never the inner ships |
| `lingerSnaps` | 6 snapshots | a client keeps a ship it has not heard of for this many snapshots at the announced rate (0.3 s at 20 Hz, 1.2 s at 5 Hz), dead-reckoned |
| `forgetAfter` | 2 snapshots | the authority forgets it has sent a ship's fixed details, so they go again when it returns |

The selection depends only on where things are, never on who else is connected, so two rigs near each other are told
about the same ships between them. Durable ships count as inner wherever they are within `outer`. Incident crews and
casualties within twice the outer radius are added as before.

The client (`NetClient.applyGhosts`) drops a ghost only after `lingerSnaps` snapshots' worth of time without a sample
(`lingerSeconds(welcome.snapshotHz)`), so a thinned ring ship never flickers at any supported `ST_SNAPSHOT_HZ`; a ship
that really left is gone 0.3 s later at 20 Hz. `forgetAfter` is fewer snapshots than `lingerSnaps`, so whenever the client
has dropped a ship the authority has already forgotten telling it about it and sends its fixed details again.

## Ten-lane recovery

With the trunk filled to its class density, `src/spaceway-recovery.test.ts` drives: the lane gain and drop at either
end of the M1 trunk (nobody still for 20 s; ships in the tenth lane merge before the drop and carry on), a three-lane
closure on the ten-lane fixture (flow in every 20 s window, nobody through the cones, nobody still for 25 s), and a
pile-up across lanes 3–6 (police and repair truck reach the scene across the lanes, traffic keeps passing in the open
lanes, nobody waits 60 s, and the queue has drained 45 s after the road is clear).

The scripted driver (`src/sim/bot.ts`) now overtakes a slower ship one lane towards the median when that lane is
freer and drifts back out when the lane outside is clear, as a player does, so the end-to-end M1 drives of #52 still
reach the posted limit through the denser traffic. It also settles in its lane before asking for the next one towards
an exit (a 134 m rig that asks the moment the last change commits sweeps its trailer across three lanes in half a
second), and when a lane change is refused again while it is already easing off it lifts off harder, since one step
down only matches the speed of the ship alongside its trailer.

Three simulation fixes came out of those drives, all in `src/traffic.ts`:

- The lane-change safety check (`safe`) looked only at ships on the rig's own section, so a ship just behind on the
  previous section, alongside a long rig's trailer at a section join, was invisible to it and the trailer swung into
  it. It now looks 400 m over both joins, with the join's lateral shift, as `laneFree` already did.
- A ship stuck at the cones of a multi-lane closure could step into the *other* closed lane (empty beyond the cones,
  so it looked the better gap) and back again for ever. It now only steps towards the open side.
- A ship stuck at the cones for more than 3 s with the lane beside it stopped too (the ships there wait on its
  indicator) now edges in on the smallest of gaps, as a squeezing player does, which breaks the standstill.

The network bot (`src/multiplayer/netbot.ts`) now moves in out of a lane that ends ahead, as the HUD tells a player
to; it had none of that and was snapped onto a tanker at the trunk's lane drop once the tenth lane carried traffic.

## Measurements

`npm run mp:capacity [-- --seconds 60 --seed 11 --out file.json]` (`src/multiplayer/capacity.ts`): seeded scripted
drivers behind 100 ms links, 60 s simulated per arrangement, every tenth message deflated as the WebSocket sends them
(`perMessageDeflate`, threshold 512 B). Figures at this PR's head, seed 11, Node 26, one core, nothing else running:

| Arrangement | ms / tick | share of real time | ships alive (local / coarse) | near 1.6 km | inner | snapshot ships mean / max | kB/s raw | kB/s deflated | largest snapshot |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| one driver, Terra Nova | 1.8 | 9 % | 421 (139 / 261) | 55 | 88 | 84 / 119 | 99.6 | 38.1 | 6.7 kB |
| two in sight of each other, Terra Nova | 1.1 | 6 % | 253 (143 / 99) | 55, 50 | 93, 85 | 86 / 127, 85 / 114 | 106.3, 105.6 | 39.5, 39.3 | 7.1 kB |
| two at opposite ends, Terra Nova and Glacier | 1.5 | 7 % | 333 (222 / 90) | 58, 9 | 95, 25 | 83 / 115, 37 / 89 | 103.9, 64.2 | 38.9, 27.3 | 6.7 kB |

Consistency, two drivers 678 apart: 67 ships within the inner radius of both rigs, 0 missing from either snapshot.

Before this change the same runs gave 12–28 ships within 1.6 km of a rig on the M1 (8 on a cold start), 68–81 kB/s
raw per client, and 2.1 ms per tick with 399 ships alive: the roads were quiet and most ships were far-off background
fill. The ten-lane trunk now carries about one ship per lane-kilometre in each direction, bytes per client rose by a
quarter for three times the ships in view (the thinned ring and the cap bound it), and the cost per tick is no higher
(the eligible-spot spawner replaced rejection sampling, which paid for the denser population). A standing rig at the stack watches four ten-lane carriageways flow through its neighbourhood; the fill
keeps that neighbourhood at 86–100 % of its target at about ten spawns a second, which is the inherent churn of a
flow-through population and the most the spawner is allowed (four attempts per 0.12 s).

## Tuning values

| Value | Where | Setting |
| --- | --- | --- |
| `laneDensity` | `TRAFFIC_CFG` | spaceway 1.15, motorway 1.6, trucky 1.1, avenue 2.0 ships per lane-km |
| `interestMargin` | `TRAFFIC_CFG` | 1900 beyond the view radius is populated |
| `regionMax` | `TRAFFIC_CFG` | 220 locals per neighbourhood |
| `maxVehicles`, `maxLocals` | `TRAFFIC_CFG` | 500, 560 (unchanged); the local reserve is now 45 % of `maxVehicles` solo |
| spawn attempts per 0.12 s | `Traffic.update` | 1, 2 or 4 by how far below target (15 %, 40 %) |
| recycle | `Traffic.move` | beyond view + 2600, or beyond view + `interestMargin` and driving away; never durable |
| `INTEREST` | `src/multiplayer/interest.ts` | inner 2200, outer 4400, every 3rd, cap 220, linger 6 snapshots, forget after 2 |
| bot overtaking | `src/sim/bot.ts` | leader slower than 92 % of the set speed within 2.5 s: one lane in if freer by 100; back out when 4 s + 200 clear |

## Tests

- `src/traffic-capacity.test.ts`: the neighbourhood fill at the stack (every running lane used, nothing in the
  reserved strips, within 75–135 % of target, bounded), one neighbourhood for two drivers in sight of each other and
  one each far apart with no pop-in, a pinned ship and a casualty kept out of view while ordinary traffic is recycled.
- `src/multiplayer/capacity.test.ts`: the interest policy (inner every time, ring by turns, cap, durable, skip), two
  drivers told about the same ships under one identity with none overlapping, the ring thinned without flicker, and a
  driver who reconnects in a queue taking back the same rig and seeing the queue from the welcome alone.
- `src/spaceway-recovery.test.ts`: merges along the trunk, a three-lane closure, a four-lane pile-up (above).
- `src/traffic.test.ts`: the hub top-up test now checks the class-density target (topped up towards it, out of
  sight, and not beyond it).
- Adjusted for the denser roads: `src/interchange.test.ts` starts a rig placed before a section's beginning on the
  section before it (where it can see the traffic around it); `src/sim/parity.test.ts` re-aims the board's first
  contract at Kestrel when the seeded board does not offer that run; `src/sim/two-drivers.test.ts` checks the
  contracts taken at the board rather than the ones held after 60 s (a fast rig now delivers within the minute);
  `src/spaceway.test.ts` measures the distance a directed responder travelled rather than its position on the
  looping fixture road.

No browser run: the repository has no headless browser tooling, and the change is simulation and protocol only.
