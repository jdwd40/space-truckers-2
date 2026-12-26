# Pursuit and escape (#69)

Rules and server. Code: `src/pursuit.ts` (world system `pursuits`), wire types and the guidance line in `src/sim/pursuit.ts`, tests in `src/multiplayer/pursuit.test.ts`. The screens are a separate piece of work.

A pursuit starts only from a traffic stop (#66) that ended as **refused**, and it ends only by the driver stopping, getting away, or the pursuit being dropped as stated below. Nothing here makes a warrant: an ended pursuit is over for good, and only a new refusal starts another. Nothing about a load is sent to anybody by a pursuit.

## The warning

A refusal is not a pursuit yet. Both parties are shown the reason and a **20 s final warning**.

- The clock stands still, and the driver is told why, while they cannot fairly stop: no safe place in reach, finishing a slip road, held up in a queue, stopped by a crash, or the officer away for the moment.
- A driver who comes to rest off the running lanes inside it has **complied**: the same stop record is open again as `stopped`, and nothing is added.
- The officer who gave the order may call it off (`stopEnd`) during the warning, and not afterwards. It ends too if that officer ends the shift or leaves for good.
- When it runs out the driver is **wanted at level 1**, for the reason the stop recorded.
- A driver who drives off from a stop after a check had found something is wanted at once at **level 2**, with no second warning. With nothing found yet, driving off is a refusal like any other and gets the warning.

## Wanted level, 1 to 5

The level only rises.

| cause | effect |
| --- | --- |
| time refusing | +1 for each 90 s pursued, on the road |
| dangerous speed | +1 once: 60 over the limit for 10 s |
| hard shoulder | +1 once: on it faster than 100 for 3 s (not in a lay-by or a slip lane) |
| closed lane | +1 once: inside a coned-off lane or a cordon faster than 60 |
| collision | +1 each, only when it was the suspect's fault (the rule the crash fee already uses) |
| red light | +1 each (a human suspect) |
| speed camera | +1 each time one is passed over the limit |

The view names what last raised it (`raised`).

## The search area

A circle round the **last confirmed sighting**.

- A sighting is: any patrol car (a human officer's, or one of the roster's) within 900 on the same road, or within 300 on any; or the suspect passing any roadside camera, at any speed. A camera sighting is placed at the camera.
- The circle starts 1500 wide, grows at the limit speed of the road the sighting was made on, and stops at 9000. Each new sighting moves it there and starts it at 1500 again.
- **Escape**: outside the circle for 10 s with no sighting. Being inside, however long and however still, never clears it.
- The suspect is shown the level, the circle, and how long they have been outside it. Officers on duty are shown every pursuit that is on: the circle, the age and source of the last sighting, the level and the reason; and the suspect's ship id while it is within 900 of their own car. An officer is shown a warning only if it is theirs. Nobody else is sent anything.

## How it ends

| end | when | what follows |
| --- | --- | --- |
| complied | at rest off the running lanes during the warning | the stop is open again as `stopped`; nothing added |
| surrendered | wanted, at rest off the running lanes for 3 s; or the control `surrender` at rest anywhere, a running lane included | fleeing is charged; the stop is open again as `stopped` |
| stopped | wanted, and standing for 3 s out of fuel, broken down, crashed, or at the door of a dock | the same |
| escaped | 10 s outside the circle unseen | wanted status, the sightings of the ship and their pins are cleared; no warrant; fines already settled stay |
| cancelled | the officer called the warning off, or left during it | the driver is free |
| gone | an AI ship that has left the world, crashed, or that nobody is after any more | nothing |

- **Fleeing** costs a human suspect 100 for each wanted level, once, as its own money outcome (`reason: 'fine'`), never more than they have. It is no ground for arrest and no officer earns from it. An innocent driver who fled pays it and is released.
- **Back into the stop.** The stop record is the same one, with whatever was found at it, so a load already found still supports an arrest (#68). It goes to the officer who gave the order if they are on duty and have no other stop, else to the nearest officer on the road who has none; that officer is told which road the vehicle stands on. With no officer to take it the driver has paid for fleeing and goes free. The reopened stop counts as ordered afresh (`stopKey` changes), so it ends once, like any stop, and the three-minute rule of #66 applies to it.
- **Nobody is stuck.** A wanted driver can always end it: by stopping, or by the control at rest. One who cannot drive on (no fuel, a breakdown, a crash, a closed dock) is stopped within 3 s of coming to rest.

## Docks, the job and a shift

While warned or wanted:

- No dock takes the ship. The driver is told why once on each approach, and since the road ends at the dock the rig pulls up at the closed door with its load. Standing there is being stopped (above). The dock stays closed to any driver the police are holding in a stop (state `stopped`), so nothing is delivered from under an inspection and nothing is both delivered and confiscated.
- The job cannot be given up, and its timeout does not fail it.
- No police shift can be started.
- The driver may use the hard shoulder, as an ordered driver may.
- The ship cannot be ordered to stop afresh: "that driver has refused already".

## Away, and restarts

- A suspect who disconnects, or whose connection changes, is **away**: every clock of the pursuit stands still. It is never an escape and never a surrender. Back within the grace period or long after it, they are wanted as before, with the circle where they were last seen.
- A restart keeps a human suspect's pursuit, waiting for them. An AI suspect's ends: its ship is gone with the old traffic.
- The suspect's seat remembers each ended pursuit by its name (`flee:` + the refused stop's `stopKey`), so a restart from a save made while they were still wanted does not bring it back, and fleeing is not charged twice. Up to 500 pursuits of absent drivers are kept.

## AI suspects

The same rules. An AI ship that refused is warned for 20 s (it does not think again), then flees at 1.2 times the limit and makes no lay-by visit. It gives itself up once a patrol car has been within 300 for long enough for its temper: nervous 20 s, calculating 45 s, experienced 90 s, reckless 240 s; a ship with no identity 20 s. It then pulls over at the next safe place, into the same stop record. It escapes by the same rule and is then forgotten. Its pursuit ends quietly once no human officer has been on it for 3 minutes (within 2500 of it, or inside the circle), and when the ship crashes, breaks down or reaches the end of its journey. Not built: an AI suspect choosing an exit to get out of the circle; it keeps to its own route.

## Wire

- Control `{ k: 'surrender' }`: the suspect, at rest. `stopEnd` from the officer with no stop open calls off their warning.
- `me.pursuit: PursuitView[]`: in the first snapshot after joining, then only after it changed; an empty list when there is none any more. One entry as suspect; for an officer on duty one entry for each pursuit shown. An ended pursuit is shown for 6 s more with `state: 'ended'` and `end`.

```
PursuitView { id, role: 'suspect' | 'officer', state: 'warning' | 'wanted' | 'ended', level, why, raised,
  leftS, wait, area: { x, y, r } | null, seen: { ageS, by: 'patrol' | 'camera' } | null, outS, needS,
  end: 'complied' | 'escaped' | 'surrendered' | 'stopped' | 'cancelled' | 'gone' | null, charge, ship }
```

`pursuitLine(view)` gives the one line of guidance for either party.

## Tuning (`PURSUIT`)

| value | meaning | now |
| --- | --- | --- |
| `warnS` | the final warning | 20 s |
| `foundLevel` | level when driving off after a find | 2 |
| `levelS`, `maxLevel` | a level for each so long; the top | 90 s, 5 |
| `overV`, `overS` | dangerous speed | 60 over, 10 s |
| `shoulderV`, `shoulderS` | hard shoulder | 100, 3 s |
| `closedV` | closed lane | 60 |
| `sightR`, `sightNear` | a patrol sees the suspect | 900 same road, 300 any |
| `areaR0`, `areaGrow`, `areaMax` | the circle | 1500, 1 × the limit, 9000 |
| `outS` | outside unseen to escape | 10 s |
| `rest`, `restS` | at rest, and for how long | 3, 3 s |
| `aiHaste` | an AI suspect's speed | 1.2 × the limit |
| `aiNear`, `aiYieldS`, `aiPlainS` | when an AI suspect gives up | 300; 20/45/90/240 s; 20 s |
| `aiAloneS`, `onItR` | an AI pursuit nobody is on | 180 s, 2500 |
| `charge` | fleeing, for each level | 100 |
| `kept`, `shownS` | absent suspects kept; an ended one shown | 500, 6 s |

## Measured escape rates

`npm run mp:escapes -- <first seed> <how many> [seconds]` runs seeded chases in ordinary traffic. See the pull request for the figures.
