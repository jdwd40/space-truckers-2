# AI crime and driver personalities (#64)

Server code: `src/crime.ts` (`Crime`, a world system kept as `crime`). Tests: `src/multiplayer/crime.test.ts`. Measured shares: `npm run mp:crime -- <seconds> <seeds>`.

Everything here is private to the server. No message to any client carries any of it.

## Who has an identity

Every AI cargo ship: vans, rigs, long rigs, tankers and trains, whether ordinary traffic or an AI haulier. Police, incident crews, tows, passenger ships and players have none.

An identity is drawn once, when the ship is created:

| Part | Meaning |
| --- | --- |
| `guilty` | carries something beyond its papers |
| `manifest` | what the papers say; honest ones run from nearly empty to full, so a small figure is no sign of a false one (#67) |
| `short` | the hidden load is more of what the papers declare, not something else (#67) |
| `hidden` | what is aboard beyond that: more of the same goods than declared, or contraband; null on an honest ship |
| `value` | what the hidden load is worth to the driver |
| `personality` | nervous, calculating, experienced or reckless |
| `nerve` | a fixed number, 0 to 1, that settles close calls; shown to nobody, officers included |

Nothing changes it afterwards: not a moving target, not crossing into another sector, not leaving every driver's view, not a reconnect, not a save.

- **Ordinary traffic** out of every driver's view is removed, as before, and its identity with it. Once an officer has engaged a ship (`know`), it is kept alive wherever it goes and its identity is written to the save under a key of its own.
- **AI hauliers** keep their personality and nerve for good and get a new load identity with each contract. Their papers are their contract's goods and quantity, and true; a criminal haulier carries contraband beside its freight. An empty haulier is honest. Their identities are saved.
- Identities come from secure random numbers. They cannot be worked out from the world's seed and a ship's id, both of which clients know. Tests pass their own source (`AuthorityOptions.crimeEntropy`).
- An identity changes nothing about how a ship is drawn or driven. Two worlds with the same seed and different identities have exactly the same traffic.

## The share of criminal traffic

**Sector:** the area nearest one colony; eight in all.

**Target**, per sector, worked out every 6 s and always between 5% and 25%:

`target = base + time + activity - police + spill`, then bounded.

| Term | Size | From |
| --- | --- | --- |
| base | 18% with a black market (harbor, ember, aurum), 14% where a contact deals (vesta, glacier, terra), 10% elsewhere | #63 |
| time | ±4 points | the game has no day and night: a cycle of 30 minutes of world clock, the same in every sector |
| activity | 0 to +5 points | eligible ships in the sector, smoothed; full at 100 |
| police | 0 to −12 points | patrol units and on-duty officers in the sector, smoothed over 3 minutes so that only presence which lasts counts. An officer counts 1.5, a unit waiting at a station 0.5. The first 1.5 cost nothing; 4.5 cost it all |
| spill | up to +3 points from each neighbour | a quarter of what police take off each of the three nearest sectors |

**Steering:** only through new ships. A new ship is criminal with chance `target + 3 × (target − share now)`, at most 60%; with fewer than 8 ships about, the target itself. A haulier's load is steered by the sector it loads in. No ship on the road is ever changed, so a sector reaches a new target as its traffic turns over.

**Routes:** crime keeps off the road the police are on. Police presence is also kept per named road, smoothed the same way. A new ship on a road with 1.5 or more of presence is 60% less likely to be criminal, and new ships on the sector's other roads are as much more likely as keeps the sector on its target. So sustained patrols on one route between two colonies lower its share and raise the alternative's. Sustained police in a whole sector lower its target and raise its neighbours'.

Individual criminal ships do not re-plan their routes: that would let a client tell guilt from driving, and make the traffic depend on secret numbers.

Measured (test `two routes between the same colonies`, harbor to glacier, 120 ships on each route, 20-minute samples): with three units kept on the Polar Express its share went from 16.2% to 9.0%, and Harbor Run with the Frost Line from 18.9% to 24.9%; both together 17.5% and 17.0%.

## Measuring it

- **Population:** eligible ships on the road, sampled every 6 s. A haulier kept off the road while nobody is about is not counted.
- **Measured share:** criminal ship-seconds over eligible ship-seconds in a sector, over the last 20 minutes.
- **Tolerance:** within 3 percentage points of the window's mean target once the window has seen 300 different eligible ships. Smaller samples are reported and not judged; a handful of visible ships need not meet a quota.
- `Crime.report()` gives each sector's target, mean target, share, ship-seconds, ships and police pressure.

## The four behaviours

Every eligible driver has one, guilty or not. An honest driver always stops; how promptly depends on the driver and not on the cargo, so the delay says nothing about guilt.

| Personality | Starts to stop after | Refuses when guilty |
| --- | --- | --- |
| Nervous | 1.5–3.5 s | panics with a valuable load and a way out; a heavy penalty holds them back |
| Calculating | 3–5 s | running is expected to pay better than stopping: escape chance, value, penalty and the chance of discovery |
| Experienced | 2.5–4 s | discovery is near certain (above about 0.75) and escape is good |
| Reckless | 5–10 s | often, little moved by risk |

## For the stop system (#66) and inspections (#65)

All on `authority.crime`, server only:

```ts
identityOf(v: Veh): Readonly<Identity> | null        // null for ships without one
decide(v: Veh, risk: Risk): Decision | null          // { comply, delayS }
know(v: Veh): string | null                          // an officer has engaged it: keep it alive and saved; returns its key
forget(what: Veh | string): void                     // let it go, by ship or key, on the road or off it
keptIdentity(key: string): Readonly<Identity> | null // an engaged ship that is off the road
adopt(v: Veh, key: string): boolean                  // give a ship put back on the road that identity; it stays engaged and kept alive

interface Risk { police: number; exits: number; traffic: number; penalty?: number; exposed?: number }
```

- `police`: police ships near enough to chase, the one giving the order included. `exits`: ways off the road within reach. `traffic`: 0 to 1. `penalty`: what being caught costs (default 1500). `exposed`: how likely the hidden load is to be found if the driver stops (default 0.5; better equipment raises it).
- The key `know` returns is random and never used twice. Keep it in the stop record: ship numbers start again when the server restarts and must not be used to find an identity.
- An engaged ordinary ship that leaves the road (everybody left and the traffic was cleared, or the server restarted) keeps its identity under its key until `adopt` or `forget`. An engaged haulier keeps its load identity until `forget`, with or without a ship.
- `decide` draws nothing: the same ship and risk give the same answer, and a changed risk can change it.
- Never send `guilty`, `hidden`, `value`, `personality` or `nerve`, or `decide`'s answer before the driver acts on it. An inspection reveals `manifest`, and `hidden` only by what it finds.

## Tuning values

`CRIME` in `src/crime.ts`: bounds 5% and 25%; bases 18/14/10%; cycle 30 min, ±4 points; activity +5 points at 100 ships; police −12 points, free 1.5, span 3, smoothing 180 s; spill 0.25 to 3 neighbours; patrolled road −60% at 1.5 presence; beat 6 s; window 20 min, 300 ships, tolerance 3 points; steering gain 3, at most 60%; default penalty 1500, value scale 800. Cargo units by type: van 2, rig 6, tanker 8, long 10, train 16.
