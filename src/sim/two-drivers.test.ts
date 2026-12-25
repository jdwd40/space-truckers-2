import { describe, expect, it } from 'vitest';
import { Sim, STEP, newDriverState, type Driver, type SimEvent } from './sim';
import { bot } from './bot';

/** a fresh career ready to pick a contract at the board */
function career() {
  const st = newDriverState();
  st.fuel = 1; st.deliveries = 1; st.mode = 'board';
  return st;
}

/** two drivers at stations far apart, each with a scripted driver, for `seconds` of world time */
function run(seed: number, seconds: number, starts: [string, string] = ['harbor', 'glacier']) {
  const sim = new Sim({ seed, roadworks: true });
  const drivers = starts.map((at, i) => sim.addDriver(`d${i + 1}`, career(), sim.net.byId[at]));
  sim.populate();
  let firstJobs: (string | null)[] = [];
  const bots = drivers.map(() => bot());
  const events = drivers.map(() => [] as SimEvent[]), roads = drivers.map(() => new Set<string>());
  let apart = 0, bothMoving = 0, nearBoth = 0;
  for (let t = 0; t < seconds; t += STEP) {
    drivers.forEach((d, i) => bots[i](d, 0));
    if (t === 0) firstJobs = drivers.map((d) => d.st.job?.from ?? null); // the contracts taken at the board
    sim.step(STEP);
    drivers.forEach((d, i) => { events[i].push(...d.drain()); roads[i].add(d.veh.seg.road); });
    sim.events.length = 0;
    const [a, b] = drivers.map((d) => d.veh);
    if (a.seg.road !== b.seg.road) apart++;
    if (a.v > 50 && b.v > 50) bothMoving++;
    if (drivers.every((d) => sim.traffic.vs.some((v) => v !== d.veh && !v.dead && Math.hypot(v.x - d.veh.x, v.y - d.veh.y) < 2000))) nearBoth++;
  }
  return { sim, drivers, events, roads, apart, bothMoving, nearBoth, firstJobs, steps: Math.round(seconds / STEP) };
}

const digest = (d: Driver) => `${d.sim.net.segs.indexOf(d.veh.seg)}:${d.veh.s.toFixed(2)}:${d.veh.lane}:${d.veh.v.toFixed(2)}:${d.pstate}:${d.st.money}:${d.st.job?.to ?? '-'}`;

