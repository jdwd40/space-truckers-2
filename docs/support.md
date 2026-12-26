# Pursuit support (#70)

Rules and server. Code: `src/support.ts` (world system `support`), three methods on the patrol roster (`src/patrols.ts`), wire types in `src/sim/pursuit.ts`. Tests: `src/multiplayer/support.test.ts` and `support-traffic.test.ts`. The screens are separate work.

Support is the help a pursuit (`docs/pursuit.md`) gets once the driver is wanted: AI units that come by themselves as the wanted level rises, and two things an officer may ask for. Both parties are told what is coming and how long it lasts. Everything belongs to one pursuit and ends with it, however it ends.

## AI units

| wanted level | units on the pursuit |
| --- | --- |
| 1 | 0 |
| 2 | 1 |
| 3 | 2 |
| 4, 5 | 3 |

- Each unit is taken once, from the roster's free units that can be there within 240 s. It is sent to the last sighting with its siren on and at the roster's haste, and sent on to each newer sighting, at most every 3 s. Where it was sent with nothing newer, it drives on along the road. A unit whose way leads through a station is out of sight there for a moment and still on the pursuit when it comes out. One caught in a crash is off it, and another is taken in its place.
- A unit sees the suspect as any patrol car does (`PURSUIT.sightR`), which keeps the search circle on them. That is all it does to a human: units never order, stop or arrest one. An AI suspect gives up near a unit by its temper, as near any patrol car.
- A unit with an incident, a backup call or a stop is never taken, and none is taken off a pursuit for anything else. An accident that happens meanwhile gets its police as before: a free unit in reach, or else a crew brought in.
- When the pursuit ends, every unit goes back to its beat.

## Roadblock

- **Who:** an officer in the Heavy response vehicle at any wanted level, or any officer from wanted level 4.
- **Where:** ahead of the suspect on their carriageway: 3000, and no nearer than they get in 19 s at the speed they are doing (the 15 s it takes to go up and 4 s more), so about 6500 for a ship flat out on a motorway. Up to 2500 further where the road does not allow it there (slip roads, lay-bys, signals, another closure, the end of the road). With no place the request is refused.
- **What:** every running lane but one is closed over 200. The open lane is for other traffic and for responders, who pass a closure in any case. Ships are held at the barrier in a closed lane until they move over, the suspect's too.
- **When:** it goes up 15 s after the request and stands 90 s.
- **The suspect** coming through it is a confirmed sighting there.
- **Limits:** one for a pursuit at a time, and 120 s from one request to the next, for all officers and pursuits together.

## Engine immobiliser

- **Who:** an officer in the Interceptor, from wanted level 3, within 400 of the suspect on the same road.
- **What:** 3 s after the request the ship's top speed falls by 60 a second to a crawl of 40, and stays there until 20 s after it took hold. Off the running lanes it falls to nothing. It is never a dead halt in a lane: the driver can always reach the shoulder.
- **How it ends a pursuit:** a human crawling with a patrol car within 300 for 12 s has been stopped. One who pulls over is at rest off the lanes and has given up, by the ordinary rule. An AI suspect pulls over at once. Either way the driver goes back into the stop they refused, and fleeing is charged once as usual.
- With no patrol car near it wears off and the driver is still wanted.
- **Limits:** once for a pursuit, and 180 s from one use to the next, for all officers and pursuits together.

## Asking

Control `{ k: 'support', do: 'roadblock' | 'immobilise', id: <pursuit id> }`, from an officer on duty in a department vehicle. The authority checks everything and refuses with the reason in plain words. Nothing here pays anybody: the capture bonus stays with the stop (#72), so it cannot be claimed twice.

Reasons for a refusal, as the officer is also shown them beforehand:

| | |
| --- | --- |
| roadblock | needs the Heavy response vehicle, or wanted level 4 · a roadblock is on its way / is up for this pursuit · no roadblock crew is free for N s · the road ahead of the suspect has no room for a roadblock |
| immobiliser | needs the Interceptor · needs wanted level 3 · the immobiliser is in use on this ship · has been used on this pursuit · is ready again in N s · get closer to the suspect |
| either | the patrol car is not on the road · there is no such pursuit · the driver is away · the suspect is not on the road |

## Wire

`PursuitView.support`, while the driver is wanted (absent during the warning and once it has ended):

```
SupportView { units, unitsWanted,
  roadblock: { road, x, y, inS, leftS } | null,      // inS: seconds until it is up; leftS: seconds it then stands
  immobiliser: { inS, leftS } | null,                // inS: seconds until it takes hold; leftS: seconds it then lasts
  cap?: number,                                      // the suspect only: the top speed left to their ship now
  can?: { roadblock: string | null, immobilise: string | null } }   // an officer only: null when it can be asked for, else why not
```

- The suspect is also told once, in words, when a roadblock or the immobiliser is on its way.
- `Snapshot.blocks`: the roadblocks standing now, `[section, from, to, closed lanes]`, to every client on joining and then only after a change. The client puts them on its own road as lane closures (`NetClient.roadblocks`), so guidance and the hazard line treat them as one: "Police roadblock ahead".
- The client applies `cap` to its own ship (`Driver.capV`).

## Ending and restarts

- A pursuit that ends in any way (complied, surrendered, stopped, escaped, cancelled, gone) takes its units, its roadblock and the immobiliser's hold with it in the same tick. Clients get the empty `blocks` list and a view with no `support`.
- Nothing is saved. After a restart there is no unit on a pursuit, no roadblock on the road and no hold on any ship; a human still wanted gets help afresh by their level. The two shared waits start again at nothing.

## Tuning (`SUPPORT`)

| value | meaning | now |
| --- | --- | --- |
| `units` | units by wanted level 1 to 5 | 0, 1, 2, 3, 3 |
| `retargetS`, `tryS`, `reached` | sent on to a newer sighting; a missing unit looked for; arrived | 3 s, 5 s, 300 |
| `blockLevel` | level from which any officer may ask | 4 |
| `blockAhead`, `blockSpareS`, `blockStep`, `blockTries` | where it goes | 3000, or 4 s beyond the notice at the suspect's speed if that is further; then 5 more places 500 apart |
| `blockLen`, `blockInS`, `blockS`, `blockAgainS` | length, notice, standing, between two | 200, 15 s, 90 s, 120 s |
| `immobLevel`, `immobR` | level and range | 3, 400 |
| `immobInS`, `immobRate`, `crawl`, `immobS` | notice, fall, crawl, lasting | 3 s, 60 a second, 40, 20 s |
| `immobStopS` | crawling beside a patrol car is stopped | 12 s |
| `immobAgainS` | between two uses | 180 s |

## Measured

Traffic round a roadblock (test `support-traffic.test.ts`, seed 11, the same chase with and without it), mean speed of civilian ships on the 2500 before it:

| | with the roadblock | without |
| --- | --- | --- |
| while it stands | 104 (39 ships through) | 218 (61 through) |
| first minute after | 219 | 217 |
| second minute after | 234 | 229 |

Escape rates with and without this help: see the pull request.
