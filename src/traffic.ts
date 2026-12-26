import { Network, Seg, Trans, Goal, Aux, Services, Stop, LW, TAPER } from './network';
import { clamp } from './geom';
import { PARKING, berth, straightIn } from './parking';
import { SPEEDS } from './sim/rules';
import { unseeded, type RandomSource } from './sim/rng';

/** Traffic tuning. Density scales both the initial fill and the ongoing spawn rate (1 = the original quiet highways). */
export const TRAFFIC_CFG = {
  density: 2.0,
  /** share of motorway spawns that are trucks (rig / tanker / long / road train) */
  truckShare: 0.5,
  /** same, on the designated haulage roads */
  truckShareTrucky: 0.72,
  /**
   * Ships kept alive per kilometre of running lane in the drivers' neighbourhoods, by road class (#53). The main lever
   * for how busy a road looks: a ten-lane super-spaceway holds twice the ships of a five-lane motorway at the same
   * class density. Through traffic never counts the emergency lane or the shoulder.
   */
  laneDensity: { spaceway: 1.15, motorway: 1.6, trucky: 1.1, avenue: 2.0 } as Record<RoadClass, number>,
  /** how far beyond a driver's view radius its neighbourhood is kept populated */
  interestMargin: 1900,
  /** the most locals one neighbourhood may hold however much road runs through it (bounds the work near an interchange) */
  regionMax: 220,
  /** multiplier on the class density around stations and the central interchange / on open stretches between them */
  hubBoost: 1.35,
  quietFactor: 0.7,
  /** chance that a freshly spawned truck brings a convoy of 2-3 more behind it */
  convoyChance: 0.22,
  /** Hard ordinary-NPC budget; the player and explicit incident responders use add() outside this pool. */
  maxVehicles: 500,
  maxLocals: 560,
  initialLocals: 300,
  maxPolice: 12,
};
/**
 * What a stretch of road is, for how busy it should be (#53): a super-spaceway carriageway (eight running lanes or
 * more), an ordinary motorway, a designated haulage road, or a colony avenue. Slip roads and services count as
 * motorway but are never populated.
 */
export type RoadClass = 'spaceway' | 'motorway' | 'trucky' | 'avenue';
/** running lanes from which a carriageway counts as a super-spaceway */
export const SPACEWAY_CLASS_LANES = 8;
export function roadClass(seg: Seg): RoadClass {
  if (seg.kind === 'avenue') return 'avenue';
  if (seg.kind === 'motorway' && seg.lanes >= SPACEWAY_CLASS_LANES) return 'spaceway';
  return seg.trucky ? 'trucky' : 'motorway';
}
/**
 * Why a ship keeps its identity however far from every driver it is (#53): part of an incident (a casualty or crew),
 * the subject of a patrol case, carrying freight somebody is waiting for, the subject of a mission, or a named AI patrol
 * unit (#62). A durable ship
 * is never recycled for being out of view; it leaves the world only by arriving where it was going. Freight and
 * missions are future systems: these are the hooks, nothing here creates them.
 */
export type Durable = 'incident' | 'case' | 'freight' | 'mission' | 'patrol';
/** vehicles in a lane that is about to be dropped start merging this far before the section ends */
export const MERGE_ZONE = 2200;
/** seconds of travel AI traffic allows itself per lane change on the way to a planned exit: the change, its wait for a gap and the lateral move (#52) */
export const EXIT_LANE_TIME = 3;

/**
 * How AI traffic clears the way for a patrol car showing its emergency lights (#61). A ship ahead of the car in its
 * lane, within `range` plus `lead` seconds of the car's speed (`sirenRange` with the siren on, which carries further),
 * signals and moves to the lane beside it where there is room, and holds its lane and speed where it is boxed in. It
 * goes back to ordinary driving once the car is past or its lights are off. Nothing moves into the car's lane ahead of
 * it meanwhile. Through traffic never takes a reserved strip to do it.
 */
export const YIELD = { range: 420, sirenRange: 760, lead: 1.4, alongside: 60 };
/** a lane position beyond the emergency lane on the median side: the ship is physically on the opposite carriageway (#61) */
export const isAcross = (v: { lane: number; seg: Seg }) => v.lane < -1.5 && v.seg.kind === 'motorway';
/** where a ship indexed on one carriageway physically is on the opposite one: that section, and its position there */
export interface Across { seg: Seg; s: number; lat: number }
/** how far short of a section end or a junction a car travelling against the traffic stops */
export const CONTRA_HOLD = 60;

export type VType = 'mite' | 'van' | 'rig' | 'long' | 'train' | 'police' | 'player' | 'pod' | 'sport' | 'taxi' | 'bus' | 'tanker' | 'tow' | 'shuttle';

const SPEC: Record<VType, { cab: number; w: number; trailers: number[]; vmin: number; vmax: number; a: number; T: number }> = {
  mite: { cab: 24, w: 13, trailers: [], vmin: 300, vmax: 375, a: 125, T: 0.75 },
  pod: { cab: 14, w: 9, trailers: [], vmin: 380, vmax: 470, a: 190, T: 0.55 },
  sport: { cab: 22, w: 12, trailers: [], vmin: 370, vmax: 450, a: 170, T: 0.6 },
  taxi: { cab: 24, w: 13, trailers: [], vmin: 290, vmax: 360, a: 120, T: 0.75 },
  van: { cab: 34, w: 15, trailers: [], vmin: 250, vmax: 320, a: 95, T: 0.85 },
  bus: { cab: 70, w: 17, trailers: [], vmin: 200, vmax: 255, a: 45, T: 1.0 },
  shuttle: { cab: 44, w: 16, trailers: [], vmin: 235, vmax: 300, a: 75, T: 0.9 },
  rig: { cab: 22, w: 17, trailers: [46], vmin: 205, vmax: 285, a: 70, T: 0.95 },
  tanker: { cab: 22, w: 17, trailers: [58], vmin: 200, vmax: 265, a: 60, T: 1.0 },
  long: { cab: 24, w: 18, trailers: [66], vmin: 190, vmax: 270, a: 58, T: 1.0 },
  train: { cab: 24, w: 18, trailers: [46, 46], vmin: 185, vmax: 250, a: 50, T: 1.0 },
  police: { cab: 28, w: 14, trailers: [], vmin: 335, vmax: 375, a: 135, T: 0.75 },
  tow: { cab: 30, w: 17, trailers: [], vmin: 250, vmax: 330, a: 90, T: 0.9 },
  player: { cab: 26, w: 17, trailers: [], vmin: 0, vmax: 0, a: 90, T: 0.85 },
};
/** how far over the posted limit each kind of ship is happy to cruise */
const FAST: Partial<Record<VType, number>> = { mite: 1.06, police: 1.06, taxi: 1.08, sport: 1.3, pod: 1.38 };
export const HITCH = 4;
/** how far short of a point ahead a ship comes to rest: the gap it keeps to anything it stops for */
export const STANDOFF = 10;
const TR = 160, TSTEP = 3;

export class Veh {
  static NID = 1;
  id = Veh.NID++;
  /** which of the four far-vehicle update turns this ship takes: numbered per Traffic, so two worlds in one process step alike */
  lod = 0;
  cab: number; w: number; trailers: number[] = []; totLen = 0;
  vDes: number; aMax: number; bComf = 150; maxBrake = 380; T: number;
  latT: number | null = null;
  route: Trans[] = []; goal: Goal | null = null; dest: string | null = null; svcTarget: Services | null = null;
  pend: number | null = null; pendT = 0; pendWait = 0; pendMand = false; sig = 0; lcCool = 0;
  acc = 0; braking = false; leadGap = Infinity; leadV = 0;
  x = 0; y = 0; h = 0; latVel = 0;
  trail = new Float32Array(TR * 2); tHead = 0; tN = 0;
  state: 'drive' | 'park' | 'parked' | 'leave' | 'fuel' | 'held' | 'broken' | 'crashed' | 'stopped' = 'drive';
  svc: Services | null = null; pump = -1; pumpDone = false; wait = 0;
  wantLayby: Aux | null = null; laybyChecked: Aux | null = null; slot = -1;
  alpha = 0; dead = false; age = 0; local = false; variant = 0;
  isPlayer: boolean; lights = false; gfx: any = null; decideT = 0;
  hazard = false; siren = false; smoke = false; crashAng = 0; goShoulder = false; stopAt: number | null = null;
  /** what a driver's ship looks like: their truck, or the patrol car issued for a police shift (#60) */
  livery: 'truck' | 'patrol' = 'truck';
  /** a patrol car's emergency lights (#61), switched by its officer and seen by everyone; `siren` is its siren */
  beacons = false;
  /**
   * clearing the way for a patrol car behind it (#61): `move` while signalling into the lane beside it, `hold` while
   * boxed in; null in ordinary driving
   */
  yielding: 'move' | 'hold' | null = null;
  /** set while `isAcross`: where the ship physically is on the opposite carriageway (#61 contraflow), kept by the traffic */
  across: Across | null = null;
  ignoreBlock = false; emergency = false; reckless = false; squeeze = false; lastLC = -99; stopT = 0; giveUp = 0; resp: unknown = null; partner: Veh | null = null;
  /** Explicitly dispatched incident crew stay outside the ordinary population budget, even after release. */
  incidentResponder = false;
  /** pinned by name: kept alive out of view until it arrives (see `Durable`); incidents and patrol cases are implied without it */
  durable: Durable | null = null;
  /**
   * a place on the road this ship drives to instead of a station (#62: an AI patrol unit on its way to a call); it is
   * routed there like any other ship and drives on past it unless whoever set it stops it
   */
  target: Goal | null = null;
  /** how far over the posted limit this ship may go, as a multiple of it: a patrol unit answering a call (#62) */
  haste = 1;
  /** dock gate currently holding this ship, and the one it was last waved through */
  gate: Gate | null = null; gateDone: Gate | null = null;
  /** the segment this ship was on before its current one, where it left it and where it joined this one: the trailers may still be back there */
  prevSeg: Seg | null = null; prevS = 0; enterS = 0;
  /** far from the camera: planned and moved only every fourth step, with four times the step */
  far = false;
  /** Stagger graph searches rather than recomputing a route on every simulation step. */
  routeRefresh = 10;
  /** a driver's rig: the rules it drives by (the traffic's single `ctl` when null, as in solo) */
  ctl: PlayerCtl | null = null;
  /** seconds before this rig's next touch with another ship counts again */
  bumpCool = 0;
  /**
   * Placed from the authority's snapshots on a multiplayer client (#48): the traffic never plans, moves, steers or
   * recycles it, but every other ship sees it (leader, safe, laneFree), so the predicted rig queues behind it.
   */
  ghost = false;
  constructor(public type: VType, public seg: Seg, public s: number, public lane: number, public v: number, rng: RandomSource = unseeded) {
    const sp = SPEC[type];
    this.cab = sp.cab; this.w = sp.w; this.aMax = sp.a; this.T = sp.T;
    // drawn in the order the field initialisers once drew them, so a seeded run matches the old sequence
    this.variant = rng.int(6); this.decideT = rng.next() * 0.6; this.routeRefresh = rng.rand(8, 14);
    this.vDes = rng.rand(sp.vmin, sp.vmax);
    this.isPlayer = type === 'player';
    this.setTrailers(sp.trailers);
    this.lat = seg.laneLat(lane);
    this.resetTrail();
  }
  lat: number;
  /** distance driven */
  odo = 0;
  /**
   * The nose's way across the road that the body has still to follow (#126): pairs of odometer and lateral position,
   * oldest first; empty when the whole ship stands in line behind its nose. Kept only for moves on to and off a
   * lay-by or the shoulder (src/parking.ts).
   */
  swing: number[] = [];
  /** where a lay-by berth is turned into: the start of the bay, or past the ship parked before it */
  parkFrom = 0;
  /** the lateral position of the body `d` behind the nose */
  latAt(d: number): number {
    const w = this.swing, n = w.length;
    if (!n) return this.lat;
    const x = this.odo - d;
    if (x >= w[n - 2]) return this.lat;
    if (x <= w[0]) return w[1];
    let i = n - 4;
    while (i > 0 && w[i] > x) i -= 2;
    const span = w[i + 2] - w[i];
    return span > 1e-6 ? w[i + 1] + ((w[i + 3] - w[i + 1]) * (x - w[i])) / span : w[i + 3];
  }
  /** how far the ship has still to roll before its tail has followed its nose across; 0 when it stands in line */
  swingLeft(): number { const w = this.swing; return w.length ? Math.max(0, w[w.length - 2] + this.totLen - this.odo) : 0; }
  /** the least and greatest lateral position of the body, nose to tail */
  bodyLat(): [number, number] {
    let a = this.lat, b = this.lat;
    const w = this.swing;
    for (let i = 1; i < w.length; i += 2) { if (w[i] < a) a = w[i]; if (w[i] > b) b = w[i]; }
    return [a, b];
  }
  setTrailers(list: number[]) {
    this.trailers = list.slice();
    this.totLen = this.cab + list.reduce((a, t) => a + t + HITCH, 0);
  }
  targetLat(): number { return this.seg.freeLat && this.latT !== null ? this.latT : this.seg.laneLat(this.lane); }
  pose() { return this.seg.path.at(this.s, this.lat); }
  resetTrail() {
    this.swing.length = 0;
    const p = this.pose();
    this.x = p.x; this.y = p.y; this.h = p.h;
    // back() walks the ring downwards from tHead, so the point i steps behind the nose goes at tHead - i. Filled the other
    // way round, the first lookups after a reset hit the far end of the ring and drew the cab and trailers hundreds of
    // units behind the ship until it had driven far enough to overwrite them.
    this.tHead = TR - 1; this.tN = TR;
    for (let i = 0; i < TR; i++) { const k = this.tHead - i; this.trail[k * 2] = p.x - Math.cos(p.h) * i * TSTEP; this.trail[k * 2 + 1] = p.y - Math.sin(p.h) * i * TSTEP; }
  }
  pushTrail() {
    const hx = this.trail[this.tHead * 2], hy = this.trail[this.tHead * 2 + 1];
    const d = Math.hypot(this.x - hx, this.y - hy);
    if (d >= TSTEP) {
      this.tHead = (this.tHead + 1) % TR;
      this.trail[this.tHead * 2] = this.x; this.trail[this.tHead * 2 + 1] = this.y;
    }
  }
  /**
   * Point at distance d behind the front along the travelled trail. Walks the real distances between the stored points:
   * they are pushed once the ship has moved at least TSTEP, so at speed they sit further apart than that, and treating
   * the spacing as exact put the cab and trailers too far back on every frame that had not just pushed a point. Those
   * frames alternated with ones that had, and the rig flickered between two positions.
   */
  back(d: number): { x: number; y: number } {
    let px = this.x, py = this.y, rem = d, i = this.tHead;
    for (let n = 0; n < TR; n++) {
      const qx = this.trail[i * 2], qy = this.trail[i * 2 + 1];
      const L = Math.hypot(qx - px, qy - py);
      if (L > 1e-6 && rem <= L) { const f = rem / L; return { x: px + (qx - px) * f, y: py + (qy - py) * f }; }
      rem -= L; px = qx; py = qy; i = (i - 1 + TR) % TR;
    }
    // past the end of the trail (only right after a reset, when it is a straight line anyway): extend along the heading
    return { x: px - Math.cos(this.h) * rem, y: py - Math.sin(this.h) * rem };
  }
}

