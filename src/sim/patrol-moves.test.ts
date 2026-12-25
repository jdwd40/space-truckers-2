/**
 * Patrol driving on the road (#61), in one simulation: the patrol car's handling beside a standard truck, AI traffic
 * clearing the way for its emergency lights (and holding when boxed in), and each manoeuvre allowed and refused under
 * its defined conditions, with no outright moves. The authority's side (who may ask, two clients agreeing) is in
 * `src/multiplayer/patrol-road.test.ts`.
 */
import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { calculateHandling } from '../handling';
import { Network, type Seg } from '../network';
import { isAcross, YIELD, type Veh } from '../traffic';
import { MAX_FLASH_HZ, PATROL_CAR, PATROL_LAMP_SWITCH_HZ, SIREN_EARSHOT, patrolLampLit, roofLamp, sirenLevel, type PatrolMove } from './patrol';
import { onStrip, stripLimit } from './patrol-rules';
import { CLASSES, SPEEDS } from './rules';
import { STEP } from './sim';
import { emptyRoads, mid, npc, put, run, scene, type Scene } from './patrol-testkit';

emptyRoads();

/** the most a ship can move in one step: its speed, plus sliding sideways at the lane-change rate */
const STEP_REACH = (v: number) => (v + 80) * STEP + 0.5;
const rules = (sc: Scene) => sc.sim.patrolMoves!;
const ask = (sc: Scene, m: PatrolMove) => { const why = rules(sc).check(sc.d, m); if (!why) rules(sc).apply(sc.d, m); return why; };
const road = (net: Network, name: string) => net.roads.find((r) => r.name === name)!;
const belt = (sc: Scene) => road(sc.sim.net, 'Ember Belt').f[0]; // three lanes each way, 53 km, no junction
const fixture = () => Network.spacewayFixture();
/** numbers for the evidence file, written when PATROL_EVIDENCE names a directory */
function record(name: string, data: unknown) {
  const dir = process.env.PATROL_EVIDENCE;
  if (dir) writeFileSync(`${dir}/${name}.json`, JSON.stringify(data, (_k, v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v), 1));
}

describe('patrol car handling beside a standard truck', () => {
  /** from a standstill to cruise at the posted limit's setting, then a full stop, then one lane change at speed */
  const trial = (officer: boolean, load?: number) => {
    const sc = scene({ officer }), seg = belt(sc), set = seg.limitAt(2000);
    if (load !== undefined) { sc.d.st.job = { id: 'j', cargo: 'x', from: 'a', to: 'b', cls: load, pay: 0, dist: 0, stage: 'deliver', target: 999, elapsed: 0 }; sc.d.refreshRig(); }
    put(sc.d, seg, 2000, 1, 0, set);
    let to200 = NaN;
    run(sc, 14, (now) => { if (Number.isNaN(to200) && sc.p.v >= 200) to200 = now; });
    const top = sc.p.v, s0 = sc.p.s;
    sc.d.toggleBrake();
    let stopT = NaN;
    run(sc, 20, (now) => { if (sc.p.v <= 0.5) { stopT = now; return true; } });
    const stopDist = sc.p.s - s0;
    put(sc.d, seg, 9000, 1, 200, set);
    sc.d.laneChange(-1);
    let laneT = NaN;
    run(sc, 6, (now) => { if (sc.p.lane === 0 && Math.abs(sc.p.lat - seg.laneLat(0)) < 1) { laneT = now; return true; } });
    return { set, top, to200, stopT, stopDist, laneT, veh: { aMax: sc.p.aMax, bComf: sc.p.bComf, maxBrake: sc.p.maxBrake, trailers: [...sc.p.trailers], w: sc.p.w, cab: sc.p.cab } };
  };
  it('accelerates, brakes and travels faster than the truck, whose own handling is exactly as before', () => {
    const car = trial(true), truck = trial(false), loaded = trial(false, 3);
    // the truck: the standard cab's limits, untouched by this work, and its trailers follow the load as ever
    expect(truck.veh).toMatchObject({ ...calculateHandling(90, 1, 0), trailers: [], w: 17, cab: 26 });
    expect(loaded.veh).toMatchObject({ ...calculateHandling(90, 1, CLASSES[3].payloadTonnes), trailers: CLASSES[3].trailers });
    expect(truck.top).toBeCloseTo(SPEEDS[truck.set], 0);
    // the car
    expect(car.veh).toMatchObject({ aMax: PATROL_CAR.aMax, bComf: PATROL_CAR.bComf, maxBrake: PATROL_CAR.maxBrake, trailers: [], w: PATROL_CAR.w, cab: PATROL_CAR.cab });
    expect(car.top).toBeCloseTo(SPEEDS[car.set] * PATROL_CAR.speed, 0);
    expect(car.to200).toBeLessThan(truck.to200 * 0.75);
    // it stops in less time from its higher speed, and in less distance than the truck from the truck's
    expect(car.stopT).toBeLessThan(truck.stopT);
    expect(car.stopDist).toBeLessThan(truck.stopDist * (car.top / truck.top) ** 2);
    expect(loaded.to200).toBeGreaterThan(truck.to200);
    expect(loaded.stopDist).toBeGreaterThan(truck.stopDist);
    record('handling', { car, truck, loaded });
    // changing lane is the lane model's, the same for both
    expect(car.laneT).toBeCloseTo(truck.laneT, 1);
  }, 60_000);
});

