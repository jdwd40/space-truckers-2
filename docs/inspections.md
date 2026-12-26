# Roadside inspections (#67)

Server code: `src/inspect.ts` (`Inspect`, a world system kept as `inspect`). What goes on the wire, with the wording: `src/sim/inspection.ts`. Tests: `src/multiplayer/inspect.test.ts`. Solo play is unchanged. Arrests (#68) are in [arrests.md](arrests.md).

An inspection belongs to a traffic stop ([stops.md](stops.md)) and has the stop's id. It begins when the vehicle has stopped.

## The checks

The officer chooses which to run, one at a time, standing still within 60 of the vehicle. The cargo check needs the papers first. Each is made once.

| Check | Time | Genuine load | Short papers | Forged papers | Hidden compartment |
| --- | --- | --- | --- | --- | --- |
| `papers`: registration and manifest | 5 s | in order | in order | in order | in order |
| `cargo`: open the trailer and compare | 10 s | matches | **more aboard than declared** | **other goods aboard** | matches |
| `scan`: the patrol car's scanner | 12 s | 15% read heavy | 15% read heavy | 15% read heavy | 60% read heavy |
| `deep`: an inspection unit's scanner | 12 s | clear | clear | clear | **compartment, with its goods** |

- **Only a finding in bold supports an arrest** (`grounds`). A heavy reading says it is inconclusive. It is a reason to call for a better scanner, and never evidence. Neither is speed, a sighting, nerves or a refused order.
- **A load has one reading.** It is drawn once and kept, so scanning or stopping the ship again cannot average it out. A driver's or a haulier's reading is kept in the save; that of an ordinary AI ship lasts as long as the ship. An empty rig's is for that stop only.
- **`deep` needs an inspection unit at the vehicle:** the officer's own vehicle if its scanner can (`FleetVehicle.deepScan`, the Inspection unit), or an AI backup unit (#62) standing within 300. An officer below Sergeant calls for backup ([careers](careers.md)).
- **Papers name what is declared**, a true manifest or not. An empty rig, a job not yet collected and a passenger ship declare "No cargo".
- **AI ships:** half of the guilty ones carry more of what they declare. The others carry contraband, in a compartment if the driver is calculating or experienced and in the open if not. Honest AI manifests run from nearly empty to full, so a small figure does not mark a false one.

## Time

A check stands still, and both parties are told why, while the officer is off the road, further than 60 away or moving, while the driver is disconnected, and while the backup unit is gone. It goes on from there. A finished check is never repeated.

Time spent on checks counts as time held (`StopRecord.heldMs`). An officer who stays more than 1500 away for 3 minutes still loses the stop, whatever check was begun.

## The load stays as it is

From the order to stop until the stop ends, a driver cannot give their job up (`cancel` is refused, with the reason) and the contract does not time out. Otherwise the load would be gone before the cargo check, or before an arrest (#68). A driver who has refused the order is no longer under a stop; pursuits are #69. How a stop ends is in [arrests.md](arrests.md).

## Handing over

The officer offers the stop (`handOver`), or leaves it: after 10 s off the road or more than 300 away, anybody may have it. Another officer on duty with no stop of their own, standing within 200, is shown `me.takeOver` and can take it. Finished checks, the time spent on one under way and the evidence go with the stop. The first officer is told, and is shown nothing more of it.

## The record

`inspect.recordOf(stop)`: every finished check with its officer, their name and vehicle, the start, the end and the finding; the officers who held the stop, in order; and `stopsBefore`, how often this vehicle was stopped in the half hour before (as far as the 50 stops kept go back). `inspect.groundsOf(stop)` gives the findings that support an arrest. With `StopRecord.heldMs` this is what the conduct system (#73) needs. A release (`stopEnd`) is open at every stage and costs nobody anything.

## Who is told what

| | Officer holding the stop | Driver | Anyone else |
| --- | --- | --- | --- |
| Check under way, time left, why it stands still | yes | yes | no |
| Registration and declared goods | once the papers are checked | – | no |
| A finished check | what it found | clear or not clear | no |
| What a check could have missed | **never** | **never** | **never** |

What is really aboard is asked for in one place, when a check has run its time (`Inspect.finish`). Until then nothing sent, and no timing, depends on it. The tests play the same stop with an honest and a guilty ship and compare every byte.

## On the wire

Controls, for officers only and refused with the reason otherwise: `{ k: 'check', check }`, `{ k: 'handOver', on }`, `{ k: 'takeOver', ship }`.

- `me.inspect: InspectView | null`, in the snapshot after it changed; null when the stop is over. `NetClient.inspect` holds the latest. The officer's view has `can`, the checks that can be started now, and `blocked`, why none can.
- `me.takeOver: { ship, by }`, in every snapshot while there is a stop to take over.

## On screen

Wording and layout are pure functions in `src/inspectview.ts`.

- **The choices** open by themselves once the officer is parked beside the vehicle: Papers (Z), Cargo (X), Scan (J), Deep scan (F), Hand over (G), Release (O) and Arrest (Y). T, or "Checks" on the card, opens and shuts them. A check that cannot be made says why: "after papers", "needs a unit", "use deep", "wait", "done". On an upright phone they share the sat-nav banner's place with the record; elsewhere both show together.
- **The record** has the time left of a check or why it waits, what is declared beside what was found, evidence marked with the word, whether it supports an arrest, and background apart from all of it. A long one turns its pages. It never says what a clear check could have missed.
- **The driver** sees the check under way, and "clear" or "not clear" for each finished one.
- **Taking over** a stop is a card with one button (G).

## Keeping it

The checkpoint keeps every inspection whose stop is kept. A human driver's comes back after a restart as it was; an AI ship's stop is over by then. A save from before this feature loads with none. There is no database migration.
