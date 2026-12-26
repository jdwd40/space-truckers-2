/**
 * Traffic stops on the driving screen (#66): which vehicle an officer is dealing with, the choices they are offered, and
 * the card that guides both drivers. The authority decides everything (src/stops.ts); this is wording and placement. The
 * card says what to do and why it ended, never what anyone may have done.
 */
import { patrolPhoneLayout, rigArea, TOUCH_MIN, type PatrolRoom, type Rect } from './patrolhud';
import type { Near } from './intelview';
import { LOOKUP, SHIP_KINDS, SHIP_LABEL, type ShipKind } from './sim/sightings';
import { stopLine, type StopPlaceView, type StopView } from './sim/stop';

/** O opens the choices, and there takes the nearest place; with a stop open it ends it. T goes on to the next ship */
export const STOP_KEY = 'o', NEXT_SHIP_KEY = 't', FOLLOW_KEY = 'f', PLACE_KEYS = ['z', 'x', 'j'] as const;
/** a stop is not ended by a press this soon after it was ordered: it was meant for the choice before */
export const END_GUARD_MS = 1500;

export interface Ahead extends Near { lane: number; state: string }
const LEFT_ALONE = new Set(['police', 'tow']);
/** the vehicles ahead an officer can choose from, nearest first; those a stop can reach (within two lanes) before the others */
export function shipsAhead<T extends Ahead>(me: Ahead, ships: readonly T[]): T[] {
  const c = Math.cos(me.h), s = Math.sin(me.h), d = (v: T) => Math.hypot(v.x - me.x, v.y - me.y), far = (v: T) => Number(Math.abs(v.lane - me.lane) > 2);
  return ships.filter((v) => v.id !== me.id && !v.dead && v.livery !== 'patrol' && !LEFT_ALONE.has(v.type) && v.seg.road === me.seg.road && Math.cos(v.h - me.h) >= 0.5
    && (v.x - me.x) * c + (v.y - me.y) * s > 0 && d(v) < LOOKUP.range - 25).sort((a, b) => far(a) - far(b) || d(a) - d(b));
}
/** the one dealt with now: the officer's own choice while it is still ahead, else the nearest that can be checked, else the nearest */
export function shipChosen<T extends Ahead>(me: Ahead, ships: readonly T[], chosen: number | null): T | null {
  const list = shipsAhead(me, ships);
  return list.find((v) => v.id === chosen) ?? list.find(canCheck) ?? list[0] ?? null;
}
export const canCheck = (v: { type: string; isPlayer: boolean }): boolean => v.isPlayer || (SHIP_KINDS as readonly string[]).includes(v.type);
/** what a vehicle is called: what anybody can see of it */
export const shipName = (v: { type: string; isPlayer: boolean }): string => v.isPlayer ? 'rig' : SHIP_LABEL[v.type as ShipKind] ?? (v.type === 'bus' || v.type === 'taxi' || v.type === 'shuttle' ? v.type : 'small ship');

/** a distance; the number and its unit never part at the end of a line */
export const far = (d: number): string => (d >= 1000 ? `${(d / 1000).toFixed(1)}\u00a0km` : `${Math.round(d)}\u00a0m`);
/** a place on its button, in two short lines; `known` is false until the authority has answered for this ship */
export const placeFace = (p: StopPlaceView | undefined, known = true): string => (p ? `${p.kind === 'layby' ? 'Lay-by' : 'Shoulder'}\n${far(p.dist)}` : known ? 'No other\nplace' : 'Asking …');

export const openStop = (v: StopView | null): boolean => !!v && (v.state === 'ordered' || v.state === 'complying' || v.state === 'stopped');

