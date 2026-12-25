/**
 * A scripted driver that plays through a network client (#48): it reads only what its client shows the driver and
 * acts only through controls the protocol carries, exactly like a person at the keyboard. It keeps to the posted
 * limit, moves over for the sat-nav's exits and takes the first open contract (towards `toward`, if offered).
 */
import type { SimEvent } from '../sim/sim';
import type { Job } from '../sim/rules';
import type { NetClient } from './client';

export type NetBot = (c: NetClient, events: SimEvent[]) => void;

export function netBot(toward?: string): NetBot {
  let board: Job[] | null = null;
  let laneT = 0, boardT = -Infinity;
  /** loads asked for and not had (another driver was first, say): the board shown again right after is the old one */
  const tried = new Set<string>();
  return (c, events) => {
    for (const e of events) if (e.kind === 'board') board = e.jobs;
    if (c.unacked > 0 || c.closed) return;
    const d = c.driver, st = d.st, p = d.veh;
    // still at the board a while after taking a job (the request was refused, say): look at the board again
    if (st.mode === 'board' && !board && c.lastBoard && c.ct - boardT > 2) board = c.lastBoard.jobs;
    if (st.mode === 'board' && board && d.station) {
      boardT = c.ct;
      const here = d.station.id, rows = board.filter((j) => !j.locked && !tried.has(j.id)), open = rows.filter((j) => j.from === here);
      const job = open.find((j) => j.to === toward) ?? open[0] ?? rows[0];
      board = null;
      if (job) { tried.add(job.id); c.control({ k: 'accept', job: job.id }); }
      return;
    }
    if (st.mode === 'drive' && tried.size) tried.clear();
    // a lay-by is a break, not a destination: pull out again
    if (st.mode === 'drive' && d.pstate === 'parked') { c.control({ k: 'speed', n: 2 }); return; }
    if (st.mode !== 'drive' || d.pstate !== 'drive' || p.state === 'crashed') return;
    // hold the lowest posted limit within braking distance ahead
    const ahead = d.net.place(p.seg, p.s + 450);
    const want = Math.max(1, Math.min(5, Math.min(p.seg.limitAt(p.s), ahead.seg.limitAt(ahead.s))));
    if (st.braking || st.speedSet !== want) { c.control({ k: 'speed', n: want }); return; }
    // a lane that ends ahead (the HUD's lane-drop warning): move in a lane at a time, from where the sat-nav warns
    const drop = p.seg.drop > 0 && p.lane >= p.seg.lanes - p.seg.drop && p.lane < p.seg.lanes && p.s > p.seg.len - 2200;
    if (drop && p.pend === null && c.ct - laneT >= 0.8) { laneT = c.ct; c.control({ k: 'lane', d: -1 }); return; }
    // move over for the sat-nav's next exit a lane at a time, then into the exit lane; ask again while traffic is in the
    // way (a blocked lane change lapses after a while)
    const exit = p.route.find((t) => t.type === 'exit');
    if (!exit || exit.from !== p.seg || !exit.aux || exit.fromS - p.s > 2500 || p.pend !== null) return;
    if (p.lane < 0 || p.lane >= p.seg.lanes || c.ct - laneT < 0.8) return;
    // from the edge lane, step out only into this exit's own lane (an earlier outer lane may be a lay-by or
    // another exit)
    const edge = exit.side > 0 ? p.seg.lanes - 1 : 0;
    if (p.lane === edge && p.seg.auxAt(p.s + 40, exit.side) !== exit.aux) return;
    laneT = c.ct;
    c.control({ k: 'lane', d: exit.side });
  };
}
