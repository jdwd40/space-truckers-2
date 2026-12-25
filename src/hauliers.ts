/**
 * AI hauliers (#59): a small fixed fleet that keeps the colonies supplied when drivers do not. Each haulier takes one
 * freight contract at a time through the same market calls as a driver (`Freight.accept`, `load`, `deliver`, `fail`),
 * drives a real route to the depot and on to the destination, and takes its next job from where it unloaded.
 *
 * A trip is one thing in two forms:
 * - on the road (somebody is playing): a real ship in the traffic, pinned `freight` so it keeps its identity out of
 *   sight, routed round closures and held up by queues like any other. Far from every driver the traffic itself
 *   simulates it more coarsely.
 * - kept (the world is quiet, or was just restored): the place it had reached and the milliseconds it has travelled
 *   since along its legal route. It goes back on the road at the point it has reached (`toRoad`).
 *
 * What it decides, it decides on beats of world time (`HAUL.beatMs`), in full ticks and quiet steps alike, so a long
 * quiet step and many short ones give the same trips. Nothing here emits an outcome: a haulier has no account to pay.
 * Ambient trucks are not hauliers and never touch stock.
 */
import { COLONIES, type Commodity } from './colonies';
import { FREIGHT, classFor, lotMax, lotMin, type Contract, type Freight } from './freight';
import type { WorldSystem } from './multiplayer/lifecycle';
import type { Goal, Network, Route, Seg } from './network';
import { CLASSES } from './sim/rules';
import type { Traffic, Veh, VType } from './traffic';

export const HAULIERS_VERSION = 1;

export const HAUL = {
  /** hauliers in the world, one based at each colony in turn */
  fleet: 8,
  /** world milliseconds between decisions: a whole number of ticks, and a whole number of beats to an economy cycle */
  beatMs: 6_000,
  /** world milliseconds at a dock to load, to unload, or to pass through one on the way */
  dockMs: 20_000,
  /** how fast a kept trip covers its route, as a share of the posted limits: the median of trips driven in traffic (docs/hauliers.md) */
  keptPace: 0.7,
  /**
   * How far below its target a colony falls before a haulier is sent, as a share of the target. Until then the
   * shortage, and the extra it pays, is there for drivers.
   */
  callShare: 0.15,
  /** spare units a haulier leaves at a depot: the starter loads kept open there for drivers */
  leaveSpare: FREIGHT.starters * lotMax(0),
  /** the smallest load worth a trip: a haulier never takes a starter load */
  minLot: lotMin(1),
} as const;

/** a place on the road and how long the trip has run since, in world milliseconds; `side` is the slip lane it was in */
export interface KeptPlace { seg: number; s: number; side: -1 | 0 | 1; ms: number }

/**
 * What a haulier is doing. `idle`: standing at `at`. `load`, `unload` and `pass`: at the dock of `at` until `until`
 * (a pass is a route that turns round through a station). `road`: driving to `to`.
 */
export type HaulPhase = 'idle' | 'load' | 'unload' | 'pass' | 'road';

/** a haulier as it is kept in a checkpoint */
export interface HaulierState {
  id: string;
  phase: HaulPhase;
  /** the station it stands at, or last left */
  at: string;
  /** where it is driving to: the depot, then the destination */
  to: string | null;
  /** the freight contract it holds; null when idle, or driving on after the contract ended without it */
  contractId: string | null;
  until: number;
  place: KeptPlace | null;
  /** its record: loads delivered, units delivered, what those contracts paid (to nobody), and contracts that failed */
  trips: number; units: number; paid: number; failed: number;
}
interface Haulier extends HaulierState {
  veh: Veh | null;
  /** the kept trip's route from `place`, worked out once */
  plan: KeptPlan | null;
}
interface KeptPlan { place: KeptPlace; route: Route; total: number }

export interface HauliersCheckpoint { v: number; fleet: HaulierState[] }

/** the road the hauliers drive on */
export interface HaulRoad { net: Network; traffic: Traffic }

/** what each class of load rides in; water goes by tanker */
const RIG: readonly VType[] = ['van', 'rig', 'long', 'train'];
const rigFor = (c: Contract | null): VType => (!c ? 'rig' : c.commodity === 'water' && c.cls < 3 ? 'tanker' : RIG[c.cls]);

