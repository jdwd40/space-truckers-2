/**
 * Colony stocks (#56): production, consumption and shortage for water, ore, gold and food, in world time.
 *
 * Pure and deterministic: no Phaser, no clock, no randomness. The model advances in whole cycles of CYCLE_MS world
 * milliseconds and keeps the remainder, so one long interval and many short ones give the same stocks, in a full tick
 * or a quiet step. Stock is held in integer thousandths of a unit, so rates round once, in the data, never in the sums.
 *
 * Each commodity at a colony is kept in four places that never mix:
 *   available  on the shelf and free to use. Only this is consumed, and only this is offered for a job.
 *   reserved   set aside for an accepted job. Still in the store (it counts against capacity) but never consumed.
 *   incoming   on the road to this colony. Not stock: it cannot be consumed or offered until it arrives.
 *   claimed    room at this colony promised to an accepted job that has not loaded yet (#57): the demand it will fill.
 *              Not stock either; it holds the room against capacity so two jobs cannot both fill the same shortage.
 * What a job does with these (reserving on acceptance, loading, settling, cancelling) is src/freight.ts (#57); the
 * primitives here (`reserve`, `release`, `claim`, `unclaim`, `dispatch`, `arrive`, `writeOff`) are the accounting it
 * builds on. None of them creates units: `writeOff` (a load lost on the road) and
 * `divert` (an illegal load, #63) are the only ones that take any out.
 */
import { COLONIES, PROFILES, type Commodity, type StockProfile } from './colonies';
import type { WorldSystem } from './multiplayer/lifecycle';

export const COMMODITIES: readonly Commodity[] = ['water', 'ore', 'gold', 'food'];
/** one cycle is a hundredth of a world hour (36 s), so a rate in units per hour is a whole number of thousandths per cycle */
export const CYCLE_MS = 36_000;
const MILLI = 1000;
/** a rate of 1 unit per hour is 10 thousandths of a unit per cycle */
const MILLI_PER_CYCLE_PER_RATE = 10;
/** unmet demand is a running total; it stops counting here (a thousand times any store) rather than overflow */
const UNMET_LIMIT = 1_000_000_000;
export const ECONOMY_VERSION = 1;
/** a producer's output, in thousandths of normal. Above 1000 is a boom; 0 is stopped. */
export const OUTPUT_MAX = 2000;

interface Slot {
  profile: StockProfile;
  /** thousandths of a unit */
  available: number;
  reserved: number;
  incoming: number;
  claimed: number;
  /** thousandths of consumption that could not be met, running total */
  unmet: number;
  /** consumption was short in the last cycle that ran */
  short: boolean;
  /** shortages that ended: a cycle that met all its demand after one that did not */
  recovered: number;
  /** output, in thousandths of normal */
  output: number;
}

/** what later jobs and colony cards read: whole units unless the name says otherwise */
export interface StockView {
  commodity: Commodity;
  role: 'producer' | 'consumer';
  available: number;
  reserved: number;
  incoming: number;
  /** room promised to accepted jobs not yet loaded (#57) */
  claimed: number;
  /** available + reserved: what the store holds */
  held: number;
  capacity: number;
  /** room left for a new job to fill: capacity less held, incoming and claimed. What freight (#57) offers to deliver. */
  free: number;
  target: number;
  /** units still wanted to reach the target, counting nothing reserved or incoming: 0 at or above it */
  wanted: number;
  /** units above the target that jobs may take away: 0 at or below it */
  spare: number;
  /** units per hour now, after any output change; 0 for the side the colony is not on */
  producePerHour: number;
  consumePerHour: number;
  /** hours the available stock lasts at the current use; null for a producer or when nothing is used */
  hoursOfCover: number | null;
  /** consumption short in the last cycle, running unmet units, and shortages that have ended */
  short: boolean;
  unmet: number;
  recovered: number;
  /** output as a share of normal, 0..2 */
  output: number;
}

export interface ColonyView { station: string; stocks: StockView[] }

export interface EconomyCheckpoint {
  v: number;
  /** world milliseconds not yet a whole cycle */
  carry: number;
  /** cycles run since the world began */
  cycles: number;
  slots: { station: string; commodity: Commodity; available: number; reserved: number; incoming: number; claimed?: number; unmet: number; short: boolean; recovered: number; output: number }[];
  /** thousandths of a unit made and used since the world began: with what is held and lost, the whole account */
  made?: number; used?: number;
  /** and taken out of circulation by illegal loads (#63) */
  diverted?: number;
}

const units = (milli: number) => Math.floor(milli / MILLI);
const perCycle = (rate: number) => Math.round(rate * MILLI_PER_CYCLE_PER_RATE);

