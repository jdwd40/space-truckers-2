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

/**
 * The patrol car and its manoeuvres, as tuning (#61). The car is the department's: quicker off the mark, faster and
 * shorter-stopping than any truck, and never loaded. A standard truck is untouched (`calculateHandling`).
 * - `speed`: cruise at each speed setting, as a multiple of a standard cab's;
 * - `aMax`, `bComf`, `maxBrake`: acceleration, service braking and the hardest braking (a standard empty truck: 90, 150, 380);
 * - `junctionClear`: no U-turn or contraflow within this distance of a slip road or a section end;
 * - `rejoinAhead`: a car on a reserved strip starts back into the running lanes this far before the strip ends or a junction;
 * - `holdShort`: where it waits for a gap if there is none, short of that point;
 * - `standstill`: "standing" for turning round: at or below this speed;
 * - `contraSpeed`: the most a car makes against the traffic;
 * - `clearBase`, `clearTime`: the room a turn needs from each ship coming towards it: the base plus this many seconds of that ship's speed.
 */
export const PATROL_CAR = {
  cab: 28, w: 14,
  speed: 1.25, aMax: 135, bComf: 210, maxBrake: 520,
  junctionClear: 700, rejoinAhead: 450, holdShort: 40, standstill: 12, contraSpeed: 90, clearBase: 300, clearTime: 3,
} as const;

/**
 * The roof lamp a ship shows on the road: the red and blue police lamp (`strong` when its siren is going), the amber
 * lamp of a tow truck or a responder with its siren on, or none. A patrol AI ship always shows its lamp; an officer's
 * patrol car shows it only while the emergency lights are switched on, so every page draws what the authority set.
 */
export function roofLamp(v: { type: string; livery: string; beacons: boolean; siren: boolean }): { kind: 'police' | 'amber'; strong: boolean } | null {
  if (v.type === 'police') return { kind: 'police', strong: v.siren };
  if (v.livery === 'patrol') return v.beacons ? { kind: 'police', strong: v.siren } : null;
  return v.siren || v.type === 'tow' ? { kind: 'amber', strong: false } : null;
}

/** how far a patrol car's siren carries to another driver, in world units */
export const SIREN_EARSHOT = 1600;
/**
 * How loud patrol sirens are for the driver of `own`, 0 to 1: full in the officer's own car, falling off with distance
 * to nothing at `SIREN_EARSHOT` for any other officer's car. Only cars whose siren the authority has switched on count.
 */
export function sirenLevel(own: { x: number; y: number }, ships: Iterable<{ x: number; y: number; livery: string; siren: boolean; dead?: boolean }>): number {
  let level = 0;
  for (const v of ships) {
    if (v.livery !== 'patrol' || !v.siren || v.dead) continue;
    level = Math.max(level, v === own ? 1 : 1 - Math.hypot(v.x - own.x, v.y - own.y) / SIREN_EARSHOT);
  }
  return Math.max(0, Math.min(1, level));
}

/** how an officer's car's roof lamps are drawn, in world units: each lamp's radius, and how far its colour spills with the lights and with the siren */
export const PATROL_LAMP = { r: 4.2, glow: 48, sirenGlow: 76 } as const;
/**
 * How many times a second an officer's lamps switch between red and blue, with or without the siren. Each colour
 * lights on every other switch, so it flashes half as often: 2.5 times a second, inside the limit of three flashes a
 * second for photosensitive players (WCAG 2.3.1). The siren shows in the wider, brighter glow, never in a faster flash.
 */
export const PATROL_LAMP_SWITCH_HZ = 5;
/** the most any one colour may flash in a second (WCAG 2.3.1) */
export const MAX_FLASH_HZ = 3;
/** which of an officer's two lamps is lit at time `clk` seconds: 0 the red, 1 the blue (`id` staggers cars) */
export const patrolLampLit = (clk: number, id: number): 0 | 1 => (Math.floor(clk * PATROL_LAMP_SWITCH_HZ + id) % 2) as 0 | 1;