/** legal travel along a route stretch by stretch, with what the router adds for each turn, in milliseconds of legal time */
function stretches(net: Network, seg: Seg, s: number, route: Route) {
  return net.routeStretches(route, seg, s).map((p, i) => ({ ...p, ms: net.legalTime(p.seg, p.s0, p.s1) * 1000, pen: (route.trans[i]?.pen ?? 0) * 1000 }));
}

export class Hauliers implements WorldSystem {
  readonly name = 'hauliers';
  private fleet: Haulier[] = [];
  private readonly segIndex = new Map<Seg, number>();
  private readonly byStation = new Map<string, { arr: Seg[]; dep: Seg[]; goals: Goal[] }>();

  /** `nowMs` is world time at the end of the step being taken */
  constructor(readonly freight: Freight, private readonly road: HaulRoad, private readonly nowMs: () => number, size: number = HAUL.fleet) {
    road.net.segs.forEach((s, i) => this.segIndex.set(s, i));
    for (const st of road.net.stations) this.byStation.set(st.id, { arr: st.arr, dep: st.dep, goals: road.net.stationGoals(st) });
    for (let i = 0; i < size; i++) this.fleet.push(this.idle(`h${i + 1}`, COLONIES[i % COLONIES.length].station));
  }

  private idle(id: string, at: string): Haulier {
    return { id, phase: 'idle', at, to: null, contractId: null, until: 0, place: null, trips: 0, units: 0, paid: 0, failed: 0, veh: null, plan: null };
  }

  /** whether `holder` is a haulier that still has contract `id`: such a contract needs no seat to be live */
  holds(holder: string, id: string): boolean { return this.fleet.some((h) => h.id === holder && h.contractId === id); }
  /** every haulier as it now is */
  states(): HaulierState[] { return this.fleet.map((h) => this.stateOf(h)); }
  /** the ship a haulier is driving, while it is on the road */
  vehOf(id: string): Veh | null { return this.fleet.find((h) => h.id === id)?.veh ?? null; }

  // ------------------------------------------------------------------ time

  /** one full tick: ships that have reached a dock, trips waiting for a clear place on the road, and on a beat what to do next */
  step(ms: number): void {
    const now = this.nowMs();
    for (const h of this.fleet) {
      if (h.phase !== 'road') continue;
      if (h.veh) { if (h.veh.dead) this.offRoad(h, now); }
      // no room for it on the road yet: the trip runs on as a kept one
      else if (!this.toRoad(h)) h.place!.ms += ms;
    }
    if (now % HAUL.beatMs < ms) this.beat(now, true);
  }

  /** a quiet step, ending now: the authority never steps past a beat, so one is taken only at the end */
  quietStep(ms: number): void {
    const now = this.nowMs();
    this.offRoads();
    for (const h of this.fleet) if (h.phase === 'road') h.place!.ms += ms;
    if (now % HAUL.beatMs < ms) this.beat(now, false);
  }

  /** the ships become kept trips: the traffic they are in stands still and will be drawn afresh (#49) */
  private offRoads(): void {
    for (const h of this.fleet) if (h.veh) {
      if (h.veh.dead) { this.offRoad(h, this.nowMs()); if (h.phase !== 'road') continue; }
      if (!h.veh) continue;
      h.place = this.placeOf(h.veh); h.plan = null;
      h.veh.dead = true; h.veh = null;
    }
  }

  /** put every kept trip back on the road, before the ambient traffic is drawn around it */
  wake(): void { for (const h of this.fleet) if (h.phase === 'road' && !h.veh) this.toRoad(h); }

  private beat(now: number, live: boolean): void {
    for (const h of this.fleet) {
      const c = this.contractOf(h);
      // the same limit as a driver's contract clock; the ship drives on empty to where it was going
      if (c && now - c.acceptedMs > c.target * FREIGHT.timeoutFactor * 1000) this.drop(h, c, 'timeout', now);
      if (h.phase === 'road' && h.place && !h.veh) this.arriveKept(h, now);
      if ((h.phase === 'load' || h.phase === 'unload' || h.phase === 'pass') && now >= h.until) this.leaveDock(h, now, live);
    }
    this.dispatch(now, live);
  }

  // ------------------------------------------------------------------ jobs

