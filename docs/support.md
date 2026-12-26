# Pursuit support (#70)

Rules and server. Code: `src/support.ts` (world system `support`), three methods on the patrol roster (`src/patrols.ts`), wire types in `src/sim/pursuit.ts`. Tests: `src/multiplayer/support.test.ts` and `support-traffic.test.ts`. The screens: `src/supportview.ts` (wording), `src/roadblock.ts` (drawing), "On screen" below.

Support is the help a pursuit (`docs/pursuit.md`) gets once the driver is wanted: AI units that come by themselves as the wanted level rises, and two things an officer may ask for. Both parties are told what is coming and how long it lasts. Everything belongs to one pursuit and ends with it, however it ends.

## AI units

| wanted level | units on the pursuit |
| --- | --- |
| 1 | 0 |
| 2 | 1 |
| 3 | 2 |
| 4, 5 | 3 |

- Each unit is taken once, from the roster's free units that can be there within 240 s. It is sent, with its siren on and at the roster's haste, to where the suspect will be 10 s after the last sighting at the speed they were doing, and sent on at each newer sighting, at most every 3 s. A unit sent to the sighting itself chased a ship going flat out from behind at the same speed and never reached it. Where it was sent with nothing newer, it drives on along the road.
- A unit up to 9000 ahead of the suspect on their carriageway waits for them: it drives on at 0.55 of the limit until they have caught it up, and goes after them once they are past. A unit whose way leads through a station is out of sight there for a moment and still on the pursuit when it comes out. One caught in a crash is off it, and another is taken in its place.
- A unit sees the suspect as any patrol car does (`PURSUIT.sightR`), which keeps the search circle on them. That is all it does to a human: units never order, stop or arrest one. An AI suspect gives up near a unit by its temper, as near any patrol car.
- A unit with an incident, a backup call or a stop is never taken, and none is taken off a pursuit for anything else. An accident that happens meanwhile gets its police as before: a free unit in reach, or else a crew brought in.
- When the pursuit ends, every unit goes back to its beat. So do they while the driver is away, for a moment or for good: nobody is looked for then, and help comes afresh by the level when the driver is back. A unit caught in a crash is off the pursuit with its siren, haste and destination cleared.

## Roadblock

- **Who:** an officer in the Heavy response vehicle at any wanted level, or any officer from wanted level 4.
- **Where:** ahead of the suspect on their carriageway: 3000, and no nearer than they get in 19 s at the speed they are doing (the 15 s it takes to go up and 4 s more), so about 6500 for a ship flat out on a motorway. Up to 2500 further where the road does not allow it there (slip roads, lay-bys, signals, another closure, the end of the road). With no place the request is refused.
- **What:** every running lane but one is closed over 200. The open lane is for other traffic and for responders, who pass a closure in any case. Ships are held at the barrier in a closed lane until they move over, the suspect's too.
- **When:** it goes up 15 s after the request and stands 90 s.
- **The suspect** coming through it is a confirmed sighting there.
- **It gives way to an incident:** an accident or breakdown, from the moment it happens, or any other closure within a merge's length (2200) of it means it is called off before it goes up, or taken down at once. The road needs the lanes it has left, and the crews a way through. Both parties are told.
- **On the sector map** it is a closure of its own kind (`incident: 'roadblock'`), titled Police roadblock, with its sign as the status.
- **Limits:** one for a pursuit at a time, and 120 s from one request to the next, for all officers and pursuits together.

## Engine immobiliser

- **Who:** an officer in the Interceptor, from wanted level 3, within 400 of the suspect on the same road.
- **What:** 3 s after the request the ship's top speed falls by 60 a second to a crawl of 40, and stays there until 20 s after it took hold. Off the running lanes it falls to nothing. It is never a dead halt in a lane: the driver can always reach the shoulder.
- **How it ends a pursuit:** a human crawling with a patrol car within 300 for 12 s is caught. The hold then stays, past its 20 s, for as long as a patrol car is that near, and the driver is told to pull over. The stop opens only once the ship is at rest: out of the running lanes wherever there is a shoulder or lay-by to pull over to, in the lane where there is none. On the way across the ship still crawls, so it does not stop astride the lane. (A stop opened on a ship still crawling in a lane was over in a tick: the stop rules count that as driving off.)
- A caught driver who stops in the lane beside a shoulder is not stopped by the immobiliser; the pursuit's own rule for a ship standing beside a patrol car ends that. With no patrol car within 300 for 5 s a caught ship is let go.
- A caught driver who just drives on does not crawl in the lane for ever. After 30 s caught and still moving, the ship is brought in: it is moved a lane a second towards the nearside edge, still at the crawl, and on to the shoulder or lay-by where there is one. At rest there its engine is cut (brake on, no speed set) and the stop opens. Where there is no edge it keeps to the nearside lane until there is. The driver is told "Engine immobiliser: your ship is being brought to rest". The move across is an ordinary lane change: a ship alongside in the next lane, a patrol car included, holds it up until there is a gap.
- One who pulls over before being caught is at rest off the lanes and has given up, by the ordinary rule. An AI suspect pulls over at once. Either way the driver goes back into the stop they refused, and fleeing is charged once as usual.
- With no patrol car near it wears off and the driver is still wanted.
- While the driver is away its clock stands still: going away waits nothing out.
- **Limits:** once for a pursuit, and 180 s from one use to the next, for all officers and pursuits together.

## Asking