export interface PlayerCtl {
  desired(v: Veh): number;
  extraGap(v: Veh): number;
  obeySignal(v: Veh, st: Stop, state: 'G' | 'A' | 'R'): boolean;
  brakeMin(v: Veh): number | null;
  onTrans(v: Veh, t: Trans): void;
  onBlocked(kind?: 'busy' | 'nolane', dir?: number): void;
  onRouteNeeded(v: Veh): void;
  /** the rig's bumper upgrade level (0-3): what a hit does to it and costs; standard bumpers when absent */
  bumper?(): number;
}

/** where traffic is kept alive around a driver */
export interface View { x: number; y: number; r: number }
/** one neighbourhood kept populated: a driver's view, or the views of drivers near each other merged into one (#53) */
export interface Region { x: number; y: number; r: number; views: View[] }
/** a section's share of a neighbourhood's population: the stretch inside it, what it should hold and what it holds */
export interface SegShare { seg: Seg; lo: number; hi: number; want: number; have: number }
export interface RegionPlan { want: number; have: number; segs: SegShare[] }

interface Zone { x: number; y: number; r: number; w: number }
/**
 * A dock gate on a station approach or exit. NPCs stop at `s` and are waved through one at a time; most of the time the
 * gate keeps up with traffic, but every minute or two it has a busy spell and a queue builds up behind it.
 */
export interface Gate { seg: Seg; s: number; t: number; busy: number; calm: number; held: number }

/** on the outer shoulder for its own reasons (pulling over, or a responder), not to visit a lay-by */
const onShoulderStrip = (v: Veh) => (v.goShoulder || v.emergency) && v.state !== 'park' && v.state !== 'parked';

export class Traffic {
  vs: Veh[] = [];
  /** the drivers' rigs, one per driver; `player` is the first (the only one in solo) */
  players: Veh[] = [];
  get player(): Veh { return this.players[0]; }
  set player(v: Veh) { this.players = [v]; }
  leaving = new Map<Services, Veh | null>();
  spawnT: number[] = [];
  localT = 0;
  zones: Zone[] = [];
  gates: Gate[] = [];
  /** extra departures still owed by a convoy leaving a dock, per spawn segment */
  burst: number[] = [];
  /** where traffic is kept alive, one view per driver; `view` is the first (the only one in solo) */
  views: View[] = [{ x: 0, y: 0, r: 1500 }];
  get view(): View { return this.views[0]; }
  set view(w: View) { this.views[0] = w; }
  /** the view nearest (x, y), measured from its edge */
  nearestView(x: number, y: number): View {
    let best = this.views[0], bd = Infinity;
    for (const w of this.views) { const d = Math.hypot(x - w.x, y - w.y) - w.r; if (d < bd) { bd = d; best = w; } }
    return best;
  }
  /**
   * The neighbourhoods kept populated (#53): one per driver, except that drivers whose neighbourhoods overlap share
   * one, so two rigs in sight of each other see one population at the roads' density rather than two fills on top of
   * each other. A merged neighbourhood is the smallest circle holding both.
   */
  regions(): Region[] {
    const out: Region[] = this.views.map((w) => ({ x: w.x, y: w.y, r: w.r, views: [w] }));
    const m = TRAFFIC_CFG.interestMargin;
    for (let merged = true; merged;) {
      merged = false;
      for (let i = 0; i < out.length && !merged; i++) for (let j = i + 1; j < out.length; j++) {
        const a = out[i], b = out[j], d = Math.hypot(a.x - b.x, a.y - b.y);
        if (d > a.r + b.r + 2 * m) continue;
        let x = a.x, y = a.y, r = Math.max(a.r, b.r);
        if (d + Math.min(a.r, b.r) > r) {
          r = (d + a.r + b.r) / 2;
          const t = (r - a.r) / d;
          x = a.x + (b.x - a.x) * t; y = a.y + (b.y - a.y) * t;
        } else if (b.r > a.r) { x = b.x; y = b.y; }
        out.splice(j, 1); out.splice(i, 1, { x, y, r, views: [...a.views, ...b.views] });
        merged = true;
        break;
      }
    }
    return out;
  }
  /** why `v` keeps its identity out of view (see `Durable`), or null for ordinary traffic that may be recycled */
  durableOf(v: Veh): Durable | null {
    if (v.durable) return v.durable;
    if (v.resp || v.incidentResponder || v.state === 'broken' || v.state === 'crashed' || v.state === 'held') return 'incident';
    if (v.partner || v.state === 'stopped') return 'case';
    return null;
  }
  /** keep `v` alive wherever it goes until it arrives: the hook for freight, dispatch and missions (#53) */
  pin(v: Veh, why: Durable) { v.durable = why; }
  unpin(v: Veh) { v.durable = null; }
  /**
   * whether police ships are drawn at random with the rest of the traffic. A world with a patrol roster (#62,
   * src/patrols.ts) turns this off: every police ship on its roads is then a named unit or an incident's crew
   */
  ambientPolice = true;
  onAdd: (v: Veh) => void = () => {};
  onRemove: (v: Veh) => void = () => {};
  onCollide: (a: Veh, b: Veh, rv: number) => void = () => {};
  /** a driver's car travelling against the traffic on a reserved strip has met a ship head on (#61): both have been stopped */
  onHeadOn: (p: Veh, o: Veh, rv: number) => void = () => {};
  /** the drivers' cars physically on the opposite carriageway this step (`Veh.across`) */
  acrossList: Veh[] = [];
  private oppositeOf = new Map<Seg, Seg[]>();
  clock = 0;
  /** the first rig's bump cooldown (each rig has its own; solo callers read it here) */
  get bumpCool(): number { return this.players[0]?.bumpCool ?? 0; }
  set bumpCool(t: number) { if (this.players[0]) this.players[0].bumpCool = t; }
  /** update counter, for the far-traffic round robin */
  frame = 0;
  /** ships ever added to this world, for the LOD slots */
  added = 0;
  /** filling the roads before anyone looks: ships may appear in view, convoys included */
  private seeding = false;
  /** police on the road (kept as a counter: filtering every ship on each spawn was a hot spot) */
  policeN = 0;
  localSegs: Seg[];
  constructor(public net: Network, public ctl: PlayerCtl | null = null, public rng: RandomSource = unseeded) {
    this.spawnT = net.spawnSegs.map(() => this.rng.next() * 3);
    this.burst = net.spawnSegs.map(() => 0);
    this.localSegs = net.segs.filter((s) => s.kind === 'motorway');
    this.zones.push({ x: 0, y: 0, r: 5200, w: 3 });
    for (const st of net.stations) this.zones.push({ x: st.x, y: st.y, r: 6000, w: st.id === 'terra' || st.id === 'kestrel' ? 3 : 2 });
  }

  /** the rules a driver's rig drives by */
  private ctlOf(v: Veh): PlayerCtl {
    const c = v.ctl ?? this.ctl;
    if (!c) throw new Error('a rig with no controller');
    return c;
  }

