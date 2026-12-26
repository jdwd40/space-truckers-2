/**
 * The driving simulation: the road network, traffic, incidents and roadworks, a world clock, and any number of drivers,
 * each with their own rig, state, route and view. It runs in Node and in the browser alike: nothing here touches
 * Phaser, the window, storage or audio. Inputs come in through `Driver` methods (speed, brake, lane change, contracts,
 * waypoints); what the presentation should show comes out as `SimEvent`s on each driver, and the rest is read from the
 * driver's fields. The solo game wraps one `Sim` with one driver in `WorldScene`; a headless host adds as many as it likes.
 */
import type { CallType } from './dispatch';
import type { StopPlaceView } from './stop';
import { Network, Seg, Trans, Services, Station, Stop, LW, Route, Layby, Goal, PASS_THROUGH_DWELL, ROUTE_POLICIES, type RouteOption, type RoutePolicy, type PoliceHQ } from '../network';
import { STANDOFF, Traffic, Veh, isAcross, type PlayerCtl, type View } from '../traffic';
import { PARKING, berth } from '../parking';
import { Incidents, type Incident } from '../incidents';
import { Roadworks } from '../roadworks';
import { calculateHandling, calculateServiceBrake } from '../handling';
import { Rng, type RandomSource } from './rng';
import type { HQDesk } from './fleet';
import { driveOf } from './fleet';
import { PATROL_CAR, type PatrolMoveRules } from './patrol';
import type { CameraFine, Registration } from './sightings';
import { PatrolRules, keepsStrip, onStrip, stripLimit } from './patrol-rules';
import { DOCK_APPROACH, edgeS, STATION_R } from './dock';
import { SPEEDS, CLASSES, RANKS, FUEL_PRICE, PAX_MAX, PAX_PAY, CARGO, rankOf, money, tankMultOf, cabSpeedOf, cabAccelOf, type Job, type Upgrades } from './rules';

/** the world's fixed simulation step, in seconds (50 Hz) */
export const STEP = 0.02;

/**
 * How a contract deadline follows from the legal travel time of its fastest route (seconds at the posted limit):
 * (legal time + `startStop` per leg) × `slack` + `grace`.
 */
export interface DeadlineRule { slack: number; startStop: number; grace: number }
/** Most contracts: a generous margin over the legal time, as when routing first went by time (#21). */
export const DEADLINE: DeadlineRule = { slack: 1.25, startStop: 0, grace: 45 };
/**
 * A direct contract between the two stations of a corridor (`Network.corridors`): 1.15 times the time a loaded rig takes
 * to drive the fast road at the posted limit, which is its legal time plus START_STOP_TIME for pulling away from the gate
 * and slowing into the dock, plus INCIDENT_ALLOWANCE for the breakdowns, accidents and roadworks a run meets ahead
 * (ADR 0001). A legal clear-road run on the fast road beats it comfortably.
 */
export const START_STOP_TIME = 7;
/** seconds a corridor deadline allows for incidents and roadworks ahead: rendered legal Polar runs took 159–190 s */
export const INCIDENT_ALLOWANCE = 40;
export const CORRIDOR_DEADLINE: DeadlineRule = { slack: 1.15, startStop: START_STOP_TIME, grace: INCIDENT_ALLOWANCE };

/** a route on the comparison card: its arrival on the contract clock (`eta`), and the roads avoided to keep to it */
export interface ComparedRoute extends RouteOption { eta: number; avoid: ReadonlySet<string> }
/** the fastest route against the best alternative for the contract, with its deadline; `picked` is -1 when none is picked */
export interface RouteComparison { deadline: number; elapsed: number; picked: number; options: ComparedRoute[] }
/** one distinct route of the policy comparison (#55): every policy it is best for, and its legal arrival against the deadline */
export interface PolicyPlan { policies: RoutePolicy[]; option: RouteOption; eta: number; time: number; distance: number; passThroughTime: number }
/** the policy comparison for the contract: `policy` is the one the sat-nav follows, null for its default routing */
export interface RoutePlans { deadline: number; elapsed: number; policy: RoutePolicy | null; options: PolicyPlan[] }
/** what a repair bay quotes before any work; in milestone 1 there is never damage, so it is always empty */
export interface RepairQuote { facility: string; bayId: string; text: string; items: { what: string; cost: number }[]; total: number }
export interface NavInfo { title: string; sub: string; dist: number; arrow: number | 'U' | 'dock' | 'fuel' | 'warn'; lanes: boolean[] | null; aux: number; remain: number }

/**
 * A driver's persistent state: the career and the rig's upgrades, plus what the controls are set to. In solo this is
 * the global `G` (with `UP` as `up`), so the UI and the save file keep reading the same object the simulation writes.
 */
export interface DriverState {
  money: number; earned: number; deliveries: number;
  /** tank level, 0 to 1 */
  fuel: number;
  /** the speed setting (0 = stopped, index into SPEEDS) and whether the brake is on */
  speedSet: number; braking: boolean;
  job: Job | null;
  /** what the driver is doing: on the title screen or job board, or driving */
  mode: 'title' | 'board' | 'drive';
  fines: number;
  /** a first police stop is a warning */
  warned: boolean;
  /** passengers aboard this trip, picked up at lay-bys; paid out at the next station docked */
  pax: number; paxFrom: string;
  up: Upgrades;
}
/** a fresh career: the starting values of a new profile */
export function newDriverState(): DriverState {
  return { money: 250, earned: 0, deliveries: 0, fuel: 0.32, speedSet: 0, braking: true, job: null, mode: 'title', fines: 0, warned: false, pax: 0, paxFrom: '', up: { tank: 0, bumper: 0, cab: 0 } };
}

/** what a driver's presentation should show or do; drained from `Driver.events` after each step */
export type SimEvent =
  | { kind: 'toast'; msg: string; color?: string; dur?: number }
  | { kind: 'hint'; key: string; msg: string }
  | { kind: 'hintHide' }
  | { kind: 'sfx'; name: 'click' | 'whoosh' | 'warn' | 'chime' | 'coin' | 'dock' | 'crash' | 'bump' | 'siren' | 'fuel' }
  | { kind: 'shake'; dur: number; amount: number }
  /** docked at a station with nothing to do but pick a contract: the job board */
  | { kind: 'board'; station: Station; jobs: Job[]; illegal?: Job[]; result: { cargo: string; pay: number; bonus: number; rankUp: string | null } | null }
  | { kind: 'police'; reason: string; fine: number }
  /** shared worlds only (#65): this driver's own speed camera fine, and the answer to a registration lookup (null: refused) */
  | ({ kind: 'camera' } & CameraFine)
  | { kind: 'lookup'; ship: number; reg: Registration | null }
  /** shared worlds only (#66): the safe places an officer may order `ship` to */
  | { kind: 'stopPlaces'; ship: number; places: StopPlaceView[] }
  /** shared worlds only (#71): a dispatch call this officer saw through */
  | { kind: 'service'; call: number; type: CallType; tookS: number }
  | { kind: 'repairQuote'; quote: RepairQuote }
  /** parked at the Police HQ desk (#60): start or end a shift, or drive on. The authority adds the career's choices */
  | { kind: 'hqDesk'; hq: PoliceHQ; desk?: HQDesk }
  /** the career changed in a way worth saving */
  | { kind: 'save' }
  /** telemetry */
  | { kind: 'track'; name: string; data: Record<string, unknown> }
  /** the rig docked at a station (its favours and visuals react) */
  | { kind: 'docked'; station: Station }
  /** the rig took a transition */
  | { kind: 'trans'; trans: Trans }
  /** the rig was put on a departure carriageway: the camera and visuals follow */
  | { kind: 'depart'; seg: Seg }
  /** the rig's trailers or handling changed */
  | { kind: 'rigChanged' }
  /** the planned route changed */
  | { kind: 'routeChanged' }
  /** a lay-by's waiting passengers changed */
  | { kind: 'paxChanged'; layby: Layby };

export type DriveState = 'drive' | 'docking' | 'docked' | 'pulled' | 'park' | 'parked' | 'fuel' | 'repair' | 'hq';

/** the department's vehicles have the size of `PATROL_CAR` (src/sim/patrol.ts); each drives in its own way (`driveOf`, #73) */
const PATROL = PATROL_CAR;
/** a driver's own truck cab (traffic.ts SPEC.player) */
const TRUCK = { cab: 26, w: 17 };

/** a driver in the world: their rig, state, controls, route and what the presentation needs to know about them */
export class Driver implements PlayerCtl {
  pstate: DriveState = 'drive';
  /**
   * Off the road while its driver is away (#49): the rig keeps its place, cargo, fuel and contract but is not in the
   * traffic, does not drive and meets no incidents. Its contract's clock still runs in world time. See `Sim.holdDriver`.
   */
  held = false;
  /** why the docks refuse this ship for now (wanted by the police, #69), in plain words; null when they do not */
  /** the most the engine gives while the police's immobiliser has hold of it (#70); null otherwise */
  capV: number | null = null;
  noDock: string | null = null;
  private dockTold = false;
  /** standing at the door of a dock that refuses this ship */
  atClosedDock(): boolean { const d = this.sim.dockS.get(this.veh.seg); return !!this.noDock && d !== undefined && this.veh.s > d - 80 && this.veh.v < 3; }
  station: Station | null = null;
  fuelTarget: Services | null = null;
  /** the Fuel & Repair facility whose repair bay the driver chose at the fork */
  repairTarget: Services | null = null;
  /** the way out of Police HQ the driver picked at the loop */
  hqOut: Trans | null = null;
  /** whether this driver stops at the Police HQ desk (online careers, #60; solo play drives through) */
  hqDesk = false;
  /** the rig has had the desk on this visit and is leaving */
  hqDone = false;
  /**
   * on a police shift (#60): the department vehicle issued, and the truck's tank level, kept while the truck is parked
   * at HQ. The patrol car is the driver's one vehicle until the shift ends at HQ.
   */
  duty: { vehicle: string; truckFuel: number } | null = null;
  quote: RepairQuote | null = null;
  /** the rig has had its quote in this bay and is leaving */
  bayDone = false;
  holdT = 0; overT = 0; policeCool = 8; overWarnT = 0; autoHold = false; leavingLayby = false; laybySlot: { s: number; occ: unknown } | null = null;
  redAhead = false; limit = 5; remain = 0; nav: NavInfo | null = null;
  routeDiverted = false;
  navigationT = 0;
  fuelSpend = 0; lastLowWarn = -99;
  /** an exit lane the driver asked for before it opened: the rig moves over when it does */
  armed: import('../network').Aux | null = null;
  squeezeOffer: { dir: number; t: number } | null = null;
  hazardMsg = '';
  /** The waypoint set on the sector map: the place on the road it marks, and every carriageway section it can be reached on. */
  waypoint: { x: number; y: number; via: Goal[] } | null = null;
  /** a route picked from the comparison, by name, and the roads avoided to keep to it */
  routeChoice: { name: string; avoid: ReadonlySet<string> } | null = null;
  /**
   * The route policy the driver chose from the sector map (#55), or null for the sat-nav's default routing (the fastest
   * route, replanned around live congestion). A chosen policy plans every route the same way, a missed turn and the
   * five-second refresh included, over the actual road topology: nothing is banned, so nothing is stranded.
   */
  routePolicy: RoutePolicy | null = null;
  /** timers in gameplay time (frozen while the world is paused) */
  pending: { t: number; fn: () => void }[] = [];
  events: SimEvent[] = [];
  /** where traffic is kept alive for this driver; follows the rig unless the presentation moves it (`followView`) */
  view: View;
  followView = true;
  baseAMax = 0;

