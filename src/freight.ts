/**
 * Colony freight contracts (#57): the authority's job market. Offers match a colony's spare export to another colony's
 * room for it, quote every term, and become contracts that reserve goods and room as one action, load once, settle
 * once, and release or write off what they held when they end early.
 *
 * Pure and deterministic: no clock of its own (callers pass world milliseconds), no randomness beyond a seeded mixer
 * over the offer counter, no sockets or seats. It is a `WorldSystem` named `freight`, checkpointed with the world and
 * restored before anyone connects. The authority drives it (board, accept, load, deliver, cancel, fail, timeouts);
 * AI hauliers (#59, src/hauliers.ts) use the same calls with their own holder ids.
 *
 * Books: an offer holds nothing. Acceptance reserves `qty` of the commodity at the depot (`Economy.reserve`) and
 * claims room for it at the destination (`Economy.claim`), both or neither. Loading dispatches the units into transit
 * (`incoming` at the destination); delivery lands them (`arrive`). A contract cancelled or failed before loading gives
 * both back; after loading its units are lost (`writeOff`), never returned to a shelf they are not on and never
 * recreated. An illegal load (#63, src/underworld.ts) is the same contract with a private part and other goods: `secure`,
 * `ship`, `giveBack` and `lose` are the only places that tell them apart. Pay is fixed at acceptance and settled by the authority's money outcome, once, by the contract id.
 */
import { COLONIES, type Commodity } from './colonies';
import type { Economy, StockView } from './economy';
import type { WorldSystem } from './multiplayer/lifecycle';
import { CLASSES, type Job } from './sim/rules';
import { Rng } from './sim/rng';
import type { Illicit } from './underworld';

export const FREIGHT_VERSION = 1;

/** the market's tuning (see docs/freight.md) */
export const FREIGHT = {
  /** open offers kept per depot station */
  perStation: 4,
  /** world milliseconds an offer stays open before it is withdrawn and requoted at the stocks of the day */
  offerTtlMs: 20 * 60_000,
  /** pay rises by up to this share of the base quote as the destination runs short */
  shortagePayMax: 0.5,
  /** a pickup away from the driver's station pays this much more, for the empty leg */
  remotePremium: 1.2,
  /** a contract fails when its clock passes this multiple of its deadline */
  timeoutFactor: 2,
  /** the smallest load offered, in units */
  minLot: 3,
  /** small loads kept open at every depot for drivers of any rank: newcomers arriving together each find one */
  starters: 2,
  /** closed contracts kept for the record */
  keepClosed: 64,
} as const;

/** how a contract's deadline follows from the legal travel time of its fastest route: (legal + startStop per leg) × slack + grace */
export interface DeadlineRule { slack: number; startStop: number; grace: number }

/** what the market needs to know about the roads: legal times and distances between stations, and the corridor pairs */
export interface FreightRoads {
  /** legal time (s) and distance between every pair of stations, by `from>to` */
  legal: Readonly<Record<string, { time: number; distance: number }>>;
  /** whether two stations are the ends of a fast corridor (a tighter deadline rule) */
  corridor(a: string, b: string): boolean;
  /** the deadline rules: most contracts, and a direct run along a corridor */
  deadline: DeadlineRule;
  corridorDeadline: DeadlineRule;
}

/** a quoted job on the market, open to anyone until it is accepted or expires */
export interface Offer {
  id: string;
  from: string; to: string;
  commodity: Commodity; qty: number;
  /** the rig class the load needs (CLASSES index) */
  cls: number;
  /** the fastest legal route from the depot: distance and seconds at the posted limits */
  distance: number; legalTime: number;
  /** seconds allowed from acceptance for a run starting at the depot */
  deadline: number;
  /** pay for a driver already at the depot; `base` is before the shortage factor `urgency` (0..1) raised it */
  pay: number; base: number; urgency: number;
  issuedMs: number; expiresMs: number;
}