  /**
   * Send idle hauliers where they are needed: the colony furthest below its target first, counting what is already on
   * the road or promised to it, from the nearest depot with goods to spare, by the nearest idle haulier. A colony at
   * its target draws none, so whatever drivers bring is a trip no haulier makes.
   */
  private dispatch(now: number, live: boolean): void {
    if (!this.fleet.some((h) => h.phase === 'idle')) return;
    const eco = this.freight.economy;
    const wants: { station: string; commodity: Commodity; short: number; share: number }[] = [];
    for (const col of COLONIES) for (const commodity of col.needs) {
      const k = eco.stock(col.station, commodity);
      const short = Math.min(k.target - k.available - k.incoming - k.claimed, k.free);
      if (short >= Math.max(HAUL.minLot, k.target * HAUL.callShare)) wants.push({ station: col.station, commodity, short, share: short / k.target });
    }
    wants.sort((a, b) => b.share - a.share);
    for (const w of wants) {
      const depot = COLONIES.filter((c) => c.exports === w.commodity)
        .map((c) => ({ station: c.station, spare: eco.stock(c.station, w.commodity).spare - HAUL.leaveSpare, time: this.time(c.station, w.station) }))
        .filter((d) => d.spare >= HAUL.minLot).sort((a, b) => a.time - b.time)[0];
      if (!depot) continue;
      const h = this.fleet.filter((x) => x.phase === 'idle').sort((a, b) => this.time(a.at, depot.station) - this.time(b.at, depot.station))[0];
      if (!h) return;
      const most = Math.min(w.short, depot.spare, lotMax(CLASSES.length - 1));
      // a load already on the board for that colony goes first; otherwise the market is asked for one
      const open = this.freight.offersFrom(depot.station)
        .filter((o) => o.to === w.station && o.expiresMs > now && o.qty >= HAUL.minLot && o.qty <= most).sort((a, b) => b.qty - a.qty)[0];
      const offer = open ?? this.freight.commission(depot.station, w.station, most, now);
      const c = offer && this.freight.accept(offer.id, h.id, h.at, now);
      if (!c) continue;
      h.contractId = c.id;
      if (h.at === c.from) { h.phase = 'load'; h.until = now + HAUL.dockMs; }
      else this.setOff(h, c.from, live);
    }
  }

  private time(from: string, to: string): number { return from === to ? 0 : this.freight.roads.legal[`${from}>${to}`]?.time ?? Infinity; }
  private contractOf(h: Haulier): Contract | null {
    const c = h.contractId ? this.freight.contract(h.contractId) : null;
    return c && (c.status === 'accepted' || c.status === 'loaded') ? c : null;
  }

  /** the contract ends without delivery: goods released or written off by the market, as for a driver */
  private drop(h: Haulier, c: Contract, reason: 'timeout' | 'lost', now: number): void {
    this.freight.fail(c.id, reason, now);
    h.contractId = null; h.failed++;
    if (h.phase === 'load') h.phase = 'idle';
  }

  /** time at the dock is up: loaded and away, unloaded and free, or out of the far side of a pass */
  private leaveDock(h: Haulier, now: number, live: boolean): void {
    if (h.phase === 'pass') { this.setOff(h, h.to!, live); return; }
    const c = h.phase === 'load' ? this.contractOf(h) : null;
    if (c && this.freight.load(c.id, now)) { this.setOff(h, c.to, live); return; }
    if (c) this.drop(h, c, 'lost', now);
    h.phase = 'idle';
  }

  /** at the dock it was driving to: a load lands, once, and is unloaded; an empty rig starts loading */
  private arrive(h: Haulier, now: number): void {
    const c = this.contractOf(h);
    h.at = h.to!; h.to = null; h.place = null; h.plan = null; h.veh = null;
    h.phase = 'idle';
    if (!c) { h.contractId = null; return; }
    if (c.status === 'accepted') { h.phase = 'load'; h.until = now + HAUL.dockMs; return; }
    const landed = this.freight.deliver(c.id, now);
    h.contractId = null;
    if (landed !== null) { h.trips++; h.units += landed; h.paid += c.pay; }
    h.phase = 'unload'; h.until = now + HAUL.dockMs;
  }

  // ------------------------------------------------------------------ on the road