  // ---------- spawning ----------
  /** Explicit player / incident insertion. Ambient traffic must use the budgeted, safe spawnNPC path. */
  add(type: VType, seg: Seg, s: number, lane: number, v?: number): Veh {
    const veh = new Veh(type, seg, s, lane, 0, this.rng);
    veh.v = v ?? Math.min(veh.vDes, SPEEDS[seg.limitAt(s)]) * 0.9;
    veh.resetTrail();
    return this.register(veh);
  }
  private register(veh: Veh): Veh {
    veh.lod = this.added++ & 3;
    this.vs.push(veh);
    veh.seg.veh.push(veh);
    if (veh.type === 'police') this.policeN++;
    this.onAdd(veh);
    return veh;
  }
  private randType(seg: Seg, hub = false): VType {
    const r = this.rng.next();
    if (seg.kind === 'avenue') return r < 0.23 ? 'mite' : r < 0.40 ? 'taxi' : r < 0.52 ? 'pod' : r < 0.65 ? 'van' : r < 0.83 ? 'shuttle' : r < 0.95 ? 'bus' : 'tow';
    if (r < 0.025 && this.ambientPolice && this.policeN < TRAFFIC_CFG.maxPolice) return 'police';
    if (r < 0.08) return 'tow';
    // Passenger services have a real presence at hubs; industrial corridors remain predominantly freight.
    const passengerEnd = seg.trucky ? 0.17 : hub ? 0.30 : 0.21;
    if (r < passengerEnd) return r < 0.08 + (passengerEnd - 0.08) * 0.65 ? 'shuttle' : 'bus';
    const q = this.rng.next();
    if (r < passengerEnd + (seg.trucky ? TRAFFIC_CFG.truckShareTrucky : TRAFFIC_CFG.truckShare)) {
      return q < 0.31 ? 'rig' : q < 0.49 ? 'tanker' : q < 0.74 ? 'long' : 'train';
    }
    return q < 0.27 ? 'mite' : q < 0.47 ? 'pod' : q < 0.61 ? 'sport' : q < 0.78 ? 'taxi' : 'van';
  }
  /** lane `lane` of seg no longer exists (or does not yet exist) at s: the outer lanes of a drop / gain taper */
  deadLane(seg: Seg, lane: number, s: number): boolean {
    if (lane < 0 || lane >= seg.lanes) return false;
    if (seg.drop && lane >= seg.lanes - seg.drop && s > seg.len - TAPER) return true;
    if (seg.gain && lane >= seg.lanes - seg.gain && s < TAPER) return true;
    return false;
  }
  /** lane `lane` is being dropped ahead and traffic in it should be merging left */
  dropping(seg: Seg, lane: number, s: number): boolean {
    return seg.drop > 0 && lane >= seg.lanes - seg.drop && lane < seg.lanes && s > seg.len - MERGE_ZONE;
  }
  laneFree(seg: Seg, s: number, lane: number, len: number, behind = 120, ahead = 160): boolean {
    const lt = seg.laneLat(lane);
    const occupied = (section: Seg, at: number, lat: number) => section.veh.some((o: Veh) => {
      if (o.dead) return false;
      const [lo, hi] = this.spanOf(o, true);
      if (lo > lat + section.laneW * 0.4 || hi < lat - section.laneW * 0.4) return false;
      return o.s > at - len - behind && o.s - o.totLen < at + ahead;
    });
    if (occupied(seg, s, lt)) return false;
    const next = seg.endT;
    if (next?.type === 'end' && occupied(next.to, next.toS + s - next.fromS, lt + next.latShift)) return false;
    const prev = seg.prev?.endT;
    if (prev?.to === seg && occupied(prev.from, prev.fromS + s - prev.toS, lt - prev.latShift)) return false;
    return true;
  }
  private inAux(seg: Seg, s: number): boolean {
    for (const a of seg.aux) if (s > a.s0 - 500 && s < a.s1 + 200) return true;
    for (const st of seg.stops) if (Math.abs(st.s - s) < 300) return true;
    return false;
  }
  /**
   * Where a neighbourhood spawn may go (#53): not at a signal, and not where a merge lane feeds the edge lane. A running
   * lane beside an exit lane is fine (the ten-lane trunk is lined with them around the stack); a ship put there whose
   * route needs that very exit is refused by `spawnNPC` instead.
   */
  private spawnable(seg: Seg, s: number): boolean {
    for (const a of seg.aux) if (a.type === 'merge' && s > a.s0 - 100 && s < a.s1 + 300) return false;
    for (const st of seg.stops) if (Math.abs(st.s - s) < 300) return false;
    return true;
  }
  /** traffic hot spots: stations and the central interchange */
  busyAt(x: number, y: number): number {
    return this.zones.some((z) => Math.hypot(x - z.x, y - z.y) < z.r * 0.6) ? TRAFFIC_CFG.hubBoost : TRAFFIC_CFG.quietFactor;
  }
  private spawnRoom(local: boolean): boolean {
    // All ordinary spawn paths (initial fill, docks, locals and convoy followers) share this budget.
    let count = 0, locals = 0;
    for (const v of this.vs) if (!v.dead && !v.isPlayer && !v.incidentResponder) { count++; if (v.local) locals++; }
    if (count >= TRAFFIC_CFG.maxVehicles || (local && locals >= TRAFFIC_CFG.maxLocals)) return false;
    // Background departures cannot consume the camera-local pool, even after a long session.
    const reserve = Math.min(TRAFFIC_CFG.maxLocals, TRAFFIC_CFG.regionMax * this.views.length, Math.floor(TRAFFIC_CFG.maxVehicles * (this.views.length > 1 ? 0.8 : 0.45)));
    return local || count - locals < TRAFFIC_CFG.maxVehicles - reserve;
  }
  spawnNPC(seg: Seg, s: number, local: boolean, forceLane?: number, forceType?: VType, tight = false, speed?: number): Veh | null {
    if (!this.spawnRoom(local)) return null;
    const q = seg.path.at(s);
    const type = forceType ?? this.randType(seg, this.busyAt(q.x, q.y) > 1);
    const n = seg.lanes;
    let lane = Math.floor(this.rng.next() * n);
    const heavy = type === 'rig' || type === 'long' || type === 'train' || type === 'tanker' || type === 'bus' || type === 'shuttle';
    if (heavy && n > 1 && lane < n - 2) lane = n - 1 - Math.floor(this.rng.next() * Math.min(2, n - 1));
    if ((type === 'pod' || type === 'sport') && n > 2) lane = Math.floor(Math.pow(this.rng.next(), 1.8) * n);
    if (forceLane !== undefined) lane = forceLane;
    else if (this.dropping(seg, lane, s) || this.deadLane(seg, lane, s)) lane = Math.max(0, n - 1 - Math.max(seg.drop, seg.gain));
    const len = SPEC[type].cab + SPEC[type].trailers.reduce((a, t) => a + t + HITCH, 0);
    if (!Number.isFinite(s) || s < 0 || s > seg.len || !Number.isInteger(lane)) return null;
    const available = (candidate: number) => {
      if (candidate < 0 || candidate >= n) {
        if ((candidate !== -1 && candidate !== n) || !seg.auxAt(s, candidate < 0 ? -1 : 1)) return false;
      } else if (this.dropping(seg, candidate, s) || this.deadLane(seg, candidate, s) || this.deadLane(seg, candidate, s - len)) return false;
      if (seg.blocksAhead(s, MERGE_ZONE).some(b => b.lane === candidate && b.s1 > s - len - 120 && b.s0 < s + Math.max(160, b.warn ?? 0))) return false;
      return this.laneFree(seg, s, candidate, len, tight ? 12 : 120, tight ? 12 : 160);
    };
    if (!available(lane)) {
      if (forceLane !== undefined) return null;
      const other = Array.from({ length: n - 1 }, (_, i) => (lane + i + 1) % n).find(available);
      if (other === undefined) return null;
      lane = other;
    }
    const v = new Veh(type, seg, s, lane, 0, this.rng);
    v.v = speed ?? Math.min(v.vDes, SPEEDS[seg.limitAt(s)]) * 0.9;
    v.local = local;
    // a ship leaving a hangar is hidden by the hangar floor until it reaches the door, so it needs no fade-in: with one
    // it was still see-through a hundred units outside, right behind a rig that had just undocked
    if (seg.depStation) v.age = 0.8;
    v.reckless = type === 'pod' || type === 'sport' ? this.rng.next() < 0.5 : this.rng.next() < 0.03;
    if (seg.kind !== 'avenue') {
      const options = this.net.stations.filter((st) => st !== seg.depStation);
      if (!options.length) return null;
      v.dest = this.rng.pick(options).id;
      this.reroute(v);
      if (!v.goal) return null;
      // a neighbourhood spawn beside a slip road it would have to take at once could never reach it from a running lane
      const first = v.route[0];
      if (local && first && first.type === 'exit' && first.from === seg && first.fromS - s < 2500) return null;
      if (!local && type !== 'police' && this.rng.next() < (type === 'mite' ? 0.12 : 0.3)) this.pickServices(v);
      if (!v.goal) return null;
    }
    this.register(v);
    const truck = type === 'rig' || type === 'long' || type === 'tanker' || type === 'train';
    if (truck && forceType === undefined && seg.kind === 'motorway' && this.rng.next() < TRAFFIC_CFG.convoyChance) this.convoy(v);
    return v;
  }
  /** a few more trucks of the same outfit close behind (or ahead, at a gate), cruising at the leader's speed */
  private convoy(lead: Veh) {
    const seg = lead.seg, k = 1 + Math.floor(this.rng.next() * 2) + (this.rng.next() < 0.3 ? 1 : 0);
    const spacing = lead.totLen + 46;
    const ahead = lead.s - spacing * k < 250;
    for (let i = 1; i <= k; i++) {
      const s = lead.s + (ahead ? spacing * i : -spacing * i);
      if (s < 40 || s > seg.len - 300 || this.inAux(seg, s)) break;
      if (lead.local && !this.seeding) { const p = seg.path.at(s); if (this.views.some((w) => Math.hypot(p.x - w.x, p.y - w.y) < w.r + 250)) break; }
      const f = this.spawnNPC(seg, s, lead.local, lead.lane, lead.type, true);
      if (!f) break;
      f.variant = lead.variant; f.vDes = lead.vDes * this.rng.rand(0.985, 1.0); f.dest = lead.dest; f.svcTarget = null; f.reckless = false; f.T = 0.5;
      this.reroute(f);
      f.v = lead.v;
    }
  }
  private pickServices(v: Veh) {
    const segs = new Set<Seg>([v.seg, ...v.route.map((t) => t.to)]);
    const opts = this.net.services.filter((sv) => segs.has(sv.host) && (sv.host !== v.seg || sv.exit.fromS > v.s + 1500));
    if (!opts.length) return;
    v.svcTarget = this.rng.pick(opts);
    this.reroute(v);
  }
  goalsFor(v: Veh): Goal[] {
    if (v.target) return [v.target];
    if (v.svcTarget) return [{ seg: v.svcTarget.seg, s: v.svcTarget.pumpS }];
    if (!v.dest) return [];
    return this.net.stationGoals(this.net.byId[v.dest]);
  }
  reroute(v: Veh) {
    if (v.isPlayer) { this.ctlOf(v).onRouteNeeded(v); return; }
    const goals = this.goalsFor(v);
    if (!goals.length) { v.route = []; v.goal = null; return; }
    const side = v.lane >= v.seg.lanes ? 1 : v.lane < 0 ? -1 : 0;
    const r = this.net.route(v.seg, v.s, goals, side, true);
    v.routeRefresh = this.rng.rand(8, 14);
    v.route = r ? r.trans : [];
    v.goal = r ? r.goal : null;
  }
  populate() {
    // each neighbourhood is filled to its roads' class densities (drivers near each other share one), in view included
    let seeded = 0;
    this.seeding = true;
    for (const reg of this.regions()) {
      const plan = this.regionPlan(reg);
      for (let fails = 0; plan.have < plan.want && seeded < TRAFFIC_CFG.initialLocals && fails < 20 && this.spawnRoom(true);) {
        if (this.spawnIn(reg, plan, true)) { plan.have++; seeded++; } else fails++;
      }
    }
    this.seeding = false;
    // Round-robin roads AND their sections: the larger graph must not spend its entire budget on M1.
    const roads = new Map<string, { seg: Seg; phase: number; remaining: number }[]>();
    for (const seg of this.net.segs) {
      if (seg.kind !== 'motorway' && seg.kind !== 'avenue') continue;
      const gap = (seg.kind === 'avenue' ? 300 : (seg.trucky ? 1900 : 520) / Math.max(0.5, seg.density)) / TRAFFIC_CFG.density / 1.4;
      const sections = roads.get(seg.road) ?? [];
      sections.push({ seg, phase: this.rng.next(), remaining: Math.max(0, Math.ceil((seg.len - 600) / gap)) });
      roads.set(seg.road, sections);
    }
    while (roads.size && this.spawnRoom(false)) {
      for (const [name, sections] of roads) {
        if (!this.spawnRoom(false)) break;
        const at = sections.shift()!;
        if (at.remaining-- > 0) {
          // Low-discrepancy sampling covers the entire section even when only a few slots remain. A slot that lands
          // beside a slip road or lay-by moves on to the next sample, so a busy section still gets its turn.
          for (let tries = 0; tries < 4; tries++) {
            const s = 300 + at.phase * (at.seg.len - 600);
            at.phase = (at.phase + 0.6180339887498949) % 1;
            if (!this.inAux(at.seg, s)) { this.spawnNPC(at.seg, s, false); break; }
          }
          if (at.remaining > 0) sections.push(at);
        }
        if (!sections.length) roads.delete(name);
      }
    }
  }
  /**
   * What a neighbourhood's roads should hold and what they hold (#53): every motorway section running through it,
   * each wanting its class density × running lanes × the kilometres inside (busier around the hubs, quieter between
   * them, lighter on haulage roads), and the ships of any kind now on that stretch. Capped at `regionMax`, so an
   * interchange with every road through it still bounds the work.
   */
  regionPlan(reg: Region): RegionPlan {
    const far = reg.r + TRAFFIC_CFG.interestMargin, step = 400;
    const segs: SegShare[] = [];
    let want = 0, have = 0;
    for (const seg of this.localSegs) {
      if (reg.x < seg.path.minX - far || reg.x > seg.path.maxX + far || reg.y < seg.path.minY - far || reg.y > seg.path.maxY + far) continue;
      let lo = Infinity, hi = -Infinity, km = 0;
      for (let s = 200; s < seg.len - 200; s += step) {
        const p = seg.path.at(s);
        if (Math.hypot(p.x - reg.x, p.y - reg.y) > far) continue;
        km += (step / 1000) * this.busyAt(p.x, p.y) * Math.max(0.5, seg.density);
        if (s < lo) lo = s;
        if (s > hi) hi = s;
      }
      if (km === 0) continue;
      const segWant = TRAFFIC_CFG.laneDensity[roadClass(seg)] * seg.lanes * km;
      let segHave = 0;
      for (const v of seg.veh) if (!v.isPlayer && !v.dead && v.s >= lo - step && v.s <= hi + step) segHave++;
      segs.push({ seg, lo, hi, want: segWant, have: segHave });
      want += segWant; have += segHave;
    }
    return { want: Math.min(want, TRAFFIC_CFG.regionMax), have, segs };
  }
  /**
   * One more ship in the neighbourhood, on the section furthest below its share (drawn by deficit, so the fill spreads
   * over every road through it), somewhere out of every driver's sight and clear of slip roads and lay-bys. Mostly
   * upstream of the neighbourhood's centre, so the ship drives through it rather than straight out of it; a ship put
   * downstream keeps well inside the neighbourhood, or it would be recycled as soon as it had appeared.
   */
  private spawnIn(reg: Region, plan: RegionPlan, init: boolean): Veh | null {
    const far = reg.r + TRAFFIC_CFG.interestMargin, step = 100;
    for (let tries = 0; tries < 3; tries++) {
      const cands = plan.segs.filter((c) => c.want - c.have > 0.5);
      if (!cands.length) return null;
      const total = cands.reduce((a, c) => a + c.want - c.have, 0);
      let pick = this.rng.next() * total, c = cands[cands.length - 1];
      for (const x of cands) { pick -= x.want - x.have; if (pick <= 0) { c = x; break; } }
      const seg = c.seg, lo = Math.max(400, c.lo), hi = Math.min(seg.len - 500, c.hi), sv = seg.path.nearest(reg.x, reg.y).s;
      const up: number[] = [], down: number[] = [];
      for (let s = lo; s <= hi; s += step) {
        const p = seg.path.at(s), d = Math.hypot(p.x - reg.x, p.y - reg.y);
        if (d > far || !this.spawnable(seg, s)) continue;
        if (!init && this.views.some((w) => Math.hypot(p.x - w.x, p.y - w.y) < w.r + 300)) continue;
        if (s < sv) up.push(s); else if (init || d < far - 700) down.push(s);
      }
      const pool = up.length && (!down.length || this.rng.next() < 0.7) ? up : down;
      if (!pool.length) { c.have = c.want; continue; } // nowhere to put one this tick: try another section
      const s = clamp(this.rng.pick(pool) + this.rng.rand(-step / 2, step / 2), lo, hi);
      if (!this.spawnable(seg, s)) continue;
      const v = this.spawnNPC(seg, s, true);
      if (v) { c.have++; return v; }
    }
    return null;
  }

