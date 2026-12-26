/**
 * The duty pay screens (#72): the running total on the officer's card and the duty statement. The authority does every
 * sum (docs/duty-pay.md); this only words them and says where they go.
 */
import { money } from './sim/rules';
import type { DutyRec, DutyStatement } from './sim/duty';

export interface Rect { x: number; y: number; w: number; h: number }
/** opens the statement while on duty */
export const DUTY_KEY = 'u';
const TOUCH = 44;

export const signed = (n: number): string => `${n < 0 ? '−' : '+'}${money(Math.abs(n))}`;
const rep = (n: number) => `rep ${n < 0 ? '−' : '+'}${Math.abs(n)}`;

/**
 * Where the card goes, in the job card's place. On the narrowest screens the MAP button reaches down over that place, so
 * the card stops short of it and says less.
 */
export function dutyCardBox(W: number, u: number, short: boolean): Rect & { narrow: boolean } {
  const x = 14 * u, mapLeft = W - 386 * u, narrow = x + 300 * u > mapLeft;
  return { x, y: 94 * u, w: narrow ? mapLeft - 3 - x : 300 * u, h: short ? 41 : 80 * u, narrow };
}

/** the officer's card: the shift's total, and whether time is counting. `short` for a phone, where a line holds little */
export function dutyCard(s: DutyRec | null, short: boolean, narrow = false): { title: string; sub: string; paused: boolean } {
  // (nothing yet, or the last shift's statement still held while the new one is on its way)
  if (!s || s.endedMs !== null) return { title: 'On duty', sub: 'Pay starts with your time on duty', paused: false };
  const title = `${narrow ? 'Pay' : 'Duty pay'} ${signed(s.total)}`;
  if (s.counting) return { title, sub: short ? `Counting · ${rep(s.reputation)}` : `Time is counting · ${rep(s.reputation)}\nTap for the statement (${DUTY_KEY.toUpperCase()})`, paused: false };
  const why = s.why ?? 'time is stopped';
  return { title, sub: short ? `Not counting${narrow ? '\n' : ': '}${why.replace(/^no control used for (\d+) minutes$/, 'idle $1 min').replace(/^you are not connected$/, 'offline')}` : `Not counting: ${why}\nTap for the statement (${DUTY_KEY.toUpperCase()})`, paused: true };
}

/** how long the card says a shift is over, before the job card comes back */
export const OVER_MS = 60_000;
/** the card once a shift has ended: its total, and the way to the statement. Nothing opens over a moving truck */
export function overCard(s: DutyStatement, short: boolean, narrow = false): { title: string; sub: string; paused: boolean } {
  return { title: `${narrow ? 'Over' : 'Shift over'} ${signed(s.total)}`, sub: short ? 'Statement ▸' : `Statement ▸  (${DUTY_KEY.toUpperCase()})`, paused: false };
}

/** one row of a statement: the words, what it paid and what it did to reputation */
export interface Row { text: string; pay: string; rep: string }

export interface Sheet {
  title: string;
  /** base pay apart from adjustments, then the total */
  head: Row[];
  /** each adjustment in plain words, oldest first */
  rows: Row[];
  foot: string[];
}

export function dutySheet(s: DutyStatement | DutyRec, ago = 0): Sheet {
  const live = s.endedMs === null;
  const title = live ? 'This shift so far' : ago ? `Shift ${ago + 1} back` : 'Shift statement';
  const rows: Row[] = [];
  if (s.adjustment) rows.push({ text: 'Poor reputation: taken off your salary', pay: signed(s.adjustment), rep: '' });
  if (s.earlier) rows.push({ text: `${s.earlier} earlier entries, counted in the totals`, pay: '', rep: '' });
  for (const l of s.lines) rows.push({ text: l.text, pay: l.pay ? signed(l.pay) : '—', rep: l.reputation ? rep(l.reputation) : '' });
  const head: Row[] = [
    { text: `Base pay, ${s.paidMin - s.dueMin} min on duty`, pay: money(s.base), rep: '' },
    { text: 'Adjustments', pay: signed(s.total - s.base), rep: '' },
    { text: 'Total for the shift', pay: signed(s.total), rep: rep(s.reputation) },
  ];
  const foot: string[] = [];
  if (live && s.dueMin) foot.push(`${s.dueMin} min more on duty, not paid yet`);
  if ('wallet' in s) foot.push(`Officer wallet ${money(s.wallet)} · reputation ${s.standing < 0 ? '−' : ''}${Math.abs(s.standing)}`);
  if ('why' in s && live && s.why) foot.push(`Not counting: ${s.why}`);
  if (!rows.length) rows.push({ text: 'No adjustments this shift', pay: '', rep: '' });
  return { title, head, rows, foot };
}