  constructor(public readonly id: string, public readonly sim: Sim, public readonly veh: Veh, public readonly st: DriverState) {
    this.view = { x: veh.x, y: veh.y, r: 1600 };
    this.baseAMax = veh.aMax;
  }
  get net() { return this.sim.net; }
  get traffic() { return this.sim.traffic; }
  get inc() { return this.sim.inc; }
  get clk() { return this.sim.clk; }
  emit(e: SimEvent) { this.events.push(e); }
  toast(msg: string, color = '#ffffff', dur = 3200) { this.emit({ kind: 'toast', msg, color, dur }); }
  hint(key: string, msg: string) { this.emit({ kind: 'hint', key, msg }); }
  sfx(name: Extract<SimEvent, { kind: 'sfx' }>['name']) { this.emit({ kind: 'sfx', name }); }
  track(name: string, data: Record<string, unknown> = {}) { this.emit({ kind: 'track', name, data }); }
  /** take the events since the last drain */
  drain(): SimEvent[] { const out = this.events; this.events = []; return out; }
  /** run fn after sec seconds of gameplay time */
  after(sec: number, fn: () => void) { this.pending.push({ t: sec, fn }); }

  // ----------------------------------------------------------- controls
  setSpeed(k: number) {
    const st = this.st;
    if (st.mode !== 'drive') return;
    if (this.veh.state === 'crashed') { this.toast('Hold tight — the crew is on its way', '#ffd27a', 1500); return; }
    if (st.speedSet === 0) this.emit({ kind: 'hintHide' });
    st.speedSet = k;
    if (st.braking) { st.braking = false; this.autoHold = false; }
    // (the berth stays taken until the rig is out of the bay: it is still standing in it, #126)
    if (this.pstate === 'parked') { this.pstate = 'drive'; this.leavingLayby = true; this.toast('Pulling out of the lay-by'); }
    this.sfx('click');
  }
  toggleBrake() {
    const st = this.st;
    if (st.mode !== 'drive' || this.veh.state === 'crashed') return;
    st.braking = !st.braking;
    if (!st.braking) { this.autoHold = false; if (st.speedSet === 0) st.speedSet = 2; }
    this.sfx('click');
  }
  laneChange(d: number) {
    if (this.st.mode !== 'drive' || this.pstate === 'pulled' || this.pstate === 'fuel' || this.pstate === 'docked' || this.pstate === 'repair' || this.veh.state === 'crashed') return;
    const p = this.veh, seg = p.seg, n = seg.lanes, traffic = this.traffic;
    const fork = seg.endT?.to.svc;
    if (fork?.bay && fork.exit.to === seg && p.s < seg.len - 8) { this.chooseBay(fork, d > 0); return; }
    if (seg.hq && seg === seg.hq.loop && p.s < seg.len - 8) { this.chooseHQExit(d); return; }
    if (seg.kind !== 'motorway') { this.toast('Stay on the slip road for now', '#ffd27a', 1600); return; }
    const base = p.pend ?? p.lane;
    const tgt = base + d;
    if (tgt >= 0 && tgt < n) {
      if (traffic.laneClosed(seg, tgt, p.s) && tgt !== traffic.stepOut(seg, base, p.s)) { this.toast('That lane is coned off ahead', '#ffd27a', 1500); this.sfx('warn'); return; }
      const so = this.squeezeOffer;
      if (so && so.dir === d && this.clk - so.t < 4 && p.pend === null) { p.squeeze = true; this.squeezeOffer = null; this.toast('Squeezing in — watch the other ships!', '#ffb4a0', 1500); }
      traffic.ask(p, tgt, true); p.state = 'drive'; this.sfx('whoosh'); return;
    }
    // a driver ordered to stop by an officer may pull onto the hard shoulder (#66)
    if (tgt === n && p.goShoulder && seg.admits(n, 'stop')) { traffic.ask(p, tgt, true); this.sfx('whoosh'); return; }
    if (tgt === n || tgt === -1) {
      const side = tgt < 0 ? -1 : 1;
      const z = seg.auxAt(p.s + 40, side) || seg.auxAt(p.s, side);
      if (z && (z.type === 'exit' || z.type === 'layby') && p.s < z.s1 - 40) { traffic.ask(p, tgt, true); this.sfx('whoosh'); return; }
      // the nearest exit or lay-by coming up on that side (a carriageway can have two close together, as on Kestrel Link)
      const soon = seg.aux.filter((a) => a.side === side && (a.type === 'exit' || a.type === 'layby') && a.s0 > p.s && a.s0 - p.s < 1100)
        .sort((a, b) => a.s0 - b.s0)[0];
      if (soon) { this.armed = soon; this.toast('Exit lane coming up — your rig will move over when it opens', '#9fe9ff', 2200); this.sfx('click'); }
      else this.toast(side > 0 ? 'No lane to the right here' : 'No lane to the left here', '#ffd27a', 1400);
    }
  }

  /** on the way on to a lay-by or the shoulder with the body still across the lane (#126): a braking driver's rig rolls on until it is all across */
  private rollsOn(v: Veh): boolean { return v.swing.length > 0 && (v.lane >= v.seg.lanes || v.lane < 0) && v.state !== 'crashed'; }

  // ----------------------------------------------------------- PlayerCtl: how the rig drives
  desired(v: Veh): number {
    const st = this.st;
    if (v.state === 'crashed') return 0;
    if (this.pstate === 'docked' || this.pstate === 'fuel' || this.pstate === 'pulled' || this.pstate === 'parked' || this.pstate === 'repair' || this.pstate === 'hq') return 0;
    // braking on the way on to a lay-by or the shoulder: the rig rolls on until all of it is across, then stops (#126).
    // Stopping at once left it astride the lane
    if (st.braking) return this.rollsOn(v) ? PARKING.creep : 0;
    const cab = this.duty ? driveOf(this.duty.vehicle).speed : cabSpeedOf(st.up.cab);
    let vd = SPEEDS[st.speedSet] * cab;
    if (this.capV !== null) vd = Math.min(vd, this.capV);
    // against the traffic (#61): slowly, and only with the lights on
    if (isAcross(v)) vd = v.beacons ? Math.min(vd, PATROL.contraSpeed) : 0;
    const seg = v.seg;
    if (seg.kind !== 'motorway') vd = Math.min(vd, SPEEDS[seg.limit] * cab);
    if (st.fuel <= 0) vd = Math.min(vd, SPEEDS[1]);
    if (this.pstate === 'docking') vd = Math.min(vd, 170);
    if (this.pstate === 'park') vd = Math.min(vd, 150);
    return vd;
  }
  extraGap(v: Veh): number {
    // (a dock that refuses the ship is a closed door: it pulls up there all the same, the road ends at it)
    if (this.pstate === 'docking' || this.noDock) { const d = this.sim.dockS.get(v.seg); if (d !== undefined) return d - v.s; }
    // (to the berth, and on past it by as much as the tail still needs to come in, #126)
    if (this.pstate === 'park') { const z = v.seg.auxAt(v.s, 1); if (this.laybySlot) return Math.max(this.laybySlot.s - v.s, v.swing.length ? v.swingLeft() + STANDOFF : 0); if (z) return z.s1 - 20 - v.s; }
    if (v.seg.bay && !this.bayDone) return v.seg.bay.stopS - v.s;
    if (this.atHQLoop(v.seg) && !this.hqDone) return v.seg.hq!.stopS - v.s;
    // on a reserved strip (#61): no further than where it ends or a slip road joins, short of which it waits for a gap
    if (v.emergency && onStrip(v)) return stripLimit(v.seg, v.lane, v.s) - PATROL.holdShort;
    return Infinity;
  }
  obeySignal(_v: Veh, _st: Stop, state: 'G' | 'A' | 'R'): boolean { return (this.st.braking || this.autoHold) && state !== 'G'; }
  brakeMin(v: Veh): number | null {
    if (v.state === 'crashed') return v.v > 0 ? -430 : null;
    if (!this.st.braking) return null;
    // (rolling on to finish pulling over, #126: the brake holds the rig at a crawl, not at rest astride the lane)
    if (this.rollsOn(v)) return v.v > PARKING.creep ? calculateServiceBrake(v.v, v) : null;
    for (const st of v.seg.stops) { const d = st.s - v.s; if (d > -1 && d < 1000 && st.sig.state(st.group) !== 'G') return calculateServiceBrake(v.v, v, d); }
    return calculateServiceBrake(v.v, v);
  }
  onTrans(v: Veh, t: Trans) {
    // an exit off the last stretch before a gate (Police HQ, off Kestrel Link southbound) leaves the dock behind
    if (t.type === 'exit' && this.pstate === 'docking' && this.sim.dockS.has(t.from)) this.pstate = 'drive';
    this.emit({ kind: 'trans', trans: t });
    if (t.type === 'exit') {
      if (t.svc?.bay) this.toast(`Pulling into ${t.svc.name} — press D for the repair bay, A for the pumps`, '#9fe9ff', 3200);
      else if (t.svc) this.toast(`Pulling into ${t.svc.name}`, '#9fe9ff');
      else if (t.to.hq) this.toast(`Pulling into ${t.to.hq.name} — press A for ${t.to.hq.waysOut[0]} or D for ${t.to.hq.waysOut[1]} at the loop`, '#9fe9ff', 3200);
      else if (t.kind === 'uturn') this.toast('Turning back', '#9fe9ff');
      else this.toast(`Exit towards ${t.label}`, '#9fe9ff');
    } else if (t.type === 'merge') {
      this.hint('merge', 'Merging: your rig slides into traffic by itself when there is a gap — just keep your speed.');
    }
    if (t.from.bay) { this.bayDone = false; this.repairTarget = null; }
    if (t.from === this.hqOut?.from) this.hqOut = null;
    if (this.atHQLoop(t.from)) this.hqDone = false;
    if (v.route[0] !== t) this.computeRoute(false);
  }
  onBlocked(kind: 'busy' | 'nolane' = 'nolane', dir = 0) {
    if (kind === 'busy' && dir !== 0) {
      this.squeezeOffer = { dir, t: this.clk };
      this.toast('Lane not clear — press again to squeeze in (risky!)', '#ffd27a', 2400);
    } else this.toast('Lane not clear — try again in a moment', '#ffd27a', 1500);
    this.sfx('warn');
  }
  onRouteNeeded(_v: Veh) { this.computeRoute(false); }
  bumper(): number { return this.st.up.bumper; }

