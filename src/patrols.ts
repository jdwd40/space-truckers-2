/**
 * AI patrols and callable backup (#62): a fixed roster of named police units that patrol whether or not a human is
 * policing, attend incidents, and come when an officer asks for backup.
 *
 * A unit is one thing in two forms, as an AI haulier is (src/hauliers.ts): a real `police` ship in the traffic while
 * somebody is playing, pinned `patrol` so it keeps its identity out of sight; and a kept place with the time it has
 * run since while the world is quiet or was just restored. Where this roster is installed the traffic draws no police
 * ships at random (`Traffic.ambientPolice`), so every police ship on the road is a unit or an incident's crew.
 *
 * Coverage: a beat is the road between two neighbouring stations. A unit reaching a station takes the beat that is
 * most short of units for the drivers on it, and otherwise the beat out of that station nobody has driven for longest.
 * A human officer on duty counts as a unit on the beat they are driving, so AI units move to the others. The roster is
 * never cut, and a unit with a task is never taken off it for coverage.
 *
 * Calls: one call per incident, and one open backup call per officer; officers at one scene share its call, and a unit
 * holds at most one assignment. Incidents reuse src/incidents.ts through `Responders`: the unit sent becomes the
 * scene's `police` and the existing arrival, repair and release run unchanged. No scene is ever created here.
 *
 * Everything is decided on beats of world time (`PATROL_AI.beatMs`), in full ticks and quiet steps alike.
 */
import { HAUL, type KeptPlace } from './hauliers';
import type { Incident, Incidents, Responders } from './incidents';
import type { WorldSystem } from './multiplayer/lifecycle';
import type { Goal, Network, Route, Seg } from './network';
import type { BackupRec, BackupState } from './sim/backup';
import { isAcross, type Traffic, type Veh } from './traffic';

export const PATROLS_VERSION = 1;

/**
 * The roster and its calls, as tuning.
 * - `fleet`: units in the world, based at the stations in turn;
 * - `beatMs`: world milliseconds between decisions (the hauliers' beat, so a quiet step never passes one);
 * - `dockMs`: how long a unit is out of sight at a station before it sets off again;
 * - `keptPace`: how fast a kept unit covers its route, as a share of the posted limits;
 * - `neighbours`: each station's beats run to this many of its nearest stations;
 * - `perDriver`: units wanted on a beat for each driver on it;
 * - `haste`: how far over the posted limit a unit answering a call goes, as a multiple of it;
 * - `reachS`: a backup unit must be able to arrive within this many seconds, or the call is unavailable;
 * - `blockedS`: a unit standing this long on its way to a call is blocked, and another is tried;
 * - `crewTravelS`, `slackS`: a crew brought in for an incident arrives about `crewTravelS` after it is due; a roster
 *   unit is sent instead only if it can be there within `slackS` of that;
 * - `askAgainS`: an officer's next request for backup is refused until this long after their last; cancelling is always allowed;
 * - `scene`: officers within this distance of an incident, or of an officer already waiting for backup, share its call;
 * - `near`, `arrive`, `behind`: a unit this close behind the officer follows their lane and stops behind them; it has
 *   arrived within `arrive`; it stops `behind` their tail.
 */
export const PATROL_AI = {
  fleet: 16,
  beatMs: HAUL.beatMs,
  dockMs: 8_000,
  keptPace: 0.7,
  neighbours: 3,
  perDriver: 6,
  haste: 1.3,
  reachS: 240,
  blockedS: 30,
  crewTravelS: 10,
  slackS: 5,
  scene: 600,
  askAgainS: 3,
  near: 450, arrive: 200, behind: 24,
} as const;

/** what a unit is doing: on its beat, driving to a call, or at one. A traffic stop is read from its ship (`busy`). */
/** `pursuit`: sent after a wanted suspect (#70, src/support.ts), which holds it until it gives it back */
export type UnitTask = 'patrol' | 'assigned' | 'scene' | 'pursuit';

/** a unit as it is kept in a checkpoint */
export interface UnitState {
  id: string;
  /** `pass`: out of sight at station `at` until `until`. `road`: driving to `to`. */
  phase: 'pass' | 'road';
  at: string; to: string; until: number;
  place: KeptPlace | null;
  task: UnitTask;
  /** the call it is assigned to */
  call: number | null;
}
interface Unit extends UnitState {
  veh: Veh | null;
  plan: { place: KeptPlace; route: Route; total: number } | null;
  /** the beat it is making for, by index */
  aim: number;
  /** world milliseconds it has stood still on the way to its call */
  stuckMs: number;
}

/** a call as it is kept: only backup calls outlive a restart (an incident's scene does not) */
export interface CallState { id: number; officers: string[] }
interface Call extends CallState {
  /** the incident this call is for; null for an officer's backup call */
  inc: Incident | null;
  /** the roster unit assigned, by id; `crew` when a crew was brought in for the incident */
  unit: string | null;
  crew: Veh | null;
  state: BackupState;
  why: string;
  eta: number;
  /** units that could not get through */
  tried: string[];
  /** wants a unit chosen: done one call a tick, because choosing searches a route for every free unit */
  due: boolean;
}

export interface PatrolsCheckpoint { v: number; units: UnitState[]; calls: CallState[]; stamps: Record<string, number>; nextCall: number }

/** an officer on duty in a department vehicle: `road` is false while the car is off the road (disconnected, at a desk) */
export interface Officer { key: string; veh: Veh; road: boolean }

/** the world the roster works in */
export interface PatrolWorld {
  net: Network; traffic: Traffic; inc: Incidents;
  /** legal travel between stations, by `from>to` */
  legal: Record<string, { time: number }>;
  /** every officer on duty who still holds a place in the world; one who has gone is simply absent */
  officers(): Officer[];
}

/** a beat: the road between two neighbouring stations, both ways */
export interface Beat { a: string; b: string; time: number }

