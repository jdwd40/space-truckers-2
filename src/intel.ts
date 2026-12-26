/**
 * Sightings, registrations and speed cameras on the authority (#65): kept as `intel`. Rules, and what each role is told:
 * docs/intel.md. What goes on the wire is `src/sim/sightings.ts`.
 *
 * What a client is told never depends on what a ship carries. The one place guilt is read is `tip`, to choose which ship
 * a report is about; the report says the same things, at the same times, of either kind.
 */
import type { Crime } from './crime';
import type { Hauliers } from './hauliers';
import type { Camera, Network } from './network';
import type { WorldSystem } from './multiplayer/lifecycle';
import type { Officer } from './patrols';
import { Rng } from './sim/rng';
import { LOOKUP, SHIP_KINDS, SIGHTING, UNKNOWN, colourOf, overLimit, type Description, type Registration, type ShipKind, type Sighting } from './sim/sightings';
import { SPEEDS } from './speeds';
import type { Traffic, Veh } from './traffic';

export const INTEL = {
  /** seconds between reports while an officer is on the road, and how late each arrives */
  tipEveryS: [30, 50], tipLateS: [10, 40],
  /** the share of reports that are about a ship carrying something it should not (approved by the lead, #65) */
  tipGuilty: 0.5,
  /** plate characters a sighting gives */
  plateSeen: 3,
  /** of reports: how many leave a part out, name a destination, and name the right one */
  partMissing: 1, destGiven: 0.5, destRight: 0.75,
  /** the share of AI cargo ships that speed, and how far over the limit they cruise, as a multiple of it */
  speeders: 0.04, speederHaste: [1.15, 1.25],
  /** an officer's own record of lookups */
  lookupsKept: 20,
} as const;

const LETTERS = 'ABCDEFGHJKLMNPRSTUVWXYZ', DIGITS = '0123456789';
const FIRMS = ['Longreach Haulage', 'Farside Freight', 'Nine Moons Carriers', 'Tidewell Transport', 'Halden & Daughters', 'Outer Ring Logistics', 'Marrow Lane Cartage', 'Bright Anchor Lines', 'Owner-driver'];
/** a camera is passed by crossing this much road around it: more than any ship covers in one update */
const WINDOW = 60;

/** a driver's own ship, as this system needs it */
export interface IntelDriver { key: string; name: string; veh: Veh; road: boolean; officer: boolean; dest: string | null }
export interface IntelWorld {
  net: Network; traffic: Traffic; hauliers: Hauliers; crime: Crime;
  officers(): Officer[];
  drivers(): IntelDriver[];
  /** a driver passed `cam` too fast: false if this is a crossing already dealt with */
  crossed(key: string, cam: Camera, speed: number, limit: number): boolean;
}

interface Offence { atMs: number; road: string; speed: number; limit: number }
/** what the registry holds about one ship */
interface Entry { plate: string; keeper: string; offences: Offence[] }
type Open = Omit<Sighting, 'pinned'> & { ship: Veh | null; pins: Set<string>; dismissed: Set<string> };
type SavedSighting = Omit<Sighting, 'pinned'> & { pins: string[]; dismissed: string[] };
export interface IntelCheckpoint { v: number; next: number; sightings: SavedSighting[]; drivers: [string, Entry][]; hauliers: [string, Entry][] }
export const INTEL_VERSION = 1;

const secret = () => globalThis.crypto.getRandomValues(new Uint32Array(1))[0];
const isKind = (t: string): t is ShipKind => (SHIP_KINDS as readonly string[]).includes(t);

export class Intel implements WorldSystem {
  readonly name = 'intel';
  /** goes up whenever any officer's list may have changed */
  v = 1;
  private open: Open[] = [];
  private due: { dueMs: number; s: Open }[] = [];
  private next = 1;
  private drivers = new Map<string, Entry>();
  private hauls = new Map<string, Entry>();
  private ships = new WeakMap<Veh, Entry>();
  private plates = new Set<string>();
  /** ships just short of each camera at the last step */
  private short: Set<Veh>[];
  private fresh: Veh[] = [];
  private tipIn: number | null = null;
  private asked = new Map<string, { lastMs: number; list: { atMs: number; ship: number; plate: string }[] }>();
  private readonly pace: Rng;

  /**
   * `entropy` draws plates, keepers and reports: secure numbers, as every client is told the world's seed. Which ships
   * speed is plain to see on the road, so that comes from the seed and the traffic stays the same for a seed.
   */
  constructor(private readonly world: IntelWorld, private readonly nowMs: () => number, seed: number, private readonly entropy: () => number = secret, private readonly speeders: number = INTEL.speeders) {
    this.pace = new Rng((seed ^ 0x5e3d1e55) >>> 0);
    this.short = world.net.cameras.map(() => new Set());
    const add = world.traffic.onAdd;
    world.traffic.onAdd = (v) => { add(v); if (isKind(v.type)) this.fresh.push(v); };
  }

