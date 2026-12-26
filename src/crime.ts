/**
 * AI crime by sector, and what kind of driver each AI cargo ship has (#64).
 *
 * Every AI cargo ship is given an identity once, when it is created: whether it carries something illegal, what its
 * manifest says and what is really aboard, what that is worth, one of four personalities and a fixed "nerve" number.
 * Nothing changes it afterwards: not crossing into another sector, not leaving every driver's view, not a save.
 *
 * The share of criminal ships is steered only through new ships. Each sector (the area nearest one colony) has a target
 * between 5% and 25%, set from the sector, the time, the traffic there and sustained police presence; a new ship is
 * criminal with a chance that moves its sector toward that target. Police kept in one sector push some of its crime
 * onto the roads of the sectors beside it.
 *
 * All of it is private to the server. Identities are drawn from secure random numbers, not from the world's seed (which
 * every client is told), and an identity changes nothing about how a ship drives, so no visible fact tells a guilty
 * ship from an innocent one. The stop system (#66) asks `decide` whether a driver obeys an order.
 */
import { COLONIES, type Commodity } from './colonies';
import { cargoLabel } from './freight';
import type { Hauliers } from './hauliers';
import type { Network } from './network';
import type { Patrols } from './patrols';
import type { Traffic, VType, Veh } from './traffic';
import { UNDERWORLD } from './underworld';
import type { WorldSystem } from './multiplayer/lifecycle';

export type Personality = 'nervous' | 'calculating' | 'experienced' | 'reckless';
export const PERSONALITIES: readonly Personality[] = ['nervous', 'calculating', 'experienced', 'reckless'];

/**
 * Tuning.
 * - `min`, `max`: the bounds of every sector's target share.
 * - `base`: a sector's share before anything else; higher where there is a black market (#63), then where a contact deals.
 * - `cycleMs`, `time`: the game has no day and night, so "time" is a cycle of the world clock: the target rises and
 *   falls by `time` over `cycleMs`, in every sector together.
 * - `activity`, `busy`: up to `activity` more where `busy` or more eligible ships are about (more traffic is more cover).
 * - `police`, `free`, `span`, `sustainS`: up to `police` less under police presence. Presence is the patrol units and
 *   officers on duty in the sector (an officer counts `officer`, a unit waiting at a station `docked`), smoothed over
 *   `sustainS` so that only presence which lasts counts; the first `free` cost nothing and `free + span` cost it all.
 * - `spill`, `neighbours`: this share of what police take off a sector is added to each of its `neighbours` nearest sectors.
 * - `road`, `roadFull`: within a sector, crime keeps off the road the police are on: a new ship on a road with `roadFull`
 *   or more of presence (smoothed the same way) is `road` less likely to be criminal, and ships on the sector's other
 *   roads as much more likely as keeps the sector on its target. This is how patrols on one route move crime to another.
 * - `beatMs`: how often targets are worked out and the roads sampled.
 * - `windowS`, `enough`, `tolerance`: the measured share is criminal ship-seconds over eligible ship-seconds in a
 *   sector over the last `windowS`; it is held to within `tolerance` of the window's mean target once the window has
 *   seen `enough` different eligible ships.
 * - `gain`, `few`, `most`: a new ship is criminal with chance target + gain × (target − share now), at most `most`
 *   (the gain is high because ships drive in from sectors with other targets);
 *   with fewer than `few` ships about, the target itself.
 */
export const CRIME = {
  min: 0.05, max: 0.25,
  base: { site: 0.18, contact: 0.14, plain: 0.10 },
  cycleMs: 30 * 60_000, time: 0.04,
  activity: 0.05, busy: 100,
  police: 0.12, free: 1.5, span: 3, sustainS: 180, officer: 1.5, docked: 0.5,
  spill: 0.25, neighbours: 3,
  road: 0.6, roadFull: 1.5,
  beatMs: 6000,
  windowS: 1200, enough: 300, tolerance: 0.03,
  gain: 3, few: 8, most: 0.6,
  /** what a caught driver stands to pay when the stop system gives no figure, and the scale value and penalty are judged on */
  penalty: 1500, scale: 800,
} as const;