export interface Coverage {
  /** seconds since each beat was last driven, and the units on it or making for it now */
  beats: { a: string; b: string; staleS: number; units: number }[];
  worstS: number; meanS: number;
  /** units on the road, kept, and with a task */
  onRoad: number; kept: number; busy: number;
}

/** legal travel along a route stretch by stretch, in milliseconds of legal time */
function stretches(net: Network, seg: Seg, s: number, route: Route) {
  return net.routeStretches(route, seg, s).map((p, i) => ({ ...p, ms: net.legalTime(p.seg, p.s0, p.s1) * 1000, pen: (route.trans[i]?.pen ?? 0) * 1000 }));
}

export class Patrols implements WorldSystem, Responders {
  readonly name = 'patrols';
  private units: Unit[] = [];
  private calls: Call[] = [];
  private nextCall = 1;
  readonly beats: Beat[] = [];
  /** world milliseconds each beat was last driven end to end */
  private stamps: number[] = [];
  private readonly segIndex = new Map<Seg, number>();
  private readonly segBeats = new Map<Seg, number[]>();
  private readonly byStation = new Map<string, { arr: Seg[]; dep: Seg[]; goals: Goal[] }>();
  /** the way from one station to the next by the posted limits, worked out once: the dock road out, the route and its kept time */
  private readonly legs = new Map<string, { seg: Seg; route: Route; total: number } | null>();
  /** the next station on the way from one to another along beats */
  private readonly hop = new Map<string, string>();
  private readonly far = new Map<string, number>();
  /** world milliseconds each officer last asked for backup */
  private readonly asked = new Map<string, number>();
  /** what has happened, for evidence: incidents attended by a unit and by a crew brought in, and backup calls by outcome */
  readonly stats = { incidentUnit: 0, incidentCrew: 0, requested: 0, joined: 0, assigned: 0, arrived: 0, cancelled: 0, released: 0, unavailable: 0, reassigned: 0, dropped: 0 };

  /** `nowMs` is world time at the end of the step being taken */
  constructor(private readonly world: PatrolWorld, private readonly nowMs: () => number, size: number = PATROL_AI.fleet) {
    const net = world.net;
    net.segs.forEach((s, i) => this.segIndex.set(s, i));
    for (const st of net.stations) this.byStation.set(st.id, { arr: st.arr, dep: st.dep, goals: net.stationGoals(st) });
    this.layBeats();
    const ids = net.stations.map((s) => s.id);
    for (let i = 0; i < size; i++) {
      const at = ids[i % ids.length];
      this.units.push({ id: `u${i + 1}`, phase: 'pass', at, to: at, until: 0, place: null, task: 'patrol', call: null, veh: null, plan: null, aim: -1, stuckMs: 0 });
    }
    if (size > 0) { world.traffic.ambientPolice = false; world.inc.responders = this; }
  }

  // ------------------------------------------------------------------ beats

  private time(a: string, b: string): number { return a === b ? 0 : this.world.legal[`${a}>${b}`]?.time ?? Infinity; }

  private layBeats(): void {
    const net = this.world.net, ids = net.stations.map((s) => s.id);
    const seen = new Set<string>();
    for (const a of ids) {
      const near = ids.filter((b) => b !== a && Number.isFinite(this.time(a, b))).sort((x, y) => this.time(a, x) - this.time(a, y)).slice(0, PATROL_AI.neighbours);
      for (const b of near) {
        const key = [a, b].sort().join('|');
        if (seen.has(key)) continue;
        seen.add(key);
        const [p, q] = key.split('|');
        this.beats.push({ a: p, b: q, time: Math.min(this.time(p, q), this.time(q, p)) });
      }
    }
    this.stamps = this.beats.map(() => 0);
    // the sections each beat is driven over, both ways, so a driver's place tells which beats they are on
    this.beats.forEach((bt, i) => {
      for (const [from, to] of [[bt.a, bt.b], [bt.b, bt.a]]) {
        const start = this.departure(from, to);
        const r = start && net.route(start, DEPART_S, this.byStation.get(to)!.goals);
        if (!start || !r) continue;
        for (const p of net.routeStretches(r, start, DEPART_S)) {
          if (p.seg.kind !== 'motorway') continue;
          const list = this.segBeats.get(p.seg) ?? [];
          if (!list.includes(i)) list.push(i);
          this.segBeats.set(p.seg, list);
        }
      }
    });
    // shortest ways over beats (Floyd–Warshall on a handful of stations)
    const d = new Map<string, number>(), k2 = (a: string, b: string) => `${a}>${b}`;
    for (const a of ids) for (const b of ids) d.set(k2(a, b), a === b ? 0 : Infinity);
    for (const bt of this.beats) for (const [a, b] of [[bt.a, bt.b], [bt.b, bt.a]]) { d.set(k2(a, b), bt.time); this.hop.set(k2(a, b), b); }
    for (const m of ids) for (const a of ids) for (const b of ids) {
      const via = d.get(k2(a, m))! + d.get(k2(m, b))!;
      if (via < d.get(k2(a, b))!) { d.set(k2(a, b), via); this.hop.set(k2(a, b), this.hop.get(k2(a, m))!); }
    }
    for (const [k, v] of d) this.far.set(k, v);
  }

  private beatOf(a: string, b: string): number { return this.beats.findIndex((x) => (x.a === a && x.b === b) || (x.a === b && x.b === a)); }

  /** the dock road out of `from` that leads soonest to `to`: round the traffic of the moment when `live`, otherwise by the posted limits */
  private departure(from: string, to: string, live = false): Seg | null {
    if (!live) return this.leg(from, to)?.seg ?? null;
    const goals = this.byStation.get(to)!.goals;
    let best: Seg | null = null, cost = Infinity;
    for (const seg of this.byStation.get(from)!.dep) {
      const r = this.world.net.route(seg, DEPART_S, goals, 0, true);
      if (r && r.cost < cost) { cost = r.cost; best = seg; }
    }
    return best;
  }

