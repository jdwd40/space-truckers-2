/**
 * The road mechanics of patrol manoeuvres (#61): what `Sim.patrolMoves` checks and makes for an officer the authority
 * has already allowed to manoeuvre. Every move goes through the ordinary lane model: a lane change onto a reserved
 * strip, or the car standing still and turning round where it stands. Nothing is moved outright, and the car collides
 * and queues like any other ship throughout.
 *
 * The conditions, all checked against the world as it is (`check` changes nothing):
 * - `shoulder`: from the outside running lane, onto a hard shoulder that is there, clear alongside, with no slip road
 *   or end of the shoulder close ahead;
 * - `emergency`: the same from the inside running lane onto a super-spaceway's emergency lane;
 * - `contraflow`: standing on a reserved strip, the car turns round and travels against the traffic along that strip,
 *   slowly, within the section and short of any junction; never in a running lane;
 * - `uturn`: standing on the median-side strip (the emergency lane, or the inside lane of a road without one), the car
 *   crosses the central separation onto the opposite carriageway's median-side strip, where both carriageways run side
 *   by side on one deck, away from junctions, with nothing coming on the far side;
 * - `rejoin`: back into the running lane beside the strip when there is a gap; from contraflow, standing, the car
 *   first turns back round to face the traffic.
 *
 * A car on a strip carries `Veh.emergency`, which is what lets the lane model admit it there (`Seg.admits`) and what
 * every client is told. While it travels against the traffic it is indexed on the opposite carriageway, beyond its
 * median-side edge (`isAcross`), so it always moves forward along its section; the traffic model places it on the
 * carriageway it is physically on for everything that meets it (`Veh.across`).
 */
import { SPACEWAY_MEDIAN, type Seg } from '../network';
import { isAcross, type Across, type Veh } from '../traffic';
import { PATROL_CAR, type PatrolMove, type PatrolMoveRules } from './patrol';
import type { Driver, Sim } from './sim';

/** a slip road joining or leaving on `side` of seg between s0 and s1 (a lay-by is not a junction) */
const junctionIn = (seg: Seg, s0: number, s1: number, side?: number) =>
  seg.aux.some((z) => z.type !== 'layby' && (side === undefined || z.side === side) && z.s1 > s0 && z.s0 < s1);

/**
 * How far ahead of s the reserved strip at lane position `lane` stops being usable: the next slip road on its side, or
 * the end of the section when the next one has no such strip. Looks over one join. Infinity when it carries on.
 */
export function stripLimit(seg: Seg, lane: number, s: number): number {
  const kind = seg.stripAt(lane), side = lane < 0 ? -1 : 1;
  if (kind !== 'emergency' && kind !== 'shoulder') return 0;
  let d = Infinity;
  for (const z of seg.aux) if (z.side === side && z.type !== 'layby' && z.s1 > s) d = Math.min(d, Math.max(0, z.s0 - s));
  const t = seg.endT, on = t && t.type === 'end' && t.to.kind === 'motorway' && t.to.stripLane(kind) !== null ? t.to : null;
  if (!on) return Math.min(d, seg.len - s);
  for (const z of on.aux) if (z.side === side && z.type !== 'layby') d = Math.min(d, seg.len - s + z.s0 - t!.toS);
  return d;
}

/** on a reserved strip of its own carriageway (not across) */
export const onStrip = (v: Veh) => { const k = v.seg.stripAt(v.lane); return k === 'emergency' || k === 'shoulder'; };

/**
 * A patrol car that stays where it is rather than heading back into the running lanes: against the traffic, or on a
 * reserved strip with its lights on while the strip carries on. The authority's driver and a client's mirror both ask.
 */
export const keepsStrip = (p: Veh) =>
  p.emergency && (isAcross(p) || (p.beacons && onStrip(p) && stripLimit(p.seg, p.lane, p.s) > PATROL_CAR.rejoinAhead));

export class PatrolRules implements PatrolMoveRules {
  constructor(readonly sim: Sim) {}

  check(d: Driver, move: PatrolMove): string | null { return this.plan(d, move).why; }

  apply(d: Driver, move: PatrolMove): void {
    const plan = this.plan(d, move);
    if (plan.why || !plan.go) return;
    plan.go();
  }