/** the ship types that carry cargo, and how many units each holds */
export const CARGO_UNITS: Partial<Record<VType, number>> = { van: 2, rig: 6, tanker: 8, long: 10, train: 16 };
export const eligibleType = (t: VType) => CARGO_UNITS[t] !== undefined;

export interface Load { label: string; qty: number }
/** Private to the server. Never put any of it, or anything worked out from it, in a message. */
export interface Identity {
  guilty: boolean;
  personality: Personality;
  /** fixed for the driver, 0 to 1: where between two answers this one falls. Not shown to anybody, officers included */
  nerve: number;
  /** what the papers say */
  manifest: Load;
  /** what is aboard beyond the papers; null on an honest ship */
  hidden: Load | null;
  /** the hidden load is more of what the papers declare, and not something else (#67) */
  short?: boolean;
  /** what the hidden load is worth to the driver; 0 on an honest ship */
  value: number;
  /** an officer has engaged this ship (#66): it is kept alive and saved */
  known: boolean;
  /** the name an engaged identity is kept under: random, never used twice, and not the ship's number (which starts again with the server). Null until engaged */
  key: string | null;
}

/** what a driver ordered to stop is up against, as the stop system sees it */
export interface Risk {
  /** police ships near enough to give chase, the one giving the order included */
  police: number;
  /** ways off this road within reach ahead */
  exits: number;
  /** how much traffic there is to hide in, 0 to 1 */
  traffic: number;
  /** what being caught would cost; default `CRIME.penalty` */
  penalty?: number;
  /** how likely the hidden load is to be found if the driver stops, 0 to 1; default 0.5 */
  exposed?: number;
}
export interface Decision { comply: boolean; delayS: number }

/** the target share of a sector: bounded whatever the terms */
export function crimeTarget(base: number, phase: number, activity: number, pressure: number, spill = 0): number {
  const t = base + CRIME.time * Math.sin(2 * Math.PI * phase) + CRIME.activity * clamp01(activity) - CRIME.police * clamp01(pressure) + spill;
  return Math.min(CRIME.max, Math.max(CRIME.min, t));
}
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/**
 * Whether a driver obeys an order to stop, and how long they take to start. The same identity and risk always give
 * the same answer: nothing is drawn here. An honest driver always obeys; how promptly depends on the driver, not on
 * the cargo, so the delay says nothing about guilt.
 */
export function decide(id: Identity, risk: Risk): Decision {
  const n = id.nerve;
  const delayS = { nervous: 1.5 + 2 * n, calculating: 3 + 2 * n, experienced: 2.5 + 1.5 * n, reckless: 5 + 5 * n }[id.personality];
  if (!id.guilty) return { comply: true, delayS };
  const penalty = risk.penalty ?? CRIME.penalty, X = clamp01(risk.exposed ?? 0.5);
  const V = id.value / (id.value + CRIME.scale), P = penalty / (penalty + CRIME.scale);
  // the chance of getting away, as the driver sees it
  const E = Math.min(0.95, Math.max(0, 0.1 + 0.22 * Math.min(3, risk.exits) + 0.2 * clamp01(risk.traffic) - 0.18 * Math.max(0, risk.police - 1)));
  let run: boolean;
  switch (id.personality) {
    // fears the penalty, but panics with a valuable load and a way out
    case 'nervous': run = V * E * (0.6 + 0.8 * X) - 0.5 * P > 0.05 + 0.2 * n; break;
    // what running is expected to bring against what stopping is expected to cost
    case 'calculating': {
      // stopping keeps the load unless it is found; running keeps it if it works and costs far more if it does not
      const flee = E * id.value - (1 - E) * 3 * penalty, stop = (1 - X) * id.value - X * penalty;
      run = flee > stop + (n - 0.5) * 0.1 * (penalty + id.value);
      break;
    }
    // stops calmly and trusts the concealment: runs only when discovery is near certain and escape is good
    case 'experienced': run = X > 0.8 - 0.1 * n && E > 0.55; break;
    // runs often, little moved by risk
    default: run = 0.5 + 0.5 * E - 0.2 * P * X > 0.35 + 0.4 * n;
  }
  return { comply: !run, delayS };
}