export type ContractStatus = 'accepted' | 'loaded' | 'delivered' | 'cancelled' | 'failed';
export type FailReason = 'timeout' | 'lost' | 'confiscated' | 'orphaned' | 'restore';

/** an accepted offer: who holds it, what it reserved, and what became of it */
export interface Contract {
  id: string;
  /** who took it: a seat key, or an AI haulier's id */
  holder: string;
  status: ContractStatus;
  from: string; to: string; commodity: Commodity; qty: number; cls: number;
  /** fixed at acceptance */
  pay: number;
  /** seconds allowed on the contract clock, for this holder's run (a remote pickup includes the leg to the depot) */
  target: number;
  /** accepted at a board away from the depot */
  remote: boolean;
  acceptedMs: number;
  loadedMs: number | null;
  closedMs: number | null;
  reason: FailReason | 'cancelled' | null;
  /**
   * the reservation and claim were made: false for a contract adopted on restore whose units could not be found, and for
   * contraband (#63), which no colony's books hold
   */
  backed: boolean;
  /** the private part of an illegal load (#63); absent on a legal one. Never sent to anyone but its holder */
  illicit?: Illicit;
}

export interface FreightCheckpoint {
  v: number;
  issued: number;
  offers: Offer[];
  contracts: Contract[];
  closed: Contract[];
}

/** how a viewer sees a board: their rank, whether this is their first delivery, and the world time */
export interface Viewer {
  rank: number; first: boolean; nowMs: number;
  /** who is looking: first-timers at one board start on different starter rows, so two need not race for one load */
  key?: string;
}
/** a small stable hash of a holder key, to vary a board's order by viewer */
const hashOf = (s: string) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h; };

const COMMODITY_NAME: Record<Commodity, string> = { water: 'Water', ore: 'Ore', gold: 'Gold', food: 'Food' };
/** what the job board and the HUD call a load */
export const cargoLabel = (commodity: Commodity, qty: number) => `${COMMODITY_NAME[commodity]} ×${qty}`;
const round5 = (n: number) => Math.round(n / 5) * 5;
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/** the most units a rig of each class carries: its payload, one unit a tonne */
export const lotMax = (cls: number) => CLASSES[cls].payloadTonnes;
export const lotMin = (cls: number) => (cls === 0 ? FREIGHT.minLot : lotMax(cls - 1) + 1);
/** the smallest rig class that carries `qty` units */
export function classFor(qty: number): number {
  for (let c = 0; c < CLASSES.length; c++) if (qty <= lotMax(c)) return c;
  return CLASSES.length - 1;
}

/** how badly a destination wants more: 0 at or above its target, 1 when it is going short */
export function urgencyOf(stock: StockView): number {
  if (stock.short) return 1;
  return stock.target > 0 ? clamp01(stock.wanted / stock.target) : 0;
}

/** a small deterministic mixer: the same seed and counter give the same draws, on any run */
function mixer(seed: number, n: number, salt: string): Rng {
  let h = (seed ^ Math.imul(n + 1, 0x9e3779b1)) >>> 0;
  for (let i = 0; i < salt.length; i++) h = Math.imul(h ^ salt.charCodeAt(i), 0x01000193) >>> 0;
  return new Rng(h || 1);
}

export class Freight implements WorldSystem {
  readonly name = 'freight';
  private offers = new Map<string, Offer>();
  private contracts = new Map<string, Contract>();
  private closedList: Contract[] = [];
  private issued = 0;
  private readonly seed: number;
  private readonly ids: () => string;

  constructor(readonly economy: Economy, readonly roads: FreightRoads, opts: { seed?: number; ids?: () => string } = {}) {
    this.seed = opts.seed ?? 1;
    this.ids = opts.ids ?? (() => `c_${globalThis.crypto.randomUUID()}`);
  }

  // ------------------------------------------------------------------ offers