  /** a quiet hour is thousands of departures: each pair of stations is routed once */
  private leg(from: string, to: string) {
    const key = `${from}>${to}`;
    let leg = this.legs.get(key);
    if (leg !== undefined) return leg;
    const net = this.world.net, goals = this.byStation.get(to)!.goals;
    leg = null;
    for (const seg of this.byStation.get(from)!.dep) {
      const route = net.route(seg, DEPART_S, goals);
      if (route && (!leg || route.cost < leg.route.cost)) leg = { seg, route, total: 0 };
    }
    if (leg) leg.total = Math.ceil(stretches(net, leg.seg, DEPART_S, leg.route).reduce((n, p) => n + p.ms + p.pen, 0) / PATROL_AI.keptPace);
    this.legs.set(key, leg);
    return leg;
  }

  /**
   * Units wanted on each beat: `perDriver` for every driver on it, shared between the beats that use that stretch of
   * road. (Sending units to the beats on a driver's route ahead was tried and left fewer police near drivers.)
   */
  private want(): number[] {
    const out = this.beats.map(() => 0);
    for (const p of this.world.traffic.players) {
      const on = p.dead ? undefined : this.segBeats.get(p.seg);
      if (on) for (const i of on) out[i] += PATROL_AI.perDriver / on.length;
    }
    return out;
  }

  /** units on each beat or making for it, leaving `but` out; an officer on duty counts as one on the beats they drive */
  private have(but: Unit | null): number[] {
    const out = this.beats.map(() => 0);
    for (const u of this.units) {
      if (u === but) continue;
      const driving = u.phase === 'road' ? this.beatOf(u.at, u.to) : -1;
      if (driving >= 0) out[driving]++;
      if (u.aim >= 0 && u.aim !== driving) out[u.aim]++;
    }
    for (const o of this.world.officers()) {
      const on = o.road ? this.segBeats.get(o.veh.seg) : undefined;
      if (on) for (const i of on) out[i] += 1 / on.length;
    }
    return out;
  }

  /** where a unit standing at `u.at` goes next */
  private choose(u: Unit, now: number): string {
    const want = this.want(), have = this.have(u), far = (a: string, b: string) => this.far.get(`${a}>${b}`) ?? Infinity;
    let aim = -1, score = -Infinity;
    // a beat short of units for its drivers comes first: the shortest of them, and of equals the nearest
    this.beats.forEach((bt, i) => {
      const short = want[i] - have[i];
      if (short < 0.5) return;
      const sc = short * 100 - Math.min(far(u.at, bt.a), far(u.at, bt.b));
      if (sc > score) { score = sc; aim = i; }
    });
    if (aim < 0) {
      // otherwise the beat out of this station that has gone longest without a unit, and that nobody is on
      this.beats.forEach((bt, i) => {
        if (bt.a !== u.at && bt.b !== u.at) return;
        const sc = (now - this.stamps[i]) / 1000 - have[i] * 1e6;
        if (sc > score) { score = sc; aim = i; }
      });
    }
    if (aim < 0) return this.world.net.stations.find((s) => s.id !== u.at)?.id ?? u.at;
    u.aim = aim;
    const bt = this.beats[aim];
    if (u.at === bt.a) return bt.b;
    if (u.at === bt.b) return bt.a;
    const end = far(u.at, bt.a) <= far(u.at, bt.b) ? bt.a : bt.b;
    return this.hop.get(`${u.at}>${end}`) ?? end;
  }

  /** how the beats are covered now */
  coverage(): Coverage {
    const now = this.nowMs(), have = this.have(null);
    const beats = this.beats.map((bt, i) => ({ a: bt.a, b: bt.b, staleS: Math.round((now - this.stamps[i]) / 1000), units: Math.round(have[i] * 100) / 100 }));
    const stale = beats.map((b) => b.staleS);
    return {
      beats, worstS: Math.max(0, ...stale), meanS: stale.length ? Math.round(stale.reduce((a, b) => a + b, 0) / stale.length) : 0,
      onRoad: this.units.filter((u) => u.veh).length, kept: this.units.filter((u) => !u.veh).length, busy: this.units.filter((u) => u.task !== 'patrol').length,
    };
  }

  /** every unit as it now is */
  states(): UnitState[] { return this.units.map((u) => this.stateOf(u)); }
  /** the ship a unit is driving, while it is on the road */
  vehOf(id: string): Veh | null { return this.units.find((u) => u.id === id)?.veh ?? null; }
  /** the unit driving `v` */
  unitOf(v: Veh | null): UnitState | null { const u = v && this.units.find((x) => x.veh === v); return u ? this.stateOf(u) : null; }
  /** open calls: the incident or the officers each is for, and the unit assigned */
  openCalls(): { id: number; incident: number | null; officers: string[]; unit: string | null; state: BackupState; why: string }[] {
    return this.calls.map((c) => ({ id: c.id, incident: c.inc?.id ?? null, officers: [...c.officers], unit: c.unit, state: this.stateOfCall(c), why: c.why }));
  }

  // ------------------------------------------------------------------ time

  /** one full tick: units that left the road, units driving to a call, and on a beat what to do next */
  step(ms: number): void {
    const now = this.nowMs();
    for (const u of this.units) {
      // (a pursuit unit caught in a crash or stopped for good is no longer on it; one whose way leads through a station
      // is out of sight there for a moment and still on it when it comes out)
      // (its ship is cleared with it: left with its siren, its haste and its old destination, it drove on to a sighting
      // long after the pursuit)
      if (u.task === 'pursuit' && u.veh && !u.veh.dead && u.veh.state !== 'drive') this.giveBack(u.id);
      if (u.phase !== 'road') continue;
      if (u.veh) {
        if (u.veh.dead) this.offRoad(u, now);
        else if (u.call !== null) this.drive(u, ms);
      } else if (!this.toRoad(u)) u.place!.ms += ms;
    }
    if (now % PATROL_AI.beatMs < ms) this.beat(now, true);
    // one call a tick is given its unit, however many are waiting
    const due = this.calls.find((c) => c.due);
    if (due) this.dispatch(due);
  }

