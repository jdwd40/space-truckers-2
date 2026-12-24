import { STEP, type Driver } from './sim';
import { SPEEDS } from './rules';
import { EXIT_LANE_TIME } from '../traffic';

/** a scripted driver: what it does to its controls before each step */
export type Bot = (d: Driver, step: number) => void;

/**
 * A driver who keeps to the posted limit, moves over for the exits the sat-nav shows and accepts the first contract
 * offered to `toward` (or any) at every board. Deterministic: it reads only the driver's own state.
 */
export function bot(toward?: string): Bot {
  let wasPending: number | null = null, lastLane = -1, easeT = 0, easeLevel = 0, laneT = 0;
  return (d, _step) => {
    const st = d.st, p = d.veh;
    if (st.mode === 'board') {
      const here = d.station!, jobs = d.makeJobs(here), open = jobs.filter((j) => !j.locked && j.from === here.id);
      d.acceptJob(open.find((j) => j.to === toward) ?? open[0] ?? jobs.find((j) => !j.locked) ?? jobs[0]);
      return;
    }
    if (st.mode !== 'drive' || d.pstate !== 'drive' || p.state === 'crashed') return;
    // hold the lowest posted limit within braking distance ahead
    const ahead = d.net.place(p.seg, p.s + 450);
    st.braking = false;
    st.speedSet = Math.min(p.seg.limitAt(p.s), ahead.seg.limitAt(ahead.s));
    // a lane change that was refused (pending, then cleared with the lane unchanged): lift off for a moment to drop back
    // from the ship alongside before asking again, the way a player does when boxed in; refused again while still easing,
    // lift off harder, since one step down only matches the speed of a ship alongside a long rig's trailer
    if (wasPending !== null && p.pend === null && p.lane === lastLane) { easeLevel = easeT > 0 ? Math.min(3, easeLevel + 1) : 1; easeT = 2.5; }
    if (p.lane !== lastLane) easeLevel = 0;
    wasPending = p.pend; lastLane = p.lane;
    if (easeT > 0) { easeT -= STEP; st.speedSet = Math.max(1, st.speedSet - easeLevel); }
    // move out of a lane that is coned off ahead, the way the HUD tells a player to
    const out = d.sim.traffic.stepOut(p.seg, p.lane, p.s);
    if (out !== null && p.pend === null && !d.armed) { d.laneChange(Math.sign(out - p.lane)); return; }
    // take the sat-nav's next exit: move towards its side one legal lane change at a time from twice as far out as AI
    // traffic allows itself per lane (a loaded rig waits longer for its gaps), then arm the exit lane when it is close
    const exit = p.route.find((t) => t.type === 'exit');
    const n = p.seg.lanes, inLane = p.lane >= 0 && p.lane < n;
    const exitHere = exit && exit.from === p.seg && exit.aux ? exit : null;
    // with no exit coming up, drive like a player on a wide road: overtake a slower ship one lane towards the median
    // when that lane is freer, and drift back out when the lane outside is clear
    laneT -= STEP;
    const exitSoon = exitHere && exitHere.fromS - p.s < (Math.abs((exitHere.side > 0 ? n - 1 : 0) - p.lane) + 2) * Math.max(900, p.v * 2 * EXIT_LANE_TIME);
    if (!exitSoon && inLane && p.pend === null && !d.armed && laneT <= 0 && p.seg.kind === 'motorway') {
      const tr = d.sim.traffic, want = SPEEDS[st.speedSet] ?? p.v;
      const slow = p.leadGap < p.v * 2.5 + 60 && p.leadV < want * 0.92;
      if (slow && p.lane > 0 && tr.laneGapAhead(p, p.lane - 1) > p.leadGap + 100) { d.laneChange(-1); laneT = 1.5; return; }
      if (!slow && p.lane < n - 1 && p.leadGap > p.v * 3 && tr.laneGapAhead(p, p.lane + 1) > p.v * 4 + 200 && !tr.laneClosed(p.seg, p.lane + 1, p.s)) { d.laneChange(1); laneT = 3; return; }
    }
    if (!exitHere || !inLane) return;
    const edge = exitHere.side > 0 ? n - 1 : 0, toExit = exitHere.fromS - p.s;
    if (toExit < 1100 && !d.armed) d.armed = exitHere.aux!;
    // one lane at a time, and only once the rig (trailers and all) has settled in its lane: a long rig that asks for the
    // next lane the moment the last change commits sweeps its trailer across three lanes in half a second
    else if (!d.armed && p.pend === null && p.lane !== edge && Math.abs(p.lat - p.seg.laneLat(p.lane)) < 2 && toExit < (Math.abs(edge - p.lane) + 1) * Math.max(900, p.v * 2 * EXIT_LANE_TIME)) d.laneChange(exitHere.side);
  };
}