  /** in Police HQ's turning loop: leave by the way out on the left (d < 0) or the right */
  chooseHQExit(d: number) {
    const loop = this.veh.seg, end = loop.path.at(loop.len);
    const side = (t: Trans) => { const q = t.to.path.at(Math.min(200, t.to.len)); return -Math.sin(end.h) * (q.x - end.x) + Math.cos(end.h) * (q.y - end.y); };
    const ways = loop.outs.filter((t) => t.type === 'end').sort((a, b) => side(a) - side(b));
    const pick = d < 0 ? ways[0] : ways[ways.length - 1];
    if (!pick || pick === this.hqOut) return;
    this.hqOut = pick;
    this.toast(`Leaving towards ${pick.label}`, '#9fe9ff', 1800);
    this.sfx('click');
    this.computeRoute(false);
  }
  // ----------------------------------------------------------- Police HQ (#60)
  /** the HQ turning loop, where the desk is, for a driver who stops there */
  private atHQLoop(seg: Seg): boolean { return this.hqDesk && !!seg.hq && seg === seg.hq.loop; }
  /** pulled up at the HQ desk: the presentation offers the shift (the authority adds what the career allows) */
  private openHQ(hq: PoliceHQ) {
    this.pstate = 'hq'; this.st.braking = false;
    this.emit({ kind: 'hqDesk', hq });
  }
  /** at the HQ desk now, with the rig standing */
  atHQDesk(): PoliceHQ | null {
    const p = this.veh;
    return this.pstate === 'hq' && this.atHQLoop(p.seg) && Math.abs(p.v) < 3 && p.state !== 'crashed' ? p.seg.hq : null;
  }
  /** leave the desk and drive on, by the way out picked at the loop */
  leaveHQ(quiet = false) {
    if (this.pstate !== 'hq') return;
    this.pstate = 'drive'; this.hqDone = true;
    if (this.st.speedSet === 0) this.st.speedSet = 2;
    if (!quiet) { this.toast(`Leaving ${this.veh.seg.hq?.name ?? 'HQ'}`, '#9fe9ff', 1800); this.sfx('click'); }
    this.computeRoute(false);
  }
  /**
   * Starts a shift in department vehicle `vehicle`: the truck stays parked at HQ with its tank, and the patrol car
   * leaves. Whether the career may is the authority's to check (`atHQDesk`, no contract, cargo or passengers, the
   * vehicle unlocked; ADR 0002).
   */
  startDuty(vehicle: string) {
    const st = this.st;
    this.duty = { vehicle, truckFuel: st.fuel };
    st.fuel = 1;
    this.sim.issueVehicle(this, 'patrol');
    this.toast('On duty — your truck stays parked at HQ until the shift ends', '#9fe9ff', 3500);
    this.sfx('siren');
    this.leaveHQ(true);
  }
  /** ends the shift at HQ: the patrol car goes back, and the truck is restored as it was parked */
  endDuty() {
    const d = this.duty;
    if (!d) return;
    this.duty = null;
    this.st.fuel = d.truckFuel;
    // the patrol car goes back with its lights and siren off (#61)
    this.veh.beacons = false; this.veh.siren = false; this.veh.emergency = false;
    this.sim.issueVehicle(this, 'truck');
    this.toast('Off duty — your truck is back, as you left it', '#7ff0c0', 3500);
    this.sfx('chime');
    this.leaveHQ(true);
  }
  /** at a Fuel & Repair fork: head for the repair bay, or back to the pumps */
  chooseBay(sv: Services, bay: boolean) {
    if ((this.repairTarget === sv) === bay) return;
    this.repairTarget = bay ? sv : null;
    this.toast(bay ? `Heading for the ${sv.name} repair bay` : `Heading for the ${sv.name} pumps`, '#9fe9ff', 1800);
    this.sfx('click');
    this.computeRoute(false);
  }
  /** the rig has pulled up in a repair bay: show the quote. Vehicle condition arrives later, so there is never damage. */
  private openQuote(sv: Services) {
    this.pstate = 'repair'; this.st.braking = false;
    this.quote = { facility: sv.name, bayId: sv.bay!.id, text: 'No damage to repair', items: [], total: 0 };
    this.emit({ kind: 'repairQuote', quote: this.quote });
  }
  /** answer the repair quote (authorise or decline) and drive on */
  answerQuote(authorise: boolean) {
    if (this.pstate !== 'repair') return;
    this.pstate = 'drive'; this.bayDone = true; this.repairTarget = null; this.quote = null;
    if (this.st.speedSet === 0) this.st.speedSet = 2;
    this.toast(authorise ? 'Nothing needed doing — no charge. Merging back onto the road.' : 'Quote declined. Merging back onto the road.', '#7ff0c0', 3000);
    this.sfx('click');
    this.computeRoute(false);
  }

  // ----------------------------------------------------------- crashes and bumps
  onCrashed(inc: Incident, atFault: boolean, other: Veh | null, fee: number) {
    const st = this.st, p = this.veh;
    // an officer's bumps come out of duty pay (#72), never the trucker's money
    const own = !this.duty;
    if (!own) fee = 0;
    st.money = Math.max(0, st.money - fee); st.fines += fee; this.emit({ kind: 'save' });
    st.braking = true; st.speedSet = 0; this.autoHold = false; this.armed = null;
    if (st.job) st.job.delayed = true;
    this.sfx('crash'); this.emit({ kind: 'shake', dur: 420, amount: 0.008 });
    const who = inc.waitFor ? 'The crew will finish at the scene ahead, then come to you' : 'Police and a repair truck are coming';
    this.toast(!own ? `💥 Accident! ${who}.` : atFault ? `💥 Accident! ${money(fee)} paid. ${who} — your delivery clock is paused.` : `💥 Accident — not your fault! ${who} — your delivery clock is paused.`, '#ffb4b4', 6000);
    this.hint('crash', 'After a crash, both ships wait for police and a repair truck. Your delivery clock stops while you wait, and you get a little extra time when you set off.');
    if (inc.waitFor || other && (other.state === 'crashed' || other.state === 'broken')) this.hint('wreck', 'You hit a vehicle that was already stopped. Watch the sat-nav for coned-off lanes and move over early — the police deal with one scene at a time.');
    this.track('death', { levelId: st.job ? st.job.id : 'free-roam', x: p.x, y: p.y, name: 'accident' });
  }
  onReleased(inc: Incident) {
    const st = this.st;
    st.braking = false; if (st.speedSet === 0) st.speedSet = 3;
    if (st.job) { st.job.target += 25; }
    if (inc.kind === 'breakdown') {
      // the rescue truck leaves exactly a quarter of a tank, whatever its size
      st.fuel = 0.25;
      this.emit({ kind: 'save' });
      this.computeRoute(false);
      this.toast(st.job ? `Rescued — the truck left you a quarter tank (${Math.round(st.fuel * 100)}%). Delivery clock was paused and you get +0:25 extra time.` : `Rescued — the truck left you a quarter tank (${Math.round(st.fuel * 100)}%). Find a fuel stop soon!`, '#7ff0c0', 5500);
      this.track('fuel_rescue');
    } else this.toast(st.job ? 'All fixed — back on the road! Your delivery clock was paused and you get +0:25 extra time.' : 'All fixed — back on the road!', '#7ff0c0', 5000);
    this.sfx('chime');
  }
  onBump(fee: number, atFault: boolean, saved = false) {
    const st = this.st, own = !this.duty;
    if (!own) fee = 0;
    st.money = Math.max(0, st.money - fee); st.fines += fee; this.emit({ kind: 'save' });
    this.sfx('bump'); this.emit({ kind: 'shake', dur: 160, amount: 0.004 });
    if (!own) this.toast(saved ? 'Your sturdy bumpers took a big hit — no accident' : 'Bump! Small scrape', '#ffd27a', 2400);
    else if (saved) this.toast(atFault ? `Your sturdy bumpers took a big hit — no accident! ${money(fee)} repair fee` : 'Your sturdy bumpers took a big hit — no accident, and no charge', '#9fe9ff', 3600);
    else this.toast(atFault ? `Bump! Small scrape — ${money(fee)} repair fee` : 'Bump! The other ship cut in — no charge', '#ffd27a', 3200);
    this.track('bump', { fee, atFault });
  }
  // ----------------------------------------------------------- running out of fuel
  /** the tank just hit zero: strand the rig now if we can, otherwise limp on reserve until a running lane allows it */
  private onFuelOut() {
    this.sfx('warn');
    if (this.strand()) return;
    this.toast('Out of fuel! Limping on reserve — you will break down on the motorway', '#ff8a7a', 5000);
  }
  /** breakdown for an empty tank; Incidents refuses duplicates and off-motorway spots, so this is safe to call every frame */
  private strand(): boolean {
    // not while docking, parking, refuelling or pulled over by police: those flows own the rig until they finish
    if (this.pstate !== 'drive') return false;
    const inc = this.inc.playerBreakdown(this.veh);
    if (!inc) return false;
    const st = this.st, p = this.veh;
    st.braking = true; st.speedSet = 0; this.autoHold = false; this.armed = null; this.squeezeOffer = null;
    if (st.job) st.job.delayed = true;
    this.toast('⛽ Out of fuel! Police and a rescue truck are coming — your delivery clock is paused.', '#ffb4b4', 6000);
    this.hint('fuelout', 'An empty tank is a breakdown: wait for the police and the rescue truck. They leave you a quarter of a tank — head for the nearest fuel stop.');
    this.track('fuel_out', { x: p.x, y: p.y });
    return true;
  }
  /** the rig's trailers follow the load, and its handling the cab upgrade and payload */
  refreshRig() {
    const job = this.st.job;
    this.veh.setTrailers(job && job.stage === 'deliver' && !this.duty ? CLASSES[job.cls].trailers : []);
    this.applyUpgrades();
    this.emit({ kind: 'rigChanged' });
  }
  /** Recompute from the unmodified cab, never from an already load-scaled limit. */
  applyUpgrades() {
    if (this.baseAMax <= 0) return;
    if (this.duty) { const { aMax, bComf, maxBrake } = driveOf(this.duty.vehicle); Object.assign(this.veh, { aMax, bComf, maxBrake }); return; }
    const job = this.st.job;
    const payload = job?.stage === 'deliver' ? CLASSES[job.cls].payloadTonnes : 0;
    Object.assign(this.veh, calculateHandling(this.baseAMax, cabAccelOf(this.st.up.cab), payload));
  }

