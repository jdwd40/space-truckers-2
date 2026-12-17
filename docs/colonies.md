# Colony layout

Eight trading colonies, each docked at one station. Station data and road control points are in `src/network.ts`; what each colony exports and needs is in `src/colonies.ts`. Stocks and prices are not simulated yet ([#56](https://github.com/jdwd40/space-truckers-2/issues/56)).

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