  /** the colony docked at `station`, or null for a station that trades nothing (Police HQ, services) */
  private colony(station: string) { return COLONIES.find((c) => c.station === station) ?? null; }

  /** open offers loading at `station`, oldest first */
  offersFrom(station: string): Offer[] {
    return [...this.offers.values()].filter((o) => o.from === station);
  }
  offer(id: string): Offer | null { return this.offers.get(id) ?? null; }
  /** every open offer */
  allOffers(): Offer[] { return [...this.offers.values()]; }

  /**
   * Withdraw offers at `station` that are past their time or can no longer be filled (the depot's spare stock or the
   * destination's room has gone to another claim), and top the board up to `perStation`, a starter load among them.
   */
  refresh(station: string, nowMs: number): void {
    const col = this.colony(station);
    if (!col) return;
    const spare = this.economy.stock(station, col.exports).spare;
    for (const o of this.offersFrom(station)) {
      if (o.expiresMs <= nowMs || o.qty > spare || this.economy.stock(o.to, o.commodity).free < o.qty) this.offers.delete(o.id);
    }
    if (spare < FREIGHT.minLot) return;
    // destinations that use what this colony makes and have room for a lot of it, nearest first
    const takers = COLONIES.filter((c) => c.needs.includes(col.exports) && c.station !== station)
      .map((c) => ({ station: c.station, stock: this.economy.stock(c.station, col.exports), time: this.roads.legal[`${station}>${c.station}`]?.time ?? Infinity }))
      .filter((t) => t.stock.free >= FREIGHT.minLot && Number.isFinite(t.time))
      .sort((a, b) => a.time - b.time);
    if (!takers.length) return;
    let open = this.offersFrom(station);
    // starter loads: the smallest class to the nearest taker, so new drivers always have a run they can take
    // (they come on top of a full board: old loads for the bigger rigs never crowd them out)
    for (let n = open.filter((o) => o.cls === 0).length; n < FREIGHT.starters; n++) {
      const t = takers[0];
      this.issue(station, t.station, col.exports, Math.min(lotMax(0), spare, t.stock.free), 0, t.stock, nowMs);
      open = this.offersFrom(station);
    }
    for (let guard = 0; open.length < FREIGHT.perStation && guard < FREIGHT.perStation * 2; guard++) {
      const rng = mixer(this.seed, this.issued, station);
      const t = rng.pick(takers);
      const most = Math.min(spare, t.stock.free);
      const classes = CLASSES.map((_, c) => c).filter((c) => lotMin(c) <= most);
      if (!classes.length) break;
      const cls = rng.pick(classes);
      const qty = Math.min(most, lotMin(cls) + rng.int(lotMax(cls) - lotMin(cls) + 1));
      this.issue(station, t.station, col.exports, qty, cls, t.stock, nowMs);
      open = this.offersFrom(station);
    }
  }

  /** an id for a contract: the same form for every load, so an id says nothing about what it is for */
  newId(): string { return this.ids(); }

  /** the run from one dock to another for a rig of class `cls`: its length, its deadline and the base pay */
  price(from: string, to: string, cls: number): Pick<Offer, 'distance' | 'legalTime' | 'deadline' | 'base'> {
    const legal = this.roads.legal[`${from}>${to}`];
    const rule = this.roads.corridor(from, to) ? this.roads.corridorDeadline : this.roads.deadline;
    return {
      distance: legal.distance, legalTime: legal.time, deadline: (legal.time + rule.startStop) * rule.slack + rule.grace,
      base: round5((80 + (legal.distance / 1000) * 15) * CLASSES[cls].mult),
    };
  }

  private issue(from: string, to: string, commodity: Commodity, qty: number, cls: number, dest: StockView, nowMs: number): Offer {
    const urgency = urgencyOf(dest), { base, ...run } = this.price(from, to, cls);
    const o: Offer = {
      id: this.ids(), from, to, commodity, qty, cls, ...run,
      pay: round5(base * (1 + FREIGHT.shortagePayMax * urgency)), base, urgency,
      issuedMs: nowMs, expiresMs: nowMs + FREIGHT.offerTtlMs,
    };
    this.issued++;
    this.offers.set(o.id, o);
    return o;
  }