  // ---------- time ----------

  step(ms: number): void {
    this.admit();
    this.cameras();
    const now = this.nowMs();
    const officers = this.world.officers().some((o) => o.road);
    if (!officers) this.tipIn = null;
    else {
      this.tipIn = (this.tipIn ?? this.between(INTEL.tipEveryS) * 1000) - ms;
      if (this.tipIn <= 0) { this.tipIn = this.between(INTEL.tipEveryS) * 1000; this.tip(now); }
    }
    for (const d of this.due) if (d.dueMs <= now) { d.s.id = this.next++; this.open.push(d.s); this.v++; }
    if (this.due.some((d) => d.dueMs <= now)) this.due = this.due.filter((d) => d.dueMs > now);
    this.expire(now);
  }
  quietStep(): void { this.expire(this.nowMs()); }

  private expire(now: number): void {
    if (!this.open.some((s) => now - s.atMs >= SIGHTING.goneMs)) return;
    this.open = this.open.filter((s) => now - s.atMs < SIGHTING.goneMs); this.v++;
  }

  /** a few of the ships made since the last step are in a hurry: whatever they carry, which is not looked at here */
  private admit(): void {
    if (!this.fresh.length) return;
    for (const v of this.fresh.splice(0)) {
      const speeds = this.pace.next() < this.speeders, haste = this.pace.rand(...INTEL.speederHaste);
      if (speeds && !v.dead && v.state === 'drive') { v.haste = haste; v.vDes = Math.max(v.vDes, SPEEDS[SPEEDS.length - 1] * haste); }
    }
  }

  // ---------- cameras: #37's rule ----------

  /**
   * Each ship is checked once, as it passes, against the posted limit and a fixed tolerance. The same for every cab, and
   * for AI and human drivers alike; a police shift is exempt.
   */
  private cameras(): void {
    const { net } = this.world;
    net.cameras.forEach((cam, i) => {
      const before = this.short[i], now = new Set<Veh>();
      for (const v of cam.seg.veh) {
        const d = v.s - cam.s;
        if (d < -WINDOW || d >= WINDOW || v.dead) continue;
        if (d < 0) now.add(v);
        else if (before.has(v)) this.pass(cam, v);
      }
      this.short[i] = now;
    });
  }

  private pass(cam: Camera, v: Veh): void {
    const limit = cam.seg.limitAt(cam.s);
    if (!overLimit(v.v, limit)) return;
    const driver = v.isPlayer ? this.world.drivers().find((d) => d.veh === v) : undefined;
    if (v.isPlayer ? !driver || !driver.road || driver.officer : !isKind(v.type)) return;
    if (driver && !this.world.crossed(driver.key, cam, v.v, limit)) return;
    const at = this.nowMs(), where = this.world.net.describeCarriageway(cam.seg), speed = Math.round(v.v), lim = SPEEDS[limit];
    const entry = this.entryOf(v);
    entry.offences = [{ atMs: at, road: where.carriageway, speed, limit: lim }, ...entry.offences.filter((o) => at - o.atMs < LOOKUP.offencesMs)];
    this.open.push({
      id: this.next++, source: 'camera', atMs: at, x: Math.round(cam.x), y: Math.round(cam.y), h: this.heading(cam.seg, cam.s),
      road: where.carriageway, towards: where.towards, dest: null, desc: this.describe(v, false), speed, limit: lim,
      ship: v, pins: new Set(), dismissed: new Set(),
    });
    this.v++;
  }

  // ---------- reports ----------

