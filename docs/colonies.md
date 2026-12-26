# Colony layout

Eight trading colonies, each docked at one station. Station data and road control points are in `src/network.ts`; what each colony exports and needs is in `src/colonies.ts`. Stock rates and limits are in `PROFILES` there, and `src/economy.ts` moves them ([#56](https://github.com/jdwd40/space-truckers-2/issues/56); see [Colony economy](#colony-economy)). Prices are not simulated yet.

| Colony | Station ID | Exports | Needs |
| --- | --- | --- | --- |
| Terra Nova | `terra` | Food | Water, ore |
| Kestrel Station | `kestrel` | Food | Water, gold |
| Jove Gasport | `jove` | Water | Food, gold |
| Vesta Colony | `vesta` | Ore | Water, food |
| Harbor Prime | `harbor` | Food | Ore, gold |
| Glacier Outpost | `glacier` | Water | Food, ore |
| Ember Refinery | `ember` | Ore | Water, gold |
| Aurum | `aurum` | Gold | Food, water |

Ember needs gold rather than the food proposed in the expansion plan, so that it is not an economic copy of Vesta. The cargo names on today's job board are still flavour text and do not follow these commodities.

## Aurum

Aurum sits at (15300, 11000), between Ore Road and Ember Belt, with two three-lane roads:

- **Gilt Road** to Vesta Colony, leaving Vesta to the south-east, between Ore Road and Ember Belt.
- **Bullion Way** to Jove Gasport, entering Jove from the south-east, inside Ember Belt.

Each has fuel in both directions, lay-bys, turn-backs, speed checks and gate signs. Ore Road remains the direct route between Vesta and Jove. `src/colonies.test.ts` checks every ordered route, that the new road centrelines stay over 1000 units from other roads away from the stations, and loaded launches and arrivals at Aurum.

## Colony economy

`src/economy.ts` keeps every colony's stock of the four commodities. It is pure and deterministic, runs as a `WorldSystem` named `colonies` (every full tick and every quiet step, kept in checkpoints) and is read through `Authority.economy`. Unit: one tradable lot. Rates are units per world hour.

**Time.** The economy runs in whole cycles of 36 world seconds (a hundredth of an hour) and carries the remainder, so a rate to one decimal place is a whole number of thousandths of a unit per cycle. Stock is kept in thousandths; the read model shows whole units rounded down. One long interval, many short ones, full ticks and a quiet step give identical books, with or without a restart between them. A cycle makes first (up to capacity), then uses (only what is available), so a store never goes negative or over capacity. Unmet use is totalled (capped, so it cannot overflow), and a shortage ends on the first cycle that meets all demand.

**Stock is held in three places, and room in a fourth.** `available` is the only stock consumed or offered. `reserved` is set aside for an accepted job: still in the store and counted against capacity, never consumed. `incoming` is on the road to the colony: neither usable nor stock until it arrives. `claimed` is room at a colony promised to an accepted job not yet loaded, so two jobs cannot fill the same shortage. `reserve`, `release`, `claim`, `unclaim`, `dispatch` and `arrive` are the accounting the freight market builds on ([#57](https://github.com/jdwd40/space-truckers-2/issues/57), [freight.md](freight.md)); none of them creates units. Only `writeOff` (a load lost on the road) and `divert` (an illegal load, [underworld.md](underworld.md)) take any out. `totals()` gives what is held, made, used and diverted since the world began: held − made + used + diverted changes only by write-offs.

**Balance** (all four commodities have producers and consumers; every colony makes one and uses two):

| Colony | Makes (per hour) | Uses (per hour) |
| --- | --- | --- |
| Terra Nova | food 30 | water 24, ore 15 |
| Kestrel Station | food 30 | water 18, gold 12 |
| Jove Gasport | water 60 | food 21, gold 15 |
| Vesta Colony | ore 30 | water 18, food 18 |
| Harbor Prime | food 30 | ore 18, gold 15 |
| Glacier Outpost | water 60 | food 15, ore 15 |
| Ember Refinery | ore 30 | water 18, gold 12 |
| Aurum | gold 66 | food 18, water 15 |

Each commodity is made at 1.1 to 1.5 times what all colonies use: water 120 against 93, ore 60 against 48, food 90 against 72, gold 66 against 54. What a colony makes holds 300 units, starts at 150 and counts as spare above 60. What it needs holds 160, starts at 100 and is wanted back up to 80. With no hauling a need runs dry in 4 to 8 hours of world time. The rates are three times the first ones, so that four drivers in constant work do not empty the job boards ([#98](https://github.com/jdwd40/space-truckers-2/issues/98)); they have not been tuned by play. A world saved at the old rates keeps its stock and contracts and carries on at the new ones: a checkpoint holds stock, never rates.

**Read model.** `readModel()` and `colony(id)` give, per colony and commodity: available, reserved, incoming, claimed, held, capacity, `free` (room not yet spoken for), target, `wanted` (units short of the target, counting only available), `spare` (units above it that jobs may take), rates now, hours of cover, whether it is short, unmet total, shortages recovered and output. The freight market (#57) offers `spare` to `free` and prices by `wanted`; colony cards (#58) read the rest. `setOutput` changes a producer's output (0 stops it) for shortages and events.

`src/economy.test.ts` covers empty and full stores, unmet demand, reserved and incoming stock, restart and interval equivalence, and a seeded water shortage and recovery.
