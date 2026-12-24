/**
 * Advisory lane guidance for the next exit (#54). Pure: it reads the road, the route and the rig's handling and says
 * when to warn, which running lanes still lead to the exit and when it is too late to take it safely. It never steers
 * the rig and never offers a reserved strip (emergency lane, shoulder) or a lane closed for the rest of the approach.
 */
import type { Aux, Seg, Trans } from './network';

/** seconds from the first prompt to the first lane change */
export const REACTION_TIME = 1.5;
/** seconds per lane change for a rig in traffic: signal, wait for a safe gap, slide across */
export const LANE_CHANGE_TIME = 2.2;
/** the quickest a lane change completes when every gap is free; below this an exit is no longer safe */
export const QUICK_LANE_CHANGE_TIME = 1.1;
/** a rig may still step into an exit lane until this far short of its end */
export const EXIT_CUTOFF = 40;
/** never warn later than this, however light and slow the rig */
export const MIN_WARNING = 1500;
/** the slowest speed the distances assume, so a rig crawling in a queue still gets an early warning */
const MIN_SPEED = 90;

export type GuidancePhase = 'early' | 'prepare' | 'now' | 'late' | 'blocked';

export interface ExitApproach {
  /** running lanes on the carriageway */
  lanes: number;
  /** the rig's lane (or the lane it is moving to); lanes past either edge are the exit lane on that side */
  lane: number;
  side: 1 | -1;
  /** distance to the end of the exit lane (the diverge point) */
  d: number;
  /** length of the exit lane, where the rig can slow down off the running lanes */
  auxLen: number;
  /** current speed and the slip road's speed, world units per second */
  speed: number; exitSpeed: number;
  /** the rig's comfortable braking for its current load */
  bComf: number;
  /** running lanes that stay open for the rest of the approach */
  open: readonly boolean[];
}

export interface ExitGuidance {
  phase: GuidancePhase;
  /** lane changes still needed, the last one into the exit lane */
  changes: number;
  /** distance before the diverge at which the first warning shows for this rig and lane */
  warnAt: number;
  /** distance before the diverge by which the rig should be moving over */
  decideAt: number;
  /** running lanes that still lead to the exit in time (all open lanes before the warning) */
  lanes: boolean[];
  /** the usable lanes as a 0-based [first, last] pair, or null when none does */
  range: [number, number] | null;
}

/** braking needed to reach the slip road's speed that does not fit in the exit lane */
export function brakeExcess(speed: number, exitSpeed: number, bComf: number, auxLen: number): number {
  const v = Math.max(0, speed), ve = Math.max(0, Math.min(v, exitSpeed));
  return Math.max(0, (v * v - ve * ve) / (2 * Math.max(1, bComf)) - auxLen * 0.8);
}

/** distance a rig needs before the diverge to make `changes` lane changes and still slow down in time */
export function requiredDistance(a: Pick<ExitApproach, 'speed' | 'exitSpeed' | 'bComf' | 'auxLen'>, changes: number, laneTime = LANE_CHANGE_TIME, reaction = REACTION_TIME): number {
  const v = Math.max(MIN_SPEED, a.speed);
  return v * (reaction + changes * laneTime) + brakeExcess(a.speed, a.exitSpeed, a.bComf, a.auxLen) + EXIT_CUTOFF;
}

/** the running lane next to the exit */
export const edgeLane = (lanes: number, side: 1 | -1): number => (side > 0 ? lanes - 1 : 0);

/** lane changes from `lane` into the exit lane on `side` (0 once in it) */
export function changesNeeded(lanes: number, lane: number, side: 1 | -1): number {
  if (side > 0 ? lane >= lanes : lane < 0) return 0;
  return Math.abs(edgeLane(lanes, side) - Math.max(0, Math.min(lanes - 1, lane))) + 1;
}