  /** a quiet step, ending now: the authority never steps past a beat, so one is taken only at the end */
  quietStep(ms: number): void {
    const now = this.nowMs();
    this.offRoads();
    for (const u of this.units) if (u.phase === 'road') u.place!.ms += ms;
    if (now % PATROL_AI.beatMs < ms) this.beat(now, false);
  }

  /**
   * The ships become kept units: the traffic they are in stands still and will be drawn afresh (#49). A unit at a scene
   * with a driver in it stays, as that scene does; every other task ends here with the scene it was for.
   */
  private offRoads(): void {
    for (const u of this.units) {
      const v = u.veh;
      if (!v) continue;
      if (v.dead) { this.offRoad(u, this.nowMs()); continue; }
      const call = this.callOf(u);
      if (call?.inc?.withPlayer) continue;
      if (call) this.unassign(call, 'pending', '');
      u.place = this.placeOf(v); u.plan = null;
      v.dead = true; u.veh = null;
    }
  }

  /** put every kept unit back on the road, before the ambient traffic is drawn around it */
  wake(): void { for (const u of this.units) if (u.phase === 'road' && !u.veh) this.toRoad(u); }

  private beat(now: number, live: boolean): void {
    for (const u of this.units) {
      if (u.phase === 'road' && u.place && !u.veh) { const plan = this.planOf(u); if (plan && u.place.ms >= plan.total) this.arrive(u, now); }
      if (u.phase === 'pass' && now >= u.until) this.setOff(u, now, live);
    }
    this.review(now, live);
  }

  // ------------------------------------------------------------------ incidents (Responders)

  private callFor(inc: Incident): Call {
    let c = this.calls.find((x) => x.inc === inc);
    if (!c) { c = { id: this.nextCall++, officers: [], inc, unit: null, crew: null, state: 'pending', why: '', eta: 0, tried: [], due: false }; this.calls.push(c); }
    return c;
  }

  /** a ship a unit can be sent in: on the road, driving, in a running lane, with nothing else on */
  private free(u: Unit): Veh | null {
    const v = u.veh;
    if (!v || v.dead || u.task !== 'patrol' || u.call !== null || this.busy(v)) return null;
    if (v.lane < 0 || v.lane >= v.seg.lanes) return null;
    // about to go out of sight into a station, or not yet out of one
    if ((v.seg.arrStation && v.s > v.seg.len - 600) || (v.seg.depStation && v.s < 200)) return null;
    return v;
  }
  /** a traffic stop, a crash or a breakdown has this ship */
  private busy(v: Veh): boolean { return v.state !== 'drive' || v.emergency; }

  /** the free unit that can reach `goal` soonest, with the seconds it needs; `skip` lists units not to send */
  private nearest(goal: Goal, skip: readonly string[] = []): { u: Unit; eta: number } | null {
    let best: { u: Unit; eta: number } | null = null;
    for (const u of this.units) {
      const v = skip.includes(u.id) ? null : this.free(u);
      if (!v) continue;
      const r = this.world.net.route(v.seg, v.s, [goal]);
      if (!r) continue;
      const eta = r.cost / PATROL_AI.haste;
      if (!best || eta < best.eta) best = { u, eta };
    }
    return best;
  }

  private assign(call: Call, u: Unit, goal: Goal, eta: number): Veh {
    const v = u.veh!;
    u.task = 'assigned'; u.call = call.id; u.stuckMs = 0;
    call.unit = u.id; call.crew = null; call.state = 'assigned'; call.why = ''; call.eta = Math.round(eta);
    v.target = goal; v.siren = true; v.haste = PATROL_AI.haste; v.resp = call;
    this.world.traffic.reroute(v);
    return v;
  }

  /** take the unit off `call`: the ship goes back to its beat, and the call is left in `state` */
  private unassign(call: Call, state: BackupState, why: string): void {
    const u = this.units.find((x) => x.id === call.unit);
    call.unit = null; call.crew = null; call.state = state; call.why = why; call.eta = 0;
    if (!u) return;
    u.task = 'patrol'; u.call = null; u.stuckMs = 0;
    const v = u.veh;
    if (!v || v.dead) return;
    v.target = null; v.haste = 1; v.resp = null; v.stopAt = null; v.siren = false; v.emergency = false; v.ignoreBlock = false; v.goShoulder = false;
    v.dest = u.to; v.decideT = 0.3;
    this.world.traffic.reroute(v);
  }
  private close(call: Call): void {
    if (call.unit && call.unit !== 'crew') this.unassign(call, 'pending', '');
    this.calls = this.calls.filter((c) => c !== call);
  }

  /** the seconds from now within which a unit must reach `inc` to be sent instead of a crew */
  private inTime(inc: Incident): number { return Math.max(0, inc.policeAt - inc.t) + PATROL_AI.crewTravelS + PATROL_AI.slackS; }

  alert(inc: Incident): Veh | null {
    this.absorb(inc);
    const call = this.callFor(inc), net = this.world.net;
    if (call.unit) return call.unit === 'crew' ? call.crew : this.vehOf(call.unit);
    const goal = net.place(inc.seg, inc.rear - 120);
    const best = this.nearest(goal);
    // a crew brought in is due at `policeAt` and arrives about `crewTravelS` later: a unit must be about as quick
    if (!best || best.eta > this.inTime(inc)) return null;
    this.stats.incidentUnit++;
    return this.assign(call, best.u, goal, best.eta);
  }

  crew(inc: Incident, v: Veh): void {
    const call = this.callFor(inc);
    if (call.unit && call.unit !== 'crew') this.unassign(call, 'pending', '');
    call.unit = 'crew'; call.crew = v; call.state = 'assigned'; call.why = '';
    this.stats.incidentCrew++;
  }

  released(inc: Incident, v: Veh): boolean {
    const call = this.calls.find((c) => c.inc === inc);
    const u = this.units.find((x) => x.veh === v);
    if (call) { if (u) this.unassign(call, 'pending', ''); this.calls = this.calls.filter((c) => c !== call); }
    return !!u;
  }

