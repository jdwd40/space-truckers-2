/**
 * Patrol controls on the HUD (#61): the keys, labels and state line for an officer's lights, siren and manoeuvres. The
 * authority decides every control; the HUD only asks, and shows the state it confirms.
 */
import { PATROL_MOVES, needsLights, type PatrolMove } from './sim/patrol';

export type PatrolAction = { k: 'lights'; on: boolean } | { k: 'siren'; on: boolean } | { k: 'move'; m: PatrolMove };

/** what each manoeuvre button says, in PATROL_MOVES order */
export const MOVE_LABEL: Record<PatrolMove, string> = { shoulder: 'Shoulder', emergency: 'Emergency lane', uturn: 'U-turn', contraflow: 'Contraflow', rejoin: 'Rejoin traffic' };
/** the keys: L lights, H siren, and 6 to 0 for the manoeuvres in button order (1 to 5 stay the speed keys) */
export const LIGHTS_KEY = 'l', SIREN_KEY = 'h';
export const MOVE_KEY: Record<PatrolMove, string> = { shoulder: '6', emergency: '7', uturn: '8', contraflow: '9', rejoin: '0' };
export const PATROL_HELP = 'Patrol: L lights · H siren · 6 shoulder · 7 emergency lane · 8 U-turn · 9 contraflow · 0 rejoin';

/** how long a toggle waits for the authority's answer before it may be asked again */
export const TOGGLE_WAIT_MS = 1500;
export interface ToggleWait { k: 'lights' | 'siren'; was: boolean; at: number }

/**
 * The control a key asks for, or null when it is not a patrol key. A toggle asks for the opposite of the confirmed state;
 * while one is still waiting for its answer (the state has not changed yet) a second press asks nothing.
 */
export function patrolKey(key: string, state: { beacons: boolean; siren: boolean }, wait: ToggleWait | null, now: number): PatrolAction | null {
  const k = key.toLowerCase();
  if (k === LIGHTS_KEY || k === SIREN_KEY) return toggle(k === LIGHTS_KEY ? 'lights' : 'siren', state, wait, now);
  const m = PATROL_MOVES.find((x) => MOVE_KEY[x] === k);
  return m ? { k: 'move', m } : null;
}

export function toggle(k: 'lights' | 'siren', state: { beacons: boolean; siren: boolean }, wait: ToggleWait | null, now: number): PatrolAction | null {
  const cur = k === 'lights' ? state.beacons : state.siren;
  if (wait && wait.k === k && wait.was === cur && now - wait.at < TOGGLE_WAIT_MS) return null;
  return { k, on: !cur };
}

/** the panel's state line: always both, in words, so it never depends on colour alone */
export function patrolStatus(beacons: boolean, siren: boolean): string {
  return `Lights ${beacons ? 'ON' : 'off'} · Siren ${siren ? 'ON' : 'off'}`;
}

/** whether a manoeuvre button is shown as waiting for the lights (it still asks: the authority says why it cannot) */
export const moveDimmed = (m: PatrolMove, beacons: boolean): boolean => needsLights(m) && !beacons;
