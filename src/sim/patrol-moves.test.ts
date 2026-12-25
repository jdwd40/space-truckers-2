/**
 * Patrol driving on the road (#61), in one simulation: the patrol car's handling beside a standard truck, AI traffic
 * clearing the way for its emergency lights (and holding when boxed in), and each manoeuvre allowed and refused under
 * its defined conditions, with no outright moves. The authority's side (who may ask, two clients agreeing) is in
 * `src/multiplayer/patrol-road.test.ts`.
 */
import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { calculateHandling } from '../handling';
import { Network, type Seg } from '../network';
import { isAcross, TRAFFIC_CFG, YIELD, type Veh, type VType } from '../traffic';
import { PATROL_CAR, type PatrolMove } from './patrol';
import { onStrip, stripLimit } from './patrol-rules';
import { CLASSES, SPEEDS } from './rules';
import { Sim, STEP, newDriverState, type Driver } from './sim';

/** an empty road: no ambient traffic is spawned while these tests run, so every ship is one the test placed */
const ambient = TRAFFIC_CFG.maxVehicles;
export const emptyRoads = () => { beforeAll(() => { TRAFFIC_CFG.maxVehicles = 0; }); afterAll(() => { TRAFFIC_CFG.maxVehicles = ambient; }); };
emptyRoads();

export interface Scene { sim: Sim; d: Driver; p: Veh; bumps: number }

/** a world with one officer on duty in the patrol car (or a trucker), no ambient traffic: every other ship is placed by the test */
export function scene(opts: { net?: Network; officer?: boolean; seed?: number } = {}): Scene {
  const sim = new Sim({ seed: opts.seed ?? 7, roadworks: false, net: opts.net });
  const st = newDriverState();
  st.fuel = 1; st.deliveries = 1; st.mode = 'drive';
  const d = sim.addDriver('a', st, sim.net.stations[0]);
  if (opts.officer !== false) d.startDuty('patrol');
  d.drain();
  sim.inc.spawnT = 1e9; // no chance breakdowns or accidents: the road holds only what the test puts on it
  const sc: Scene = { sim, d, p: d.veh, bumps: 0 };
  const collide = sim.traffic.onCollide, headOn = sim.traffic.onHeadOn;
  sim.traffic.onCollide = (a, b, rv) => { sc.bumps++; collide(a, b, rv); };
  sim.traffic.onHeadOn = (a, b, rv) => { sc.bumps++; headOn(a, b, rv); };
  return sc;
}
/** put the driver's ship on the road at a place, driving */
export function put(d: Driver, seg: Seg, s: number, lane: number, v = 0, speedSet = 5) {
  const p = d.veh;
  p.seg = seg; p.s = s; p.lane = lane; p.lat = seg.laneLat(lane); p.v = v; p.pend = null; p.state = 'drive'; p.emergency = false;
  p.prevSeg = seg; p.prevS = s; p.enterS = s; p.resetTrail();
  d.pstate = 'drive'; d.station = null; d.st.mode = 'drive'; d.st.braking = false; d.st.speedSet = speedSet;
  p.route = []; p.goal = null;
}
/** an AI ship placed by hand, with no route to follow (it keeps to the carriageway) */
export function npc(sim: Sim, seg: Seg, s: number, lane: number, type: VType = 'van', v = 250): Veh {
  const o = sim.traffic.add(type, seg, s, lane, v);
  o.vDes = v; o.age = 8; o.alpha = 1; o.lcCool = 1e9; // no overtaking of its own: only what the test provokes
  return o;
}
/** advance, watching that the driver's ship is never moved further than it can drive in a step */
export function run(sc: Scene, seconds: number, each?: (t: number) => boolean | void): { maxJump: number } {
  const p = sc.p;
  let maxJump = 0;
  for (let i = 0, n = Math.round(seconds / STEP); i < n; i++) {
    const x = p.x, y = p.y;
    sc.sim.step(STEP);
    sc.sim.events.length = 0;
    maxJump = Math.max(maxJump, Math.hypot(p.x - x, p.y - y));
    if (each?.(i * STEP)) break;
  }
  return { maxJump };
}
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
    const at = { x: sc.p.x, y: sc.p.y, h: sc.p.h, s: sc.p.s };
    expect(ask(sc, 'contraflow')).toBeNull();
    // the same place on the ground, facing the other way, indexed on the opposite carriageway beyond its median edge
    expect(Math.hypot(sc.p.x - at.x, sc.p.y - at.y)).toBeLessThan(1);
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
    const there = { x: sc.p.x, y: sc.p.y };
    expect(ask(sc, 'rejoin')).toBeNull();
    expect(sc.p.seg).toBe(seg);
    expect(sc.p.lane).toBe(n);
    expect(sc.p.emergency).toBe(true);
    expect(Math.hypot(sc.p.x - there.x, sc.p.y - there.y)).toBeLessThan(1);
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
    const at = { x: sc.p.x, y: sc.p.y };
    expect(ask(sc, 'uturn')).toBeNull();
    expect(sc.p.seg).toBe(far.seg);
    expect(sc.p.lane).toBe(0);
    expect(Math.hypot(sc.p.x - at.x, sc.p.y - at.y)).toBeLessThan(1);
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