/** a profile is usable only if its numbers are whole thousandths, in range and consistent with each other */
export function validateProfile(p: StockProfile, where = 'profile'): void {
  const fail = (msg: string): never => { throw new Error(`${where}: ${msg}`); };
  if (!COMMODITIES.includes(p.commodity)) fail(`unknown commodity ${p.commodity}`);
  for (const k of ['produce', 'consume'] as const) {
    if (!(p[k] >= 0) || !Number.isFinite(p[k]) || Math.abs(p[k] * MILLI_PER_CYCLE_PER_RATE - Math.round(p[k] * MILLI_PER_CYCLE_PER_RATE)) > 1e-9) fail(`${k} must be a non-negative rate to one decimal place`);
  }
  if ((p.produce > 0) === (p.consume > 0)) fail('a commodity is either made or used here, not both or neither');
  for (const k of ['capacity', 'target', 'start'] as const) if (!Number.isInteger(p[k]) || p[k] < 0) fail(`${k} must be a whole number of units`);
  if (p.capacity < 1) fail('capacity must be at least 1');
  if (p.target > p.capacity || p.start > p.capacity) fail('target and start cannot exceed capacity');
}

export class Economy {
  private slots = new Map<string, Slot>();
  private order: string[] = [];
  private carry = 0;
  private cycles = 0;
  private made = 0;
  private used = 0;
  private diverted = 0;

  constructor(profiles: Readonly<Record<string, readonly StockProfile[]>> = PROFILES) {
    for (const station of Object.keys(profiles)) {
      const seen = new Set<Commodity>();
      for (const p of profiles[station]) {
        validateProfile(p, `${station}/${p.commodity}`);
        if (seen.has(p.commodity)) throw new Error(`${station}/${p.commodity}: listed twice`);
        seen.add(p.commodity);
        this.slots.set(key(station, p.commodity), { profile: p, available: p.start * MILLI, reserved: 0, incoming: 0, claimed: 0, unmet: 0, short: false, recovered: 0, output: MILLI });
        this.order.push(key(station, p.commodity));
      }
    }
  }

  /** world milliseconds the economy has been advanced by, in whole cycles */
  get elapsedMs() { return this.cycles * CYCLE_MS; }
  /**
   * The whole account, in thousandths of a unit: what every store holds (available, reserved and incoming, which no
   * primitive here creates or destroys), and what production has made and consumption used since the world began.
   * held - made + used + diverted is constant but for units written off (#57); `diverted` left as illegal loads (#63).
   */
  totals(): { held: number; made: number; used: number; diverted: number } {
    let held = 0;
    for (const s of this.slots.values()) held += s.available + s.reserved + s.incoming;
    return { held, made: this.made, used: this.used, diverted: this.diverted };
  }
  get cycleCount() { return this.cycles; }

  /**
   * Advance by `ms` world milliseconds: whole cycles run, the rest is kept for the next call. Calling this once with a
   * long gap, or many times with the pieces, gives the same state.
   */
  advance(ms: number): void {
    if (!(ms > 0) || !Number.isFinite(ms)) return;
    const total = this.carry + Math.round(ms);
    const n = Math.floor(total / CYCLE_MS);
    this.carry = total - n * CYCLE_MS;
    if (n > 0) this.run(n);
  }

  /** run n cycles on every slot; a slot that stops changing is carried to the end in one go */
  private run(n: number): void {
    for (const k of this.order) {
      const s = this.slots.get(k)!;
      let left = n;
      while (left > 0) {
        const before = `${s.available}`, wasShort = s.short, unmetBefore = s.unmet, recoveredBefore = s.recovered;
        this.cycle(s);
        left--;
        // steady state: the stock did not move and the shortage flag held, so every remaining cycle repeats this one
        if (left > 0 && `${s.available}` === before && s.short === wasShort && s.recovered === recoveredBefore) {
          const per = s.unmet - unmetBefore;
          if (per > 0) s.unmet = Math.min(UNMET_LIMIT, s.unmet + per * left);
          left = 0;
        }
      }
    }
    this.cycles += n;
  }

  /** one cycle: make, then use. Making stops at capacity; using takes only what is available and records the rest. */
  private cycle(s: Slot): void {
    const p = s.profile;
    const make = Math.floor(perCycle(p.produce) * s.output / MILLI);
    if (make > 0) { const added = Math.min(make, Math.max(0, p.capacity * MILLI - s.available - s.reserved)); s.available += added; this.made += added; }
    const use = perCycle(p.consume);
    if (use > 0) {
      const taken = Math.min(s.available, use);
      s.available -= taken; this.used += taken;
      const missed = use - taken;
      if (missed > 0) { s.unmet = Math.min(UNMET_LIMIT, s.unmet + missed); s.short = true; }
      else if (s.short) { s.short = false; s.recovered++; }
    }
  }

