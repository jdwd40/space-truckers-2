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

// ------------------------------------------------------------------ where the controls go on a phone

export interface Rect { x: number; y: number; w: number; h: number }
/** a phone-sized screen, either way up: the desktop panel would cover the officer's own car */
export const patrolCompact = (W: number, H: number): boolean => W < 640 || H < 500;

/**
 * Where the officer's car can be on screen, with the road just ahead of and behind it. The camera holds its nose 70 % of
 * the way down, moves it sideways within the middle 60 % on a wide road, and centres it in an accident (src/camera.ts).
 * The road behind it is a share of the height, as the camera draws the car smaller on a smaller screen.
 */
export function rigArea(W: number, H: number, accident: boolean): Rect {
  const y0 = accident ? H * 0.5 - 60 : H * 0.7 - 90;
  return { x: W * 0.2 - 14, y: y0, w: W * 0.6 + 28, h: H * 0.7 + Math.min(50, H * 0.06) - y0 };
}

/** what the phone layout has to fit between: the lane buttons' caption, the sat-nav disc, the cards at the top, and the sat-nav banner's top edge */
export interface PatrolRoom { bottom: number; navLeft: number; top: number; banner: number; speedRow?: Rect }
/** the smallest side of a button, for a finger */
export const TOUCH_MIN = 44;

/**
 * The phone layout: lights, siren and a "Moves" button always on screen, and the five manoeuvres (in PATROL_MOVES order)
 * only while they are open. Upright: a row above the lane buttons, the manoeuvres in a row beside the speed row. On its side:
 * a stack at the left edge, the manoeuvres in a row under the top cards. On the smallest phones the open manoeuvres lie over
 * the cards at the top instead of reaching down to the car.
 */
export function patrolPhoneLayout(W: number, H: number, room: PatrolRoom): { lights: Rect; siren: Rect; more: Rect; moves: Rect[] } {
  const gap = 4, x0 = 8, rig = rigArea(W, H, false).y - 2;
  if (W < H) {
    const w = Math.min(84, (room.navLeft - 8 - x0 - 2 * gap) / 3), h = 46, y = room.bottom - h;
    const cell = (i: number): Rect => ({ x: x0 + i * (w + gap), y, w, h });
    // the five manoeuvres in one row by the speed row (#97): under it where the car leaves room, else above it
    const n = PATROL_MOVES.length, mw = (W - 2 * x0 - (n - 1) * gap) / n, row = room.speedRow;
    const under = row ? row.y + row.h + gap : 0;
    const y1 = !row ? Math.min(room.top + 6, rig - TOUCH_MIN) : under + TOUCH_MIN <= rig ? under : row.y - gap - TOUCH_MIN;
    const moves = PATROL_MOVES.map((_, i) => ({ x: x0 + i * (mw + gap), y: y1, w: mw, h: TOUCH_MIN }));
    return { lights: cell(0), siren: cell(1), more: cell(2), moves };
  }
  const w = 78, h = TOUCH_MIN, y0 = room.bottom - 3 * h - 2 * gap, n = PATROL_MOVES.length;
  const cell = (i: number): Rect => ({ x: x0, y: y0 + i * (h + gap), w, h });
  const mw = Math.min(92, (W - 2 * (x0 + w + gap) - (n - 1) * gap) / n), x1 = W / 2 - (n * mw + (n - 1) * gap) / 2;
  // the banner stands at the right: a row that reaches it stays above it
  const y1 = Math.min(room.top + 6, rig - TOUCH_MIN, room.banner - 2 - TOUCH_MIN);
  return { lights: cell(0), siren: cell(1), more: cell(2), moves: PATROL_MOVES.map((_, i) => ({ x: x1 + i * (mw + gap), y: y1, w: mw, h: TOUCH_MIN })) };
}
