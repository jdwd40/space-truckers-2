# How a stop ends: release, arrest or the dock (#68)

Rules: `Authority.arrest`, `driverLeft` and `stopEnded` in `src/multiplayer/authority.ts`; figures in `src/arrest.ts`. Tests: `src/multiplayer/arrest.test.ts` and, with the database, `server/test/arrest.test.ts`. The stop itself is in [stops.md](stops.md), the checks and what they find in [inspections.md](inspections.md).

## Three ends

The officer holding a stop, parked beside the stopped vehicle, can release it (`stopEnd`) or arrest its driver (`arrest`) at any point.

| | Release | Arrest with evidence | Arrest without: wrongful |
| --- | --- | --- | --- |
| Load | stays | illegal load confiscated | stays |
| Contract | goes on | fails, unpaid | goes on |
| Fine | none | half the contract's pay, never more than the driver has | none |
| Trucker's reputation | – | legitimate −10; underworld as for any lost load ([underworld.md](underworld.md)) | – |
| Driver | free where they are | at the dock of the depot the load came from, job board open, free to work at once | free where they are |
| Delivery deadline | time held added | – | time held added |
| Officer | – | one capture on record | professional reputation −5, one wrongful arrest on record |

**Evidence** is a finished check that found the load (`inspect.groundsOf`). Nothing else counts, and the control never says whether there is any.

**A wrongful arrest of a guilty driver is the same as of an innocent one.** The driver goes free with the load, and both parties are told the same words at the same moment. Otherwise arresting everybody would show who is guilty. The tests compare every byte sent to everyone.

**An AI driver** who is arrested loses what they carried beyond their papers and drives on, honest from then. A haulier's freight is its colony's and is delivered as before.

**Time held** (`StopRecord.heldMs`) runs from the moment the vehicle comes to rest until the stop ends, also while the officer is away. It does not run while the driver is still driving, disconnected or in a crash, so an order cancelled before the vehicle stopped adds nothing: otherwise a friendly officer could guarantee the on-time bonus. The few seconds lost in slowing down and pulling away are not given back. Everyone let go gets it, whatever they carry, and hauliers too; a driver who refused does not.

Reputation can fall below 0. A patrol car asks for none, so nobody is suspended by it.

## Which comes first

The server handles one control or event at a time. The first to end the stop or the contract stands, and the other finds nothing to act on.

- **Docking first.** A rig on its docking approach (the last 1300 before the dock) cannot be ordered to stop, and no stopping place is offered there. An order not yet obeyed ends when the rig gets that far: **cancelled**, "the vehicle reached the dock first". It is not a refusal, and the delivery is paid.
- **Stopped first.** Once the vehicle has stopped, its load cannot be given up, run out of time or be delivered. More than 150 from where it stopped is **refused**, "drove off", however slowly it creeps and also while the officer is away. What a fleeing driver may do at a dock is for pursuits (#69).
- **Two officers.** Only the one holding the stop can end it. Finished checks go with a stop that is handed over, so evidence found by the first officer counts for the second.
- **A repeat** finds no stop open and is refused.
- **The driver disconnects.** The stop waits through the grace period, and the officer can still arrest on what was found. A driver who leaves for good, or whose grace period ends, is arrested in their absence if evidence was already found; otherwise the stop is cancelled and they keep the load. They return to the depot's job board.
- **The officer leaves for good.** The stop is cancelled.

## The books

An arrest with evidence of a human driver is two outcomes of one tick, committed in one transaction with both seats:

1. `contract:<id>:failed`: the contract from `accepted` to `failed`, the fine, and both reputations. A contract already delivered refuses all of it.
2. `stop:<number>:<time ordered>`: an `incidents` row, `capture` with status `recorded`, naming the driver and contract. It is refused if the contract did not fail.

A wrongful arrest, or the arrest of an AI driver, is the second alone (`wrongful-arrest`, with the officer's reputation, or `capture`). The time is in the name because a stop's number can come round again when the world restarts from an older save.

**For the duty statement (#72):** the arresting officer's seat keeps each arrest in `SeatState.cases`: kind, time, officer, contract and `attended`, everyone who finished a check, in order. Nothing is paid here. Paying one should move its incident on from `recorded` in the same settlement, so that it is paid once.

**A restart in the middle.** An arrest not yet committed never happened: the stop is open again and the arrest can be made. One that was committed stands even if the world comes back from an older save: each seat keeps the last stops it saw end (`SeatState.ended`), and those are closed as they ended. The same goes for time added to a deadline. An AI ship's stop is over after any restart.

There is no database migration.

## On screen

- **Arrest asks first.** With evidence the question names it and says that the load is confiscated. Without, it says that no finding supports an arrest and what a wrongful one costs the officer. The button that opens it looks the same either way.
- **Both parties' cards** give the reason the server sends, in the same words.
- **An arrested driver's job board** says what it cost where a delivery says what it paid: the fine, the load, the contract and the reputation.

## On the wire

- `{ k: 'arrest' }`, officers only, refused with the reason otherwise.
- `me.stop.state` can be `arrested`, shown like any ended stop for 6 s. A wrongful arrest is `released`, and `why` says so.
- The result is a message to each party. An arrested driver also gets the depot's `board`.