export interface SectorReport {
  sector: string;
  /** the target now, and its mean over the window */
  target: number; meanTarget: number;
  /** criminal ship-seconds over eligible ship-seconds in the window; null with nothing sampled */
  share: number | null;
  shipSeconds: number;
  /** different eligible ships seen here in the window */
  ships: number;
  /** police presence here, smoothed, and how much of the police term it costs (0 to 1) */
  presence: number; pressure: number;
}

interface SavedIdentity { id: string; contractId?: string | null; identity: Identity }
export interface CrimeCheckpoint { v: number; presence: number[]; busy: number[]; roads?: number[]; hauliers: SavedIdentity[]; known: SavedIdentity[] }
export const CRIME_VERSION = 1;

export interface CrimeWorld {
  net: Network; traffic: Traffic; hauliers: Hauliers; patrols: Patrols;
  /** the ships of officers on duty and on the road */
  officers(): Veh[];
}

/** a secure random 32-bit number */
const secret = () => globalThis.crypto.getRandomValues(new Uint32Array(1))[0];

interface Bucket { elig: number[]; guilty: number[]; target: number[]; fresh: number[] }

export class Crime implements WorldSystem {
  readonly name = 'crime';
  readonly sectors: { id: string; x: number; y: number; base: number; near: number[] }[];
  /** ships on the road */
  private ids = new Map<Veh, Identity>();
  /** hauliers, by name: the driver keeps a personality for good and an identity for each load */
  private hauls = new Map<string, { contractId: string | null; identity: Identity }>();
  /** ships an officer engaged that are off the road now, by the identity's key: for the stop system to take up again */
  private kept = new Map<string, Identity>();
  private fresh: Veh[] = [];
  /** the sectors each identity has been counted in, for the number of different ships in a window */
  private seen = new WeakMap<Identity, number>();
  private presence: number[];
  private busy: number[];
  private targets: number[];
  /** the named road each section belongs to, police presence on each road, and each sector's mean road factor */
  private readonly roadOf = new Map<object, number>();
  private roadPresence: number[];
  private factor: number[];
  private now: { elig: number; guilty: number }[];
  private ring: Bucket[] = [];
  private acc = 0;

  /**
   * `entropy` gives every identity random numbers of its own. It must not come from the world's seed, which every
   * client is told, nor from a seeded generator kept secret (32 bits of state can be searched). Only tests pass one.
   */
  constructor(private readonly world: CrimeWorld, private readonly nowMs: () => number, private readonly entropy: () => number = secret) {
    const st = (id: string) => world.net.stations.find((s) => s.id === id)!;
    const contacts: readonly string[] = UNDERWORLD.contacts.map((c) => c.station);
    const cols = COLONIES.map((c) => ({ id: c.station, x: st(c.station).x, y: st(c.station).y }));
    this.sectors = cols.map((c, i) => ({
      ...c,
      base: UNDERWORLD.sites.includes(c.id) ? CRIME.base.site : contacts.includes(c.id) ? CRIME.base.contact : CRIME.base.plain,
      near: cols.map((o, j) => ({ j, d: Math.hypot(o.x - c.x, o.y - c.y) })).filter((o) => o.j !== i).sort((a, b) => a.d - b.d).slice(0, CRIME.neighbours).map((o) => o.j),
    }));
    const n = this.sectors.length;
    this.presence = new Array(n).fill(0); this.busy = new Array(n).fill(0);
    this.targets = new Array(n).fill(0); this.now = this.sectors.map(() => ({ elig: 0, guilty: 0 }));
    world.net.roads.forEach((r, i) => { for (const seg of [...r.f, ...r.r]) this.roadOf.set(seg, i); });
    this.roadPresence = new Array(world.net.roads.length).fill(0);
    this.factor = new Array(n).fill(1);
    this.retarget();
    const { traffic } = world, add = traffic.onAdd, remove = traffic.onRemove;
    traffic.onAdd = (v) => { add(v); if (eligibleType(v.type) && !v.isPlayer) this.fresh.push(v); };
    traffic.onRemove = (v) => { remove(v); this.gone(v); };
  }

  // ---------- what the stop system uses ----------