  // ----------------------------------------------------------- routing
  goals(): Goal[] {
    if (this.repairTarget?.bay) return [{ seg: this.repairTarget.bay.seg, s: this.repairTarget.bay.stopS }];
    if (this.fuelTarget) return [{ seg: this.fuelTarget.seg, s: this.fuelTarget.pumpS }];
    const st = this.jobStation();
    return st ? this.net.stationGoals(st) : [];
  }
  computeRoute(announce: boolean) {
    const p = this.veh, net = this.net;
    const goals = this.goals();
    if (!this.st.job) this.dropRouteChoice();
    const policy = this.routePolicy;
    // a fuel or repair detour goes straight there; the waypoint waits until it is done
    const wp = this.fuelTarget || this.repairTarget?.bay ? null : this.waypoint;
    // a way out of Police HQ the driver picked leads the route, which carries on to the goal from there
    const out = this.hqOut?.from === p.seg ? this.hqOut : null;
    if (out) {
      const on = goals.length ? this.plan(out.to, out.toS, goals, 0) : null;
      p.route = [out, ...(on?.trans ?? [])]; p.goal = on?.goal ?? null; this.routeDiverted = false; this.emit({ kind: 'routeChanged' }); return;
    }
    if (!goals.length && !wp) { p.route = []; p.goal = null; this.routeDiverted = false; this.emit({ kind: 'routeChanged' }); return; }
    const side = this.auxSide();
    // an unreachable waypoint (say, behind a closure) is kept, and the route goes straight to the goal until it is reachable
    const rv = wp && (policy ? net.routeViaBy(policy, p.seg, p.s, wp.via, goals, side) : net.routeVia(p.seg, p.s, wp.via, goals, side, true));
    // the pin sits on the carriageway the route passes it on
    if (wp && rv) { const q = rv.via.seg.path.at(rv.via.s); wp.x = q.x; wp.y = q.y; }
    // a picked route only steers the way to the contract's station, not a detour to fuel or repair (and a waypoint replaces it)
    const avoid = !wp && this.jobBound() ? this.routeChoice?.avoid : undefined;
    let r: Route | null = rv || (avoid ? net.route(p.seg, p.s, goals, side, true, avoid) : null);
    if (avoid && !r) { this.dropRouteChoice(); this.toast('Picked route is no longer possible — back to the fastest route', '#ffd27a', 3000); }
    if (!r && goals.length) r = this.plan(p.seg, p.s, goals, side);
    this.routeDiverted = r?.diverted ?? false;
    p.route = r ? r.trans : [];
    p.goal = r ? r.goal : null;
    if (!r && this.repairTarget) { this.repairTarget = null; this.computeRoute(announce); return; }
    if (!r && this.fuelTarget) { this.fuelTarget = null; this.computeRoute(announce); return; }
    if (announce) this.toast('Route updated', '#9fe9ff', 1400);
    this.emit({ kind: 'routeChanged' });
  }
  /** the side of the exit lane the rig is in (1 right, -1 left), or 0 on the main carriageway: an exit just ahead is only taken from it */
  private auxSide(): number { const p = this.veh; return p.lane >= p.seg.lanes ? 1 : p.lane < 0 ? -1 : 0; }
  /** the route to `goals` the way the driver asked: by the chosen policy, or the default fastest route around live congestion */
  private plan(seg: Seg, s: number, goals: Goal[], side: number): Route | null {
    return this.routePolicy ? this.net.routeBy(this.routePolicy, seg, s, goals, side) : this.net.route(seg, s, goals, side, true);
  }
  /**
   * Follow a route policy from the sector map (#55), or null to go back to the default routing. The policy steers every
   * route until the contract's next stop (a new contract, stage or delivery clears it); a waypoint keeps it for both
   * legs. It replaces a route picked from the two-way comparison. Returns false for a policy the network does not know.
   */
  setRoutePolicy(policy: RoutePolicy | null): boolean {
    if (policy !== null && !ROUTE_POLICIES.includes(policy)) return false;
    if (policy === this.routePolicy) return true;
    this.routePolicy = policy; this.dropRouteChoice();
    this.reroute();
    return true;
  }
  /**
   * The policy comparison for the contract (#55): one entry per distinct route, with every policy it is best for and its
   * legal arrival against the deadline (contract-clock seconds, as `routeComparison`). From a station gate the routes
   * may leave by any departure. Null without a contract or outside drive mode. Public road conditions only.
   */
  routePlans(): RoutePlans | null {
    const job = this.st.job, st = this.jobStation();
    if (!job || !st || this.st.mode !== 'drive') return null;
    const p = this.veh, gate = this.atGate();
    const starts = gate ? gate.dep.map((seg) => ({ seg, s: 150 })) : [{ seg: p.seg, s: p.s, side: this.auxSide() }];
    const options = this.net.comparePolicies(starts, this.net.stationGoals(st)).map((o) => ({ ...o, eta: job.elapsed + o.time + START_STOP_TIME }));
    return { deadline: job.target, elapsed: job.elapsed, policy: this.routePolicy, options };
  }
  /**
   * Set (or move) the waypoint to the road nearest the map point (x, y), within `radius` world units, and reroute through
   * it. Returns false, keeping any waypoint already set, when there is no road there.
   */
  setWaypoint(x: number, y: number, radius = 400): boolean {
    const via = this.net.waypointGoals(x, y, radius);
    if (!via.length) return false;
    const q = via[0].seg.path.at(via[0].s);
    // the last choice wins: a waypoint replaces a route picked from the comparison
    this.waypoint = { x: q.x, y: q.y, via }; this.dropRouteChoice();
    this.reroute();
    return true;
  }
  clearWaypoint() {
    if (!this.waypoint) return;
    this.waypoint = null;
    this.reroute();
  }
  /** route again; a rig still waiting at a station gate is first moved to the departure the new route leaves by */
  private reroute() {
    const gate = this.atGate(), st = this.jobStation();
    if (gate && st) this.depart(gate, st.id, !this.st.braking);
    else this.computeRoute(false);
  }
  /**
   * The rig has driven over the waypoint (on any carriageway it can be reached on) since the last frame: the stretch of
   * that carriageway it covered this frame reaches the waypoint. Joining the carriageway, or leaving it, is judged by where
   * it joined or left (the transition's position), so an exit taken before the waypoint keeps it, as does joining beyond
   * it. A waypoint up to 200 m behind where the rig is, or joined, counts as reached.
   */
  private reachedWaypoint(prevS: number, prevSeg: Seg): boolean {
    const p = this.veh;
    return !!this.waypoint?.via.some((g) => {
      if (p.seg === g.seg) {
        // the stretch covered on this carriageway this frame starts where the frame began, or where the rig joined it
        const from = prevSeg === g.seg ? prevS : p.prevSeg === prevSeg ? p.enterS : p.s;
        return p.s >= g.s - 30 && from < g.s + 200;
      }
      // left the carriageway this frame: reached only if it drove on to (or past) the waypoint before the transition
      return prevSeg === g.seg && p.prevSeg === g.seg && prevS < g.s && p.prevS >= g.s - 30;
    });
  }
  /** whether the sat-nav is leading to the contract's next station (not a fuel stop or repair bay) */
  private jobBound() { return !!this.st.job && !this.fuelTarget && !this.repairTarget?.bay; }
  /** the station the contract needs next */
  jobStation(): Station | null { const job = this.st.job; return job ? this.net.byId[job.stage === 'pickup' ? job.from : job.to] : null; }
  /** the rig is still waiting at a station gate it has just been put on, so a comparison may leave by any departure */
  private atGate(): Station | null {
    const p = this.veh, st = p.seg.depStation;
    return st && this.pstate === 'drive' && p.s <= 160 && Math.abs(p.v) < 1 ? st : null;
  }

  /**
   * Route comparison for the contract: the fastest legal route to its next station and the fastest that avoids that
   * route's main road, each with its legal arrival against the deadline (`eta` and `deadline` are contract-clock
   * seconds). From a station gate the routes may leave by any departure. Null without a contract.
   */
  routeComparison(): RouteComparison | null {
    const job = this.st.job, st = this.jobStation();
    if (!job || !st || this.st.mode !== 'drive') return null;
    const p = this.veh, gate = this.atGate();
    const starts = gate ? gate.dep.map((seg) => ({ seg, s: 150 })) : [{ seg: p.seg, s: p.s }];
    const found = this.net.compareRoutes(starts, this.net.stationGoals(st));
    const options = found.map((o, i) => {
      // keep to this route by avoiding the roads only the other one drives
      const other = found[1 - i], avoid = new Set(other ? other.roads.filter((rd) => !o.roads.includes(rd)) : []);
      return { ...o, eta: job.elapsed + o.route.cost + START_STOP_TIME, avoid };
    });
    return { deadline: job.target, elapsed: job.elapsed, picked: this.pickedOption(options), options };
  }
  /**
   * Which compared option the picked route is: the one with its name, or, once the roads it was told apart by are behind
   * the rig (past a pass-through station the remaining route is named afresh), the first option that keeps off every road
   * the choice avoids. -1 with no choice, or when no option keeps to it.
   */
  private pickedOption(options: ComparedRoute[]): number {
    const choice = this.routeChoice;
    if (!choice) return -1;
    const byName = options.findIndex((o) => o.name === choice.name);
    return byName >= 0 ? byName : options.findIndex((o) => o.roads.every((rd) => !choice.avoid.has(rd)));
  }
  /** follow option i of the route comparison until arrival, completion or cancellation */
  pickRoute(i: number) {
    const o = this.routeComparison()?.options[i];
    if (!o) return;
    this.routeChoice = { name: o.name, avoid: o.avoid }; this.waypoint = null; this.routePolicy = null;
    this.leaveGateBy(o.start.seg);
    this.computeRoute(false);
  }
  /**
   * Forget a route picked from the comparison, without rerouting. Every way a choice ends goes through here: a new
   * contract or stage, delivery, a waypoint, a cancelled choice, or a picked route that is no longer possible.
   */
  private dropRouteChoice() { this.routeChoice = null; }
  /** a new contract, stage or delivery: the picked route and the chosen policy both end, without rerouting */
  private dropChoices() { this.dropRouteChoice(); this.routePolicy = null; }
  /** cancel a picked route: the sat-nav goes back to the fastest route */
  clearRouteChoice() {
    if (!this.routeChoice) return;
    this.dropRouteChoice();
    this.reroute();
  }
  /** still at the gate: move the rig to the departure a picked route leaves by */
  private leaveGateBy(seg: Seg) {
    const gate = this.atGate(), st = this.jobStation();
    if (gate && st && seg !== this.veh.seg && gate.dep.includes(seg)) this.depart({ ...gate, dep: [seg] }, st.id, !this.st.braking);
  }

