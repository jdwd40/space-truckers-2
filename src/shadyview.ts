/**
 * What a driver reads about illegal work (#63): the words and the page sizes. The offers, terms and standing are the
 * authority's (src/underworld.ts), and arrive for their own driver only. The word ILLEGAL and a warning sign mark every
 * such job, never colour alone; and nothing here says or hints that there may be contacts the driver has not met.
 */
import type { Job } from './sim/rules';
import type { IllicitView } from './underworld';
import type { UnderworldRec } from './multiplayer/protocol';

/** how long the take button waits after its page is on screen: a second tap meant for the page before does nothing */
export const TAKE_DELAY = 700;
/**
 * Whether a press may take the offer, or choose from the job board just after coming back to it. Both times are the browser's: when the page was drawn (null: not yet) and when the
 * finger or key went down. The game's own clock will not do: it stands still during a slow frame, so on a slow phone the
 * wait could be over before the page was ever seen.
 */
export const mayTake = (shown: number | null, pressed: number): boolean => shown !== null && pressed - shown >= TAKE_DELAY;
/** how much taller the job card is for an illegal load, in HUD units: the cards under it move down by as much */
export const CARD_EXTRA = 28;
export const MARK = '⚠ ILLEGAL';

const RISK = { 1: 'low', 2: 'medium', 3: 'high' } as const;
export const riskText = (x: IllicitView): string => `${RISK[x.risk]} risk (${x.risk} of 3)`;
export const sourceText = (x: IllicitView): string => (x.source === 'market' ? 'Black market' : x.source === 'contact' ? `Contact: ${x.contactName ?? 'unnamed'}` : 'Off the books');

/** the marked button under the legal jobs, or null when there is nothing for this driver to open */
export function stripText(illegal: Job[], standing: number, money: (n: number) => string, keys: boolean): string | null {
  const key = keys ? ' (I)' : '';
  if (illegal.length) return `${MARK} work here: ${illegal.length} · up to ${money(Math.max(...illegal.map((j) => j.pay)))}${key} ▸`;
  return standing > 0 ? `Underworld standing ${standing}${key} ▸` : null;
}

/** the driver's own standing, and the contacts who already deal with them */
export function standingLine(u: UnderworldRec | null, nameOf: (id: string) => string): string {
  const met = u?.contacts ?? [];
  return `Underworld standing ${u?.standing ?? 0}` + (met.length ? ` · Contacts: ${met.map((c) => `${c.name} (${nameOf(c.station)})`).join(', ')}` : '');
}

/** what to tell the driver when their standing goes up, or null */
export function standingNews(was: UnderworldRec | null, now: UnderworldRec | null, nameOf: (id: string) => string): string | null {
  if (!was || !now || now.standing <= was.standing) return null;
  const met = now.contacts.filter((c) => !was.contacts.some((x) => x.id === c.id));
  return `Underworld standing ${now.standing} (+${now.standing - was.standing})` + met.map((c) => ` · ${c.name} at ${nameOf(c.station)} will deal with you now`).join('');
}

/** what the papers of a load say, against what is aboard */
export function papersText(x: IllicitView): string {
  const says = `${x.declared.label} ×${x.declared.qty}`;
  return x.manifest === 'forged' ? `Forged: they say ${says}` : `They admit to only ${says}`;
}
/** the job card's extra line while the load is on the rig, or on its way to it */
export const cardLine = (x: IllicitView): string => `Illegal · papers say ${x.declared.label} ×${x.declared.qty}`;

/** everything the driver should know before they agree, as label and text */
export function reviewLines(job: Job, x: IllicitView, t: { from: string; to: string; run: string; pay: string }): [string, string][] {
  return [
    ['Pay', t.pay],
    ['Risk', `${riskText(x)} · ${sourceText(x)}`],
    ['Aboard', `${x.truth.label} ×${x.truth.qty}${x.compartment ? ', in a hidden compartment' : ''}`],
    ['Papers', papersText(x)],
    ['Run', `${job.remote ? `Collect at ${t.from}, deliver to ${t.to}` : `Loads here, deliver to ${t.to}`} · ${t.run}`],
    ['Delivered', `Standing +${x.gain}. The pay does not count towards your trucker rank`],
    ['If it fails', `No pay, standing −${x.lose}`],
  ];
}

// ------------------------------------------------------------------ page sizes, in board units (see boardlayout.ts)

export interface ShadyLayout { narrow: boolean; u: number; w: number; h: number; pad: number; headH: number; rowH: number; footH: number }
const EDGE = 6, HEAD = 104, FOOT = 72;
/** the review's text size and line height, and the width of its label column */
export const REVIEW = { size: 15, line: 20, gap: 7, label: 98 };

function page(W: number, H: number, hud: number, rowH: number, body: (inner: number, narrow: boolean) => number): ShadyLayout {
  const narrow = W < 640 && W < H, pad = narrow ? 12 : 20;
  // a smaller scale makes the page wider in units, so fewer lines wrap: two passes settle it
  let u = narrow ? Math.max(0.8, Math.min(1.2, W / 430)) : hud, w = 0, h = 0;
  const top = u;
  for (let i = 0; i < 2; i++) {
    w = Math.min(W / u - (narrow ? 16 : 40), 720);
    h = HEAD + body(w - 2 * pad, narrow) + FOOT;
    u = Math.min(top, (H - 2 * EDGE) / h);
  }
  w = Math.min(W / u - (narrow ? 16 : 40), 720);
  return { narrow, u, w, h, pad, headH: HEAD, rowH, footH: FOOT };
}

/** the list of illegal offers */
export function listLayout(W: number, H: number, hud: number, offers: number): ShadyLayout {
  const rowH = W < 640 && W < H ? 124 : 98;
  return page(W, H, hud, rowH, () => Math.max(1, offers) * rowH);
}

/** how many lines `s` takes in `width` units, on the generous side */
export const linesOf = (s: string, width: number): number => Math.max(1, Math.ceil((s.length * REVIEW.size * 0.6) / (width * 0.92)));
/** the review of one offer */
export function reviewLayout(W: number, H: number, hud: number, lines: [string, string][]): ShadyLayout {
  return page(W, H, hud, 0, (inner) => lines.reduce((n, [, s]) => n + linesOf(s, inner - REVIEW.label) * REVIEW.line + REVIEW.gap, 0));
}
