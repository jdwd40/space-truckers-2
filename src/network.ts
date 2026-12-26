import { Path, Pt, Pose, bezier, catmull } from './geom';
import { SPEEDS } from './speeds';

/** Lane width. Wider lanes give the big rigs room to manoeuvre. */
export const LW = 32;
export const MEDIAN = 80;
/** Length of the painted taper where a lane is dropped or gained at a section join. */
export const TAPER = 600;

/** Running lanes in each direction of a super-spaceway (#51). */
export const SPACEWAY_LANES = 10;
/** The central separation between a super-spaceway's two carriageways. */
export const SPACEWAY_MEDIAN = 120;
/**
 * Running lanes on a super-spaceway's terminal sections, the station approaches inside the posted-3 zone with the gate,
 * the dock and the traffic lights (#52, ADR 0004). The trunk between them carries SPACEWAY_LANES; the outer lane is
 * dropped at the join over the usual taper, as on every other motorway, so merging, closures and incidents across the
 * join behave as they already do.
 */
export const SPACEWAY_APPROACH_LANES = 9;
/**
 * The central interchange (M1 × M2), a stack: every slip road leaves and rejoins on the outer side, since nothing may
 * cross the emergency lane by the median. Right turns leave `STACK_RIGHT` before the centre and rejoin as far past it;
 * left turns leave `STACK_LEFT` before it, fly over both roads and rejoin `STACK_LEFT` past it. The through bypasses
 * leave `STACK_BYPASS` before the centre and return `STACK_RETURN` past it. All distances along the road from the centre.
 */
export const STACK_RIGHT = 1100, STACK_LEFT = 2300, STACK_BYPASS = 3600, STACK_RETURN = 3700;
/** how long a super-spaceway exit lane is: a loaded rig needs the extra room to slot into it from the running lanes */
export const SPACEWAY_TRUNK_DECK = 1; // M2's ten-lane trunk crosses M1's on this deck (#52)
export const SPACEWAY_EXIT_LANE = 1100;
/** how far ahead of a super-spaceway junction's first exit its two advance gantries stand (#52, measured in docs/spaceway-interchanges.md) */
export const SPACEWAY_SIGN_ADVANCE: readonly [number, number] = [4500, 2500];

/**
 * The strips across one carriageway, from the median outwards: on a super-spaceway the emergency lane, the running
 * lanes 0..lanes-1 (0 is the left, median-side lane) and the hard shoulder. Lane numbers only ever count running
 * lanes. The reserved strips sit at the lane positions either side of them, -1 for the emergency lane and `lanes` for
 * the shoulder, one lane width each, so a vehicle's lateral position there is laneLat(-1) or laneLat(lanes).
 */
export type StripKind = 'running' | 'emergency' | 'shoulder';
export interface Strip { kind: StripKind; lane: number; lat: number; w: number }
/** What a vehicle is doing on the carriageway, which decides the strips it may occupy. */
export type StripUse = 'through' | 'emergency' | 'stop' | 'breakdown';
/**
 * Access and transitions for each use. `may` lists the strips the use may occupy; `target` is the strip it heads for
 * (through traffic, any running lane). Every use returns to a running lane when it is done. Ordinary traffic never
 * enters either reserved strip; a closure only ever closes running lanes, so it never opens a reserved strip to it.
 */
export const STRIP_ACCESS: Record<StripUse, { may: readonly StripKind[]; target: StripKind }> = {
  through: { may: ['running'], target: 'running' },
  emergency: { may: ['running', 'emergency', 'shoulder'], target: 'emergency' },
  stop: { may: ['running', 'shoulder'], target: 'shoulder' },
  breakdown: { may: ['running', 'shoulder'], target: 'shoulder' },
};

export type SegKind = 'motorway' | 'ramp' | 'services' | 'avenue';
/** Lanes for a carriageway: a single count, or [[fractionOfRoadEnd, lanes], ...] sections (lanes change on the outer side). */
export type LaneProfile = number | [number, number][];
export interface Road { name: string; c: Path; f: Seg[]; r: Seg[]; fLen: number; rLen: number }

export interface Station { id: string; name: string; kind: string; x: number; y: number; color: number; arr: Seg[]; dep: Seg[] }
export interface Slot { s: number; occ: unknown }
export interface Aux { side: 1 | -1; s0: number; s1: number; type: 'exit' | 'merge' | 'layby'; trans?: Trans; slots?: Slot[] }
export interface Trans {
  id: number; type: 'exit' | 'merge' | 'end'; from: Seg; fromS: number; to: Seg; toS: number; side: 1 | -1;
  latShift: number; label: string; kind: 'jct' | 'uturn' | 'services' | 'link' | 'dock'; dir: 'L' | 'R' | 'S' | 'U'; aux?: Aux; svc?: Services;
  /** extra seconds the router adds for taking this transition */
  pen?: number;
}
export interface Stop { s: number; kind: 'signal'; sig: Signal; group: number }
/** A roadside fuel stop. A 'fuel-repair' facility also has a repair bay behind the same exit. `id` is stable across builds. */
export interface Services {
  id: string; kind: Extract<FacilityKind, 'fuel' | 'fuel-repair'>; name: string; size: number; host: Seg; seg: Seg; pumps: { lane: number; occ: unknown }[];
  waitS: number; pumpS: number; exit: Trans; x: number; y: number; h: number; bay: RepairBay | null;
}
/** The stopping place in a Fuel & Repair facility where a driver is quoted for work on their vehicle. */
export interface RepairBay { id: string; facility: Services; seg: Seg; stopS: number; x: number; y: number; h: number }
/** What kind of facility a place is. */
export type FacilityKind = 'fuel' | 'fuel-repair' | 'layby' | 'police-hq';
/** How each kind of facility is named to a driver. */
export const FACILITY_NAME: Record<FacilityKind, string> = { fuel: 'Fuel stop', 'fuel-repair': 'Fuel & Repair', layby: 'Lay-by', 'police-hq': 'Police HQ' };
/**
 * Police HQ: a facility on a dead-end spur. Its `loop` is a turning loop that every way in leads to and every way out
 * leaves from; `stopS` is where a rig pulls up outside the building. `id` is stable across builds. Its roads (`segs`)
 * are never used as a through route. `where` says where it is (the road it is off), and `waysOut` names where its two
 * ways out lead, the left one first.
 */
export interface PoliceHQ {
  id: string; kind: 'police-hq'; name: string; loop: Seg; stopS: number; segs: Seg[]; x: number; y: number; h: number;
  where: string; waysOut: [string, string];
}
export interface Layby { id: string; seg: Seg; aux: Aux; x: number; y: number; h: number; name: string; waiting: number; refillT: number }
export interface SignPanel { side: 'L' | 'C' | 'R'; color: number; title: string; sub?: string; arrow: number | 'U' | null; icon?: string }
export interface Sign { seg: Seg; s: number; kind: 'gantry' | 'side'; panels: SignPanel[]; side: 1 | -1 }
export interface LimitSign { seg: Seg; s: number; limit: number }
export interface Crossing { x: number; y: number; h: number; sig: Signal; corners: Pt[]; lights: { seg: Seg; s: number; group: number }[] }
export interface Goal { seg: Seg; s: number }
/** where a route comparison starts: a place on the road, and the side of the exit lane the rig is already in (0 for none) */
export interface RouteStart extends Goal { side?: number }
/** `cost` is the route's travel time in seconds (at the posted limit, plus any delays); `distance` its physical length. */
export interface Route { trans: Trans[]; goal: Goal; cost: number; distance: number; diverted?: boolean }
/** a route through a waypoint: `via` is the place on the road it passes, and `goal` is where it ends (`via` itself with no goal) */
export interface ViaRoute extends Route { via: Goal }
/** `id` is stable across builds: road, carriageway (f/r) and distance along the carriageway in metres, e.g. `cam-polar-express-f-10400`. */
export interface Camera { id: string; seg: Seg; s: number; x: number; y: number }
/** A road under an inspected point: its carriageway, where that goes, the posted limit there and the carriageway's cameras. */
export interface RoadInspection { kind: 'road'; seg: Seg; road: string; carriageway: string; towards: string | null; limit: number; cameras: Camera[]; x: number; y: number }
/** A facility under an inspected point, by its stable ID, with what a driver can use there. */
/** `where`, when given, is shown under the name instead of the kind of facility. */
export interface FacilityInspection { kind: 'facility'; id: string; name: string; facility: FacilityKind; where?: string; services: string[]; x: number; y: number }
/**
 * Lanes closed by roadworks or an incident: the carriageway, which lanes (0 is the left lane) are closed and open, and
 * a line saying so. (x, y) is its middle, for a marker; `extent` the closed stretch of each section it covers.
 */
export interface ClosureInspection {
  kind: 'roadworks' | 'incident'; incident?: 'breakdown' | 'accident' | 'roadblock';
  road: string; carriageway: string; towards: string | null;
  lanes: number; closed: number[]; open: number[]; status: string;
  x: number; y: number; extent: { seg: Seg; s0: number; s1: number }[];
}
/** what Network.inspect finds under a world point */
export type Inspection = RoadInspection | FacilityInspection | ClosureInspection;

/** the next exit ahead on a carriageway: where it goes, how far ahead (metres) and where it leaves the carriageway */
export interface NextExit { trans: Trans; label: string; kind: Trans['kind']; side: 1 | -1; d: number; x: number; y: number }

/** "Right lane closed", "2 left lanes closed", "Lanes 2–3 of 4 closed": lane 0 is the left lane */
export function closedLanesText(closed: number[], lanes: number): string {
  const n = closed.length;
  if (n >= lanes) return 'All lanes closed';
  const run = closed.every((l, i) => i === 0 || l === closed[i - 1] + 1);
  const side = run && closed[0] === 0 ? 'left' : run && closed[n - 1] === lanes - 1 ? 'right' : null;
  if (side) return n === 1 ? `${side[0].toUpperCase()}${side.slice(1)} lane closed` : `${n} ${side} lanes closed`;
  return `Lane${n === 1 ? '' : 's'} ${closed.map((l) => l + 1).join(', ')} of ${lanes} closed`;
}
/** how close to a fuel stop's or a lay-by's middle an inspected point counts as on it */
const FACILITY_REACH = 260, LAYBY_REACH = 150, HQ_REACH = 300;
/** A pair of stations joined by more than one genuinely different route (ADR 0001). */
export interface Corridor { stations: [string, string] }
/** an axis-aligned world rectangle */
/**
 * One route offered in a route comparison. `start` is where it begins (which departure, for a rig at a station gate);
 * `mainRoad` the road it drives furthest on; `roads` the roads it drives, in order; `passThrough` the stations it docks
 * at on the way; `cameras` and `facilities` (fuel stops and Fuel & Repair) those on the carriageways it drives, in order.
 */
export interface RouteOption {
  name: string; start: Goal; route: Route; mainRoad: string; roads: string[]; passThrough: Station[];
  cameras: Camera[]; facilities: Services[];
}
/**
 * What a compared route optimises (#55). `fastest`: legal travel time (the sat-nav default). `shortest`: distance.
 * `shortest` ignores docking time (the card shows it). `congestion`: travel time with live closures and queues, as the sat-nav reroutes. `safest`: travel time plus penalties
 * for hazards anyone on the road can see: closed lanes, incident and roadworks cordons, queues and lane drops. No route
 * cost ever reads cargo, contracts or police cases.
 */
export type RoutePolicy = 'fastest' | 'shortest' | 'congestion' | 'safest';
export const ROUTE_POLICIES: readonly RoutePolicy[] = ['fastest', 'shortest', 'congestion', 'safest'];
/** seconds the safest route adds for a lane drop it drives through */
export const SAFETY_LANE_DROP = 6;
/** One route offered for a policy, with what it costs in time and distance whatever it optimised. */
export interface PolicyRoute { policy: RoutePolicy; route: Route; start: Goal; time: number; distance: number; passThroughTime: number }
export interface Bounds { x0: number; y0: number; x1: number; y1: number; w: number; h: number }
/** how far the map extent reaches past the outermost road edge: room for a station disc and its label */
export const MAP_MARGIN = 1800;

/** Seconds a rig waits for dock clearance when it passes through a station before it is sent on towards its goal. */
export const PASS_THROUGH_DWELL = 20;
/** Seconds a docking pass-through adds to a route: slowing into the dock, stopping, the clearance wait and pulling away again. */
export const PASS_THROUGH_TIME = PASS_THROUGH_DWELL + 6;
/** seconds the router adds for turning into a repair bay, so it only routes through one when the bay is the goal */
export const REPAIR_BAY_TIME = 60;
/** Seconds of delay the router expects from each stopped vehicle in a substantial queue. */
export const JAM_DELAY = 3;
/** the states of a ship that is in the traffic, moving or not, rather than parked, fuelling or pulling out */
const ON_ROAD: ReadonlySet<string> = new Set(['drive', 'held', 'stopped', 'broken', 'crashed']);

export const GREEN = 0x1d7a4c, BLUE = 0x1f5fb8, POLICE = 0x283a8f;