  /** Reconsider congestion at most every five seconds, never while committed to a slip lane. */
  private refreshNavigation(dt: number) {
    this.navigationT -= dt;
    if (this.navigationT > 0 || this.pstate !== 'drive' || this.veh.state === 'crashed') return;
    this.navigationT = 5;
    const p = this.veh, next = p.route.find((t) => t.type === 'exit');
    if (p.pend !== null || this.armed || p.lane < 0 || p.lane >= p.seg.lanes) return;
    if (this.routeDiverted && next?.from === p.seg && next.fromS - p.s < 1800) return;
    const wasDiverted = this.routeDiverted;
    this.computeRoute(false);
    if (this.routeDiverted && !wasDiverted) this.toast('Traffic ahead — sat-nav has found a diversion', '#9fe9ff', 3500);
  }

  // ----------------------------------------------------------- contracts
  /** the job board at `st`: the world's job source when it has one (the authority's freight market, #57), else the solo board */
  makeJobs(st: Station): Job[] {
    if (this.sim.jobs) return this.sim.jobs(this, st);
    return this.soloJobs(st);
  }
  /** the solo board: three flavour-text runs drawn from the seed, as the game has always offered them */
  soloJobs(st: Station): Job[] {
    const rng = this.sim.rng, net = this.net, legal = this.sim.legalRoutes;
    const rank = rankOf(this.st.earned);
    const first = this.st.deliveries === 0;
    let others: Station[] = rng.shuffle(net.stations.filter((o) => o !== st));
    if (first) others = others.sort((a, b) => (legal[st.id + '>' + a.id]?.time ?? 0) - (legal[st.id + '>' + b.id]?.time ?? 0));
    const jobs: Job[] = [];
    for (let i = 0; i < 3; i++) {
      const remote = !first && i === 2 && rng.next() < 0.65;
      let from = st, to = others[i % others.length];
      if (remote) { from = others[0]; to = rng.pick(net.stations.filter((o) => o !== from)); }
      let cls = first ? 0 : Math.min(3, Math.floor(rng.next() * (rank + 2)));
      if (i === 0) cls = Math.min(cls, rank);
      const trip = legal[from.id + '>' + to.id], leg = remote ? legal[st.id + '>' + from.id] : { time: 0, distance: 0 };
      const dist = trip.distance + leg.distance;
      const rule = !remote && net.corridor(from.id, to.id) ? CORRIDOR_DEADLINE : DEADLINE;
      const target = (trip.time + leg.time + rule.startStop * (remote ? 2 : 1)) * rule.slack + rule.grace;
      const pay = Math.round(((80 + (dist / 1000) * 15) * CLASSES[cls].mult * (remote ? 1.2 : 1)) / 5) * 5;
      jobs.push({
        id: `${from.id}-${to.id}`, cargo: rng.pick(CARGO[from.id] ?? ['Mixed freight']), from: from.id, to: to.id, cls, pay, dist,
        stage: from === st ? 'deliver' : 'pickup', target, elapsed: 0,
        locked: CLASSES[cls].rank > rank, remote,
      });
    }
    return jobs;
  }
  acceptJob(job: Job) {
    const st = this.st;
    st.job = job;
    this.dropChoices();
    st.mode = 'drive';
    this.track('levelStart', { levelId: job.id, levelIndex: st.deliveries });
    this.refreshRig();
    const target = job.stage === 'pickup' ? job.from : job.to;
    this.depart(this.station!, target);
    if (job.stage === 'pickup') this.toast(`Head to ${this.net.byId[job.from].name} to collect the load`, '#9fe9ff', 4000);
    else this.toast(`Loaded ${job.cargo} — deliver to ${this.net.byId[job.to].name}`, '#9fe9ff', 4000);
    this.hint('start', 'Pick a speed (1–5) at the bottom of the screen, or press a number key, to pull away.');
  }
  /**
   * The contract ends without a delivery (cancelled by the driver, timed out, or its load lost): the rig carries on
   * empty, with nowhere to go until it next docks, where the board opens. What the contract held is the market's (#57).
   */
  dropJob(msg: string, color = '#ffd27a') {
    const st = this.st;
    if (!st.job) return;
    this.track('levelEnd', { levelId: st.job.id, name: 'dropped' });
    st.job = null;
    this.dropChoices();
    this.fuelTarget = null;
    this.refreshRig();
    if (st.mode === 'drive' && this.pstate !== 'docked') this.computeRoute(false);
    this.toast(msg, color, 4500);
    this.emit({ kind: 'save' });
  }
  /** leaves the dock with no contract, by the gate towards Police HQ, to change career at its desk (#60) */
  departForHQ(hq: PoliceHQ) {
    this.dropRouteChoice();
    this.st.mode = 'drive';
    this.depart(this.station!, [{ seg: hq.loop, s: hq.stopS }]);
    this.toast(`Heading for ${hq.name}, ${hq.where.toLowerCase()}: follow the signs and turn in`, '#9fe9ff', 4500);
    this.hint('start', 'Pick a speed (1–5) at the bottom of the screen, or press a number key, to pull away.');
  }
  /** leaves station `st` by the gate best for `target`: a station's id, or places on the road (the HQ desk) */
  depart(st: Station, target: string | Goal[], auto = false) {
    const net = this.net, goals = typeof target === 'string' ? net.stationGoals(net.byId[target]) : target;
    // with a waypoint set, leave by the gate that is fastest through it (if any gate reaches it); otherwise keep to a picked route
    const via = this.waypoint?.via, choice = via ? undefined : this.routeChoice?.avoid, policy = this.routePolicy;
    // the policy costs each departure its own way (legal time by default); a waypoint keeps it for both legs
    const cost = (seg: Seg, thru: boolean, avoid?: ReadonlySet<string>) => (thru
      ? (policy ? net.routeViaBy(policy, seg, 150, via!, goals) : net.routeVia(seg, 150, via!, goals))
      : (policy ? net.routeBy(policy, seg, 150, goals, 0, avoid) : net.route(seg, 150, goals, 0, false, avoid)))?.cost ?? Infinity;
    /** the cheapest departure, and its cost (the first departure, at Infinity, when none reaches the goal) */
    const cheapest = (thru: boolean, avoid?: ReadonlySet<string>) => {
      let best = st.dep[0], bc = Infinity;
      for (const seg of st.dep) { const c = cost(seg, thru, avoid); if (c < bc) { bc = c; best = seg; } }
      return { best, bc };
    };
    const thru = !!via && st.dep.some((seg) => cost(seg, true) < Infinity);
    const picked = cheapest(thru, choice);
    // a picked route that cannot leave from here gives way to the fastest departure
    const best = choice && picked.bc === Infinity ? cheapest(false).best : picked.best;
    const p = this.veh;
    // only remove ships the rig would be dropped onto; the rest of the dock traffic stays and the driver joins the queue
    const lane = best.lanes - 1, lat = best.laneLat(lane);
    for (const v of this.traffic.vs) if (!v.isPlayer && v.seg === best && Math.abs(v.lat - lat) < LW * 0.9 && v.s > 150 - p.totLen - 30 && v.s - v.totLen < 150 + 30) v.dead = true;
    p.seg = best; p.s = 150; p.lane = best.lanes - 1; p.lat = best.laneLat(p.lane); p.v = 0; p.pend = null; p.sig = 0; p.state = 'drive';
    p.resetTrail(); p.prevSeg = best; p.prevS = 150; p.enterS = 150;
    this.pstate = 'drive';
    this.st.braking = !auto; this.st.speedSet = auto ? 3 : 0; this.autoHold = false;
    this.station = null;
    this.emit({ kind: 'depart', seg: best });
    this.computeRoute(false);
  }
  // ----------------------------------------------------------- passengers
  /** called when the rig has come to rest in a lay-by; returns true if anyone got on */
  private boardPassengers(lb: Layby): boolean {
    const st = this.st, seats = PAX_MAX - st.pax;
    if (this.duty) return false; // a patrol car carries no fares
    if (lb.waiting <= 0) { if (st.pax > 0) this.toast(`Nobody waiting here. ${st.pax} aboard for ${this.nextStationName()}.`, '#9fe9ff', 3500); return false; }
    if (seats <= 0) { this.toast(`Cab is full — ${PAX_MAX} passengers aboard. Drop them at ${this.nextStationName()} first.`, '#ffd27a', 4000); return false; }
    const n = Math.min(seats, lb.waiting);
    lb.waiting -= n; st.pax += n; if (!st.paxFrom) st.paxFrom = lb.name;
    if (lb.waiting === 0) lb.refillT = 120 + this.sim.rng.next() * 120;
    this.emit({ kind: 'paxChanged', layby: lb });
    this.sfx('chime');
    this.toast(`${n} passenger${n > 1 ? 's' : ''} climbed aboard (${st.pax}/${PAX_MAX}). They want the next station: ${this.nextStationName()}. ${money(PAX_PAY)} each on arrival.`, '#7ff0c0', 5000);
    this.hint('pax', `Hitch-hikers wait at lay-bys. Pull in, let them board, and every one of them pays ${money(PAX_PAY)} when you dock at the next station. Up to ${PAX_MAX} per trip.`);
    return true;
  }
  /** pay out everyone aboard; runs once per docking */
  private dropPassengers(st: Station) {
    const s = this.st, n = s.pax; if (n <= 0) return;
    const fare = n * PAX_PAY;
    s.pax = 0; s.paxFrom = '';
    s.money += fare; s.earned += fare; this.emit({ kind: 'save' });
    this.sfx('coin');
    this.toast(`${n} passenger${n > 1 ? 's' : ''} dropped off at ${st.name} — fares paid: +${money(fare)}`, '#7ff0c0', 5000);
  }
  /** the station the rig will reach next, following the planned route or the road straight ahead */
  nextStationName(): string {
    const p = this.veh;
    let seg: Seg | null = p.seg;
    for (let i = 0; i < 24 && seg; i++) {
      if (seg.arrStation) return seg.arrStation.name;
      const cur: Seg = seg;
      const t: Trans | null = p.route.find((r) => r.from === cur) ?? cur.endT;
      seg = t ? t.to : null;
    }
    return 'the next station';
  }
  private onDocked() {
    const s = this.st, net = this.net;
    const st = net.stations.find((x) => x.arr.includes(this.veh.seg))!;
    this.station = st;
    this.pstate = 'docked';
    this.emit({ kind: 'docked', station: st });
    s.braking = true; s.speedSet = 0;
    this.sfx('dock');
    this.dropPassengers(st);
    if (this.duty) {
      // a patrol turns round at the dock, by the gate back towards Police HQ: no job board on duty
      const hq = net.policeHQs[0];
      this.toast(`On patrol — turning round at ${st.name}`, '#9fe9ff', 3000);
      this.after(PASS_THROUGH_DWELL, () => this.depart(st, hq ? [{ seg: hq.loop, s: hq.stopS }] : net.stations.find((x) => x !== st)!.id, true));
      return;
    }
    const job = s.job;
    if (job && job.stage === 'deliver' && job.to === st.id) {
      const bonus = job.elapsed <= job.target ? Math.round(job.pay * 0.2) : 0;
      const total = job.pay + bonus;
      const oldRank = rankOf(s.earned);
      s.money += total; s.deliveries++;
      // crime pays, but does nothing for a trucker's rank (#63)
      if (!job.illegal) s.earned += total;
      this.track('levelComplete', { levelId: job.id });
      s.job = null;
      this.dropChoices();
      this.fuelTarget = null;
      this.computeRoute(false);
      this.refreshRig();
      this.sfx('chime'); this.after(0.45, () => this.sfx('coin'));
      const newRank = rankOf(s.earned);
      this.emit({ kind: 'save' });
      s.mode = 'board';
      this.emit({ kind: 'board', station: st, jobs: this.makeJobs(st), result: { cargo: job.cargo, pay: job.pay, bonus, rankUp: newRank > oldRank ? RANKS[newRank].name : null } });
      return;
    }
    if (job && job.stage === 'pickup' && job.from === st.id) {
      job.stage = 'deliver';
      this.dropChoices();
      this.track('checkpoint', { levelId: job.id, name: 'pickup' });
      this.refreshRig();
      this.toast(`Loaded ${job.cargo}! Now deliver to ${net.byId[job.to].name}`, '#7ff0c0', 4500);
      this.sfx('coin');
      this.after(1.8, () => this.depart(st, job.to, true));
      return;
    }
    if (job) {
      const tgt = job.stage === 'pickup' ? job.from : job.to;
      this.toast(`Passing through ${st.name} — waiting for dock clearance, then on to ${net.byId[tgt].name}`, '#9fe9ff', 3500);
      this.after(PASS_THROUGH_DWELL, () => this.depart(st, tgt, true));
      return;
    }
    s.mode = 'board';
    this.emit({ kind: 'board', station: st, jobs: this.makeJobs(st), result: null });
  }
  openFirstBoard() {
    this.st.mode = 'board';
    this.emit({ kind: 'board', station: this.station!, jobs: this.makeJobs(this.station!), result: null });
  }

