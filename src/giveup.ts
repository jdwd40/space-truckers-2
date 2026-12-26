/**
 * Giving up a job (#104): what the confirmation says it costs, and where it is drawn. The cost is the authority's
 * (`Freight.cancel`, and `stand` for underworld standing); the pages are drawn in src/ui.ts.
 */
import type { Job } from './sim/rules';
import type { Rect } from './patrolhud';

export const GIVE_UP_KEY = 'g', GIVE_YES_KEY = 'y';
/** the job card's extra row, in pixels at HUD scale `u` */
export const giveRow = (u: number): number => Math.max(17, 24 * u);

/** why a job cannot be given up now, for the row that otherwise offers it; null when it can. The authority has the same rule */
export const giveBarred = (wanted: boolean, stopped: boolean): string | null => (wanted ? "Can't give up while wanted" : stopped ? "Can't give up during a stop" : null);

/** what giving `job` up costs now, for a driver whose underworld standing is `standing` */
export function giveUpLines(job: Job, standing: number): string[] {
  const loaded = job.stage !== 'pickup', x = job.illegal;
  const lines = [
    loaded ? 'The load aboard is written off.' : 'Nothing is aboard yet: the goods stay at the depot.',
    'It pays nothing and costs no money. Your rank stays.',
  ];
  if (x) {
    const now = Math.max(0, standing - (loaded ? x.lose : x.cancel));
    lines.push(`Underworld standing: ${standing} → ${now}.`);
  } else lines.push('Underworld standing is not affected.');
  return lines;
}

export interface GiveUpBox { panel: Rect; text: { x: number; y: number; w: number }; keep: Rect; give: Rect }

/** the width the words wrap to */
export const giveTextWidth = (W: number, H: number, u: number): number => (wide(W, H) ? Math.min(W - 16, 540) - 150 : panelWidth(W, H, u)) - 24;
/** a short screen on its side has the car half way up: the panel is wide and low, its buttons beside the words */
const wide = (W: number, H: number): boolean => W > H && H < 500;
const panelWidth = (W: number, H: number, u: number): number => (W < H ? W - 16 : Math.min(W - 16, Math.max(320, 340 * u)));

/** the confirmation for words `textH` high: at the top, over the cards and clear of the car */
export function giveUpBox(W: number, H: number, u: number, textH: number): GiveUpBox {
  const pad = 12, bh = 44, gap = 8;
  if (wide(W, H)) {
    const w = Math.min(W - 16, 540), h = Math.max(textH, 2 * bh + gap) + 16, x = (W - w) / 2, y = 4, bx = x + w - 138;
    return { panel: { x, y, w, h }, text: { x: x + pad, y: y + 8, w: w - 150 - 2 * pad }, keep: { x: bx, y: y + 8, w: 126, h: bh }, give: { x: bx, y: y + 8 + bh + gap, w: 126, h: bh } };
  }
  // the buttons start below the job card, so that a double press on the card lands on the words
  const w = panelWidth(W, H, u), x = W < H ? 8 : 14 * u, y = 94 * u, by = y + Math.max(textH + 2 * pad, 104 * u + giveRow(u) + 4), h = by - y + bh + pad, half = (w - 2 * pad - gap) / 2;
  return { panel: { x, y, w, h }, text: { x: x + pad, y: y + pad, w: w - 2 * pad }, keep: { x: x + pad, y: by, w: half, h: bh }, give: { x: x + pad + half + gap, y: by, w: half, h: bh } };
}