  /** why `move` cannot be made now, or how it is made */
  private plan(d: Driver, move: PatrolMove): { why: string | null; go?: () => void } {
    const p = d.veh, seg = p.seg, n = seg.lanes, tr = this.sim.traffic;
    const no = (why: string) => ({ why });
    if (seg.kind !== 'motorway') return no('only on a carriageway');
    if (p.pend !== null || Math.abs(p.lat - p.targetLat()) > 3) return no('finish the lane change first');
    const across = isAcross(p);
    switch (move) {
      case 'shoulder': case 'emergency': {
        if (across) return no('turn back round first');
        const kind = move, lane = seg.stripLane(kind);
        if (lane === null) return no(kind === 'shoulder' ? 'no hard shoulder here' : 'no emergency lane on this road');
        if (p.lane === lane) return no(kind === 'shoulder' ? 'already on the shoulder' : 'already in the emergency lane');
        const from = kind === 'shoulder' ? n - 1 : 0;
        if (p.lane !== from) return no(kind === 'shoulder' ? 'move to the outside lane first' : 'move to the inside lane first');
        if (tr.deadLane(seg, from, p.s) || tr.dropping(seg, from, p.s)) return no('the road narrows here');
        if (stripLimit(seg, lane, p.s) < PATROL_CAR.junctionClear) return no(kind === 'shoulder' ? 'junction ahead: the shoulder ends' : 'the emergency lane ends ahead');
        if (!tr.safe(p, lane)) return no(kind === 'shoulder' ? 'the shoulder is not clear' : 'the emergency lane is not clear');
        return { why: null, go: () => { p.emergency = true; tr.ask(p, lane, true); } };
      }
      case 'rejoin': {
        if (across) {
          if (p.v > PATROL_CAR.standstill) return no('stop first');
          const q = this.place(p);
          const lane = q ? Math.round(q.lat / q.seg.laneW + (q.seg.lanes - 1) / 2) : NaN;
          if (!q || q.seg.stripAt(lane) === null) return no('no room to turn round here');
          return { why: null, go: () => { this.turnOnto(d, q, lane); p.emergency = q.seg.stripAt(lane) !== 'running'; } };
        }
        if (!onStrip(p)) return no('already in the running lanes');
        const to = p.lane < 0 ? 0 : n - 1;
        if (tr.laneClosed(seg, to, p.s, 250)) return no('that lane is coned off here');
        if (!tr.safe(p, to)) return no('no gap to rejoin yet');
        return { why: null, go: () => { tr.ask(p, to, true); } };
      }
      case 'contraflow': {
        if (across) return no('already against the traffic');
        if (!onStrip(p)) return no('take the shoulder or the emergency lane first');
        if (p.v > PATROL_CAR.standstill) return no('stop first');
        const q = this.crossing(p);
        if (typeof q === 'string') return no(q);
        // whatever is coming along the strip must have room to stop
        if (this.coming(seg, p.s - p.totLen, p.lat - p.w / 2, p.lat + p.w / 2, p, 0)) return no('the strip is not clear behind you');
        const lane = q.lat / q.seg.laneW + (q.seg.lanes - 1) / 2;
        return { why: null, go: () => { this.turnOnto(d, q, lane); p.emergency = true; } };
      }
      case 'uturn': {
        if (across) return no('turn back round first');
        const em = seg.stripLane('emergency');
        if (em !== null ? p.lane !== em : p.lane !== 0) return no(em !== null ? 'take the emergency lane first' : 'move to the inside lane first');
        if (p.v > PATROL_CAR.standstill) return no('stop first');
        const q = this.crossing(p);
        if (typeof q === 'string') return no(q);
        const B = q.seg, to = B.stripLane('emergency') ?? 0, lt = B.laneLat(to), half = B.laneW * 0.5;
        if (this.coming(B, q.s, lt - half, lt + half, p, 150)) return no('the other carriageway is not clear');
        return { why: null, go: () => { this.turnOnto(d, q, to); p.emergency = B.stripAt(to) !== 'running'; } };
      }
    }
  }

  /**
   * Where the car's tail is, on the opposite carriageway: where its nose will be once it has turned round. The car
   * turns within its own length, so it takes up exactly the ground it already stands on.
   */
  private place(p: Veh): Across | null {
    const at = p.seg.path.at(p.s - p.totLen, p.lat);
    return this.sim.traffic.acrossAt(p.seg, at.x, at.y);
  }

  /**
   * A ship coming towards the point s of `seg` across the lateral band [l0, l1], too close for a car to turn in front
   * of: within `clearBase` plus `clearTime` of its speed behind, on this section or over the join before it. `upTo`
   * is how far ahead of s a standing ship still counts.
   */
  private coming(seg: Seg, s: number, l0: number, l1: number, self: Veh, upTo: number): boolean {
    const tr = this.sim.traffic;
    const near = (o: Veh, os: number, shift: number) => {
      if (o === self || o.dead) return false;
      const [b0, b1] = tr.spanOf(o, true);
      if (!(l0 < b1 + shift && l1 > b0 + shift)) return false;
      return os > s - PATROL_CAR.clearBase - o.v * PATROL_CAR.clearTime && os - o.totLen < s + upTo;
    };
    for (const o of seg.veh) if (near(o, o.s, 0)) return true;
    const prev = seg.prev?.endT;
    if (prev?.to === seg) for (const o of prev.from.veh) if (near(o, o.s - prev.fromS + prev.toS, prev.latShift)) return true;
    return false;
  }

  /**
   * The opposite carriageway beside the car, if the road lets it turn onto or along it here: the two run side by side
   * on one deck across the central separation, with no slip road or section end near on either.
   */
  private crossing(p: Veh): Across | string {
    const seg = p.seg, q = this.place(p), J = PATROL_CAR.junctionClear;
    if (!q || q.seg.kind !== 'motorway') return 'no carriageway to turn onto here';
    if (q.seg.level !== seg.level) return 'the carriageways are on different decks here';
    const apart = -q.lat - q.seg.innerHalf;
    if (apart < 0 || apart > SPACEWAY_MEDIAN + seg.innerHalf + seg.outerHalf + 10) return 'the carriageways run apart here';
    if (p.s < J || p.s > seg.len - J || q.s < J || q.s > q.seg.len - J || junctionIn(seg, p.s - J, p.s + J) || junctionIn(q.seg, q.s - J, q.s + J)) return 'too close to a junction';
    return q;
  }

  /**
   * The standing car turns round within its own length: from here on it is indexed on the opposite carriageway's
   * section, on the same ground (`q` is where its tail was, now its nose), and slides to lane position `lane` of it
   * like any lane change. It swings into no space it did not already occupy. The join is recorded
   * as one (`prevSeg`), so the authority's odometer carries on and no client is told the car was moved outright.
   */
  private turnOnto(d: Driver, q: Across, lane: number) {
    const p = d.veh;
    p.prevSeg = p.seg; p.prevS = p.s; p.enterS = q.s;
    p.seg = q.seg; p.s = q.s; p.lat = q.lat; p.lane = lane; p.pend = null; p.sig = 0; p.v = 0; p.latVel = 0; p.across = null;
    p.resetTrail();
    d.computeRoute(false);
  }
}