/** every lane between the rig and the exit lane, the edge lane included, must stay open */
function pathOpen(a: ExitApproach): boolean {
  const edge = edgeLane(a.lanes, a.side);
  const from = Math.max(0, Math.min(a.lanes - 1, a.lane));
  for (let l = from; ; l += a.side) {
    if (!a.open[l]) return false;
    if (l === edge) return true;
  }
}

export function exitGuidance(a: ExitApproach): ExitGuidance {
  const changes = changesNeeded(a.lanes, a.lane, a.side);
  const required = requiredDistance(a, changes);
  const warnAt = Math.max(MIN_WARNING, required * 1.35 + 600);
  // a lane is a comfortable start while the distance left covers its lane changes with a margin; "move now" is when the
  // rig's own lane stops being one, so the urgent prompt and the lanes drawn always agree
  const comfortable = (k: number) => requiredDistance(a, k) * 1.15;
  const decideAt = comfortable(changes);
  const open = Array.from({ length: a.lanes }, (_, i) => !!a.open[i]);
  const inAux = changes === 0;
  let phase: GuidancePhase;
  if (!inAux && !pathOpen(a)) phase = 'blocked';
  else if (!inAux && a.d < requiredDistance(a, changes, QUICK_LANE_CHANGE_TIME, 0.4)) phase = 'late';
  else if (inAux || a.d < decideAt) phase = 'now';
  else if (a.d < warnAt) phase = 'prepare';
  else phase = 'early';
  if (phase === 'early' || phase === 'late' || phase === 'blocked') return { phase, changes, warnAt, decideAt, lanes: open, range: span(open) };
  // the usable lanes: contiguous open lanes inward from the edge that are still a comfortable start
  const lanes = open.map(() => false);
  const edge = edgeLane(a.lanes, a.side);
  for (let l = edge; l >= 0 && l < a.lanes && open[l] && a.d >= comfortable(changesNeeded(a.lanes, l, a.side)); l -= a.side) lanes[l] = true;
  // in the exit lane, or so close that even the edge lane is past comfortable: the edge lane is the one to be in
  if (!lanes.includes(true) && open[edge]) lanes[edge] = true;
  return { phase, changes, warnAt, decideAt, lanes, range: span(lanes) };
}

function span(lanes: readonly boolean[]): [number, number] | null {
  const first = lanes.indexOf(true);
  return first < 0 ? null : [first, lanes.lastIndexOf(true)];
}

/** "lanes 8–10" (numbered from the left, as drawn on the sat-nav) */
export function laneRangeText(range: [number, number] | null, lanes: number): string {
  if (!range) return 'no open lane';
  if (range[0] === 0 && range[1] === lanes - 1) return 'any lane';
  return range[0] === range[1] ? `lane ${range[0] + 1}` : `lanes ${range[0] + 1}–${range[1] + 1}`;
}

/**
 * The next exit on the rig's own carriageway, with the distance to its diverge point: the first exit in the route when
 * every transition before it is only the carriageway carrying on into its next section. Null on a slip road, or when the
 * route leaves the carriageway some other way first.
 */
export function nextCarriagewayExit(seg: Seg, s: number, route: readonly Trans[]): { exit: Trans; d: number } | null {
  if (seg.kind !== 'motorway') return null;
  let d = 0, at = seg, from = s;
  for (const t of route) {
    if (t.from !== at) return null;
    d += t.fromS - from;
    if (t.type === 'exit') return t.aux ? { exit: t, d } : null;
    if (t.type !== 'end' || t.to.kind !== 'motorway') return null;
    at = t.to; from = t.toS;
  }
  return null;
}

/** how loud the sat-nav banner should be */
export type GuidanceTone = 'calm' | 'prepare' | 'urgent' | 'missed';

/** what the sat-nav banner shows for the next exit */
export interface SatNavGuidance {
  title: string; sub: string; lanes: boolean[]; aux: number; tone: GuidanceTone;
  /** the banner's main arrow: the exit's direction only when that is the instruction, straight on otherwise */
  arrow: number | 'U';
  guidance: ExitGuidance; exit: Trans; d: number;
}

