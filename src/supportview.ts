/**
 * Pursuit support as the screens show it (#70): what is coming for the suspect, and for the officer what is on the
 * pursuit and the two things they can ask for, each with the reason when it cannot be had. The authority decides
 * everything (src/support.ts); this is wording. Every line fits in one row beside the sat-nav on a phone held sideways.
 */
import { kmh } from './sim/sightings';
import { far } from './stopview';
import type { PursuitView, SupportDo, SupportView } from './sim/pursuit';

/** F asks for a roadblock and Z for the immobiliser, while the pursuit's card is up (at a stop the letters are checks) */
export const SUPPORT_KEY: Record<SupportDo, string> = { roadblock: 'f', immobilise: 'z' };
const NAME: Record<SupportDo, string> = { roadblock: 'Roadblock', immobilise: 'Immobiliser' };

const patrols = (n: number): string => `${n} patrol${n === 1 ? '' : 's'}`;

/** what holds the suspect's engine, or is about to; null with nothing */
export function engineLine(s: SupportView | undefined): string | null {
  const i = s?.immobiliser;
  if (!i) return null;
  if (i.caught) return 'Engine held: pull over now';
  if (i.inS > 0) return `Engine slows in ${i.inS} s: pull over`;
  return s!.cap !== undefined ? `Engine at ${kmh(s!.cap)} km/h max, ${i.leftS} s` : `Engine slowed, ${i.leftS} s left`;
}
/** the roadblock on the suspect's way, how far off it is in a straight line and its time; null with none */
export function blockLine(s: SupportView | undefined, me: { x: number; y: number }): string | null {
  const b = s?.roadblock;
  if (!b) return null;
  const away = far(Math.round(Math.hypot(b.x - me.x, b.y - me.y) / 100) * 100);
  return b.inS > 0 ? `Roadblock ${away} off, up in ${b.inS} s` : `Roadblock ${away} off, ${b.leftS} s left`;
}
/** near enough to a roadblock to tell from which side of it the driver is that they have gone by */
const BY = 600;
/** whether the roadblock at `b` is behind the driver at `me` heading along `to`; further off the road may bend, so what `was` known stands */
export function blockPassed(was: boolean, b: { x: number; y: number }, me: { x: number; y: number }, to: { x: number; y: number }): boolean {
  const x = b.x - me.x, y = b.y - me.y;
  return Math.hypot(x, y) > BY ? was : x * to.x + y * to.y < 0;
}
/** " · 2 patrols": the AI units after the suspect, behind another fact */
export const unitsAfter = (s: SupportView | undefined): string => (s?.units ? ` · ${patrols(s.units)}` : '');

/** the officer's lines: the units on the pursuit, and where the roadblock is */
export function supportLines(s: SupportView | undefined): string[] {
  if (!s) return [];
  return [s.unitsWanted ? `Patrol units on it: ${s.units} of ${s.unitsWanted}` : 'Patrol units join from level 2', ...(s.roadblock ? [`Roadblock on ${s.roadblock.road}`] : [])];
}

/** why something cannot be asked for, in the few letters a button has; the whole reason is told when it is pressed */
export function shortWhy(why: string): string {
  const wait = /(\d+) s$/.exec(why);
  if (wait) return `wait ${wait[1]} s`;
  for (const [has, says] of [['Heavy response', 'at level 4'], ['Interceptor', 'wrong car'], ['wanted level 3', 'at level 3'], ['has been used', 'used'], ['get closer', 'get closer'], ['no room', 'no room'], ['away', 'away']]) if (why.includes(has)) return says;
  return 'not now';
}
/** how wide a support button is beside the words: its lines are longer than those of the other cards */
export const SUPPORT_W = 104;
/** a button for `what`: its two lines, and whether it can be asked for now */
export function supportFace(what: SupportDo, s: SupportView | undefined): { label: string; live: boolean } {
  const b = s?.roadblock, i = s?.immobiliser, why = s?.can ? s.can[what] : 'not now';
  const now = what === 'roadblock' ? b && (b.inS > 0 ? `up in ${b.inS} s` : `${b.leftS} s left`) : i && (i.caught ? 'holding it' : i.inS > 0 ? `in ${i.inS} s` : `${i.leftS} s left`);
  return { label: `${NAME[what]}\n${now || (why === null ? 'ready' : shortWhy(why))}`, live: why === null };
}
/** what an officer is told on pressing for something that cannot be had now; null when it can */
export function supportRefusal(what: SupportDo, v: PursuitView): string | null {
  const why = v.support?.can ? v.support.can[what] : 'not now';
  return why === null ? null : `${NAME[what]}: ${why}`;
}
