/**
 * Pursuit support (#70) in ordinary traffic with the patrol roster on the roads: AI units by wanted level, what they do
 * and do not do, an accident keeping its responders meanwhile, and civilian traffic recovering after a roadblock.
 */
import { describe, expect, it } from 'vitest';
import { put } from '../sim/patrol-testkit';
import { Rng } from '../sim/rng';
import type { Seg } from '../network';
import type { Pursuit } from '../pursuit';
import { SUPPORT } from '../support';
import type { Veh } from '../traffic';
import { Authority } from './authority';
import { LocalNet } from './link';

const seeded = (seed: number) => { const r = new Rng(seed); return () => Math.floor(r.next() * 4294967296); };

/** an officer (ada) behind a trucker (bob) on a long motorway, in ordinary traffic; `watch` parks a third driver beside a place */
function world(seed = 11) {
  const a = new Authority({ seed, roadworks: false, hauliers: 0, speeders: 0, crimeEntropy: seeded(5), intelEntropy: seeded(6) });
  a.sim.inc.spawnT = 1e9; a.sim.inc.stopT = 1e9;
  const net = new LocalNet(a);
  const ca = net.connect('a1', 'ada', { station: 'kestrel', rttMs: 60 });
  const cb = net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
  const cw = net.connect('w1', 'wim', { station: 'kestrel', rttMs: 60 });
  const ada = a.seat('a1')!, bob = a.seat('b1')!, wim = a.seat('w1')!;
  ada.driver.startDuty('patrol');
  const seg = a.sim.net.roads.find((r) => r.name === 'Polar Express')!.f[0];
  put(ada.driver, seg, 1700, 0, 150, 3); ada.driver.veh.beacons = true;
  put(bob.driver, seg, 2000, 0, 150, 3);
  put(wim.driver, seg, 1000, 2, 0, 0); wim.driver.st.braking = true;
  bob.driver.st.money = 5000;
  net.run(0.5);
  return { a, net, ca, cb, cw, ada, bob, wim, seg, A: ada.driver.veh, B: bob.driver.veh };
}
type World = ReturnType<typeof world>;
const P = (w: World) => w.a.pursuits.active()[0] as Pursuit | undefined;
/** the officer keeps on the suspect's tail, in their lane */
const tail = (w: World, gap = 220) => () => {
  const d = w.ada.driver, v = w.B;
  if (v.seg !== d.veh.seg) return;
  const g = v.s - d.veh.s;
  d.st.speedSet = g > gap + 80 ? 5 : g < gap ? 2 : 3; d.st.braking = g < gap - 120;
  if (d.veh.lane !== v.lane && d.veh.pend === null && v.lane >= 0 && v.lane < v.seg.lanes) d.laneChange(v.lane > d.veh.lane ? 1 : -1);
};
function wanted(w: World, level: number) {
  w.ca.control({ k: 'stop', ship: w.B.id, dir: 'nearest' });
  w.net.run(0.4);
  (w.a.stops as unknown as { close(r: unknown, s: string, why: string): void }).close(w.a.stops.records()[0], 'refused', 'did not stop in time');
  w.net.run(0.3);
  P(w)!.warnLeftMs = 100;
  w.net.run(0.5, 1 / 30, tail(w));
  expect(P(w)).toMatchObject({ state: 'wanted' });
  P(w)!.offences = level - 1;
  w.net.run(0.3, 1 / 30, tail(w));
}
/** park the watcher on the other carriageway beside `s` of `seg`, so there is traffic there whoever else has driven on */
function watch(w: World, seg: Seg, s: number) {
  const p = seg.path.at(s), own = new Set(w.a.sim.net.carriageway(seg));
  let best: { seg: Seg; s: number; d: number } | null = null;
  for (const o of w.a.sim.net.segs) {
    if (o.kind !== 'motorway' || own.has(o)) continue;
    const n = o.path.nearest(p.x, p.y);
    if (!best || n.d < best.d) best = { seg: o, s: n.s, d: n.d };
  }
  put(w.wim.driver, best!.seg, best!.s, 0, 0, 0); w.wim.driver.st.braking = true;
}
const units = (w: World) => (w.a.patrols as unknown as { units: { id: string; task: string; veh: Veh | null }[] }).units;

