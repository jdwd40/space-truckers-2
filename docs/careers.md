# Officer ranks and the department fleet (#73)

Rules: `src/sim/career.ts` (ranks, goals), `src/sim/fleet.ts` (vehicles). The desk: `Authority.atDesk`. The server: `CareerStore.work` and `promoteInTransaction`. Tests: `src/sim/career.test.ts` (the rules), `src/multiplayer/career.test.ts` (the desk and the road), `server/test/career.test.ts` (the books). The screens are separate work.

Promotion needs paid time, professional reputation and four kinds of police work, all together. Rank is never lost, and nobody is suspended or dismissed. Vehicles are issued for a shift and never bought.

## Ranks

Every figure in a row must be met, counted over the whole career. They are tuning (`RANK_GOALS`).

| Rank | Paid minutes | Reputation | Inspections | Motorists helped | Collisions attended | Captures |
| --- | --- | --- | --- | --- | --- | --- |
| Probationary Officer | 0 | any | 0 | 0 | 0 | 0 |
| Patrol Officer | 30 | 4 | 2 | 1 | 1 | 0 |
| Senior Patrol Officer | 120 | 20 | 5 | 3 | 3 | 1 |
| Sergeant | 240 | 45 | 10 | 6 | 6 | 3 |
| Inspector | 420 | 75 | 18 | 10 | 10 | 6 |
| Chief Inspector | 660 | 115 | 28 | 15 | 15 | 10 |
| Superintendent | 960 | 160 | 40 | 22 | 22 | 15 |

- **One kind of work never makes up for another.** Above Patrol Officer the reputation is a fifth to a third more than the listed work earns. Traffic calls earn reputation but are no goal of their own.
- **Work counts once,** by the rules of [duty pay](duty-pay.md): a complete inspection that was no repeat and left no mark, a finished call, a capture; a human driver once in 6 hours for each. A capture counts for every officer who shared its bonus.
- **Promotion is given at the HQ desk,** on arriving there or joining while standing at it, on or off duty. The minutes so far are paid first. Several ranks can be given at once.
- **When reputation falls,** the rank stays. The next promotion waits for it, and so do vehicles.

## Vehicles

| Vehicle | Rank | Reputation | Top speed, standard cab = 1 | Only it can |
| --- | --- | --- | --- | --- |
| Patrol car | any | any | 1.25 | nothing extra: it does all the basic police work |
| Interceptor | Senior Patrol Officer | 15 | 1.375 | use the engine immobiliser (`immobiliser`, for #70) |
| Inspection unit | Sergeant | 35 | 1.2 | see into hidden compartments (`deepScan`, [inspections](inspections.md)) |
| Heavy response | Inspector | 60 | 1.15, shortest stop | put up a roadblock (`roadblock`, for #70); do the timed part of a collision or traffic call twice as fast (`sceneWork`, [dispatch](dispatch.md)) |

- **Checked only when a shift starts.** A locked vehicle is refused with everything that is missing. Reputation lost on a shift does not take the vehicle away before the shift ends, and neither does a reconnection or a restart.
- **An ability belongs to the vehicle.** The authority asks the vehicle issued for the shift, never the officer's rank. #70 reads its two and adds its own condition on the incident.
- An AI backup unit has the deep scanner too, so any officer can follow up a heavy reading.
- All four are the same size and look the same on the road.

## The books

What an officer has done is not stored anywhere of its own: the server reads it back from the ledger when a driver connects and when the world is restored, and the seat (`SeatState.officer.work`) keeps count from there.

| Goal | From |
| --- | --- |
| Paid minutes | `duty pay` entries, divided by the rate (`PAY_RATE`). Changing the rate needs a migration of what was paid |
| Reputation | `officer_careers.professional_reputation` |
| Captures, motorists, collisions | reputation entries `capture bonus`, `service: stranded`, `service: collision` |
| Inspections | `incidents` rows of kind `inspection` |

A promotion is the outcome `rank`, event id `rank:<account>:<rank>`, committed with the seat. It carries what the rank asks for (`needs`). In the same transaction the server checks that the rank is one above the stored one and that its own books show all of it, writes `officer_careers.rank`, and keeps an `incidents` row of kind `promotion`. A repeat changes nothing. One lost in a crash is given again at the desk. One the books refuse is taken back from the running world at once, which shows the desk again as the books have it. There is no database migration.

## On the wire

- `HQDesk.career`: `{ rank, next, goals: [{ id, have, need }], promoted? }`. `next` is null at the top rank. A goal is met when `have` is at least `need`. `promoted` lists the ranks gained on this visit, and is sent again to a driver who reconnects at the desk. A toast says the same, with the vehicles it opens.
- `HQDesk.fleet[]` has `ability`, in words, and `locked`, why it cannot be taken.

## The screens

`src/careerview.ts`. The HQ desk has a **Career** button (or C) under it, beside **Past shifts**. The page lists the rank, the next one, each goal as "7 of 10" marked met or "3 to go", and each vehicle with what it does and why it is locked. It is paged on small screens, never shrunk. A desk row too small for the whole reason says it in a few words ("Locked: Sergeant, reputation 35"); the page and the refusal say all of it. A promotion opens the page by itself, with the new rank at the top; **Desk** goes back.

