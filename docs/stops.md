# Traffic stops: pull over and Follow Me (#66)

Server code: `src/stops.ts` (`Stops`, a world system kept as `stops`). What goes on the wire, with the wording both parties are shown: `src/sim/stop.ts`. Tests: `src/multiplayer/stops.test.ts`. Solo play is unchanged. The screens are a separate piece of work.

## What an officer can do

An officer on duty, on the road with the lights on, can order one vehicle at a time to stop. The vehicle must be ahead on the officer's carriageway, within 450 and no more than two lanes across. Police, crews, tow ships and other officers cannot be stopped, nor a ship that is broken down, crashed, parked or already stopped. A vehicle one officer is stopping cannot be ordered by another: the first order stands and the second officer is told so.

Three directions:

- **nearest**: the next safe place ahead.
- **place**: one of up to three safe places the server offers (ask with `stopPlaces`): the next two clear stretches of hard shoulder and the next lay-by with a free space. The places offered start 5 s of the ship's travel beyond its braking room, so the nearest of them is still there when the officer has looked and tapped. The number in the order names a place in the list the officer was last sent for that ship, so a tap means the place that was shown: if that place is behind the ship or blocked by then the order is refused ("that stopping place cannot be used any more"), and with no list sent for that ship the officer is told to ask again.
- **follow**: follow the patrol car and stop behind it when it stops off the running lanes.

A safe place is a 500-long stretch of hard shoulder with nothing standing on it, no slip road, merge or lay-by beside it and no roadworks or wreck within 300, or a lay-by with a free space. Places start beyond the vehicle's braking room, so a loaded rig is never sent to a place it cannot reach. A patrol car standing on the shoulder is not in the way, whether the officer's own or a unit that came to help: a driver may stop right behind or in front of it, and a place stays the place with a patrol car parked in it. A police car that has crashed or broken down is in the way like any other ship.

## What the driver does

A human driver keeps the controls throughout. While ordered they may change lane onto the hard shoulder, and their rig stays there until they are let go or steer off it. The server only watches:

- on the shoulder or in a lay-by, at rest, somewhere safe: **stopped** (any safe place counts, not only the one named);
- alongside the named place, then past it still in the running lanes, or on the shoulder faster than 60: **refused**, "drove past the stopping place";
- the clock runs out: **refused**, "did not stop in time";
- told to follow: once the patrol car has been in front and within 2500, a driver who for 25 s turns off its road, drives on more than 600 past it, or drops back under speed 100 while it goes on: **refused**, "did not follow the patrol car". A patrol car that never gets in front, or pulls away from a driver doing their best, causes no refusal;
- stopped, then drives off, or creeps more than 150 away: **refused**, "drove off".

The clock is `1.5 s to react + distance to the place at 70% of the present speed + speed / braking (45, or 30 with trailers) + 12 s`. It stands still, and the driver is told why, while there is no safe chance to obey: no safe place in reach, on a slip road, crawling in a queue, held under the assumed pace by traffic within 250 ahead, stopped by a crash or breakdown, or somebody away. Slow traffic stops the clock only: a place passed beside a clear shoulder is still passed. A place that becomes blocked is replaced by the next one with a new clock. Nobody is recorded as refusing while the clock stands still.