describe('AI units on a pursuit', () => {
  it('come by the wanted level, each taken once, follow the sightings, only watch a human, and go back to their beats when it ends', () => {
    const w = world();
    wanted(w, 1);
    const id = P(w)!.id, drive = () => { tail(w)(); w.bob.driver.st.speedSet = 3; w.bob.driver.st.braking = false; };
    w.net.run(12, 1 / 30, drive);
    // level 1: the roster is not called on
    expect(w.a.support.unitsOf(id)).toEqual([]);
    expect(w.cb.pursuit[0].support).toMatchObject({ units: 0, unitsWanted: 0 });
    // a unit that has a scene is not to be had, whatever the level
    const busy = units(w).find((u) => u.veh && u.task === 'patrol');
    if (busy) busy.task = 'scene';
    const seen: string[][] = [];
    for (const level of [2, 3, 4]) {
      P(w)!.offences = level - 1;
      w.net.run(14, 1 / 30, drive);
      expect(P(w)!.level).toBe(level);
      const now = [...w.a.support.unitsOf(id)];
      seen.push(now);
      expect(now.length).toBeLessThanOrEqual(SUPPORT.units[level]);
      expect(w.ca.pursuit[0].support).toMatchObject({ units: now.length, unitsWanted: SUPPORT.units[level] });
    }
    // more as the level rose, and nobody sent was ever taken off again or sent twice
    expect(seen[0].length).toBeGreaterThanOrEqual(1);
    expect(seen[2].length).toBeGreaterThan(seen[0].length);
    expect(new Set(seen[2]).size).toBe(seen[2].length);
    for (const [i, s] of seen.entries()) if (i) expect(s.slice(0, seen[i - 1].length)).toEqual(seen[i - 1]);
    // (one whose way leads through a station is out of sight there for a moment, and still on it)
    expect(w.a.support.stats.unitsTaken).toBe(seen[2].length);
    if (busy) expect(seen[2]).not.toContain(busy.id);
    // each is a roster ship with its siren on, making for where the suspect was last seen: on their carriageway
    const road = new Set(w.a.sim.net.carriageway(w.B.seg));
    for (const u of seen[2]) {
      const v = w.a.patrols.vehOf(u);
      expect(units(w).find((x) => x.id === u)!.task).toBe('pursuit');
      if (!v) continue;
      expect(v).toMatchObject({ siren: true, type: 'police' });
      if (v.target) expect(road.has(v.target.seg)).toBe(true);
    }
    // a unit on the pursuit is not free for anything else: the roster counts it as busy
    expect(w.a.patrols.coverage().busy).toBeGreaterThanOrEqual(seen[2].length);
    // they order nobody to stop and hold nobody: the only stop record is the one the officer's order made
    expect(w.a.stops.records()).toHaveLength(1);
    expect(w.bob.driver.held).toBe(false);
    // it ends: every unit is back on its beat, with nothing of the pursuit left on it
    w.bob.driver.st.braking = true;
    w.net.run(1.5);
    w.cb.control({ k: 'surrender' });
    w.net.run(1);
    expect(P(w)).toBeUndefined();
    expect(units(w).some((u) => u.task === 'pursuit')).toBe(false);
    for (const u of seen[2]) { const v = w.a.patrols.vehOf(u); if (v) expect(v).toMatchObject({ target: null, siren: false, haste: 1 }); }
  }, 300_000);

  it('never leave an accident short: one that happens meanwhile still gets its police', () => {
    const w = world();
    wanted(w, 4);
    const id = P(w)!.id, drive = () => { tail(w)(); w.bob.driver.st.speedSet = 3; w.bob.driver.st.braking = false; };
    w.net.run(20, 1 / 30, drive);
    expect(w.a.support.unitsOf(id).length).toBeGreaterThanOrEqual(1);
    // a pile-up behind them, where the watcher is
    const inc = w.a.sim.inc.pileUp(w.seg, 1500, [0, 1]);
    expect(inc).not.toBeNull();
    let came = false;
    w.net.run(90, 1 / 30, () => { drive(); if (inc!.police) came = true; return came; });
    expect(came).toBe(true);
    // and it is not one of the pursuit's
    const mine = w.a.support.unitsOf(id).map((u) => w.a.patrols.vehOf(u));
    expect(mine).not.toContain(inc!.police);
  }, 300_000);
});