  private indexVehicles() {
    for (const seg of this.net.segs) seg.veh.length = 0;
    for (const v of this.vs) if (!v.dead) v.seg.veh.push(v);
    for (const seg of this.net.segs) if (seg.veh.length > 1) seg.veh.sort((a, b) => a.s - b.s);
  }

  // ---------- core update ----------
  update(dt: number) {
    for (const sig of this.net.signals) sig.t += dt;
    this.clock += dt;
    this.indexVehicles();
    this.locateAcross();
    this.gateUpdate(dt);
    for (const sv of this.net.services) this.svcUpdate(sv);
    // level of detail: ships well outside the view take one big step every fourth update instead of four small ones
    this.frame++;
    const slot = this.frame & 3;
    for (const v of this.vs) {
      if (v.dead || v.ghost) continue;
      v.far = !v.isPlayer && this.views.every((vw) => Math.abs(v.x - vw.x) > vw.r + 2500 || Math.abs(v.y - vw.y) > vw.r + 2500);
      if (v.far && v.lod !== slot) continue;
      this.plan(v);
    }
    for (const v of this.vs) {
      if (v.dead || v.ghost) continue;
      if (v.far) { if (v.lod === slot) this.move(v, dt * 4); } else this.move(v, dt);
    }
    // Transitions changed segment membership: decisions and spawns must see the current occupancy.
    this.indexVehicles();
    this.collide(dt);
    let routeSearches = 0;
    for (const v of this.vs) {
      if (v.dead || v.ghost) continue;
      v.lcCool -= dt;
      if (!v.isPlayer) {
        v.routeRefresh -= dt;
        if (v.routeRefresh <= 0 && routeSearches < 2 && v.dest && v.state === 'drive' && !v.emergency &&
          v.pend === null && v.lane >= 0 && v.lane < v.seg.lanes) {
          const exit = v.route.find((t) => t.type === 'exit');
          // Finish an imminent, already-signposted turn before reconsidering the next leg.
          if (!(exit?.from === v.seg && exit.fromS - v.s < 1800)) { this.reroute(v); routeSearches++; }
          else v.routeRefresh = 2;
        }
        v.decideT -= dt;
        if (v.decideT <= 0) { v.decideT = 0.35 + this.rng.next() * 0.3; this.decide(v); }
        this.npcStates(v, dt);
      }
      this.pending(v, dt);
    }
    // removals
    for (let i = this.vs.length - 1; i >= 0; i--) {
      const v = this.vs[i];
      if (v.dead) { this.release(v); if (v.type === 'police') this.policeN--; this.onRemove(v); this.vs.splice(i, 1); }
    }
    // spawning
    this.net.spawnSegs.forEach((sp, i) => {
      this.spawnT[i] -= dt;
      if (this.spawnT[i] > 0) return;
      const dock = sp.seg.kind !== 'avenue';
      if (dock && this.burst[i] > 0) {
        // a convoy rolling out of the hangar: ships leave a second or so apart at a crawl and bunch up on the way out
        this.spawnT[i] = this.rng.rand(0.7, 1.2);
        if (this.spawnNPC(sp.seg, 25, false, undefined, undefined, false, 70)) this.burst[i]--;
        return;
      }
      this.spawnT[i] = (sp.rate * this.rng.rand(0.6, 1.5) * (dock ? 1.05 : 1)) / TRAFFIC_CFG.density;
      if (dock && this.rng.next() < 0.22) this.burst[i] = 2 + Math.floor(this.rng.next() * 4);
      this.spawnNPC(sp.seg, 25, false);
    });
    this.localT -= dt;
    if (this.localT <= 0) {
      this.localT = 0.12;
      // each neighbourhood is topped up towards its roads' class densities, out of sight, within the shared budget;
      // the further below, the more at once (a standing rig at the interchange watches four ten-lane carriageways
      // flow straight through its neighbourhood, and the fill has to keep pace with them)
      for (const reg of this.regions()) {
        const plan = this.regionPlan(reg);
        const short = plan.want - plan.have;
        if (short <= 0) continue;
        const attempts = short > plan.want * 0.4 ? 4 : short > plan.want * 0.15 ? 2 : 1;
        for (let i = 0; i < attempts && this.spawnRoom(true); i++) if (!this.spawnIn(reg, plan, false)) break;
      }
    }
  }

  // ---------- dock gates ----------
  addGate(seg: Seg, s: number) { this.gates.push({ seg, s, t: this.rng.rand(0.5, 2), busy: 0, calm: this.rng.rand(25, 90), held: 0 }); }

  private gateUpdate(dt: number) {
    for (const g of this.gates) {
      g.t -= dt; g.calm -= dt;
      if (g.busy > 0) g.busy -= dt;
      else if (g.calm <= 0) { g.busy = this.rng.rand(8, 16); g.calm = this.rng.rand(70, 150); }
      let next: Veh | null = null, held = 0;
      for (const v of g.seg.veh) { // sorted by s, so the last match is the ship at the head of the queue
        if (v.isPlayer || v.ghost || v.emergency || v.resp || v.state !== 'drive' || v.gateDone === g) continue;
        if (v.s > g.s + 4) { if (v.gate === g) { v.gate = null; v.stopAt = null; } continue; }
        if (v.s < g.s - 2600) continue;
        if (v.gate !== g) { v.gate = g; v.stopAt = g.s; }
        held++; next = v;
      }
      g.held = held;
      // wave the head of the queue through once it is at (or crawling up to) the barrier; a free gate admits on arrival
      if (next && g.t <= 0 && (next.s > g.s - 90 || next.v < 30)) {
        next.gate = null; next.gateDone = g; next.stopAt = null;
        g.t = g.busy > 0 ? this.rng.rand(2.4, 4.2) : this.rng.rand(0.9, 1.8);
      }
    }
  }

  private release(v: Veh) {
    if (v.svc && v.pump >= 0) { const p = v.svc.pumps[v.pump]; if (p.occ === v) p.occ = null; }
    for (const [sv, lv] of this.leaving) if (lv === v) this.leaving.set(sv, null);
    if (v.wantLayby || v.slot >= 0) this.freeSlot(v);
  }
  private freeSlot(v: Veh) {
    for (const lb of this.net.laybys) for (const sl of lb.aux.slots!) if (sl.occ === v) sl.occ = null;
    v.slot = -1;
  }

  /** the room `o` takes across the road; `body` false for its nose alone, which is what meets anything ahead of it */
  spanOf(o: Veh, withPend: boolean, body = true): [number, number] {
    const tl = o.targetLat();
    let a = Math.min(o.lat, tl), b = Math.max(o.lat, tl);
    if (withPend && o.pend !== null && o.sig !== 0) { const pl = o.seg.laneLat(o.pend); a = Math.min(a, pl); b = Math.max(b, pl); }
    // a body still on its way on to or off a strip stands where its nose has been (#126)
    if (body && o.swing.length) { const [c, d] = o.bodyLat(); a = Math.min(a, c); b = Math.max(b, d); }
    return [a - o.w / 2, b + o.w / 2];
  }

  private stopApplies(v: Veh, st: Stop): boolean {
    const state = st.sig.state(st.group);
    if (v.isPlayer) return this.ctlOf(v).obeySignal(v, st, state);
    if (state === 'G') return false;
    if (state === 'R') return true;
    return st.s - v.s > (v.v * v.v) / (2 * v.bComf * 1.3);
  }