  /** leave the dock at `h.at` for `to` */
  private setOff(h: Haulier, to: string, live: boolean): void {
    h.phase = 'road'; h.to = to; h.until = 0; h.plan = null;
    const goals = this.byStation.get(to)!.goals;
    let best: Seg | null = null, cost = Infinity;
    for (const seg of this.byStation.get(h.at)!.dep) {
      const r = this.road.net.route(seg, DEPART_S, goals, 0, live);
      if (r && r.cost < cost) { cost = r.cost; best = seg; }
    }
    h.place = { seg: this.segIndex.get(best ?? this.byStation.get(h.at)!.dep[0])!, s: DEPART_S, side: 0, ms: 0 };
  }

  /** where a ship is, as a kept place it can carry on from */
  private placeOf(v: Veh): KeptPlace {
    const seg = v.seg, side = v.lane >= seg.lanes ? 1 : v.lane < 0 ? -1 : 0;
    // past the point routes are measured to, a dock road leads only into the dock
    const s = seg.arrStation ? Math.min(v.s, seg.len - ARRIVE_BACK) : v.s;
    return { seg: this.segIndex.get(seg)!, s: Math.max(0, Math.min(seg.len, s)), side, ms: 0 };
  }

  private planOf(h: Haulier): KeptPlan | null {
    const k = h.place!;
    if (h.plan?.place === k) return h.plan;
    const seg = this.road.net.segs[k.seg];
    const route = this.road.net.route(seg, k.s, this.byStation.get(h.to!)!.goals, k.side);
    if (!route) return null;
    const total = Math.ceil(stretches(this.road.net, seg, k.s, route).reduce((n, p) => n + p.ms + p.pen, 0) / HAUL.keptPace);
    return (h.plan = { place: k, route, total });
  }

  private arriveKept(h: Haulier, now: number): void {
    const plan = this.planOf(h);
    if (plan && h.place!.ms >= plan.total) this.arrive(h, now);
  }

  /** where a kept trip has got to: along its route by the time it has run */
  private reached(h: Haulier): { seg: Seg; s: number; side: number } | null {
    const k = h.place!, plan = this.planOf(h), net = this.road.net;
    if (!plan) return null;
    const from = net.segs[k.seg];
    if (k.ms <= 0) return { seg: from, s: k.s, side: k.side };
    let left = k.ms * HAUL.keptPace;
    for (const p of stretches(net, from, k.s, plan.route)) {
      if (left < p.ms) {
        let lo = p.s0, hi = p.s1;
        for (let i = 0; i < 24; i++) { const mid = (lo + hi) / 2; if (net.legalTime(p.seg, p.s0, mid) * 1000 < left) lo = mid; else hi = mid; }
        return { seg: p.seg, s: lo, side: 0 };
      }
      left -= p.ms;
      if (left < p.pen) return { seg: p.seg, s: p.s1, side: 0 };
      left -= p.pen;
    }
    return { seg: plan.route.goal.seg, s: plan.route.goal.s, side: 0 };
  }

  /**
   * Put a kept trip on the road where it has got to, or a little further on if a ship stands there. False if there is
   * no clear place: it is tried again next tick.
   */
  private toRoad(h: Haulier): boolean {
    const at = this.reached(h);
    if (!at) return false;
    const tr = this.road.traffic, seg = at.seg, c = this.contractOf(h);
    const type = rigFor(c), trailers = CLASSES[c?.cls ?? 1].trailers, len = 30 + trailers.reduce((n, t) => n + t + 4, 0);
    const exit = this.road.net.route(seg, at.s, this.byStation.get(h.to!)!.goals)?.trans[0];
    // an exit coming up is taken from the lane beside it; otherwise trucks keep to the outer lanes
    const left = exit?.type === 'exit' && exit.from === seg && exit.side < 0 && exit.fromS - at.s < 6000;
    const lanes = Array.from({ length: seg.lanes }, (_, i) => (left ? i : seg.lanes - 1 - i));
    for (let ahead = 0; ahead <= 5; ahead++) {
      const s = at.s + ahead * 60;
      if (s > seg.len - 5 || (seg.arrStation && s > seg.len - ARRIVE_BACK && ahead)) break;
      for (const lane of lanes) {
        if (tr.deadLane(seg, lane, s) || seg.blocks.some((b) => b.lane === lane && b.s1 > s - len - 40 && b.s0 < s + 200)) continue;
        if (!tr.laneFree(seg, s, lane, len, 40, 60)) continue;
        const v = tr.add(type, seg, s, lane);
        v.setTrailers(trailers);
        v.resetTrail();
        // out of a hangar it is hidden by the floor until the door, as other departures are
        if (seg.depStation && s < 200) { v.age = 0.8; v.v = Math.min(v.v, 70); }
        v.dest = h.to;
        tr.pin(v, 'freight');
        tr.reroute(v);
        h.veh = v; h.place = null; h.plan = null;
        return true;
      }
    }
    return false;
  }