export type SheetButton = 'older' | 'newer' | 'prev' | 'next' | 'close';
export interface SheetLayout {
  panel: Rect;
  /** text sizes: a phone is never given less than 12 px */
  font: number;
  title: { x: number; y: number };
  head: Rect[];
  /** where the adjustments are listed, and how tall each of them is */
  list: Rect; rowH: number; perPage: number;
  foot: Rect;
  buttons: Partial<Record<SheetButton, Rect>>;
  pages: number;
}

/** where the statement goes: the buttons asked for, and as many adjustments a page as the screen has room for */
export function dutyLayout(W: number, H: number, rows: number, shifts: number, footLines: number): SheetLayout {
  const font = Math.max(12, Math.min(16, Math.round(Math.min(W / 90, H / 50))));
  const pad = 12, pw = Math.min(W - 16, 560), x = (W - pw) / 2;
  const lineH = font + 8, rowH = 2 * font + 10, titleH = font + 16, footH = footLines * (font + 5) + 6;
  const fixed = pad + titleH + 3 * lineH + 8 + footH + pad;
  const wide = pw >= 500;
  const buttonsH = (paged: boolean) => { const n = (shifts > 1 ? 2 : 0) + (paged ? 2 : 0) + 1; return (wide || n === 1 ? 1 : Math.ceil((n - 1) / 2) + 1) * (TOUCH + 6); };
  const room = (paged: boolean) => Math.max(1, Math.floor((H - 16 - fixed - buttonsH(paged)) / rowH));
  const paged = rows > room(false);
  const perPage = Math.min(rows, room(paged)), pages = Math.max(1, Math.ceil(rows / perPage));
  const ph = fixed + perPage * rowH + buttonsH(paged), y = Math.max(8, (H - ph) / 2);
  const ix = x + pad, iw = pw - 2 * pad;
  let cy = y + pad;
  const title = { x: ix, y: cy }; cy += titleH;
  const head = [0, 1, 2].map((i) => ({ x: ix, y: cy + i * lineH, w: iw, h: lineH }));
  cy += 3 * lineH + 8;
  const list = { x: ix, y: cy, w: iw, h: perPage * rowH }; cy += list.h;
  const foot = { x: ix, y: cy + 4, w: iw, h: footH - 4 }; cy += footH;
  const keys: SheetButton[] = [...(shifts > 1 ? ['older', 'newer'] as const : []), ...(paged ? ['prev', 'next'] as const : [])];
  const buttons: SheetLayout['buttons'] = {};
  if (wide) {
    const all: SheetButton[] = [...keys, 'close'], bw = (iw - (all.length - 1) * 6) / all.length, w = Math.min(160, bw), x0 = x + pw / 2 - (all.length * w + (all.length - 1) * 6) / 2;
    all.forEach((k, i) => { buttons[k] = { x: x0 + i * (w + 6), y: cy, w, h: TOUCH }; });
  } else {
    const bw = (iw - 6) / 2;
    keys.forEach((k, i) => { buttons[k] = { x: ix + (i % 2) * (bw + 6), y: cy + Math.floor(i / 2) * (TOUCH + 6), w: bw, h: TOUCH }; });
    buttons.close = { x: ix, y: cy + Math.ceil(keys.length / 2) * (TOUCH + 6), w: iw, h: TOUCH };
  }
  return { panel: { x, y, w: pw, h: ph }, font, title, head, list, rowH, perPage, foot, buttons, pages };
}

/** the buttons under the HQ desk's panel, whose bottom edge is `bottom`: `n` of them side by side */
export function deskButtons(W: number, H: number, bottom: number, n: number): Rect[] {
  const h = TOUCH, w = Math.min(200, (W - 24 - (n - 1) * 8) / n), y = Math.min(bottom + 8, H - h - 4), x = (W - n * w - (n - 1) * 8) / 2;
  return Array.from({ length: n }, (_, i) => ({ x: x + i * (w + 8), y, w, h }));
}
