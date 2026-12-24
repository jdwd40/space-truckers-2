import { STEP, type Driver } from './sim';
import { EXIT_LANE_TIME } from '../traffic';

/** a scripted driver: what it does to its controls before each step */
export type Bot = (d: Driver, step: number) => void;

/**
 * A driver who keeps to the posted limit, moves over for the exits the sat-nav shows and accepts the first contract
 * offered to `toward` (or any) at every board. Deterministic: it reads only the driver's own state.
 */
export function bot(toward?: string): Bot {
  let wasPending: number | null = null, lastLane = -1, easeT = 0;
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
    // from the ship alongside before asking again, the way a player does when boxed in
    if (wasPending !== null && p.pend === null && p.lane === lastLane) easeT = 2.5;
    wasPending = p.pend; lastLane = p.lane;
    if (easeT > 0) { easeT -= STEP; st.speedSet = Math.max(1, st.speedSet - 1); }
    // move out of a lane that is coned off ahead, the way the HUD tells a player to
    const out = d.sim.traffic.stepOut(p.seg, p.lane, p.s);
    if (out !== null && p.pend === null && !d.armed) { d.laneChange(Math.sign(out - p.lane)); return; }
    // take the sat-nav's next exit: move towards its side one legal lane change at a time from twice as far out as AI
    // traffic allows itself per lane (a loaded rig waits longer for its gaps), then arm the exit lane when it is close
    const exit = p.route.find((t) => t.type === 'exit');
    if (!exit || exit.from !== p.seg || !exit.aux || p.lane < 0 || p.lane >= p.seg.lanes) return;
    const edge = exit.side > 0 ? p.seg.lanes - 1 : 0, toExit = exit.fromS - p.s;
    if (toExit < 1100 && !d.armed) d.armed = exit.aux;
    else if (!d.armed && p.pend === null && p.lane !== edge && toExit < (Math.abs(edge - p.lane) + 1) * Math.max(900, p.v * 2 * EXIT_LANE_TIME)) d.laneChange(exit.side);
  };
}