  /**
   * Put the rig down at `at`'s dock with the job board open, wherever it was (#68: back to the depot after an arrest).
   * Nothing is landed, paid or charged by it, and passengers stay aboard.
   */
  putAtDock(at: Station) {
    const s = this.st, p = this.veh, seg = at.dep[0];
    if (this.laybySlot) this.laybySlot.occ = null;
    this.laybySlot = null; this.leavingLayby = false; this.autoHold = false; this.armed = null; this.squeezeOffer = null;
    this.pending = []; this.waypoint = null; this.fuelTarget = null; this.repairTarget = null; this.dropChoices();
    p.seg = seg; p.s = 140; p.lane = seg.lanes - 1; p.lat = seg.laneLat(p.lane); p.v = 0; p.pend = null; p.sig = 0; p.state = 'drive';
    p.goShoulder = false; p.route = [];
    p.resetTrail(); p.prevSeg = seg; p.prevS = p.s; p.enterS = p.s;
    this.station = at; this.pstate = 'docked';
    s.braking = true; s.speedSet = 0;
    this.openFirstBoard();
  }

  // ----------------------------------------------------------- police
  private pullOver(reason: 'speed' | 'red') {
    const s = this.st, p = this.veh;
    const rank = rankOf(s.earned);
    const warning = !s.warned;
    s.warned = true;
    const fine = warning ? 0 : reason === 'red' ? 150 + rank * 25 : 100 + rank * 25;
    s.money = Math.max(0, s.money - fine); s.fines += fine;
    this.emit({ kind: 'save' });
    this.pstate = 'pulled';
    this.holdT = warning ? 4 : 7;
    this.policeCool = 30;
    p.state = 'held';
    if (p.lane < p.seg.lanes && p.lane >= 0) this.traffic.ask(p, p.seg.lanes, true);
    this.sfx('siren');
    this.track('police_stop', { reason, fine });
    this.emit({ kind: 'police', reason: reason === 'red' ? 'Ran a red light' : 'Speeding', fine });
  }

