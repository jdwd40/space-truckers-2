/**
 * Pursuits as the screens show them (#69): the suspect's card, which says why and what they can do about it, and the
 * officer's line, card and map entry, which say where the suspect was last seen, how long ago and by what. The authority
 * decides everything (src/pursuit.ts); this is wording and placement. Nothing here says what anyone may be carrying.
 */
import type { Card } from './intelview';
import { far, type StopCard } from './stopview';
import { blockLine, engineLine, supportLines, unitsAfter } from './supportview';
import type { PursuitView, SeenBy } from './sim/pursuit';

/** the suspect gives themselves up, at rest */
export const SURRENDER_KEY = 'y';
export const MAX_LEVEL = 5;

const capital = (s: string): string => s && s[0].toUpperCase() + s.slice(1);
const BY: Record<SeenBy, string> = { patrol: 'a patrol car', camera: 'a camera', roadblock: 'a roadblock' };
/** a distance in steps of 100 */
const about = (d: number): string => far(Math.round(d / 100) * 100);
const secs = (s: number): string => (s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`);
/** "Seen 12 s ago by a camera": the last confirmed sighting, with its age and what made it */
export const seenText = (v: PursuitView): string => (v.seen ? `Seen ${v.seen.ageS ? `${secs(v.seen.ageS)} ago` : 'now'} by ${BY[v.seen.by]}` : 'Not seen yet');
/** the suspect has lost their connection: it is no escape, and they are still wanted when they are back */
const AWAY = 'Away: connection lost, still wanted';
const levelText = (v: PursuitView): string => `level ${v.level} of ${MAX_LEVEL}`;

/** the suspect's own pursuit, and those an officer is shown */
export const ownPursuit = (list: readonly PursuitView[]): PursuitView | null => list.find((v) => v.role === 'suspect') ?? null;
/** the warning this officer gave and may still call off */
export const ownWarning = (list: readonly PursuitView[]): PursuitView | null => list.find((v) => v.role === 'officer' && v.state === 'warning') ?? null;
/** the pursuits an officer can join, the one whose ship is in sight first, then the highest level, then the freshest sighting */
export const wantedList = (list: readonly PursuitView[]): PursuitView[] => list.filter((v) => v.role === 'officer' && v.state === 'wanted')
  .sort((a, b) => Number(b.ship !== null) - Number(a.ship !== null) || b.level - a.level || (a.seen?.ageS ?? 1e9) - (b.seen?.ageS ?? 1e9) || a.id - b.id);

/** how far the edge of the search area is in a straight line; negative outside it */
export const toEdge = (v: PursuitView, me: { x: number; y: number }): number => (v.area ? v.area.r - Math.hypot(me.x - v.area.x, me.y - v.area.y) : 0);

export interface PursuitCard extends Omit<StopCard, 'button'> { /** what the button does; null with none */ button: 'surrender' | 'callOff' | null; /** the pursuit whose support the officer's two buttons ask for */ asks?: PursuitView; /** the button can be used now */ live: boolean; /** 0 to 1, or null with nothing to measure */ bar: number | null }

/** the suspect's card. `rest`: their ship stands still, so they can give themselves up where they are */
export function suspectCard(v: PursuitView, me: { x: number; y: number }, rest: boolean, passed = false): PursuitCard {
  const none = { button: null, live: false, bar: null };
  if (v.state === 'ended') {
    const cost = v.charge ? [`Fleeing cost you ¢${v.charge}`] : [];
    const [title, lines, good] = v.end === 'complied' ? ['You stopped in time', ['Wait here for the officer'], true] as const
      : v.end === 'escaped' ? ['You got away', ['You are no longer wanted'], true] as const
      : v.end === 'surrendered' ? ['You gave yourself up', cost, false] as const
      : v.end === 'stopped' ? ['You have been stopped', cost, false] as const
      : v.end === 'cancelled' ? ['Warning called off', ['You are free to go'], true] as const
      : ['The pursuit is over', ['You are no longer wanted'], true] as const;
    return { title, lines: [...lines], clock: '', tone: good ? 0x4fd68a : 0xffb04a, ...none };
  }
  if (v.state === 'warning') return { title: 'Last warning: stop now', lines: rest ? [...(v.wait ? [] : [capital(v.why)]), 'Give up, or pull off the road'] : [capital(v.why), 'Stop off the road, on the shoulder or in a lay-by'], clock: v.wait ? `Clock stopped: ${v.wait}` : `${v.leftS} s before you are wanted`, tone: 0xff7a5a, button: rest ? 'surrender' : null, live: rest, bar: null };
  // what is done to their ship and to their road comes before what they knew already
  const engine = engineLine(v.support), block = passed ? null : blockLine(v.support, me);
  const out = v.outS > 0, edge = Math.round(toEdge(v, me) / 50) * 50; // (in steps, so the card is not drawn afresh every frame)
  return {
    title: `Wanted: ${levelText(v)}`,
    // (beside the sat-nav on a phone held sideways there is room for four short lines, or three and a bar)
    lines: out ? [engine ?? block ?? 'Outside the area: stay unseen'] : [engine ?? (rest ? 'Give up, or get away unseen' : 'Leave the area unseen, or stop'), block ?? capital(v.raised ?? v.why)],
    clock: out ? `${v.outS} of ${v.needS} s unseen` : `${edge > 0 ? `${far(edge)} to its edge` : 'At its edge'}${unitsAfter(v.support)}`, tone: 0xff7a5a,
    button: 'surrender', live: rest, bar: out ? Math.min(1, v.outS / v.needS) : null,
  };
}

/** the officer's card for a warning they gave: why, the time left, and the way to call it off */
export function warningCard(v: PursuitView): PursuitCard {
  return { title: 'Final warning given', lines: [capital(v.why)], clock: v.away ? 'Away: connection lost' : v.wait ? `Clock stopped: ${v.wait}` : `${v.leftS} s left to stop`, tone: 0xffb04a, button: 'callOff', live: true, bar: null };
}
/** the pursuit an officer is on: the first of `wantedList` that is in sight, or in whose search area they are; on a dispatch call only one in sight takes the place of the call's card or the way there */
export const pursuitNear = (list: readonly PursuitView[], me: { x: number; y: number }, onCall = false): PursuitView | null => wantedList(list).find((v) => v.ship !== null || (!onCall && toEdge(v, me) > 0)) ?? null;
/** the officer's card for it (#70): the help on it, with a button for each thing they can ask for */
export function chaseCard(v: PursuitView): PursuitCard {
  return { title: `Pursuit: ${levelText(v)}`, lines: v.away ? ['Away: connection lost'] : supportLines(v.support), clock: '', tone: 0xffb04a, button: null, live: true, bar: null, asks: v };
}
/** the officer's two lines on the driving screen for a pursuit that is on */
export const pursuitStrip = (v: PursuitView, away: number): string => `Wanted: ${levelText(v)}${v.away ? ' · away' : v.ship !== null ? ' · in sight' : ''}\n${seenText(v)}${v.ship !== null ? '' : `, ${about(away)}`}`;
/** the pursuit whose end an officer is told of; not once a newer one runs, such as a driver who stopped and drove off again */
export const endedFor = (list: readonly PursuitView[]): PursuitView | null => list.find((v) => v.role === 'officer' && v.state === 'ended' && !list.some((o) => o.state === 'wanted' && o.id > v.id)) ?? null;
/** and for one that has just ended */
export const endedStrip = (v: PursuitView): string => `Pursuit over\n${v.end === 'escaped' ? 'The suspect got away' : v.end === 'surrendered' ? 'The suspect gave up' : v.end === 'stopped' ? 'The suspect was stopped' : v.end === 'complied' ? 'The driver stopped in time' : v.end === 'cancelled' ? 'Warning called off' : 'Nobody is after it now'}`;
/** its row in the officer's list on the map */
export const pursuitRow = (v: PursuitView, away: number): string => `Wanted ship, ${levelText(v)} · ${about(away)}${v.away ? ' · away' : ''}\n${seenText(v)}`;
/** and its card there */
export function pursuitCard(v: PursuitView, away: number): Card {
  return {
    title: `Wanted ship: ${levelText(v)}`, sub: capital(v.why),
    lines: [`${seenText(v)}, ${about(away)} from you`, ...(v.raised ? [`Raised: ${v.raised}`] : []), `Search area: ${far(v.area?.r ?? 0)} round that place`, ...(v.away ? [] : supportLines(v.support)), v.away ? AWAY : v.ship !== null ? 'In sight: marked on the road' : 'Last seen place only, not where it is now'],
  };
}