  /** the identity of an AI cargo ship; null for anything else. Server only */
  identityOf(v: Veh): Readonly<Identity> | null { this.admit(); return this.ids.get(v) ?? null; }
  /** whether the driver of `v` obeys an order to stop; null for a ship with no identity (police, passengers, players) */
  decide(v: Veh, risk: Risk): Decision | null { const id = this.identityOf(v); return id ? decide(id, risk) : null; }
  /**
   * An officer has engaged `v`: it is kept alive out of view and its identity is written to the save. Returns the key
   * the identity is kept under, for the stop record; null for a ship with no identity. `forget` lets it go again.
   */
  know(v: Veh): string | null {
    const id = this.ids.get(v) ?? (this.admit(), this.ids.get(v));
    if (!id) return null;
    id.known = true;
    id.key ??= this.newKey();
    this.pin(v);
    return id.key;
  }
  /**
   * Let an engaged identity go, by its ship or its key, wherever it is: on the road, off it (a ship removed while
   * nobody was about, or before a restart) or a haulier between ships. An ordinary ship is traffic again; a haulier
   * draws anew with its next load; an identity kept off the road is dropped.
   */
  forget(what: Veh | string): void {
    const key = typeof what === 'string' ? what : this.ids.get(what)?.key ?? null;
    for (const [v, id] of this.ids) if (v === what || (key !== null && id.key === key)) {
      id.known = false;
      if (this.pinned.delete(v) && v.durable === 'case') this.world.traffic.unpin(v);
    }
    if (key === null) return;
    for (const r of this.hauls.values()) if (r.identity.key === key) r.identity.known = false;
    this.kept.delete(key);
  }
  /**
   * An arrest has taken what a ship, or the identity kept under a key, carried beyond its papers (#68): it is an honest
   * ship from here on, with the same driver. Its declared freight is not touched.
   */
  confiscate(what: Veh | string): void {
    const ids = typeof what === 'string'
      ? [...this.ids.values(), ...[...this.hauls.values()].map((r) => r.identity), ...this.kept.values()].filter((id) => id.key === what)
      : [this.ids.get(what)];
    for (const id of ids) if (id) { id.guilty = false; id.hidden = null; id.value = 0; delete id.short; }
  }
  /** the identity of an engaged ship that is off the road, by its key */
  keptIdentity(key: string): Readonly<Identity> | null { return this.kept.get(key) ?? null; }
  /** give a ship put back on the road the identity kept under `key`; it is engaged still, and kept alive */
  adopt(v: Veh, key: string): boolean {
    const id = this.kept.get(key);
    if (!id) return false;
    this.kept.delete(key);
    this.fresh = this.fresh.filter((x) => x !== v);
    this.ids.set(v, { ...id });
    this.pin(v);
    return true;
  }
  private pinned = new Set<Veh>();
  private pin(v: Veh): void { if (!this.world.traffic.durableOf(v)) { this.world.traffic.pin(v, 'case'); this.pinned.add(v); } }
  private newKey(): string { return [0, 1, 2].map(() => (this.entropy() >>> 0).toString(16).padStart(8, '0')).join(''); }

  /** a ship has left the road: an engaged one's identity is kept, the rest is dropped. A haulier's is its driver's */
  private gone(v: Veh): void {
    const id = this.ids.get(v);
    if (!id) return;
    this.ids.delete(v); this.pinned.delete(v);
    if (id.known && id.key && ![...this.hauls.values()].some((r) => r.identity === id)) this.kept.set(id.key, strip(id));
  }
  /** the world has woken with its old traffic gone (`Authority.wake` removes it without telling anybody) */
  wake(): void {
    for (const v of [...this.ids.keys()]) if (v.dead) this.gone(v);
    this.fresh = this.fresh.filter((v) => !v.dead);
  }

  // ---------- the share ----------

  /** the sector a point is in: the nearest colony's */
  sectorAt(x: number, y: number): number {
    let best = 0, bd = Infinity;
    for (let i = 0; i < this.sectors.length; i++) { const s = this.sectors[i], d = (s.x - x) ** 2 + (s.y - y) ** 2; if (d < bd) { bd = d; best = i; } }
    return best;
  }
  targetOf(sector: number): number { return this.targets[sector]; }

  private pressureOf(i: number): number { return clamp01((this.presence[i] - CRIME.free) / CRIME.span); }

