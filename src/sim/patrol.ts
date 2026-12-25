/**
 * Officer-only driving controls (#61): emergency lights, the siren, and patrol manoeuvres.
 *
 * The authority owns *who* may use them: an officer on duty in an issued department vehicle, with each control strictly
 * validated and refused with a reason. The road mechanics that decide *whether* a manoeuvre fits the road now
 * (occupied space, junctions, transitions onto and off reserved strips, traffic yielding) belong to the gameplay layer,
 * which installs them as `Sim.patrolMoves`. Until it does, every manoeuvre is refused and nothing moves.
 *
 * Ordinary controls (`speed`, `brake`, `lane`, `waypoint`, ...) are unchanged for everyone, officers included: a lane
 * change stays within the running lanes as before. Taking a shoulder or the emergency lane, a U-turn, or travel against
 * traffic is only ever a `move`, never a side effect of an ordinary control.
 */
import type { Driver } from './sim';

/**
 * A patrol manoeuvre an officer asks for, by stable public id:
 * - `shoulder`: onto the hard shoulder of the carriageway the car is on;
 * - `emergency`: into the carriageway's emergency lane;
 * - `uturn`: turn round onto the opposite carriageway, where the road allows a crossing;
 * - `contraflow`: travel against the traffic of the current carriageway, under the defined conditions;
 * - `rejoin`: back into normal running from any of the above.
 */
export const PATROL_MOVES = ['shoulder', 'emergency', 'uturn', 'contraflow', 'rejoin'] as const;
export type PatrolMove = (typeof PATROL_MOVES)[number];

/** whether a manoeuvre needs the emergency lights on: all of them except getting back into normal running */
export const needsLights = (m: PatrolMove): boolean => m !== 'rejoin';

/**
 * The road mechanics of patrol manoeuvres, installed by the gameplay layer (`Sim.patrolMoves`). The authority calls
 * `check` only for an officer it has already allowed to manoeuvre (on duty, in a department vehicle, driving, not
 * crashed, lights on where `needsLights`), and `apply` only when `check` returned null, in the same tick. Both run on the
 * authority's world; a client never applies a manoeuvre itself, it waits for the authority's snapshot.
 */
export interface PatrolMoveRules {
  /**
   * Why `move` cannot be made now, from the world as it is: the space it needs is occupied, a junction or a barrier is
   * in the way, the transition is not one the road allows. Null when it can. Must not change anything.
   */
  check(d: Driver, move: PatrolMove): string | null;
  /** Makes `move`, which `check` has just allowed: the car starts the manoeuvre through the ordinary traffic model. */
  apply(d: Driver, move: PatrolMove): void;
}
