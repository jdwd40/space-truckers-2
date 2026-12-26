/**
 * Dispatch calls as the officer's screens show them (#71): the list and the card on the sector map, the line on the
 * driving screen, and the card at the scene. The authority decides everything (src/dispatch.ts); this is wording and
 * placement.
 */
import { CALL_NAMES, type CallMine, type CallType, type CallView, type DispatchRec } from './sim/dispatch';
import type { Card } from './intelview';
import type { StopCard } from './stopview';
import { far } from './stopview';

/** J opens the calls (on the map: the list); at a scene G arranges recovery and X hands the call back; on the map Enter accepts */
export const CALL_KEY = 'j', ASSIST_KEY = 'g', HANDBACK_KEY = 'x', ACCEPT_KEY = 'enter';
/** how long a new call stands on the driving screen */
export const CALL_NEWS_MS = 8000;
/** the most rows the list shows: the most urgent, which come first */
export const LIST_MAX = 5;

const capital = (s: string): string => s && s[0].toUpperCase() + s.slice(1);
const where = (c: CallView): string => (c.towards ? `${c.road} towards ${c.towards}` : c.road);
/** "4.2 km by road", or that there is no way */
export const awayText = (d: number | null): string => (d === null ? 'No way there from here' : `${far(d)} by road`);
const short = (d: number | null): string => (d === null ? 'no way there' : far(d));
/** who is on a call, the officer themselves as "you" */
export function respondersText(c: CallView, me: string): string {
  const names = c.responders.map((r) => (r.kind === 'officer' && r.name === me ? 'you' : r.kind === 'unit' ? r.name.replace(/^u(?=\d+$)/, 'Unit ') : r.name));
  return names.length ? names.join(', ') : 'nobody yet';
}

/** the list's title and one row per call, most urgent first */
export function callList(rec: DispatchRec, me: string, away: (c: CallView) => number | null, /** wanted ships (#69), which stand first */ wanted: { id: number; label: string }[] = []): { title: string; sub: string; rows: { id: number; label: string; wanted?: true }[] } {
  const first = wanted.slice(0, 2), shown = rec.calls.slice(0, LIST_MAX - first.length), more = rec.calls.length + wanted.length - shown.length - first.length;
  return {
    title: wanted.length ? `Calls: ${rec.calls.length + wanted.length}, ${wanted.length} wanted` : rec.calls.length ? `Dispatch calls: ${rec.calls.length}` : 'No dispatch calls',
    sub: !rec.calls.length && !wanted.length ? 'New calls are told on the road' : `Most urgent first${more > 0 ? `, ${more} more not shown` : ''}`,
    rows: [...first.map((w) => ({ ...w, wanted: true as const })), ...shown.map((c) => ({ id: c.id, label: `P${c.priority} ${CALL_NAMES[c.type]}${rec.mine?.id === c.id ? ' (yours)' : ''} · ${short(away(c))}\n${c.road} · ${respondersText(c, me)}` }))],
  };
}

const TASK: Record<CallType, string> = {
  collision: 'To do: stand behind the wreck with lights on to secure it',
  stranded: 'To do: stop behind the ship with lights on and arrange recovery',
  traffic: 'To do: hold behind the queue with lights on until it clears',
};
/** one call's card on the map */
export function callCard(c: CallView, mine: CallMine | null, me: string, away: number | null): Card {
  const own = mine?.id === c.id ? mine : null;
  return {
    title: `P${c.priority} ${CALL_NAMES[c.type]}${own ? ': your call' : ''}`, sub: where(c),
    lines: [
      awayText(away), `Responding: ${respondersText(c, me)}`,
      ...(own ? [`${own.step}${own.leftS > 0 ? ` · ${own.leftS} s left` : ''}`, ...(own.lead ? [] : ['A patrol unit is coming too: you join it'])] : [TASK[c.type]]),
      ...(!own && mine ? ['You are on another call'] : []),
    ],
  };
}

/** the driving screen's two lines for the officer's own call on the way to it (and while something else has the card's place) */
export function mineStrip(c: CallView, m: CallMine, away: number | null): string {
  const clock = m.leftS > 0 ? ` · ${m.leftS} s` : '';
  return `${CALL_NAMES[c.type]}${m.stage === 'travel' ? ` · ${short(away)}` : ''}${clock}\n${m.step.split(': ')[0]}`;
}
/** and for a call that has just come in */
export const newsStrip = (c: CallView, away: number | null): string => `New call: P${c.priority} ${CALL_NAMES[c.type]}\n${short(away)} · ${c.road}`;
export const waitingStrip = (n: number): string => `${n} dispatch call${n === 1 ? '' : 's'} open\nNone is yours`;