  /**
   * Issue a load for a named destination and size (#59): what an AI haulier asks for when no open offer suits the
   * colony that needs it. Priced and held to the same stock as any other offer, and open to anyone until it is taken.
   * Null if the depot does not sell the goods the destination uses, or either has no room for that many.
   */
  commission(from: string, to: string, qty: number, nowMs: number): Offer | null {
    const col = this.colony(from), dst = this.colony(to);
    if (!col || !dst || !dst.needs.includes(col.exports) || !this.roads.legal[`${from}>${to}`]) return null;
    if (!Number.isInteger(qty) || qty < FREIGHT.minLot || qty > lotMax(CLASSES.length - 1)) return null;
    const stock = this.economy.stock(to, col.exports);
    if (this.economy.stock(from, col.exports).spare < qty || stock.free < qty) return null;
    return this.issue(from, to, col.exports, qty, classFor(qty), stock, nowMs);
  }

  /** an offer as a driver standing at `at` sees it: a remote pickup adds the empty leg to its deadline and pay */
  quote(o: Offer, at: string, rank: number): Job {
    const remote = at !== o.from;
    const leg = remote ? this.roads.legal[`${at}>${o.from}`] : null;
    const rule = this.roads.deadline;
    const target = leg ? (o.legalTime + leg.time + rule.startStop * 2) * rule.slack + rule.grace : o.deadline;
    return {
      id: o.id, cargo: cargoLabel(o.commodity, o.qty), from: o.from, to: o.to, cls: o.cls,
      pay: remote ? round5(o.pay * FREIGHT.remotePremium) : o.pay,
      dist: o.distance + (leg?.distance ?? 0),
      stage: remote ? 'pickup' : 'deliver', target, elapsed: 0,
      locked: CLASSES[o.cls].rank > rank, remote, commodity: o.commodity, qty: o.qty,
    };
  }

  /**
   * The job board at `station` for a viewer: up to three rows. Loads from here first (a first-timer sees the
   * starter load first), then one pickup at the nearest other depot with loads to spare, as the solo board offers.
   */
  board(station: string, viewer: Viewer): Job[] {
    this.refresh(station, viewer.nowMs);
    let local = this.offersFrom(station).sort((a, b) => (viewer.first ? a.cls - b.cls : 0) || a.issuedMs - b.issuedMs);
    if (viewer.first && viewer.key) {
      // the same starter loads to every newcomer, each starting on a different one
      const starters = local.filter((o) => o.cls === 0), rest = local.filter((o) => o.cls !== 0);
      const r = starters.length ? hashOf(viewer.key) % starters.length : 0;
      local = [...starters.slice(r), ...starters.slice(0, r), ...rest];
    }
    const rows = local.slice(0, viewer.first || local.length < 2 ? 3 : 2).map((o) => this.quote(o, station, viewer.rank));
    if (!viewer.first && rows.length < 3) {
      const remote = this.remoteFor(station, viewer.nowMs);
      if (remote) rows.push(this.quote(remote, station, viewer.rank));
      else for (const o of local.slice(rows.length)) if (rows.length < 3) rows.push(this.quote(o, station, viewer.rank));
    }
    // never a board of locked rows while the market has a load this driver's rank can take: the oldest one from here,
    // else from the nearest other depot, leads the board (as the solo board's first row was always open)
    if (!rows.some((r) => !r.locked)) {
      const can = (o: Offer) => CLASSES[o.cls].rank <= viewer.rank;
      const open = local.find(can) ?? this.remoteFor(station, viewer.nowMs, can);
      if (open) { rows.unshift(this.quote(open, station, viewer.rank)); rows.length = Math.min(rows.length, 3); }
    }
    return rows;
  }