  private retarget(): void {
    const phase = (this.nowMs() % CRIME.cycleMs) / CRIME.cycleMs;
    const off = this.sectors.map((_, i) => CRIME.police * this.pressureOf(i));
    this.sectors.forEach((s, i) => {
      const spill = s.near.reduce((a, j) => a + off[j], 0) * CRIME.spill;
      this.targets[i] = crimeTarget(s.base, phase, this.busy[i] / CRIME.busy, this.pressureOf(i), spill);
    });
  }

  /** how much less likely a ship on this section's road is to be criminal, for the police on that road: 1 for none */
  private roadFactor(seg: object): number {
    const r = this.roadOf.get(seg);
    return r === undefined ? 1 : 1 - CRIME.road * clamp01(this.roadPresence[r] / CRIME.roadFull);
  }
  /** police presence on the road `seg` belongs to, smoothed. Server evidence only */
  roadPresenceAt(seg: object): number { const r = this.roadOf.get(seg); return r === undefined ? 0 : this.roadPresence[r]; }

  /** the chance that a ship created in `sector` on `seg` now is criminal */
  private chance(sector: number, seg?: object): number {
    const t = this.targets[sector], c = this.now[sector];
    const base = c.elig < CRIME.few ? t : t + CRIME.gain * (t - c.guilty / c.elig);
    // crime keeps off the patrolled road and takes the sector's other roads, the sector as a whole staying on target
    const k = seg ? this.roadFactor(seg) / this.factor[sector] : 1;
    return Math.min(CRIME.most, Math.max(0, base * k));
  }

  private unit(): number { return (this.entropy() >>> 0) / 4294967296; }

  private draw(type: VType, sector: number, seg?: object, personality?: Personality): Identity {
    const guilty = this.unit() < this.chance(sector, seg);
    const units = CARGO_UNITS[type] ?? 4, fill = this.unit();
    const goods: Commodity = type === 'tanker' ? 'water' : (['water', 'ore', 'gold', 'food'] as const)[Math.floor(this.unit() * 4)];
    const p = personality ?? PERSONALITIES[Math.floor(this.unit() * PERSONALITIES.length)], nerve = this.unit();
    // honest papers run from a nearly empty hold to a full one, so a small figure on them is not a sign of a false one (#67)
    const load = (least: number) => Math.max(1, Math.round(units * (least + (1 - least) * fill)));
    let qty = load(0.2), hidden: Load | null = null, value = 0, short = false;
    if (guilty) {
      if (this.unit() < 0.5) {
        // more aboard than the papers own up to
        const aboard = load(0.5);
        qty = Math.max(1, Math.round(aboard * UNDERWORLD.shortManifest));
        const extra = Math.max(1, aboard - qty);
        hidden = { label: cargoLabel(goods, extra), qty: extra };
        value = extra * Math.round(100 + 80 * this.unit()); short = true;
      } else {
        const n = 1 + Math.floor(this.unit() * 4), what = UNDERWORLD.contraband[Math.floor(this.unit() * UNDERWORLD.contraband.length)];
        hidden = { label: `${what} ×${n}`, qty: n };
        value = n * Math.round(350 + 500 * this.unit());
      }
    }
    const manifest: Load = { label: cargoLabel(goods, qty), qty };
    // the counts move at once, so that a convoy created together is steered ship by ship
    this.now[sector].elig++; if (guilty) this.now[sector].guilty++;
    return { guilty, personality: p, nerve, manifest, hidden, ...(short && { short }), value, known: false, key: null };
  }

  private haulOf(v: Veh): string | null {
    for (const h of this.world.hauliers.states()) if (this.world.hauliers.vehOf(h.id) === v) return h.id;
    return null;
  }

  /** give the ships created since the last look their identities */
  private admit(): void {
    if (!this.fresh.length) return;
    const fresh = this.fresh;
    this.fresh = [];
    for (const v of fresh) {
      if (v.dead || this.ids.has(v) || v.resp || v.incidentResponder || v.durable === 'patrol') continue;
      const name = this.haulOf(v);
      if (name) { this.ids.set(v, this.haulIdentity(name, v.type)); continue; }
      const q = v.seg.path.at(v.s);
      this.ids.set(v, this.draw(v.type, this.sectorAt(q.x, q.y), v.seg));
    }
  }