  nextTrans(v: Veh): Trans | null {
    const seg = v.seg;
    if (v.lane >= seg.lanes || v.lane < 0) {
      const z = seg.auxAt(v.s, v.lane < 0 ? -1 : 1);
      if (z && z.type === 'exit') return z.trans!;
    }
    return this.endFor(v, seg);
  }
  /** v is done with (or never reached) the pump it was given: free it for the next vehicle */
  private releasePump(v: Veh) {
    if (v.svc && v.pump >= 0 && v.svc.pumps[v.pump].occ === v) v.svc.pumps[v.pump].occ = null;
    v.svc = null; v.pump = -1; v.pumpDone = false; v.latT = null;
  }
  /** where v carries on at the end of seg: a road that forks (a Fuel & Repair entry) takes the branch v is routed along */
  private endFor(v: Veh, seg: Seg): Trans | null {
    const r = v.route[0];
    if (seg.endT && r && r !== seg.endT && r.from === seg && r.type === 'end' && r.fromS >= seg.len - 1) return r;
    return seg.endT;
  }

  /** the sections of the carriageway opposite `seg`'s (the same road, the other direction); empty off the dual carriageways */
  opposite(seg: Seg): Seg[] {
    let o = this.oppositeOf.get(seg);
    if (!o) {
      const rd = this.net.roads.find((r) => r.f.includes(seg) || r.r.includes(seg));
      o = rd ? (rd.f.includes(seg) ? rd.r : rd.f) : [];
      this.oppositeOf.set(seg, o);
    }
    return o;
  }
  /** where the point (x, y) is on the carriageway opposite `seg`: the nearest section, the distance along it and the lateral offset */
  acrossAt(seg: Seg, x: number, y: number): Across | null {
    let best: Seg | null = null, bd = Infinity;
    for (const o of this.opposite(seg)) { const d = o.path.nearest(x, y).d; if (d < bd) { bd = d; best = o; } }
    if (!best) return null;
    let s = best.path.nearest(x, y).s, lat = 0;
    for (let i = 0; i < 3; i++) {
      const q = best.path.at(s);
      s = clamp(s + (x - q.x) * Math.cos(q.h) + (y - q.y) * Math.sin(q.h), 0, best.len);
      lat = -(x - q.x) * Math.sin(q.h) + (y - q.y) * Math.cos(q.h);
    }
    return { seg: best, s, lat };
  }
  /** every driver's car that is indexed on one carriageway but physically on the other (#61): placed there for this step */
  private locateAcross() {
    this.acrossList.length = 0;
    for (const p of this.players) {
      if (p.dead || !isAcross(p)) { p.across = null; continue; }
      const q = p.seg.path.at(p.s, p.lat);
      p.across = this.acrossAt(p.seg, q.x, q.y);
      if (p.across) this.acrossList.push(p);
    }
  }
  /**
   * The patrol car with its emergency lights on that a ship in `lane` at `v`'s place should keep clear of (#61): behind
   * it in that lane on this section (or the one before, over a join), within the lights' range, and not falling back.
   */
  priorityBehind(v: Veh, lane = v.lane): Veh | null {
    const seg = v.seg, lt = seg.laneLat(lane), half = seg.laneW * 0.45;
    for (const p of this.players) {
      if (p === v || !p.beacons || p.dead || p.state === 'crashed' || p.across) continue;
      let d: number, shift = 0;
      if (p.seg === seg) d = v.s - v.totLen - p.s;
      else if (p.seg.endT?.type === 'end' && p.seg.endT.to === seg) { d = p.seg.len - p.s + v.s - v.totLen; shift = p.seg.endT.latShift; }
      else continue;
      const range = (p.siren ? YIELD.sirenRange : YIELD.range) + p.v * YIELD.lead;
      if (d < -YIELD.alongside || d > range) continue;
      // a car that is dropping back is not coming through
      if (p.v < v.v - 15 && d > 120) continue;
      const [a, b] = this.spanOf(p, true);
      if (a + shift < lt + half && b + shift > lt - half) return p;
    }
    return null;
  }
  /** `v` clears the way for the patrol car `pr` behind it: the lane beside it where there is room, or hold */
  private giveWay(v: Veh, pr: Veh) {
    const seg = v.seg, n = seg.lanes;
    const exit = v.route[0] && v.route[0].from === seg && v.route[0].type === 'exit' ? v.route[0] : null;
    // towards its own exit first, otherwise outwards (the slower side), then inwards
    const order = exit && exit.side < 0 ? [v.lane - 1, v.lane + 1] : [v.lane + 1, v.lane - 1];
    const open = order.filter((l) => l >= 0 && l < n && !this.laneClosed(seg, l, v.s) && !this.deadLane(seg, l, v.s) && !this.dropping(seg, l, v.s) && this.priorityBehind(v, l) !== pr);
    // room now, or room that a signal can open: no ship alongside in that lane
    const tgt = open.find((l) => this.safe(v, l)) ?? open.find((l) => this.laneFree(seg, v.s, l, v.totLen, 6, 6));
    if (tgt === undefined) { v.yielding = 'hold'; return; }
    v.yielding = 'move';
    this.ask(v, tgt, true);
  }

  leader(v: Veh): { gap: number; lv: number } {
    const seg = v.seg;
    const L = Math.max(180, v.v * 3.2 + 80);
    let gap = Infinity, lv = 0;
    const [a0, a1] = this.spanOf(v, false, false);
    for (const o of seg.veh) {
      if (o === v || o.s < v.s || (o.s === v.s && o.id < v.id)) continue;
      if (o.s - v.s > L + 160) break;
      const og = o.s - o.totLen - v.s;
      const [b0, b1] = this.spanOf(o, false);
      let hit = a0 < b1 - 1.5 && a1 > b0 + 1.5;
      if (!hit && o.pend !== null && og > 4) { const [c0, c1] = this.spanOf(o, true); hit = a0 < c1 - 1.5 && a1 > c0 + 1.5; }
      if (hit && og < gap) { gap = Math.max(0.5, og); lv = o.v; }
    }
    for (const st of seg.stops) {
      const d = st.s - v.s;
      if (d > -0.5 && d < L && d < gap && this.stopApplies(v, st)) { gap = Math.max(0.5, d); lv = 0; }
    }
    // (a stopping point on the shoulder waits for the tail: a ship held at it with its body still across the lane rolls on, #126)
    if (v.stopAt !== null && !(v.swing.length && (v.lane >= seg.lanes || v.lane < 0))) { const d = v.stopAt - v.s; if (d > -4 && d < gap) { gap = Math.max(0.5, d); lv = 0; } }
    // a car coming the other way on this carriageway's reserved strip (#61): met nose to nose, closing at both speeds
    for (const c of this.acrossList) {
      const q = c.across!;
      if (c === v || q.seg !== seg || q.s < v.s) continue;
      if (a0 < q.lat + c.w / 2 - 1.5 && a1 > q.lat - c.w / 2 + 1.5) { const d = q.s - v.s; if (d < gap) { gap = Math.max(0.5, d); lv = -c.v; } }
    }
    if (v.across) {
      // against the traffic: everything on the strip ahead is oncoming, and the car goes no further than the start of
      // the section it is physically on, a junction on that side, or the end of the section it is indexed on
      const q = v.across, side = q.lat > 0 ? 1 : -1;
      const hold = (d: number) => { if (d < gap) { gap = Math.max(0.5, d); lv = 0; } };
      for (const o of q.seg.veh) {
        if (o === v || o.dead || o.s > q.s + 1) continue;
        const [b0, b1] = this.spanOf(o, false);
        if (q.lat - v.w / 2 < b1 - 1.5 && q.lat + v.w / 2 > b0 + 1.5) { const d = q.s - o.s; if (d < gap) { gap = Math.max(0.5, d); lv = -o.v; } }
      }
      hold(q.s - CONTRA_HOLD);
      for (const z of q.seg.aux) if (z.side === side && z.type !== 'layby' && z.s0 < q.s) hold(q.s - z.s1 - CONTRA_HOLD);
      hold(seg.len - v.s - CONTRA_HOLD);
      for (const z of seg.aux) if (z.side < 0 && z.s1 > v.s) hold(z.s0 - v.s - CONTRA_HOLD);
    }
    if (!v.ignoreBlock) {
      for (const b of seg.blocksAhead(v.s, L)) {
        const d = b.s0 - v.s;
        if (d < -1 || d > L || d >= gap) continue;
        const lt = seg.laneLat(b.lane);
        if (a0 < lt + LW / 2 - 3 && a1 > lt - LW / 2 + 3) { gap = Math.max(0.5, d); lv = 0; }
      }
    }
    // aux lane ends
    if (v.lane >= seg.lanes || v.lane < 0) {
      const z = seg.auxAt(v.s, v.lane < 0 ? -1 : 1);
      // a ship pulling over, or a responder, on the hard shoulder carries on past a lay-by: it is not using it (#51)
      if (z && z.type !== 'exit' && !(z.type === 'layby' && onShoulderStrip(v))) {
        // (a ship leaving a lay-by moves out as it rolls: it stops with the room for that still ahead of it, #126)
        let d = z.s1 - 8 - (z.type === 'layby' ? PARKING.exit : 0) - v.s;
        // (to its berth, and on past it by as much as its tail still needs to come in)
        if ((v.state === 'park' || v.state === 'parked') && v.slot >= 0 && z.slots) d = Math.max(0.5, z.slots[v.slot].s - v.s, v.swing.length ? v.swingLeft() + STANDOFF : 0);
        if (d < gap) { gap = Math.max(0.5, d); lv = 0; }
      }
    }
    // a lane that is dropped at the end of this section: AI traffic queues at the taper until it can merge
    if (!v.isPlayer && !v.emergency && seg.drop && v.lane >= seg.lanes - seg.drop && v.lane < seg.lanes) {
      const d = this.mergeHold(seg, v.lane) - v.s;
      if (d < gap) { gap = Math.max(0.5, d); lv = 0; }
    }
    // services
    if (seg.svc) {
      const sv = seg.svc;
      let d = Infinity;
      if (v.pump < 0) d = sv.waitS - v.s;
      else if (!v.pumpDone) d = sv.pumpS - v.s;
      else if (this.leaving.get(sv) !== v) d = 0.5;
      if (d < gap && d > -2) { gap = Math.max(0.5, d); lv = 0; }
    }
    // look into the next segment
    const t = this.nextTrans(v);
    if (t && gap > 0) {
      const d0 = t.fromS - v.s;
      if (d0 < L && d0 < gap) {
        const lat2 = t.type === 'exit' ? 0 : t.type === 'merge' ? t.to.laneLat(t.side > 0 ? t.to.lanes : -1) : v.lat + t.latShift;
        // where a lane ends at the join, the ship slides on into the next one: whoever stands there counts too (#113)
        const lands = t.type === 'end' && !t.to.freeLat && !seg.svc ? t.to.laneLat(t.to.laneAcross(seg, v.lane, lat2)) : lat2;
        const c0 = Math.min(lat2, lands) - v.w / 2, c1 = Math.max(lat2, lands) + v.w / 2;
        for (const o of t.to.veh) {
          if (o.s < t.toS - 1 || o === v) continue;
          const og = d0 + (o.s - o.totLen - t.toS);
          if (og > gap) break;
          const [b0, b1] = this.spanOf(o, false);
          if (c0 < b1 - 1.5 && c1 > b0 + 1.5) { gap = Math.max(0.5, og); lv = o.v; break; }
        }
        if (t.to.svc && v.pump < 0) { const d = d0 + t.to.svc.waitS - 4; if (d < gap) { gap = Math.max(0.5, d); lv = 0; } }
        for (const st of t.to.stops) {
          const d = d0 + st.s - t.toS;
          if (d < gap && d < L && this.stopApplies(v, st)) { gap = Math.max(0.5, d); lv = 0; }
        }
      }
    }
    if (v.isPlayer) { const e = this.ctlOf(v).extraGap(v); if (e < gap) { gap = Math.max(0.5, e); lv = 0; } }
    return { gap, lv };
  }