  /** the oldest open offer (that `ok` allows) at the nearest other depot, by legal time, that has any */
  private remoteFor(station: string, nowMs: number, ok: (o: Offer) => boolean = () => true): Offer | null {
    const depots = COLONIES.map((c) => c.station).filter((s) => s !== station)
      .map((s) => ({ s, time: this.roads.legal[`${station}>${s}`]?.time ?? Infinity })).filter((d) => Number.isFinite(d.time)).sort((a, b) => a.time - b.time);
    for (const d of depots) {
      this.refresh(d.s, nowMs);
      const open = this.offersFrom(d.s).filter((o) => o.to !== station && ok(o));
      if (open.length) return open[0];
    }
    return null;
  }

  // ------------------------------------------------------------------ contracts

  /**
   * Take an offer for `holder`, standing at `at`: the goods are reserved at the depot and the room claimed at the
   * destination as one action, or nothing changes and null comes back (the offer is withdrawn, so the next board is
   * a useful refresh). The first of two claims on the last units wins; the pay quoted is the pay settled.
   */
  accept(offerId: string, holder: string, at: string, nowMs: number, rank = 99): Contract | null {
    const o = this.offers.get(offerId);
    if (!o || o.expiresMs <= nowMs) { if (o) this.offers.delete(o.id); return null; }
    if (this.contractOf(holder)) return null;
    this.offers.delete(o.id);
    return this.open(o, holder, at, nowMs, undefined, rank);
  }

  /**
   * Turn terms into `holder`'s contract: what it needs is secured as one action, or null and nothing changes. Legal
   * offers come here through `accept`; illegal ones (#63) bring their private part with them.
   */
  open(o: Offer, holder: string, at: string, nowMs: number, illicit?: Illicit, rank = 99): Contract | null {
    if (this.contracts.has(o.id) || this.contractOf(holder)) return null;
    // only what the depot has above its own target is for sale: the last units go to the first claim
    if (illicit?.goods !== 'contraband' && this.economy.stock(o.from, o.commodity).spare < o.qty) return null;
    const secured = this.secure({ from: o.from, to: o.to, commodity: o.commodity, qty: o.qty, illicit });
    if (secured === 'refused') return null;
    const q = this.quote(o, at, rank);
    const c: Contract = {
      id: o.id, holder, status: 'accepted', from: o.from, to: o.to, commodity: o.commodity, qty: o.qty, cls: o.cls,
      pay: q.pay, target: q.target, remote: !!q.remote, acceptedMs: nowMs, loadedMs: null, closedMs: null, reason: null,
      backed: secured === 'held', ...(illicit && { illicit }),
    };
    this.contracts.set(c.id, c);
    return c;
  }

  /**
   * Set aside what a contract needs, all of it or none. A legal load: goods at the depot and room at the destination. A
   * diverted one: the goods only, since they never arrive in any colony's stores. Contraband: nothing the books know.
   */
  private secure(c: Pick<Contract, 'from' | 'to' | 'commodity' | 'qty' | 'illicit'>): 'held' | 'nothing' | 'refused' {
    if (c.illicit?.goods === 'contraband') return 'nothing';
    const eco = this.economy;
    if (!eco.reserve(c.from, c.commodity, c.qty)) return 'refused';
    if (c.illicit || eco.claim(c.to, c.commodity, c.qty)) return 'held';
    eco.release(c.from, c.commodity, c.qty);
    return 'refused';
  }
  /** the goods leave the depot: on the road to the colony that wants them, or (diverted) out of circulation for good */
  private ship(c: Pick<Contract, 'from' | 'to' | 'commodity' | 'qty' | 'illicit'>): boolean {
    return c.illicit ? this.economy.divert(c.from, c.commodity, c.qty) : this.economy.dispatch(c.from, c.to, c.commodity, c.qty);
  }