describe('AI traffic and a patrol car\'s emergency lights', () => {
  /** ships ahead of the car in its lane on a three-lane road; what each does, and how the car gets on */
  const narrow = (lights: boolean, siren = false) => {
    const sc = scene(), seg = belt(sc), tr = sc.sim.traffic;
    put(sc.d, seg, 4600, 0, 250, 4);
    sc.p.beacons = lights; sc.p.siren = siren;
    const ahead = [0, 1, 2, 3].map((i) => npc(sc.sim, seg, 6500 + i * 260, 0, i % 2 ? 'rig' : 'van', 215));
    const seen = new Map<Veh, { signalled: boolean; moved: number; hold: boolean; laneAsPassed: number }>(ahead.map((o) => [o, { signalled: false, moved: NaN, hold: false, laneAsPassed: NaN }]));
    const first = { range: NaN };
    const { maxJump } = run(sc, 50, (t) => {
      for (const o of ahead) {
        const r = seen.get(o)!;
        if (o.yielding === 'move' && o.sig !== 0) { r.signalled = true; if (Number.isNaN(first.range)) first.range = o.s - o.totLen - sc.p.s; }
        if (o.yielding === 'hold') r.hold = true;
        if (Number.isNaN(r.moved) && o.lane !== 0 && Math.abs(o.lat - seg.laneLat(o.lane)) < 2) r.moved = t;
        if (Number.isNaN(r.laneAsPassed) && sc.p.s > o.s) r.laneAsPassed = o.lane;
      }
    });
    void tr;
    return { sc, seg, ahead, seen, maxJump, range: first.range, passed: ahead.filter((o) => o.s < sc.p.s).length };
  };

  it('signals and moves over on a narrower road, lets the car through, and carries on as before', () => {
    const w = narrow(true);
    for (const o of w.ahead) {
      const r = w.seen.get(o)!;
      expect(r.signalled).toBe(true);
      expect(r.moved).toBeLessThan(50);
      expect(r.laneAsPassed).toBeGreaterThanOrEqual(1); // out of the car's lane as it came through
      // back to ordinary driving: nothing left of the yield, moving at its own speed, on the carriageway
      expect(o.yielding).toBeNull();
      expect(o.pend).toBeNull();
      expect(o.state).toBe('drive');
      expect(o.v).toBeGreaterThan(150);
    }
    expect(w.passed).toBe(4);
    expect(w.sc.bumps).toBe(0);
    expect(w.sc.p.v).toBeGreaterThan(330);
    // they react inside the lights' range, not before
    expect(w.range).toBeLessThanOrEqual(YIELD.range + 350 * YIELD.lead + 1);
    // the siren carries further
    const loud = narrow(true, true);
    expect(loud.range).toBeGreaterThan(w.range + 100);
    expect(loud.range).toBeLessThanOrEqual(YIELD.sirenRange + 350 * YIELD.lead + 1);
    expect(loud.sc.bumps).toBe(0);
    // without the lights nobody moves and the car queues behind them
    const dark = narrow(false);
    for (const o of dark.ahead) { expect(o.lane).toBe(0); expect(dark.seen.get(o)!.signalled).toBe(false); }
    expect(dark.passed).toBe(0);
    expect(dark.sc.bumps).toBe(0);
    expect(dark.sc.p.v).toBeLessThan(230);
    record('yield-narrow', { lights: { range: w.range, passed: w.passed, carSpeed: w.sc.p.v }, siren: { range: loud.range, passed: loud.passed }, dark: { passed: dark.passed, carSpeed: dark.sc.p.v } });
  }, 60_000);

  it('holds its lane and speed when boxed in, moves once there is room, and never takes a reserved strip to do it', () => {
    const sc = scene(), seg = belt(sc);
    put(sc.d, seg, 6000, 0, 250, 4);
    sc.p.beacons = true; sc.p.siren = true;
    // a van in the car's lane with ships alongside it in both other lanes: nowhere to go
    const van = npc(sc.sim, seg, 6400, 0, 'van', 215);
    const wall = [npc(sc.sim, seg, 6410, 1, 'rig', 215), npc(sc.sim, seg, 6405, 2, 'rig', 215)];
    let held = 0, minV = Infinity, strip = false;
    run(sc, 12, () => {
      if (van.yielding === 'hold') held++;
      minV = Math.min(minV, van.v);
      for (const o of [van, ...wall]) if (o.lane < 0 || o.lane >= seg.lanes || (o.pend !== null && (o.pend < 0 || o.pend >= seg.lanes))) strip = true;
    });
    expect(held).toBeGreaterThan(100);
    expect(van.lane).toBe(0);
    expect(minV).toBeGreaterThan(205);
    expect(strip).toBe(false);
    // the car has come up behind and is held to the van's speed, not through it
    expect(sc.p.s).toBeLessThan(van.s - van.totLen);
    expect(sc.p.v).toBeLessThan(230);
    expect(sc.bumps).toBe(0);
    // the ship beside it drops back: there is room, and the van signals and goes
    wall[0].vDes = 120;
    let moved = false;
    run(sc, 25, () => { if (van.lane === 1) { moved = true; return true; } });
    expect(moved).toBe(true);
    run(sc, 8);
    expect(sc.p.s).toBeGreaterThan(van.s);
    expect(van.yielding).toBeNull();
    expect(van.v).toBeGreaterThan(200);
    expect(sc.bumps).toBe(0);
  }, 60_000);

  it('opens a way through a ten-lane queue where there is room, holds where there is none, and the queue carries on after', () => {
    /** a slow queue across all ten lanes of a super-spaceway, packed except for gaps in the two lanes beside the car's */
    const queue = (lights: boolean) => {
      const sc = scene({ net: fixture() }), seg = sc.sim.net.roads[0].f[1], n = seg.lanes, lane = 4;
      put(sc.d, seg, 2000, lane, 150, 3);
      sc.p.beacons = lights; sc.p.siren = lights;
      const ships: Veh[] = [];
      for (let l = 0; l < n; l++) for (let i = 0; i < 8; i++) {
        if ((l === lane - 1 || l === lane + 1) && i % 3 !== 0) continue; // room to move into
        ships.push(npc(sc.sim, seg, 2300 + i * 75 + (l % 2) * 20, l, i % 4 === 0 ? 'rig' : 'van', 50));
      }
      const inLane = ships.filter((o) => o.lane === lane), moved = new Set<Veh>(), held = new Set<Veh>(), signalled = new Set<Veh>();
      let strip = false;
      run(sc, 55, () => {
        for (const o of ships) {
          if (o.yielding === 'hold') held.add(o);
          if (o.yielding === 'move' && o.sig !== 0) signalled.add(o);
          if (o.lane < 0 || o.lane >= n || (o.pend !== null && (o.pend < 0 || o.pend >= n))) strip = true;
        }
        for (const o of inLane) if (o.lane !== lane) moved.add(o);
      });
      const passed = ships.filter((o) => o.s < sc.p.s).length;
      return { sc, seg, ships, inLane, moved, held, signalled, strip, passed, carS: sc.p.s, lead: Math.max(...ships.map((o) => o.s)) };
    };
    const w = queue(true), dark = queue(false);
    // ships in its lane signalled and moved into the gaps; ones with nowhere to go held their lane
    expect(w.moved.size).toBeGreaterThanOrEqual(5);
    for (const o of w.moved) expect(w.signalled.has(o)).toBe(true);
    expect(w.held.size).toBeGreaterThan(0);
    expect(w.strip).toBe(false);
    expect(w.sc.bumps).toBe(0);
    // the car got through the queue; without lights it sat at the back of it
    expect(w.ships.filter((o) => o.lane === 4 && o.s > w.carS)).toHaveLength(0);
    expect(w.sc.p.v).toBeGreaterThan(200);
    expect(w.passed).toBeGreaterThan(w.ships.length * 0.75);
    expect(dark.sc.p.v).toBeLessThan(60);
    expect(dark.moved.size).toBe(0);
    expect(dark.signalled.size).toBe(0);
    expect(dark.passed).toBe(0);
    expect(dark.sc.bumps).toBe(0);
    // the queue carries on as a queue: nobody still yielding, signalling for it, stopped or off the running lanes
    for (const o of w.ships) {
      expect(o.yielding).toBeNull();
      expect(o.state).toBe('drive');
      expect(o.v).toBeGreaterThan(30);
      expect(o.lane).toBeGreaterThanOrEqual(0);
      expect(o.lane).toBeLessThan(w.seg.lanes);
    }
    record('yield-queue', {
      lanes: w.seg.lanes, ships: w.ships.length, inCarLane: w.inLane.length,
      lights: { movedOver: w.moved.size, heldBoxedIn: w.held.size, passed: w.passed, carSpeed: w.sc.p.v, carTravelled: w.carS - 2000, collisions: w.sc.bumps },
      noLights: { movedOver: dark.moved.size, passed: dark.passed, carSpeed: dark.sc.p.v, carTravelled: dark.carS - 2000, collisions: dark.sc.bumps },
    });
  }, 120_000);

  it('stops clearing the way as soon as the lights go off', () => {
    const sc = scene(), seg = belt(sc);
    put(sc.d, seg, 6000, 0, 215, 3);
    sc.p.beacons = true;
    const van = npc(sc.sim, seg, 6300, 0, 'van', 215);
    npc(sc.sim, seg, 6300, 1, 'rig', 215); // alongside: the van can only signal and wait
    run(sc, 3);
    expect(van.yielding).not.toBeNull();
    sc.p.beacons = false;
    run(sc, 1.5);
    expect(van.yielding).toBeNull();
    expect(van.pend).toBeNull();
    expect(van.lane).toBe(0);
  }, 60_000);
});