  private plan(v: Veh) {
    const seg = v.seg;
    if (v.state === 'crashed') { v.acc = v.v > 0.5 ? -430 : 0; v.braking = true; v.leadGap = Infinity; return; }
    let vd: number;
    if (v.isPlayer) vd = this.ctlOf(v).desired(v);
    else {
      vd = Math.min(v.vDes, SPEEDS[seg.limitAt(v.s)] * (FAST[v.type] ?? 1) * v.haste);
      if (v.emergency) vd = v.vDes;
      if (v.state === 'parked' || v.state === 'fuel' || v.state === 'held') vd = 0;
      // (on the shoulder with all of it: the tail has followed the nose over, #126)
      const onShoulder = v.lane >= seg.lanes && Math.abs(v.lat - seg.laneLat(seg.lanes)) < 3 && !v.swing.length;
      // slowing for a lay-by berth, to turn in within the room there is; and out of one only once a gap has opened
      if (v.slot >= 0 && v.wantLayby && v.lane < seg.lanes && v.state !== 'leave') vd = Math.min(vd, Math.sqrt(PARKING.enterV ** 2 + 2 * PARKING.slowing * Math.max(0, v.parkFrom - v.s)));
      if (v.state === 'leave' && v.lane >= seg.lanes && seg.auxAt(v.s, 1)?.type === 'layby' && !onShoulderStrip(v)) vd = 0;
      if (v.state === 'broken') vd = v.goShoulder && !onShoulder ? 110 : 0;
      if (v.state === 'stopped') vd = onShoulder ? (v.stopAt !== null && v.stopAt - v.s > 10 ? 150 : 0) : 140;
    }
    // police direct traffic past a scene: everyone slows down, and a signed closure starts that on its approach
    if (!v.emergency) for (const b of seg.blocksAhead(v.s, MERGE_ZONE)) {
      if (v.s > b.s0 - 160 && v.s < b.s1 + 80) { vd = Math.min(vd, SPEEDS[2]); break; }
      if (b.warn && v.s > b.s0 - b.warn && v.s < b.s0) vd = Math.min(vd, SPEEDS[3]);
    }
    const { gap, lv } = this.leader(v);
    v.leadGap = gap; v.leadV = lv;
    const v0 = Math.max(1, vd);
    const free = v.v <= v0 ? v.aMax * (1 - Math.pow(v.v / v0, 4)) : -Math.min(v.bComf, (v.v - v0) * 1.6 + 20);
    let a = free;
    // a ship that cannot accelerate (a staged wreck, aMax 0) has no following term: it would be 0/0 and poison every
    // ship behind it with NaN
    if (gap < Infinity && v.aMax > 0) {
      const dv = v.v - lv;
      const ss = 9 + Math.max(0, v.v * v.T + (v.v * dv) / (2 * Math.sqrt(v.aMax * v.bComf)));
      a -= v.aMax * (ss / Math.max(gap, 0.5)) ** 2;
    }
    if (v.isPlayer) { const bm = this.ctlOf(v).brakeMin(v); if (bm !== null) a = Math.min(a, bm); }
    if (vd === 0 && v.v < 25) a = Math.min(a, -60);
    v.acc = clamp(a, v.isPlayer ? -v.maxBrake : -700, v.aMax);
    v.braking = v.acc < -35 || (v.v < 4 && vd < 5);
  }

  /**
   * Whether `v` is on its way on to or off a strip a ship stands on, a lay-by or the hard shoulder (#126). Not slip
   * roads, which are driven through, and not responders at a scene, who stand where they are needed.
   */
  private stands(v: Veh): boolean {
    if (v.swing.length) return true;
    return this.onStandStrip(v, v.lane);
  }
  /** whether `v`, pulling out of a strip, stands at rest close behind a ship standing on it: no room to roll out */
  private boxedIn(v: Veh): boolean {
    const seg = v.seg, to = v.pend ?? v.lane;
    if (v.v > 1 || to < 0 || to >= seg.lanes) return false;
    const [a0, a1] = this.spanOf(v, false, false);
    for (const o of seg.veh) {
      if (o === v || o.dead || o.s < v.s || o.v > 1 || (o.lane >= 0 && o.lane < seg.lanes)) continue;
      const og = o.s - o.totLen - v.s;
      if (og > PARKING.boxed) continue;
      const [b0, b1] = this.spanOf(o, false);
      if (a0 < b1 - 1.5 && a1 > b0 + 1.5) return true;
    }
    return false;
  }
  /** whether `lane` of the section `v` is on is such a strip, for `v` */
  private onStandStrip(v: Veh, lane: number): boolean {
    const seg = v.seg, n = seg.lanes, side = lane >= n ? 1 : lane < 0 ? -1 : 0;
    if (!side || seg.freeLat || seg.kind !== 'motorway' || v.across || v.state === 'crashed') return false;
    if (!v.isPlayer && (v.emergency || v.ignoreBlock || v.resp || v.incidentResponder)) return false;
    if (seg.stripAt(lane) === 'emergency') return false;
    const z = seg.auxAt(v.s, side);
    return !z || z.type === 'layby';
  }
  /** the ships in lay-by `z` of `seg` now: in its lane or on their way into it, whatever they are doing there */
  standingIn(seg: Seg, z: Aux): Veh[] {
    return seg.veh.filter((o) => !o.dead && (z.side > 0 ? o.lane >= seg.lanes : o.lane < 0) && o.s > z.s0 - 20 && o.s - o.totLen < z.s1);
  }
  /** whether all of `v`, nose to tail, stands in the strip beside the running lanes */
  bodyOff(v: Veh): boolean {
    const seg = v.seg, [a, b] = v.bodyLat();
    return a > seg.laneLat(seg.lanes) - PARKING.clear || b < seg.laneLat(-1) + PARKING.clear;
  }

  private move(v: Veh, dt: number) {
    v.age += dt;
    v.v = Math.max(0, v.v + v.acc * dt);
    if (v.v < 1 && v.acc < 0) v.v = 0;
    const ds = v.v * dt;
    v.s += ds;
    const tl = v.targetLat();
    const want = tl - v.lat;
    const rate = v.isPlayer ? 75 : v.trailers.length ? 40 : 55;
    const sp = Math.min(rate, Math.abs(want) * 5 + 8);
    let dl = Math.sign(want) * Math.min(Math.abs(want), sp * dt);
    v.odo += ds;
    // on to or off a lay-by or the shoulder a ship moves across only as it rolls, and its body follows its nose (#126)
    const w = v.swing;
    if (dl !== 0 && this.stands(v)) {
      // (boxed in at rest behind a ship standing on the strip it can only turn its nose out on the spot, at full lock)
      dl = Math.sign(dl) * Math.min(Math.abs(dl), Math.max(PARKING.slope * ds, this.boxedIn(v) ? PARKING.lock * dt : 0));
      if (dl !== 0) {
        if (!w.length) w.push(v.odo - ds, v.lat);
        if (w.length > 2 && v.odo - w[w.length - 4] < 3) { w[w.length - 2] = v.odo; w[w.length - 1] = v.lat + dl; } else w.push(v.odo, v.lat + dl);
      }
    }
    if (w.length) {
      while (w.length >= 4 && w[2] <= v.odo - v.totLen) w.splice(0, 2);
      if (w[w.length - 2] <= v.odo - v.totLen + 0.5) w.length = 0;
    }
    v.latVel = dt > 0 ? dl / dt : 0;
    v.lat += dl;
    const from = v.seg;
    this.transitions(v, ds);
    if (v.seg !== from) w.length = 0;
    if (v.dead) return;
    const p = v.seg.path.at(v.s, v.lat);
    v.x = p.x; v.y = p.y;
    v.h = p.h + Math.atan2(v.latVel, Math.max(v.v, 60));
    v.pushTrail();
    const seg = v.seg;
    let al = Math.min(1, v.age / 0.8);
    // dock roads run about 60 units inside the hangar door, so arrivals and departures fade under the hangar floor
    if (!v.isPlayer && seg.despawn && !seg.endT) al = Math.min(al, (seg.len - v.s) / 140);
    else if (!v.isPlayer && seg.arrStation && !seg.endT) al = Math.min(al, (seg.len - v.s - 15) / 35);
    if (!v.isPlayer && seg.depStation && v.s < 60) al = Math.min(al, (v.s - 10) / 35);
    v.alpha = clamp(al, 0, 1);
    if (!v.isPlayer && (seg.arrStation || seg.despawn) && !seg.endT && v.s > seg.len - 15) v.dead = true;
    if (v.local && !v.isPlayer && v.age > 3 && v.state === 'drive' && !v.emergency && !this.durableOf(v)) {
      const vw = this.nearestView(v.x, v.y), dx = v.x - vw.x, dy = v.y - vw.y, dd = Math.hypot(dx, dy);
      // locals are recycled once they are well out of every driver's sight, or beyond the populated neighbourhood and
      // driving away from it (recycling them any nearer churned through the ships just spawned ahead of a standing
      // rig); a durable ship (an incident, a case, freight) keeps its identity and drives on to where it was going (#53)
      const away = dx * Math.cos(v.h) + dy * Math.sin(v.h) > 0;
      if (dd > vw.r + 2600 || (dd > vw.r + TRAFFIC_CFG.interestMargin && away)) v.dead = true;
    }
  }

  private transitions(v: Veh, ds: number) {
    for (let k = 0; k < 3; k++) {
      const seg = v.seg;
      if (v.lane >= seg.lanes || v.lane < 0) {
        const side = v.lane < 0 ? -1 : 1;
        let applied = false;
        for (const z of seg.aux) {
          if (z.side !== side || v.s < z.s1 || v.s - ds - 1 > z.s1) continue;
          if (z.type === 'exit') { this.apply(v, z.trans!, v.s - z.s1); applied = true; break; }
          if (z.type === 'layby' && onShoulderStrip(v)) continue;
          if (!v.isPlayer || z.type === 'merge') { v.lane = side > 0 ? seg.lanes - 1 : 0; v.pend = null; }
        }
        if (applied) continue;
      }
      if (v.s >= seg.len) {
        if (seg.endT) { this.apply(v, this.endFor(v, seg)!, v.s - seg.len); continue; }
        if (v.isPlayer) v.s = seg.len; else v.dead = true;
      }
      break;
    }
    // missed planned exit
    const t = v.route[0];
    if (t && t.from === v.seg && t.type === 'exit' && v.s > t.fromS + 1) this.reroute(v);
  }

  private apply(v: Veh, t: Trans, over: number) {
    const old = v.seg;
    v.prevSeg = old; v.prevS = v.s - over; v.enterS = t.toS;
    // a stop point beyond the join stays the same distance ahead, now in the coordinates of the section being entered
    if (v.stopAt !== null) v.stopAt += t.toS - t.fromS;
    if (t.type === 'exit') { v.seg = t.to; v.s = t.toS + over; v.lane = 0; v.lat = 0; }
    else if (t.type === 'merge') { v.seg = t.to; v.s = t.toS + over; v.lane = t.side > 0 ? t.to.lanes : -1; v.lat = t.to.laneLat(v.lane); }
    else {
      v.lat = old.svc ? 0 : v.lat + t.latShift;
      v.seg = t.to; v.s = t.toS + over;
      // the emergency lane and the shoulder carry on as themselves over a join; anything else takes the nearest running lane
      v.lane = t.to.laneAcross(old, v.lane, v.lat);
      if (t.to.freeLat) v.latT = v.svc && v.pump >= 0 ? t.to.laneLat(v.svc.pumps[v.pump].lane) : 0;
    }
    v.pend = null;
    if (v.gate) { v.gate = null; v.stopAt = null; }
    // a pump held for a vehicle that turned off to the repair bay instead
    if (v.svc && !old.svc && t.to !== v.svc.seg) this.releasePump(v);
    if (old.svc) {
      if (this.leaving.get(old.svc) === v) this.leaving.set(old.svc, null);
      this.releasePump(v);
      if (!v.isPlayer) { v.svcTarget = null; v.route = []; this.reroute(v); return; }
    }
    if (v.isPlayer) this.ctlOf(v).onTrans(v, t);
    if (v.route.length && v.route[0] === t) v.route.shift();
    else if (v.route.length || v.goal) this.reroute(v);
  }

