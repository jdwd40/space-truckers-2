/**
 * The career page of the Police HQ desk (#73): rank, what the next one still needs, and what each vehicle can do and why
 * it is locked. The authority sends all of it (docs/careers.md); this only words it and says where it goes.
 */
import type { CareerGoal, CareerView, GoalId } from './sim/career';
import type { FleetChoice } from './sim/fleet';
import type { Rect } from './dutyview';

/** opens the career page from the HQ desk */
export const CAREER_KEY = 'c';

const GOAL_WORDS: Record<GoalId, string> = {
  minutes: 'Paid minutes on duty', reputation: 'Professional reputation', inspections: 'Inspections completed',
  motorists: 'Motorists helped', collisions: 'Collisions attended', captures: 'Criminals caught',
};

export function goalLine(g: CareerGoal): { text: string; mark: string; met: boolean } {
  const met = g.have >= g.need;
  return { text: `${GOAL_WORDS[g.id]}: ${g.have} of ${g.need}`, mark: met ? '✓ met' : `✗ ${g.need - g.have} to go`, met };
}

export type Tone = 'good' | 'head' | 'plain' | 'open' | 'locked' | 'met' | 'missing';
/** one thing on the page, never split over two: a line, maybe with a mark at its right, and maybe more words under it */
export interface Block { text: string; mark?: string; more?: string; tone: Tone }

export function careerBlocks(c: CareerView, fleet: FleetChoice[], reputation: number): Block[] {
  const out: Block[] = [];
  if (c.promoted?.length) out.push({ text: `★ Promoted to ${c.promoted[c.promoted.length - 1]}`, more: 'Your new rank is yours to keep.', tone: 'good' });
  out.push({ text: `Rank: ${c.rank}`, more: `Professional reputation ${reputation < 0 ? '−' : ''}${Math.abs(reputation)}`, tone: 'head' });
  if (c.next) {
    out.push({ text: `Next rank: ${c.next}`, more: 'Every goal is needed. You are promoted on arriving at this desk.', tone: 'head' });
    for (const g of c.goals) { const l = goalLine(g); out.push({ text: l.text, mark: l.mark, tone: l.met ? 'met' : 'missing' }); }
  } else out.push({ text: 'You hold the top rank.', tone: 'plain' });
  out.push({ text: 'Department vehicles', tone: 'head' });
  for (const f of fleet) out.push({
    text: f.name, mark: f.locked ? 'Locked' : '✓ Open',
    more: `${f.ability ?? 'All basic police work'}${f.locked ? `\nLocked: ${f.locked}` : ''}`, tone: f.locked ? 'locked' : 'open',
  });
  return out;
}

/** which blocks go on which page, in order: as many as fit, and at least one */
export function paginate(heights: number[], room: number, gap: number): number[][] {
  const pages: number[][] = [];
  let used = 0;
  heights.forEach((h, i) => {
    if (!pages.length || used + gap + h > room) { pages.push([i]); used = h; }
    else { pages[pages.length - 1].push(i); used += gap + h; }
  });
  return pages;
}

export type CareerButton = 'prev' | 'next' | 'back';
export interface CareerLayout { panel: Rect; font: number; title: { x: number; y: number }; body: Rect; buttons: Record<CareerButton, Rect> }

/** a page of its own, so that nothing on the desk has to shrink: text of 12 px or more, buttons of 44 px */
export function careerLayout(W: number, H: number): CareerLayout {
  const font = Math.max(12, Math.min(16, Math.round(Math.min(W / 90, H / 45))));
  const pad = 12, pw = Math.min(W - 16, 560), ph = Math.min(H - 16, 640), x = (W - pw) / 2, y = (H - ph) / 2;
  const titleH = font + 18, by = y + ph - pad - 44, bw = (pw - 2 * pad - 12) / 3;
  const button = (i: number): Rect => ({ x: x + pad + i * (bw + 6), y: by, w: bw, h: 44 });
  return {
    panel: { x, y, w: pw, h: ph }, font, title: { x: x + pad, y: y + pad },
    body: { x: x + pad, y: y + pad + titleH, w: pw - 2 * pad, h: by - 8 - (y + pad + titleH) },
    buttons: { prev: button(0), next: button(1), back: button(2) },
  };
}

/** a locked vehicle's reason in a few words, for a desk row too small for the whole of it: "Locked: Sergeant, reputation 35" */
export function shortLock(locked: string): string {
  const rank = /needs rank (.+?) \(/.exec(locked)?.[1], rep = /needs professional reputation (\d+)/.exec(locked)?.[1];
  const what = [rank, rep && `reputation ${rep}`].filter(Boolean).join(', ');
  return what ? `Locked: ${what}` : 'Locked';
}

/** the size of that line: the desk's small print, and never under 12 px */
export const lockSize = (u: number): number => Math.max(12, Math.round(12 * u));

/**
 * Where a locked row of the desk puts its name and reason, in a row `h` high from `top`. The whole reason stays in its
 * usual place (30 units down) while it ends inside the row; otherwise the short line goes under the name, the two
 * centred in the row.
 */
export function lockedRow(top: number, h: number, u: number, nameH: number, fullH: number, shortH: number): { short: boolean; nameY: number; lineY: number } {
  if (30 * u + fullH <= h) return { short: false, nameY: top + 8 * u, lineY: top + 30 * u };
  const nameY = top + Math.max(0, (h - nameH - shortH) / 2);
  return { short: true, nameY, lineY: nameY + nameH };
}
