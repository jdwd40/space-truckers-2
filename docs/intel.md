# Sightings, registrations and speed cameras (#65)

Server code: `src/intel.ts` (`Intel`, a world system kept as `intel`). What goes on the wire, with the comparison and the wording: `src/sim/sightings.ts`. Tests: `src/multiplayer/intel.test.ts`. Solo play is unchanged.

## Speed cameras

- A ship is checked once, as it passes a camera, against the posted limit there plus 24. A better cab does not raise that.
- A driver over it is charged 100, or what they have if less, and is told the amount, their speed and the limit. They are not pulled over: in a shared world cameras no longer do that. Solo keeps its pull-over.
- **One crossing, one fine.** The fine is an outcome of its own (`camera:<driver>:<camera>:<tick>`), and the seat committed with it remembers the camera and the distance driven. Meeting the same camera again within 1000 units driven is the same crossing, so a correction, a reconnect or a restart cannot charge it twice.
- An AI patrol already holding the driver for speeding, or about to, does not make them pay twice for one burst of speed. AI patrols' own pull-overs are otherwise as they were, until #66.
- An AI ship gets the same record, and no money moves. A police shift is exempt. No officer earns anything from a camera.

**AI ships that speed.** 4% of AI cargo ships cruise 15 to 25% over the limit. Which ones follows from the world's seed and never looks at what they carry. They brake, queue and pass scenes as any ship does. Shared worlds only.

## Sightings

| | Camera | Report |
| --- | --- | --- |
| Comes from | a ship passing too fast | somebody's tip: every 30 to 50 s while an officer is on the road |
| Arrives | at once | 10 to 40 s late, with the time it was seen |
| Place | the camera | rounded to 1000 units along the road |
| Describes | type, colour, trailers, 3 of 6 plate characters | the same with one of the four left out |
| Speed and limit | yes | no |
| Destination | no | in half of them; wrong in a quarter of those |

- **Age:** fresh for 60 s, stale until 180 s, then gone. A sighting never moves or changes, and does not go early if the ship docks or leaves the road. The same ship is not reported again while a report of it is open.
- An officer sees at most 12: those they pinned, then the newest. Pinning and dismissing are each officer's own. A pin does not extend a sighting's life.
- **A report proves nothing.** Of those about AI ships, half are about one with something to hide and half about one without (`INTEL.tipGuilty`), in the same form.
- **A report about a human driver says nothing about their load.** They are reported as often as any one ship on the road, and what they carry never reaches this system. It has to be so because a red truck shows that a report is about a human.

## Registration lookup

`{ k: 'lookup', ship }`: a cargo ship or a driver's truck within 450 units, on the officer's own carriageway, once every 2 s. The answer has the plate, type, colour, trailers, keeper and camera offences of the last ten minutes. The keeper is a haulage firm, or the driver's public name; never the account key.

Anything else gets the same empty answer: too far, the other carriageway, a taxi, a patrol car, no such ship.

`compare` sets a sighting beside a registration. A fit is no proof: innocent ships fit as readily.

## Who is sent what

- **An officer on duty:** `me.intel` when their list changes, and their own `lookup` answers.
- **A driver:** their own `camera` event.
- **Everyone else:** nothing, and the fields are absent. Ending a shift removes the sightings.
- **Nobody:** guilt, or anything that follows from it. `tip` is the only place it is read, to choose which ship a report is about. A test plays the same world with every driver guilty and with none, and compares every byte sent to an officer and a trucker.
- A sighting carries no ship id. Its marker can be driven to and cannot be looked up or stopped.
- Plates, keepers and reports come from secure random numbers, because every client knows the world's seed.

**Known limit:** a driver's truck is red, and AI rigs never are, so a sighting of a red rig is of a human driver. Name tags already show that on the road.

## For stops and inspections (#66, #67)

- `intel.lookup(key, officerShip, shipId)` and `intel.lookupsOf(key)`: an officer's last 20 lookups with time, ship id and plate, as evidence for a stop. They are not saved.
- A stop names a ship in range, never a sighting. Only a stop calls `crime.know`.
- The plate of an ordinary ship is not saved. When a stop puts a ship back after a restart (`crime.adopt`, by the key `crime.know` gave), it needs its plate kept as well: keep it in the stop record beside that key.

## Saving

In the checkpoint: open sightings with their pins and dismissals, and the register entries of drivers and AI hauliers. Reports still on their way are not kept. A save without `intel` starts with none. No database change.

## On screen

The wording, the choice of ship and the marker places are pure functions in `src/intelview.ts`; the map cards are in `src/intelmap.ts`.

- **Check a plate:** C, a button in the patrol panel, or on a phone the sixth button of the open Moves. It asks about the nearest ship ahead that can be looked up, which has a white bracket round its cab first.
- **The answer** stands for ten seconds where the backup line is, clear of the vehicle: the plate, what the ship is, and whether it fits a sighting. A new sighting is announced there too. Tap it, or press I, to open the map on it.
- **On the sector map** each sighting is a numbered marker with an arrow for its direction: square for a camera, round for a report with a ring for how far off its place may be. The edge is whole while fresh and broken when old. The bar's button, or S, goes through them.
- **The cards** say how long ago, and offer Go there, Pin, Dismiss and Compare. A comparison gives every detail a sign and a word (fits, differs, not in the sighting), and says that a match is not proof. No text speaks of guilt.
