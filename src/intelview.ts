/**
 * The officer's sightings and registration checks as the screens show them (#65): which ship a check asks about, the
 * wording, what fits what, and where the markers go on the sector map. Words only ever say what fits, what differs and
 * what is not known: nothing here may suggest that a ship or its driver is guilty.
 */
import { LOOKUP, SHIP_KINDS, SHIP_LABEL, SIGHTING, UNKNOWN, compare, freshness, kmh, plateText, type Compared, type Description, type Registration, type Sighting } from './sim/sightings';

/** the keys: C checks the ship ahead and I opens the map on the answer or the sightings; on the map, S goes through the sightings */
export const CHECK_KEY = 'c', INTEL_KEY = 'i', NEXT_SIGHTING_KEY = 's';
/** how long the answer to a check, and a new sighting, stay on the driving screen */
export const ANSWER_MS = 10_000, NEWS_MS = 6000;
export const CAUTION = 'A match is not proof: other ships can fit it too.';

/** as much of a ship as choosing one to check needs */
export interface Near { id: number; x: number; y: number; h: number; type: string; isPlayer: boolean; livery: string; dead: boolean; seg: { road: string } }

/** the nearest ship ahead that can be looked up: on the officer's own carriageway, and a little inside the range so the answer still finds it there */
export function shipToCheck<T extends Near>(me: Near, ships: readonly T[]): T | null {
  let best: T | null = null, bd = LOOKUP.range - 25;
  const c = Math.cos(me.h), s = Math.sin(me.h);
  for (const v of ships) {
    if (v.id === me.id || v.dead || v.livery === 'patrol' || !(v.isPlayer || (SHIP_KINDS as readonly string[]).includes(v.type))) continue;
    if (v.seg.road !== me.seg.road || Math.cos(v.h - me.h) < 0.5) continue;
    const dx = v.x - me.x, dy = v.y - me.y, d = Math.hypot(dx, dy);
    if (dx * c + dy * s > 0 && d < bd) { best = v; bd = d; }
  }
  return best;
}

const trailers = (n: number) => `${n === 0 ? 'no' : n} trailer${n === 1 ? '' : 's'}`;
const known = (plate: string) => [...plate].some((c) => c !== UNKNOWN);
/** "silver tanker, 1 trailer, plate K?4 ??T": only what was made out */
export function descText(d: Description): string {
  const ship = [d.colour, d.kind ? SHIP_LABEL[d.kind] : 'ship'].filter(Boolean).join(' ');
  return [ship, d.trailers === null ? '' : trailers(d.trailers), known(d.plate) ? `plate ${plateText(d.plate)}` : 'plate not seen'].filter(Boolean).join(', ');
}
/** "50 s ago", "2 min 10 s ago" */
export function ageText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000)), m = Math.floor(s / 60);
  return `${m ? `${m} min ` : ''}${m && !(s % 60) ? '' : `${s % 60} s `}ago`;
}

export interface Match { id: number; fits: number; of: number }
/** the sightings a ship fits in every detail given, the fullest first */
export function matches(reg: Registration, list: readonly Sighting[]): Match[] {
  return list.map((s) => { const c = compare(s.desc, reg).filter((x) => x.fits !== null); return { id: s.id, fits: c.filter((x) => x.fits).length, of: c.length }; })
    .filter((m) => m.of > 0 && m.fits === m.of).sort((a, b) => b.of - a.of || b.id - a.id);
}
/** the driving screen's answer: what the ship is (a longer and a shorter way to say it), and which sighting it fits */
export function answerLines(reg: Registration, list: readonly Sighting[]): { ship: [string, string]; fit: string } {
  const m = matches(reg, list), p = plateText(reg.plate), kind = SHIP_LABEL[reg.kind];
  const fit = !list.length ? 'No sightings to compare' : !m.length ? 'Fits no sighting' : m.length === 1 ? `Fits sighting ${m[0].id} (${m[0].fits} of 4 details)` : `Fits ${m.length} sightings`;
  return { ship: [`${p} · ${reg.colour} ${kind}`, `${p} · ${kind}`], fit };
}

const NAME = { plate: 'Plate', kind: 'Type', colour: 'Colour', trailers: 'Trailers' } as const;
/** one row of a comparison: a sign and words, never a colour alone */
export function compareLine(c: Compared): string {
  if (c.fits === null) return `–  ${NAME[c.detail]}: ${c.ship} (not in the sighting)`;
  return c.fits ? `✓  ${NAME[c.detail]}: ${c.ship} fits ${c.said}` : `✗  ${NAME[c.detail]}: ${c.ship} differs from ${c.said}`;
}

export interface Card { title: string; sub: string; lines: string[] }
/** the card of a checked ship, against one sighting or none */
export function shipCard(reg: Registration, s: Sighting | null, nowMs: number): Card {
  const o = reg.offences[0], n = reg.offences.length;
  return {
    title: plateText(reg.plate), sub: `${reg.colour} ${SHIP_LABEL[reg.kind]}, ${trailers(reg.trailers)} · keeper: ${reg.keeper}`,
    lines: [
      n ? `Speed cameras, last 10 min: ${n}. Latest ${kmh(o.speed)} in a ${kmh(o.limit)} km/h limit, ${ageText(nowMs - o.atMs)}` : 'Speed cameras, last 10 min: none',
      ...(s ? [`Against sighting ${s.id}:`, ...compare(s.desc, reg).map(compareLine), CAUTION] : ['No sightings to compare']),
    ],
  };
}
/** the card of a sighting */
export function sightingCard(s: Sighting, nowMs: number, nameOf: (id: string) => string): Card {
  const age = nowMs - s.atMs, old = freshness(s, nowMs) === 'stale';
  return {
    title: `Sighting ${s.id}${s.pinned ? ' ★ pinned' : ''}`,
    sub: `${s.source === 'camera' ? 'Speed camera' : 'Report from the road'} · ${ageText(age)}${old ? ' (getting old)' : ''}`,
    lines: [
      `Seen: ${descText(s.desc)}`,
      `${s.source === 'camera' ? 'At' : 'Near here, on'} ${s.road}${s.towards ? `, towards ${s.towards}` : ''}`,
      ...(s.dest ? [`Said to be going to ${nameOf(s.dest)}`] : []),
      ...(s.speed !== null && s.limit !== null ? [`${kmh(s.speed)} km/h in a ${kmh(s.limit)} km/h limit`] : []),
      `Last seen place only. Gone in ${Math.max(0, Math.ceil((SIGHTING.goneMs - age) / 1000))} s`,
    ],
  };
}

export interface Marker { s: Sighting; x: number; y: number }
/** where the markers are drawn: at the place seen, moved along where another marker is already there. `px` is one screen pixel in world units */
export function markers(list: readonly Sighting[], px: number): Marker[] {
  const out: Marker[] = [], gap = MARKER_PX * 2 + 4;
  for (const s of [...list].sort((a, b) => a.id - b.id)) {
    let x = s.x;
    while (out.some((m) => Math.hypot(m.x - x, m.y - s.y) < (gap - 1) * px)) x += gap * px;
    out.push({ s, x, y: s.y });
  }
  return out;
}
/** a marker's radius on screen; a tap within a finger's reach of its middle picks it */
export const MARKER_PX = 13, MARKER_TAP_PX = 22;
export function markerAt(ms: readonly Marker[], x: number, y: number, px: number): Marker | null {
  let best: Marker | null = null, bd = MARKER_TAP_PX * px;
  for (const m of ms) { const d = Math.hypot(m.x - x, m.y - y); if (d <= bd) { best = m; bd = d; } }
  return best;
}