  private svcUpdate(sv: Services) {
    const entry = sv.exit.to;
    const cands: Veh[] = [];
    for (let i = sv.seg.veh.length - 1; i >= 0; i--) { const o = sv.seg.veh[i]; if (o.pump < 0 && !o.pumpDone && !o.ghost) cands.push(o); }
    for (let i = entry.veh.length - 1; i >= 0; i--) { const o = entry.veh[i]; if (!o.ghost && o.s > entry.len - 260 && this.endFor(o, entry)?.to === sv.seg) cands.push(o); }
    for (const c of cands) {
      const order = sv.pumps.map((p, i) => i).sort((a, b) => Math.abs(sv.seg.laneLat(a)) - Math.abs(sv.seg.laneLat(b)));
      const free = order.find((i) => !sv.pumps[i].occ);
      if (free === undefined) break;
      sv.pumps[free].occ = c; c.pump = free; c.svc = sv; c.pumpDone = false;
      if (c.seg === sv.seg) c.latT = sv.seg.laneLat(free);
    }
    // leaving token
    const lv = this.leaving.get(sv) ?? null;
    if (lv && (lv.dead || lv.seg !== sv.seg)) this.leaving.set(sv, null);
    if (!this.leaving.get(sv)) {
      let pickV: Veh | null = null;
      for (const o of sv.seg.veh) if (o.pumpDone && (!pickV || o.s > pickV.s)) pickV = o;
      if (pickV) {
        // wait until previous leaver has moved on
        const blocking = sv.seg.veh.some((o) => o !== pickV && o.s > pickV!.s && o.s - o.totLen < pickV!.s + 30 && Math.abs(o.lat) < 30 && o.pumpDone);
        if (!blocking) {
          this.leaving.set(sv, pickV);
          pickV.latT = 0;
          if (pickV.pump >= 0 && sv.pumps[pickV.pump].occ === pickV) sv.pumps[pickV.pump].occ = null;
        }
      }
    }
  }

  private npcStates(v: Veh, dt: number) {
    const seg = v.seg;
    if (v.state === 'broken' && v.goShoulder && v.lane < seg.lanes) { v.stopT -= dt; if (v.stopT <= 0) v.goShoulder = false; }
    if (v.state === 'stopped' && v.lane < seg.lanes) { v.giveUp += dt; if (v.giveUp > 10) { v.state = 'drive'; v.goShoulder = false; v.siren = false; v.giveUp = 0; } }
    if (v.state === 'stopped' && v.type === 'police' && v.partner && v.stopAt === null && v.lane >= seg.lanes && v.partner.state === 'stopped' && v.partner.lane >= seg.lanes && v.partner.v < 1.5) {
      const at = v.partner.s - v.partner.totLen - 24;
      if (at > v.s + 4) v.stopAt = at;
    }
    if (v.state === 'stopped' && v.lane >= seg.lanes && v.v < 1.5) {
      v.stopT -= dt;
      if (v.stopT <= 0) { v.goShoulder = false; v.state = 'leave'; v.siren = false; v.decideT = 0; v.stopAt = null; v.partner = null; }
    }
    if (seg.svc && v.pump >= 0 && !v.pumpDone && v.state === 'drive' && v.v < 3 && v.s > seg.svc.pumpS - 18) { v.state = 'fuel'; v.wait = this.rng.rand(3, 6.5); }
    if (v.state === 'fuel') { v.wait -= dt; if (v.wait <= 0) { v.state = 'drive'; v.pumpDone = true; } }
    if (v.state === 'park' && v.lane !== seg.lanes && v.pend === null) { this.freeSlot(v); v.state = 'drive'; v.wantLayby = null; }
    if (v.state === 'park' && v.lane === seg.lanes && v.v < 2 && v.slot >= 0) {
      const z = seg.auxAt(v.s, 1);
      if (z && z.slots && v.s > z.slots[v.slot].s - 26 && !v.swing.length) { v.state = 'parked'; v.wait = this.rng.rand(5, 14); }
      else if (!z) { this.freeSlot(v); v.state = 'leave'; }
    }
    // (the berth stays taken until the ship is out of the bay: it is still standing in it)
    if (v.state === 'parked') { v.wait -= dt; if (v.wait <= 0) { v.state = 'leave'; v.wantLayby = null; v.decideT = 0; } }
    if (v.state === 'leave' && v.lane < seg.lanes && v.lane >= 0) { if (v.slot >= 0) this.freeSlot(v); v.state = 'drive'; }
  }

  laneClosed(seg: Seg, lane: number, s: number, horizon = 1500): boolean {
    for (const b of seg.blocksAhead(s, Math.max(horizon, MERGE_ZONE))) if (b.lane === lane && b.s1 > s - 60 && b.s0 - s < Math.max(horizon, b.warn ?? 0)) return true;
    return false;
  }
  /** the next lane across from closed `lane` towards the nearest open one: with two lanes closed that step is into the other closed lane, and it is the only way out */
  stepOut(seg: Seg, lane: number, s: number): number | null {
    if (lane < 0 || lane >= seg.lanes || !this.laneClosed(seg, lane, s)) return null;
    for (let d = 1; d < seg.lanes; d++) {
      for (const l of [lane - d, lane + d]) if (l >= 0 && l < seg.lanes && !this.laneClosed(seg, l, s)) return lane + Math.sign(l - lane);
    }
    return null;
  }
  /** where AI traffic in a dropped lane waits to merge: the taper, unless the lane alongside is coned off there, when nothing could ever merge and the queue would shut out the crews, so it waits beyond the cones */
  private mergeHold(seg: Seg, lane: number): number {
    const taper = seg.len - TAPER;
    let hold = taper;
    for (const b of seg.blocksAhead(taper, 1500)) if (b.lane === lane - 1 && b.s1 > taper - 60 && b.s0 - taper < 1500) hold = Math.max(hold, b.s1 + 100);
    return hold;
  }
  /** stopped at the cones of a closed lane: allowed to step sideways through a neighbouring closed lane to reach an open one */
  private trapped(v: Veh): boolean {
    return !v.isPlayer && v.v < 10 && v.lane >= 0 && v.lane < v.seg.lanes && this.laneClosed(v.seg, v.lane, v.s, 200);
  }
  /** an officer is waving the queue through at the closure `v` stands at (#71) */
  private waved(v: Veh): boolean { return v.seg.blocksAhead(v.s, 200).some((b) => b.wave && b.lane === v.lane && b.s1 > v.s - 60 && b.s0 - v.s < 200); }
  safe(v: Veh, tgt: number): boolean {
    const seg = v.seg;
    // a merge lane only leads into the edge lane: if that lane is coned off further ahead, merge anyway and move over after
    const fromAux = v.lane >= seg.lanes || v.lane < 0;
    if (!v.ignoreBlock && tgt >= 0 && tgt < seg.lanes && !this.trapped(v) && this.laneClosed(seg, tgt, v.s, fromAux ? 250 : 1500) && tgt !== this.stepOut(seg, v.lane, v.s)) return false;
    const tl = seg.laneLat(tgt);
    const a0 = tl - v.w / 2 - 2, a1 = tl + v.w / 2 + 2;
    const P = v.isPlayer;
    const k = v.squeeze ? 0.05 : v.reckless ? 0.25 : 1;
    // too close to `o`, whose position is `os` along this section and whose lateral span is shifted by `shift` into it
    const clash = (o: Veh, os: number, shift: number): boolean => {
      const [b0, b1] = this.spanOf(o, false);
      if (!(a0 < b1 + shift && a1 > b0 + shift)) return false;
      if (os >= v.s) {
        const g = os - o.totLen - v.s;
        return g < Math.max(2.5, (6 + v.v * (P ? 0.15 : 0.3) + Math.max(0, v.v - o.v) * (P ? 0.5 : 0.9)) * k);
      }
      const g = v.s - v.totLen - os;
      return g < Math.max(2.5, (8 + o.v * (P ? 0.22 : 0.5) + Math.max(0, o.v - v.v) * (P ? 0.6 : 1.1)) * k);
    };
    for (const o of seg.veh) if (o !== v && clash(o, o.s, 0)) return false;
    // a car coming the other way on that strip (#61): never pull out in front of it
    for (const c of this.acrossList) {
      const q = c.across!;
      if (c !== v && q.seg === seg && a0 < q.lat + c.w / 2 && a1 > q.lat - c.w / 2 && q.s > v.s - v.totLen - 40 && q.s - v.s < 260 + (v.v + c.v) * 1.5) return false;
    }
    // ships just over either section join count too: a long rig at the start of a section has its trailer, and the ship
    // alongside it, still on the one before (the join may also shift the lanes sideways, as at a lane gain)
    const reach = 400;
    const next = seg.endT;
    if (next?.type === 'end' && v.s > seg.len - reach - v.totLen) for (const o of next.to.veh) if (o.s < reach + o.totLen && clash(o, o.s - next.toS + seg.len, -next.latShift)) return false;
    const prev = seg.prev?.endT;
    if (prev?.to === seg && v.s < reach) for (const o of prev.from.veh) if (o.s > prev.fromS - reach - o.totLen && clash(o, o.s - prev.fromS + prev.toS, prev.latShift)) return false;
    return true;
  }
  laneGapAhead(v: Veh, lane: number): number {
    const lt = v.seg.laneLat(lane);
    const a0 = lt - v.w / 2, a1 = lt + v.w / 2;
    let g = Infinity;
    for (const o of v.seg.veh) {
      if (o === v || o.s < v.s) continue;
      const [b0, b1] = this.spanOf(o, false);
      if (a0 < b1 && a1 > b0) { g = Math.min(g, o.s - o.totLen - v.s); break; }
    }
    return g;
  }
  ask(v: Veh, tgt: number, mand: boolean) {
    if (tgt === v.lane) return;
    v.pend = tgt; v.pendT = v.isPlayer ? 0.12 : v.reckless ? 0.25 : 0.7; v.pendWait = 0; v.pendMand = mand; v.sig = Math.sign(tgt - v.lane);
  }
  private pending(v: Veh, dt: number) {
    const seg = v.seg;
    if (v.pend !== null) {
      if (seg.kind === 'ramp' || seg.kind === 'services') { v.pend = null; }
      else {
        const p = v.pend;
        if (p >= seg.lanes || p < 0) {
          const z = seg.auxAt(v.s + 20, p < 0 ? -1 : 1);
          // only a responder may take a super-spaceway's emergency lane, whatever else the ship is doing; pulling over and
          // a held player only ever go to the outer edge (#51)
          const ok = seg.stripAt(p) === 'emergency' ? seg.admits(p, v.emergency ? 'emergency' : 'through')
            : (z && v.s < z.s1 - 25) || ((v.goShoulder || (v.isPlayer && v.state === 'held')) && p === seg.lanes) || seg.admits(p, v.emergency ? 'emergency' : 'through');
          if (!ok) { v.pend = null; if (v.isPlayer) this.ctlOf(v).onBlocked('nolane'); }
        }
      }
    }
    if (v.pend !== null) {
      v.pendT -= dt;
      // stuck at the cones with the lane beside it stopped too: edge in on the smallest of gaps, or the ships behind
      // that are waiting on its indicator never move either
      if (!v.isPlayer && v.pendWait > (this.waved(v) ? 0.5 : 3) && this.trapped(v)) v.squeeze = true;
      if (v.pendT <= 0) {
        if (this.safe(v, v.pend)) {
          // back off a lay-by or the shoulder: the body follows the nose out as it followed it in (#126)
          if (!v.swing.length && this.onStandStrip(v, v.lane) && v.pend >= 0 && v.pend < seg.lanes) v.swing.push(v.odo, v.lat);
          v.lane = v.pend; v.pend = null; v.lcCool = (v.reckless ? 1.0 : 2.5) + this.rng.next() * 2; v.lastLC = this.clock; v.squeeze = false;
          // a stop gives up only after a while without progress: crossing ten lanes to the shoulder takes longer than that (#51)
          if (v.goShoulder) v.giveUp = 0;
        }
        else {
          v.pendWait += dt;
          const aux = v.pend >= seg.lanes || v.pend < 0;
          if (v.pendWait > (v.pendMand ? (v.isPlayer ? (aux ? 3.5 : 1.4) : 12) : 2.5)) {
            const dir = Math.sign(v.pend - v.lane);
            v.pend = null; v.squeeze = false;
            if (v.isPlayer) this.ctlOf(v).onBlocked(aux ? 'nolane' : 'busy', dir);
          }
        }
      }
    }
    if (v.pend !== null) v.sig = Math.sign(v.pend - v.lane);
    else if (Math.abs(v.lat - v.targetLat()) < 1.2) v.sig = 0;
    else if (!seg.freeLat) v.sig = Math.sign(v.targetLat() - v.lat);
  }

