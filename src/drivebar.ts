/**
 * The driving controls on an upright phone (#97). A single row of lane buttons, seven speed controls and the sat-nav is
 * wider than the screen, so they are stacked at the bottom, all below the vehicle: the speed buttons and Brake along
 * the edge; above them the lane buttons at the left, a smaller sat-nav at the right, and the limit sign and speed
 * read-out between; the patrol buttons above the lane buttons.
 */
import { patrolCompact, rigArea, type Rect } from './patrolhud';

export interface DriveBar {
  speeds: Rect[];
  brake: Rect;
  /** the two lane buttons, left then right */
  lanes: [Rect, Rect];
  /** the sat-nav disc */
  nav: { x: number; y: number; R: number };
  /** the speed limit sign (a circle in this square) and the speed read-out under it */
  limit: Rect;
  readout: Rect;
  /** the lowest the patrol buttons may reach */
  patrolBottom: number;
}

export const uprightPhone = (W: number, H: number): boolean => patrolCompact(W, H) && W < H;

export function driveBarLayout(W: number, H: number): DriveBar {
  // the shortest screens have only just room for three rows of finger-sized buttons under the vehicle
  const tight = H < 600, h = tight ? 44 : 46, edge = tight ? 2 : 4, stack = tight ? 1 : 4;
  const gap = 4, margin = 8, room = W - 2 * margin - 5 * gap;
  const w = Math.min(56, Math.floor(room / 6.4)), brakeW = Math.min(88, room - 5 * w);
  const x0 = (W - (5 * (w + gap) + brakeW)) / 2, y = H - edge - h;
  const above = y - stack;
  const rig = rigArea(W, H, false), D = Math.min(110, Math.round(W * 0.282), Math.floor(above - (rig.y + rig.h)));
  const R = Math.floor(D / 2), nav = { x: W - margin - R, y: above - R, R };
  const lane = (x: number): Rect => ({ x, y: above - h, w: 55, h });
  const lanes: [Rect, Rect] = [lane(11), lane(75)];
  // between the right lane button and the sat-nav
  const left = lanes[1].x + lanes[1].w + 4, mid = (left + nav.x - R - 4) / 2, sign = tight ? 24 : 28;
  return {
    speeds: [0, 1, 2, 3, 4].map((i) => ({ x: x0 + i * (w + gap), y, w, h })),
    brake: { x: x0 + 5 * (w + gap), y, w: brakeW, h },
    lanes, nav,
    limit: { x: mid - sign / 2, y: above - h, w: sign, h: sign },
    readout: { x: left, y: above - h + sign, w: nav.x - R - 4 - left, h: h - sign },
    patrolBottom: above - h - stack,
  };
}