export interface SatNavInput {
  seg: Seg; s: number; lane: number; speed: number; bComf: number; route: readonly Trans[];
  /** the station (or facility) the route ends at */
  destination: string;
  /** whether a running lane of a section is open at s and for the stretch after it */
  open(seg: Seg, lane: number, s: number): boolean;
  /** the slip road's speed limit, world units per second */
  exitSpeed(exit: Trans): number;
  /** a few words on where the sat-nav goes instead if this exit is not taken, e.g. "new route via Ring Road" */
  instead(exit: Trans): string;
}

/**
 * The other exit and lay-by lanes on the exit's side that the rig still passes before its own exit, nearest first, with
 * the distances to their starts and ends. In the edge lane, a press towards the exit side there would take the wrong one.
 */
export function turnOffsBefore(seg: Seg, s: number, route: readonly Trans[], exit: Trans): { aux: Aux; label: string; d0: number; d1: number }[] {
  const chain: Seg[] = [seg];
  for (const t of route) { if (t === exit) break; chain.push(t.to); }
  const out: { aux: Aux; label: string; d0: number; d1: number }[] = [];
  let off = -s;
  for (const at of chain) {
    for (const a of at.aux) {
      if (a === exit.aux || a.side !== exit.side || (a.type !== 'exit' && a.type !== 'layby')) continue;
      if (off + a.s1 <= 0 || (at === exit.from && a.s0 >= exit.aux!.s0)) continue;
      out.push({ aux: a, label: a.type === 'layby' ? 'lay-by' : a.trans?.label ?? 'exit', d0: off + a.s0, d1: off + a.s1 });
    }
    off += at.len;
  }
  return out.sort((x, y) => x.d0 - y.d0);
}

const ORDINAL = ['', '', '2nd', '3rd', '4th', '5th', '6th'];

/**
 * The exit or lay-by lane a press towards `side` from the edge running lane would take right now, by the same rule the
 * driver's lane input uses: the zone the rig is alongside (until 40 short of its end), else the nearest one starting
 * within 1100 ahead, which the input arms. Null when such a press would do nothing.
 */
export function edgePressTarget(seg: Seg, s: number, side: 1 | -1): Aux | null {
  const usable = (a: Aux | null) => !!a && (a.type === 'exit' || a.type === 'layby');
  const z = seg.auxAt(s + 40, side) || seg.auxAt(s, side);
  if (z && usable(z) && s < z.s1 - 40) return z;
  return seg.aux.filter((a) => a.side === side && usable(a) && a.s0 > s && a.s0 - s < 1100).sort((a, b) => a.s0 - b.s0)[0] ?? null;
}

/**
 * Where the sat-nav goes instead of an exit, cached while the warning shows but worked out again when the exit or the
 * goals change, or every `ttl` ms, so a closure or incident on the first alternative is picked up.
 */
export class InsteadCache {
  private last: { exit: Trans; goals: string; at: number; text: string } | null = null;
  constructor(private ttl = 2000) {}
  get(exit: Trans, goals: string, now: number, compute: () => string): string {
    const c = this.last;
    if (!c || c.exit !== exit || c.goals !== goals || now - c.at >= this.ttl) this.last = { exit, goals, at: now, text: compute() };
    return this.last!.text;
  }
}