  private slot(station: string, commodity: Commodity): Slot {
    const s = this.slots.get(key(station, commodity));
    if (!s) throw new Error(`${station} does not keep ${commodity}`);
    return s;
  }

  has(station: string, commodity: Commodity): boolean { return this.slots.has(key(station, commodity)); }

  /** change a producer's output (a strike, a fault, a boom): thousandths of normal, 0..OUTPUT_MAX */
  setOutput(station: string, commodity: Commodity, thousandths: number): void {
    const s = this.slot(station, commodity);
    if (s.profile.produce <= 0) throw new Error(`${station} does not make ${commodity}`);
    s.output = Math.max(0, Math.min(OUTPUT_MAX, Math.round(thousandths)));
  }

  /** set aside whole units of what is available. False, changing nothing, if there are not that many. */
  reserve(station: string, commodity: Commodity, qty: number): boolean {
    const s = this.slot(station, commodity);
    const m = whole(qty) * MILLI;
    if (m <= 0 || m > s.available) return false;
    s.available -= m; s.reserved += m;
    return true;
  }

  /** put reserved units back on the shelf (a job cancelled before loading). False if fewer are reserved. */
  release(station: string, commodity: Commodity, qty: number): boolean {
    const s = this.slot(station, commodity);
    const m = whole(qty) * MILLI;
    if (m <= 0 || m > s.reserved) return false;
    s.reserved -= m; s.available += m;
    return true;
  }

  /**
   * Promise room for whole units a job will bring (#57): the destination's demand, set aside with the goods at the
   * source so the two are reserved as one. False, changing nothing, if the store has not that much room free.
   */
  claim(station: string, commodity: Commodity, qty: number): boolean {
    const s = this.slot(station, commodity);
    const m = whole(qty) * MILLI;
    if (m <= 0 || m > this.room(s)) return false;
    s.claimed += m;
    return true;
  }

  /** give promised room back (a job cancelled before loading). False if fewer are claimed. */
  unclaim(station: string, commodity: Commodity, qty: number): boolean {
    const s = this.slot(station, commodity);
    const m = whole(qty) * MILLI;
    if (m <= 0 || m > s.claimed) return false;
    s.claimed -= m;
    return true;
  }

  /**
   * Load reserved units and send them: they leave the source and show as incoming at the destination, taking the
   * room a claim promised them (a load without a claim needs the room to be free).
   */
  dispatch(from: string, to: string, commodity: Commodity, qty: number): boolean {
    const src = this.slot(from, commodity), dst = this.slot(to, commodity);
    const m = whole(qty) * MILLI;
    if (m <= 0 || m > src.reserved) return false;
    const claimed = Math.min(m, dst.claimed);
    if (m - claimed > this.room(dst)) return false;
    src.reserved -= m; dst.claimed -= claimed; dst.incoming += m;
    return true;
  }

  /** units on the road that will never arrive (lost, confiscated): they leave the books. Returns the units written off. */
  writeOff(to: string, commodity: Commodity, qty: number): number {
    const dst = this.slot(to, commodity);
    const m = Math.min(whole(qty) * MILLI, dst.incoming);
    if (m <= 0) return 0;
    dst.incoming -= m;
    return units(m);
  }

  /**
   * Reserved units leave the store for somewhere no colony counts (#63, a diverted load): out of circulation, and
   * remembered in `totals().diverted`. False, changing nothing, if that many are not reserved.
   */
  divert(station: string, commodity: Commodity, qty: number): boolean {
    const s = this.slot(station, commodity), m = whole(qty) * MILLI;
    if (m <= 0 || m > s.reserved) return false;
    s.reserved -= m; this.diverted += m;
    return true;
  }

  /** room not yet spoken for, in thousandths */
  private room(s: Slot): number { return Math.max(0, s.profile.capacity * MILLI - s.available - s.reserved - s.incoming - s.claimed); }

  /** incoming units reach the dock and become available. Returns the units kept: none are made, none lost to overflow. */
  arrive(to: string, commodity: Commodity, qty: number): number {
    const dst = this.slot(to, commodity);
    const m = Math.min(whole(qty) * MILLI, dst.incoming);
    if (m <= 0) return 0;
    dst.incoming -= m; dst.available += m;
    return units(m);
  }