  // ------------------------------------------------------------------ pursuits (#70)

  /**
   * Take the free unit that can reach `goal` soonest, within `PATROL_AI.reachS`, for a pursuit: its id, or null when
   * there is none. A unit with an incident, a backup call or a stop is never taken, so no scene loses its police.
   */
  take(goal: Goal, skip: readonly string[] = []): string | null {
    const best = this.nearest(goal, skip);
    if (!best || best.eta > PATROL_AI.reachS) return null;
    const u = best.u, v = u.veh!;
    u.task = 'pursuit'; u.stuckMs = 0;
    v.target = goal; v.siren = true; v.haste = PATROL_AI.haste;
    this.world.traffic.reroute(v);
    return u.id;
  }
  /** the units on a pursuit now */
  onPursuit(): string[] { return this.units.filter((u) => u.task === 'pursuit').map((u) => u.id); }
  /** whether the unit `id` is still on the pursuit it was taken for (it may be out of sight at a station for a moment) */
  holds(id: string): boolean { const u = this.units.find((x) => x.id === id); return !!u && u.task === 'pursuit'; }
  /**
   * Send a pursuit unit somewhere else; `goal` null lets it drive on the way it is going, at `pace` times the limit
   * when one is given (a unit waiting ahead of a suspect to be caught up). False when it is no longer on the pursuit,
   * or has no ship on the road just now
   */
  retarget(id: string, goal: Goal | null, pace: number = PATROL_AI.haste): boolean {
    const v = this.holds(id) ? this.units.find((x) => x.id === id)!.veh : null;
    if (!v || v.dead) return false;
    v.target = goal; v.siren = true; v.haste = pace;
    this.world.traffic.reroute(v);
    return true;
  }
  /** the pursuit is over for this unit: back to its beat */
  giveBack(id: string): void {
    const u = this.units.find((x) => x.id === id);
    if (!u || u.task !== 'pursuit') return;
    u.task = 'patrol'; u.stuckMs = 0;
    const v = u.veh;
    if (!v || v.dead) return;
    v.target = null; v.haste = 1; v.siren = false;
    v.dest = u.to; v.decideT = 0.3;
    this.world.traffic.reroute(v);
  }

  // ------------------------------------------------------------------ backup

  private callOf(u: Unit): Call | null { return u.call === null ? null : this.calls.find((c) => c.id === u.call) ?? null; }
  private callOfOfficer(key: string): Call | null { return this.calls.find((c) => c.officers.includes(key)) ?? null; }
  private officer(key: string): Officer | null { return this.world.officers().find((o) => o.key === key) ?? null; }

  /** how far `v` is past the start of `seg`, along its carriageway; null on another one */
  private along(seg: Seg, v: Veh): number | null { const off = this.world.net.offset(seg, v.seg); return off === null ? null : off + v.s; }

  /** the call an officer at `o` would share: an incident they are at, or another officer's backup close by */
  private sceneAt(o: Veh): Call | null {
    for (const inc of this.world.inc.list) {
      if (this.atScene(inc, o)) return this.callFor(inc);
    }
    for (const c of this.calls) {
      if (c.inc) continue;
      const lead = this.lead(c);
      const at = lead && this.along(lead.veh.seg, o);
      if (lead && at !== null && at !== undefined && Math.abs(at - lead.veh.s) < PATROL_AI.scene) return c;
    }
    return null;
  }

  /** whether `o` is at the scene of `inc`: one that has settled, so its extent is known, and is not yet cleared */
  private atScene(inc: Incident, o: Veh): boolean {
    if (inc.done || inc.phase === 'clear' || inc.phase === 'stopping') return false;
    if (inc.cas.includes(o)) return true;
    const at = this.along(inc.seg, o);
    return at !== null && at > inc.rear - PATROL_AI.scene && at - o.totLen < inc.front + PATROL_AI.scene;
  }

  /**
   * One call per scene, whenever the scene and the call came about: a backup call whose officer is at `inc` becomes
   * part of that incident's call. Its unit goes to the scene if the scene has no police yet, and is freed otherwise.
   */
  private absorb(inc: Incident): void {
    if (inc.done || inc.phase === 'clear' || inc.phase === 'stopping') return;
    for (const c of [...this.calls]) {
      if (c.inc) continue;
      const lead = this.lead(c);
      if (!lead || !this.atScene(inc, lead.veh)) continue;
      const into = this.callFor(inc), u = this.units.find((x) => x.id === c.unit);
      for (const k of c.officers) if (!into.officers.includes(k)) into.officers.push(k);
      c.officers = [];
      this.unassign(c, 'pending', '');
      this.calls = this.calls.filter((x) => x !== c);
      this.stats.joined++;
      const v = u?.veh;
      if (!u || !v || v.dead || into.unit || inc.police || v.state !== 'drive') continue;
      // the unit that was coming to the officer is the scene's police: it is already on its way here
      const goal = this.world.net.place(inc.seg, inc.rear - 120);
      const r = this.world.net.route(v.seg, v.s, [goal], v.lane >= v.seg.lanes ? 1 : v.lane < 0 ? -1 : 0);
      // only if it can be there about as soon as a crew brought in would be, as for any unit (`alert`)
      if (!r || r.cost / PATROL_AI.haste > this.inTime(inc)) continue;
      inc.police = this.assign(into, u, goal, r.cost / PATROL_AI.haste);
      this.stats.incidentUnit++;
    }
  }

  /** the officer a backup call is driven to: the first of its officers whose car is on the road */
  private lead(c: Call): Officer | null {
    for (const k of c.officers) { const o = this.officer(k); if (o?.road) return o; }
    return null;
  }

