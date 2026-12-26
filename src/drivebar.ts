/**
 * Where the speed buttons, Brake and the speed limit sign go on an upright phone (#97). There the bottom of the screen
 * belongs to the lane buttons, the sat-nav and the patrol buttons, and a row of seven controls is wider than the screen,
 * so the speed row stands on its own, full width, between the sat-nav banner and the player's vehicle.
 */
import { patrolCompact, rigArea, type Rect } from './patrolhud';

export interface DriveBar {
  speeds: Rect[];
  brake: Rect;
  /** the speed limit sign (a circle in this square), at the left edge beside the road ahead of the vehicle */
  limit: Rect;
  /** the row the buttons fill, for the controls that must keep off it */
  row: Rect;
  /** the middle of the speed read-out, under the row */
  readout: { x: number; y: number };
}

export const uprightPhone = (W: number, H: number): boolean => patrolCompact(W, H) && W < H;

/**
 * `bannerBottom` is the sat-nav banner's lower edge. The row sits above the view's accident framing where there is room
 * for that, never over the banner, and always clear of the vehicle as it is framed while driving.
 */
export function driveBarLayout(W: number, H: number, bannerBottom: number): DriveBar {
  const gap = 4, margin = 8, h = 46, sign = 36;
  const room = W - 2 * margin - 5 * gap;
  const w = Math.min(56, Math.floor(room / 6.4)), brakeW = Math.min(88, room - 5 * w);
  const total = 5 * (w + gap) + brakeW, x0 = (W - total) / 2;
  const lowest = rigArea(W, H, false).y - 18 - h;
  const y = Math.min(lowest, Math.max(bannerBottom + 4, rigArea(W, H, true).y - 4 - h));
  return {
    speeds: [0, 1, 2, 3, 4].map((i) => ({ x: x0 + i * (w + gap), y, w, h })),
    brake: { x: x0 + 5 * (w + gap), y, w: brakeW, h },
    limit: { x: margin, y: y + h + 4, w: sign, h: sign },
    row: { x: x0, y, w: total, h },
    readout: { x: W / 2, y: y + h + 9 },
  };
}