export class Signal {
  t: number;
  phases = [
    { g: 0, st: 'G', d: 15 }, { g: 0, st: 'A', d: 3 }, { g: -1, st: 'R', d: 2.5 },
    { g: 1, st: 'G', d: 9 }, { g: 1, st: 'A', d: 3 }, { g: -1, st: 'R', d: 2.5 },
  ];
  total: number;
  constructor(public id: number, public x: number, public y: number) {
    this.total = this.phases.reduce((a, p) => a + p.d, 0);
    this.t = Math.random() * this.total;
  }
  state(group: number): 'G' | 'A' | 'R' {
    let tt = this.t % this.total;
    for (const p of this.phases) {
      if (tt < p.d) return p.g === group ? (p.st as 'G' | 'A') : 'R';
      tt -= p.d;
    }
    return 'R';
  }
}

let SEG_ID = 0;
export class Seg {
  id = SEG_ID++;
  aux: Aux[] = [];
  stops: Stop[] = [];
  outs: Trans[] = [];
  endT: Trans | null = null;
  /** a hard shoulder on the outer side, one lane wide */
  shoulder = false;
  /** width of the single emergency lane on the median side (super-spaceways only); 0 where there is none */
  emergencyW = 0;
  veh: any[] = [];
  arrStation: Station | null = null;
  depStation: Station | null = null;
  despawn = false;
  freeLat = false;
  laneW = LW;
  svc: Services | null = null;
  bay: RepairBay | null = null;
  /** the Police HQ this road belongs to (its ramps and yard) */
  hq: PoliceHQ | null = null;
  limits: Int8Array = new Int8Array(1);
  road = '';
  /** closed lanes; `warn` is how far before s0 a signed closure already counts as closed, for merging and spawning */
  /** `wave`: an officer is managing the queue at this closure (#71), so a ship stopped at its cones is let across at once */
  blocks: { lane: number; s0: number; s1: number; inc: unknown; warn?: number; wave?: boolean }[] = [];
  localOK = false;
  /** a motorway within this distance of a station centre is posted at 3 */
  stationZone = 3300;
  density = 1;
  trucky = false;
  /** lanes dropped on the outer side at the end of this section / gained at its start */
  drop = 0;
  gain = 0;
  /** neighbouring sections of the same carriageway */
  prev: Seg | null = null;
  next: Seg | null = null;
  constructor(public name: string, public path: Path, public lanes: number, public kind: SegKind, public level = 0, public limit = 5) {}
  get len(): number { return this.path.len; }
  laneLat(i: number): number { return (i - (this.lanes - 1) / 2) * this.laneW; }
  get shoulderW(): number { return this.shoulder ? LW : 0; }
  /** from the path to the median-side edge of the surface, the emergency lane included */
  get innerHalf(): number { return (this.lanes * this.laneW) / 2 + this.emergencyW; }
  /** from the path to the outer edge of the surface, the shoulder included */
  get outerHalf(): number { return (this.lanes * this.laneW) / 2 + this.shoulderW; }
  /** the strip at a lane position, or null where there is none (a slip road or lay-by there is an aux zone, not a strip) */
  stripAt(lane: number): StripKind | null {
    if (Number.isInteger(lane) && lane >= 0 && lane < this.lanes) return 'running';
    if (lane === -1 && this.emergencyW > 0) return 'emergency';
    if (lane === this.lanes && this.shoulder) return 'shoulder';
    return null;
  }
  /** every strip across this section, median side first */
  strips(): Strip[] {
    const out: Strip[] = [];
    if (this.emergencyW > 0) out.push({ kind: 'emergency', lane: -1, lat: -this.innerHalf + this.emergencyW / 2, w: this.emergencyW });
    for (let i = 0; i < this.lanes; i++) out.push({ kind: 'running', lane: i, lat: this.laneLat(i), w: this.laneW });
    if (this.shoulder) out.push({ kind: 'shoulder', lane: this.lanes, lat: this.outerHalf - this.shoulderW / 2, w: this.shoulderW });
    return out;
  }
  /** whether a vehicle doing `use` may occupy the strip at this lane position */
  admits(lane: number, use: StripUse): boolean {
    const kind = this.stripAt(lane);
    return kind !== null && STRIP_ACCESS[use].may.includes(kind);
  }
  /** the lane position of this section's strip of a kind, or null if it has none (any running lane counts as 0) */
  stripLane(kind: StripKind): number | null {
    if (kind === 'running') return 0;
    return kind === 'emergency' ? (this.emergencyW > 0 ? -1 : null) : this.shoulder ? this.lanes : null;
  }
  /**
   * The lane positions a vehicle doing `use` moves through, one strip at a time, to reach the strip it heads for; empty
   * if it is there already, null if this section has no such strip or the way crosses one the use may not enter.
   * Through traffic heads back to the nearest running lane.
   */
  stripPath(from: number, use: StripUse): number[] | null {
    if (this.stripAt(from) === null) return null;
    const target = STRIP_ACCESS[use].target;
    let to: number;
    if (target === 'running') to = Math.max(0, Math.min(this.lanes - 1, from));
    else { const l = this.stripLane(target); if (l === null) return null; to = l; }
    const out: number[] = [];
    for (let l = from; l !== to; ) { l += Math.sign(to - l); if (!this.admits(l, use)) return null; out.push(l); }
    return out;
  }
  /**
   * The lane a vehicle at lane `lane` and lateral position `lat` of section `from` continues in on this section, after
   * a join: the same reserved strip if this section has one, otherwise the nearest running lane.
   */
  laneAcross(from: Seg, lane: number, lat: number): number {
    const kind = from.stripAt(lane);
    if (kind === 'emergency' || kind === 'shoulder') { const l = this.stripLane(kind); if (l !== null) return l; }
    let best = 0, bd = Infinity;
    for (let i = 0; i < this.lanes; i++) { const d = Math.abs(this.laneLat(i) - lat); if (d < bd) { bd = d; best = i; } }
    return best;
  }
  auxAt(s: number, side: number): Aux | null {
    for (const a of this.aux) if (a.side === side && s >= a.s0 - 1 && s <= a.s1 + 1) return a;
    return null;
  }
  limitAt(s: number): number {
    const i = Math.max(0, Math.min(this.limits.length - 1, Math.floor(s / 100)));
    return this.limits[i] || this.limit;
  }
  /**
   * The closures ahead of s within range: this section's, then those of the sections after it, moved into this section's
   * coordinates (lane i continues as lane i over a join). A closure starting at s = 0 only carries on one from the section
   * before, so it is left out: it is no new obstacle, and traffic already inside the cordon must not stop at the join.
   */
  blocksAhead(s: number, range: number): Seg['blocks'] {
    let out = this.blocks, off = this.len;
    for (let seg = this.next; seg && off < s + range; off += seg.len, seg = seg.next) {
      for (const b of seg.blocks) {
        if (b.s0 <= 0) continue;
        if (out === this.blocks) out = [...out];
        out.push({ ...b, s0: b.s0 + off, s1: b.s1 + off });
      }
    }
    return out;
  }
}

/** a lower-case, hyphenated form of a name, for stable IDs */
export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const dirv = (h: number) => ({ x: Math.cos(h), y: Math.sin(h) });

export class Network {
  segs: Seg[] = [];
  trans: Trans[] = [];
  stations: Station[] = [];
  signals: Signal[] = [];
  services: Services[] = [];
  laybys: Layby[] = [];
  policeHQs: PoliceHQ[] = [];
  signs: Sign[] = [];
  limitSigns: LimitSign[] = [];
  crossings: Crossing[] = [];
  cameras: Camera[] = [];
  roads: Road[] = [];
  corridors: Corridor[] = [];
  spawnSegs: { seg: Seg; rate: number; mitesOnly: boolean }[] = [];
  byId: Record<string, Station> = {};

  /** `build` false gives an empty network, for fixtures such as `Network.spacewayFixture()` */
  constructor(build = true) { if (build) this.build(); }