  /**
   * An officer asks for backup. Null when the call is open (a new one, or the one for the scene they are at); otherwise
   * why not. The unit is chosen on a following tick, one call a tick.
   */
  request(key: string): string | null {
    const o = this.officer(key);
    if (!o || !o.road) return 'the patrol car is not on the road';
    if (this.callOfOfficer(key)) return 'you have already asked for backup';
    // asking opens a call and has every free unit's way searched: not more often than this, whatever is sent
    const now = this.nowMs(), last = this.asked.get(key);
    if (last !== undefined && now - last < PATROL_AI.askAgainS * 1000) return 'wait a moment before asking for backup again';
    this.asked.set(key, now);
    this.stats.requested++;
    const shared = this.sceneAt(o.veh);
    if (shared) { shared.officers.push(key); this.stats.joined++; return null; }
    const call: Call = { id: this.nextCall++, officers: [key], inc: null, unit: null, crew: null, state: 'pending', why: '', eta: 0, tried: [], due: false };
    call.due = true;
    this.calls.push(call);
    return null;
  }

  /** an officer cancels their call, or releases the unit that came: null when done, otherwise why not */
  cancel(key: string): string | null {
    const call = this.callOfOfficer(key);
    if (!call) return 'you have not asked for backup';
    if (this.stateOfCall(call) === 'arrived') this.stats.released++; else this.stats.cancelled++;
    this.leave(call, key);
    return null;
  }

  private leave(call: Call, key: string): void {
    call.officers = call.officers.filter((k) => k !== key);
    // an incident keeps its call, and its unit, for as long as the scene lasts
    if (!call.officers.length && !call.inc) this.close(call);
  }

  /** where a unit sent to `o` drives to: just behind the car, on its carriageway */
  private goalBehind(o: Veh): Goal {
    const at = isAcross(o) && o.across ? { seg: o.across.seg, s: o.across.s } : { seg: o.seg, s: o.s };
    return this.world.net.place(at.seg, Math.max(1, at.s - o.totLen - 60));
  }

  /** find a unit for a backup call that has none */
  private dispatch(call: Call): void {
    call.due = false;
    if (call.unit) return;
    const lead = this.lead(call);
    if (!lead) { call.state = 'pending'; call.why = ''; return; }
    const goal = this.goalBehind(lead.veh), best = this.nearest(goal, call.tried);
    if (best && best.eta <= PATROL_AI.reachS) {
      if (call.tried.length) this.stats.reassigned++;
      this.stats.assigned++;
      this.assign(call, best.u, goal, best.eta);
      return;
    }
    if (call.state !== 'unavailable') this.stats.unavailable++;
    call.state = 'unavailable';
    call.why = call.tried.length ? 'the way to you is blocked' : best ? 'no unit can reach you in time' : this.units.some((u) => this.free(u)) ? 'no unit can reach you' : 'every unit is busy';
    // every unit has been tried: the road may clear, so they are all tried again from the next beat
    call.tried = [];
  }

  private stateOfCall(c: Call): BackupState {
    if (!c.inc) return c.state;
    if (!c.unit) return 'pending';
    return c.inc.policeHere ? 'arrived' : 'assigned';
  }

  /** an officer's call as they are shown it; null with no call */
  statusFor(key: string): BackupRec | null {
    const c = this.callOfOfficer(key);
    if (!c) return null;
    const v = c.unit === 'crew' ? c.crew : c.unit ? this.vehOf(c.unit) : null;
    const state = this.stateOfCall(c);
    return {
      state, unit: v && !v.dead ? v.id : 0,
      name: c.unit === 'crew' ? 'Response crew' : c.unit ? `Unit ${c.unit.slice(1)}` : '',
      eta: state === 'assigned' ? c.eta : 0, why: state === 'unavailable' ? c.why : '',
    };
  }

  /** on a beat: calls whose officers have gone, calls waiting for a unit, and where each unit on a call is driving to */
  private review(now: number, live: boolean): void {
    void now;
    const officers = this.world.officers();
    for (const c of [...this.calls]) {
      // an officer who has ended the shift, timed out or been removed leaves the call, and a call nobody holds ends
      for (const k of [...c.officers]) if (!officers.some((o) => o.key === k)) { this.stats.dropped++; this.leave(c, k); }
      if (!this.calls.includes(c)) continue;
      if (c.inc) {
        // a scene that went with the traffic (#49), or ended without releasing its police
        if (c.inc.done || !this.world.inc.list.includes(c.inc)) this.close(c);
        continue;
      }
      if (!live) continue;
      const lead = this.lead(c), u = this.units.find((x) => x.id === c.unit);
      // the officer is at a scene now (it happened beside them, or they drove up to it): that scene's call is theirs
      const scene = lead && this.world.inc.list.find((i) => this.atScene(i, lead.veh));
      if (scene) { this.absorb(scene); continue; }
      if (!lead) {
        // the officers are off the road (disconnected, within their grace period): the unit is free for other work
        if (u) this.unassign(c, 'pending', '');
        else { c.state = 'pending'; c.why = ''; }
        continue;
      }
      if (!u) { c.due = true; continue; }
      const v = u.veh!;
      if (v.emergency) continue;
      // the officer has moved: drive to where they are now
      v.target = this.goalBehind(lead.veh);
      this.world.traffic.reroute(v);
      const r = this.world.net.route(v.seg, v.s, [v.target], v.lane >= v.seg.lanes ? 1 : v.lane < 0 ? -1 : 0);
      if (r) c.eta = Math.round(r.cost / PATROL_AI.haste);
      else { c.tried.push(u.id); this.unassign(c, 'pending', ''); c.due = true; }
    }
  }

  // ------------------------------------------------------------------ driving to a call

  /** every remaining turn on the ship's route is straight on: it is on the carriageway of where it is going */
  private straightOn(v: Veh): boolean { return v.route.every((t) => t.type === 'end'); }

