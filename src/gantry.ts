import { clamp } from './geom';

/** how opaque an overhead gantry is while the player's own rig is under it (#90): the rig shows through, the text still reads */
export const GANTRY_FADED = 0.35;
/** world units of approach (and departure) over which a gantry eases between solid and faded */
export const GANTRY_EASE = 140;
/** the most a gantry's opacity may change in a second: slower than this at any driving speed, so it only smooths a sudden change of deck */
const FADE_RATE = 6;

/** an overhead gantry: where it stands, the heading of the road under it, its deck and how far it reaches across (to the road's right) and along */
export interface Gantry { x: number; y: number; h: number; level: number; left: number; right: number; halfDepth: number }
/** one unit of a rig: its centre, length and the deck it is on */
export interface RigUnit { x: number; y: number; L: number; lvl: number }

/** distance from the rig to being under the gantry; 0 while any unit is under it, Infinity when no unit is on its deck */
export function gantryGap(g: Gantry, units: RigUnit[]): number {
  const ch = Math.cos(g.h), sh = Math.sin(g.h);
  let gap = Infinity;
  for (const u of units) {
    if (u.lvl !== g.level) continue;
    const dx = u.x - g.x, dy = u.y - g.y, across = -sh * dx + ch * dy;
    gap = Math.min(gap, Math.max(0, Math.abs(ch * dx + sh * dy) - u.L / 2 - g.halfDepth, g.left - across, across - g.right));
  }
  return gap;
}

/** Opacity for a gap: set by where the rig is, not by time, so it is the same at any speed or frame rate and never pops. */
export function gantryAlpha(gap: number): number {
  const k = clamp(gap / GANTRY_EASE, 0, 1);
  return GANTRY_FADED + (1 - GANTRY_FADED) * k * k * (3 - 2 * k);
}

/** the next opacity from the current one, at most FADE_RATE a second */
export function easeGantry(current: number, target: number, dt: number): number {
  return current + clamp(target - current, -FADE_RATE * dt, FADE_RATE * dt);
}