describe('units that are no longer wanted on a pursuit', () => {
  it('a driver who goes away keeps none: they go back to their beats at once, and are taken again when the driver is back', () => {
    const w = world();
    wanted(w, 4);
    const id = P(w)!.id, drive = () => { tail(w)(); w.bob.driver.st.speedSet = 3; w.bob.driver.st.braking = false; };
    w.net.run(20, 1 / 30, drive);
    const had = [...w.a.support.unitsOf(id)];
    expect(had.length).toBeGreaterThan(0);
    w.net.disconnect('b1');
    w.net.run(2, 1 / 30, tail(w));
    expect(P(w)).toMatchObject({ away: true });
    expect(w.a.support.unitsOf(id)).toEqual([]);
    expect(units(w).filter((u) => u.task === 'pursuit')).toEqual([]);
    for (const u of had) { const v = w.a.patrols.vehOf(u); if (v) expect(v).toMatchObject({ siren: false, haste: 1, target: null }); }
    // gone for good (the grace period is long past): still none
    w.net.run(60, 1 / 10, tail(w));
    expect(units(w).filter((u) => u.task === 'pursuit')).toEqual([]);
    // back: help comes afresh by the level
    w.net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
    w.net.run(12, 1 / 30);
    if (P(w)?.state === 'wanted' && !P(w)!.away) expect(w.a.support.unitsOf(id).length).toBeGreaterThan(0);
  }, 600_000);

  it('a unit caught in a crash is off the pursuit with its ship cleared, and one that nothing claims goes back too', () => {
    const w = world();
    wanted(w, 4);
    const id = P(w)!.id, drive = () => { tail(w)(); w.bob.driver.st.speedSet = 3; w.bob.driver.st.braking = false; };
    w.net.run(20, 1 / 30, drive);
    const u = w.a.support.unitsOf(id).find((x) => w.a.patrols.vehOf(x))!;
    expect(u).toBeDefined();
    const v = w.a.patrols.vehOf(u)!;
    expect(v).toMatchObject({ siren: true });
    v.state = 'crashed';
    w.net.run(0.2, 1 / 30, drive);
    expect(units(w).find((x) => x.id === u)!.task).toBe('patrol');
    expect(v).toMatchObject({ siren: false, haste: 1, target: null });
    expect(w.a.support.unitsOf(id)).not.toContain(u);
    // a unit marked as on a pursuit that no pursuit has (as a restart could leave it): back to its beat within a tick
    v.state = 'drive';
    const stray = units(w).find((x) => x.task === 'patrol' && x.veh && !w.a.support.unitsOf(id).includes(x.id))!;
    stray.task = 'pursuit'; stray.veh!.siren = true; stray.veh!.haste = 1.3;
    w.net.run(0.1, 1 / 30, drive);
    expect(stray.task).toBe('patrol');
    expect(stray.veh).toMatchObject({ siren: false, haste: 1 });
  }, 600_000);
});