  /** one tick of a unit on a call */
  private drive(u: Unit, ms: number): void {
    const call = this.callOf(u), v = u.veh!, tr = this.world.traffic;
    if (!call) { u.call = null; u.task = 'patrol'; return; }
    // caught up in a crash or stopped for good: it cannot come
    if (v.state !== 'drive') { this.blocked(call, u); return; }
    if (!v.emergency) {
      u.stuckMs = v.v < 15 ? u.stuckMs + ms : 0;
      if (u.stuckMs > PATROL_AI.blockedS * 1000) { this.blocked(call, u); return; }
    }
    if (call.inc) {
      const inc = call.inc, at = this.along(inc.seg, v);
      if (v.emergency) { if (inc.policeHere) u.task = 'scene'; return; }
      if (at === null || at > inc.rear - 80 || !this.straightOn(v)) return;
      // behind the scene on its own carriageway: out of the closed lane, then in as a crew does
      const open = this.world.inc.openLane(inc, v.seg.lanes);
      if (inc.lanes.includes(v.lane) && open !== v.lane) { if (v.pend === null) tr.ask(v, v.lane + Math.sign(open - v.lane), true); if (at > inc.rear - 400) return; }
      if (at > inc.rear - 3300) { v.target = null; this.world.inc.approach(inc, v); }
      return;
    }
    const lead = this.lead(call);
    if (!lead) return;
    const o = lead.veh;
    // an officer against the traffic is on the other carriageway: the unit comes as far as the road takes it
    const at = isAcross(o) ? null : this.along(o.seg, v);
    const gap = at === null ? null : o.s - o.totLen - at;
    const close = gap !== null && gap > -30 && gap < PATROL_AI.near && (v.emergency || this.straightOn(v));
    if (!close) {
      // the officer has driven on, or turned off: back to driving after them
      if (v.emergency) { v.emergency = false; v.ignoreBlock = false; v.stopAt = null; v.goShoulder = false; v.decideT = 0.3; u.task = 'assigned'; if (call.state === 'arrived') call.state = 'assigned'; }
      return;
    }
    // close behind the officer: their lane, and stop behind them, wherever they have pulled up
    if (!v.emergency) { v.emergency = true; v.ignoreBlock = true; }
    const n = v.seg.lanes, want = Math.max(-1, Math.min(n, Math.round(o.lane)));
    if (v.lane !== want && v.pend === null && Math.abs(v.lat - v.seg.laneLat(v.lane)) < 3) {
      if (want >= n) v.goShoulder = true;
      tr.ask(v, v.lane + Math.sign(want - v.lane), true);
    }
    v.stopAt = v.s + Math.max(0, gap! - PATROL_AI.behind);
    if (gap! < PATROL_AI.arrive && call.state !== 'arrived') { call.state = 'arrived'; u.task = 'scene'; this.stats.arrived++; }
  }

  /** the unit cannot get to its call: an incident gets a crew brought in, a backup call the next unit */
  private blocked(call: Call, u: Unit): void {
    call.tried.push(u.id);
    const inc = call.inc;
    this.unassign(call, 'pending', '');
    if (inc) { if (inc.police === u.veh) { inc.police = null; inc.policeHere = false; } return; }
    call.due = true;
  }

  // ------------------------------------------------------------------ on the road

  /** leave the station at `u.at` */
  private setOff(u: Unit, now: number, live: boolean): void {
    u.to = this.choose(u, now);
    u.phase = 'road'; u.until = 0; u.plan = null;
    const seg = this.departure(u.at, u.to, live) ?? this.byStation.get(u.at)!.dep[0];
    u.place = { seg: this.segIndex.get(seg)!, s: DEPART_S, side: 0, ms: 0 };
  }

  /** at the station it was driving to: the beat is driven, and the unit is out of sight there for a moment */
  private arrive(u: Unit, now: number): void {
    const beat = this.beatOf(u.at, u.to);
    if (beat >= 0) this.stamps[beat] = now;
    if (u.aim === beat) u.aim = -1;
    this.dock(u, u.to, now);
  }
  private dock(u: Unit, at: string, now: number): void {
    u.at = at; u.to = at; u.place = null; u.plan = null; u.veh = null;
    u.phase = 'pass'; u.until = now + PATROL_AI.dockMs;
  }

  /** where a ship is, as a kept place it can carry on from */
  private placeOf(v: Veh): KeptPlace {
    const seg = v.seg, side = v.lane >= seg.lanes ? 1 : v.lane < 0 ? -1 : 0;
    const s = seg.arrStation ? Math.min(v.s, seg.len - ARRIVE_BACK) : v.s;
    return { seg: this.segIndex.get(seg)!, s: Math.max(0, Math.min(seg.len, s)), side, ms: 0 };
  }

  private planOf(u: Unit) {
    const k = u.place!;
    if (u.plan?.place === k) return u.plan;
    const net = this.world.net, seg = net.segs[k.seg];
    // straight out of a station: the way is the one worked out for that pair
    const leg = k.s === DEPART_S && k.side === 0 && seg.depStation?.id === u.at ? this.leg(u.at, u.to) : null;
    if (leg && leg.seg === seg) return (u.plan = { place: k, route: leg.route, total: leg.total });
    const route = net.route(seg, k.s, this.byStation.get(u.to)!.goals, k.side);
    if (!route) return null;
    const total = Math.ceil(stretches(net, seg, k.s, route).reduce((n, p) => n + p.ms + p.pen, 0) / PATROL_AI.keptPace);
    return (u.plan = { place: k, route, total });
  }

  /** where a kept unit has got to: along its route by the time it has run */
  private reached(u: Unit): { seg: Seg; s: number } | null {
    const k = u.place!, plan = this.planOf(u), net = this.world.net;
    if (!plan) return null;
    const from = net.segs[k.seg];
    if (k.ms <= 0) return { seg: from, s: k.s };
    let left = k.ms * PATROL_AI.keptPace;
    for (const p of stretches(net, from, k.s, plan.route)) {
      if (left < p.ms) {
        let lo = p.s0, hi = p.s1;
        for (let i = 0; i < 24; i++) { const mid = (lo + hi) / 2; if (net.legalTime(p.seg, p.s0, mid) * 1000 < left) lo = mid; else hi = mid; }
        return { seg: p.seg, s: lo };
      }
      left -= p.ms;
      if (left < p.pen) return { seg: p.seg, s: p.s1 };
      left -= p.pen;
    }
    return { seg: plan.route.goal.seg, s: plan.route.goal.s };
  }