  /**
   * Somebody reports a ship. A human driver is as likely to be reported as any one ship on the road, and what they
   * carry is not known here: a report shows by its colour that it is about a human, so it must not say more. Of the
   * reports about AI ships half are about one with something to hide and half about one without, so a report is worth
   * following up and proves nothing. Every draw is made whichever it is.
   */
  private tip(now: number): void {
    const { traffic, crime } = this.world, drivers = this.world.drivers();
    const guilty: { v: Veh; dest: string | null }[] = [], honest: typeof guilty = [], humans: typeof guilty = [];
    const lately = new Set([...this.open, ...this.due.map((d) => d.s)].filter((s) => s.source === 'report').map((s) => s.ship));
    for (const v of traffic.vs) {
      if (v.dead || v.state !== 'drive' || v.seg.kind !== 'motorway' || lately.has(v)) continue;
      const d = v.isPlayer ? drivers.find((x) => x.veh === v) : undefined;
      if (v.isPlayer ? !d || !d.road || d.officer : !isKind(v.type)) continue;
      (d ? humans : crime.identityOf(v)?.guilty ? guilty : honest).push({ v, dest: d ? d.dest : v.dest });
    }
    const all = humans.length + guilty.length + honest.length, human = this.unit() * all < humans.length;
    const first = this.unit() < INTEL.tipGuilty, at = this.unit(), late = this.between(INTEL.tipLateS) * 1000;
    const named = this.unit() < INTEL.destGiven, right = this.unit() < INTEL.destRight, other = this.unit();
    const pool = human ? humans : (first ? guilty : honest).length ? (first ? guilty : honest) : first ? honest : guilty;
    if (!pool.length) return;
    const { v, dest } = pool[Math.floor(at * pool.length)], seg = v.seg, where = this.world.net.describeCarriageway(seg);
    const s = Math.min(seg.len, Math.round(v.s / SIGHTING.roundTo) * SIGHTING.roundTo), p = seg.path.at(s);
    const others = this.world.net.stations.filter((st) => st.id !== dest);
    this.due.push({
      dueMs: now + late,
      s: {
        id: 0, source: 'report', atMs: now, x: Math.round(p.x), y: Math.round(p.y), h: this.heading(seg, s), road: where.carriageway, towards: where.towards,
        dest: !named ? null : right && dest ? dest : others[Math.floor(other * others.length)].id,
        desc: this.describe(v, true), speed: null, limit: null, ship: v, pins: new Set(), dismissed: new Set(),
      },
    });
  }