  contract(id: string): Contract | null { return this.contracts.get(id) ?? this.closedList.find((c) => c.id === id) ?? null; }
  /** the open contract `holder` has, if any */
  contractOf(holder: string): Contract | null {
    for (const c of this.contracts.values()) if (c.holder === holder) return c;
    return null;
  }
  /** every open contract */
  active(): Contract[] { return [...this.contracts.values()]; }
  /** closed contracts, newest last */
  closed(): Contract[] { return [...this.closedList]; }

  /** the load goes aboard at the depot: reserved units leave the shelf and are on the road to the destination */
  load(id: string, nowMs: number): boolean {
    const c = this.contracts.get(id);
    if (!c || c.status !== 'accepted') return false;
    if (c.backed && !this.ship(c)) return false;
    c.status = 'loaded'; c.loadedMs = nowMs;
    return true;
  }

  /** the load reaches the destination dock: it becomes stock there, once. Returns the units landed, or null if there was nothing to land. */
  deliver(id: string, nowMs: number): number | null {
    const c = this.contracts.get(id);
    if (!c || c.status !== 'loaded') return null;
    // an illegal load lands nowhere a colony counts: whoever it was for has it
    const landed = c.backed && !c.illicit ? this.economy.arrive(c.to, c.commodity, c.qty) : 0;
    this.close(c, 'delivered', null, nowMs);
    return landed;
  }

  /**
   * The holder gives the contract up. Before loading, the goods and the room go back ('released'). After loading the
   * load is on the road with the rig and is written off ('lost'): no stock is made to balance it.
   */
  cancel(id: string, nowMs: number): 'released' | 'lost' | null {
    const c = this.contracts.get(id);
    if (!c) return null;
    if (c.status === 'accepted') { this.giveBack(c); this.close(c, 'cancelled', 'cancelled', nowMs); return 'released'; }
    if (c.status === 'loaded') { this.lose(c); this.close(c, 'failed', 'lost', nowMs); return 'lost'; }
    return null;
  }

  /** the contract ends without delivery: the clock ran out, the load was lost or confiscated, or its holder is gone */
  fail(id: string, reason: FailReason, nowMs: number): 'released' | 'lost' | null {
    const c = this.contracts.get(id);
    if (!c) return null;
    if (c.status === 'accepted') { this.giveBack(c); this.close(c, 'failed', reason, nowMs); return 'released'; }
    if (c.status === 'loaded') { this.lose(c); this.close(c, 'failed', reason, nowMs); return 'lost'; }
    return null;
  }

  /** the holder was held up through no fault of their own (#68): the contract's clock has that much more */
  extend(id: string, seconds: number): void { const c = this.contracts.get(id); if (c) c.target += seconds; }

  private giveBack(c: Contract) {
    if (!c.backed) return;
    this.economy.release(c.from, c.commodity, c.qty);
    if (!c.illicit) this.economy.unclaim(c.to, c.commodity, c.qty);
  }
  /** (an illegal load left the books when it was loaded: losing it or having it confiscated changes nothing more) */
  private lose(c: Contract) { if (c.backed && !c.illicit) this.economy.writeOff(c.to, c.commodity, c.qty); }
  private close(c: Contract, status: ContractStatus, reason: Contract['reason'], nowMs: number) {
    c.status = status; c.reason = reason; c.closedMs = nowMs;
    this.contracts.delete(c.id);
    this.closedList.push(c);
    if (this.closedList.length > FREIGHT.keepClosed) this.closedList.splice(0, this.closedList.length - FREIGHT.keepClosed);
  }

  // ------------------------------------------------------------------ restore

