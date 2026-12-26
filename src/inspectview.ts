/**
 * Roadside inspections and arrests on the driving screen (#67, #68): the officer's choices at a stopped vehicle, the
 * record of what was declared and found, the question before an arrest, and the driver's card. The authority decides
 * everything (src/inspect.ts, src/arrest.ts); this is wording and placement. Nothing here says what a check could have
 * missed: a clear check is told as clear, and no more.
 */
import { ARREST } from './arrest';
import { DUTY } from './duty';
import { money } from './sim/rules';
import { TOUCH_MIN, type Rect } from './patrolhud';
import type { StopCard } from './stopview';
import { CHECK_LABEL, GROUNDS, doneLine, type CheckKind, type DriverInspection, type OfficerInspection, type TakeOver } from './sim/inspection';
import { SHIP_LABEL } from './sim/sightings';

/** the choices, in the order they are laid out; on a phone the last goes back to the record */
export const INSPECT_CHOICES = ['papers', 'cargo', 'scan', 'deep', 'handOver', 'release', 'arrest', 'back'] as const;
export type InspectChoice = (typeof INSPECT_CHOICES)[number];
export const INSPECT_KEY: Record<InspectChoice, string> = { papers: 'z', cargo: 'x', scan: 'j', deep: 'f', handOver: 'g', release: 'o', arrest: 'y', back: 't' };
const isCheck = (k: InspectChoice): k is CheckKind => k in CHECK_LABEL;

/** whether a choice can be made now */
export function choiceLive(k: InspectChoice, v: OfficerInspection): boolean {
  if (isCheck(k)) return v.can.includes(k);
  return k !== 'arrest' || !v.blocked;
}
/** a choice on its button, in two short lines: what it does, or why it cannot be made */
export function choiceFace(k: InspectChoice, v: OfficerInspection): string {
  if (k === 'handOver') return v.handingOver ? 'Keep\nthis stop' : 'Hand\nover';
  if (k === 'release') return 'Release';
  if (k === 'arrest') return 'Arrest …';
  if (k === 'back') return 'Findings';
  const name = { papers: 'Papers', cargo: 'Cargo', scan: 'Scan', deep: 'Deep scan' }[k];
  if (v.done.some((d) => d.check === k)) return `${name}\ndone`;
  if (v.running?.check === k) return `${name}\n${v.running.paused ? 'paused' : 'under way'}`;
  if (k === 'cargo' && !v.done.some((d) => d.check === 'papers')) return `${name}\nafter papers`;
  if (v.running) return `${name}\nwait`;
  if (k === 'scan' && v.done.some((d) => d.check === 'deep')) return `${name}\ncovered`;
  if (k === 'scan' && v.can.includes('deep')) return `${name}\nuse deep`;
  if (k === 'deep' && !v.blocked && !v.can.includes(k)) return `${name}\nneeds a unit`;
  return `${name}\ncheck`;
}