Control `{ k: 'support', do: 'roadblock' | 'immobilise', id: <pursuit id> }`, from an officer on duty in a department vehicle. The authority checks everything and refuses with the reason in plain words. Nothing here pays anybody: the capture bonus stays with the stop (#72), so it cannot be claimed twice.

Reasons for a refusal, as the officer is also shown them beforehand:

| | |
| --- | --- |
| roadblock | needs the Heavy response vehicle, or wanted level 4 · a roadblock is on its way / is up for this pursuit · no roadblock crew is free for N s · the road ahead of the suspect has no room for a roadblock |
| immobiliser | needs the Interceptor · needs wanted level 3 · the immobiliser is in use on this ship · has been used on this pursuit · is ready again in N s · get closer to the suspect |
| either | the patrol car is not on the road · there is no such pursuit · the driver is away · the suspect is not on the road |

## On screen

- **The driver's wanted card:** the engine's top speed and the seconds left, or that it is held; how far off the roadblock is and its time, until they have passed it; and how many patrols are after them.
- **The officer's pursuit card:** in the sat-nav banner's place while the suspect is in sight or the officer is inside the search area. On a dispatch call it comes up only while the suspect is in sight, in place of the call's card or the way there; the call can still be handed back from the map. It says how many units are on the pursuit and where the roadblock is, with two buttons, Roadblock (F) and Immobiliser (Z). A button that cannot be used is dimmed and has a short reason under its name; pressing it tells the whole reason. Once asked for, its time counts down there.
- **The wanted ship's card on the map** has the same lines and the Roadblock button.
- **The barrier:** slanted red and white boards across the closed lanes, POLICE on the road, and two patrol cars across it. Arrows point to the open lane, which is left clear; on the approach a cross marks each closed lane and an arrow the open one. Its lights flash one and a half times a second.
- **On the sat-nav and the sector map:** a barred board where the roadblock is, hollow until it is up.

## Wire

`PursuitView.support`, while the driver is wanted (absent during the warning and once it has ended):

```
SupportView { units, unitsWanted,
  roadblock: { road, x, y, inS, leftS } | null,      // inS: seconds until it is up; leftS: seconds it then stands
  immobiliser: { inS, leftS, caught? } | null,       // inS: seconds until it takes hold; leftS: seconds it then lasts;
                                                     // caught: it holds, whatever leftS says, until the ship is at rest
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
| `leadS` | how far ahead of a sighting units are sent, in time at the suspect's speed | 10 s |
| `waitAhead`, `waitPace` | a unit this far or less ahead waits, at this share of the limit | 9000, 0.55 |
| `blockLevel` | level from which any officer may ask | 4 |
| `blockAhead`, `blockSpareS`, `blockStep`, `blockTries` | where it goes | 3000, or 4 s beyond the notice at the suspect's speed if that is further; then 5 more places 500 apart |
| `blockLen`, `blockInS`, `blockS`, `blockAgainS` | length, notice, standing, between two | 200, 15 s, 90 s, 120 s |
| `immobLevel`, `immobR` | level and range | 3, 400 |
| `immobInS`, `immobRate`, `crawl`, `immobS` | notice, fall, crawl, lasting | 3 s, 60 a second, 40, 20 s |
| `immobStopS` | crawling beside a patrol car is caught | 12 s |
| `immobForceS` | a caught ship still moving is brought in | 30 s |

Pulled over means the whole ship, trailers included, is off the running lanes (the #126 test): the hold stays at the crawl until the tail has followed the nose on to the strip, and the stop opens only then.
| `immobLoseS`, `restV` | a caught ship with no patrol car near is let go; at rest | 5 s, 3 |
| `immobAgainS` | between two uses | 180 s |

## Measured

Traffic round a roadblock (test `support-traffic.test.ts`, seed 11, the same chase with and without it), mean speed of civilian ships on the 2500 before it:

| | with the roadblock | without |
| --- | --- | --- |
| while it stands | 104 (39 ships through) | 218 (61 through) |
| first minute after | 219 | 217 |
| second minute after | 234 | 229 |

### Escape rates

`npm run mp:escapes -- <first seed> <n> [seconds]`, with `PURSUIT_CAR` (the officer's vehicle), `PURSUIT_CASES` (`officer`: alone; `backup`: with the roster, and the officer asking for the immobiliser and a roadblock the moment each is allowed), `PURSUIT_LEVEL` (the wanted level the chase starts at) and `PURSUIT_TRACE=1` (one line every two seconds). Seeds 1 to 8.

| officer's vehicle | chase | escaped of 8 | other endings |
| --- | --- | --- | --- |
| patrol car | alone, from level 1, 240 s | 3 | stopped 4, still wanted 1 |
| patrol car | with help, from level 1, 240 s | 4 | stopped 3, still wanted 1 |
| Interceptor | alone, from level 1, 240 s | 1 | stopped 6, still wanted 1 |
| Interceptor | with help, from level 1, 240 s | 3 | stopped 4, still wanted 1 |
| Interceptor | with help, from level 3, 150 s | 1 | stopped 6, gave up 1 |
| patrol car | with help, from level 4, 150 s | 5 | stopped 1, still wanted 2 |

What they show:

- **From level 1 the help does not come into play.** Every escape was at level 1 or 2, within 50 to 140 s; help starts at level 2, 90 s in. The differences between alone and with help in the first four rows are chance at eight chases.
- **The immobiliser decides a chase.** From level 3 the Interceptor used it in 7 of 8 chases, and all 7 ended with the driver stopped or giving up, six of them within 30 s. This row is with the stop opening only once the ship is at rest; the model driver pulls over when told to.
- **A roadblock and AI units do not stop a ship going flat out.** A suspect who gets 500 clear of the one human officer is out of the search area 13 s later: before a roadblock 6500 ahead is reached, and with no roster unit near. Units behind never catch up; one ahead on the same carriageway was not there in these eight chases. The last row was the same, 5 of 8, before and after the roadblock was placed by speed and the units were sent ahead; it was not measured again after the review fixes, which do not touch a chase that ends before a roadblock or a unit is reached.