  // ----------------------------------------------------------- the step
  /** everything the driver's rig does this step beyond following the road (the traffic has already moved it) */
  logic(dt: number, prevS: number, prevSeg: Seg) {
    const s = this.st, p = this.veh, seg = p.seg, net = this.net, traffic = this.traffic, inc = this.inc;
    if (s.mode !== 'drive') return;
    if (this.reachedWaypoint(prevS, prevSeg)) {
      this.clearWaypoint();
      this.toast('Waypoint reached', '#9fe9ff', 1800);
      this.sfx('chime');
    }
    this.refreshNavigation(dt);
    // fuel use
    const ds = p.seg === prevSeg ? Math.max(0, p.s - prevS) : p.v * dt;
    if (s.fuel > 0 && !this.duty) {
      s.fuel = Math.max(0, s.fuel - (ds / 95000) * (1 + 0.12 * p.trailers.length) / tankMultOf(s.up.tank));
      if (s.fuel <= 0) this.onFuelOut();
    }
    // a tank that ran dry off the motorway (slip road, services, lay-by) strands the rig as soon as it is back in a running lane
    if (s.fuel <= 0 && this.pstate === 'drive' && p.state !== 'crashed' && !inc.playerIncident(p)) this.strand();
    if (s.fuel < 0.3 && !this.duty && !this.fuelTarget && !seg.svc && seg.kind !== 'services' && !(seg.kind === 'ramp' && seg.endT?.to.svc) && this.clk - this.lastLowWarn > 6) {
      this.lastLowWarn = this.clk;
      let best: Services | null = null, bc = Infinity;
      const side = p.lane >= seg.lanes ? 1 : p.lane < 0 ? -1 : 0;
      const after = s.job ? net.stationGoals(net.byId[s.job.stage === 'pickup' ? s.job.from : s.job.to]) : null;
      for (const sv of net.services) {
        const r = net.route(seg, p.s, [{ seg: sv.seg, s: sv.pumpS }], side);
        if (!r) continue;
        let c = r.cost * 1.5;
        if (after) { const r2 = net.route(sv.seg, sv.pumpS, after); c += r2 ? r2.cost : 1e6; }
        if (c < bc) { bc = c; best = sv; }
      }
      if (best) {
        this.fuelTarget = best;
        this.computeRoute(false);
        this.toast(`Fuel getting low — sat-nav is guiding you to ${best.name}`, '#9fe9ff', 4500);
        this.hint('fuel', 'Low fuel: follow the blue fuel signs. Move into the exit lane when the sat-nav says, and your rig will pull up at a free pump by itself.');
        this.sfx('warn');
      }
    }
    // services: refuel at the pump
    if (seg.svc && p.pump >= 0 && !p.pumpDone && p.v < 3 && p.s > seg.svc.pumpS - 20 && this.pstate === 'drive' && !this.duty) {
      this.pstate = 'fuel'; this.fuelSpend = 0;
      this.toast('Refuelling…', '#9fe9ff', 2000);
    }
    if (this.pstate === 'fuel') {
      const add = Math.min(1 - s.fuel, dt * 0.2);
      s.fuel += add;
      const cost = add * 100 * FUEL_PRICE * tankMultOf(s.up.tank);
      this.fuelSpend += cost;
      s.money = Math.max(0, s.money - cost);
      if (this.sim.rng.next() < dt * 4) this.sfx('fuel');
      if (s.fuel >= 0.999) {
        s.fuel = 1; p.pumpDone = true; this.pstate = 'drive';
        this.toast(`Tank full — paid ${money(this.fuelSpend)}. Off you go!`, '#7ff0c0', 3500);
        this.sfx('coin');
        this.track('checkpoint', { levelId: s.job ? s.job.id : 'free-roam', name: 'fuel' });
        this.fuelTarget = null;
        this.emit({ kind: 'save' });
        this.computeRoute(false);
      }
    }
    // repair bay: pull up for a quote
    if (seg.bay && !this.bayDone && this.pstate === 'drive' && p.v < 3 && p.s > seg.bay.stopS - 20 && !this.duty) this.openQuote(seg.bay.facility);
    // Police HQ: pull up at the desk
    if (this.atHQLoop(seg) && !this.hqDone && this.pstate === 'drive' && p.v < 3 && p.s > seg.hq!.stopS - 20 && p.state !== 'crashed') this.openHQ(seg.hq!);
    // docking
    const dS = this.sim.dockS.get(seg);
    // (never against the traffic, #61: that section is only where the car is indexed, not the road it is on)
    // (a dock that refuses the ship says why once each time it comes, and the ship pulls up at its closed door)
    if (this.noDock && this.pstate === 'docking') this.pstate = 'drive';
    const atDock = dS !== undefined && this.pstate === 'drive' && p.s > dS - DOCK_APPROACH && !isAcross(p);
    if (atDock && this.noDock) {
      if (!this.dockTold) { this.dockTold = true; this.toast(this.noDock, '#ffb4b4', 5000); }
    } else if (atDock) {
      this.pstate = 'docking';
      this.toast(`Docking at ${seg.arrStation!.name}…`, '#9fe9ff', 2500);
    } else if (dS === undefined) this.dockTold = false;
    if (this.pstate === 'docking' && dS !== undefined && p.v < 4 && p.s > dS - 40 && p.state !== 'crashed') this.onDocked();
    // armed exit: move over as soon as the exit lane opens
    if (this.armed) {
      const a = this.armed, n = seg.lanes;
      const edge = a.side > 0 ? n - 1 : 0;
      if (!seg.aux.includes(a) || p.s > a.s1 - 60) this.armed = null;
      else if (p.pend === null && p.s >= a.s0 + 5) {
        if (p.lane === edge) { traffic.ask(p, a.side > 0 ? n : -1, true); this.armed = null; }
        else if (p.lane >= 0 && p.lane < n) traffic.ask(p, p.lane + a.side, true);
      }
    }
    // lay-by & merging back
    if (seg.kind === 'motorway' && (p.lane >= seg.lanes || p.lane < 0) && Math.abs(p.lat - p.targetLat()) < 2) {
      const side = p.lane < 0 ? -1 : 1;
      const z = seg.auxAt(p.s, side);
      // a patrol car on the shoulder (#61) drives past a lay-by, and keeps the strip while its lights are on and the
      // strip carries on; otherwise it heads back into the running lanes like any ship out of an aux lane
      // and a driver an officer has ordered to stop (#66) keeps the shoulder they pulled onto until they are let go
      if (keepsStrip(p) || (p.goShoulder && p.lane === seg.lanes)) { /* stays where it is */ }
      else if (z && z.type === 'layby' && this.pstate === 'drive' && !this.leavingLayby && !p.emergency) {
        // the first berth the whole rig fits, with room to get straight on the way to it (#126); with none it pulls out again
        const b = berth(z, p.totLen, p.s, { inBay: true, prefer: 'near', self: p, standing: traffic.standingIn(seg, z) });
        if (b) {
          this.pstate = 'park';
          this.laybySlot = z.slots![b.slot]; this.laybySlot.occ = p;
          this.toast('Pulling into the lay-by', '#9fe9ff', 1800);
        } else { this.leavingLayby = true; this.toast('No room for your rig in this lay-by', '#ffd27a', 2200); }
        // a slip road can join the last stretch before a gate (Kestrel Link), so a rig already slowing to dock still merges
      } else if ((this.pstate === 'drive' || this.pstate === 'docking') && !(z && z.type === 'exit') && p.pend === null) {
        traffic.ask(p, side > 0 ? seg.lanes - 1 : 0, true);
        if (this.sim.rng.next() < 0.02) this.hint('auto-merge', 'Your rig merges back into traffic automatically when a gap opens.');
      }
    } else if (p.lane < seg.lanes && p.lane >= 0) {
      this.leavingLayby = false;
      if (this.laybySlot && this.pstate === 'drive') { this.laybySlot.occ = null; this.laybySlot = null; }
      // back in the running lanes with no strip asked for: the manoeuvre is over (#61)
      if (p.emergency && (p.pend === null || (p.pend >= 0 && p.pend < seg.lanes))) p.emergency = false;
    }
    // (parked with all of it in the bay: a rig still askew rolls on to its berth)
    if (this.pstate === 'park' && p.v < 3 && this.extraGap(p) < 30 && !p.swing.length) {
      this.pstate = 'parked'; s.braking = true; s.speedSet = 0;
      const lb = net.laybys.find((l) => l.seg === seg && p.s >= l.aux.s0 - 20 && p.s <= l.aux.s1 + 20);
      if (!lb || !this.boardPassengers(lb)) this.toast('Taking a break. Pick a speed when you are ready to pull out.', '#9fe9ff', 4000);
    }
    // police hold
    if (this.pstate === 'pulled') {
      if (p.v < 3) this.holdT -= dt;
      if (this.holdT <= 0) {
        this.pstate = 'drive'; p.state = 'drive';
        if (s.speedSet === 0) s.speedSet = 3;
        s.braking = false;
        this.toast('Drive safely! Merging back into traffic.', '#7ff0c0', 3000);
      }
    }
    this.policeCool -= dt;
    // speed enforcement
    this.limit = seg.limitAt(p.s);
    // an officer on duty is not warned or stopped for speed (#61)
    const over = !this.duty && seg.kind === 'motorway' && p.v > SPEEDS[this.limit] * cabSpeedOf(s.up.cab) + 24 && p.lane < seg.lanes && p.lane >= 0;
    this.overT = over ? this.overT + dt : 0;
    this.overWarnT -= dt;
    if (over && this.overWarnT <= 0 && this.overT > 0.8) {
      this.overWarnT = 25;
      this.toast(`Speed limit here is ${this.limit} — police patrol these roads`, '#ffd27a', 3200);
    }
    if (this.policeCool <= 0 && this.pstate === 'drive' && over && !this.duty) {
      const nearCam = this.sim.cameraStops && net.cameras.some((c) => c.seg === seg && Math.abs(c.s - p.s) < 260);
      const nearCop = this.sim.policeStops && traffic.vs.some((o) => o.type === 'police' && Math.hypot(o.x - p.x, o.y - p.y) < 650);
      if ((nearCam && this.overT > 0.3) || (nearCop && this.overT > 1.2)) this.pullOver('speed');
    }
    // red lights
    this.redAhead = false;
    for (const st of seg.stops) {
      const state = st.sig.state(st.group);
      if (seg === prevSeg && prevS < st.s && p.s >= st.s && state === 'R' && this.pstate === 'drive' && this.policeCool <= 0 && !this.duty && this.sim.policeStops) this.pullOver('red');
      const d = st.s - p.s;
      if (d > 0 && d < 850 && state !== 'G' && !s.braking) this.redAhead = true;
      if (this.autoHold && state === 'G' && d > -5 && d < 1000) {
        this.autoHold = false; s.braking = false; if (s.speedSet === 0) s.speedSet = 3;
        this.toast('Green light — off you go', '#7ff0c0', 1600);
      }
      if (s.braking && !this.autoHold && d > 0 && d < 1000 && state !== 'G') this.autoHold = true;
    }
    if (this.redAhead) this.hint('red', 'Traffic lights ahead! Press B (or the brake button) and your rig stops at the line, then sets off again on green.');
    // incident awareness
    this.hazardMsg = '';
    if (seg.kind === 'motorway' && p.state !== 'crashed') {
      const hz = inc.hazardAhead(seg, p.s);
      // a police roadblock (#70) is a lane closure like roadworks, with its own words
      const police = (hz?.inc as { kind?: string } | undefined)?.kind === 'roadblock' ? (hz!.inc as unknown as { dir: number; sign: string }) : null;
      if (police) {
        if (p.lane >= 0 && p.lane < seg.lanes && inc.laneBlockedAhead(seg, p.lane, p.s, 2200)) this.hazardMsg = `🚔 Police roadblock: your lane is closed ahead — press ${police.dir < 0 ? 'A to move left' : 'D to move right'}`;
        else this.hazardMsg = `🚔 ${police.sign}`;
      } else if (hz?.inc.kind === 'roadworks') {
        const site = hz.inc;
        if (p.lane >= 0 && p.lane < seg.lanes && inc.laneBlockedAhead(seg, p.lane, p.s, 2200)) this.hazardMsg = `🚧 Your lane closes ahead — press ${site.dir < 0 ? 'A to move left' : 'D to move right'}`;
        else this.hazardMsg = `🚧 Roadworks — ${site.sign}`;
        this.hint('roadworks', 'Roadworks ahead: barriers close some lanes. The sat-nav and the road markings show which stay open. Move over early; if your lane is still shut at the barrier your rig stops there until you change lane.');
      } else if (hz) {
        const what = hz.inc.kind === 'accident' ? 'Accident' : 'Breakdown';
        if (p.lane >= 0 && p.lane < seg.lanes && inc.laneBlockedAhead(seg, p.lane, p.s, 2000)) this.hazardMsg = `⚠ ${what} ahead — press A or D to move over`;
        else if (inc.inSlowZone(seg, p.s)) this.hazardMsg = '👮 Police are directing traffic — keep it slow';
        else if (hz.d < 1800) this.hazardMsg = `⚠ ${what} ahead — a lane is coned off`;
        if (hz.d < 2200) this.hint('incident', 'Police have coned off a lane ahead. Watch the sat-nav — it shows which lanes are open. Press A or D to change lane; your rig slows down past the scene.');
      } else if (traffic.dropping(seg, p.lane, p.s) && p.pend === null) {
        this.hazardMsg = '⚠ Lane ends ahead — press A to move left';
        this.hint('lanedrop', 'The road narrows ahead and your lane ends. Press A to move left; if you leave it late your rig slides across by itself at the taper.');
      }
    }
    this.nav = this.computeNav();
  }

  private computeNav(): NavInfo {
    const p = this.veh, seg = p.seg, traffic = this.traffic, s = this.st;
    const lanesAll: boolean[] | null = seg.kind === 'motorway' ? Array.from({ length: seg.lanes }, (_, i) => !traffic.dropping(seg, i, p.s) && !traffic.deadLane(seg, i, p.s) && !traffic.laneClosed(seg, i, p.s)) : null;
    if (!p.goal) return { title: 'Free roam', sub: 'Dock at any station for new jobs', dist: 0, arrow: 0, lanes: lanesAll, aux: 0, remain: 0 };
    if (this.pstate === 'fuel') return { title: 'Refuelling', sub: 'Filling the tank…', dist: 0, arrow: 'fuel', lanes: null, aux: 0, remain: 0 };
    if (this.pstate === 'repair') return { title: 'Repair bay', sub: 'Read the quote', dist: 0, arrow: 'fuel', lanes: null, aux: 0, remain: 0 };
    if (seg.bay && !this.bayDone) return { title: 'Repair bay', sub: 'Pull up for a quote', dist: Math.max(0, seg.bay.stopS - p.s), arrow: 'fuel', lanes: null, aux: 0, remain: 0 };
    let d = 0, ss = p.s, next: Trans | null = null, total = 0;
    for (const t of p.route) {
      const leg = t.fromS - ss;
      if (!next) d += leg;
      total += leg;
      if (!next && (t.type === 'exit' || t.kind === 'dock')) next = t;
      ss = t.toS;
    }
    total += p.goal.s - ss;
    this.remain = total;
    const destName = this.fuelTarget ? this.fuelTarget.name : s.job ? this.net.byId[s.job.stage === 'pickup' ? s.job.from : s.job.to].name : '';
    const hz = seg.kind === 'motorway' && p.state !== 'crashed' ? this.inc.hazardAhead(seg, p.s) : null;
    if (hz && hz.d < 2200 && (!next || d > hz.d + 500)) {
      const open = Array.from({ length: seg.lanes }, (_, i) => !hz.lanes.includes(i));
      if ((hz.inc as { kind?: string }).kind === 'roadblock') return { title: 'Police roadblock ahead', sub: (hz.inc as unknown as { sign: string }).sign, dist: hz.d, arrow: 'warn', lanes: open, aux: 0, remain: total };
      if (hz.inc.kind === 'roadworks') return { title: 'Roadworks ahead', sub: hz.inc.sign, dist: hz.d, arrow: 'warn', lanes: open, aux: 0, remain: total };
      return { title: hz.inc.kind === 'accident' ? 'Accident ahead' : 'Breakdown ahead', sub: 'Police cordon — use an open lane', dist: hz.d, arrow: 'warn', lanes: open, aux: 0, remain: total };
    }
    if (!next) {
      if (seg.kind === 'ramp' && seg.endT?.type === 'merge') return { title: `Merge onto ${seg.endT.to.name}`, sub: 'Your rig finds a gap by itself', dist: seg.len - p.s, arrow: 0, lanes: null, aux: 0, remain: total };
      if (seg.svc || (seg.kind === 'ramp' && seg.endT?.to.svc)) {
        const sub = seg.svc ? 'Queue if the pumps are busy' : seg.endT!.to.svc!.bay ? 'Fuel stop · press D for the repair bay' : 'Fuel stop';
        return { title: 'Pull up at a free pump', sub, dist: total, arrow: 'fuel', lanes: null, aux: 0, remain: total };
      }
      return { title: this.fuelTarget ? destName : `Dock at ${destName}`, sub: 'Stay on this road', dist: total, arrow: 'dock', lanes: lanesAll, aux: 0, remain: total };
    }
    if (next.kind === 'dock') return { title: `Dock at ${next.label}`, sub: 'Change roads here — your rig carries on by itself', dist: d, arrow: 'dock', lanes: lanesAll, aux: 0, remain: total };
    const side = next.side;
    let title = '';
    if (next.svc) title = `Fuel stop: ${next.svc.name}`;
    else if (next.kind === 'uturn') title = `Turn back to ${next.label}`;
    else title = `${next.label}`;
    const sub = next.kind === 'uturn' ? 'Exit right, loop over the road' : `${this.routeDiverted ? 'Diversion · ' : ''}Exit ${side > 0 ? 'right' : 'left'}`;
    let lanes = lanesAll, aux = 0;
    if (next.from === seg && lanes) {
      if (d < 3200) lanes = lanes.map((_, i) => (side > 0 ? i === seg.lanes - 1 : i === 0));
      if (p.s > next.aux!.s0 - 250) aux = side;
    }
    if (seg.kind === 'ramp' && next.from !== seg) return { title: `Merge, then ${sub.toLowerCase()}`, sub: title, dist: d, arrow: 0, lanes: null, aux: 0, remain: total };
    return { title, sub, dist: d, arrow: next.kind === 'uturn' ? 'U' : side > 0 ? 45 : -45, lanes, aux, remain: total };
  }
}

