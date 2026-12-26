/**
 * What an on-duty officer is told about ships (#65): sightings, and the answer to a registration lookup. Pure data, the
 * comparison between the two, and lines of text: the authority fills the records (src/intel.ts), the wire carries them
 * and the officer's screens print them. Nothing here says, or depends on, what a ship carries.
 *
 * Controls: `{ k: 'lookup', ship }`, `{ k: 'pin', id, on }` and `{ k: 'dismiss', id }`. A sighting never carries a ship
 * id: it can be driven to, and only a ship found on the road can be looked up or stopped.
 */
import { SPEEDS } from '../speeds';

/** ships sightings and lookups are about: cargo ships. A driver's truck is described as a `rig` */
export const SHIP_KINDS = ['van', 'rig', 'tanker', 'long', 'train'] as const;
export type ShipKind = (typeof SHIP_KINDS)[number];
export const SHIP_LABEL: Record<ShipKind, string> = { van: 'van', rig: 'rig', tanker: 'tanker', long: 'long hauler', train: 'road train' };

export const SIGHTING = {
  /** a sighting is fresh until this old, then stale, and is gone at `goneMs` */
  freshMs: 60_000, goneMs: 180_000,
  /** how many an officer is shown at once: pinned ones first, then the newest */
  most: 12,
  /** a report's place is rounded to this along its road */
  roundTo: 1000,
} as const;
export const LOOKUP = {
  /** how near a ship must be, on the officer's own carriageway */
  range: 450,
  /** between one officer's lookups */
  everyMs: 2000,
  /** camera offences this recent are on the answer */
  offencesMs: 600_000,
} as const;
export const CAMERA = {
  /** over the posted limit by more than this is an offence, whatever cab the ship has */
  tolerance: 24,
  fine: 100,
} as const;

/** a plate is six characters; one a sighting does not give is this */
export const UNKNOWN = '?';
/** "KX4 19T" */
export const plateText = (p: string) => `${p.slice(0, 3)} ${p.slice(3)}`;

/** what was made out of a ship: null, or a plate of six `?`, for a part not given */
export interface Description { kind: ShipKind | null; colour: string | null; trailers: number | null; plate: string }

export interface Sighting {
  id: number;
  source: 'camera' | 'report';
  /** world time it was seen, in milliseconds: the snapshot's `tick` times 20 is now */
  atMs: number;
  /** where: exact for a camera, rounded to `SIGHTING.roundTo` for a report; `h` is the way it was heading, in radians */
  x: number; y: number; h: number;
  /** the carriageway, and the station it leads to */
  road: string; towards: string | null;
  /** where it was said to be going, by station id; reports only, and not always right */
  dest: string | null;
  desc: Description;
  /** its speed and the posted limit, in world units a second; cameras only */
  speed: number | null; limit: number | null;
  pinned: boolean;
}
export interface IntelRec { sightings: Sighting[] }

/** what a registration lookup returns: public facts of record, the same whatever is aboard */
export interface Registration {
  plate: string; kind: ShipKind; colour: string; trailers: number;
  /** a haulage firm, or the driver's public name */
  keeper: string;
  /** passing a camera too fast in the last ten minutes, newest first. Evidence of speeding only */
  offences: { atMs: number; road: string; speed: number; limit: number }[];
}

export const freshness = (s: { atMs: number }, nowMs: number): 'fresh' | 'stale' | 'gone' =>
  nowMs - s.atMs < SIGHTING.freshMs ? 'fresh' : nowMs - s.atMs < SIGHTING.goneMs ? 'stale' : 'gone';

export type Detail = 'plate' | 'kind' | 'colour' | 'trailers';
/** one line of a comparison: what the sighting says, what the ship is, and whether they fit; null where it says nothing */
export interface Compared { detail: Detail; said: string | null; ship: string; fits: boolean | null }

/** a sighting's description against a ship's registration. A fit is no proof: other ships can fit it too */
export function compare(d: Description, r: Registration): Compared[] {
  const known = [...d.plate].some((c) => c !== UNKNOWN);
  const line = (detail: Detail, said: string | null, ship: string): Compared => ({ detail, said, ship, fits: said === null ? null : said === ship });
  return [
    { detail: 'plate', said: known ? plateText(d.plate) : null, ship: plateText(r.plate), fits: known ? [...d.plate].every((c, i) => c === UNKNOWN || c === r.plate[i]) : null },
    line('kind', d.kind && SHIP_LABEL[d.kind], SHIP_LABEL[r.kind]),
    line('colour', d.colour, r.colour),
    line('trailers', d.trailers === null ? null : String(d.trailers), String(r.trailers)),
  ];
}

const CAB = ['white', 'blue', 'orange', 'green', 'yellow', 'violet'], HEAVY = ['charcoal', 'maroon', 'dark blue', 'brown', 'dark green', 'dark purple'];
/** the colour a cargo ship is drawn in, in words (src/render.ts); `driver` for a driver's own truck */
export const colourOf = (kind: ShipKind, variant: number, driver = false): string =>
  driver ? 'red' : kind === 'tanker' ? 'silver' : (kind === 'long' || kind === 'train' ? HEAVY : CAB)[variant] ?? 'white';

/** a speed as the driver's own display shows it */
export const kmh = (v: number) => Math.round(v * 4.5);

/** a driver's own camera fine: `limit` in world units a second */
export interface CameraFine { fine: number; speed: number; limit: number }
/** what the driver is told */
export const cameraLine = (c: CameraFine): string =>
  `Speed camera: ${c.fine ? `${c.fine} fine` : 'no money to take a fine from'}. You were doing ${kmh(c.speed)} km/h where the limit is ${kmh(c.limit)} km/h.`;

/** whether a ship passing a camera at `v` under posted limit `limit` (an index into SPEEDS) is over it */
export const overLimit = (v: number, limit: number) => v > SPEEDS[limit] + CAMERA.tolerance;
