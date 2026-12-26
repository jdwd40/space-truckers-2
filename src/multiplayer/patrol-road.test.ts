/**
 * Two clients and the authority through a patrol drive (#61): an officer and a trucker following, each on its own
 * connection with latency. At every stage the three worlds (the authority's, the officer's own page, the trucker's
 * page) must show the same lights, lane, road and place for the patrol car and the same yielding by the traffic
 * around it, through a blocked shoulder, a junction, travel against the traffic, a U-turn, a collision and the return
 * to normal running. Nothing is ever moved outright: the car's place on each page changes by no more than driving
 * allows from one frame to the next, and the authority never declares it moved (`epoch`).
 */
import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { emptyRoads, mid, npc, put } from '../sim/patrol-testkit';
import { PATROL_CAR, type PatrolMove } from '../sim/patrol';
import { isAcross, type Veh } from '../traffic';
import { Authority } from './authority';
import type { NetClient } from './client';
import { LocalNet } from './link';
import type { Action } from './protocol';

emptyRoads();

const FRAME = 1 / 60;

function world() {
  const a = new Authority({ seed: 11, roadworks: false, speeders: 0 }); // the test sets its ships' speeds itself
  a.sim.inc.spawnT = 1e9;
  const net = new LocalNet(a);
  const ca = net.connect('a1', 'ada', { station: 'kestrel', rttMs: 80, jitterMs: 10 });
  const cb = net.connect('b1', 'bob', { station: 'kestrel', rttMs: 140, jitterMs: 20 });
  const ada = a.seat('a1')!, bob = a.seat('b1')!;
  ada.driver.startDuty('patrol');
  const seg = a.sim.net.roads.find((r) => r.name === 'Polar Express')!.f[0]; // three lanes each way, one junction half way
  put(ada.driver, seg, 9000, seg.lanes - 1, 200, 3);
  put(bob.driver, seg, 8500, 1, 200, 3);
  const w = {
    a, net, ca, cb, ada, bob, seg, A: ada.driver.veh, B: bob.driver.veh,
    /** the most each page's patrol car moved in one frame, and the furthest each was from the authority's */
    jump: { own: 0, ghost: 0 }, apart: { own: 0, ghost: 0 }, refused: [] as string[], t0: 0,
    log: [] as string[],
  };
  net.run(1.5); // both pages take their rigs' places (the test put them on the road)
  w.t0 = net.t;
  return w;
}
type World = ReturnType<typeof world>;
const dist = (p: { x: number; y: number }, q: { x: number; y: number }) => Math.hypot(p.x - q.x, p.y - q.y);