describe('patrol manoeuvres on the road', () => {
  const stop = (sc: Scene) => { if (!sc.d.st.braking) sc.d.toggleBrake(); run(sc, 8, () => sc.p.v < 0.5); };
  const go = (sc: Scene, set = 3) => sc.d.setSpeed(set);
  /** a ship standing on a strip (a breakdown waiting for its crew) */
  const parked = (sc: Scene, seg: Seg, s: number, lane: number) => { const o = npc(sc.sim, seg, s, lane, 'van', 0); o.state = 'broken'; o.hazard = true; o.v = 0; return o; };
  const lit = (sc: Scene, seg: Seg, s: number, lane: number, v = 200, set = 3) => { put(sc.d, seg, s, lane, v, set); sc.p.beacons = true; };

  it('takes the hard shoulder from the outside lane only, when it is there and clear, and holds it while the lights are on', () => {
    const sc = scene(), seg = belt(sc), n = seg.lanes;
    lit(sc, seg, 5000, 0);
    expect(ask(sc, 'emergency')).toBe('no emergency lane on this road');
    expect(ask(sc, 'shoulder')).toBe('move to the outside lane first');
    expect(ask(sc, 'rejoin')).toBe('already in the running lanes');
    lit(sc, seg, 5000, n - 1);
    const wreck = parked(sc, seg, 5020, n);
    run(sc, 0.1);
    expect(ask(sc, 'shoulder')).toBe('the shoulder is not clear');
    expect(sc.p.emergency).toBe(false);
    wreck.dead = true;
    run(sc, 0.1);
    // check changes nothing
    const before = JSON.stringify([sc.p.lane, sc.p.pend, sc.p.emergency, sc.p.s, sc.p.lat]);
    expect(rules(sc).check(sc.d, 'shoulder')).toBeNull();
    expect(JSON.stringify([sc.p.lane, sc.p.pend, sc.p.emergency, sc.p.s, sc.p.lat])).toBe(before);
    expect(ask(sc, 'shoulder')).toBeNull();
    expect(sc.p.pend).toBe(n);
    const { maxJump } = run(sc, 3);
    expect(sc.p.lane).toBe(n);
    expect(sc.p.lat).toBeCloseTo(seg.laneLat(n), 0);
    expect(sc.p.emergency).toBe(true);
    expect(maxJump).toBeLessThan(STEP_REACH(sc.p.v));
    expect(ask(sc, 'shoulder')).toBe('already on the shoulder');
    // it stays there, driving, with the lights on
    run(sc, 6);
    expect(sc.p.lane).toBe(n);
    expect(sc.p.v).toBeGreaterThan(200);
    // lights off: back into the running lanes by itself, and the manoeuvre is over
    sc.p.beacons = false;
    run(sc, 4);
    expect(sc.p.lane).toBe(n - 1);
    expect(sc.p.emergency).toBe(false);
    expect(sc.bumps).toBe(0);
  }, 60_000);

  it('queues behind a ship standing on the shoulder, and rejoins only into a gap', () => {
    const sc = scene(), seg = belt(sc), n = seg.lanes;
    lit(sc, seg, 5000, n - 1);
    expect(ask(sc, 'shoulder')).toBeNull();
    run(sc, 2);
    const wreck = parked(sc, seg, sc.p.s + 900, n);
    run(sc, 12);
    // no way through and no immunity: the car has stopped short of it
    expect(sc.p.v).toBeLessThan(1);
    expect(sc.p.s).toBeLessThan(wreck.s - wreck.totLen);
    expect(wreck.s - wreck.totLen - sc.p.s).toBeLessThan(30);
    expect(sc.bumps).toBe(0);
    // a ship alongside in the running lane: no gap
    const beside = npc(sc.sim, seg, sc.p.s + 5, n - 1, 'rig', 0);
    beside.state = 'broken';
    run(sc, 0.1);
    expect(ask(sc, 'rejoin')).toBe('no gap to rejoin yet');
    expect(sc.p.lane).toBe(n);
    beside.dead = true;
    run(sc, 0.1);
    expect(ask(sc, 'rejoin')).toBeNull();
    go(sc);
    run(sc, 3);
    expect(sc.p.lane).toBe(n - 1);
    expect(sc.p.emergency).toBe(false);
    expect(sc.bumps).toBe(0);
  }, 60_000);

  it('leaves the shoulder before a junction, waiting short of it when there is no gap, and is refused the shoulder close to one', () => {
    const sc = scene(), seg = road(sc.sim.net, 'Ore Road').f[1], n = seg.lanes;
    const exit = seg.aux.find((z) => z.type === 'exit' && z.side > 0)!;
    lit(sc, seg, exit.s0 - 500, n - 1);
    expect(ask(sc, 'shoulder')).toBe('junction ahead: the shoulder ends');
    lit(sc, seg, exit.s0 - 1700, n - 1);
    expect(stripLimit(seg, n, sc.p.s)).toBeCloseTo(1700, 0);
    expect(ask(sc, 'shoulder')).toBeNull();
    run(sc, 2);
    expect(sc.p.lane).toBe(n);
    // a standing queue in the outside lane all the way to the junction: no gap to go back into
    const wall: Veh[] = [];
    for (let at = exit.s0 + 100; at > exit.s0 - 1300; at -= 55) wall.push(parked(sc, seg, at, n - 1));
    let minGap = Infinity;
    run(sc, 16, () => { minGap = Math.min(minGap, exit.s0 - sc.p.s); });
    // it never ran on into the slip road: it waits short of it, still on the shoulder
    expect(sc.p.seg).toBe(seg);
    expect(sc.p.lane).toBe(n);
    expect(sc.p.v).toBeLessThan(1);
    expect(minGap).toBeGreaterThan(PATROL_CAR.holdShort - 15);
    expect(minGap).toBeLessThan(PATROL_CAR.holdShort + 40);
    // the queue clears: it goes back in, before the junction, by itself
    for (const o of wall) o.dead = true;
    run(sc, 4);
    expect(sc.p.lane).toBe(n - 1);
    expect(sc.p.emergency).toBe(false);
    expect(sc.p.seg).toBe(seg);
    expect(sc.bumps).toBe(0);
  }, 60_000);

  it('turns round to travel against the traffic only standing on a reserved strip, slowly, stopping for what it meets, and turns back to rejoin', () => {
    const sc = scene(), seg = belt(sc), n = seg.lanes, tr = sc.sim.traffic;
    lit(sc, seg, 9000, n - 1);
    expect(ask(sc, 'contraflow')).toBe('take the shoulder or the emergency lane first');
    expect(ask(sc, 'shoulder')).toBeNull();
    run(sc, 2);
    expect(ask(sc, 'contraflow')).toBe('stop first');
    stop(sc);
    // something coming along the shoulder behind: not now
    const comer = npc(sc.sim, seg, sc.p.s - 400, n, 'tow', 150);
    comer.emergency = true;
    run(sc, 0.04);
    expect(ask(sc, 'contraflow')).toBe('the strip is not clear behind you');
    comer.dead = true;
    run(sc, 0.04);
    const at = { ...mid(sc.p), h: sc.p.h, s: sc.p.s };
    expect(ask(sc, 'contraflow')).toBeNull();
    // the same place on the ground, facing the other way, indexed on the opposite carriageway beyond its median edge
    expect(Math.hypot(mid(sc.p).x - at.x, mid(sc.p).y - at.y)).toBeLessThan(1);
    expect(Math.abs(Math.cos(sc.p.h - at.h) + 1)).toBeLessThan(0.02);
    expect(sc.p.seg).not.toBe(seg);
    expect(tr.opposite(seg)).toContain(sc.p.seg);
    expect(isAcross(sc.p)).toBe(true);
    expect(ask(sc, 'contraflow')).toBe('already against the traffic');
    expect(ask(sc, 'uturn')).toBe('turn back round first');
    expect(ask(sc, 'shoulder')).toBe('turn back round first');
    // a ship standing on that shoulder further back along the carriageway
    const wreck = parked(sc, seg, at.s - 1500, n);
    go(sc, 5);
    let top = 0;
    const { maxJump } = run(sc, 30, () => { top = Math.max(top, sc.p.v); });
    expect(top).toBeLessThanOrEqual(PATROL_CAR.contraSpeed + 1);
    expect(maxJump).toBeLessThan(STEP_REACH(PATROL_CAR.contraSpeed));
    // it went back along the carriageway it is physically on, on the shoulder, and stopped nose to nose with the wreck
    expect(sc.p.across!.seg).toBe(seg);
    expect(sc.p.across!.lat).toBeCloseTo(seg.laneLat(n), 0);
    expect(sc.p.across!.s).toBeLessThan(at.s - 1000);
    expect(sc.p.across!.s).toBeGreaterThan(wreck.s);
    expect(sc.p.v).toBeLessThan(1);
    expect(sc.bumps).toBe(0);
    // lights off while against the traffic: it may not move
    go(sc, 3);
    sc.p.beacons = false;
    wreck.dead = true;
    run(sc, 3);
    expect(sc.p.v).toBeLessThan(1);
    sc.p.beacons = true;
    run(sc, 3);
    expect(sc.p.v).toBeGreaterThan(30);
    expect(ask(sc, 'rejoin')).toBe('stop first');
    stop(sc);
    const there = mid(sc.p);
    expect(ask(sc, 'rejoin')).toBeNull();
    expect(sc.p.seg).toBe(seg);
    expect(sc.p.lane).toBe(n);
    expect(sc.p.emergency).toBe(true);
    expect(Math.hypot(mid(sc.p).x - there.x, mid(sc.p).y - there.y)).toBeLessThan(1);
    run(sc, 0.1);
    expect(ask(sc, 'rejoin')).toBeNull();
    go(sc);
    run(sc, 3);
    expect(sc.p.lane).toBe(n - 1);
    expect(sc.p.emergency).toBe(false);
    expect(sc.bumps).toBe(0);
  }, 60_000);

  it('meets an oncoming ship on the strip nose to nose: both stop, nobody passes through', () => {
    const sc = scene(), seg = belt(sc), n = seg.lanes;
    lit(sc, seg, 9000, n - 1);
    ask(sc, 'shoulder'); run(sc, 2); stop(sc);
    expect(ask(sc, 'contraflow')).toBeNull();
    go(sc, 5);
    run(sc, 3);
    // a responder comes along the shoulder towards it
    const tow = npc(sc.sim, seg, sc.p.across!.s - 1200, n, 'tow', 200);
    tow.emergency = true;
    run(sc, 20);
    expect(tow.s).toBeLessThan(sc.p.across!.s);
    expect(tow.v).toBeLessThan(2);
    expect(sc.p.v).toBeLessThan(2);
    expect(sc.p.across!.s - tow.s).toBeLessThan(40);
  }, 60_000);

  it('turns round within its own length: nose to nose with a standing ship, or queued behind one, it touches nothing', () => {
    // against the traffic up to a ship standing on the shoulder, then turning back: the normal way out
    const sc = scene(), seg = belt(sc), n = seg.lanes;
    lit(sc, seg, 9000, n - 1);
    ask(sc, 'shoulder'); run(sc, 2); stop(sc);
    const wreck = parked(sc, seg, sc.p.s - 600, n);
    expect(ask(sc, 'contraflow')).toBeNull();
    go(sc, 5);
    run(sc, 20);
    expect(sc.p.v).toBeLessThan(1);
    const gap = sc.p.across!.s - wreck.s; // standing nose to nose
    expect(gap).toBeGreaterThan(0);
    expect(gap).toBeLessThan(20);
    const where = { wreck: wreck.s, car: mid(sc.p), money: sc.d.st.money, tail: sc.p.across!.s };
    stop(sc);
    expect(ask(sc, 'rejoin')).toBeNull();
    run(sc, 1);
    expect(sc.bumps).toBe(0);
    expect(wreck.s).toBe(where.wreck);
    expect(sc.d.st.money).toBe(where.money);
    expect(sc.p.seg).toBe(seg);
    // the same ground: its tail is now where its nose was, clear of the wreck by the same gap
    expect(Math.hypot(mid(sc.p).x - where.car.x, mid(sc.p).y - where.car.y)).toBeLessThan(1);
    expect(Math.abs(sc.p.s - sc.p.totLen - wreck.s - gap)).toBeLessThan(1.5);

    // queued on the shoulder behind a standing ship, then turning round
    const sd = scene(), seg2 = belt(sd);
    lit(sd, seg2, 9000, n - 1);
    ask(sd, 'shoulder'); run(sd, 2);
    const ahead = parked(sd, seg2, sd.p.s + 500, n);
    run(sd, 10);
    expect(sd.p.v).toBeLessThan(1);
    expect(ahead.s - ahead.totLen - sd.p.s).toBeLessThan(30);
    const car = mid(sd.p), aheadS = ahead.s;
    expect(ask(sd, 'contraflow')).toBeNull();
    expect(Math.hypot(mid(sd.p).x - car.x, mid(sd.p).y - car.y)).toBeLessThan(1);
    run(sd, 1); // it drives away from the ship, back along the shoulder
    expect(sd.bumps).toBe(0);
    expect(ahead.s).toBe(aheadS);
    expect(ahead.s - ahead.totLen - (sd.p.across!.s + sd.p.totLen)).toBeGreaterThan(0);

    // queued in the inside lane behind a standing ship, then a U-turn
    const su = scene(), seg3 = belt(su);
    lit(su, seg3, 9000, 0);
    const front = parked(su, seg3, 9500, 0);
    run(su, 10);
    expect(su.p.v).toBeLessThan(1);
    expect(front.s - front.totLen - su.p.s).toBeLessThan(30);
    stop(su);
    const frontS = front.s, money = su.d.st.money;
    expect(ask(su, 'uturn')).toBeNull();
    go(su);
    run(su, 4);
    expect(su.bumps).toBe(0);
    expect(front.s).toBe(frontS);
    expect(su.d.st.money).toBe(money);
    expect(su.p.seg).not.toBe(seg3);
    expect(su.p.lane).toBe(0);
  }, 60_000);

  it('shows its red and blue lamp only while the emergency lights are on, stronger with the siren', () => {
    const sc = scene();
    expect(sc.p.livery).toBe('patrol');
    expect(roofLamp(sc.p)).toBeNull();
    sc.p.beacons = true;
    expect(roofLamp(sc.p)).toEqual({ kind: 'police', strong: false });
    sc.p.siren = true;
    expect(roofLamp(sc.p)).toEqual({ kind: 'police', strong: true });
    // other ships as before: a patrol AI ship always, a tow truck amber, an ordinary truck nothing
    expect(roofLamp({ type: 'police', livery: 'truck', beacons: false, siren: false })).toEqual({ kind: 'police', strong: false });
    expect(roofLamp({ type: 'tow', livery: 'truck', beacons: false, siren: false })).toEqual({ kind: 'amber', strong: false });
    expect(roofLamp({ type: 'ambulance', livery: 'truck', beacons: false, siren: true })).toEqual({ kind: 'amber', strong: false });
    expect(roofLamp({ type: 'player', livery: 'truck', beacons: false, siren: false })).toBeNull();
  });

  it('flashes each lamp colour no more than three times a second, with or without the siren', () => {
    expect(PATROL_LAMP_SWITCH_HZ / 2).toBeLessThanOrEqual(MAX_FLASH_HZ);
    // counted on the drawing's own clock at 240 frames a second over ten seconds, for several cars
    for (const id of [0, 1, 7, 12]) {
      const flashes = [0, 0];
      let was = patrolLampLit(0, id);
      for (let i = 1; i <= 2400; i++) { const lit = patrolLampLit(i / 240, id); if (lit !== was) { flashes[lit]++; was = lit; } }
      for (const n of flashes) { expect(n / 10).toBeLessThanOrEqual(MAX_FLASH_HZ); expect(n / 10).toBeGreaterThan(1); }
    }
  });

  it('is heard with the siren on: in full in its own car, fading with distance for others, and not at all once it is off', () => {
    const sc = scene(), car = sc.p;
    const ear = (dx: number) => ({ x: car.x + dx, y: car.y });
    expect(sirenLevel(car, [car])).toBe(0);
    car.beacons = true;
    expect(sirenLevel(car, [car])).toBe(0); // lights alone are silent
    car.siren = true;
    expect(sirenLevel(car, [car])).toBe(1);
    expect(sirenLevel(ear(0), [car])).toBe(1);
    expect(sirenLevel(ear(SIREN_EARSHOT / 2), [car])).toBeCloseTo(0.5, 5);
    expect(sirenLevel(ear(SIREN_EARSHOT), [car])).toBe(0);
    expect(sirenLevel(ear(SIREN_EARSHOT * 3), [car])).toBe(0);
    // a responder's siren is not a patrol siren (it keeps its own sound)
    expect(sirenLevel(ear(100), [{ x: car.x, y: car.y, livery: 'truck', siren: true }])).toBe(0);
    car.siren = false;
    expect(sirenLevel(ear(100), [car])).toBe(0);
  });

  it('makes a U-turn across the central separation only standing in the inside lane, away from junctions, with the far side clear', () => {
    const sc = scene(), seg = belt(sc), n = seg.lanes, tr = sc.sim.traffic;
    lit(sc, seg, 9000, n - 1);
    expect(ask(sc, 'uturn')).toBe('move to the inside lane first');
    lit(sc, seg, 9000, 0);
    expect(ask(sc, 'uturn')).toBe('stop first');
    stop(sc);
    const far = tr.acrossAt(seg, sc.p.x, sc.p.y)!;
    // traffic coming in the lane it would turn into
    const comer = npc(sc.sim, far.seg, far.s - 700, 0, 'van', 215);
    run(sc, 0.04);
    expect(ask(sc, 'uturn')).toBe('the other carriageway is not clear');
    comer.dead = true;
    run(sc, 0.04);
    const at = mid(sc.p);
    expect(ask(sc, 'uturn')).toBeNull();
    expect(sc.p.seg).toBe(far.seg);
    expect(sc.p.lane).toBe(0);
    expect(Math.hypot(mid(sc.p).x - at.x, mid(sc.p).y - at.y)).toBeLessThan(1);
    go(sc);
    const { maxJump } = run(sc, 4);
    expect(maxJump).toBeLessThan(STEP_REACH(sc.p.v));
    expect(sc.p.lat).toBeCloseTo(far.seg.laneLat(0), 0);
    expect(sc.p.emergency).toBe(false);
    expect(sc.p.v).toBeGreaterThan(100);
    expect(sc.bumps).toBe(0);
    // close to a junction the road does not allow it
    const ore = road(sc.sim.net, 'Ore Road').f[1], exit = ore.aux.find((z) => z.type === 'exit')!;
    lit(sc, ore, exit.s0 - 300, 0, 0);
    stop(sc);
    expect(ask(sc, 'uturn')).toBe('too close to a junction');
  }, 60_000);

  it('uses a super-spaceway\'s emergency lane from the inside lane, and U-turns from it onto the other emergency lane', () => {
    const sc = scene({ net: fixture() }), rd = sc.sim.net.roads[0], seg = rd.f[1], tr = sc.sim.traffic;
    const mid = seg.len / 2;
    lit(sc, seg, mid, 3);
    expect(ask(sc, 'emergency')).toBe('move to the inside lane first');
    lit(sc, seg, mid, 0);
    expect(ask(sc, 'uturn')).toBe('take the emergency lane first');
    expect(ask(sc, 'emergency')).toBeNull();
    const first = run(sc, 3);
    expect(sc.p.lane).toBe(-1);
    expect(seg.stripAt(sc.p.lane)).toBe('emergency');
    expect(onStrip(sc.p)).toBe(true);
    expect(sc.p.emergency).toBe(true);
    expect(first.maxJump).toBeLessThan(STEP_REACH(sc.p.v));
    stop(sc);
    const far = tr.acrossAt(seg, sc.p.x, sc.p.y)!;
    expect(ask(sc, 'uturn')).toBeNull();
    expect(sc.p.seg).toBe(far.seg);
    expect(sc.p.lane).toBe(-1);
    go(sc);
    const turn = run(sc, 5);
    expect(turn.maxJump).toBeLessThan(STEP_REACH(sc.p.v));
    expect(sc.p.lat).toBeCloseTo(far.seg.laneLat(-1), 0);
    expect(sc.p.emergency).toBe(true);
    expect(ask(sc, 'rejoin')).toBeNull();
    run(sc, 3);
    expect(sc.p.lane).toBe(0);
    expect(sc.p.emergency).toBe(false);
    // where the emergency lane ends (the last section before the station) it is refused
    const last = rd.f[rd.f.length - 1];
    lit(sc, last, last.len - 400, 0);
    expect(ask(sc, 'emergency')).toBe('the emergency lane ends ahead');
    expect(sc.bumps).toBe(0);
  }, 60_000);

  it('leaves ordinary traffic and an ordinary driver off the reserved strips', () => {
    const sc = scene({ net: fixture(), officer: false }), seg = sc.sim.net.roads[0].f[1], n = seg.lanes;
    put(sc.d, seg, seg.len / 2, 0, 200, 3);
    sc.d.laneChange(-1);
    run(sc, 2);
    expect(sc.p.lane).toBe(0);
    put(sc.d, seg, seg.len / 2, n - 1, 200, 3);
    sc.d.laneChange(1);
    run(sc, 2);
    expect(sc.p.lane).toBe(n - 1);
    for (const use of ['through'] as const) { expect(seg.admits(-1, use)).toBe(false); expect(seg.admits(n, use)).toBe(false); }
  }, 60_000);
});
