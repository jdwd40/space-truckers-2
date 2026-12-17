import type { Driver } from './sim';

/** a scripted driver: what it does to its controls before each step */
export type Bot = (d: Driver, step: number) => void;

/**
 * A driver who keeps to the posted limit, moves over for the exits the sat-nav shows and accepts the first contract
 * offered to `toward` (or any) at every board. Deterministic: it reads only the driver's own state.
 */
export function bot(toward?: string): Bot {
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
    // take the sat-nav's next exit: arm the exit lane when it is close
    const exit = p.route.find((t) => t.type === 'exit');
    if (exit && exit.from === p.seg && exit.aux && exit.fromS - p.s < 1100 && !d.armed && p.lane >= 0 && p.lane < p.seg.lanes) d.armed = exit.aux;
  };
}
