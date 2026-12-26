# AI patrols and backup

A fixed roster of AI police units patrols the online world whether or not a human is policing, attends incidents, and comes when an officer asks for backup ([#62](https://github.com/jdwd40/space-truckers-2/issues/62)). The code is `src/patrols.ts`, a `WorldSystem` named `patrols`, checkpointed with the hauliers. Solo play has no roster and is unchanged.

Where the roster runs, the traffic draws no police ships at random (`Traffic.ambientPolice`). Every police ship on the road is a named unit or the crew brought in for one incident.

## A unit, seen and unseen

Like an AI haulier ([hauliers.md](hauliers.md)), a unit is one thing in two forms.

| | On the road | Kept |
| --- | --- | --- |
| When | the world is running at full rate | the world is quiet, or has just been restored |
| What | a real `police` ship, pinned `patrol` so traffic never recycles it | the place it had reached and the milliseconds it has run since, at 0.7 of the posted limits |

Going quiet turns ships into kept units. Waking puts each back on the road where it has got to, before ambient traffic is drawn. At a station a unit is out of sight for 8 s, then sets off again.

## Coverage

A beat is the road between two neighbouring stations (each station's three nearest; 13 beats on today's map). When a unit reaches a station it chooses where to go next:

1. the beat most short of units for the drivers on it (6 units wanted per driver on a beat), the nearest first; it drives there over other beats if it must;
2. otherwise the beat out of that station that has gone longest without a unit, and that nobody else is on.

A human officer on duty counts as one unit on the beat they are driving, so AI units move to the others. The roster is never cut. A unit with a task is not considered for coverage until the task ends.

`Patrols.coverage()` reports seconds since each beat was last driven, the units on it, and how many units are on the road, kept and busy.

## Tasks

| Unit | Meaning |
| --- | --- |
| `patrol` | on its beat; free for a call unless its ship is making a traffic stop or is in a crash |
| `assigned` | driving to a call, siren on |
| `scene` | at the call |

A unit holds one assignment at most. Only a `patrol` unit on the road, in a running lane, is sent anywhere.

## Incidents

`src/incidents.ts` asks the roster through `Incidents.responders`:

- When a scene settles, `alert` picks the free unit that can be there soonest. It is used only if it can arrive within 5 s of when a crew brought in would (the scene's own police delay plus about 10 s of travel). The unit becomes the scene's `police` and sets off from where it is.
- On the scene's carriageway behind it, the unit leaves the closed lane and finishes the approach as a crew does (`Incidents.approach`). Arrival, repair and release are the existing code.
- Otherwise the existing crew is brought in out of sight at the usual time (`crew`). That crew is the incident's one police assignment.
- A unit that stands still for 30 s on the way is taken off; the crew is then brought in.
- On release the unit goes back to its beat (`released`); a crew drives off to a station as before.

### How a crew gets through (#105)

This is `Incidents.drive`. It is the same for a crew brought in, a unit on its approach and the repair truck, and the same in solo play.

- A crew ignores cones and keeps to its lane. If something stands in that lane for good within the next 2000 units, the crew moves over, a lane at a time, to the lane that is clear for longest. That can be another scene's wreck or crew, a driver who has stopped, or its own wreck.
- A unit called in on a slip road's merge lane moves into the road first.
- Past the casualties it moves across and parks in front of them.
- If every lane is shut, or the only open one has a stopped driver in it, the crew cannot pass. After standing for 4 s within 1500 units of the scene it counts as arrived and works from there.

The tow truck is unchanged. Nothing here creates a scene.

## Backup

An officer on duty, driving, sends `{ k: 'backup', on: true }`. The authority answers in `SelfRec.backup` (`BackupRec` in `src/sim/backup.ts`):

| State | Meaning |
| --- | --- |
| `pending` | asked for; a unit is chosen on a following tick (one call per tick, as choosing searches a route for every free unit) |
| `assigned` | a unit is coming: its ship id, name (`Unit 3`) and seconds away |
| `arrived` | the unit is behind the officer, in their lane or on their strip, and stays |
| `unavailable` | no unit can come, with the reason; tried again every beat until cancelled |

`{ k: 'backup', on: false }` cancels the call or releases the unit. Both are refused, with a reason, to anyone not on duty in a department vehicle and when they would change nothing. A request within 3 s of the officer's last one is refused (`wait a moment before asking for backup again`); cancelling is always allowed.

**On the screen.** One Backup button, on the desktop patrol panel (key **K**) and in the phone patrol controls, says what it does now: request, cancel, or release the unit. The status line is under the button on desktop, under the job card on an upright phone and at the top between the cards on a phone on its side. It states the case in words and by the colour of its edge.

Rules:

- **One call per scene.** An officer within 600 units of an incident joins that incident's call and sees its unit or crew; nobody else is sent. An officer within 600 units of another officer's open call joins it. Otherwise the call is their own. An officer has one call at a time. This holds whenever the scene comes about: if an incident happens beside an officer who is already waiting for backup, or they drive up to one, their call becomes part of the incident's call within a beat. The unit that was coming becomes the scene's police if the scene has none and the unit can be there within the same limit as any unit sent to an incident; otherwise it is freed and the crew is brought in.
- **Routing.** The unit drives from its own place by the ordinary router at 1.3 times the posted limit, siren on. It never turns across the road or drives against the traffic. Close behind the officer (450 units) it takes their lane, the shoulder and the emergency lane included, and stops 24 units behind them. If the officer drives on, it follows.
- **Unreachable.** No free unit: `every unit is busy`. No route: `no unit can reach you`. More than 240 s away: `no unit can reach you in time`.
- **Blocked.** A unit standing still for 30 s on the way is taken off and the next nearest is tried. When none is left: `the way to you is blocked`, and from the next beat every unit is tried again.
- **Officers who go away.** While the officer's car is off the road (disconnected, in their grace period) the call is kept and its unit is free for other work. Back on the road, the call gets a unit again. An officer who ends the shift, times out or is removed leaves the call; a call nobody holds ends.

## Saving and restoring

The checkpoint holds each unit's station, destination and kept place, the beat clocks, and backup calls with their officers. `CHECKPOINT_VERSION` is unchanged, and a save without `patrols` loads with a fresh roster.

- Tasks do not outlive a restart, because scenes do not either: every unit comes back on its beat.
- A backup call comes back `pending` and is given a unit when its officer is on the road again. If the officer never returns, it ends with their grace period.
- A driver whose crash was being attended comes back standing on the road and can drive on, as before.
- Quiet steps move kept units along their beats and stamp them. One long step and many short ones give the same roster.

## Tuning values

`PATROL_AI` in `src/patrols.ts`: 16 units, 6 s beats, 8 s at a station, kept pace 0.7, 3 neighbour beats per station, 6 units wanted per driver, haste 1.3, reach 240 s, blocked after 30 s, crew travel 10 s with 5 s slack, scene radius 600, 3 s between an officer's requests, follow from 450, arrived within 200, stop 24 behind.

## Evidence

`npm run mp:patrols` drives two scripted hauliers for ten minutes and counts the police ships around each, once a second after the first two minutes. See the pull request for the recorded figures.