  /**
   * A contract the kept world does not know, carried by a seat saved later than the checkpoint (#49): take it on and
   * reserve, claim and (if the load is aboard) dispatch its units now, so the books carry what the rig carries. If the
   * units cannot be found the contract is kept unbacked: it delivers what is incoming (nothing), never new stock.
   */
  adopt(c: Omit<Contract, 'status' | 'closedMs' | 'reason' | 'backed'> & { loaded: boolean }): Contract {
    const existing = this.contracts.get(c.id);
    if (existing) return existing;
    this.offers.delete(c.id); // the kept market may still show the offer it became
    let backed = this.secure(c) === 'held';
    if (backed && c.loaded) backed = this.ship(c);
    const k: Contract = {
      id: c.id, holder: c.holder, status: c.loaded ? 'loaded' : 'accepted', from: c.from, to: c.to, commodity: c.commodity, qty: c.qty, cls: c.cls,
      pay: c.pay, target: c.target, remote: c.remote, acceptedMs: c.acceptedMs, loadedMs: c.loaded ? c.loadedMs ?? c.acceptedMs : null,
      closedMs: null, reason: null, backed, ...(c.illicit && { illicit: c.illicit }),
    };
    this.contracts.set(k.id, k);
    return k;
  }

  /**
   * What the books say became of contracts since the checkpoint was kept: a delivery committed after it lands its
   * units now (once), a cancellation gives them back, a failure writes them off. A settled id the kept market still
   * shows as an open offer (it was taken and settled after the checkpoint) is withdrawn, so nobody can take a contract
   * the books have already closed; if it was delivered, its units are moved from the depot to the destination now, as
   * far as the kept stock allows. A load lost on the road after the checkpoint stays at the depot: nothing is made up.
   * Other unknown ids are ignored.
   */
  reconcile(settled: readonly { id: string; status: string }[], nowMs: number): void {
    for (const s of settled) {
      const o = this.offers.get(s.id);
      if (o) {
        this.offers.delete(s.id);
        const eco = this.economy;
        if (s.status === 'delivered' && !this.contracts.has(s.id) && eco.reserve(o.from, o.commodity, o.qty)) {
          if (!eco.claim(o.to, o.commodity, o.qty)) eco.release(o.from, o.commodity, o.qty);
          else if (eco.dispatch(o.from, o.to, o.commodity, o.qty)) eco.arrive(o.to, o.commodity, o.qty);
          else { eco.release(o.from, o.commodity, o.qty); eco.unclaim(o.to, o.commodity, o.qty); }
        }
      }
      const c = this.contracts.get(s.id);
      if (!c) continue;
      if (s.status === 'delivered') { if (c.status === 'accepted') this.load(s.id, nowMs); this.deliver(s.id, nowMs); }
      else if (s.status === 'cancelled') this.cancel(s.id, nowMs);
      else if (s.status === 'failed') this.fail(s.id, 'restore', nowMs);
    }
  }

  // ------------------------------------------------------------------ the world system

  step(_ms: number) { /* offers age by world time at the next board; contract clocks are the drivers' */ }
  quietStep(_ms: number) { /* as step */ }

  checkpoint(): FreightCheckpoint {
    return { v: FREIGHT_VERSION, issued: this.issued, offers: [...this.offers.values()], contracts: [...this.contracts.values()], closed: [...this.closedList] };
  }

  restore(data: unknown): void {
    const d = data as Partial<FreightCheckpoint> | null;
    if (!d || typeof d !== 'object' || d.v !== FREIGHT_VERSION) throw new Error('freight checkpoint is not one this build can read');
    this.offers.clear(); this.contracts.clear(); this.closedList = [];
    this.issued = Number.isSafeInteger(d.issued) && d.issued! >= 0 ? d.issued! : 0;
    for (const o of d.offers ?? []) if (o && typeof o.id === 'string') this.offers.set(o.id, { ...o });
    for (const c of d.contracts ?? []) if (c && typeof c.id === 'string' && (c.status === 'accepted' || c.status === 'loaded')) this.contracts.set(c.id, { ...c });
    for (const c of d.closed ?? []) if (c && typeof c.id === 'string') this.closedList.push({ ...c });
  }
}