  /**
   * Whether two ships that overlap along the road overlap across it too. A body still following its nose on to or off a
   * strip is where it really is, part by part (#126): a trailer left in the lane is hit, the cab already in the bay is not.
   */
  private touching(p: Veh, o: Veh): boolean {
    const lim = (o.w + p.w) / 2 - 1.5;
    if (!p.swing.length && !o.swing.length) return Math.abs(o.lat - p.lat) <= lim;
    const lo = Math.max(p.s - p.totLen, o.s - o.totLen), hi = Math.min(p.s, o.s);
    for (let k = 0; k <= 6; k++) { const at = lo + ((hi - lo) * k) / 6; if (Math.abs(o.latAt(o.s - at) - p.latAt(p.s - at)) <= lim) return true; }
    return false;
  }

  /** a driver's rig touching another ship: report it to the incident manager */
  private collide(dt: number) {
    for (const p of this.players) {
      if (p.dead || p.state === 'crashed') continue;
      if (p.bumpCool > 0) { p.bumpCool -= dt; continue; }
      const seg = p.seg;
      if (seg.kind !== 'motorway' && seg.kind !== 'ramp') continue;
      if (p.across) {
        // against the traffic on the other carriageway's strip: whatever it meets there, nose to nose (#61)
        const q = p.across;
        for (const o of q.seg.veh) {
          if (o === p || o.dead || o.alpha < 0.6) continue;
          if (Math.abs(o.lat - q.lat) > (o.w + p.w) / 2 - 1.5) continue;
          if (o.s < q.s - 1 || o.s - o.totLen > q.s + p.totLen - 1) continue;
          const rv = p.v + o.v;
          p.v = 0; o.v = 0; p.bumpCool = 2.5;
          this.onHeadOn(p, o, rv);
          break;
        }
        continue;
      }
      for (const o of seg.veh) {
        if (o === p || o.dead || o.alpha < 0.6) continue;
        if (p.s < o.s - o.totLen + 1 || o.s < p.s - p.totLen + 1) continue;
        if (!this.touching(p, o)) continue;
        const rv = Math.hypot(p.v - o.v, p.latVel - o.latVel);
        p.bumpCool = 2.5;
        this.onCollide(p, o, rv);
        break;
      }
    }
  }

  private nearSignal(v: Veh): boolean {
    for (const st of v.seg.stops) if (st.s - v.s < 450 && st.s - v.s > -260) return true;
    return false;
  }

  private decide(v: Veh) {
    if (v.yielding && !this.priorityBehind(v)) {
      // the car is past or its lights are off: a move not yet begun is dropped, and ordinary driving resumes (#61)
      if (v.yielding === 'move' && v.pend !== null && Math.abs(v.lat - v.seg.laneLat(v.lane)) < 3) v.pend = null;
      v.yielding = null;
    }
    if (v.pend !== null) return;
    const seg = v.seg, n = seg.lanes;
    if (seg.kind === 'ramp' || seg.kind === 'services') return;
    if (Math.abs(v.lat - seg.laneLat(v.lane)) > 3) return;
    if (v.state === 'crashed' || v.emergency) return;
    if (v.state === 'broken' || v.state === 'stopped') {
      if (v.goShoulder && v.lane < n) this.ask(v, v.lane + 1, true);
      return;
    }
    if (v.lane >= n || v.lane < 0) {
      const side = v.lane < 0 ? -1 : 1;
      const z = seg.auxAt(v.s, side);
      if (z && z.type === 'exit') return;
      if (v.state === 'park' || v.state === 'parked') return;
      this.ask(v, side > 0 ? n - 1 : 0, true);
      return;
    }
    // a coned-off lane ahead: get out of it early
    if (!v.ignoreBlock) {
      let hit = false;
      for (const b of seg.blocksAhead(v.s, MERGE_ZONE)) if (b.lane === v.lane && v.s < b.s1 && b.s0 - v.s < Math.max(1400, b.warn ?? 0)) hit = true;
      if (hit) {
        // an open lane beside it, or the next lane towards the open side (never the other closed lane: beyond the cones
        // it looks empty, and a ship stuck at them would step the wrong way and back again for ever)
        const out = this.stepOut(seg, v.lane, v.s);
        const opts = [v.lane - 1, v.lane + 1].filter((l) => l >= 0 && l < n && (l === out || !this.laneClosed(seg, l, v.s)));
        opts.sort((x, y) => (Number(this.laneClosed(seg, x, v.s)) - Number(this.laneClosed(seg, y, v.s))) || this.laneGapAhead(v, y) - this.laneGapAhead(v, x));
        if (opts.length) this.ask(v, opts[0], true);
        return;
      }
    }
    const t = v.route[0];
    const exitAhead = t && t.from === seg && t.type === 'exit' ? t : null;
    // Where to start moving over for a planned exit: room for one lane change per lane between here and the exit
    // lane, each with its wait for a gap, at the current speed; never less than the 2.8 km that served the old
    // five-lane roads, so on a ten-lane super-spaceway a ship in the median lane starts about 8 km out (#52).
    const exitEdge = exitAhead ? (exitAhead.side > 0 ? n - 1 : 0) : 0;
    const exitNeed = exitAhead ? Math.max(2800, (Math.abs(exitEdge - v.lane) + 1) * Math.max(500, v.v * EXIT_LANE_TIME)) : 0;
    if (exitAhead && exitAhead.fromS - v.s < exitNeed) {
      if (v.lane !== exitEdge) { this.ask(v, v.lane + exitAhead.side, true); return; }
      if (v.s >= exitAhead.aux!.s0 + 5 && v.s < exitAhead.fromS - 30) { this.ask(v, exitAhead.side > 0 ? n : -1, true); }
      return;
    }
    // lane ends ahead: merge left (gaps open because traffic alongside yields to the indicator)
    if (this.dropping(seg, v.lane, v.s)) {
      if (v.lane > 0) this.ask(v, v.lane - 1, true);
      return;
    }
    // a patrol car with its lights on behind, in this lane: signal and move over where there is room, or hold (#61)
    const pr = this.priorityBehind(v);
    if (pr) { this.giveWay(v, pr); return; }
    // lay-by visits
    if (!v.wantLayby && v.type !== 'police' && v.state === 'drive' && v.lane === n - 1 && seg.kind === 'motorway') {
      for (const z of seg.aux) {
        if (z.type !== 'layby' || v.laybyChecked === z) continue;
        if (seg.drop && z.s1 > seg.len - MERGE_ZONE) continue;
        const d = z.s0 - v.s;
        if (d > 150 && d < 900) {
          v.laybyChecked = z;
          if (this.rng.next() < (v.trailers.length ? 0.35 : 0.12) && z.slots!.some((sl) => !sl.occ)) v.wantLayby = z;
        }
      }
    }
    if (v.wantLayby) {
      const z = v.wantLayby;
      if (v.lane !== n - 1) {
        // not in the nearside lane in time: the berth goes back, and the ship drives on
        if (v.s > z.s0 - 150) { this.freeSlot(v); v.wantLayby = null; } else this.ask(v, v.lane + 1, true);
        return;
      }
      // a berth it fits, taken early enough to slow down for (#126): with none, it drives on to the next lay-by
      if (v.slot < 0) {
        // (not where the nearside lane ends by the bay: the ship will be merging out of it there, so it takes no berth
        // and does not slow for one)
        if (this.dropping(seg, v.lane, z.s0)) { v.wantLayby = null; return; }
        const b = v.s > z.s0 - 500 ? berth(z, v.totLen, v.s, { standing: this.standingIn(seg, z) }) : null;
        if (b) { z.slots![b.slot].occ = v; v.slot = b.slot; v.parkFrom = b.from; }
        else if (v.s > z.s0 - 500) v.wantLayby = null;
        return;
      }
      const need = PARKING.cross + straightIn(v.totLen);
      // (it signals a little before the bay opens: the lane is its to take from there)
      if (v.s >= v.parkFrom - 20) {
        if (Math.max(v.s, v.parkFrom) + need > z.slots![v.slot].s) { this.freeSlot(v); v.wantLayby = null; return; }
        // (it has slowed for the bay and turns in as it opens: no second thought at the kerb)
        v.state = 'park'; this.ask(v, n, true); v.pendT = Math.min(v.pendT, 0.2);
      }
      // (it looks again just as it gets there: a turn begun half a second late is room it does not have)
      else v.decideT = Math.min(v.decideT, (v.parkFrom - 20 - v.s) / Math.max(30, v.v));
      return;
    }
    if (v.lcCool > 0 || n < 2 || this.nearSignal(v)) return;
    const fastOne = v.type === 'pod' || v.type === 'sport';
    const leadSlow = v.leadGap < v.v * 2.6 + 50 && v.leadV < v.vDes * (fastOne || v.reckless ? 0.97 : 0.88);
    const rightExitSoon = exitAhead && exitAhead.side > 0 && exitAhead.fromS - v.s < exitNeed + 1200;
    const leftExitSoon = exitAhead && exitAhead.side < 0 && exitAhead.fromS - v.s < exitNeed + 1200;
    if (leadSlow && v.lane > 0 && !rightExitSoon) {
      if (this.laneGapAhead(v, v.lane - 1) > v.leadGap + 80 && this.safe(v, v.lane - 1) && !this.priorityBehind(v, v.lane - 1)) { this.ask(v, v.lane - 1, false); return; }
    }
    if (v.lane < n - 1 && !leftExitSoon && !this.dropping(seg, v.lane + 1, v.s + 1500) && !this.deadLane(seg, v.lane + 1, v.s)) {
      const ahead = this.laneGapAhead(v, v.lane + 1);
      const keen = fastOne ? 0.04 : v.type === 'mite' || v.type === 'police' || v.type === 'taxi' ? 0.25 : 0.7;
      if (ahead > v.v * 4 + 140 && !leadSlow && this.safe(v, v.lane + 1) && !this.priorityBehind(v, v.lane + 1) && this.rng.next() < keen) this.ask(v, v.lane + 1, false);
    }
  }
}