export interface SimOptions {
  /** the seed every random choice follows from; the same seed and inputs give the same world */
  seed?: number;
  /** a network already built (the solo scene draws it before the simulation exists) */
  net?: Network;
  /** place roadworks: this many sites, the default number (true), or none (false) */
  roadworks?: boolean | number;
}

/** the world: network, traffic, incidents, roadworks, clock and drivers */
export class Sim {
  readonly rng: Rng;
  readonly net: Network;
  readonly traffic: Traffic;
  readonly inc: Incidents;
  readonly works: Roadworks;
  readonly drivers: Driver[] = [];
  /** where a rig stops to dock on each arrival carriageway */
  readonly dockS = new Map<Seg, number>();
  /** legal time and distance between every pair of stations, by `from>to` */
  legalRoutes: Record<string, { time: number; distance: number }> = {};
  /** world time, seconds */
  clk = 0;
  /**
   * The road mechanics of patrol manoeuvres (#61), installed by the gameplay layer; null refuses every manoeuvre. Who
   * may ask is the authority's to check (`src/sim/patrol.ts`).
   */
  patrolMoves: PatrolMoveRules | null = null;
  /** a speed camera pulls a driver over, as in solo; a shared world fines them as they pass instead (#65) */
  cameraStops = true;
  /** a driver crashed or bumped, and whether it was their fault: for whoever counts that (a pursuit, #69) */
  onCollision: ((d: Driver, atFault: boolean) => void) | null = null;
  /**
   * whether a passing AI police ship pulls a speeding driver over, and a red light jumped is fined on the spot. Off in
   * multiplayer (#66): there only an officer's order stops a driver, and AI patrol units stop AI ships alone
   */
  policeStops = true;
  /** events that belong to the world rather than one driver (a lay-by refilling) */
  events: SimEvent[] = [];
  /** where job boards come from when the world has a market (the authority's freight, #57); null for the solo board */
  jobs: ((d: Driver, st: Station) => Job[]) | null = null;

  constructor(opts: SimOptions = {}) {
    this.rng = new Rng(opts.seed ?? 1);
    this.net = opts.net ?? new Network();
    // the network draws its signal phases and waiting passengers unseeded: redraw them from the seed
    for (const sig of this.net.signals) sig.t = this.rng.next() * sig.total;
    for (const lb of this.net.laybys) lb.waiting = this.rng.chance(0.25) ? 0 : 1 + this.rng.int(3);
    this.works = new Roadworks(this.net, this.rng);
    if (opts.roadworks !== false) this.works.place(typeof opts.roadworks === 'number' ? opts.roadworks : undefined);
    this.traffic = new Traffic(this.net, null, this.rng);
    // dock gates: arrivals queue just short of the hangar door, departures at a barrier just outside it
    for (const st of this.net.stations) {
      for (const seg of st.arr) { this.dockS.set(seg, edgeS(seg, st, STATION_R, true) - 70); this.traffic.addGate(seg, edgeS(seg, st, STATION_R, true) - 20); }
      for (const seg of st.dep) this.traffic.addGate(seg, edgeS(seg, st, STATION_R, false) + 170);
    }
    this.inc = new Incidents(this.net, this.traffic, {
      playerCrashed: (rig, inc, atFault, other, fee) => { const d = this.driverOf(rig); if (d) { d.onCrashed(inc, atFault, other, fee); this.onCollision?.(d, atFault); } this.touched(rig, 'crash', atFault, other); },
      playerReleased: (rig, inc) => this.driverOf(rig)?.onReleased(inc),
      bump: (rig, fee, atFault, other, saved) => { const d = this.driverOf(rig); if (d) { d.onBump(fee, atFault, saved); this.onCollision?.(d, atFault); } this.touched(rig, 'bump', atFault, other); },
    });
    this.computeCosts();
    // the road mechanics of patrol manoeuvres (#61); who may ask is the authority's to decide
    this.patrolMoves = new PatrolRules(this);
    // a car against the traffic that meets a ship head on: both are stopped, and the officer hears of it
    this.traffic.onHeadOn = (rig, other) => { this.driverOf(rig)?.onBump(0, true, false); this.touched(rig, 'bump', true, other); };
  }

  /** shared worlds only (#72): a patrol car on duty has bumped or crashed into something */
  onContact: ((d: Driver, what: 'bump' | 'crash', atFault: boolean, ship: number) => void) | null = null;
  private touched(rig: Veh, what: 'bump' | 'crash', atFault: boolean, other: Veh | null) {
    const d = this.driverOf(rig);
    if (d?.duty) this.onContact?.(d, what, atFault, other?.id ?? 0);
  }

  /** the driver whose rig this is */
  driverOf(v: Veh | undefined | null): Driver | undefined { return v ? this.drivers.find((d) => d.veh === v) : undefined; }

  /** a driver with a rig docked at station `at`, waiting at its first departure gate */
  addDriver(id: string, st: DriverState, at: Station): Driver {
    const seg = at.dep[0];
    const veh = this.traffic.add('player', seg, 140, seg.lanes - 1, 0);
    veh.v = 0;
    const d = new Driver(id, this, veh, st);
    veh.ctl = d;
    this.drivers.push(d);
    this.traffic.players.push(veh);
    this.traffic.views[this.drivers.length - 1] = d.view;
    d.station = at;
    d.pstate = 'docked';
    d.refreshRig();
    d.drain(); // nothing has happened yet
    return d;
  }
  /**
   * Swaps a driver's vehicle in place (#60): the department's patrol car for a shift, or their truck back. It stays the
   * same ship on the road (one vehicle per driver, the same id), with the patrol car's size and handling.
   */
  issueVehicle(d: Driver, kind: 'patrol' | 'truck') {
    this.dress(d.veh, kind);
    d.refreshRig();
  }
  /** a driver's ship drawn and sized as their truck or as a patrol car (also another driver's, seen from a client) */
  dress(v: Veh, kind: 'patrol' | 'truck') {
    v.livery = kind;
    const dims = kind === 'patrol' ? PATROL : TRUCK;
    v.cab = dims.cab; v.w = dims.w;
    v.setTrailers(v.trailers);
  }
  /** puts a driver's rig at the Police HQ desk, standing (an officer rejoining on duty after a restart) */
  parkAtHQ(d: Driver, hq: PoliceHQ) {
    const v = d.veh;
    v.seg = hq.loop; v.s = hq.stopS; v.lane = 0; v.lat = hq.loop.laneLat(0); v.v = 0; v.pend = null; v.state = 'drive';
    v.resetTrail(); v.prevSeg = hq.loop; v.prevS = hq.stopS; v.enterS = hq.stopS;
    d.station = null; d.hqDone = false;
    d.st.mode = 'drive'; d.st.braking = false; d.st.speedSet = 0;
    d.pstate = 'hq';
    d.emit({ kind: 'hqDesk', hq });
  }
  /** fill the roads with traffic around the drivers (once, after they are added) */
  populate() { this.traffic.populate(); }

  /** take a driver's rig off the road where it stands, keeping everything about it (#49) */
  holdDriver(d: Driver) {
    if (d.held) return;
    const v = d.veh, tr = this.traffic;
    d.held = true;
    // a rig off the road shows nothing: a patrol car's lights and siren go off (#61)
    v.v = 0; v.pend = null; v.beacons = false; v.siren = false;
    tr.vs = tr.vs.filter((x) => x !== v);
    tr.players = tr.players.filter((x) => x !== v);
    v.seg.veh = v.seg.veh.filter((x) => x !== v);
  }

  /** put a held rig back on the road at its place, standing still */
  releaseDriver(d: Driver) {
    if (!d.held) return;
    const v = d.veh, tr = this.traffic;
    d.held = false;
    v.v = 0;
    v.resetTrail();
    tr.vs.push(v);
    tr.players.push(v);
    v.seg.veh.push(v);
  }

  /** advance the world by dt seconds */
  step(dt: number) {
    for (const d of this.drivers) {
      if (d.held) continue;
      for (const q of d.pending) q.t -= dt;
      const due = d.pending.filter((q) => q.t <= 0);
      if (due.length) { d.pending = d.pending.filter((q) => q.t > 0); for (const q of due) q.fn(); }
    }
    this.clk += dt;
    for (const d of this.drivers) if (d.followView) { d.view.x = d.veh.x; d.view.y = d.veh.y; }
    const prev = this.drivers.map((d) => ({ s: d.veh.s, seg: d.veh.seg }));
    this.traffic.update(dt);
    // a held rig's contract runs on in world time, as one on the road does (ADR 0002)
    for (const d of this.drivers) if (d.st.job && (d.held || (d.st.mode === 'drive' && d.veh.state !== 'crashed'))) d.st.job.elapsed += dt;
    for (const lb of this.net.laybys) if (lb.refillT > 0) { lb.refillT -= dt; if (lb.refillT <= 0) { lb.waiting = 1 + this.rng.int(3); this.events.push({ kind: 'paxChanged', layby: lb }); } }
    this.inc.update(dt, this.drivers.some((d) => !d.held && d.st.mode === 'drive' && d.pstate !== 'docked'));
    this.drivers.forEach((d, i) => { if (!d.held) d.logic(dt, prev[i].s, prev[i].seg); });
  }

  private computeCosts() {
    for (const a of this.net.stations) for (const b of this.net.stations) {
      if (a === b) continue;
      let best = { time: Infinity, distance: Infinity };
      for (const seg of a.dep) { const r = this.net.route(seg, 100, this.net.stationGoals(b)); if (r && r.cost < best.time) best = { time: r.cost, distance: r.distance }; }
      this.legalRoutes[a.id + '>' + b.id] = best;
    }
  }
}

export type { RandomSource };