  private seg(name: string, path: Path, lanes: number, kind: SegKind, level = 0, limit = 5): Seg {
    const s = new Seg(name, path, lanes, kind, level, limit);
    this.segs.push(s);
    return s;
  }
  private addT(t: Omit<Trans, 'id'>): Trans {
    // the emergency lane runs along the median edge: nothing may leave or join a carriageway across it
    if (t.side < 0 && ((t.type === 'exit' && t.from.emergencyW) || (t.type === 'merge' && t.to.emergencyW))) {
      throw new Error(`${t.from.name}: no median-side ${t.type} across an emergency lane`);
    }
    const tr = { ...t, id: this.trans.length } as Trans;
    this.trans.push(tr);
    t.from.outs.push(tr);
    return tr;
  }
  /**
   * A dual carriageway along a centre path. Each direction is a chain of sections with their own lane
   * count, joined end-to-end; the median edge stays fixed so lane i continues as lane i and lanes are
   * added or dropped on the outer (slow) side.
   */
  private road(name: string, ctrl: Pt[], pF: LaneProfile, pR: LaneProfile, kind: SegKind = 'motorway', median = MEDIAN, emergencyW = 0): Road {
    const c = new Path(catmull(ctrl, 24));
    const norm = (p: LaneProfile): [number, number][] => (typeof p === 'number' ? [[1, p]] : p);
    const chain = (dir: 1 | -1, prof: [number, number][]): Seg[] => {
      const segs: Seg[] = [];
      let f0 = 0;
      for (const [f1, n] of prof) {
        const a = dir > 0 ? f0 * c.len : (1 - f1) * c.len, b = dir > 0 ? f1 * c.len : (1 - f0) * c.len;
        const pts = c.pts(a, b, dir * (median / 2 + emergencyW + (n * LW) / 2), 12);
        if (dir < 0) pts.reverse();
        const s = this.seg(name + (dir > 0 ? ' F' : ' R'), new Path(pts), n, kind);
        s.road = name;
        if (kind === 'motorway') s.shoulder = true;
        s.emergencyW = emergencyW;
        segs.push(s);
        f0 = f1;
      }
      for (let i = 0; i + 1 < segs.length; i++) {
        const A = segs[i], B = segs[i + 1];
        A.next = B; B.prev = A;
        A.endT = this.addT({ type: 'end', from: A, fromS: A.len, to: B, toS: 0, side: 1, latShift: ((A.lanes - B.lanes) * LW) / 2, label: name, kind: 'link', dir: 'S' });
        if (A.lanes > B.lanes) A.drop = A.lanes - B.lanes;
        else if (B.lanes > A.lanes) B.gain = B.lanes - A.lanes;
      }
      return segs;
    };
    const f = chain(1, norm(pF)), r = chain(-1, norm(pR));
    const len = (ss: Seg[]) => ss.reduce((a, s) => a + s.len, 0);
    const rd: Road = { name, c, f, r, fLen: len(f), rLen: len(r) };
    this.roads.push(rd);
    return rd;
  }
  private boundsCache: Bounds | null = null;
  /**
   * The map extent: every segment's geometry (with its lane width) plus MAP_MARGIN. The sat-nav texture and the sector
   * map both use it, so no road is ever cut off at the edge. The network is static once built, so it is computed once.
   */
  bounds(): Bounds {
    if (this.boundsCache) return this.boundsCache;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const seg of this.segs) {
      const half = Math.max(seg.innerHalf, seg.outerHalf);
      x0 = Math.min(x0, seg.path.minX - half); x1 = Math.max(x1, seg.path.maxX + half);
      y0 = Math.min(y0, seg.path.minY - half); y1 = Math.max(y1, seg.path.maxY + half);
    }
    x0 -= MAP_MARGIN; y0 -= MAP_MARGIN; x1 += MAP_MARGIN; y1 += MAP_MARGIN;
    return (this.boundsCache = { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 });
  }
  /** (section, local s) for a distance along a chained carriageway */
  private locate(segs: Seg[], s: number): { seg: Seg; s: number } {
    let i = 0;
    while (i < segs.length - 1 && s > segs[i].len) { s -= segs[i].len; i++; }
    return { seg: segs[i], s };
  }
  /** nearest point on any section of a carriageway */
  private nearestIn(segs: Seg[], x: number, y: number): { seg: Seg; s: number } {
    let best = segs[0], bs = 0, bd = Infinity;
    for (const seg of segs) { const n = seg.path.nearest(x, y); if (n.d < bd) { bd = n.d; best = seg; bs = n.s; } }
    return { seg: best, s: bs };
  }
  /** a point at s on seg, walking into the neighbouring section when s falls off either end */
  place(seg: Seg, s: number): { seg: Seg; s: number } {
    while (s < 0 && seg.prev) { seg = seg.prev; s += seg.len; }
    while (s > seg.len && seg.next) { s -= seg.len; seg = seg.next; }
    return { seg, s };
  }
  /** where section `to` starts, measured from the start of `from` along their carriageway; null if it is on another one */
  offset(from: Seg, to: Seg): number | null {
    let d = 0;
    for (let seg: Seg | null = from; seg; seg = seg.next) { if (seg === to) return d; d += seg.len; }
    d = 0;
    for (let seg = from.prev; seg; seg = seg.prev) { d -= seg.len; if (seg === to) return d; }
    return null;
  }
  /** where the carriageway of seg begins, measured from the start of seg */
  chainStart(seg: Seg): number {
    let d = 0;
    for (let up = seg.prev; up; up = up.prev) d -= up.len;
    return d;
  }
  /** the sections of seg's carriageway touched by [a, b], measured from the start of seg: upstream first, each with where it starts */
  span(seg: Seg, a: number, b: number): { seg: Seg; off: number }[] {
    let off = 0;
    while (a < off && seg.prev) { seg = seg.prev; off -= seg.len; }
    const out: { seg: Seg; off: number }[] = [];
    for (let at: Seg | null = seg; at && off < b; off += at.len, at = at.next) if (off + at.len > a) out.push({ seg: at, off });
    return out;
  }
  auxPt(seg: Seg, s: number, side: number): Pose {
    return seg.path.at(s, seg.laneLat(side > 0 ? seg.lanes : -1));
  }
  private ramp(from: Seg, sExit: number, sideFrom: 1 | -1, to: Seg, sMerge: number, sideTo: 1 | -1, k: number,
    o: { level: number; limit: number; label: string; kind: Trans['kind']; dir: Trans['dir']; uturn?: number; decel?: number; accel?: number }): Seg {
    const p0 = this.auxPt(from, sExit, sideFrom), p3 = this.auxPt(to, sMerge, sideTo);
    const chord = Math.hypot(p3.x - p0.x, p3.y - p0.y);
    const c = o.uturn ?? chord * k;
    const d0 = dirv(p0.h), d3 = dirv(p3.h);
    const pts = bezier(p0, { x: p0.x + d0.x * c, y: p0.y + d0.y * c }, { x: p3.x - d3.x * c, y: p3.y - d3.y * c }, p3, 140);
    const r = this.seg(`${from.road} ramp ${o.label}`, new Path(pts), 1, 'ramp', o.level, o.limit);
    const ax: Aux = { side: sideFrom, s0: sExit - (o.decel ?? 900), s1: sExit, type: 'exit' };
    from.aux.push(ax);
    const te = this.addT({ type: 'exit', from, fromS: sExit, to: r, toS: 0, side: sideFrom, latShift: 0, label: o.label, kind: o.kind, dir: o.dir, aux: ax });
    ax.trans = te;
    const am: Aux = { side: sideTo, s0: sMerge, s1: sMerge + (o.accel ?? 560), type: 'merge' };
    to.aux.push(am);
    const tm = this.addT({ type: 'merge', from: r, fromS: r.len, to, toS: sMerge, side: sideTo, latShift: 0, label: to.road, kind: 'link', dir: 'S', aux: am });
    am.trans = tm;
    r.endT = tm;
    return r;
  }
  private station(id: string, name: string, kind: string, x: number, y: number, color: number): Station {
    const st: Station = { id, name, kind, x, y, color, arr: [], dep: [] };
    this.stations.push(st);
    this.byId[id] = st;
    return st;
  }
  private gates(r: Road, start: Station, end: Station, rate: number) {
    const f0 = r.f[0], fN = r.f[r.f.length - 1], r0 = r.r[0], rN = r.r[r.r.length - 1];
    f0.depStation = start; start.dep.push(f0);
    rN.arrStation = start; start.arr.push(rN);
    r0.depStation = end; end.dep.push(r0);
    fN.arrStation = end; end.arr.push(fN);
    this.spawnSegs.push({ seg: f0, rate, mitesOnly: false }, { seg: r0, rate, mitesOnly: false });
  }
  private uturn(a: Seg, sA: number, bs: Seg[], label: string) {
    const p = a.path.at(sA);
    const { seg: b, s: sB } = this.nearestIn(bs, p.x, p.y);
    // the loop's handles grow with the span between the two outer edges, so it stays a loop over a super-spaceway
    const q0 = this.auxPt(a, sA, 1), q3 = this.auxPt(b, sB, 1);
    const handle = Math.max(430, 0.9 * Math.hypot(q3.x - q0.x, q3.y - q0.y));
    const r = this.ramp(a, sA, 1, b, sB, 1, 0, { level: 2, limit: 2, label, kind: 'uturn', dir: 'U', uturn: handle, decel: 650 });
    const t = a.outs[a.outs.length - 1];
    this.signs.push({ ...this.place(a, sA - 1300), kind: 'gantry', side: 1, panels: [{ side: 'R', color: GREEN, title: 'Turn back', sub: `to ${label}  1.3 km`, arrow: 'U' }] });
    this.signs.push({ seg: a, s: sA + 60, kind: 'side', side: 1, panels: [{ side: 'R', color: GREEN, title: 'Turn back', sub: label, arrow: 'U' }] });
    return { r, t };
  }
  /**
   * A fuel stop on the outer side of host: exit at s0, an entry road to the pumps, an exit road merging back. With
   * `repair` the entry also forks to a repair bay beside the pumps, which merges back onto host after the pumps do.
   */
  private servicesAt(host: Seg, s0: number, pumps: number, name: string, repair = false) {
    const laneW = 30, W = pumps * laneW;
    const latC = host.laneLat(host.lanes) + LW / 2 + 80 + W / 2;
    const a = s0 + 330, b = a + 340;
    const pa = host.path.at(a, latC), pb = host.path.at(b, latC);
    const ps = this.seg(name + ' pumps', new Path([pa, pb]), pumps, 'services', 0, 2);
    ps.laneW = laneW; ps.freeLat = true; ps.road = name;
    const hP = Math.atan2(pb.y - pa.y, pb.x - pa.x);
    const p0 = this.auxPt(host, s0, 1);
    const d1 = Math.hypot(pa.x - p0.x, pa.y - p0.y) * 0.42;
    const entry = this.seg(name + ' in', new Path(bezier(p0, { x: p0.x + Math.cos(p0.h) * d1, y: p0.y + Math.sin(p0.h) * d1 }, { x: pa.x - Math.cos(hP) * d1, y: pa.y - Math.sin(hP) * d1 }, pa, 60)), 1, 'ramp', 0, 3);
    entry.road = name;
    const te = this.exitTo(host, s0, 1, 650, entry, name, 'services');
    entry.endT = this.addT({ type: 'end', from: entry, fromS: entry.len, to: ps, toS: 0, side: 1, latShift: 0, label: name, kind: 'link', dir: 'S' });
    const m = b + 330;
    const p3 = this.auxPt(host, m, 1);
    const d2 = Math.hypot(p3.x - pb.x, p3.y - pb.y) * 0.42;
    const exitR = this.seg(name + ' out', new Path(bezier(pb, { x: pb.x + Math.cos(hP) * d2, y: pb.y + Math.sin(hP) * d2 }, { x: p3.x - Math.cos(p3.h) * d2, y: p3.y - Math.sin(p3.h) * d2 }, p3, 60)), 1, 'ramp', 0, 3);
    exitR.road = name;
    ps.endT = this.addT({ type: 'end', from: ps, fromS: ps.len, to: exitR, toS: 0, side: 1, latShift: 0, label: name, kind: 'link', dir: 'S' });
    this.mergeOnto(exitR, host, m, 1, 560);
    const mid = host.path.at((a + b) / 2, latC);
    const id = `services:${slug(name)}`;
    const svc: Services = { id, kind: repair ? 'fuel-repair' : 'fuel', name, size: pumps, host, seg: ps, pumps: [], waitS: 26, pumpS: 205, exit: te, x: mid.x, y: mid.y, h: hP, bay: null };
    for (let i = 0; i < pumps; i++) svc.pumps.push({ lane: i, occ: null });
    ps.svc = svc; te.svc = svc;
    this.services.push(svc);
    if (repair) {
      // the bay runs beside the pumps on the far side, then has its own road back, merging after the pumps' merge
      const latB = latC + W / 2 + 52, ba = a + 150, bb = b + 100;
      const q0 = host.path.at(ba, latB), q1 = host.path.at(bb, latB);
      const dIn = Math.hypot(q0.x - pa.x, q0.y - pa.y) * 0.42;
      const inPts = bezier(pa, { x: pa.x + Math.cos(hP) * dIn, y: pa.y + Math.sin(hP) * dIn }, { x: q0.x - Math.cos(hP) * dIn, y: q0.y - Math.sin(hP) * dIn }, q0, 30);
      const bay = this.seg(name + ' repair bay', new Path([...inPts, q1]), 1, 'services', 0, 1);
      bay.laneW = 34; bay.road = name;
      const fork = this.addT({ type: 'end', from: entry, fromS: entry.len, to: bay, toS: 0, side: 1, latShift: 0, label: `${name} repair bay`, kind: 'link', dir: 'S', pen: REPAIR_BAY_TIME });
      fork.svc = svc;
      const m2 = m + 900;
      const p4 = this.auxPt(host, m2, 1);
      const d3 = Math.hypot(p4.x - q1.x, p4.y - q1.y) * 0.42;
      const bayOut = this.seg(name + ' repair out', new Path(bezier(q1, { x: q1.x + Math.cos(hP) * d3, y: q1.y + Math.sin(hP) * d3 }, { x: p4.x - Math.cos(p4.h) * d3, y: p4.y - Math.sin(p4.h) * d3 }, p4, 60)), 1, 'ramp', 0, 3);
      bayOut.road = name;
      bay.endT = this.addT({ type: 'end', from: bay, fromS: bay.len, to: bayOut, toS: 0, side: 1, latShift: 0, label: name, kind: 'link', dir: 'S' });
      this.mergeOnto(bayOut, host, m2, 1, 560);
      const stopS = bay.len - 60, sp = bay.path.at(stopS);
      svc.bay = { id: `${id}:bay`, facility: svc, seg: bay, stopS, x: sp.x, y: sp.y, h: sp.h };
      bay.bay = svc.bay;
    }
    const big = pumps > 2;
    const title = repair ? FACILITY_NAME['fuel-repair'] : big ? 'Fuel & services' : FACILITY_NAME.fuel;
    this.signs.push({ ...this.place(host, s0 - 1500), kind: 'gantry', side: 1, panels: [{ side: 'R', color: BLUE, title, sub: `${name}  1 km`, arrow: 45, icon: repair ? 'repair' : 'fuel' }] });
    this.signs.push({ seg: host, s: s0 + 50, kind: 'side', side: 1, panels: [{ side: 'R', color: BLUE, title: repair ? FACILITY_NAME['fuel-repair'] : 'Fuel', sub: name, arrow: 45, icon: repair ? 'repair' : 'fuel' }] });
    return svc;
  }
  private laybyAt(seg: Seg, s0: number) {
    if (s0 < 900 || s0 + 540 > seg.len - 900) return;
    // keep clear of exits, merges and other lay-bys on the same side
    if (seg.aux.some((a) => a.side === 1 && s0 < a.s1 + 70 && s0 + 540 > a.s0 - 70)) return;
    const aux: Aux = { side: 1, s0, s1: s0 + 540, type: 'layby', slots: [] };
    // three berths, a long rig apart, with room before the first to turn in and after the last to move out (#126)
    for (let i = 0; i < 3; i++) aux.slots!.push({ s: s0 + 200 + i * 120, occ: null });
    seg.aux.push(aux);
    const p = seg.path.at(s0 + 270, seg.laneLat(seg.lanes));
    const name = `${seg.road} lay-by ${this.laybys.filter((l) => l.seg.road === seg.road).length + 1}`;
    const id = `layby:${slug(name.replace(' lay-by', ''))}`;
    // a few hitch-hikers wait at most lay-bys; more drift in over time after a pickup
    const waiting = Math.random() < 0.25 ? 0 : 1 + Math.floor(Math.random() * 3);
    this.laybys.push({ id, seg, aux, x: p.x, y: p.y, h: p.h, name, waiting, refillT: 0 });
    this.signs.push({ ...this.place(seg, s0 - 500), kind: 'side', side: 1, panels: [{ side: 'R', color: BLUE, title: FACILITY_NAME.layby, sub: 'Passengers · 500 m', arrow: 45, icon: 'P' }] });
  }
  private crossing(r: Road, x: number, y: number, name: string) {
    const sc = r.c.nearest(x, y).s;
    const p = r.c.at(sc);
    const ph = p.h + Math.PI / 2;
    const L = 2800;
    const av = this.road(name, [{ x: p.x - Math.cos(ph) * L, y: p.y - Math.sin(ph) * L }, p, { x: p.x + Math.cos(ph) * L, y: p.y + Math.sin(ph) * L }], 2, 2, 'avenue', 30);
    const avF = av.f[0], avR = av.r[0];
    avF.limit = avR.limit = 3;
    avF.despawn = avR.despawn = true;
    this.spawnSegs.push({ seg: avF, rate: 2.4, mitesOnly: true }, { seg: avR, rate: 2.4, mitesOnly: true });
    const sig = new Signal(this.signals.length, p.x, p.y);
    this.signals.push(sig);
    const main = [this.nearestIn(r.f, p.x, p.y), this.nearestIn(r.r, p.x, p.y)];
    // from the road's centre line to the outer edge of the wider carriageway, the shoulder included
    const halfMain = Math.max(...main.map((m) => m.seg.path.nearest(p.x, p.y).d + m.seg.outerHalf)) + 6;
    const halfAve = 15 + 2 * LW + 6;
    const lights: Crossing['lights'] = [];
    for (const m of main) {
      const s = m.s - halfAve - 16;
      m.seg.stops.push({ s, kind: 'signal', sig, group: 0 });
      lights.push({ seg: m.seg, s, group: 0 });
    }
    for (const seg of [avF, avR]) {
      const s = seg.path.nearest(p.x, p.y).s - halfMain - 16;
      seg.stops.push({ s, kind: 'signal', sig, group: 1 });
      lights.push({ seg, s, group: 1 });
    }
    const a = { x: Math.cos(p.h), y: Math.sin(p.h) }, b = { x: Math.cos(ph), y: Math.sin(ph) };
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => ({ x: p.x + a.x * halfAve * i + b.x * halfMain * j, y: p.y + a.y * halfAve * i + b.y * halfMain * j }));
    this.crossings.push({ x: p.x, y: p.y, h: p.h, sig, corners, lights });
    for (const m of main) {
      this.signs.push({ ...this.place(m.seg, m.s - 700), kind: 'side', side: 1, panels: [{ side: 'R', color: 0x8a5a14, title: 'Traffic lights', sub: name, arrow: null, icon: 'lights' }] });
    }
  }
  /**
   * Signs for a stack interchange on a carriageway with two outer-side exits in a row: the left turn's flyover first,
   * then the right turn. Two advance gantries, then a side sign at each exit. The gantry's right panel names the first
   * exit, its left panel the second, so the panels read in the order the exits come.
   */
  private interchangeSigns(seg: Seg, first: Trans, second: Trans, through: string) {
    for (const back of SPACEWAY_SIGN_ADVANCE) {
      const s = first.fromS - back;
      this.signs.push({ ...this.place(seg, s), kind: 'gantry', side: 1, panels: [
        { side: 'L', color: GREEN, title: second.label, sub: `2nd exit right  ${dist(second.fromS - s)}`, arrow: 45 },
        { side: 'C', color: GREEN, title: through, sub: 'Straight on', arrow: 0 },
        { side: 'R', color: GREEN, title: first.label, sub: `Exit right  ${dist(first.fromS - s)}`, arrow: 45 },
      ] });
    }
    this.signs.push({ seg, s: first.fromS + 50, kind: 'side', side: 1, panels: [{ side: 'R', color: GREEN, title: first.label, sub: `${second.label} · next exit`, arrow: 45 }] });
    this.signs.push({ seg, s: second.fromS + 50, kind: 'side', side: 1, panels: [{ side: 'R', color: GREEN, title: second.label, arrow: 45 }] });
  }

  /** A level-0 slip road along a bezier whose ends leave and arrive along the carriageways they join (`c0`, `c3`: handle lengths). */
  private slip(name: string, p0: Pose, c0: number, p3: Pose, c3: number, limit: number): Seg {
    const d0 = dirv(p0.h), d3 = dirv(p3.h);
    const pts = bezier(p0, { x: p0.x + d0.x * c0, y: p0.y + d0.y * c0 }, { x: p3.x - d3.x * c3, y: p3.y - d3.y * c3 }, p3, 140);
    return this.seg(name, new Path(pts), 1, 'ramp', 0, limit);
  }

  /**
   * Kestrel Link: a 2-lane link road from a gate at Kestrel Station north to a grade-separated junction near the middle of
   * Polar Express, with all four turns. The right turns are level slip roads on the outer sides: the link's northbound
   * carriageway drops its outer lane and carries on as the slip to Polar Express east, and the slip from Polar Express east
   * becomes the link's southbound carriageway. The left turns leave and join on the inner sides and fly over Polar
   * Express, as at the central interchange.
   */
  private kestrelLink(kestrel: Station, polar: Road, harbor: Station, glacier: Station) {
    const link = this.road('Kestrel Link', [{ x: 900, y: -17000 }, { x: 900, y: -17950 }, { x: 900, y: -18900 }], 2, 2);
    const north = link.f[0], south = link.r[0];
    for (const seg of [north, south]) { seg.limit = 4; seg.stationZone = 1800; seg.localOK = true; }
    north.depStation = kestrel; kestrel.dep.push(north);
    south.arrStation = kestrel; kestrel.arr.push(south);
    this.spawnSegs.push({ seg: north, rate: 2.4, mitesOnly: false });
    const east = polar.f[0], west = polar.r[0];
    const sE = east.path.nearest(900, -19400).s, sW = west.path.nearest(900, -19400).s;

    // right turn north → Polar Express east: the outer lane drops and lane 0 carries on into the slip road
    const mE = sE + 1300;
    const toEast = this.slip(`Kestrel Link ramp ${glacier.name}`, north.path.at(north.len, north.laneLat(0)), 250, this.auxPt(east, mE, 1), 900, 3);
    north.drop = north.lanes - toEast.lanes; north.next = toEast; toEast.prev = north;
    north.endT = this.addT({ type: 'end', from: north, fromS: north.len, to: toEast, toS: 0, side: 1, latShift: ((north.lanes - toEast.lanes) * LW) / 2, label: glacier.name, kind: 'link', dir: 'S' });
    this.mergeOnto(toEast, east, mE, 1, 560);

    // right turn Polar Express east → south: the slip road becomes the link's southbound carriageway, gaining its outer lane
    const xE = sE - 1400;
    const fromEast = this.slip(`Polar Express ramp ${kestrel.name}`, this.auxPt(east, xE, 1), 900, south.path.at(0, south.laneLat(0)), 250, 3);
    this.exitTo(east, xE, 1, 900, fromEast, kestrel.name, 'jct');
    south.gain = south.lanes - fromEast.lanes; fromEast.next = south; south.prev = fromEast;
    fromEast.endT = this.addT({ type: 'end', from: fromEast, fromS: fromEast.len, to: south, toS: 0, side: 1, latShift: ((fromEast.lanes - south.lanes) * LW) / 2, label: link.name, kind: 'link', dir: 'S' });

    // left turns, on the inner sides, over Polar Express
    const xN = north.len - TAPER - 60;
    this.ramp(north, xN, -1, west, sW + 1300, -1, 0.55, { level: 2, limit: 3, label: harbor.name, kind: 'jct', dir: 'L', decel: 500 });
    this.ramp(west, sW - 1300, -1, south, TAPER + 100, -1, 0.55, { level: 3, limit: 3, label: kestrel.name, kind: 'jct', dir: 'L' });

    // signs, as at other junctions: two gantries ahead of each exit from Polar Express, and a side sign at it
    const exitTo = (seg: Seg) => seg.outs.find((t) => t.type === 'exit' && t.to.name.includes('ramp') && t.label === kestrel.name)!;
    for (const [seg, through] of [[east, glacier], [west, harbor]] as const) {
      const t = exitTo(seg), side = t.side, panel = side > 0 ? 'R' : 'L', arrow = side * 45;
      for (const back of [2200, 1250]) this.signs.push({ ...this.place(seg, t.fromS - back), kind: 'gantry', side: 1, panels: [
        { side: 'C', color: GREEN, title: through.name, sub: `${polar.name} · Straight on`, arrow: 0 },
        { side: panel, color: GREEN, title: kestrel.name, sub: `${link.name} · Exit ${side > 0 ? 'right' : 'left'}  ${dist(back)}`, arrow },
      ] });
      this.signs.push({ seg, s: t.fromS + 50, kind: 'side', side, panels: [{ side: panel, color: GREEN, title: kestrel.name, sub: link.name, arrow }] });
    }
    // on the link: the route confirmation at the gate, a gantry before the split and a side sign at the left turn
    const toWest = north.outs.find((t) => t.type === 'exit')!;
    for (const s of [380, toWest.fromS - 700]) this.signs.push({ seg: north, s, kind: 'gantry', side: 1, panels: [
      { side: 'L', color: GREEN, title: harbor.name, sub: `${polar.name} west · Exit left  ${dist(toWest.fromS - s)}`, arrow: -45 },
      { side: 'R', color: GREEN, title: glacier.name, sub: `${polar.name} east · Keep right`, arrow: 45 },
    ] });
    this.signs.push({ seg: north, s: toWest.fromS + 50, kind: 'side', side: -1, panels: [{ side: 'L', color: GREEN, title: harbor.name, arrow: -45 }] });
    this.signs.push({ seg: toEast, s: 120, kind: 'side', side: 1, panels: [{ side: 'R', color: GREEN, title: glacier.name, arrow: 45 }] });
    return link;
  }

  /** a slip road leaving `from` at s on `side`, with an exit lane `decel` long before it */
  private exitTo(from: Seg, s: number, side: 1 | -1, decel: number, to: Seg, label: string, kind: Trans['kind']): Trans {
    const ax: Aux = { side, s0: s - decel, s1: s, type: 'exit' };
    from.aux.push(ax);
    return (ax.trans = this.addT({ type: 'exit', from, fromS: s, to, toS: 0, side, latShift: 0, label, kind, dir: side > 0 ? 'R' : 'L', aux: ax }));
  }
  /** the end of slip road `from` merging onto `to` at s on `side`, with a merge lane `accel` long */
  private mergeOnto(from: Seg, to: Seg, s: number, side: 1 | -1, accel: number): Trans {
    const am: Aux = { side, s0: s, s1: s + accel, type: 'merge' };
    to.aux.push(am);
    return (from.endT = am.trans = this.addT({ type: 'merge', from, fromS: from.len, to, toS: s, side, latShift: 0, label: to.road, kind: 'link', dir: 'S', aux: am }));
  }

  /**
   * Police HQ, on a short dead-end spur west of Kestrel Link. The link's southbound carriageway turns right into it; the
   * northbound one turns left into it on a flyover over the southbound carriageway. Both lead into a turning loop round
   * the HQ building, which leaves by a level slip road merging onto the southbound carriageway (towards Kestrel Station)
   * or by a flyover over both carriageways merging onto the northbound one (towards Polar Express).
   *
   * Everything sits clear of the link's own furniture: the northbound left turn's exit lane (s 740–1240) and the lane
   * drop in its last 600 m, the southbound left merge (s 700–1260) and the lane gain in its first 600 m.
   */
  private policeHQ(kestrel: Station, link: Road, polar: Road) {
    const north = link.f[0], south = link.r[0];
    const name = FACILITY_NAME['police-hq'], id = `hq:${kestrel.id}`;
    // in along the north side of the spur, round a turning loop at its west end, and back out along the south
    const loop = this.seg(name, new Path(catmull([{ x: 470, y: -17800 }, { x: 250, y: -17800 }, { x: 30, y: -17815 }, { x: -130, y: -17750 }, { x: 30, y: -17685 }, { x: 250, y: -17700 }, { x: 470, y: -17700 }], 16)), 1, 'services', 0, 2);
    loop.road = name;
    const yIn = loop.path.at(0), stopS = loop.len / 2, mid = loop.path.at(stopS);
    const h: PoliceHQ = { id, kind: 'police-hq', name, loop, stopS, segs: [loop], x: mid.x, y: mid.y, h: mid.h, where: `Off ${link.name}`, waysOut: [polar.name, kestrel.name] };
    this.policeHQs.push(h);
    // southbound: turn right into the spur
    const xS = 960;
    const fromSouth = this.slip(`${link.name} ramp ${name} south`, this.auxPt(south, xS, 1), 160, yIn, 200, 2);
    this.exitTo(south, xS, 1, 280, fromSouth, name, 'services');
    // northbound: turn left over the southbound carriageway
    const xN = 660;
    const fromNorth = this.slip(`${link.name} ramp ${name} north`, this.auxPt(north, xN, -1), 260, yIn, 260, 2);
    fromNorth.level = 2;
    this.exitTo(north, xN, -1, 300, fromNorth, name, 'services');
    for (const r of [fromSouth, fromNorth]) {
      r.road = name;
      r.endT = this.addT({ type: 'end', from: r, fromS: r.len, to: loop, toS: 0, side: 1, latShift: 0, label: name, kind: 'link', dir: 'S' });
      h.segs.push(r);
    }
    // out of the loop: towards Polar Express on a flyover over both carriageways, or level towards Kestrel Station
    const yOut = loop.path.at(loop.len);
    const toPolar = this.slip(`${name} ramp ${link.name} north`, yOut, 330, this.auxPt(north, 1000, 1), 330, 2);
    toPolar.level = 3;
    this.mergeOnto(toPolar, north, 1000, 1, 240);
    const toKestrel = this.slip(`${name} ramp ${kestrel.name}`, yOut, 200, this.auxPt(south, 1400, 1), 200, 2);
    this.mergeOnto(toKestrel, south, 1400, 1, 300);
    loop.endT = this.addT({ type: 'end', from: loop, fromS: loop.len, to: toPolar, toS: 0, side: 1, latShift: 0, label: polar.name, kind: 'link', dir: 'S' });
    this.addT({ type: 'end', from: loop, fromS: loop.len, to: toKestrel, toS: 0, side: 1, latShift: 0, label: kestrel.name, kind: 'link', dir: 'S' });
    for (const r of [toPolar, toKestrel]) { r.road = name; h.segs.push(r); }
    for (const seg of h.segs) seg.hq = h;

    // signs: on each carriageway ahead of the turn and at it, and the two ways out at the end of the loop
    this.signs.push({ seg: south, s: xS - 600, kind: 'gantry', side: 1, panels: [
      { side: 'C', color: GREEN, title: kestrel.name, sub: 'Straight on', arrow: 0 },
      { side: 'R', color: POLICE, title: name, sub: `Exit right  ${dist(600)}`, arrow: 45, icon: 'police' },
    ] });
    this.signs.push({ seg: south, s: xS + 50, kind: 'side', side: 1, panels: [{ side: 'R', color: POLICE, title: name, arrow: 45 }] });
    this.signs.push({ seg: north, s: xN - 450, kind: 'side', side: -1, panels: [{ side: 'L', color: POLICE, title: name, sub: `Exit left  ${dist(450)}`, arrow: -45 }] });
    // just before the gore, as the flyover passes over the gore itself
    this.signs.push({ seg: north, s: xN - 60, kind: 'side', side: -1, panels: [{ side: 'L', color: POLICE, title: name, arrow: -45 }] });
    this.signs.push({ seg: loop, s: loop.len - 160, kind: 'gantry', side: 1, panels: [
      { side: 'L', color: GREEN, title: polar.name, sub: `${link.name} north`, arrow: -45 },
      { side: 'R', color: GREEN, title: kestrel.name, sub: `${link.name} south`, arrow: 45 },
    ] });
  }

  private build() {
    const terra = this.station('terra', 'Terra Nova', 'Garden planet', -16000, 1500, 0x4ad991);
    const kestrel = this.station('kestrel', 'Kestrel Station', 'Starbase', 900, -16000, 0x7fc2ff);
    const jove = this.station('jove', 'Jove Gasport', 'Gas giant port', 16000, -1000, 0xffa45c);
    const vesta = this.station('vesta', 'Vesta Colony', 'Mining colony', 0, 16000, 0xd9a6ff);
    const harbor = this.station('harbor', 'Harbor Prime', 'Trading hub', -15000, -14500, 0xffd166);
    const glacier = this.station('glacier', 'Glacier Outpost', 'Ice mining outpost', 15000, -14000, 0x9be7ff);
    const ember = this.station('ember', 'Ember Refinery', 'Fuel refinery', -14500, 15000, 0xff7a45);
    const aurum = this.station('aurum', 'Aurum', 'Gold diggings', 15300, 11000, 0xffe45c);

    const P = (a: number[][]) => a.map(([x, y]) => ({ x, y }));
    // Lane profiles: [[fraction of the road where the section ends, lanes], ...] per direction.
    // Section joins are placed clear of services, lay-bys, exits and signals (validate() checks this).
    // M1 and M2 are super-spaceways (#52): ten running lanes each way along the trunk, an emergency lane by the central
    // separation and a hard shoulder outside, tapering to the approach lanes on the terminal sections at the stations.
    const ten = SPACEWAY_LANES, approach = SPACEWAY_APPROACH_LANES;
    const M1 = this.road('M1', P([[-15000, 1500], [-13700, 1500], [-12400, 1500], [-11100, 1500], [-9500, 900], [-7600, -200], [-5800, -300], [-4200, 0], [-2600, 0], [0, 0], [2600, 0], [4200, 0], [6000, 300], [8200, 600], [10200, -300], [12400, -1100], [15000, -1000]]),
      [[0.2838, approach], [0.672, ten], [1, approach]], [[0.3114, approach], [0.6617, ten], [1, approach]], 'motorway', SPACEWAY_MEDIAN, LW);
    const M2 = this.road('M2', P([[900, -15000], [900, -13700], [900, -12400], [900, -11100], [300, -9300], [-700, -7400], [-500, -5600], [0, -4200], [0, -2600], [0, 0], [0, 2600], [0, 4200], [700, 6000], [900, 8200], [-300, 10300], [-600, 12500], [0, 15000]]),
      [[0.2858, approach], [0.677, ten], [1, approach]], [[0.3115, approach], [0.6615, ten], [1, approach]], 'motorway', SPACEWAY_MEDIAN, LW);
    // The two trunks cross at the centre: M2's runs over M1's on deck 1 (the right-turn slips land on it at that level;
    // the flyovers and bypasses that cross it are on decks 2 to 4), so no through traffic or median is drawn across the other
    // road. The deck starts and ends at the trunk's section joins with the nine-lane approaches.
    for (const seg of [M2.f[1], M2.r[1]]) seg.level = SPACEWAY_TRUNK_DECK;
    const OR = this.road('Ore Road', P([[1100, 15800], [2600, 15800], [5200, 15000], [8200, 12900], [11000, 9600], [13200, 6200], [14900, 3200], [15900, 1200], [15900, -200]]),
      [[0.25, 4], [0.6, 3], [1, 4]], [[0.35, 4], [0.72, 3], [1, 4]]);
    this.gates(M1, terra, jove, 1.0);
    this.gates(M2, kestrel, vesta, 1.2);
    this.gates(OR, vesta, jove, 5);
    const nameAll = (segs: Seg[], name: string) => { for (const s of segs) s.name = name; };
    nameAll(M1.f, 'M1 East'); nameAll(M1.r, 'M1 West'); nameAll(M2.f, 'M2 South'); nameAll(M2.r, 'M2 North'); nameAll(OR.f, 'Ore Road'); nameAll(OR.r, 'Ore Road');
    const both = (rd: Road) => [...rd.f, ...rd.r];
    for (const r of [M1, M2]) for (const s of both(r)) s.localOK = true;
    for (const s of both(OR)) { s.trucky = true; s.density = 0.5; }

    // ---- the wider network: three more destinations, six more highways with 2, 3 and 4 lane sections
    const AU = this.road('Aurora Way', P([[-16000, 500], [-16000, -1500], [-16100, -3500], [-15700, -6000], [-15900, -8500], [-15500, -11000], [-15000, -12500], [-15000, -13500]]),
      [[0.35, 4], [0.7, 5], [1, 4]], [[0.4, 4], [0.765, 5], [1, 4]]);
    const HR = this.road('Harbor Run', P([[-14000, -14500], [-12500, -14500], [-10500, -15200], [-8000, -15500], [-5500, -15200], [-3000, -15800], [-1500, -16000], [-100, -16000]]),
      [[0.58, 4], [1, 5]], [[0.52, 5], [1, 4]]);
    const FL = this.road('Frost Line', P([[1900, -16000], [3600, -16000], [6000, -15600], [8500, -15000], [10500, -14400], [12200, -14100], [14000, -14000]]),
      [[0.643, 4], [1, 3]], [[0.42, 3], [1, 4]]);
    const IR = this.road('Ice Road', P([[15000, -13000], [15000, -11000], [15500, -9000], [15200, -7000], [15700, -5000], [16000, -3500], [16000, -2000]]),
      [[0.373, 4], [0.65, 3], [1, 4]], [[0.25, 3], [1, 4]]);
    const SH = this.road('Slag Highway', P([[-1000, 16000], [-2500, 16000], [-5000, 16500], [-7500, 16000], [-10000, 15500], [-12000, 15000], [-13500, 15000]]),
      [[0.38, 5], [0.702, 4], [1, 5]], [[0.49, 4], [1, 5]]);
    const CR = this.road('Cinder Road', P([[-14500, 14000], [-14500, 12000], [-15000, 10000], [-14800, 8000], [-15600, 6000], [-15900, 4500], [-16000, 2500]]),
      [[0.675, 4], [1, 3]], [[0.45, 3], [1, 4]]);
    this.gates(AU, terra, harbor, 1.7);
    this.gates(HR, harbor, kestrel, 2.6);
    this.gates(FL, kestrel, glacier, 2.8);
    this.gates(IR, glacier, jove, 4.2);
    this.gates(SH, vesta, ember, 1.8);
    this.gates(CR, ember, terra, 4.2);
    for (const r of [AU, HR, FL, SH]) for (const s of both(r)) s.localOK = true;
    for (const r of [IR, CR]) for (const s of both(r)) { s.trucky = true; s.density = 0.55; }
    // the Kestrel route is posted below Polar Express, so the longer direct road is the faster legal route (ADR 0001)
    for (const r of [HR, FL]) for (const s of both(r)) s.limit = 4;

    // Outer orbital links have their own station gates: journeys need not traverse the central hubs.
    const polar = this.road('Polar Express', P([[-15000, -15500], [-15000, -17500], [-12000, -18500], [-6500, -19000], [0, -19500], [6500, -19000], [12000, -18000], [15000, -16700], [15000, -15000]]), 3, 3);
    const belt = this.road('Ember Belt', P([[-14500, 16000], [-14500, 17700], [-11000, 19000], [-5000, 19500], [2500, 19500], [9500, 18300], [16000, 14500], [19500, 8500], [20000, 3500], [19000, -1000], [17000, -1000]]), 3, 3);
    this.gates(polar, harbor, glacier, 1.5);
    this.gates(belt, ember, jove, 1.8);
    for (const rd of [polar, belt]) for (const seg of both(rd)) seg.localOK = true;

    // Aurum sits between Ore Road and Ember Belt, clear of both, with a road to Vesta and one to Jove. Ore Road stays the
    // direct Vesta–Jove route.
    const gilt = this.road('Gilt Road', P([[800, 16900], [2800, 17400], [5600, 17000], [8500, 15600], [11500, 13600], [13600, 12300], [14600, 11700]]), 3, 3);
    const bullion = this.road('Bullion Way', P([[15800, 10100], [16500, 8800], [17200, 6800], [17500, 4500], [17400, 2200], [17100, 600], [16700, -300]]), 3, 3);
    this.gates(gilt, vesta, aurum, 1.5);
    this.gates(bullion, aurum, jove, 1.5);
    for (const rd of [gilt, bullion]) for (const seg of both(rd)) { seg.trucky = true; seg.density = 0.55; }

    // The central interchange sits inside the ten-lane trunk sections of M1 and M2. It is a stack (#52, ADR 0004): every
    // slip road leaves and rejoins on the outer side, because nothing may cross the emergency lane by the median. The
    // right turns are level-1 quarter loops in their own quadrant. The left turns leave on the right first, further out,
    // and fly over both roads to rejoin the crossing road on its outer side past the centre; the two pairs that cross
    // each other over the centre are on different decks.
    const A = STACK_RIGHT, B = STACK_LEFT;
    const E = this.nearestIn(M1.f, 0, 0).seg, W = this.nearestIn(M1.r, 0, 0).seg, S = this.nearestIn(M2.f, 0, 0).seg, N = this.nearestIn(M2.r, 0, 0).seg;
    const sAt = (seg: Seg, x: number, y: number) => seg.path.nearest(x, y).s;
    const right = { level: 1, limit: 3, kind: 'jct' as const, dir: 'R' as const, decel: SPACEWAY_EXIT_LANE };
    const left = { limit: 4, kind: 'jct' as const, dir: 'L' as const, decel: SPACEWAY_EXIT_LANE };
    this.ramp(E, sAt(E, -A, 0), 1, S, sAt(S, 0, A), 1, 0.55, { ...right, label: vesta.name });
    this.ramp(S, sAt(S, 0, -A), 1, W, sAt(W, -A, 0), 1, 0.55, { ...right, label: terra.name });
    this.ramp(W, sAt(W, A, 0), 1, N, sAt(N, 0, -A), 1, 0.55, { ...right, label: kestrel.name });
    this.ramp(N, sAt(N, 0, A), 1, E, sAt(E, A, 0), 1, 0.55, { ...right, label: jove.name });
    this.ramp(E, sAt(E, -B, 0), 1, N, sAt(N, 0, -B), 1, 0.5, { ...left, level: 2, label: kestrel.name });
    this.ramp(W, sAt(W, B, 0), 1, S, sAt(S, 0, B), 1, 0.5, { ...left, level: 2, label: vesta.name });
    this.ramp(N, sAt(N, 0, B), 1, W, sAt(W, -B, 0), 1, 0.5, { ...left, level: 3, label: terra.name });
    this.ramp(S, sAt(S, 0, -B), 1, E, sAt(E, B, 0), 1, 0.5, { ...left, level: 3, label: jove.name });
    const ex = (seg: Seg, dir: 'L' | 'R') => seg.outs.find((t) => t.type === 'exit' && t.kind === 'jct' && t.dir === dir)!;
    this.interchangeSigns(E, ex(E, 'L'), ex(E, 'R'), jove.name);
    this.interchangeSigns(W, ex(W, 'L'), ex(W, 'R'), terra.name);
    this.interchangeSigns(S, ex(S, 'L'), ex(S, 'R'), vesta.name);
    this.interchangeSigns(N, ex(N, 'L'), ex(N, 'R'), kestrel.name);

    // traffic-light crossings near the busiest hubs
    this.crossing(M1, -12400, 1500, 'Skyport Avenue');
    this.crossing(M2, 900, -12400, 'Dockside Avenue');

    // services, lay-bys, U-turns, speed checks (distances are along the whole carriageway)
    const svc = (segs: Seg[], s: number, pumps: number, name: string, repair = false) => { const l = this.locate(segs, s); this.servicesAt(l.seg, l.s, pumps, name, repair); };
    const lay = (segs: Seg[], s: number) => { const l = this.locate(segs, s); this.laybyAt(l.seg, l.s); };
    const utn = (segs: Seg[], s: number, back: Seg[], label: string) => { const l = this.locate(segs, s); this.uturn(l.seg, l.s, back, label); };
    const cam = (segs: Seg[], s: number) => {
      const l = this.locate(segs, s), seg = l.seg;
      const p = seg.path.at(l.s, seg.laneLat(seg.lanes) + 60);
      const rd = this.roads.find((r) => r.f === segs || r.r === segs)!;
      const id = `cam-${slug(rd.name)}-${rd.f === segs ? 'f' : 'r'}-${Math.round(s)}`;
      this.cameras.push({ id, seg, s: l.s, x: p.x, y: p.y });
      this.signs.push({ ...this.place(seg, l.s - 800), kind: 'side', side: 1, panels: [{ side: 'R', color: POLICE, title: 'Speed check', sub: 'Police patrol', arrow: null, icon: 'police' }] });
    };
    // The turn-backs sit clear of the stack, which takes the trunk from 4.7 km before the centre to 4.3 km past it:
    // one on the station approach, one past the interchange on each carriageway (#52).
    svc(M1.f, 5200, 4, 'Nebula Services');
    lay(M1.f, 8000);
    lay(M1.f, 18500);
    utn(M1.f, 4400, M1.r, terra.name);
    utn(M1.f, 22000, M1.r, terra.name);
    lay(M1.f, 25500);

    lay(M1.r, 4200);
    lay(M1.r, 13000);
    utn(M1.r, 7400, M1.f, jove.name);
    utn(M1.r, 23300, M1.f, jove.name);
    lay(M1.r, 22000);
    svc(M1.r, 24300, 4, 'Orion Rest');

    svc(M2.f, 5400, 2, 'Comet Fuel');
    lay(M2.f, 8200);
    lay(M2.f, 18500);
    utn(M2.f, 4400, M2.r, kestrel.name);
    utn(M2.f, 22200, M2.r, kestrel.name);
    lay(M2.f, 25200);
    svc(M2.f, 27000, 2, 'Rocky Fuel');

    svc(M2.r, 2600, 2, 'Crater Fuel');
    lay(M2.r, 5600);
    lay(M2.r, 17000);
    utn(M2.r, 7000, M2.f, vesta.name); // 1.8 km from M2 South's loop at 22200 along the road, so the two level-2 loops never cross
    utn(M2.r, 23700, M2.f, vesta.name);
    lay(M2.r, 22400);
    svc(M2.r, M2.rLen - 6200, 2, 'Halo Fuel');

    svc(OR.f, 9000, 2, 'Ore Pit Stop');
    lay(OR.f, 4000);
    lay(OR.f, 15000);
    lay(OR.r, 6000);
    lay(OR.r, 17000);
    svc(OR.r, 12000, 2, 'Quarry Fuel');

    /** `repairAt`: the forward facility is a Fuel & Repair, with its exit at this fraction of the road (it is longer) */
    const furnish = (rd: Road, from: Station, to: Station, names: [string, string], pumps: [number, number], repairAt?: number) => {
      const L = rd.fLen;
      const q = (x: number) => Math.round((L * x) / 100) * 100;
      utn(rd.f, q(0.82), rd.r, from.name);
      utn(rd.r, q(0.82), rd.f, to.name);
      lay(rd.f, q(0.1));
      lay(rd.f, q(0.25));
      svc(rd.f, q(repairAt ?? 0.45), pumps[0], names[0], repairAt !== undefined);
      lay(rd.r, q(0.12));
      lay(rd.r, q(0.32));
      svc(rd.r, q(0.6), pumps[1], names[1]);
      lay(rd.r, q(0.75));
      // Frost Line has no cameras: the Kestrel route is the lower-risk road for drivers who push the limit
      if (rd !== FL) { cam(rd.f, q(0.62)); cam(rd.r, q(0.5)); }
    };
    furnish(AU, terra, harbor, ['Aurora Fuel', 'Skyline Stop'], [3, 2]);
    furnish(HR, harbor, kestrel, ['Harbor Pumps', 'Tidewater Fuel'], [2, 3], 0.39);
    furnish(FL, kestrel, glacier, ['Frost Fuel', 'Icicle Stop'], [2, 2], 0.38);
    furnish(IR, glacier, jove, ['Glacier Pumps', 'Sleet Stop'], [2, 2]);
    furnish(SH, vesta, ember, ['Slag Services', 'Furnace Fuel'], [3, 3]);
    furnish(CR, ember, terra, ['Cinder Stop', 'Ashfall Fuel'], [2, 2]);
    furnish(gilt, vesta, aurum, ['Nugget Fuel', 'Assay Stop'], [2, 2]);
    furnish(bullion, aurum, jove, ['Sluice Pumps', 'Prospect Rest'], [2, 2]);

    cam(M1.f, 19300); cam(M1.r, 11300); cam(M2.f, 19400); cam(M2.r, 11200);

    // Polar Express: the fast corridor road has cameras and lay-bys but no fuel. The middle stays clear for a junction.
    const pq = (segs: Seg[], x: number) => Math.round((segs.reduce((a, sg) => a + sg.len, 0) * x) / 100) * 100;
    lay(polar.f, pq(polar.f, 0.2)); cam(polar.f, pq(polar.f, 0.3)); lay(polar.f, pq(polar.f, 0.7)); cam(polar.f, pq(polar.f, 0.8));
    lay(polar.r, pq(polar.r, 0.18)); cam(polar.r, pq(polar.r, 0.32)); lay(polar.r, pq(polar.r, 0.68)); cam(polar.r, pq(polar.r, 0.82));
    const link = this.kestrelLink(kestrel, polar, harbor, glacier);
    this.policeHQ(kestrel, link, polar);
    this.corridors.push({ stations: [harbor.id, glacier.id] });

    // Paired through-bypasses: the inner-side slips avoid the existing outer-side furniture.
    // Opposing directions use separate decks where the inner slips cross the other carriageway.
    // Each whole link is grade-separated, including crossings of the other motorway/bypass.
    const meridian = this.road('Meridian Bypass', P([[-1900, 1900], [-700, 3100], [1200, 3100], [2700, 1900]]), 2, 2);
    const zenith = this.road('Zenith Bypass', P([[1900, -1900], [3500, -700], [3500, 1200], [1900, 2700]]), 2, 2);
    const connectBypass = (rd: Road, chain: Seg[], host: Seg, exitX: number, exitY: number, mergeX: number, mergeY: number, side: 1 | -1, bypassSide: 1 | -1, level: number) => {
      const start = chain[0], end = chain[chain.length - 1];
      for (const seg of chain) { seg.level = level; seg.localOK = true; }
      const exitS = sAt(host, exitX, exitY), mergeS = sAt(host, mergeX, mergeY);
      this.ramp(host, exitS, side, start, 300, bypassSide, 0.4, { level, limit: 4, label: rd.name, kind: 'jct', dir: side > 0 ? 'R' : 'L' });
      // The bypass is a through road, not a cul-de-sac with an optional last-chance exit.
      // Drop the outer lane using the normal taper; lane 0 continues into the return ramp.
      const p0 = end.path.at(end.len, end.laneLat(0)), p3 = this.auxPt(host, mergeS, side);
      const c = Math.hypot(p3.x - p0.x, p3.y - p0.y) * 0.4;
      const d0 = dirv(p0.h), d3 = dirv(p3.h);
      const ret = this.seg(`${rd.name} return to ${host.name}`, new Path(bezier(p0,
        { x: p0.x + d0.x * c, y: p0.y + d0.y * c },
        { x: p3.x - d3.x * c, y: p3.y - d3.y * c }, p3, 140)), 1, 'ramp', level, 4);
      end.drop = end.lanes - ret.lanes;
      end.next = ret; ret.prev = end;
      end.endT = this.addT({ type: 'end', from: end, fromS: end.len, to: ret, toS: 0, side: 1,
        latShift: (end.lanes - ret.lanes) * LW / 2, label: host.name, kind: 'link', dir: 'S' });
      const am: Aux = { side, s0: mergeS, s1: mergeS + 560, type: 'merge' };
      host.aux.push(am);
      ret.endT = this.addT({ type: 'merge', from: ret, fromS: ret.len, to: host, toS: mergeS,
        side, latShift: 0, label: host.name, kind: 'link', dir: 'S', aux: am });
      am.trans = ret.endT;
      for (const back of [1700, 700]) this.signs.push({ ...this.place(host, exitS - back), kind: 'gantry', side, panels: [
        { side: side > 0 ? 'R' : 'L', color: GREEN, title: rd.name, sub: `Avoid central interchange · ${dist(back)}`, arrow: side * 45 },
        { side: 'C', color: GREEN, title: host.name, sub: 'Central interchange', arrow: 0 },
      ] });
      this.signs.push({ seg: host, s: exitS + 40, kind: 'side', side, panels: [{ side: side > 0 ? 'R' : 'L', color: GREEN, title: rd.name, sub: 'Rejoins beyond interchange', arrow: side * 45 }] });
      this.signs.push({ seg: end, s: end.len - 1450, kind: 'gantry', side: 1, panels: [{ side: 'C', color: GREEN, title: host.name, sub: 'Return to motorway · Merge left', arrow: 0 }] });
    };
    // Every bypass leaves and rejoins on the outer side (#52): the westbound and southbound links therefore fly over
    // both carriageways of their host to reach the bypass, on the bypass's own deck.
    // Decks: M1's trunk is on the ground and M2's on deck 1, so the Meridian bypasses (parallel to M1) must clear deck 1
    // where they cross M2 and each other's slips: decks 2 and 4. The Zenith bypasses run parallel to M2 and only cross M1:
    // the northbound one shares deck 1 with the M2 trunk its slips join, the southbound one takes deck 3 over the flyovers.
    // src/interchange.test.ts checks that nothing crossing within 7 km of the centre shares a deck.
    connectBypass(meridian, meridian.f, E, -STACK_BYPASS, 0, STACK_RETURN, 0, 1, -1, 2);
    connectBypass(meridian, meridian.r, W, STACK_BYPASS, 0, -STACK_RETURN, 0, 1, 1, 4);
    connectBypass(zenith, zenith.f, S, 0, -STACK_BYPASS, 0, STACK_RETURN, 1, 1, 3);
    connectBypass(zenith, zenith.r, N, 0, STACK_BYPASS, 0, -STACK_RETURN, 1, -1, 1);

    // welcome / route confirmation gantries at departures
    for (const st of this.stations) for (const seg of st.dep) {
      let last = seg, total = seg.len; while (last.next) { last = last.next; total += last.len; }
      const dest = last.arrStation;
      if (!dest) continue; // a link road ends at a junction and carries its own signs
      this.signs.push({ seg, s: 380, kind: 'gantry', side: 1, panels: [{ side: 'C', color: GREEN, title: seg.road === 'M1' || seg.road === 'M2' ? seg.name : dest.name, sub: seg.road === 'M1' || seg.road === 'M2' ? `${dest.name}  ${dist(total)}` : `${seg.road}  ${dist(total)}`, arrow: 0 }] });
    }

    // turning around by docking at a station (router only — never applied automatically)
    for (const st of this.stations) for (const a of st.arr) for (const d of st.dep) {
      this.addT({ type: 'end', from: a, fromS: a.len - 150, to: d, toS: 150, side: 1, latShift: 0, label: st.name, kind: 'dock', dir: 'U', pen: PASS_THROUGH_TIME });
    }
    this.computeLimits();
    this.validate();
  }

  /**
   * A super-spaceway on its own, for tests and later network work (#51): ten running lanes each way, a single emergency
   * lane along each side of the central separation and a hard shoulder on each outer edge. It runs through an S-bend
   * between two stations, each carriageway in three sections whose joins fall in the bends, with a lay-by on the
   * eastbound carriageway.
   */
  static spacewayFixture(): Network {
    const net = new Network(false);
    const west = net.station('west', 'Fixture West', 'Test station', -9000, 0, 0x7fc2ff);
    const east = net.station('east', 'Fixture East', 'Test station', 9000, 0, 0xffd166);
    const ctrl = [[-8000, 0], [-5500, 0], [-3000, 1400], [0, 2400], [3000, 1400], [5500, 0], [8000, 0]].map(([x, y]) => ({ x, y }));
    const n = SPACEWAY_LANES;
    const rd = net.road('Fixture Spaceway', ctrl, [[0.15, n], [0.49, n], [1, n]], [[0.15, n], [0.52, n], [1, n]], 'motorway', SPACEWAY_MEDIAN, LW);
    net.gates(rd, west, east, 1);
    net.laybyAt(rd.f[1], 900);
    for (const st of net.stations) for (const a of st.arr) for (const d of st.dep) {
      net.addT({ type: 'end', from: a, fromS: a.len - 150, to: d, toS: 150, side: 1, latShift: 0, label: st.name, kind: 'dock', dir: 'U', pen: PASS_THROUGH_TIME });
    }
    net.computeLimits();
    net.validate();
    return net;
  }

  private computeLimits() {
    for (const seg of this.segs) {
      const n = Math.ceil(seg.len / 100) + 1;
      seg.limits = new Int8Array(n);
      for (let i = 0; i < n; i++) {
        let lim = seg.limit;
        if (seg.kind === 'motorway') {
          // a motorway is posted at its road's limit (5 unless lowered), and lower near the centre, crossings and stations
          const p = seg.path.at(i * 100);
          if (Math.hypot(p.x, p.y) < 4300) lim = Math.min(lim, 4);
          for (const c of this.crossings) if (Math.hypot(p.x - c.x, p.y - c.y) < 2300) lim = 3;
          for (const st of this.stations) if (Math.hypot(p.x - st.x, p.y - st.y) < seg.stationZone) lim = 3;
        }
        seg.limits[i] = lim;
      }
      if (seg.kind === 'motorway') {
        let prev = seg.limits[0];
        this.limitSigns.push({ seg, s: 520, limit: prev });
        for (let i = 1; i < n; i++) if (seg.limits[i] !== prev) { prev = seg.limits[i]; this.limitSigns.push({ seg, s: i * 100 + 30, limit: prev }); }
      }
    }
  }

  private validate() {
    for (const seg of this.segs) {
      for (const a of seg.aux) for (const b of seg.aux) {
        if (a !== b && a.side === b.side && a.s0 < b.s1 + 60 && b.s0 < a.s1 + 60) console.warn('aux overlap', seg.name, a.type, a.s0 | 0, b.type, b.s0 | 0);
      }
      // section joins must not cut through slip roads, lay-bys, signals or lane tapers
      const lo = seg.gain ? TAPER : 0, hi = seg.len - (seg.drop ? TAPER : 0);
      for (const a of seg.aux) if (a.s0 < lo + 60 || a.s1 > hi - 60) console.warn('aux crosses section join', seg.name, a.type, a.s0 | 0, a.s1 | 0, seg.len | 0);
      for (const st of seg.stops) if (st.s < lo + 300 || st.s > hi - 300) console.warn('signal near section join', seg.name, st.s | 0, seg.len | 0);
    }
  }

  /** the facility (services, Fuel & Repair, repair bay or lay-by) with this stable ID */
  facility(id: string): Services | RepairBay | Layby | PoliceHQ | undefined {
    for (const sv of this.services) { if (sv.id === id) return sv; if (sv.bay?.id === id) return sv.bay; }
    return this.laybys.find((l) => l.id === id) ?? this.policeHQs.find((h) => h.id === id);
  }

  /** every section of seg's carriageway, from its start */
  carriageway(seg: Seg): Seg[] {
    let first = seg; while (first.prev) first = first.prev;
    const out: Seg[] = [];
    for (let at: Seg | null = first; at; at = at.next) out.push(at);
    return out;
  }
  /** the road name and direction of seg's carriageway, as the sector map shows them */
  describeCarriageway(seg: Seg): { road: string; carriageway: string; towards: string | null } {
    const chain = this.carriageway(seg);
    const towards = chain[chain.length - 1].arrStation?.name ?? null;
    // M1 and M2 name their carriageways (M1 East); elsewhere a carriageway is known by its road and where it goes
    const named = seg.name !== `${seg.road} F` && seg.name !== `${seg.road} R` && seg.name !== seg.road;
    return { road: seg.road, carriageway: named ? seg.name : seg.road, towards };
  }

  /**
   * The next exit a rig at s on seg can still take on its carriageway (a junction, a facility or a turn back), looking on
   * into the following sections, with how far ahead it is and where it leaves. As in routing, an exit less than 90 m
   * ahead only counts when the rig is already in its exit lane (`auxSide`). Null off a road or past the last exit.
   */
  nextExit(seg: Seg, s: number, auxSide = 0): NextExit | null {
    if (seg.kind !== 'motorway') return null;
    for (let at: Seg | null = seg, off = 0; at; off += at.len, at = at.next) {
      let best: Trans | null = null;
      for (const t of at.outs) {
        if (t.type !== 'exit') continue;
        const ahead = off + t.fromS - s;
        if (ahead < -1 || (ahead < 90 && auxSide !== t.side)) continue;
        if (!best || t.fromS < best.fromS) best = t;
      }
      if (best) {
        const p = this.auxPt(at, best.fromS, best.side);
        return { trans: best, label: best.svc?.name ?? best.label, kind: best.kind, side: best.side, d: off + best.fromS - s, x: p.x, y: p.y };
      }
    }
    return null;
  }

  /**
   * The lane closures on the network now: roadworks sites, and incidents from the moment their cordon goes up until it
   * is taken down. Read from the closed lanes on each section, so a cleared incident is gone at once.
   */
  closures(): ClosureInspection[] {
    const groups = new Map<unknown, { seg: Seg; s0: number; s1: number; lane: number }[]>();
    for (const seg of this.segs) for (const b of seg.blocks) {
      let g = groups.get(b.inc);
      if (!g) groups.set(b.inc, (g = []));
      g.push({ seg, s0: b.s0, s1: b.s1, lane: b.lane });
    }
    const out: ClosureInspection[] = [];
    for (const [inc, blocks] of groups) {
      const what = inc as { kind?: string; sign?: string };
      const seg = blocks[0].seg, lanes = seg.lanes;
      const closed = [...new Set(blocks.map((b) => b.lane))].sort((a, b) => a - b);
      const open = Array.from({ length: lanes }, (_, i) => i).filter((l) => !closed.includes(l));
      const extent: ClosureInspection['extent'] = [];
      for (const b of blocks) {
        const e = extent.find((x) => x.seg === b.seg);
        if (e) { e.s0 = Math.min(e.s0, b.s0); e.s1 = Math.max(e.s1, b.s1); } else extent.push({ seg: b.seg, s0: b.s0, s1: b.s1 });
      }
      const main = extent.reduce((a, b) => (b.s1 - b.s0 > a.s1 - a.s0 ? b : a)), mid = main.seg.path.at((main.s0 + main.s1) / 2);
      const roadworks = what.kind === 'roadworks';
      out.push({
        kind: roadworks ? 'roadworks' : 'incident', ...(roadworks ? {} : { incident: what.kind === 'accident' ? 'accident' : what.kind === 'roadblock' ? 'roadblock' : 'breakdown' }),
        ...this.describeCarriageway(seg), lanes, closed, open,
        status: (roadworks || what.kind === 'roadblock') && what.sign ? what.sign : closedLanesText(closed, lanes), x: mid.x, y: mid.y, extent,
      });
    }
    return out;
  }

  /**
   * What is under a world point, for inspection on the sector map: the nearest lane closure (incident or roadworks),
   * facility or road, preferring them in that order when the point is on more than one. `radius` is how far from the point to look (a finger's width on the map), in world units.
   */
  inspect(x: number, y: number, radius = 0): Inspection | null {
    let hit: { d: number; c: ClosureInspection } | null = null;
    for (const c of this.closures()) for (const e of c.extent) {
      const half = (e.seg.lanes * e.seg.laneW) / 2;
      for (let s = e.s0; s <= e.s1 + 49; s += 50) {
        const p = e.seg.path.at(Math.min(s, e.s1)), d = Math.max(0, Math.hypot(p.x - x, p.y - y) - half);
        if (d <= radius && (!hit || d < hit.d)) hit = { d, c };
      }
    }
    let fac: { d: number; info: FacilityInspection } | null = null;
    const near = (fx: number, fy: number, reach: number, info: () => FacilityInspection) => {
      const d = Math.max(0, Math.hypot(fx - x, fy - y) - reach);
      if (d <= radius && (!fac || d < fac.d)) fac = { d, info: info() };
    };
    for (const sv of this.services) near(sv.x, sv.y, FACILITY_REACH, () => ({
      kind: 'facility', id: sv.id, name: sv.name, facility: sv.kind, x: sv.x, y: sv.y,
      services: [`Fuel · ${sv.size} pump${sv.size === 1 ? '' : 's'}`, ...(sv.bay ? ['Repair bay'] : [])],
    }));
    for (const h of this.policeHQs) near(h.x, h.y, HQ_REACH, () => ({
      kind: 'facility', id: h.id, name: h.name, facility: h.kind, where: h.where, x: h.x, y: h.y,
      services: ['Open to all drivers', `Leave towards ${h.waysOut[0]} or ${h.waysOut[1]}`],
    }));
    for (const lb of this.laybys) near(lb.x, lb.y, LAYBY_REACH, () => ({
      kind: 'facility', id: lb.id, name: lb.name, facility: 'layby', x: lb.x, y: lb.y, services: [FACILITY_NAME.layby, 'Passengers'],
    }));
    let best: { d: number; level: number; seg: Seg; s: number } | null = null;
    for (const seg of this.segs) {
      if (seg.kind !== 'motorway' && seg.kind !== 'avenue') continue;
      const half = Math.max(seg.innerHalf, seg.outerHalf), r = half + radius;
      if (x < seg.path.minX - r || x > seg.path.maxX + r || y < seg.path.minY - r || y > seg.path.maxY + r) continue;
      const n = seg.path.nearest(x, y), d = Math.max(0, n.d - half);
      if (d > radius) continue;
      if (!best || d < best.d - 1 || (d <= best.d + 1 && seg.level > best.level)) best = { d, level: seg.level, seg, s: n.s };
    }
    // the nearest wins; on a tie (the point is on more than one) a closure, then a facility, is picked over the road
    const h = hit as { d: number; c: ClosureInspection } | null, f = fac as { d: number; info: FacilityInspection } | null;
    const b = best as { d: number; seg: Seg; s: number } | null;
    if (h && (!f || h.d <= f.d) && (!b || h.d <= b.d)) return h.c;
    if (f && (!b || f.d <= b.d)) return f.info;
    if (!b) return null;
    const { seg, s } = b, chain = this.carriageway(seg), at = seg.path.at(s);
    return {
      kind: 'road', seg, ...this.describeCarriageway(seg), limit: seg.limitAt(s),
      cameras: this.cameras.filter((c) => chain.includes(c.seg)), x: at.x, y: at.y,
    };
  }

  /** the corridor joining two stations (by ID), in either direction */
  corridor(a: string, b: string): Corridor | undefined {
    return this.corridors.find(({ stations: [x, y] }) => (x === a && y === b) || (x === b && y === a));
  }

  stationGoals(st: Station): Goal[] { return st.arr.map((seg) => ({ seg, s: seg.len - 150 })); }

  /** Seconds to drive [s0, s1] of seg at its posted limit. */
  legalTime(seg: Seg, s0: number, s1: number): number {
    const limits = seg.limits, last = limits.length - 1;
    let t = 0;
    for (let a = s0; a < s1;) {
      const cell = Math.floor(a / 100), b = Math.min(s1, (cell + 1) * 100);
      // `seg.limitAt(a)`, spelled out: route searches come through here thousands of times a second
      t += (b - a) / (SPEEDS[limits[Math.max(0, Math.min(last, cell))] || seg.limit] || SPEEDS[1]);
      a = b;
    }
    return t;
  }

  /** Travel time in seconds over the actual traversed interval, not the whole segment, plus live delays when asked. */
  private routingCost(seg: Seg, s0: number, s1: number, avoidTraffic: boolean): number {
    let cost = this.legalTime(seg, s0, s1);
    if (!avoidTraffic || s1 <= s0) return cost;
    if (seg.blocks.length) {
      const blocks = seg.blocks.filter((b) => Number.isInteger(b.lane) && b.lane >= 0 && b.lane < seg.lanes && b.s0 < s1 && b.s1 > s0);
      // Sweep clipped block endpoints, counting each closed lane once even for overlapping incidents.
      const points = blocks.length ? [...new Set([s0, s1, ...blocks.flatMap((b) => [Math.max(s0, b.s0), Math.min(s1, b.s1)])])].sort((a, b) => a - b) : [];
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1], b = points[i];
        const closed = new Set(blocks.filter((block) => block.s0 < b && block.s1 > a).map((block) => block.lane)).size;
        // Finite penalties preserve a last-resort route if no usable alternative exists.
        if (closed) cost += this.legalTime(seg, a, b) * (closed === seg.lanes ? 40 : 6 * closed / (seg.lanes - closed));
      }
    }
    // Ignore the player's speed, parked/service/auxiliary traffic, and isolated slow trucks.
    let traffic = 0, slow = 0, delay = 0;
    for (const v of seg.veh) {
      if (!(v.s >= s0 && v.s < s1 && v.lane >= 0 && v.lane < seg.lanes && v.vDes > 0) || v.dead || v.isPlayer || !ON_ROAD.has(v.state)) continue;
      traffic++;
      if (v.v < v.vDes * 0.45) { slow++; delay += JAM_DELAY * (1 - Math.max(0, v.v) / v.vDes); }
    }
    if (slow >= Math.max(4, seg.lanes) && slow >= traffic / 2) cost += delay;
    return cost;
  }

  /**
   * Fastest route by travel time at the posted limit. Opt in to live congestion costs; leave false for legal travel times.
   * It never passes through Police HQ: it only drives into HQ when HQ is one of the goals.
   */
  route(seg: Seg, s: number, goals: Goal[], auxSide = 0, avoidTraffic = false, avoid?: ReadonlySet<string>): Route | null {
    return this.search(seg, s, goals, auxSide, (road, from, to) => this.routingCost(road, from, to, avoidTraffic), (t) => t.pen ?? 0, avoid);
  }

  /** The best route for a policy (#55); `fastest` is `route` with legal times. */
  routeBy(policy: RoutePolicy, seg: Seg, s: number, goals: Goal[], auxSide = 0, avoid?: ReadonlySet<string>): Route | null {
    if (policy === 'fastest') return this.route(seg, s, goals, auxSide, false, avoid);
    if (policy === 'congestion') return this.route(seg, s, goals, auxSide, true, avoid);
    if (policy === 'shortest') return this.search(seg, s, goals, auxSide, (_r, from, to) => Math.max(0, to - from), () => 0, avoid);
    return this.search(seg, s, goals, auxSide, (road, from, to) => this.safetyCost(road, from, to), (t) => t.pen ?? 0, avoid);
  }

  /**
   * Travel time plus penalties for observable hazards: closed lanes and cordons cost more than the congestion route
   * charges, a queue twice as much, and a lane drop SAFETY_LANE_DROP seconds.
   */
  private safetyCost(seg: Seg, s0: number, s1: number): number {
    const time = this.legalTime(seg, s0, s1);
    let cost = time + (this.routingCost(seg, s0, s1, true) - time) * 2;
    if (seg.drop > 0 && s1 >= seg.len - TAPER && s0 < seg.len) cost += SAFETY_LANE_DROP;
    return cost;
  }

  /** legal travel time of a route from `start`, its transition penalties (pass-throughs) included */
  routeTime(r: Pick<Route, 'trans' | 'goal'>, seg: Seg, s: number): { time: number; passThroughTime: number } {
    let time = 0, pass = 0;
    for (const p of this.routeStretches(r, seg, s)) time += this.legalTime(p.seg, p.s0, p.s1);
    for (const t of r.trans) { time += t.pen ?? 0; if (t.kind === 'dock') pass += t.pen ?? 0; }
    return { time, passThroughTime: pass };
  }

  /** shortest-path search over transitions with a stretch cost and a transition penalty */
  private search(seg: Seg, s: number, goals: Goal[], auxSide: number, cost: (road: Seg, from: number, to: number) => number, pen: (t: Trans) => number, avoid?: ReadonlySet<string>): Route | null {
    /** `avoid`: roads the route may not drive on (it fails if it starts on one) */
    // Police HQ is never a through route: its roads are only driven into when it is a goal (or the route starts there)
    const toHQ = goals.some((g) => g.seg.hq);
    const banned = (t: Trans) => !!avoid?.has(t.to.road) || (!!t.to.hq && !t.from.hq && !toHQ);
    if (avoid?.has(seg.road)) return null;
    let best = Infinity, bestT: Trans | null = null, bestG: Goal | null = null, direct = false;
    for (const g of goals) {
      if (g.seg !== seg || g.s < s - 1) continue;
      const c = cost(seg, s, g.s);
      if (c < best) { best = c; bestG = g; direct = true; }
    }
    /** the cheapest way found to each transition; `open` holds those not yet driven on from */
    const dist = new Map<Trans, number>(), open = new Map<Trans, number>(), prev = new Map<Trans, Trans | null>();
    for (const t of seg.outs) {
      const ahead = t.fromS - s;
      if (ahead < -1 || banned(t)) continue;
      if (t.type === 'exit' && ahead < 90 && auxSide !== t.side) continue;
      const d = cost(seg, s, t.fromS) + pen(t);
      dist.set(t, d); open.set(t, d); prev.set(t, null);
    }
    for (;;) {
      let cur: Trans | null = null, cd = Infinity;
      for (const [t, d] of open) if (d < cd) { cd = d; cur = t; }
      if (!cur || cd >= best) break;
      open.delete(cur);
      const ns = cur.to, s0 = cur.toS;
      for (const g of goals) {
        if (g.seg !== ns || g.s < s0) continue;
        const c = cd + cost(ns, s0, g.s);
        if (c < best) { best = c; bestG = g; bestT = cur; direct = false; }
      }
      for (const u of ns.outs) {
        if (u.fromS < s0 + (u.type === 'exit' ? 60 : -1) || banned(u)) continue;
        const nd = cd + cost(ns, s0, u.fromS) + pen(u);
        if (nd < (dist.get(u) ?? Infinity)) { dist.set(u, nd); open.set(u, nd); prev.set(u, cur); }
      }
    }
    if (!bestG) return null;
    const list: Trans[] = [];
    if (!direct) { let t: Trans | null = bestT; while (t) { list.unshift(t); t = prev.get(t) ?? null; } }
    const diverted = seg.road.includes('Bypass') || list.some((t) => t.label.includes('Bypass') || t.to.road.includes('Bypass'));
    let distance = 0, at = s;
    for (const t of list) { distance += t.fromS - at; at = t.toS; }
    distance += bestG.s - at;
    return { trans: list, goal: bestG, cost: best, distance, diverted };
  }

  /**
   * The places a waypoint at a map point (x, y) can mean: the nearest point on each carriageway section within `radius`
   * (both directions of a road, so a route may reach it either way), dropping any much further than the closest one so a
   * waypoint on a road does not also mean a slip road beside it. Facilities (services, repair bays and Police HQ with
   * its slip roads) are not waypoints.
   */
  waypointGoals(x: number, y: number, radius = 400): Goal[] {
    const near: { g: Goal; d: number }[] = [];
    for (const seg of this.segs) {
      if (seg.kind === 'services' || seg.hq || seg.path.maxX < x - radius || seg.path.minX > x + radius || seg.path.maxY < y - radius || seg.path.minY > y + radius) continue;
      const n = seg.path.nearest(x, y);
      if (n.d <= radius) near.push({ g: { seg, s: n.s }, d: n.d });
    }
    const best = Math.min(...near.map((c) => c.d));
    return near.filter((c) => c.d <= best + 150).sort((a, b) => a.d - b.d).map((c) => c.g);
  }

  /**
   * The fastest route that passes one of the waypoint places `via` (from `waypointGoals`) and then reaches one of `goals`;
   * with no goals it ends at the waypoint. Its trans list is the two legs end to end, so it is followed, drawn and costed
   * like any other route. `avoid` keeps both legs off the named roads, as for `route`. Null when no waypoint place can be
   * reached, or none leads on to a goal.
   */
  routeVia(seg: Seg, s: number, via: Goal[], goals: Goal[], auxSide = 0, avoidTraffic = false, avoid?: ReadonlySet<string>): ViaRoute | null {
    return this.viaWith((from, at, to, side) => this.route(from, at, to, side, avoidTraffic, avoid), seg, s, via, goals, auxSide);
  }

  /** `routeVia` with both legs planned by a policy (#55): the waypoint keeps the policy the driver chose */
  routeViaBy(policy: RoutePolicy, seg: Seg, s: number, via: Goal[], goals: Goal[], auxSide = 0, avoid?: ReadonlySet<string>): ViaRoute | null {
    return this.viaWith((from, at, to, side) => this.routeBy(policy, from, at, to, side, avoid), seg, s, via, goals, auxSide);
  }

  private viaWith(leg: (seg: Seg, s: number, goals: Goal[], auxSide: number) => Route | null, seg: Seg, s: number, via: Goal[], goals: Goal[], auxSide: number): ViaRoute | null {
    let best: ViaRoute | null = null;
    for (const v of via) {
      const a = leg(seg, s, [v], auxSide);
      if (!a) continue;
      const b = goals.length ? leg(v.seg, v.s, goals, 0) : null;
      if (goals.length && !b) continue;
      const r: ViaRoute = b
        ? { trans: [...a.trans, ...b.trans], goal: b.goal, cost: a.cost + b.cost, distance: a.distance + b.distance, diverted: a.diverted || b.diverted, via: v }
        : { ...a, via: v };
      if (!best || r.cost < best.cost) best = r;
    }
    return best;
  }

  /**
   * Route comparison: the fastest legal route from any of `starts` to the goals, and the fastest legal route that never
   * drives on the first one's main road. Each comes with the cameras and fuel and repair facilities along it. There is
   * only one option when nothing avoids the main road, and none when the goals cannot be reached.
   */
  compareRoutes(starts: Goal[], goals: Goal[]): RouteOption[] {
    const best = (avoid?: ReadonlySet<string>) => {
      let out: { start: Goal; route: Route } | null = null;
      for (const st of starts) {
        const r = this.route(st.seg, st.s, goals, 0, false, avoid);
        if (r && (!out || r.cost < out.route.cost)) out = { start: st, route: r };
      }
      return out && this.describeRoute(out.start, out.route);
    };
    const fast = best();
    if (!fast) return [];
    const alt = best(new Set([fast.mainRoad]));
    if (!alt) return [fast];
    // two routes through the same station(s) are told apart by the road each mainly drives (a picked route is kept by name)
    if (alt.name === fast.name) for (const o of [fast, alt]) o.name = `${o.mainRoad} via ${o.passThrough.map((st) => st.name).join(' and ')}`;
    return [fast, alt];
  }

  /**
   * Route comparison by policy (#55): the best route for each policy from any of `starts`, with routes that drive the
   * same way merged into one entry listing every policy it serves (the first listed is the policy it was found for).
   * Each entry has its legal travel time, distance and pass-through time whatever it optimised. Empty when the goals
   * cannot be reached. A start in an exit lane plans as the sat-nav does from there (`auxSide`).
   */
  comparePolicies(starts: RouteStart[], goals: Goal[], policies: readonly RoutePolicy[] = ROUTE_POLICIES): { policies: RoutePolicy[]; option: RouteOption; time: number; distance: number; passThroughTime: number }[] {
    const out: { policies: RoutePolicy[]; option: RouteOption; time: number; distance: number; passThroughTime: number; key: string }[] = [];
    for (const policy of policies) {
      let best: { start: Goal; route: Route } | null = null;
      for (const st of starts) {
        const r = this.routeBy(policy, st.seg, st.s, goals, st.side ?? 0);
        if (r && (!best || r.cost < best.route.cost)) best = { start: st, route: r };
      }
      if (!best) continue;
      const key = `${best.start.seg.id}|${best.route.trans.map((t) => t.id).join(',')}|${best.route.goal.seg.id}`;
      const same = out.find((o) => o.key === key);
      if (same) { same.policies.push(policy); continue; }
      const { time, passThroughTime } = this.routeTime(best.route, best.start.seg, best.start.s);
      out.push({ policies: [policy], option: this.describeRoute(best.start, best.route), time, distance: best.route.distance, passThroughTime, key });
    }
    return out.map(({ key: _k, ...o }) => o);
  }

  /** the stretches of carriageway a route drives, in order */
  routeStretches(r: Pick<Route, 'trans' | 'goal'>, seg: Seg, s: number): { seg: Seg; s0: number; s1: number }[] {
    const out: { seg: Seg; s0: number; s1: number }[] = [];
    let cs = seg, ss = s;
    for (const t of r.trans) { out.push({ seg: cs, s0: ss, s1: t.fromS }); cs = t.to; ss = t.toS; }
    out.push({ seg: cs, s0: ss, s1: r.goal.s });
    return out;
  }

  /** a route's roads, docks, cameras and facilities, as a comparison row describes it */
  describeRoute(start: Goal, route: Route): RouteOption {
    const parts = this.routeStretches(route, start.seg, start.s);
    const on = (seg: Seg, s: number) => parts.some((p) => p.seg === seg && s >= p.s0 && s <= p.s1);
    const byRoad = new Map<string, number>(), roads: string[] = [];
    for (const p of parts) {
      if (!p.seg.road || p.seg.kind !== 'motorway') continue;
      byRoad.set(p.seg.road, (byRoad.get(p.seg.road) ?? 0) + Math.max(0, p.s1 - p.s0));
      if (roads[roads.length - 1] !== p.seg.road) roads.push(p.seg.road);
    }
    const mainRoad = [...byRoad].sort((a, b) => b[1] - a[1])[0]?.[0] ?? start.seg.road;
    const passThrough = route.trans.filter((t) => t.kind === 'dock').map((t) => t.from.arrStation!).filter(Boolean);
    const order = (seg: Seg, s: number) => { const i = parts.findIndex((p) => p.seg === seg && s >= p.s0 && s <= p.s1); return i * 1e6 + s; };
    const cameras = this.cameras.filter((c) => on(c.seg, c.s)).sort((a, b) => order(a.seg, a.s) - order(b.seg, b.s));
    const facilities = this.services.filter((sv) => on(sv.exit.from, sv.exit.fromS)).sort((a, b) => order(a.exit.from, a.exit.fromS) - order(b.exit.from, b.exit.fromS));
    const name = passThrough.length ? `Via ${passThrough.map((st) => st.name).join(' and ')}` : mainRoad;
    return { name, start, route, mainRoad, roads, passThrough, cameras, facilities };
  }

  routePoints(r: Pick<Route, 'trans' | 'goal'>, seg: Seg, s: number, step = 80): Pt[] {
    const pts: Pt[] = [];
    let cs = seg, ss = s;
    for (const t of r.trans) {
      if (t.fromS > ss) pts.push(...cs.path.pts(ss, t.fromS, 0, step));
      cs = t.to; ss = t.toS;
    }
    if (r.goal.s > ss) pts.push(...cs.path.pts(ss, r.goal.s, 0, step));
    return pts;
  }
}

export function dist(d: number): string {
  if (d >= 950) return (Math.round(d / 100) / 10).toFixed(1) + ' km';
  return Math.round(d / 100) * 100 + ' m';
}