const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);
/** the officer's record: the check under way, what is declared beside what was found, and background apart from both */
export function recordCard(v: OfficerInspection, me: string, nameOf: (station: string) => string): StopCard {
  const r = v.running, lines: string[] = [];
  if (r?.paused) lines.push(`Waiting: ${r.paused}`);
  else if (!r && v.blocked) lines.push(`To check it: ${v.blocked}`);
  else if (!r && !v.done.length) lines.push('Choose a check, or release it');
  if (v.handingOver) lines.push('Offered to other officers');
  if (v.declared) lines.push(`Declared: ${v.declared.cargo}${v.declared.to ? ` for ${nameOf(v.declared.to)}` : ''}`);
  for (const d of v.done) lines.push(`${GROUNDS.includes(d.code) ? 'EVIDENCE' : 'Found'}: ${d.text}${d.by === me ? '' : ` (${d.by})`}`);
  if (v.done.length) lines.push(v.grounds ? 'This evidence supports an arrest' : 'No finding supports an arrest');
  const g = v.registration;
  if (g) lines.push(`Registered: ${g.plate}, ${g.colour} ${SHIP_LABEL[g.kind]}, ${g.keeper}`);
  const past = [...(v.stopsBefore ? [`stopped ${times(v.stopsBefore)} in the last half hour`] : []), ...(g?.offences.length ? [`caught speeding ${times(g.offences.length)}`] : [])];
  if (past.length) lines.push(`Background, not evidence: ${past.join('; ')}`);
  return { title: r ? `${CHECK_LABEL[r.check]}: ${r.paused ? 'paused' : `${r.leftS} s left`}` : v.grounds ? 'Evidence found' : 'Vehicle stopped', lines, clock: '', tone: v.grounds ? 0xffb04a : 0x4fd68a, button: null };
}
/** the driver's card: the check under way, and whether each finished one was clear */
export function driverCard(v: DriverInspection): StopCard {
  const r = v.running;
  return {
    title: r ? `${CHECK_LABEL[r.check]}: ${r.paused ? 'paused' : `${r.leftS} s left`}` : 'Stopped',
    lines: [r?.paused ? `Waiting: ${r.paused}` : r ? 'The officer is checking your ship. Wait here' : 'Wait here for the officer', ...v.done.map(doneLine)],
    clock: '', tone: 0x4fd68a, button: null,
  };
}
/** the offer of a stop that another officer has left or handed over */
export const takeOverCard = (t: TakeOver): StopCard => ({ title: 'Stop to take over', lines: [`Held by ${t.by}. Finished checks come with it`], clock: '', tone: 0x34d6ff, button: 'Take over' });

/** the question before an arrest: what it rests on, and what it does */
export const arrestAsk = (v: OfficerInspection): string[] => (v.grounds
  ? ['Arrest this driver?', `Evidence: ${v.discrepancies.join('; ')}.`, 'The illegal load is confiscated.']
  : ['Arrest without evidence?', 'No finding supports an arrest.', `It would be a wrongful arrest: the driver goes free, you lose ${ARREST.wrongful} professional reputation and up to ${money(DUTY.wrongful.pay)} of your pay, and it goes on your record.`]);

/** what an arrest cost its driver, as the two lines on the depot's board */
export const arrestCost = (fine: string): [string, string] => [`Arrested: fined ${fine}, back at the depot`, `Load confiscated · contract unpaid · reputation −${ARREST.legit}`];

/** the lines on each page of a card with `room` for text under its title; a page holds at least one line */
export function pagesOf(heights: readonly number[], room: number, gap = 3): number[][] {
  const pages: number[][] = [[]];
  let used = 0;
  heights.forEach((h, i) => {
    if (pages[pages.length - 1].length && used + h > room) { pages.push([]); used = 0; }
    pages[pages.length - 1].push(i); used += h + gap;
  });
  return pages;
}

/**
 * The card of a stopped vehicle, over the sat-nav banner: `n` buttons at the right of a wide one, or side by side under
 * the words of a narrow one, which grows upwards. `room` is the height left for the words, the title among them.
 */
export function recordLayout(W: number, H: number, u: number, banner: Rect, n: number, side = 84): { width: number; room: number; box: (textH: number) => Rect; buttons: (box: Rect) => Rect[] } {
  const pad = 8, gap = 4, wide = banner.w >= 260, bw = wide ? side : (banner.w - 2 * pad - (n - 1) * gap) / Math.max(1, n), end = banner.y + banner.h;
  const col = n * TOUCH_MIN + (n - 1) * gap, under = !wide && n ? TOUCH_MIN + gap : 0;
  const most = W < H * 0.8 ? banner.h : Math.max(end - 200 * u, 126);
  return {
    width: banner.w - 2 * pad - (wide && n ? bw + 6 : 0), room: most - 2 * pad - under,
    box: (textH) => { const h = Math.min(most, Math.max(banner.h, textH + 2 * pad + under, wide ? col + 2 * pad : 0)); return { x: banner.x, y: end - h, w: banner.w, h }; },
    buttons: (box) => Array.from({ length: n }, (_, i) => (wide
      ? { x: box.x + box.w - pad - bw, y: box.y + (box.h - col) / 2 + i * (TOUCH_MIN + gap), w: bw, h: TOUCH_MIN }
      : { x: box.x + pad + i * (bw + gap), y: box.y + box.h - pad - TOUCH_MIN, w: bw, h: TOUCH_MIN })),
  };
}
