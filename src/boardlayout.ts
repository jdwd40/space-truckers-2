/** The job board's size and position (#58): which rows a screen gets, and a scale at which every row stays on screen. */

export interface BoardContent {
  /** job rows */
  jobs: number;
  /** a depot stock line stands under the header (a shared drive) */
  stock: boolean;
  /** lines in the delivery box: 0 when nothing was just delivered */
  delivered: 0 | 1 | 2;
  /** the button to illegal work stands in the footer (#63) */
  shady?: boolean;
}
/** sizes in board units: multiply by the scale */
export interface BoardLayout { narrow: boolean; u: number; rowH: number; headH: number; footH: number; sumH: number }

/** the space above and below the board, in pixels */
const EDGE = 6;
/** room kept for the stock line, which can wrap onto a second line */
export const STOCK_H = 46;

/** the board's full height in board units */
export function boardUnits(l: Omit<BoardLayout, 'u' | 'narrow'>, content: BoardContent): number {
  return l.headH + (content.stock ? STOCK_H : 0) + (l.sumH ? l.sumH + 12 : 0) + Math.max(content.jobs * l.rowH, 90) + l.footH;
}

/**
 * A narrow screen held upright gets taller rows at its own scale: at the HUD's scale the small print is unreadable. One on
 * its side keeps the wide rows, as it has no height to spare. Either way the board does not scroll, so its height limits the scale.
 */
export function boardLayout(W: number, H: number, hudScale: number, content: BoardContent): BoardLayout {
  const narrow = W < 640 && W < H;
  const l = { rowH: narrow ? 124 : 98, headH: narrow ? 128 : 86, footH: content.shady ? 62 : 44, sumH: [0, 40, 60][content.delivered] };
  const u = narrow ? Math.max(0.8, Math.min(1.2, W / 430)) : hudScale;
  return { ...l, narrow, u: Math.min(u, (H - 2 * EDGE) / boardUnits(l, content)) };
}