  /** a haulier's identity for the load it has: drawn when the load changes, never while an officer has it */
  private haulIdentity(name: string, type: VType): Identity {
    const h = this.world.hauliers.states().find((x) => x.id === name)!;
    let rec = this.hauls.get(name);
    if (!rec || (rec.contractId !== h.contractId && !rec.identity.known)) {
      const st = this.world.net.stations.find((s) => s.id === h.at);
      const identity = this.draw(type, st ? this.sectorAt(st.x, st.y) : 0, undefined, rec?.identity.personality);
      if (rec) identity.nerve = rec.identity.nerve;
      // its papers are its contract's, and true: a criminal haulier carries something more beside its freight
      const c = h.contractId === null ? null : this.world.hauliers.freight.contract(h.contractId);
      if (!c) { identity.guilty = false; identity.hidden = null; delete identity.short; identity.value = 0; identity.manifest = { label: 'Empty', qty: 0 }; }
      else {
        identity.manifest = { label: cargoLabel(c.commodity, c.qty), qty: c.qty };
        if (identity.guilty) {
          delete identity.short;
          const n = 1 + Math.floor(this.unit() * 4), what = UNDERWORLD.contraband[Math.floor(this.unit() * UNDERWORLD.contraband.length)];
          identity.hidden = { label: `${what} ×${n}`, qty: n };
          identity.value = n * Math.round(350 + 500 * this.unit());
        }
      }
      rec = { contractId: h.contractId, identity };
      this.hauls.set(name, rec);
    }
    return rec.identity;
  }

  step(ms: number): void {
    this.admit();
    this.acc += ms;
    if (this.acc < CRIME.beatMs) return;
    this.acc -= CRIME.beatMs;
    this.beat(CRIME.beatMs / 1000);
  }

  /** with nobody on the road there is no traffic to sample: only the police smoothing moves on */
  quietStep(ms: number): void { this.smooth(ms / 1000); this.retarget(); }

  private smooth(dt: number): void {
    const { patrols, net } = this.world, here = new Array(this.sectors.length).fill(0), on = new Array(this.roadPresence.length).fill(0);
    const road = (seg: object, w: number) => { const r = this.roadOf.get(seg); if (r !== undefined) on[r] += w; };
    for (const u of patrols.states()) {
      const v = patrols.vehOf(u.id);
      if (v) { here[this.sectorAt(v.x, v.y)] += 1; road(v.seg, 1); }
      else if (u.phase === 'road' && u.place) { const seg = net.segs[u.place.seg], q = seg.path.at(u.place.s); here[this.sectorAt(q.x, q.y)] += 1; road(seg, 1); }
      else { const st = net.stations.find((s) => s.id === u.at); if (st) here[this.sectorAt(st.x, st.y)] += CRIME.docked; }
    }
    for (const v of this.world.officers()) { here[this.sectorAt(v.x, v.y)] += CRIME.officer; road(v.seg, CRIME.officer); }
    const a = 1 - Math.exp(-dt / CRIME.sustainS);
    for (let i = 0; i < here.length; i++) this.presence[i] += (here[i] - this.presence[i]) * a;
    for (let i = 0; i < on.length; i++) this.roadPresence[i] += (on[i] - this.roadPresence[i]) * a;
  }

  private beat(dt: number): void {
    // a haulier with a new load has a new identity
    for (const h of this.world.hauliers.states()) {
      const v = this.world.hauliers.vehOf(h.id), rec = this.hauls.get(h.id);
      if (v && rec && rec.contractId !== h.contractId && !rec.identity.known) this.ids.set(v, this.haulIdentity(h.id, v.type));
    }
    const n = this.sectors.length, b: Bucket = { elig: new Array(n).fill(0), guilty: new Array(n).fill(0), target: [...this.targets], fresh: new Array(n).fill(0) };
    const k = new Array(n).fill(0);
    for (const [v, id] of this.ids) {
      if (v.dead) continue;
      const s = this.sectorAt(v.x, v.y);
      b.elig[s]++; if (id.guilty) b.guilty[s]++;
      k[s] += this.roadFactor(v.seg);
      const seen = this.seen.get(id) ?? 0;
      if (!(seen & (1 << s))) { this.seen.set(id, seen | (1 << s)); b.fresh[s]++; }
    }
    this.now = b.elig.map((elig, i) => ({ elig, guilty: b.guilty[i] }));
    this.ring.push(b);
    if (this.ring.length > CRIME.windowS * 1000 / CRIME.beatMs) this.ring.shift();
    const a = 1 - Math.exp(-dt / CRIME.sustainS);
    for (let i = 0; i < n; i++) this.busy[i] += (b.elig[i] - this.busy[i]) * a;
    this.smooth(dt);
    // each sector's mean road factor, by the ships that are in it (as it was when they were counted)
    for (let i = 0; i < n; i++) this.factor[i] = b.elig[i] >= CRIME.few ? Math.max(0.2, k[i] / b.elig[i]) : 1;
    this.retarget();
  }