describe('a roadblock in traffic', () => {
  it('keeps the closed lanes clear, lets traffic through the open one, and the road recovers once it is down', () => {
    /** the same chase with the roadblock asked for or not: civilian traffic round where it stands, stage by stage */
    const chase = (block: boolean, at?: { seg: Seg; s0: number; s1: number; lanes: number[] }) => {
      const w = world();
      wanted(w, 4);
      const id = P(w)!.id, drive = () => { tail(w)(); w.bob.driver.st.speedSet = 3; w.bob.driver.st.braking = false; };
      if (block) w.ca.control({ k: 'support', do: 'roadblock', id });
      w.net.run(0.4);
      const rb = w.a.support.roadblockOf(id);
      expect(!!rb).toBe(block);
      const b = rb ?? { ...at!, seg: w.a.sim.net.segs[w.a.sim.net.segs.indexOf(w.seg)] };
      watch(w, b.seg, b.s0 - 800);
      const off = (v: Veh) => w.a.sim.net.offset(b.seg, v.seg);
      /** civilian ships on the 2500 before the place and the 500 after it: how many, their mean speed, and who got through */
      const sample = (seconds: number) => {
        let n = 0, sum = 0, inClosed = 0, slow = 0;
        const past = new Set<number>();
        w.net.run(seconds, 1 / 10, () => {
          drive();
          for (const v of w.a.sim.traffic.vs) {
            if (v.isPlayer || v.dead || v.type === 'police') continue;
            const o = off(v);
            if (o === null) continue;
            const s = o + v.s;
            if (s > b.s0 - 2500 && s < b.s1 + 500 && v.lane >= 0 && v.lane < v.seg.lanes) { n++; sum += v.v; if (v.v < 80) slow++; }
            if (s > b.s0 + 20 && s < b.s1 - 20 && b.lanes.includes(v.lane) && v.pend === null) inClosed++;
            if (s > b.s1 + 100 && s < b.s1 + 500) past.add(v.id);
          }
        });
        return { mean: n ? sum / n : 0, n, inClosed, through: past.size, queued: n ? slow / n : 0 };
      };
      sample(SUPPORT.blockInS + 1);
      if (block) expect(rb!.up).toBe(true);
      const during = sample(SUPPORT.blockS - 6);
      if (block) expect(P(w)).toMatchObject({ state: 'wanted' });
      w.net.run(6, 1 / 30, drive);
      if (block) { expect(w.a.support.roadblockOf(id)).toBeNull(); expect(b.seg.blocks).toEqual([]); }
      const soon = sample(60), after = sample(60);
      return { b: { seg: b.seg, s0: b.s0, s1: b.s1, lanes: [...b.lanes] }, during, soon, after };
    };
    const got = chase(true), plain = chase(false, got.b);
    console.log(`roadblock traffic, mean speed with it and without: while up ${got.during.mean.toFixed(0)} / ${plain.during.mean.toFixed(0)} (${got.during.through} / ${plain.during.through} ships through), first minute after ${got.soon.mean.toFixed(0)} / ${plain.soon.mean.toFixed(0)}, second minute ${got.after.mean.toFixed(0)} / ${plain.after.mean.toFixed(0)}`);
    // while it stands: nobody in the closed lanes at the barrier, traffic slowed but still getting through the open one
    expect(got.during.inClosed).toBe(0);
    expect(got.during.through).toBeGreaterThan(5);
    expect(got.during.mean).toBeLessThan(plain.during.mean * 0.8);
    // down: the queue runs off, and in the second minute the road runs as it does with no roadblock at all
    expect(got.soon.mean).toBeGreaterThan(got.during.mean);
    expect(got.after.n).toBeGreaterThan(50);
    // (a minute's mean speed on a free road moves by a tenth from one minute to the next: compared with the slower of the two)
    expect(got.after.mean).toBeGreaterThan(Math.min(plain.soon.mean, plain.after.mean) * 0.9);
    // and nobody is left queueing: the share of ships below 80 is back to what it is without one
    expect(got.during.queued).toBeGreaterThan(0.2);
    expect(got.after.queued).toBeLessThan(Math.max(0.03, plain.after.queued * 2));
    console.log(`queued share with it and without: while up ${got.during.queued.toFixed(2)} / ${plain.during.queued.toFixed(2)}, first minute after ${got.soon.queued.toFixed(2)} / ${plain.soon.queued.toFixed(2)}, second minute ${got.after.queued.toFixed(2)} / ${plain.after.queued.toFixed(2)}`);
  }, 900_000);
});