An AI driver answers after the delay of its temper (`crime.decide`), the same for a guilty and an innocent driver of that temper. It then either pulls over (shoulder, lay-by or behind the patrol car) or drives on: **refused**, "ignored the order". Until that moment nothing sent differs by guilt. A ship that refused stays engaged for three minutes for a pursuit (#69) to take up, then is forgotten. A vehicle with no identity (a bus) always stops.

Refusal only records `refused`. Pursuit is #69.

## Ending

- The officer ends it (`stopEnd`), or goes off duty: **cancelled** before the vehicle stopped, **released** after.
- The officer arrests the driver: **arrested**, or **released** if there was no evidence ([arrests.md](arrests.md)).
- The vehicle comes to a dock before it has stopped: **cancelled**. A rig on its docking approach cannot be ordered to stop.
- The officer stays more than 1500 from the vehicle, or off the road, for 3 minutes: **released** (or **cancelled**), "the officer did not come". This clock runs whatever else waits.
- The driver or the officer disconnects: the stop waits through the grace period and both get it back on reconnecting. If either is gone for good it is **cancelled**, unless evidence against the driver was already found ([arrests.md](arrests.md)). Leaving is never compliance, refusal or escape.
- The world sleeps or the server restarts: a human driver's stop is kept, waiting. An AI ship's stop is cancelled, as the old traffic is gone.

In multiplayer only an officer's order stops a human driver: AI police no longer pull drivers over for speeding or red lights (`sim.policeStops`), and AI patrol units stop AI ships only. They leave alone a ship an officer has engaged.

## The record

One `StopRecord` per stop, with one id from order to end: officer, target (driver key, or ship and crime key), plate if the officer had looked it up, direction, place, state, reason, times ordered, decided, stopped and ended, `heldMs` (time kept standing, from coming to rest, added to the deadline of a driver who is let go), where it came to rest, and the evidence at the moment of the order: the officer's lookups of that vehicle and whole copies of their pinned sightings. `stops.record(id)`, `stops.openFor(key)`, `stops.lastFor(key)`, `stops.records()`. The last 50 ended stops are kept, and the last 200 refusals apart from them, so cancelled orders cannot push a refusal out; an officer's orders come at least 3 s apart. They are saved in the checkpoint as `stops`. A save without it starts with none. No database change.

## On the wire

Controls (officer only, refused with the reason otherwise):

- `{ k: 'stop', ship, dir: 'nearest' | 'place' | 'follow', place?: 0..2 }`
- `{ k: 'stopPlaces', ship }`, answered by the officer's own event `{ kind: 'stopPlaces', ship, places: StopPlaceView[] }`
- `{ k: 'stopEnd' }`

`me.stop: StopView` is in every snapshot of both parties while the stop is open and for 6 s after it ends, and absent otherwise: `{ id, role: 'officer' | 'driver', state, dir, place: { kind, name, dist } | null, leftS, wait, why, ship }`. `ship` is the other party's ship id. `stopLine(view)` gives the line to show. `NetClient.stop` holds the latest.

## On screen

The wording, the choice of ship and the card's layout are pure functions in `src/stopview.ts`.

- **The ship dealt with** has a white bracket round its cab: the one the officer picked while it is still ahead, else the nearest that can be checked. T goes on to the next ship, and a tap on a ship picks it.
- **Ordering a stop:** O, or "Order a stop" in the patrol panel, or on a phone "Ship ahead" in the open Moves or the line above the lights. The choices are the nearest place (O again), Follow me (F) and up to three places with their distance (Z, X, J). With the lights off it says to put them on first, and stays open.
- **The guidance card** takes the sat-nav banner's place for both drivers: what to do, the place and its distance, the time left or why the clock stands still, and how it ended. The officer's has Cancel stop or Release (O). It gives no reason for the stop and says nothing about guilt.
- **A refused control** gives the rule that refused it. One that came too late says "That did not get through. Please try again."

## Tuning (`STOP` in `src/stops.ts`)

| value | meaning | start |
| --- | --- | --- |
| `range`, `lanes` | how close behind, and how many lanes across | 450, 2 |
| `look` | how far ahead places are sought | 7000 |
| `shoulderLen`, `clear` | a shoulder place, and the clear room each side | 500, 150 |
| `brake`, `brakeLoaded`, `react`, `margin`, `pace` | the clock | 45, 30, 1.5 s, 12 s, 0.7 |
| `queueV`, `queueGap` | a queue: slower than this with a ship this close ahead | 10, 80 |
| `followGap`, `followAhead`, `followS` | following: too far behind, too far past, for how long | 2500, 600, 25 s |
| `absentS`, `near` | the officer's absence | 180 s, 1500 |
| `driveOff` | how far a stopped driver may creep | 150 |
| `plainDelayS` | answer delay of a vehicle with no identity | 3 s |
| `shownS` | how long an ended stop is still shown | 6 s |
| `trafficGap` | traffic this close ahead, under the assumed pace, stops the clock | 250 |
| `passV` | a place passed faster than this is passed in any lane | 60 |
| `offerS` | offered places start this much travel beyond the braking room | 5 s |
| `followMin` | told to follow, slower than this while the car goes on is dropping back | 100 |
| `closedKept`, `refusedKept`, `againS` | records kept; seconds between an officer's orders | 50, 200, 3 s |