/** whether recovery can be arranged now: the authority's step says what is still missing, if anything */
export const canAssist = (c: CallView, m: CallMine): boolean => c.type === 'stranded' && m.stage === 'act' && !m.step.includes(': ');
/** whether the officer has done what earns the credit: at a queue only once they have managed it for long enough */
export function partDone(rec: DispatchRec | null): boolean {
  const m = rec?.mine, c = m && rec!.calls.find((x) => x.id === m.id);
  return !!m && m.stage === 'hold' && (c?.type !== 'traffic' || (m.progress ?? 0) >= 1);
}
export type SceneButton = 'assist' | 'handback';
/** the card at the scene, over the sat-nav banner: what to do, how far along it is, the time left; null on the way there */
export function sceneCard(c: CallView, m: CallMine): (Omit<StopCard, 'button'> & { buttons: SceneButton[]; /** 0 to 1, or null with nothing to measure */ bar: number | null }) | null {
  if (m.stage === 'travel') return null;
  // the authority's step is "what: how" or "what is done. what now"
  const cut = m.step.match(/^(.*?)(?:: |\. )(.*)$/), queue = c.type === 'traffic';
  const title = queue ? 'Manage the queue' : cut ? cut[1] : m.step, lines = [queue ? m.step : cut ? capital(cut[2]) : 'You are in place: press the button'];
  const bar = (m.stage === 'act' || queue) && m.progress > 0 && m.progress < 1 ? m.progress : null, pc = bar === null ? '' : `${Math.round(bar * 100)}%`;
  const clock = queue ? (pc ? `${pc} of the time that counts` : m.progress >= 1 ? 'Long enough to count' : '') : [pc && `${pc} secured`, m.leftS > 0 && `${m.leftS} s left`].filter(Boolean).join(' · ');
  return { title, lines, clock, tone: m.stage === 'hold' && !queue ? 0x4fd68a : 0x34d6ff, buttons: c.type === 'stranded' && m.stage === 'act' ? ['assist', 'handback'] : ['handback'], bar };
}

const DONE: Record<CallType, string> = { collision: 'collision cleared', stranded: 'stranded ship recovered', traffic: 'queue cleared' };
/** the line when a service is recorded */
export function serviceLine(type: CallType, tookS: number): string {
  const m = Math.floor(tookS / 60), s = Math.round(tookS % 60);
  return `Service recorded: ${DONE[type]} in ${m ? `${m} min${s ? ` ${s} s` : ''}` : `${s} s`}`;
}

// ------------------------------------------------------------------ on the map

/** a call's tag hangs under its place, clear of the waypoint's pin over it; in screen pixels */
export const TAG = { w: 34, h: 24, drop: 20 };
export interface Tag { c: CallView; /** the middle of the tag, in world units */ x: number; y: number }
/** where the tags go: under the place, moved along where another tag already is. `px` is one screen pixel in world units */
export function callTags(calls: readonly CallView[], px: number): Tag[] {
  const out: Tag[] = [];
  for (const c of calls) {
    const y = c.y + (TAG.drop + TAG.h / 2) * px; let x = c.x;
    while (out.some((t) => Math.abs(t.x - x) < (TAG.w + 3) * px && Math.abs(t.y - y) < (TAG.h + 3) * px)) x += (TAG.w + 4) * px;
    out.push({ c, x, y });
  }
  return out;
}
/** the tag a tap at a world point picks, within a finger's reach of its middle */
export function tagAt(tags: readonly Tag[], x: number, y: number, px: number): Tag | null {
  const d = (t: Tag) => Math.hypot(t.x - x, t.y - y), near = tags.filter((t) => Math.abs(t.x - x) <= 22 * px && Math.abs(t.y - y) <= 22 * px);
  return near.sort((a, b) => d(a) - d(b))[0] ?? null;
}

/**
 * The sat-nav's words where the way leads to a place on the road and not to a dock, which has no name there; and for an
 * officer with nowhere set, who has no jobs to look for.
 */
export function navWords<T extends { title: string; sub: string }>(nav: T, patrol: boolean, call: CallType | null): T {
  if (nav.title.trim() === 'Dock at') return { ...nav, ...(call ? { title: CALL_NAMES[call], sub: 'Stop behind it' } : { title: 'Your waypoint' }) };
  return patrol && nav.title === 'Free roam' ? { ...nav, title: 'On patrol', sub: 'Dispatch calls: J, or on the map' } : nav;
}