describe('two drivers in one simulation', () => {
  it('drive on different roads at the same time, each with traffic around them', () => {
    const w = run(11, 60);
    expect(w.sim.drivers).toHaveLength(2);
    expect(w.sim.traffic.players).toEqual(w.drivers.map((d) => d.veh));
    expect(w.sim.traffic.views).toHaveLength(2);
    expect(w.apart).toBeGreaterThan(w.steps * 0.9);
    expect(w.bothMoving).toBeGreaterThan(w.steps * 0.5);
    expect(w.nearBoth).toBeGreaterThan(w.steps * 0.5);
    for (const [i, d] of w.drivers.entries()) {
      expect(d.st.job, d.id).not.toBeNull();
      expect(w.events[i].some((e) => e.kind === 'depart'), d.id).toBe(true);
      expect(w.roads[i].size, d.id).toBeGreaterThanOrEqual(1);
    }
    // the two careers stay separate: each took its first contract at its own station (a fast rig may since have
    // delivered it and taken another)
    expect(w.drivers[0].st).not.toBe(w.drivers[1].st);
    expect(w.firstJobs).toEqual(['harbor', 'glacier']);
  }, 120_000);

  it('keeps the solo compatibility view on the first driver', () => {
    const w = run(3, 1);
    expect(w.sim.traffic.player).toBe(w.drivers[0].veh);
    expect(w.sim.traffic.view).toBe(w.drivers[0].view);
  });

  it('is deterministic for a seed and replays the same with the drivers added in the same order', () => {
    const a = run(5, 60), b = run(5, 60);
    expect(b.drivers.map(digest)).toEqual(a.drivers.map(digest));
    expect(b.sim.traffic.vs.length).toBe(a.sim.traffic.vs.length);
    const c = run(6, 60);
    expect(c.drivers.map(digest)).not.toEqual(a.drivers.map(digest));
  }, 120_000);

  it('gives each driver its own incident history: a crash of one does not stop the other', () => {
    const w = run(21, 1);
    const [a, b] = w.drivers;
    // the second rig waits at its gate while the first gets under way in a running lane of a motorway (not docking, not
    // changing lane); then the first is rammed into a stationary ship, and only that driver is held
    const underWay = () => a.pstate === 'drive' && a.veh.seg.kind === 'motorway' && a.veh.lane >= 0 && a.veh.lane < a.veh.seg.lanes && a.veh.pend === null && a.veh.v > 150;
    b.st.braking = true; b.st.speedSet = 0;
    for (let i = 0; i < 3000 && !underWay(); i++) { bot()(a, i); w.sim.step(STEP); }
    expect(underWay()).toBe(true);
    expect(b.veh.v).toBe(0);
    const blocker = w.sim.traffic.add('van', a.veh.seg, a.veh.s + 15, a.veh.lane, 0);
    blocker.vDes = 0; blocker.aMax = 0; blocker.age = 10;
    a.st.speedSet = 5; a.st.braking = false; a.veh.v = Math.max(a.veh.v, 250);
    let crashedAt = -1;
    for (let i = 0; i < 1500 && crashedAt < 0; i++) {
      bot()(b, i);
      w.sim.step(STEP);
      if (a.veh.state === 'crashed') crashedAt = i;
    }
    expect(crashedAt).toBeGreaterThanOrEqual(0);
    expect(w.sim.inc.playerIncident(a.veh)).not.toBeNull();
    expect(w.sim.inc.playerIncident(b.veh)).toBeNull();
    expect(b.veh.state).not.toBe('crashed');
    expect(['drive', 'docking']).toContain(b.pstate); // wherever its own run has got to
  }, 120_000);

  it('credits both drivers once when their rigs crash into each other: each clock gets its extra time, the fee lands on the one at fault', () => {
    const w = run(31, 1), [a, b] = w.drivers;
    // both rigs driving on the same stretch of road, b stopped in a's lane just ahead
    const seg = a.veh.seg;
    for (const d of w.drivers) { d.st.mode = 'drive'; d.pstate = 'drive'; d.station = null; d.st.job = { id: `${d.id}-job`, cargo: 'Crates', from: 'harbor', to: 'kestrel', cls: 0, pay: 100, dist: 1000, stage: 'deliver', target: 300, elapsed: 0 } as never; }
    b.veh.seg.veh.splice(b.veh.seg.veh.indexOf(b.veh), 1);
    b.veh.seg = seg; b.veh.s = a.veh.s + 60; b.veh.lane = a.veh.lane; b.veh.lat = seg.laneLat(b.veh.lane); b.veh.v = 0; b.veh.resetTrail(); seg.veh.push(b.veh);
    b.st.braking = true; b.st.speedSet = 0;
    a.st.braking = false; a.st.speedSet = 5; a.veh.v = 250; a.veh.resetTrail();
    w.sim.traffic.localT = Infinity; w.sim.traffic.spawnT.fill(Infinity); w.sim.inc.spawnT = w.sim.inc.stopT = Infinity;
    const got = w.drivers.map(() => [] as SimEvent[]);
    const moneyBefore = w.drivers.map((d) => d.st.money);
    let released = 0;
    for (let i = 0; i < 20000 && released < 2; i++) {
      w.sim.step(STEP);
      w.drivers.forEach((d, j) => { for (const e of d.drain()) { got[j].push(e); if (e.kind === 'toast' && /All fixed/.test(e.msg)) released++; } });
    }
    expect(released).toBe(2);
    const inc = w.sim.inc.list.find((i) => i.cas.includes(a.veh))!;
    expect(inc.cas).toEqual([a.veh, b.veh]);
    for (const [j, d] of w.drivers.entries()) {
      const toasts = got[j].filter((e) => e.kind === 'toast').map((e) => (e as { msg: string }).msg);
      expect(toasts.filter((m) => m.startsWith('💥 Accident')), d.id).toHaveLength(1);
      expect(toasts.filter((m) => /All fixed/.test(m)), d.id).toHaveLength(1);
      expect(got[j].filter((e) => e.kind === 'track' && e.name === 'death'), d.id).toHaveLength(1);
      expect(d.st.job!.target, d.id).toBe(325);
      expect(d.veh.state, d.id).toBe('drive');
    }
    // a ran into b from behind: a pays, b does not
    expect(a.st.money).toBeLessThan(moneyBefore[0]);
    expect(b.st.money).toBe(moneyBefore[1]);
    expect(a.st.fines).toBeGreaterThan(0);
    expect(b.st.fines).toBe(0);
  }, 120_000);
});