const capital = (s: string): string => s && s[0].toUpperCase() + s.slice(1);
export interface StopCard { title: string; lines: string[]; /** the last line, which changes by the second */ clock: string; tone: number; /** the officer's button; null for the driver and once ended */ button: string | null }
/** a card's words from top to bottom, leaving out what it does not say */
export const cardWords = (c: { title: string; lines: readonly string[]; clock: string }): string[] => [c.title, ...c.lines, c.clock].filter((x) => !!x);
/** the guidance card, the same facts for both parties */
export function stopCard(v: StopView): StopCard {
  const you = v.role === 'driver', end = you ? null : v.state === 'stopped' ? 'Release' : 'Cancel stop';
  if (v.state === 'stopped') return { title: you ? 'Stopped' : 'Vehicle stopped', lines: [you ? 'Wait here for the officer' : 'Pull in behind it off the road'], clock: '', tone: 0x4fd68a, button: end };
  if (v.state !== 'ordered' && v.state !== 'complying') {
    const [head, ...why] = stopLine(v).split(': ');
    // (a release or an arrest says its reason here too, such as a wrongful arrest)
    return { title: head, lines: why.length ? [capital(why.join(': '))] : v.why ? [capital(v.why)] : [], clock: '', tone: v.state === 'released' ? 0x4fd68a : 0xffb04a, button: null };
  }
  const follow = v.dir === 'follow', p = v.place;
  const lines = follow ? [you ? 'Stop behind it when it stops off the road' : 'Get in front, lead it to a safe place and stop off the road']
    : p ? [`${p.name}, ${far(p.dist)}`, ...(you ? [p.kind === 'layby' ? 'Take the lay-by lane on the right and stop' : 'Move right onto the hard shoulder, then brake'] : [])]
    : ['The next safe place, none in reach yet'];
  const title = you ? (follow ? 'Police: follow the patrol car' : 'Police: pull over') : v.state === 'complying' ? 'Vehicle is pulling over' : follow ? 'Told to follow you' : 'Told to pull over';
  return { title, lines, clock: v.wait ? `Clock stopped: ${v.wait}` : follow ? '' : you ? `${v.leftS} s left` : `${v.leftS} s left to obey`, tone: 0x34d6ff, button: end };
}

/**
 * Where the card goes: over the sat-nav banner, which a driver told to stop does not need. A wide one has its button at
 * the right; on a phone on its side the banner is narrow, so the button goes under the words and the card grows upwards.
 */
export function stopCardLayout(W: number, H: number, banner: Rect, textH: (width: number) => number, button: boolean): { box: Rect; text: { x: number; y: number; w: number }; button: Rect | null } {
  const pad = 10, side = banner.w >= 260, bw = side ? 92 : banner.w - 2 * pad;
  const tw = banner.w - 2 * pad - (button && side ? bw + 8 : 0), th = textH(tw);
  const h = Math.max(banner.h, th + 2 * pad + (button && !side ? TOUCH_MIN + 6 : 0));
  const y = W < H ? Math.min(banner.y, rigArea(W, H, false).y - 2 - h) : banner.y + banner.h - h;
  const b = !button ? null : side ? { x: banner.x + banner.w - pad - bw, y: y + (h - TOUCH_MIN) / 2, w: bw, h: TOUCH_MIN } : { x: banner.x + pad, y: y + h - pad - TOUCH_MIN, w: bw, h: TOUCH_MIN };
  return { box: { x: banner.x, y, w: banner.w, h }, text: { x: banner.x + pad, y: y + pad, w: tw }, button: b };
}

/** the choices, in the order they are laid out */
export const SHIP_CHOICES = ['check', 'next', 'nearest', 'follow', 'place0', 'place1', 'place2'] as const;
export type ShipChoice = (typeof SHIP_CHOICES)[number];
/**
 * On a phone, two rows of four that leave the road ahead and the ship on it in view: upright, over the sat-nav banner;
 * on its side, above the lights and siren, left of the officer's own carriageway.
 */
export function choiceGrid(W: number, H: number, room: PatrolRoom): Rect[] {
  const gap = 4, x0 = 8, up = W < H, rows = 2, tall = 2 * TOUCH_MIN + rows;
  const w = up ? Math.min(120, (W - 2 * x0 - 3 * gap) / 4) : 68, x1 = up ? (W - 4 * w - 3 * gap) / 2 : x0;
  const y = up ? room.banner + (room.top - room.banner - tall) / 2 : Math.min(patrolPhoneLayout(W, H, room).lights.y - 6, rigArea(W, H, false).y) - tall;
  return Array.from({ length: 8 }, (_, i) => ({ x: x1 + (i % 4) * (w + gap), y: y + Math.floor(i / 4) * (TOUCH_MIN + rows), w, h: TOUCH_MIN }));
}
export function shipChoiceLayout(W: number, H: number, room: PatrolRoom): Record<ShipChoice, Rect> {
  const cells = choiceGrid(W, H, room);
  return Object.fromEntries(SHIP_CHOICES.map((k, i) => [k, cells[i]])) as Record<ShipChoice, Rect>;
}