  stock(station: string, commodity: Commodity): StockView {
    const s = this.slot(station, commodity);
    const p = s.profile;
    const consume = p.consume;
    const produce = Math.floor(perCycle(p.produce) * s.output / MILLI) / MILLI_PER_CYCLE_PER_RATE;
    const held = s.available + s.reserved;
    const availableU = units(s.available);
    return {
      commodity, role: p.produce > 0 ? 'producer' : 'consumer',
      available: availableU, reserved: units(s.reserved), incoming: units(s.incoming), claimed: units(s.claimed), held: units(held),
      capacity: p.capacity, free: units(this.room(s)),
      target: p.target, wanted: Math.max(0, p.target - availableU), spare: Math.max(0, availableU - p.target),
      producePerHour: produce, consumePerHour: consume,
      hoursOfCover: consume > 0 ? Math.round((s.available / MILLI / consume) * 10) / 10 : null,
      short: s.short, unmet: units(s.unmet), recovered: s.recovered, output: s.output / MILLI,
    };
  }

  colony(station: string): ColonyView {
    const stocks = this.order.filter((k) => k.startsWith(`${station}/`)).map((k) => this.stock(station, k.slice(station.length + 1) as Commodity));
    if (!stocks.length) throw new Error(`unknown colony ${station}`);
    return { station, stocks };
  }

  /** every colony, in the order of COLONIES: what a job generator or a colony card reads */
  readModel(): ColonyView[] {
    return COLONIES.map((c) => this.colony(c.station));
  }

  checkpoint(): EconomyCheckpoint {
    return {
      v: ECONOMY_VERSION, carry: this.carry, cycles: this.cycles, made: this.made, used: this.used, diverted: this.diverted,
      slots: this.order.map((k) => {
        const s = this.slots.get(k)!;
        const [station, commodity] = k.split('/') as [string, Commodity];
        return { station, commodity, available: s.available, reserved: s.reserved, incoming: s.incoming, claimed: s.claimed, unmet: s.unmet, short: s.short, recovered: s.recovered, output: s.output };
      }),
    };
  }

  /**
   * Put a saved state back. Anything not matching the profiles is refused or clamped, never trusted: a slot missing
   * from the data keeps its starting stock, a number out of range is pulled in, and the books never go negative or
   * past capacity.
   */
  restore(data: unknown): void {
    const d = data as Partial<EconomyCheckpoint> | null;
    if (!d || typeof d !== 'object' || d.v !== ECONOMY_VERSION || !Array.isArray(d.slots)) throw new Error('colony economy checkpoint is not one this build can read');
    const int = (n: unknown, lo: number, hi: number, fallback: number) => (typeof n === 'number' && Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : fallback);
    this.carry = int(d.carry, 0, CYCLE_MS - 1, 0);
    this.cycles = int(d.cycles, 0, Number.MAX_SAFE_INTEGER, 0);
    this.made = int(d.made, 0, Number.MAX_SAFE_INTEGER, 0);
    this.used = int(d.used, 0, Number.MAX_SAFE_INTEGER, 0);
    this.diverted = int(d.diverted, 0, Number.MAX_SAFE_INTEGER, 0);
    for (const e of d.slots) {
      if (!e || !this.has(e.station, e.commodity)) continue;
      const s = this.slot(e.station, e.commodity), cap = s.profile.capacity * MILLI;
      s.available = int(e.available, 0, cap, s.available);
      s.reserved = int(e.reserved, 0, cap - s.available, 0);
      s.incoming = int(e.incoming, 0, cap - s.available - s.reserved, 0);
      s.claimed = int(e.claimed, 0, cap - s.available - s.reserved - s.incoming, 0);
      s.unmet = int(e.unmet, 0, UNMET_LIMIT, 0);
      s.short = e.short === true;
      s.recovered = int(e.recovered, 0, Number.MAX_SAFE_INTEGER, 0);
      s.output = int(e.output, 0, OUTPUT_MAX, MILLI);
    }
  }
}

const key = (station: string, commodity: Commodity) => `${station}/${commodity}`;
const whole = (n: number) => (Number.isInteger(n) && n > 0 && n <= 1_000_000 ? n : 0);

/** the economy as one of the world's systems (#49): the same arithmetic in a full tick and in a quiet step */
export class ColonyEconomy implements WorldSystem {
  readonly name = 'colonies';
  readonly economy: Economy;
  constructor(economy = new Economy()) { this.economy = economy; }
  step(ms: number) { this.economy.advance(ms); }
  quietStep(ms: number) { this.economy.advance(ms); }
  checkpoint() { return this.economy.checkpoint(); }
  restore(data: unknown) { this.economy.restore(data); }
}