  /** a haulier's ship has left the road: into the dock it was bound for, through another on the way, or lost */
  private offRoad(h: Haulier, now: number): void {
    const v = h.veh!, dock = v.seg.arrStation;
    h.veh = null;
    if (dock && dock.id === h.to) { this.arrive(h, now); return; }
    if (dock && this.byStation.get(dock.id)!.dep.length) {
      // a route that turns round through a station: the same trip, out of the other side
      h.at = dock.id; h.phase = 'pass'; h.until = now + HAUL.dockMs; h.place = null;
      return;
    }
    const c = this.contractOf(h);
    if (c) this.drop(h, c, 'lost', now);
    h.phase = 'idle'; h.to = null; h.place = null;
  }

  // ------------------------------------------------------------------ kept

  private stateOf(h: Haulier): HaulierState {
    return {
      id: h.id, phase: h.phase, at: h.at, to: h.to, contractId: h.contractId, until: h.phase === 'idle' ? 0 : h.until,
      place: h.veh ? this.placeOf(h.veh) : h.place ? { ...h.place } : null,
      trips: h.trips, units: h.units, paid: h.paid, failed: h.failed,
    };
  }

  checkpoint(): HauliersCheckpoint { return { v: HAULIERS_VERSION, fleet: this.states() }; }

  /**
   * Put a saved fleet back, after the market: the two were kept together. A haulier whose record does not make sense
   * on this network (a place or a station that is gone) stands idle at its base; its contract, no longer held, is then
   * closed with the others nobody holds.
   */
  restore(data: unknown): void {
    const d = data as Partial<HauliersCheckpoint> | null;
    if (!d || typeof d !== 'object' || d.v !== HAULIERS_VERSION || !Array.isArray(d.fleet)) throw new Error('hauliers checkpoint is not one this build can read');
    const count = (n: unknown) => (Number.isSafeInteger(n) && (n as number) >= 0 ? (n as number) : 0);
    const segs = this.road.net.segs;
    this.fleet = this.fleet.map((base) => {
      const k = d.fleet!.find((x) => x?.id === base.id);
      const fresh = this.idle(base.id, base.at);
      if (!k) return fresh;
      const h: Haulier = { ...fresh, trips: count(k.trips), units: count(k.units), paid: count(k.paid), failed: count(k.failed) };
      if (!this.byStation.has(k.at) || !['idle', 'load', 'unload', 'pass', 'road'].includes(k.phase)) return h;
      h.at = k.at;
      if (k.phase === 'idle') return h;
      const bound = k.phase === 'road' || k.phase === 'pass';
      if (bound && !(k.to && this.byStation.has(k.to))) return h;
      const p = k.place;
      if (k.phase === 'road' && !(p && segs[p.seg] && Number.isFinite(p.s) && p.s >= 0 && p.s <= segs[p.seg].len)) return h;
      const c = k.contractId ? this.freight.contract(k.contractId) : null;
      const live = !!c && c.holder === h.id && (c.status === 'accepted' || c.status === 'loaded');
      if (k.phase === 'load' && !live) return h;
      h.phase = k.phase; h.to = bound ? k.to : null; h.until = count(k.until); h.contractId = live ? k.contractId : null;
      if (k.phase === 'road') h.place = { seg: p!.seg, s: p!.s, side: p!.side === 1 || p!.side === -1 ? p!.side : 0, ms: count(p!.ms) };
      return h;
    });
  }
}

/** where a departing ship starts on a dock road, inside the hangar */
const DEPART_S = 25;
/** routes to a station end this far short of the end of its dock road (`Network.stationGoals`) */
const ARRIVE_BACK = 150;
