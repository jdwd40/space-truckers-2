/**
 * Ten-lane recovery (#53): with the trunk of the M1 filled to its class density, merges and lane drops leave nobody
 * stranded, a three-lane closure keeps the road flowing, and a pile-up across four middle lanes is attended, cleared
 * and drained without the traffic behind it deadlocking.
 */
import { describe, expect, it } from 'vitest';
import { Sim, STEP, newDriverState } from './sim/sim';
import { Network, type Seg } from './network';
import type { Veh } from './traffic';

/** a seeded world, one docked driver whose view is parked at `at`, the roads around it filled */
function world(seed: number, at: { x: number; y: number }) {
  const sim = new Sim({ seed, roadworks: false });
  sim.inc.spawnT = sim.inc.stopT = Infinity;
  const st = newDriverState(); st.fuel = 1;
  const d = sim.addDriver('d', st, sim.net.byId.terra);
  d.followView = false; d.view.x = at.x; d.view.y = at.y;
  sim.populate();
  return sim;
}
/**
 * The ten-lane fixture (two stations, 18 km of super-spaceway, a lay-by at 900 on the middle section), its roads
 * filled around a view parked at `s` on the forward middle section; nobody drives, so no random incidents either.
 */
function fixtureWorld(seed: number, s: number) {
  const sim = new Sim({ seed, roadworks: false, net: Network.spacewayFixture() });
  sim.inc.spawnT = sim.inc.stopT = Infinity;
  const seg = sim.net.roads[0].f[2], at = seg.path.at(s);
  sim.traffic.views[0] = { x: at.x, y: at.y, r: 1600 };
  sim.populate();
  return { sim, seg };
}
const trunk = (sim: Sim): Seg => sim.net.segs.find((s) => s.name === 'M1 East' && s.lanes === 10)!;
const chainOf = (sim: Sim, name: string): Seg[] => sim.net.segs.filter((s) => s.name === name).sort((a, b) => (sim.net.offset(a, b) ?? 0) > 0 ? -1 : 1);
const live = (sim: Sim) => sim.traffic.vs.filter((v) => !v.dead && !v.isPlayer);

/**
 * Watches for traffic standing still with no reason to: AI ships in a running lane of the watched sections, not at a
 * dock gate, a signal or part of an incident, at under 3 units/s. Reports the longest such spell and who had it.
 */
function stillWatch(sim: Sim, segs: Set<Seg>) {
  const still = new Map<Veh, number>();
  let worst = 0, who = '';
  return {
    tick(dt: number) {
      for (const v of live(sim)) {
        if (!segs.has(v.seg) || v.lane < 0 || v.lane >= v.seg.lanes || v.state !== 'drive' || v.gate || v.stopAt !== null || sim.traffic.durableOf(v)) { still.delete(v); continue; }
        if (v.v >= 3) { still.delete(v); continue; }
        const t = (still.get(v) ?? 0) + dt;
        still.set(v, t);
        if (t > worst) { worst = t; who = `${v.type} ${v.id} lane ${v.lane} at ${v.s | 0} on ${v.seg.name} (lead gap ${v.leadGap | 0}, pend ${v.pend})`; }
      }
    },
    get worst() { return worst; }, get who() { return who; },
  };
}
/** counts ships crossing `s` on `seg` */
function flowCounter(sim: Sim, seg: Seg, s: number) {
  const before = new Set<Veh>();
  let n = 0;
  return {
    tick() {
      for (const v of seg.veh) {
        if (v.isPlayer) continue;
        if (v.s < s) before.add(v);
        else if (before.has(v)) { before.delete(v); n++; }
      }
    },
    take() { const k = n; n = 0; return k; },
  };
}
function run(sim: Sim, seconds: number, each?: (t: number) => boolean | void) {
  const n = Math.round(seconds / STEP);
  for (let i = 0; i < n; i++) { sim.step(STEP); if (each?.((i + 1) * STEP) === true) return (i + 1) * STEP; }
  return seconds;
}