/** run on, the trucker keeping station behind the car, measuring every frame; `until` ends it early */
function drive(w: World, seconds: number, until?: () => boolean): boolean {
  const { net, ca, cb, A, B } = w;
  let own = mid(ca.driver.veh), g = cb.vehicle(A.id), ghost = g ? mid(g) : null, done = false;
  net.run(seconds, FRAME, () => {
    // the trucker: hangs back 350 to 800 behind the car while on its carriageway
    const st = w.bob.driver.st, gap = A.seg === B.seg ? A.s - B.s : B.seg === w.seg && isAcross(A) ? A.across!.s - B.s : 600;
    if (gap < 350 && !st.braking && !cb.unacked) cb.control({ k: 'brake' });
    else if (gap > 500 && st.braking && !cb.unacked) cb.control({ k: 'brake' });
    const me = ca.driver.veh, seen = cb.vehicle(A.id);
    w.jump.own = Math.max(w.jump.own, dist(mid(me), own)); own = mid(me);
    w.apart.own = Math.max(w.apart.own, dist(me, A));
    if (seen && ghost) { w.jump.ghost = Math.max(w.jump.ghost, dist(mid(seen), ghost)); w.apart.ghost = Math.max(w.apart.ghost, dist(seen, A)); }
    ghost = seen ? mid(seen) : null;
    if (until?.()) { done = true; return true; }
  });
  return done;
}
/** the officer's control, sent from the page; what the authority answered */
function send(w: World, a: Action): string | null {
  const before = w.ca.stats.refused;
  w.ca.control(a);
  drive(w, 0.5, () => !w.ca.unacked);
  expect(w.ca.unacked).toBe(0);
  if (w.ca.stats.refused === before) return null;
  const toast = w.ca.driver.events.filter((e) => e.kind === 'toast').pop() as { msg: string } | undefined;
  w.ca.driver.events.length = 0;
  return toast?.msg ?? 'refused';
}
const move = (w: World, m: PatrolMove) => send(w, { k: 'move', m });
/** what each world shows of the patrol car */
function views(w: World) {
  const seen = w.cb.vehicle(w.A.id)!;
  const of = (v: Veh, sim: { net: { segs: unknown[] } }) => ({
    seg: sim.net.segs.indexOf(v.seg), lane: Math.round(v.lane * 100) / 100, beacons: v.beacons, siren: v.siren, emergency: v.emergency, state: v.state,
    across: isAcross(v),
  });
  return { authority: of(w.A, w.a.sim), own: of(w.ca.driver.veh, w.ca.sim), other: of(seen, w.cb.sim), pos: { own: dist(w.ca.driver.veh, w.A), other: dist(seen, w.A) } };
}
/** all three worlds agree on the car's lights, road, lane and state, and have it in the same place */
function agree(w: World, stage: string, near = 12) {
  const v = views(w);
  expect(v.own, `${stage}: the officer's page`).toEqual(v.authority);
  expect(v.other, `${stage}: the trucker's page`).toEqual(v.authority);
  // each page shows the car where it will be by the page's own time: ahead of the authority's by the link's delay
  const lead = w.A.v * 0.3;
  expect(v.pos.own, `${stage}: the officer's page, place`).toBeLessThan(near + lead);
  expect(v.pos.other, `${stage}: the trucker's page, place`).toBeLessThan(near + lead);
  w.log.push(`${(w.net.t - w.t0).toFixed(1).padStart(5)}s  ${stage}: ${JSON.stringify(v.authority)} · speed ${w.A.v.toFixed(0)}, apart own ${v.pos.own.toFixed(1)} other ${v.pos.other.toFixed(1)}`);
  return v.authority;
}
/** a ship of the authority's as each page shows it */
const ghostOf = (c: NetClient, o: Veh) => c.vehicle(o.id);
const settle = (w: World, s = 1.2) => drive(w, s);
const stop = (w: World) => { if (!w.ada.driver.st.braking) expect(send(w, { k: 'brake' })).toBeNull(); drive(w, 8, () => w.A.v < 0.2); settle(w); };
const go = (w: World, n = 3) => { if (w.ada.driver.st.braking) expect(send(w, { k: 'brake' })).toBeNull(); if (w.ada.driver.st.speedSet !== n) expect(send(w, { k: 'speed', n })).toBeNull(); };
const parked = (w: World, seg: World['seg'], s: number, lane: number) => { const o = npc(w.a.sim, seg, s, lane, 'van', 0); o.state = 'broken'; o.hazard = true; return o; };

