# Dispatch: accidents, stranded ships and queues (#71)

Server code: `src/dispatch.ts` (`Dispatch`, a world system kept as `dispatch`). What goes on the wire, with the wording: `src/sim/dispatch.ts`. Tests: `src/multiplayer/dispatch.test.ts`. Solo play is unchanged.

A call is a view of something the world already has: an incident (`src/incidents.ts`) or a queue at a roadworks site (`src/roadworks.ts`). There is no second scene. One incident has one call, and a finished one is never opened again.

## Calls

| type | from | priority | the officer's action | finished when |
| --- | --- | --- | --- | --- |
| collision | an accident | 1 | **Secure the scene**: stand with lights on up to 250 behind the wreck, in a lane the scene has closed or on the shoulder, for 6 s. That is the police on scene, and the rescue truck is called at once. | the truck has cleared it and the lanes reopen |
| stranded | a breakdown, including a driver's empty tank | 2 | **Arrange recovery**: stand in the same place and send `assist`. Police on scene and the truck called at once. | the ship is moved; a driver gets the usual quarter tank |
| traffic | 4 or more ships under speed 120 within 1500 behind a roadworks closure, for 12 s | 3 | **Manage the queue**: stand or crawl with lights on within 3500 behind the closure. Approaching ships then leave the closed lane from 3500 back, and one stopped at the cones is let across after 0.5 s instead of 3. | fewer than 2 slow ships for 20 s |

A scene across a join of two sections is measured along the carriageway, so it can be secured from the section behind.

## Taking a call and giving it back

Nobody has to answer. Left alone, an incident is attended by the patrol roster or a crew exactly as before, and a queue clears when it clears.

A queue that somebody other than the works made is no call: a patrol car slower than 120 in a running lane within reach of the closure, or an incident's cordon there. It stays theirs after they have moved off, until fewer than 2 slow ships are left: an officer cannot block a lane or crawl, pull over and be called to the queue.

- **Accept** (`call accept`): one call per officer; several officers may be on one. The time to arrive is the route time (at 1.3 times the limit) × 1.5 + 30 s.
- **The scene becomes the officer's** only if that keeps nobody waiting: the officer can have done their part within 60 s of when the world's police would be there, and the world's police have not been stood down for this call before. The officer is held to that time: both arriving and acting must fall inside it, so a driver never waits more than 60 s longer for an officer who dawdles. Then the unit or crew on its way is sent back, none is brought in, and the scene's 90 s give-up clock waits. Otherwise the officer **joins**: the world's police keep coming, and if they get there first the officer is taken off the call.
- An officer who joined and reaches the scene first takes it by securing it.
- **The world's police come at once** when the officer hands the call back, misses the time to arrive, is at the scene for 45 s without acting, stays more than 600 from it for 10 s after acting, goes off duty, or disconnects (not after the grace period). A reconnecting officer may accept again while the call is open.
- Because the stand-down happens once per call, accepting and handing back again cannot keep help away.
- **Help**: the #62 backup call. It already joins the scene, so a unit comes as a second responder.

## When it finishes

Units are released and the cordon removed by the incident's own code, as before; a managed closure gets its usual approach warning back. One **service** is recorded per call, crediting the officers whose action counted and who were still on the call: `{ id, type, officers, drivers, atMs, tookS }` in `dispatch.services` (last 200), and event `service` to each. `drivers` names the human drivers whose ships were casualties; it stays on the server. A queue credits those who managed it for 30 s or more and were still there when it cleared; one who stays away 10 s is taken off the call. A queue held up by a patrol car standing in a running lane, or by an incident's cordon, is not a call. An officer whose own ship is one of the casualties gets no credit and cannot accept the call. A call the world finished alone records no service. Each earns its officers reputation, not money ([duty pay](duty-pay.md)).

## On the wire

- Control, officer only: `{ k: 'call', do: 'accept', id }`, `{ k: 'call', do: 'handback' }`, `{ k: 'call', do: 'assist' }`. Refused with the reason.
- `me.dispatch` to an officer on duty, when it changes, and `null` once when the shift ends: `{ calls: CallView[], mine: CallMine | null }`.
  - `CallView { id, type, priority, x, y, road, towards, state: 'open' | 'attended', responders: { kind: 'officer' | 'unit' | 'crew', name }[] }`, most urgent first. Position only; the route line is for the screens.
  - `CallMine { id, stage: 'travel' | 'act' | 'hold', lead, step, progress, leftS }`. `lead` is false for an officer who only joined.
  - `callLine(view)` and `mineLine(mine)` give the lines to show. `NetClient.dispatch` holds the latest.
- Event `{ kind: 'service', call, type, tookS }`. Losing a call arrives as the usual toast.

## On screen

Wording and placement are pure functions in `src/callview.ts`; the map's part is `src/callmap.ts`.

- **On the road**, one line where the backup status stands: a new call for 8 seconds, then the officer's own call with its distance by road and the time left, or else how many calls are open. J, or a tap on it, opens the map there.
- **On the map**, a tag under each place with its priority (P1 to P3); the officer's own is filled and starred. "Calls" in the bar, or J, opens the list: up to five, most urgent first, each with its distance by road and who is responding. A row, its number key, or a tag opens the call's card: Accept (Enter), or Hand back (X) for one's own.
- **Accepting** closes the map and sets the sat-nav's waypoint to the scene, once. It goes when the call ends; one the officer sets instead stays, also when the page is opened afresh.
- **At the scene**, a card in the sat-nav banner's place: what is still missing, the progress as a number and a bar, and the time left. Arrange recovery is G and Hand back is X. Once the officer's part is done, handing back takes a second press, as it gives up the credit. A traffic stop's card comes before it, and then the call is told in the line.
- **When it is over**: "Service recorded", with the time it took.

## Saving

Incidents are not saved and go when the world sleeps, so open calls go with them. Saved in the checkpoint as `dispatch`: the services and the next call number. A save without it starts empty. No database change.

## Changes to existing code

- `incidents.ts`: `Incident.officer`, and `policeEta`, `hold`, `secure`, `callTow`, `resume`. While `officer` is set no police ship is sent and the scene does not give up waiting. Rescue and repair are otherwise untouched.
- `traffic.ts`, `network.ts`: a closure block may be marked `wave`.
- `roadworks.ts`: read only.

## Tuning (`DISPATCH` in `src/dispatch.ts`)

| value | meaning | start |
| --- | --- | --- |
| `near`, `secureS` | where and how long to stand to secure (half as long in a [heavy response](careers.md) vehicle) | 250, 6 s |
| `arrive` | this close is having arrived | 600 |
| `slackS` | the officer may be this much later than the world's police and still take the scene | 60 s |
| `lateMul`, `lateAddS` | time to arrive from the route time | 1.5, 30 s |
| `idleS`, `awayS` | at the scene without acting; away after acting | 45 s, 10 s |
| `queueShips`, `queueV`, `queueBack`, `queueS` | what a queue is | 4, 120, 1500, 12 s |
| `clearShips`, `clearS` | when it has cleared | 2, 20 s |
| `manageBack`, `manageV`, `manageS` | managing: where, how slow, how long for credit (half as long in a heavy response vehicle) | 3500, 10, 30 s |
| `warn` | early move-over distance while managed | 3500 |
| `againS` | no new queue call for a closure this soon | 300 s |

## Not done here

No AI unit is sent to a queue: unattended, it clears on its own.
