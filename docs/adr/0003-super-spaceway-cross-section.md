# Super-spaceway cross-section: emergency lane by the median, shoulder outside

Status: accepted for [#51](https://github.com/jdwd40/space-truckers-2/issues/51). Terms are in [GLOSSARY.md](../../GLOSSARY.md).

Each super-spaceway carriageway has, from the central separation outwards:
1. one emergency lane;
2. ten running lanes;
3. the hard shoulder.

Each reserved strip is one lane wide. Neither counts as a lane. Lane numbers, spawning, overtaking, routing and closure counts cover the ten running lanes only.

## Why the emergency lane is on the median side

- Slip roads, merges, lay-bys and facilities all leave and join on the outer side. With the emergency lane beside the median, ordinary traffic never has to cross it at a junction. The network refuses a median-side exit or merge on any carriageway that has an emergency lane.
- Breakdowns and directed stops pull over to the outer shoulder, away from the emergency lane. A stopped vehicle therefore never blocks the responders' way through.
- The two reserved strips sit on opposite sides, so a closure, a lay-by or a stopped vehicle on one can never be mistaken for the other.

## Model

- The reserved strips sit at the lane positions either side of the running lanes: −1 for the emergency lane and `lanes` for the shoulder. A vehicle's lateral position there is the same `laneLat` that movement already uses. Geometry, markings, collision spans and occupancy therefore agree by construction.
- Access is per use (`STRIP_ACCESS` in `src/network.ts`):

  | Use | May occupy | Heads for |
  | --- | --- | --- |
  | Through traffic | Running lanes | Any running lane |
  | Emergency travel | Running lanes, emergency lane, shoulder | Emergency lane |
  | Directed stop | Running lanes, shoulder | Hard shoulder |
  | Breakdown | Running lanes, shoulder | Hard shoulder |

  Every use returns to a running lane afterwards.
- Over a section join, a vehicle in the emergency lane or on the shoulder stays there. Any other vehicle takes the nearest running lane.
- A directed stop gives up only after 10 s without progress, not 10 s in total. Crossing ten lanes to the shoulder takes longer than that.
- Only a responder may enter the emergency lane, whatever else the vehicle is doing. Pulling over and a held player only ever go to the outer edge.
- A vehicle pulling over, or a responder, on the shoulder carries on past a lay-by. The lay-by's end does not stop it or move it back into the running lanes.

## Not decided here

Interchanges and the live network (#52), where responders join and leave the emergency lane, and AI police use of it (#62).