  /** put a kept unit on the road where it has got to, or a little further on; false if there is no clear place yet */
  private toRoad(u: Unit): boolean {
    const at = this.reached(u);
    if (!at) {
      // no way from here to there (a place kept on a road that has changed): start again from the station
      u.phase = 'pass'; u.until = 0; u.place = null; u.plan = null;
      return false;
    }
    const tr = this.world.traffic, seg = at.seg, len = 34;
    const exit = this.world.net.route(seg, at.s, this.byStation.get(u.to)!.goals)?.trans[0];
    const left = exit?.type === 'exit' && exit.from === seg && exit.side < 0 && exit.fromS - at.s < 6000;
    const lanes = Array.from({ length: seg.lanes }, (_, i) => (left ? i : seg.lanes - 1 - i));
    for (let ahead = 0; ahead <= 5; ahead++) {
      const s = at.s + ahead * 60;
      if (s > seg.len - 5 || (seg.arrStation && s > seg.len - ARRIVE_BACK && ahead)) break;
      for (const lane of lanes) {
        if (tr.deadLane(seg, lane, s) || seg.blocks.some((b) => b.lane === lane && b.s1 > s - len - 40 && b.s0 < s + 200)) continue;
        if (!tr.laneFree(seg, s, lane, len, 40, 60)) continue;
        const v = tr.add('police', seg, s, lane);
        v.resetTrail();
        if (seg.depStation && s < 200) { v.age = 0.8; v.v = Math.min(v.v, 70); }
        v.dest = u.to;
        tr.pin(v, 'patrol');
        tr.reroute(v);
        u.veh = v; u.place = null; u.plan = null;
        return true;
      }
    }
    return false;
  }

  /** a unit's ship has left the road: into the station it was bound for, into another on the way, or lost */
  private offRoad(u: Unit, now: number): void {
    const v = u.veh!, dock = v.seg.arrStation;
    const call = this.callOf(u);
    u.veh = null;
    if (call) {
      const inc = call.inc;
      this.unassign(call, 'pending', '');
      if (inc && inc.police === v) { inc.police = null; inc.policeHere = false; }
      else if (!inc) call.due = true;
    }
    if (dock && dock.id === u.to) { this.arrive(u, now); return; }
    // through another station on the way, or gone from the road: it sets off again from a station
    this.dock(u, dock && this.byStation.get(dock.id)!.dep.length ? dock.id : u.at, now);
  }

  // ------------------------------------------------------------------ kept

  private stateOf(u: Unit): UnitState {
    return {
      id: u.id, phase: u.phase, at: u.at, to: u.to, until: u.until,
      place: u.veh ? this.placeOf(u.veh) : u.place ? { ...u.place } : null,
      task: u.task, call: u.call,
    };
  }

  checkpoint(): PatrolsCheckpoint {
    const stamps: Record<string, number> = {};
    this.beats.forEach((b, i) => { stamps[`${b.a}|${b.b}`] = this.stamps[i]; });
    return {
      v: PATROLS_VERSION, units: this.states(), stamps, nextCall: this.nextCall,
      calls: this.calls.filter((c) => !c.inc && c.officers.length).map((c) => ({ id: c.id, officers: [...c.officers] })),
    };
  }

  /**
   * Put a saved roster back. Every unit comes back on its beat: a task does not outlive a restart, because the scene
   * it was for is not kept either. A backup call comes back waiting for a unit, and is given one when its officer is on
   * the road again; if the officer never returns it ends with their place in the world. A unit whose record does not
   * make sense on this network starts again from its base.
   */
  restore(data: unknown): void {
    const d = data as Partial<PatrolsCheckpoint> | null;
    if (!d || typeof d !== 'object' || d.v !== PATROLS_VERSION || !Array.isArray(d.units)) throw new Error('patrols checkpoint is not one this build can read');
    const count = (n: unknown) => (Number.isSafeInteger(n) && (n as number) >= 0 ? (n as number) : 0);
    const segs = this.world.net.segs;
    this.units = this.units.map((base) => {
      const k = d.units!.find((x) => x?.id === base.id);
      const u: Unit = { ...base, phase: 'pass', to: base.at, until: 0, place: null, task: 'patrol', call: null, veh: null, plan: null, aim: -1, stuckMs: 0 };
      if (!k || !this.byStation.has(k.at) || !this.byStation.has(k.to)) return u;
      u.at = k.at; u.to = k.at;
      if (k.phase === 'pass') { u.until = count(k.until); return u; }
      const p = k.place;
      if (k.phase !== 'road' || !(p && segs[p.seg] && Number.isFinite(p.s) && p.s >= 0 && p.s <= segs[p.seg].len)) return u;
      u.phase = 'road'; u.to = k.to;
      u.place = { seg: p.seg, s: p.s, side: p.side === 1 || p.side === -1 ? p.side : 0, ms: count(p.ms) };
      return u;
    });
    this.calls = [];
    for (const c of Array.isArray(d.calls) ? d.calls : []) {
      if (!c || !Number.isSafeInteger(c.id) || !Array.isArray(c.officers)) continue;
      const officers = c.officers.filter((k): k is string => typeof k === 'string');
      if (officers.length) this.calls.push({ id: c.id, officers, inc: null, unit: null, crew: null, state: 'pending', why: '', eta: 0, tried: [], due: false });
    }
    this.nextCall = Math.max(count(d.nextCall), 1, ...this.calls.map((c) => c.id + 1));
    this.beats.forEach((b, i) => { this.stamps[i] = count(d.stamps?.[`${b.a}|${b.b}`]); });
  }
}

/** where a departing ship starts on a dock road, inside the hangar */
const DEPART_S = 25;
/** routes to a station end this far short of the end of its dock road (`Network.stationGoals`) */
const ARRIVE_BACK = 150;
