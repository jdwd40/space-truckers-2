# AI hauliers

A fixed fleet of AI trucks keeps the colonies supplied when drivers do not ([#59](https://github.com/jdwd40/space-truckers-2/issues/59)). They haul real freight: the same stock, contracts and accounting as a driver's ([freight.md](freight.md)), over the same roads. The code is `src/hauliers.ts`, a `WorldSystem` named `hauliers`, checkpointed with the colonies and the market.

Ambient trucks are not hauliers. They are scenery, may be recycled out of sight, and never touch stock.

## What they carry

Every six seconds of world time (a beat), idle hauliers are matched to colonies:

1. A colony calls for a load of something it uses when what it has, what is on the road to it and what is promised to it come to 15 % or more below its target. The furthest below goes first.
2. The load comes from the nearest depot that makes the goods and can spare them, by the nearest idle haulier. A suitable open offer to that colony is taken first; otherwise the haulier asks the market for one (`Freight.commission`).
3. The haulier drives empty to the depot if it is not there, loads for 20 s, drives to the colony, unloads for 20 s, and is free for the next job from there.

Drivers come first:

- hauliers stop at a colony's **target**; drivers may fill it to **capacity**, and what they bring is a trip no haulier makes;
- a haulier never takes a starter load, and leaves the depot 12 units above its target for the two starter loads kept on its board;
- the first 15 % of a shortage, and the higher pay it brings, is left to drivers.

A haulier's contract has a price like any other, but no account: nothing it does produces an outcome, so nothing reaches the ledger or the contracts table.

## A trip, seen and unseen

| | On the road | Kept |
| --- | --- | --- |
| When | the world is running at full rate | the world is quiet, or has just been restored |
| What | a real ship, pinned `freight` so traffic never recycles it; routed round closures, held up by queues, coarsely simulated when no driver is near | the place it had reached, and the milliseconds it has run since along its legal route at 0.7 of the posted limits |

Going quiet turns ships into kept trips. Waking puts each ship back on the road at the point it has reached, before ambient traffic is drawn around it. If there is no clear place, the trip runs on as a kept one until there is. A checkpoint always holds the kept form.

`Authority.quietStep` moves the world one beat at a time, so consumption, deliveries and new claims happen in the same order however long the step is: one long gap and many short ones give the same trips and stocks.

A route that turns round through a station takes the ship into that dock and out of the other side after 20 s, as the same trip.

## When a trip fails

- A ship lost from the road anywhere but a dock: the contract fails as `lost`, and a load aboard is written off.
- A contract past twice its deadline fails as `timeout`, as a driver's does. The ship drives on empty to where it was going.
- A kept haulier whose place or station no longer exists starts again at its base, and its contract is closed like any other that nobody holds.

A crash between checkpoints rewinds hauliers, market and stocks together, by up to one checkpoint interval.

## Tuning values

`HAUL` in `src/hauliers.ts`: 8 hauliers, 6 s beats, 20 s at a dock, kept pace 0.7, call at 15 % below target.

## Evidence

`npm run mp:hauliers` runs a seeded world through quiet hours and live minutes, with or without scripted drivers, and checks the books on every beat (`src/multiplayer/haulaudit.ts`): reserved, claimed and incoming stock against the open contracts, and the world's unit balance against write-offs. It lists shortages, failed contracts, stuck trips and out-of-range pay as failures.

Recorded with seed 11:

| Run | Loads | Shortages | Failed loads | Unit balance |
| --- | --- | --- | --- | --- |
| No hauliers, no drivers, 72 quiet hours | 0 | all 16 needs, from 12.5 to 25 hours in, and none recovers | 0 | exact |
| 8 hauliers, no drivers, 3 × (24 quiet hours + 30 live minutes) | 532 AI (6150 units, 7.2 an hour) | none | 0 | exact |
| 8 hauliers, 4 drivers, 12 quiet hours + 20 live minutes | 57 AI, 35 by drivers | none; no board without a load to take in 39 opened | 0 | exact |

In live traffic a trip ran at 0.62 to 0.81 of the posted limits, median 0.73 (17 trips), which is where the kept pace comes from. With no drivers about 0.4 hauliers are on the road at a time, so meeting one is uncommon at today's production rates. Quiet steps cost about 40 ms of processor time per world hour on a busy machine, the checks included.

## Tests

- `src/multiplayer/hauliers.test.ts`: choosing loads, starter loads left alone over 48 hours, a trip from dock to dock in traffic, a reroute round a closed road, lost and late loads, the last units against a driver both ways, long and short quiet steps, and a named trip through quiet, restart and arrival.
- `server/test/hauliers.test.ts`: the same trip through the real database, the server lost in transit and again after arrival, with no contract row, settlement or change in funds.