  /** the measured share of each sector over the window, with the sample it rests on. Server evidence only */
  report(): SectorReport[] {
    const dt = CRIME.beatMs / 1000;
    return this.sectors.map((s, i) => {
      let e = 0, g = 0, t = 0, ships = 0;
      for (const b of this.ring) { e += b.elig[i]; g += b.guilty[i]; t += b.target[i]; ships += b.fresh[i]; }
      return {
        sector: s.id, target: this.targets[i], meanTarget: this.ring.length ? t / this.ring.length : this.targets[i],
        share: e ? g / e : null, shipSeconds: e * dt, ships, presence: this.presence[i], pressure: this.pressureOf(i),
      };
    });
  }

  /** every identity on the road now. Server evidence and tests only */
  all(): { veh: Veh; identity: Readonly<Identity> }[] { this.admit(); return [...this.ids].filter(([v]) => !v.dead).map(([veh, identity]) => ({ veh, identity })); }

  // ---------- kept ----------

  checkpoint(): CrimeCheckpoint {
    const known: SavedIdentity[] = [...this.kept].map(([id, identity]) => ({ id, identity }));
    const hauls = new Set([...this.hauls.values()].map((r) => r.identity));
    for (const [v, id] of this.ids) if (id.known && id.key && !v.dead && !hauls.has(id)) known.push({ id: id.key, identity: strip(id) });
    return {
      v: CRIME_VERSION, presence: [...this.presence], busy: [...this.busy], roads: [...this.roadPresence],
      hauliers: [...this.hauls].map(([id, r]) => ({ id, contractId: r.contractId, identity: strip(r.identity) })), known,
    };
  }

  /** a save from before this system, or one that does not fit, starts afresh */
  restore(data: unknown): void {
    const d = data as Partial<CrimeCheckpoint> | undefined, n = this.sectors.length;
    this.ring = []; this.kept.clear(); this.hauls.clear(); this.acc = 0;
    if (!d || d.v !== CRIME_VERSION) { this.retarget(); return; }
    if (Array.isArray(d.presence) && d.presence.length === n) this.presence = d.presence.map(Number);
    if (Array.isArray(d.busy) && d.busy.length === n) this.busy = d.busy.map(Number);
    if (Array.isArray(d.roads) && d.roads.length === this.roadPresence.length) this.roadPresence = d.roads.map(Number);
    for (const h of d.hauliers ?? []) if (valid(h.identity)) this.hauls.set(h.id, { contractId: h.contractId ?? null, identity: { ...h.identity } });
    for (const k of d.known ?? []) if (valid(k.identity) && k.identity.key === k.id) this.kept.set(k.id, { ...k.identity });
    // the ships on the road were made anew: those that are hauliers take their kept identities back
    for (const [v] of this.ids) { const name = this.haulOf(v); if (name && this.hauls.has(name)) this.ids.set(v, this.hauls.get(name)!.identity); }
    this.retarget();
  }
}

const strip = (id: Identity): Identity => ({ guilty: id.guilty, personality: id.personality, nerve: id.nerve, manifest: { ...id.manifest }, hidden: id.hidden ? { ...id.hidden } : null, ...(id.short && { short: true }), value: id.value, known: id.known, key: id.key ?? null });
const valid = (x: unknown): x is Identity => {
  const i = x as Identity;
  return !!i && typeof i.guilty === 'boolean' && PERSONALITIES.includes(i.personality) && typeof i.nerve === 'number' && !!i.manifest && typeof i.value === 'number';
};