describe('ten-lane recovery', () => {
  it('merges onto, along and off the ten-lane trunk without stranding anyone', () => {
    const probe = new Sim({ seed: 1, roadworks: false });
    const E = trunk(probe), joinIn = E.path.at(0), joinOut = E.path.at(E.len);
    // the neighbourhood sits on the trunk's downstream end: the lane drop from ten lanes to nine, with traffic coming off the trunk
    const sim = world(5, { x: (joinOut.x * 3 + joinIn.x) / 4, y: (joinOut.y * 3 + joinIn.y) / 4 });
    const chain = chainOf(sim, 'M1 East');
    expect(chain.map((s) => s.lanes)).toEqual([9, 10, 9]);
    const watch = stillWatch(sim, new Set(chain));
    const Eh = trunk(sim), flow = flowCounter(sim, Eh, Eh.len - 100);
    let passed = 0, dropped = 0;
    const wasOuter = new Set<Veh>();
    run(sim, 90, () => {
      watch.tick(STEP); flow.tick();
      for (const v of Eh.veh) if (!v.isPlayer && v.lane === 9 && v.s > Eh.len - 3000) wasOuter.add(v);
      for (const v of wasOuter) if (v.seg === chain[2] && v.lane <= 8) { dropped++; wasOuter.delete(v); }
    });
    passed = flow.take();
    expect(passed).toBeGreaterThan(40);
    // ships that were in the tenth lane merged left before the drop and carried on along the nine-lane approach
    expect(dropped).toBeGreaterThan(5);
    expect(watch.worst, watch.who).toBeLessThan(20);
  }, 120_000);

  it('keeps a ten-lane carriageway flowing past a closure of three lanes', () => {
    const { sim, seg } = fixtureWorld(5, 3800);
    expect(seg.lanes).toBe(10);
    let s0 = 2400, site = null;
    for (; s0 < seg.len - 4000 && !site; s0 += 100) site = sim.works.add(seg, s0, s0 + 1500, [7, 8, 9]);
    s0 -= 100;
    expect(site).toBeTruthy();
    expect(site!.open).toEqual([0, 1, 2, 3, 4, 5, 6]);
    const watch = stillWatch(sim, new Set([seg])), flow = flowCounter(sim, seg, s0 + 1600);
    const windows: number[] = [];
    let inCones = 0;
    run(sim, 120, (t) => {
      watch.tick(STEP); flow.tick();
      if (Math.abs(t - Math.round(t / 20) * 20) < STEP / 2 && t > 0) windows.push(flow.take());
      // nobody drives through the cones (once the ships the cones went down on top of have driven out)
      if (t > 15) for (const v of seg.veh) if (!v.isPlayer && !v.emergency && v.lane >= 7 && v.lane < 10 && v.s > s0 + 50 && v.s < s0 + 1450 && Math.abs(v.lat - seg.laneLat(v.lane)) < 3) inCones++;
    });
    expect(windows.length).toBe(6);
    for (const n of windows) expect(n).toBeGreaterThan(4);
    expect(inCones).toBe(0);
    expect(watch.worst, watch.who).toBeLessThan(25);
  }, 120_000);

  it('attends, clears and drains a pile-up across four middle lanes without deadlock', () => {
    const { sim, seg: Eh } = fixtureWorld(5, 3000);
    run(sim, 10);
    // the first spot from 3.8 km on with room for a row of four wrecks
    let at = 3800, inc = null;
    for (; at < 6000 && !inc; at += 200) inc = sim.inc.pileUp(Eh, at, [3, 4, 5, 6]);
    expect(inc).toBeTruthy();
    at = inc!.cas[0].s;
    expect(inc!.cas).toHaveLength(4);
    const watch = stillWatch(sim, new Set([Eh])), flow = flowCounter(sim, Eh, at + 400);
    let arrived = false, cleared = -1;
    const windows: number[] = [];
    const t = run(sim, 300, (t) => {
      watch.tick(STEP); flow.tick();
      if (inc!.policeHere && inc!.towHere) arrived = true;
      if (Math.abs(t - Math.round(t / 15) * 15) < STEP / 2 && t > 0 && !inc!.done) windows.push(flow.take());
      if (inc!.done && cleared < 0) cleared = t;
      // stopped: nobody in the blocked lanes behind the wreck is still there once the scene is settled
      return inc!.done && t > cleared + 45;
    });
    expect(inc!.lanes).toEqual([3, 4, 5, 6]);
    expect(arrived, 'police and repair truck reached the scene across the lanes').toBe(true);
    expect(cleared).toBeGreaterThan(0);
    expect(t).toBeLessThan(300);
    // traffic kept passing the scene in the open lanes the whole time (the scene is cleared in under a minute)
    expect(windows.length).toBeGreaterThanOrEqual(2);
    for (const n of windows) expect(n).toBeGreaterThan(5);
    // nobody waited behind the wreck for ever: everyone in a blocked lane worked across to an open one
    expect(watch.worst, watch.who).toBeLessThan(60);
    // and once the road is clear, the queue behind it has drained
    const stuck = live(sim).filter((v) => v.seg === Eh && v.s > at - 3000 && v.s < at + 400 && v.v < 3 && v.state === 'drive');
    expect(stuck.map((v) => `${v.type} lane ${v.lane} at ${v.s | 0}`).slice(0, 5).join('; ')).toBe('');
    for (const c of inc!.cas) expect(c.state === 'drive' || c.state === 'leave' || c.dead).toBe(true);
  }, 240_000);
});