/** advisory banner text and lane arrows for the next exit on the rig's carriageway, or null when there is none to guide */
export function satNavGuidance(i: SatNavInput): SatNavGuidance | null {
  const next = nextCarriagewayExit(i.seg, i.s, i.route);
  if (!next) return null;
  const { exit, d } = next, seg = exit.from, a = exit.aux!;
  // a lane is usable if it is open over the last stretch before the exit lane and along it
  const open = Array.from({ length: seg.lanes }, (_, l) => i.open(seg, l, Math.max(0, a.s0 - 1500)) && i.open(seg, l, a.s0));
  const auxLane = exit.side > 0 ? seg.lanes : -1;
  // past the edge on the exit's side counts as in the exit lane only inside that exit lane; elsewhere (a shoulder, a lay-by,
  // the emergency lane) the rig rejoins at the nearest running lane
  const pastEdge = exit.side > 0 ? i.lane >= i.seg.lanes : i.lane < 0;
  const lane = pastEdge && i.seg === seg && i.s >= a.s0 - 1 && i.s <= a.s1 + 1 ? auxLane : Math.max(0, Math.min(seg.lanes - 1, i.lane));
  const g = exitGuidance({
    lanes: seg.lanes, lane, side: exit.side, d, auxLen: a.s1 - a.s0,
    speed: i.speed, exitSpeed: i.exitSpeed(exit), bComf: i.bComf, open,
  });
  const dir = exit.side > 0 ? 'right' : 'left';
  // count the exits passed first ("2nd exit right"), and warn while alongside one of them
  const before = turnOffsBefore(i.seg, i.s, i.route, exit);
  const nth = 1 + before.filter((b) => b.aux.type === 'exit').length;
  const exitDir = nth > 1 ? `${ORDINAL[nth] ?? `${nth}th`} exit ${dir}` : `exit ${dir}`;
  // what a press at the edge would take now: the wrong turn-off is called out, and the exit lane is only drawn as the
  // way to go when a press there takes this exit
  const pressed = edgePressTarget(i.seg, i.s, exit.side);
  const atEdge = i.seg.kind === 'motorway' && i.lane === edgeLane(i.seg.lanes, exit.side);
  const alongside = atEdge && pressed && pressed !== a ? before.find((b) => b.aux === pressed) ?? { aux: pressed, label: pressed.trans?.label ?? 'exit' } : null;
  const label = exit.svc ? `Fuel stop: ${exit.svc.name}` : exit.kind === 'uturn' ? `Turn back to ${exit.label}` : exit.label;
  const range = laneRangeText(g.range, seg.lanes);
  const to = i.destination ? ` · for ${i.destination}` : '';
  const aux = (g.phase === 'prepare' || g.phase === 'now') && pressed === a ? exit.side : 0;
  const turn: number | 'U' = exit.kind === 'uturn' ? 'U' : exit.side > 0 ? 45 : -45;
  const arrow = alongside ? 0 : turn;
  const not = alongside ? `Not this ${alongside.aux.type === 'layby' ? 'lay-by' : `exit (${alongside.label})`} · ` : '';
  const Dir = exitDir[0].toUpperCase() + exitDir.slice(1);
  switch (g.phase) {
    case 'early': return { title: label, sub: not ? `${not}${exitDir}` : `${Dir}${to}`, lanes: g.lanes, aux: 0, tone: 'calm', arrow, guidance: g, exit, d };
    case 'prepare': {
      const sub = not ? `${not}${exitDir}` : range === 'any lane' ? `Start moving ${dir} · ${exitDir}${to}` : `Get in ${range} · ${exitDir}${to}`;
      return { title: label, sub, lanes: g.lanes, aux, tone: 'prepare', arrow, guidance: g, exit, d };
    }
    case 'now': {
      const title = g.changes <= 1 ? `${Dir} — ${label}` : `Move ${dir} now — ${g.changes - 1} lane${g.changes > 2 ? 's' : ''}`;
      const sub = not ? `${not}${g.changes <= 1 ? 'stay in lane' : range}` : g.changes <= 1 ? `Keep ${dir} into the exit lane${to}` : `${label} · ${range} · ${exitDir}`;
      return { title, sub, lanes: g.lanes, aux, tone: 'urgent', arrow, guidance: g, exit, d };
    }
    case 'late': return { title: `Too late for ${label}`, sub: `Stay in your lane · ${i.instead(exit)}`, lanes: g.lanes, aux: 0, tone: 'missed', arrow: 0, guidance: g, exit, d };
    case 'blocked': return { title: `No open way to ${label}`, sub: `Lanes closed · ${i.instead(exit)}`, lanes: g.lanes, aux: 0, tone: 'missed', arrow: 0, guidance: g, exit, d };
  }
}