  /** what was made out of a ship: some of its plate and, in a report, not every part */
  private describe(v: Veh, report: boolean): Description {
    const kind = this.kindOf(v)!, plate = [...this.entryOf(v).plate], order = [0, 1, 2, 3, 4, 5];
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(this.unit() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    for (const i of order.slice(INTEL.plateSeen)) plate[i] = UNKNOWN;
    const d: Description = { kind, colour: colourOf(kind, v.variant, v.isPlayer), trailers: v.trailers.length, plate: plate.join('') };
    const part = Math.floor(this.unit() * 4), missing = this.unit() < INTEL.partMissing;
    if (report && missing) { if (part === 0) d.kind = null; else if (part === 1) d.colour = null; else if (part === 2) d.trailers = null; else d.plate = UNKNOWN.repeat(6); }
    return d;
  }

  // ---------- the registry ----------

  private kindOf(v: Veh): ShipKind | null { return v.isPlayer ? 'rig' : isKind(v.type) ? v.type : null; }

  private entryOf(v: Veh): Entry {
    if (v.isPlayer) {
      const d = this.world.drivers().find((x) => x.veh === v)!;
      return this.keep(this.drivers, d.key, d.name);
    }
    const h = this.world.hauliers.states().find((x) => this.world.hauliers.vehOf(x.id) === v);
    if (h) return this.keep(this.hauls, h.id);
    let e = this.ships.get(v);
    if (!e) this.ships.set(v, (e = this.enter()));
    return e;
  }
  private keep(m: Map<string, Entry>, key: string, keeper?: string): Entry {
    let e = m.get(key);
    if (!e) m.set(key, (e = this.enter()));
    if (keeper !== undefined) e.keeper = keeper;
    return e;
  }
  private enter(): Entry {
    const pick = (s: string | readonly string[]) => s[Math.floor(this.unit() * s.length)];
    let plate: string;
    do plate = pick(LETTERS) + pick(LETTERS) + pick(DIGITS) + pick(DIGITS) + pick(DIGITS) + pick(LETTERS); while (this.plates.has(plate));
    this.plates.add(plate);
    return { plate, keeper: pick(FIRMS), offences: [] };
  }

  // ---------- what an officer asks ----------

  /** seconds an officer must still wait before another lookup */
  lookupWait(key: string): number { return Math.max(0, LOOKUP.everyMs - (this.nowMs() - (this.asked.get(key)?.lastMs ?? -Infinity))) / 1000; }

  /**
   * The registration of a ship near `officer` on their own carriageway; null for anything else, for whatever reason.
   * What the ship carries is not consulted.
   */
  lookup(key: string, officer: Veh, shipId: number): Registration | null {
    const now = this.nowMs(), log = this.asked.get(key) ?? { lastMs: now, list: [] };
    log.lastMs = now; this.asked.set(key, log);
    const v = this.world.traffic.vs.find((o) => o.id === shipId);
    if (!v || v.dead || v === officer) return null;
    if (v.seg.road !== officer.seg.road || Math.cos(v.h - officer.h) < 0.5 || Math.hypot(v.x - officer.x, v.y - officer.y) > LOOKUP.range) return null;
    if (v.isPlayer) { const d = this.world.drivers().find((x) => x.veh === v); if (!d || !d.road || d.officer) return null; }
    const reg = this.registrationOf(v);
    if (reg) log.list = [{ atMs: now, ship: v.id, plate: reg.plate }, ...log.list].slice(0, INTEL.lookupsKept);
    return reg;
  }
  /** the registration of `v`, wherever it is: from a lookup, or its papers at a roadside check (#67); null for a ship that has none */
  registrationOf(v: Veh): Registration | null {
    const now = this.nowMs(), kind = this.kindOf(v);
    if (!kind || (v.isPlayer && !this.world.drivers().some((x) => x.veh === v))) return null;
    const e = this.entryOf(v);
    return {
      plate: e.plate, kind, colour: colourOf(kind, v.variant, v.isPlayer), trailers: v.trailers.length, keeper: e.keeper,
      offences: e.offences.filter((o) => now - o.atMs < LOOKUP.offencesMs).map((o) => ({ ...o })),
    };
  }
  /** what an officer has looked up, newest first: evidence for a stop (#66). Server only */
  lookupsOf(key: string): readonly { atMs: number; ship: number; plate: string }[] { return this.asked.get(key)?.list ?? []; }

  /** when a camera or a witness last saw `v`, of the sightings officers have now; null if none has (#72). Server only */
  lastSeen(v: Veh): number | null {
    const at = this.open.filter((s) => s.ship === v).map((s) => s.atMs);
    return at.length ? Math.max(...at) : null;
  }

  /** the sightings an officer is shown */
  sightingsFor(key: string): Sighting[] {
    return this.open.filter((s) => !s.dismissed.has(key))
      .sort((a, b) => Number(b.pins.has(key)) - Number(a.pins.has(key)) || b.atMs - a.atMs || b.id - a.id).slice(0, SIGHTING.most)
      .map((s) => ({
        id: s.id, source: s.source, atMs: s.atMs, x: s.x, y: s.y, h: s.h, road: s.road, towards: s.towards, dest: s.dest,
        desc: { ...s.desc }, speed: s.speed, limit: s.limit, pinned: s.pins.has(key),
      }));
  }
  private shown(key: string, id: number): Open | undefined { return this.sightingsFor(key).some((s) => s.id === id) ? this.open.find((s) => s.id === id) : undefined; }
  /** both answer false for a sighting this officer is not shown */
  pin(key: string, id: number, on: boolean): boolean {
    const s = this.shown(key, id);
    if (!s) return false;
    if (on) s.pins.add(key); else s.pins.delete(key);
    this.v++;
    return true;
  }
  dismiss(key: string, id: number): boolean {
    const s = this.shown(key, id);
    if (!s) return false;
    s.dismissed.add(key); this.v++;
    return true;
  }

  /**
   * Ship `v` got clean away from a pursuit (#69): the sightings of it, with whoever had pinned them, are gone, and so
   * are reports of it still on their way. Its registry entry stays: fines already settled remain recorded.
   */
  clear(v: Veh): void {
    const n = this.open.length + this.due.length;
    this.open = this.open.filter((s) => s.ship !== v);
    this.due = this.due.filter((d) => d.s.ship !== v);
    if (this.open.length + this.due.length !== n) this.v++;
  }

  // ---------- kept ----------

  checkpoint(): IntelCheckpoint {
    return {
      v: INTEL_VERSION, next: this.next,
      sightings: this.open.map(({ ship: _, pins, dismissed, ...s }) => ({ ...s, desc: { ...s.desc }, pins: [...pins], dismissed: [...dismissed] })),
      drivers: [...this.drivers].map(([k, e]) => [k, copy(e)]), hauliers: [...this.hauls].map(([k, e]) => [k, copy(e)]),
    };
  }
  /** a save from before this system starts with nothing open. A sighting no longer names a ship: ids start again */
  restore(data: unknown): void {
    const d = data as Partial<IntelCheckpoint> | undefined;
    this.open = []; this.due = []; this.drivers.clear(); this.hauls.clear(); this.v++;
    if (!d || d.v !== INTEL_VERSION) return;
    this.next = Math.max(1, Number(d.next) || 1);
    for (const s of d.sightings ?? []) this.open.push({ ...s, ship: null, pins: new Set(s.pins), dismissed: new Set(s.dismissed) });
    for (const [m, l] of [[this.drivers, d.drivers], [this.hauls, d.hauliers]] as const) for (const [k, e] of l ?? []) { m.set(k, copy(e)); this.plates.add(e.plate); }
    this.expire(this.nowMs());
  }

  private heading(seg: Camera['seg'], s: number): number { return Math.round(seg.path.at(s).h * 100) / 100; }
  private unit(): number { return (this.entropy() >>> 0) / 4294967296; }
  private between([a, b]: readonly [number, number]): number { return a + (b - a) * this.unit(); }
}
const copy = (e: Entry): Entry => ({ plate: e.plate, keeper: e.keeper, offences: e.offences.map((o) => ({ ...o })) });
