# Central interchange: a stack with outer-side slips only, between nine-lane approaches

Status: accepted for [#52](https://github.com/jdwd40/space-truckers-2/issues/52). Measurements and drive evidence are in
[docs/spaceway-interchanges.md](../spaceway-interchanges.md). Terms are in [GLOSSARY.md](../../GLOSSARY.md).

## Context

M1 and M2 cross at the centre of the map. With the ten-lane cross-section of ADR 0003, the old pair of cloverleaf-style
turns no longer fit: a carriageway is now 400 m wide including both strips, loops of the old radius would start inside the
other road's shoulder, and the network refuses any exit or merge on the median side. A loaded rig also needs several
kilometres to cross nine lanes legally, so the exits had to move apart and be signed early.

## Decision

- **Stack, not cloverleaf.** Each approach has three exits in a fixed order: the bypass (−3.6 km), the left-turn flyover
  (−2.3 km) and the right turn (−1.1 km). Right turns run on deck 1; left turns cross on decks 2 and 3. Merges mirror the
  exits (+1.1 km, +2.3 km, bypass return +3.7 km). Every slip leaves and joins on the outer side.
- **The trunks are grade-separated too.** M2's ten-lane sections ride on deck 1 over M1's, between their section joins.
  The bypass decks follow from a search over every piece within 7 km of the centre (Meridian 2 and 4, Zenith 3 and 1):
  no two pieces that cross, or come within a lane width on one deck, share a deck unless one leads into the other. The
  first version left both trunks on the ground, so the renderer drew each road's traffic and median across the other.
- **The baked chunk box follows the surface.** The renderer crops each road chunk to a box derived from its drawn extent
  (strips, lay-by bays, rim, deck shadow) rather than a fixed pad that cut off the ten-lane trunk's strips.
- **Nine-lane approaches, ten-lane trunk.** The station approach sections keep nine running lanes; the trunk gains one lane
  entering and drops it leaving. One-lane drops are what the lane-drop, roadworks and incident-boundary rules already handle;
  a two-lane step broke those rules in testing. The emergency lane and shoulder run the whole length.
- **Turn-backs move out of the stack.** Each carriageway's two turn-back loops sit in the approach sections, beyond
  4.7 km before and 4.3 km after the crossing, so their exit and merge lanes stay 60 m clear of the stack's and never
  cross a section taper. The loop handle scales with the road's width.
- **Signed from 4.5 km.** Two three-panel gantries at 4.5 and 2.5 km before the first turn exit name both turns and the
  road ahead; the bypass is signed separately at 1.7 km and 700 m.
- **AI lookahead per lane.** Traffic plans an exit from `EXIT_LANE_TIME` (3 s) per lane still to cross at its current
  speed, never under 500 m a lane or 2.8 km in all, in place of a fixed 2.8 km. The bot pre-positions the same way.

## Consequences

- A loaded rig reading the first gantry from the median lane reaches the outer lane 2.0 to 4.6 km before the exit under
  ordinary traffic over 40 runs; 6 of the runs had a lane change refused (12 refusals in all), none more than three, and
  every run took its exit.
- Travel-time alternatives survive: Ore Road still beats M1+M2 between Jove and Vesta, Polar Express still beats Harbor Run
  for Harbor–Glacier, and the Ember and Glacier shortcuts stay within a few seconds of the stack for diagonal pairs.
- Station IDs, HQ access from Kestrel Link, the fuel and service stops and all solo behaviour are unchanged.
- The camera in each spaceway's last section is after the stack, so a turn made at the stack crosses no camera; the
  through route crosses one, as before.
- Follow-ups: #53 (navigation) and #54 (traffic scaling) are untouched. The far-lane runs were measured with the bot's
  lane-by-lane crossing; a player who waits at a gantry will have less room, which #53's sat-nav guidance should cover.