describe('two clients and the authority through a patrol drive', () => {
  it('agree on lights, yielding, manoeuvres and collisions, with no outright moves', () => {
    const w = world(), { a, seg, A, ca, cb } = w, n = seg.lanes;
    const epoch = w.ada.epoch, hard = { own: ca.stats.hard, other: cb.stats.hard };
    const exit = seg.aux.find((z) => z.type === 'exit')!;
    agree(w, 'on the road, lights off');

    // lights and siren: one public state
    expect(move(w, 'shoulder')).toBe('turn the lights on first');
    expect(send(w, { k: 'lights', on: true })).toBeNull();
    expect(send(w, { k: 'siren', on: true })).toBeNull();
    settle(w, 0.6);
    expect(agree(w, 'lights and siren on')).toMatchObject({ beacons: true, siren: true, emergency: false });

    // yielding: two ships ahead in the car's lane move over, and both pages see them do it
    const ahead = [npc(a.sim, seg, A.s + 320, n - 1, 'van', 150), npc(a.sim, seg, A.s + 520, n - 1, 'rig', 150)];
    let signalled = 0;
    drive(w, 10, () => {
      for (const o of ahead) if (o.yielding === 'move' && o.sig !== 0 && ghostOf(ca, o)?.sig === o.sig && ghostOf(cb, o)?.sig === o.sig) signalled |= 1 << ahead.indexOf(o);
      return ahead.every((o) => o.s < A.s - 40);
    });
    expect(signalled).toBe(3);
    settle(w, 0.6);
    for (const o of ahead) {
      expect(o.lane).toBeLessThan(n - 1);
      for (const c of [ca, cb]) { const g = ghostOf(c, o)!; expect(g.lane).toBe(o.lane); expect(dist(g, o)).toBeLessThan(15 + o.v * 0.3); }
    }
    for (const o of ahead) o.dead = true;
    agree(w, 'past the ships that gave way');
    expect(A.s).toBeLessThan(exit.s0 - 900);

    // the shoulder, blocked further on
    const wreck = parked(w, seg, A.s + 700, n);
    expect(move(w, 'shoulder')).toBeNull();
    drive(w, 2.5, () => A.lane === n && Math.abs(A.lat - seg.laneLat(n)) < 1);
    settle(w, 0.4);
    expect(agree(w, 'on the hard shoulder')).toMatchObject({ lane: n, emergency: true });
    drive(w, 10, () => A.v < 0.2);
    settle(w);
    expect(agree(w, 'stopped behind a ship standing on the shoulder')).toMatchObject({ lane: n });
    for (const v of [A, ca.driver.veh, cb.vehicle(A.id)!]) expect(v.s).toBeLessThan(wreck.s - wreck.totLen);
    // no gap beside: refused, and said so on the officer's page
    const beside = parked(w, seg, A.s + 4, n - 1);
    settle(w, 0.3);
    expect(move(w, 'rejoin')).toBe('no gap to rejoin yet');
    beside.dead = true;
    settle(w, 0.3);
    expect(move(w, 'rejoin')).toBeNull();
    // (off the shoulder a car moves across only as it rolls, #126: from rest that takes a few seconds)
    drive(w, 8, () => A.lane === n - 1 && Math.abs(A.lat - seg.laneLat(n - 1)) < 1);
    settle(w, 0.5);
    expect(agree(w, 'back in the running lanes round the blockage')).toMatchObject({ lane: n - 1, emergency: false });
    wreck.dead = true;

    // a junction: the shoulder is refused close to it, and a car on the shoulder is back in lane before the slip road
    expect(exit.s0 - A.s).toBeGreaterThan(PATROL_CAR.junctionClear + 100);
    expect(move(w, 'shoulder')).toBeNull();
    go(w, 5);
    let onShoulderAtJunction = false, rejoinedAt = NaN;
    drive(w, 40, () => {
      for (const v of [A, ca.driver.veh, cb.vehicle(A.id)!]) if (v.seg === seg && v.lane === n && v.s > exit.s0 - 5) onShoulderAtJunction = true;
      if (Number.isNaN(rejoinedAt) && A.s > exit.s0 - PATROL_CAR.rejoinAhead - 50 && A.lane === n - 1) rejoinedAt = exit.s0 - A.s;
      return A.s > exit.s1 + 300;
    });
    expect(onShoulderAtJunction).toBe(false);
    expect(rejoinedAt).toBeGreaterThan(0);
    settle(w, 0.5);
    expect(agree(w, 'through the junction, in normal traffic', 16)).toMatchObject({ lane: n - 1, emergency: false, state: 'drive' });
    lane(w, 1); // (nothing there: the shoulder is not a lane to change into)
    expect(A.lane).toBe(n - 1);

    // against the traffic, on the shoulder, well clear of the junctions
    drive(w, 40, () => A.s > 22400);
    expect(A.s).toBeGreaterThan(22400);
    expect(move(w, 'shoulder')).toBeNull();
    drive(w, 3, () => A.lane === n && Math.abs(A.lat - seg.laneLat(n)) < 1);
    expect(move(w, 'contraflow')).toBe('stop first');
    stop(w);
    const stood = { ...mid(A), s: A.s };
    expect(move(w, 'contraflow')).toBeNull();
    settle(w, 0.6);
    expect(agree(w, 'turned round on the shoulder')).toMatchObject({ across: true, emergency: true });
    for (const v of [A, ca.driver.veh, cb.vehicle(A.id)!]) expect(dist(mid(v), stood)).toBeLessThan(6);
    go(w, 5);
    drive(w, 4);
    expect(A.v).toBeLessThanOrEqual(PATROL_CAR.contraSpeed + 1);
    expect(A.across!.seg).toBe(seg);
    expect(A.across!.s).toBeLessThan(stood.s - 150);
    agree(w, 'travelling against the traffic', 16);
    stop(w);
    expect(move(w, 'rejoin')).toBeNull();
    settle(w, 0.6);
    expect(agree(w, 'turned back to face the traffic')).toMatchObject({ seg: a.sim.net.segs.indexOf(seg), lane: n, across: false });
    expect(move(w, 'rejoin')).toBeNull();
    go(w, 2);
    drive(w, 3, () => A.lane === n - 1);

    // a U-turn from the inside lane
    lane(w, -1); lane(w, -1);
    expect(A.lane).toBe(0);
    expect(move(w, 'uturn')).toBe('stop first');
    stop(w);
    const far = a.sim.traffic.acrossAt(seg, A.x, A.y)!;
    expect(move(w, 'uturn')).toBeNull();
    go(w, 3);
    drive(w, 5);
    expect(agree(w, 'after the U-turn, on the opposite carriageway', 16)).toMatchObject({ seg: a.sim.net.segs.indexOf(far.seg), lane: 0, across: false, emergency: false });
    expect(A.v).toBeGreaterThan(150);

    // no immunity: a ship standing in its lane, too close to stop for
    const struck = parked(w, far.seg, A.s + 90, 0);
    const fines = w.ada.driver.st.fines, money = w.ada.driver.st.money;
    drive(w, 3);
    const after = agree(w, 'after running into a standing ship');
    // it hit the ship's tail and stopped there on every page (the contact itself overlaps a little, as for any ship)
    for (const v of [A, ca.driver.veh, cb.vehicle(A.id)!]) expect(v.s, 'never through it').toBeLessThan(struck.s - struck.totLen / 2);
    w.log.push(`       collision: state ${after.state}, speed ${A.v.toFixed(0)}, nose ${(A.s - (struck.s - struck.totLen)).toFixed(1)} past the struck ship's tail (its length ${struck.totLen}), money ${money} -> ${w.ada.driver.st.money}, fines ${fines} -> ${w.ada.driver.st.fines}`);
    expect(A.v).toBeLessThan(120);

    // lights off: ordinary running again, for everyone
    expect(send(w, { k: 'siren', on: false })).toBeNull();
    expect(send(w, { k: 'lights', on: false })).toBeNull();
    settle(w, 0.6);
    expect(agree(w, 'lights off')).toMatchObject({ beacons: false, siren: false, emergency: false });

    // never moved outright: by the authority, or by either page correcting itself
    expect(w.ada.epoch).toBe(epoch);
    expect(ca.stats.hard - hard.own).toBe(0);
    expect(cb.stats.hard - hard.other).toBe(0);
    const reach = (A.aMax, 350 * 1.3) * FRAME + 6;
    expect(w.jump.own).toBeLessThan(reach);
    expect(w.jump.ghost).toBeLessThan(reach * 2);
    w.log.push(`       whole drive: most the car moved in one frame: officer's page ${w.jump.own.toFixed(1)}, trucker's page ${w.jump.ghost.toFixed(1)} (driving flat out covers ${(345 * PATROL_CAR.speed * FRAME).toFixed(1)}); furthest from the authority's: ${w.apart.own.toFixed(1)} / ${w.apart.ghost.toFixed(1)}; epoch ${epoch} -> ${w.ada.epoch}; hard corrections ${ca.stats.hard - hard.own} / ${cb.stats.hard - hard.other}`);
    if (process.env.PATROL_EVIDENCE) writeFileSync(`${process.env.PATROL_EVIDENCE}/two-clients.log`, w.log.join('\n') + '\n');
  }, 240_000);
});

function lane(w: World, d: -1 | 1) {
  send(w, { k: 'lane', d });
  drive(w, 2.5, () => w.A.pend === null && Math.abs(w.A.lat - w.A.seg.laneLat(w.A.lane)) < 1);
}
