/**
 * QA edge cases for #61 (W-26, written by QA; the restart case's expectations were adjusted by gameplay to the agreed
 * behaviour: back on its own carriageway's strip, then into the running lane as its lights are off): disconnect / restart while against the traffic, the start of a section against the
 * traffic, two patrol cars at once, and a client on a 250 ms link.
 */
import { describe, expect, it } from 'vitest';
import { emptyRoads, npc, put } from '../sim/patrol-testkit';
import type { PatrolMove } from '../sim/patrol';
import { isAcross, CONTRA_HOLD, type Veh } from '../traffic';
import { Authority, type Seat } from './authority';
import type { NetClient } from './client';
import { LocalNet } from './link';
import type { Action } from './protocol';

emptyRoads();
const FRAME = 1 / 60;
const dist = (p: { x: number; y: number }, q: { x: number; y: number }) => Math.hypot(p.x - q.x, p.y - q.y);

function world(rtt = 80, roadName = 'Polar Express') {
  const a = new Authority({ seed: 11, roadworks: false });
  a.sim.inc.spawnT = 1e9;
  const net = new LocalNet(a);
  const ca = net.connect('a1', 'ada', { station: 'kestrel', rttMs: rtt, jitterMs: 10 });
  const ada = a.seat('a1')!;
  ada.driver.startDuty('patrol');
  const seg = a.sim.net.roads.find((r) => r.name === roadName)!.f[0];
  return { a, net, seg, ca, ada, rtt };
}
type World = ReturnType<typeof world>;
interface Officer { c: NetClient; seat: Seat; key: string }
const off = (w: World): Officer => ({ c: w.ca, seat: w.ada, key: 'a1' });
const run = (w: World, s: number, until?: () => boolean) => { let ok = false; w.net.run(s, FRAME, () => (ok = !!until?.())); return ok; };
function send(w: World, o: Officer, k: Action): string | null {
  const before = o.c.stats.refused;
  o.c.driver.events.length = 0;
  o.c.control(k);
  run(w, 2, () => !o.c.unacked);
  if (o.c.stats.refused === before) return null;
  return (o.c.driver.events.filter((e) => e.kind === 'toast').pop() as { msg: string } | undefined)?.msg ?? 'refused';
}
const move = (w: World, o: Officer, m: PatrolMove) => send(w, o, { k: 'move', m });
const go = (w: World, o: Officer, n = 3) => { if (o.seat.driver.st.braking) send(w, o, { k: 'brake' }); if (o.seat.driver.st.speedSet !== n) send(w, o, { k: 'speed', n }); };
const stop = (w: World, o: Officer) => { if (!o.seat.driver.st.braking) send(w, o, { k: 'brake' }); run(w, 10, () => o.seat.driver.veh.v < 0.2); run(w, 1); };
const D0 = (w: World) => `${w.ada.driver.pstate}/${w.ada.driver.st.mode}/set${w.ada.driver.st.speedSet}/brake${w.ada.driver.st.braking} @${Math.round(w.ada.driver.veh.s)}`.replace(/ @.*/, '') ;
const show = (v: Veh) => ({ seg: v.seg.name, s: Math.round(v.s), lane: Math.round(v.lane * 100) / 100, across: isAcross(v), emergency: v.emergency, beacons: v.beacons, state: v.state, v: Math.round(v.v), x: Math.round(v.x), y: Math.round(v.y) });
const log = (...a: unknown[]) => process.stdout.write(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ') + '\n');

/** lights on, onto the shoulder, stop, turn against the traffic */
function contraflow(w: World, o: Officer, s: number) {
  const n = w.seg.lanes;
  put(o.seat.driver, w.seg, s, n - 1, 200, 3);
  run(w, 1.5);
  expect(send(w, o, { k: 'lights', on: true })).toBeNull();
  expect(move(w, o, 'shoulder')).toBeNull();
  run(w, 4, () => o.seat.driver.veh.lane === n && Math.abs(o.seat.driver.veh.lat - w.seg.laneLat(n)) < 1);
  stop(w, o);
  expect(move(w, o, 'contraflow')).toBeNull();
  run(w, 1);
  expect(isAcross(o.seat.driver.veh)).toBe(true);
}

describe('disconnect while against the traffic', () => {
  for (const blocked of [false, true]) {
    it(`reconnect in grace, ${blocked ? 'a ship now standing where the car was' : 'road clear'}`, () => {
      const w = world(), o = off(w), A = w.ada.driver.veh;
      contraflow(w, o, 22000);
      go(w, o, 3); run(w, 3);
      const before = show(A), phys = w.a.sim.traffic.acrossAt(A.seg, A.x, A.y)!;
      w.net.disconnect('a1');
      run(w, 5);
      log('held', w.ada.driver.held, 'on road', w.a.sim.traffic.vs.includes(A));
      let other: Veh | null = null;
      if (blocked) { other = npc(w.a.sim, phys.seg, phys.s + 5, w.seg.lanes, 'van', 0); other.state = 'broken'; other.hazard = true; }
      const c = w.net.connect('a1', 'ada', { station: 'kestrel', rttMs: 80 });
      const o2 = { c, seat: w.ada, key: 'a1' };
      run(w, 1.5);
      const after = show(w.ada.driver.veh);
      log('before', before); log('after ', after, 'client', show(c.driver.veh), 'moved', Math.round(dist(before, after)));
      if (other) log('gap to the ship (units)', Math.round(dist(w.ada.driver.veh, other)), 'ship', show(other), 'fines', w.ada.driver.st.fines);
      expect(dist(before, after), 'not moved across the road').toBeLessThan(30);
      expect(isAcross(w.ada.driver.veh)).toBe(true);
      if (other) expect(dist(w.ada.driver.veh, other), 'not put back inside another ship').toBeGreaterThan(20);
      stop(w, o2);
      log('rejoin', move(w, o2, 'rejoin'), show(w.ada.driver.veh));
    });
  }
  it('server restart (checkpoint and restore) keeps the car where it stood', () => {
    const w = world(), o = off(w), A = w.ada.driver.veh;
    contraflow(w, o, 22000);
    go(w, o, 3); run(w, 3); stop(w, o);
    const before = show(A), cp = JSON.parse(JSON.stringify(w.a.checkpoint()));
    const b = new Authority({ seed: 11, roadworks: false });
    b.restore(cp);
    b.connect('a1', { name: 'ada' });
    b.step();
    // back on the ground it stood on, on its own carriageway's shoulder, facing the traffic (turned within its length)
    const restored = show(b.seat('a1')!.driver.veh);
    expect(dist(before, restored), 'restored on the strip it was on').toBeLessThan(30);
    expect(restored).toMatchObject({ seg: w.seg.name, lane: w.seg.lanes, across: false, emergency: true });
    for (let i = 0; i < 100; i++) b.step();
    // its lights are off after a restart, so it then moves into the running lane beside the strip by itself (one lane, 32 units)
    const after = show(b.seat('a1')!.driver.veh);
    log('before', before); log('after ', after, 'moved', Math.round(dist(before, after)));
    expect(after).toMatchObject({ seg: w.seg.name, lane: w.seg.lanes - 1, across: false, emergency: false });
    expect(dist(before, after), 'still beside where it stood, on its own side').toBeLessThan(30 + w.seg.laneW);
  });
});

describe('server restart with an officer in a slip lane', () => {
  it('comes back in the running lane beside it and drives on', () => {
    const w = world(80, 'Ore Road'), seg = w.a.sim.net.roads.find((r) => r.name === 'Ore Road')!.f[1], n = seg.lanes;
    const exit = seg.aux.find((z) => z.type === 'exit')!;
    put(w.ada.driver, seg, exit.s0 + 200, n, 100, 2);
    run(w, 0.2);
    const cp = JSON.parse(JSON.stringify(w.a.checkpoint()));
    const b = new Authority({ seed: 11, roadworks: false });
    b.restore(cp);
    b.connect('a1', { name: 'ada' });
    const d = b.seat('a1')!.driver, p = d.veh;
    b.step();
    expect(p.emergency).toBe(false);
    expect(p.lane).toBe(n - 1);
    const s0 = p.s;
    d.toggleBrake(); d.setSpeed(3);
    for (let i = 0; i < 150; i++) b.step();
    expect(d.st.braking).toBe(false);
    expect(p.v).toBeGreaterThan(100);
    expect(p.seg === seg ? p.s - s0 : 999).toBeGreaterThan(150);
  });
});

describe('start of a section against the traffic', () => {
  // Polar Express starts at a station: the far end of the carriageway the car is indexed on is Harbor Prime's approach
  it('holds 60 short against the traffic: no docking, no move by the authority, and can rejoin', () => {
    const w = world(), o = off(w), A = w.ada.driver.veh, D = w.ada.driver;
    contraflow(w, o, 1500);
    const epoch = w.ada.epoch, seen: string[] = [];
    go(w, o, 3);
    run(w, 60, () => {
      const k = `${D.pstate} across=${isAcross(A)} epoch+${w.ada.epoch - epoch}${D.station ? ' at ' + D.station.id : ''}`;
      if (seen.at(-1) !== k) { seen.push(k); log('  ', Math.round(w.net.t), k, show(A)); }
      return false;
    });
    expect(seen).toEqual(['drive across=true epoch+0']);
    stop(w, o);
    expect(move(w, o, 'rejoin')).toBeNull();
  });
});

describe('two patrol cars at once', () => {
  const two = () => {
    const w = world();
    const cb = w.net.connect('b1', 'bob', { station: 'kestrel', rttMs: 140, jitterMs: 20 });
    const bob = w.a.seat('b1')!;
    bob.driver.startDuty('patrol');
    return { w, a: off(w), b: { c: cb, seat: bob, key: 'b1' } as Officer };
  };
  it('side by side through traffic with lights on: ships give way without hitting either', () => {
    const { w, a, b } = two(), seg = w.seg, n = seg.lanes, A = a.seat.driver.veh, B = b.seat.driver.veh;
    put(a.seat.driver, seg, 6000, n - 1, 200, 3); put(b.seat.driver, seg, 6000, n - 2, 200, 3); run(w, 1.5);
    expect(send(w, a, { k: 'lights', on: true })).toBeNull(); expect(send(w, b, { k: 'lights', on: true })).toBeNull();
    const fines = [a.seat.driver.st.fines, b.seat.driver.st.fines];
    let bumps = 0; const tr = w.a.sim.traffic, hit = tr.onCollide; tr.onCollide = (x, y, rv) => { bumps++; hit(x, y, rv); };
    const ships = [npc(w.a.sim, seg, A.s + 350, n - 1, 'van', 120), npc(w.a.sim, seg, B.s + 500, n - 2, 'rig', 120), npc(w.a.sim, seg, B.s + 700, 0, 'rig', 120)];
    run(w, 20);
    log('cars', show(A), show(B)); log('ships', ships.map((x) => [x.lane, Math.round(x.s), x.state]), 'fines', a.seat.driver.st.fines, b.seat.driver.st.fines);
    expect([a.seat.driver.st.fines, b.seat.driver.st.fines]).toEqual(fines);
    expect(bumps).toBe(0);
    expect(A.state).toBe('drive'); expect(B.state).toBe('drive');
  });
  it('both against the traffic on one strip: the one behind queues and both pages agree', () => {
    const { w, a, b } = two(), A = a.seat.driver.veh, B = b.seat.driver.veh;
    contraflow(w, a, 22000);
    contraflow(w, b, 22400);
    stop(w, a); go(w, b, 5);
    let min = Infinity;
    run(w, 14, () => { min = Math.min(min, dist(A, B)); return false; });
    log('a', show(A), 'b', show(B), 'closest', Math.round(min), "b's page sees a at", show(b.c.vehicle(A.id)!));
    expect(min).toBeGreaterThan(15);
    expect(A.state).toBe('drive'); expect(B.state).toBe('drive');
  });
  it('one against the traffic, the other coming along the same strip: they stop nose to nose or are refused', () => {
    const { w, a, b } = two(), n = w.seg.lanes, A = a.seat.driver.veh, B = b.seat.driver.veh;
    contraflow(w, a, 23000); stop(w, a);
    put(b.seat.driver, w.seg, 21800, n - 1, 200, 3); run(w, 1.5);
    expect(send(w, b, { k: 'lights', on: true })).toBeNull();
    expect(move(w, b, 'shoulder')).toBeNull();
    go(w, b, 3); run(w, 20);
    log('a', show(A), 'b', show(B), 'gap', Math.round(dist(A, B)));
    expect(B.v).toBeLessThan(1); expect(dist(A, B)).toBeGreaterThan(5);
    expect(B.state).toBe('drive');
    go(w, a, 3); run(w, 5);
    log('both pushing', show(A), show(B), 'gap', Math.round(dist(A, B)));
    expect(dist(A, B)).toBeGreaterThan(5);
  });
});

describe('a client on a 250 ms link', () => {
  it('every manoeuvre is answered and the page ends each one where the authority has the car', () => {
    const w = world(250), o = off(w), n = w.seg.lanes, A = w.ada.driver.veh, P = w.ca.driver.veh;
    const agree = (stage: string) => {
      run(w, 2);
      log(stage, show(A), 'page apart', Math.round(dist(A, P) * 10) / 10, 'hard', w.ca.stats.hard);
      expect({ seg: P.seg.name, lane: Math.round(P.lane), across: isAcross(P), emergency: P.emergency, beacons: P.beacons, siren: P.siren }, stage)
        .toEqual({ seg: A.seg.name, lane: Math.round(A.lane), across: isAcross(A), emergency: A.emergency, beacons: A.beacons, siren: A.siren });
      expect(dist(A, P), stage).toBeLessThan(12 + A.v * 0.4);
    };
    put(w.ada.driver, w.seg, 21000, n - 1, 200, 3); run(w, 3);
    const hard0 = w.ca.stats.hard;
    const epoch = w.ada.epoch;
    expect(move(w, o, 'shoulder')).toBe('turn the lights on first');
    expect(send(w, o, { k: 'lights', on: true })).toBeNull(); expect(send(w, o, { k: 'siren', on: true })).toBeNull(); agree('lights and siren');
        expect(move(w, o, 'shoulder')).toBeNull(); run(w, 3); agree('shoulder');
    stop(w, o); expect(move(w, o, 'contraflow')).toBeNull(); agree('contraflow');
    go(w, o, 3); run(w, 4); agree('against the traffic'); stop(w, o);
    expect(move(w, o, 'rejoin')).toBeNull(); agree('turned back');
    expect(move(w, o, 'rejoin')).toBeNull(); go(w, o, 3); run(w, 4); agree('running lanes');
    for (let i = 0; i < n - 1; i++) { send(w, o, { k: 'lane', d: -1 }); run(w, 1.5); }
    stop(w, o); expect(move(w, o, 'uturn')).toBeNull(); agree('U-turn');
    go(w, o, 3); run(w, 5); agree('away');
    expect(w.ada.epoch).toBe(epoch);
    expect(w.ca.stats.hard - hard0, 'hard corrections').toBe(0);
  });
});
