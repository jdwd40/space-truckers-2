/**
 * Pursuit and escape (#69) on the authority with real connections: the warning and a last-moment stop, what raises the
 * wanted level, the search area and its sightings, a clean escape and what it clears, giving up and running dry, docks,
 * leaving and coming back, a restart, and the same with AI suspects.
 */
import { describe, expect, it } from 'vitest';
import { emptyRoads, npc, put } from '../sim/patrol-testkit';
import { Rng } from '../sim/rng';
import { pursuitLine, type PursuitView } from '../sim/pursuit';
import { PURSUIT, type Pursuit } from '../pursuit';
import { stopKey } from '../stops';
import type { Identity } from '../crime';
import type { Veh } from '../traffic';
import { SPEEDS } from '../speeds';
import { Authority, type AuthorityOptions } from './authority';
import type { NetClient } from './client';
import { LocalNet } from './link';
import { parseClientMessage } from './protocol';

emptyRoads();

const seeded = (seed: number) => { const r = new Rng(seed); return () => Math.floor(r.next() * 4294967296); };
const OPTS: AuthorityOptions = { seed: 11, roadworks: false, hauliers: 0, patrols: 0, speeders: 0 };

/** an officer (ada) with her lights on and a trucker (bob) on a long empty road; cy is a second officer when `two` */
function world(o: { two?: boolean; graceSeconds?: number } = {}) {
  const a = new Authority({ ...OPTS, crimeEntropy: seeded(5), intelEntropy: seeded(6), graceSeconds: o.graceSeconds });
  a.sim.inc.spawnT = 1e9; a.sim.inc.stopT = 1e9;
  const net = new LocalNet(a);
  const ca = net.connect('a1', 'ada', { station: 'kestrel', rttMs: 60 });
  const cb = net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
  const cc = o.two ? net.connect('c1', 'cy', { station: 'kestrel', rttMs: 60 }) : null;
  const ada = a.seat('a1')!, bob = a.seat('b1')!, cy = o.two ? a.seat('c1')! : null;
  ada.driver.startDuty('patrol'); cy?.driver.startDuty('patrol');
  const seg = a.sim.net.roads.find((r) => r.name === 'Polar Express')!.f[0];
  // (past the camera at 10300, with a long clear shoulder ahead and the next camera far off at 27400)
  put(ada.driver, seg, 11000, 1, 200, 4); ada.driver.veh.beacons = true;
  put(bob.driver, seg, 2000, 0, 0, 3); bob.driver.st.braking = true;
  if (cy) { put(cy.driver, seg, 1000, 2, 0, 0); cy.driver.st.braking = true; }
  bob.driver.st.money = 5000;
  net.run(0.5);
  return { a, net, ca, cb, cc, ada, bob, cy, seg, A: ada.driver.veh, B: bob.driver.veh };
}
type World = ReturnType<typeof world>;

const send = (w: World, c: NetClient, a: Parameters<NetClient['control']>[0]) => {
  const before = c.stats.refused;
  c.driver.events.length = 0;
  c.control(a);
  w.net.run(0.4);
  return c.stats.refused === before;
};
const toasts = (c: NetClient) => c.driver.events.filter((e) => e.kind === 'toast').map((e) => (e as { msg: string }).msg);
const refusal = (c: NetClient) => { const t = toasts(c).pop(); c.driver.events.length = 0; return t ?? ''; };
function runUntil(w: World, seconds: number, done: () => boolean, each?: () => void): boolean {
  let ok = false;
  w.net.run(seconds, 1 / 30, () => { each?.(); if (done()) { ok = true; return true; } return undefined; });
  w.net.run(0.3);
  return ok;
}
/** keep the officer's car a steady way behind `v`, as a player following would */
const tail = (w: World, v: Veh, gap = 250) => () => { const d = w.ada.driver; if (v.seg === w.A.seg) { d.st.speedSet = v.s - w.A.s > gap + 80 ? 5 : v.s - w.A.s < gap ? 1 : 3; d.st.braking = v.s - w.A.s < gap - 120; } };
const rec = (w: World) => w.a.stops.records()[0];
const P = (w: World) => w.a.pursuits.active()[0] as Pursuit | undefined;
const last = (w: World) => w.a.pursuits.ended()[0];
/** end the open stop as a refusal, as the stop rules would once the driver had ignored a real chance */
const close = (w: World, why: string) => (w.a.stops as unknown as { close(r: unknown, s: string, why: string): void }).close(rec(w), 'refused', why);
/** the human trucker, driving ahead of the officer at speed, is ordered to stop and refuses */
function refuse(w: World, why = 'did not stop in time', s = 11300) {
  // (slowly: the road has an exit at 15778, and the tests want it well ahead)
  put(w.bob.driver, w.seg, s, 1, 90, 1);
  w.net.run(0.3);
  expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'nearest' })).toBe(true);
  close(w, why);
  w.net.run(0.3);
}
/** the warning has run out: wanted */
function wanted(w: World, why?: string) {
  refuse(w, why);
  expect(runUntil(w, 30, () => P(w)?.state === 'wanted', tail(w, w.B))).toBe(true);
}
/** the human trucker pulls onto the shoulder and brakes to a stop */
function pullOver(w: World) {
  const d = w.bob.driver;
  if (d.veh.lane < w.seg.lanes && d.veh.pend === null) d.laneChange(1);
  if (d.veh.lane >= w.seg.lanes) { d.st.braking = true; d.st.speedSet = 0; }
}
/** the officer is taken right out of it: parked far up the road */
function officerAway(w: World) { put(w.ada.driver, w.seg, 33000, 1, 0, 0); w.ada.driver.st.braking = true; }
/** an AI ship ahead of the officer, with the identity the test wants, that has refused */
function aiRefuses(w: World, id: Partial<Identity>): Veh {
  const v = npc(w.a.sim, w.seg, 11250, 1, 'rig', 200);
  Object.assign(w.a.crime.identityOf(v)!, { guilty: true, personality: 'calculating', nerve: 0.5, hidden: { label: 'Blank permits ×3', qty: 3 }, value: 2500, ...id });
  expect(send(w, w.ca, { k: 'stop', ship: v.id, dir: 'nearest' })).toBe(true);
  close(w, 'ignored the order');
  w.net.run(0.3);
  return v;
}

describe('the wire', () => {
  it('parses the control and words the guidance for each party', () => {
    const msg = (a: object) => parseClientMessage(JSON.stringify({ t: 'in', seq: 1, tick: 1, a }));
    expect(msg({ k: 'surrender' })).toMatchObject({ ok: true, msg: { a: { k: 'surrender' } } });
    expect(msg({ k: 'surrender', id: 1 }).ok).toBe(false);
    const v: PursuitView = { id: 1, role: 'suspect', state: 'warning', level: 0, why: 'did not stop in time', raised: null, leftS: 14, wait: null, area: null, seen: null, outS: 0, needS: 10, end: null, charge: 0, ship: null };
    expect(pursuitLine(v)).toBe('Last warning: stop somewhere safe now (did not stop in time) · 14 s');
    expect(pursuitLine({ ...v, wait: 'held up in a queue' })).toBe('Last warning: stop somewhere safe now (did not stop in time) · waiting: held up in a queue');
    expect(pursuitLine({ ...v, role: 'officer' })).toBe('Final warning given: did not stop in time · 14 s');
    const on = { ...v, state: 'wanted' as const, level: 3, leftS: 0, area: { x: 0, y: 0, r: 1500 }, seen: { ageS: 12, by: 'camera' as const } };
    expect(pursuitLine(on)).toBe('Wanted level 3 · leave the search area unseen, or stop to give yourself up');
    expect(pursuitLine({ ...on, outS: 4 })).toBe('Wanted level 3 · outside the search area: 6 s to get away unseen');
    expect(pursuitLine({ ...on, role: 'officer' })).toBe('Wanted level 3: did not stop in time · last seen 12 s ago by a camera');
    expect(pursuitLine({ ...on, state: 'ended', end: 'surrendered', charge: 300 })).toBe('You gave yourself up. Fleeing cost you 300');
    expect(pursuitLine({ ...on, role: 'officer', state: 'ended', end: 'escaped' })).toBe('The suspect got away');
  });
});

describe('the warning', () => {
  it('gives the reason and twenty seconds to both parties, then the driver is wanted at level 1', () => {
    const w = world({ two: true });
    w.cy!.driver.endDuty(); w.net.run(0.3);
    refuse(w);
    expect(P(w)).toMatchObject({ state: 'warning', why: 'did not stop in time', level: 0, officer: 'a1', target: { kind: 'driver', key: 'b1' } });
    expect(w.cb.pursuit).toMatchObject([{ role: 'suspect', state: 'warning', why: 'did not stop in time', area: null, seen: null, ship: null }]);
    expect(w.ca.pursuit).toMatchObject([{ role: 'officer', state: 'warning', why: 'did not stop in time' }]);
    expect(w.cb.pursuit[0].leftS).toBeGreaterThan(17);
    // somebody who is neither party nor on duty is shown nothing
    expect(w.cc!.pursuit).toEqual([]);
    expect(runUntil(w, 30, () => P(w)?.state === 'wanted', tail(w, w.B))).toBe(true);
    expect(w.a.worldMs() - P(w)!.startedMs).toBeGreaterThan(19_000);
    expect(P(w)).toMatchObject({ level: 1, base: 1 });
    expect(w.cb.pursuit).toMatchObject([{ role: 'suspect', state: 'wanted', level: 1, why: 'did not stop in time' }]);
    expect(w.ca.pursuit).toMatchObject([{ role: 'officer', state: 'wanted', level: 1, seen: { by: 'patrol' } }]);
    // nothing in what either is sent says anything about a load
    expect(JSON.stringify([w.ca.pursuit, w.cb.pursuit])).not.toMatch(/load|cargo|hidden|guilty|permit/i);
  }, 120_000);

  it('a driver who stops at the last valid moment is back in the same stop, with nothing added; a moment later is too late', () => {
    /** refused, then pulling over at once with `leftMs` of the warning to go; how long coming to rest took */
    const attempt = (leftMs?: number) => {
      const w = world();
      refuse(w);
      if (leftMs !== undefined) P(w)!.warnLeftMs = leftMs;
      const t0 = w.a.worldMs();
      let tookMs = 0;
      runUntil(w, 40, () => { tookMs = w.a.worldMs() - t0; return !P(w) || P(w)!.state === 'wanted'; }, () => { tail(w, w.B)(); pullOver(w); });
      return { w, tookMs };
    };
    // (onto the shoulder and at rest: how long that takes from this speed)
    const took = attempt(60_000).tookMs;
    expect(took).toBeGreaterThan(400);
    // a little too late: wanted before they are at rest
    const late = attempt(took - 200).w;
    expect(P(late)).toMatchObject({ state: 'wanted', level: 1 });
    // just in time: at rest with the clock all but out
    const w = attempt(took + 100).w, key = stopKey({ id: 1, orderedMs: last(w).p.startedMs });
    expect(last(w)).toMatchObject({ how: 'complied', charge: 0 });
    expect(last(w).p.warnLeftMs).toBeGreaterThan(0);
    expect(last(w).p.warnLeftMs).toBeLessThan(1000);
    // the same record, open again as stopped and a stop of its own to end
    expect(rec(w)).toMatchObject({ id: 1, state: 'stopped', officer: 'a1' });
    expect(rec(w).orderedMs).toBeGreaterThan(last(w).p.startedMs);
    expect(stopKey(rec(w))).not.toBe(key);
    expect(w.cb.stop).toMatchObject({ id: 1, state: 'stopped' });
    expect(w.cb.pursuit).toMatchObject([{ state: 'ended', end: 'complied', charge: 0 }]);
    expect(w.bob.driver.st.money).toBe(5000);
    expect(w.a.drainOutcomes().filter((o) => o.t === 'money' && o.reason === 'fine')).toEqual([]);
    // and it ends like any stop: released, with the time held given back
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
    expect(rec(w)).toMatchObject({ state: 'released' });
    expect(w.bob.ended.map((e) => e.id)).toContain(stopKey(rec(w)));
  }, 120_000);

  it('stands still while the stopping place is blocked or the driver is in a queue', () => {
    const w = world();
    refuse(w);
    w.net.run(3, 1 / 30, tail(w, w.B));
    const jam = [0, 1, 2, 3].map((l) => { const o = npc(w.a.sim, w.seg, w.B.s + 60, l, 'long', 0); o.vDes = 0; o.state = 'broken'; return o; });
    put(w.bob.driver, w.seg, w.B.s, 1, 2, 1);
    put(w.ada.driver, w.seg, w.B.s - 300, 1, 0, 0);
    w.net.run(1.5);
    expect(P(w)).toMatchObject({ state: 'warning', waiting: true, note: 'held up in a queue' });
    const left = P(w)!.warnLeftMs;
    w.net.run(60);
    expect(P(w)).toMatchObject({ state: 'warning', waiting: true });
    expect(P(w)!.warnLeftMs).toBe(left);
    expect(w.cb.pursuit).toMatchObject([{ state: 'warning', wait: 'held up in a queue' }]);
    // the queue clears: the clock runs on from where it stood
    for (const o of jam) o.dead = true;
    put(w.bob.driver, w.seg, w.B.s, 1, 150, 3);
    w.net.run(1);
    expect(P(w)).toMatchObject({ state: 'warning', waiting: false });
    expect(P(w)!.warnLeftMs).toBeLessThan(left);
  }, 120_000);

  it('the officer may call it off during the warning, and not once the driver is wanted', () => {
    const w = world();
    refuse(w);
    expect(send(w, w.cb, { k: 'stopEnd' })).toBe(false);
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
    expect(P(w)).toBeUndefined();
    expect(last(w)).toMatchObject({ how: 'cancelled', charge: 0 });
    expect(w.a.pursuits.suspect('b1')).toBeNull();
    expect(toasts(w.cb).join()).toMatch(/called it off/);

    const x = world();
    wanted(x);
    expect(send(x, x.ca, { k: 'stopEnd' })).toBe(false);
    expect(refusal(x.ca)).toMatch(/wanted now: it cannot be called off/);
    expect(P(x)).toMatchObject({ state: 'wanted' });
    // and nobody can order the wanted ship to stop afresh
    expect(send(x, x.ca, { k: 'stop', ship: x.B.id, dir: 'nearest' })).toBe(false);
    expect(refusal(x.ca)).toMatch(/refused already/);
  }, 120_000);

  it('goes with an officer who ends the shift, and waits for one who is only away', () => {
    const w = world({ graceSeconds: 30 });
    refuse(w);
    w.net.disconnect('a1');
    w.net.run(5);
    expect(P(w)).toMatchObject({ state: 'warning', waiting: true, note: 'the officer is away' });
    w.net.run(40);
    expect(P(w)).toBeUndefined();
    expect(last(w)).toMatchObject({ how: 'cancelled' });
  }, 120_000);
});

describe('the wanted level', () => {
  it('rises with time refusing, dangerous driving, collisions at fault and further offences, each counted as stated, up to 5', () => {
    const w = world();
    wanted(w);
    const p = P(w)!;
    // time: one level for each ninety seconds pursued
    p.wantedMs = PURSUIT.levelS * 1000 - 1500;
    w.net.run(2, 1 / 30, tail(w, w.B));
    expect(p).toMatchObject({ level: 2, raised: 'refusing for so long' });
    expect(w.cb.pursuit[0]).toMatchObject({ level: 2, raised: 'refusing for so long' });
    // a collision that was not their fault changes nothing; one that was raises it
    w.a.sim.onCollision!(w.bob.driver, false);
    expect(p.level).toBe(2);
    w.a.sim.onCollision!(w.bob.driver, true);
    expect(p).toMatchObject({ level: 3, raised: 'a collision' });
    // the hard shoulder at speed, once
    for (let i = 0; i < 2; i++) {
      w.net.run(PURSUIT.shoulderS + 1, 1 / 30, () => { tail(w, w.B)(); w.B.lane = w.seg.lanes; w.B.goShoulder = true; w.B.v = 200; });
      expect(p).toMatchObject({ level: 4, raised: 'driving on the hard shoulder', did: { shoulder: true } });
    }
    w.B.goShoulder = false; put(w.bob.driver, w.seg, w.B.s, 1, 200, 3);
    // far over the limit for ten seconds
    w.net.run(PURSUIT.overS - 2, 1 / 30, () => { tail(w, w.B)(); w.B.v = SPEEDS[5] + PURSUIT.overV + 20; });
    expect(p.did.speed).toBe(false);
    w.net.run(4, 1 / 30, () => { tail(w, w.B)(); w.B.v = SPEEDS[5] + PURSUIT.overV + 20; });
    expect(p).toMatchObject({ level: 5, raised: 'dangerous speed', did: { speed: true } });
    // the top
    w.a.sim.onCollision!(w.bob.driver, true);
    expect(p.level).toBe(5);
    expect(w.ca.pursuit[0]).toMatchObject({ level: 5 });
  }, 180_000);

  it('counts a closed lane driven through, a red light and a speed camera', () => {
    const w = world();
    wanted(w);
    const p = P(w)!;
    w.seg.blocks.push({ lane: 1, s0: w.B.s + 300, s1: w.B.s + 700, inc: { kind: 'accident', lanes: [1] } });
    w.net.run(3, 1 / 30, () => { tail(w, w.B)(); w.B.lane = 1; w.B.pend = null; w.B.v = 200; });
    expect(p).toMatchObject({ level: 2, raised: 'driving through a closed lane', did: { closed: true } });
    w.seg.blocks.length = 0;
    // a red light: on a road with signals, across the line while it shows red
    const sseg = w.a.sim.net.segs.find((s) => s.stops.length)!, st = sseg.stops[0];
    // (the officer parked there too, so the suspect stays in sight while the light is waited for)
    put(w.ada.driver, sseg, st.s - 700, 2, 0, 0); w.ada.driver.st.braking = true;
    expect(runUntil(w, 120, () => st.sig.state(st.group) === 'R', () => { put(w.bob.driver, sseg, st.s - 400, 1, 0, 0); })).toBe(true);
    put(w.bob.driver, sseg, st.s - 40, 1, 150, 3);
    w.net.run(1.5, 1 / 30, () => { w.B.v = 150; });
    expect(p).toMatchObject({ level: 3, raised: 'a red light', offences: 1 });
    // a speed camera, passed too fast: a sighting, and a further offence
    const cam = w.a.sim.net.cameras.find((c) => c.seg === w.seg)!;
    officerAway(w);
    put(w.bob.driver, w.seg, cam.s - 150, 1, 345, 5);
    w.net.run(1.5, 1 / 30, () => { w.B.v = SPEEDS[5] + 40; });
    expect(p).toMatchObject({ raised: 'a speed camera', offences: 2, seen: { by: 'camera', x: Math.round(cam.x), y: Math.round(cam.y) } });
    expect(p.level).toBeGreaterThanOrEqual(4);
  }, 240_000);
});

describe('what the clients are sent', () => {
  it('is kept from a snapshot skipped over: several arriving in one frame lose no change', () => {
    const w = world();
    wanted(w);
    officerAway(w);
    put(w.bob.driver, w.seg, w.B.s, 1, 0, 0); w.bob.driver.st.braking = true;
    w.net.run(1);
    w.cb.control({ k: 'surrender' });
    // frames a second long: each takes in many snapshots, and only one of them carried the change
    w.net.run(3, 1);
    expect(w.cb.pursuit).toMatchObject([{ role: 'suspect', state: 'ended', end: 'surrendered' }]);
    expect(w.ca.pursuit).toMatchObject([{ role: 'officer', state: 'ended', end: 'surrendered' }]);
    w.net.run(PURSUIT.shownS + 2, 1);
    expect(w.cb.pursuit).toEqual([]);
    expect(w.ca.pursuit).toEqual([]);
  }, 120_000);
});

describe('the search area', () => {
  it('is a circle round the last confirmed sighting: a patrol in sight keeps it on the suspect, out of sight it grows and stops', () => {
    const w = world();
    wanted(w);
    const p = P(w)!;
    w.net.run(5, 1 / 30, tail(w, w.B));
    // the officer is on their tail: seen now, and the circle is where they are
    expect(p.seen).toMatchObject({ by: 'patrol', ageMs: 0 });
    expect(Math.hypot(p.seen!.x - w.B.x, p.seen!.y - w.B.y)).toBeLessThan(20);
    expect(w.a.pursuits.radius(p)).toBe(PURSUIT.areaR0);
    expect(w.ca.pursuit[0]).toMatchObject({ area: { r: PURSUIT.areaR0 }, seen: { ageS: 0, by: 'patrol' }, ship: w.B.id });
    expect(w.cb.pursuit[0]).toMatchObject({ area: { r: PURSUIT.areaR0 }, seen: { ageS: 0, by: 'patrol' }, ship: null });
    // out of sight: the last sighting stays where it was, ages, and the circle grows at the limit speed up to its most
    const at = { x: w.B.x, y: w.B.y };
    officerAway(w);
    put(w.bob.driver, w.seg, w.B.s, 1, 0, 0); w.bob.driver.st.braking = true;
    w.net.run(10);
    expect(Math.hypot(p.seen!.x - at.x, p.seen!.y - at.y)).toBeLessThan(40);
    expect(p.seen!.ageMs).toBeGreaterThan(9000);
    expect(w.a.pursuits.radius(p)).toBeGreaterThan(PURSUIT.areaR0 + 9 * SPEEDS[5] * PURSUIT.areaGrow);
    expect(w.ca.pursuit[0]).toMatchObject({ ship: null });
    expect(w.ca.pursuit[0].seen!.ageS).toBeGreaterThanOrEqual(9);
    w.net.run(30);
    expect(w.a.pursuits.radius(p)).toBe(PURSUIT.areaMax);
    expect(w.cb.pursuit[0].area).toMatchObject({ r: PURSUIT.areaMax });
  }, 120_000);

  it('hiding inside the boundary never clears it, however long', () => {
    const w = world();
    wanted(w);
    officerAway(w);
    // standing in a running lane, well inside the circle
    put(w.bob.driver, w.seg, w.B.s, 1, 0, 0); w.bob.driver.st.braking = true;
    w.net.run(200);
    expect(P(w)).toMatchObject({ state: 'wanted', level: 3, outMs: 0 });
    expect(w.a.pursuits.ended()).toEqual([]);
    expect(w.cb.pursuit).toMatchObject([{ state: 'wanted', level: 3 }]);
  }, 120_000);

  it('a new sighting by a camera or another patrol during the attempt moves the search there', () => {
    const w = world({ two: true });
    wanted(w);
    const p = P(w)!;
    officerAway(w);
    // well out of the first circle, and five seconds into getting away
    const first = { ...p.seen! };
    put(w.bob.driver, w.seg, 22000, 1, 200, 3);
    w.net.run(5);
    expect(p.outMs).toBeGreaterThan(4000);
    expect(w.cb.pursuit[0].outS).toBeGreaterThanOrEqual(4);
    // a roadside camera, passed at any speed: the attempt starts again from there
    const cam = w.a.sim.net.cameras.filter((c) => c.seg === w.seg).pop()!;
    put(w.bob.driver, w.seg, cam.s - 100, 1, 120, 2);
    w.net.run(2);
    expect(p).toMatchObject({ state: 'wanted', seen: { by: 'camera', x: Math.round(cam.x), y: Math.round(cam.y) } });
    expect(p.outMs).toBe(0);
    expect(p.offences).toBe(0);
    expect(Math.hypot(p.seen!.x - first.x, p.seen!.y - first.y)).toBeGreaterThan(5000);
    expect(w.ca.pursuit[0]).toMatchObject({ seen: { by: 'camera' } });
    // out of that circle too, back down the road; then a second patrol car parked there sees them pass
    put(w.bob.driver, w.seg, 12000, 1, 200, 3);
    w.net.run(4);
    expect(p.outMs).toBeGreaterThan(3000);
    put(w.cy!.driver, w.seg, w.B.s + 600, 3, 0, 0); w.cy!.driver.st.braking = true;
    w.net.run(1);
    expect(p).toMatchObject({ state: 'wanted', outMs: 0, seen: { by: 'patrol' } });
    expect(Math.hypot(p.seen!.x - w.B.x, p.seen!.y - w.B.y)).toBeLessThan(300);
    expect(w.cc!.pursuit[0]).toMatchObject({ role: 'officer', state: 'wanted', ship: w.B.id });
  }, 120_000);
});

describe('a clean escape', () => {
  /** wanted, with a sighting of the ship pinned by the officer, then out of the circle unseen for ten seconds */
  function escaped() {
    const w = world();
    wanted(w);
    const fines = w.bob.driver.st.fines;
    const intel = w.a.intel as unknown as { open: object[]; next: number };
    intel.open.push({ id: intel.next++, source: 'camera', atMs: w.a.worldMs(), x: 0, y: 0, h: 0, road: 'Polar Express', towards: null, dest: null, desc: {}, speed: 400, limit: 345, ship: w.B, pins: new Set(['a1']), dismissed: new Set() });
    expect(w.a.intel.sightingsFor('a1')).toHaveLength(1);
    const during = JSON.parse(JSON.stringify(w.a.checkpoint())) as ReturnType<Authority['checkpoint']>;
    officerAway(w);
    put(w.bob.driver, w.seg, 22000, 1, 200, 3);
    w.a.drainOutcomes();
    expect(runUntil(w, 30, () => !P(w))).toBe(true);
    return { w, fines, during };
  }

  it('clears the wanted status, the alerts and pins about the ship; makes no warrant and reverses no fine', () => {
    const { w, fines } = escaped();
    expect(last(w)).toMatchObject({ how: 'escaped', charge: 0 });
    expect(last(w).p.outMs).toBeGreaterThanOrEqual(PURSUIT.outS * 1000);
    expect(w.a.pursuits.suspect('b1')).toBeNull();
    expect(w.a.pursuits.active()).toEqual([]);
    expect(w.a.intel.sightingsFor('a1')).toEqual([]);
    expect(w.cb.pursuit).toMatchObject([{ state: 'ended', end: 'escaped', charge: 0 }]);
    expect(w.ca.pursuit).toMatchObject([{ state: 'ended', end: 'escaped' }]);
    expect(toasts(w.cb).join()).toMatch(/You got away/);
    // nothing is charged or given back, and the refusal stays on record as what it was
    expect(w.bob.driver.st.fines).toBe(fines);
    expect(w.a.drainOutcomes()).toEqual([]);
    expect(rec(w)).toMatchObject({ id: 1, state: 'refused' });
    expect(w.a.stops.openFor('b1')).toBeNull();
    // free again: docks, the job and a shift are theirs
    expect(w.bob.driver.noDock).toBeNull();
    w.net.run(PURSUIT.shownS + 1);
    expect(w.cb.pursuit).toEqual([]);
    expect(w.ca.pursuit).toEqual([]);
  }, 120_000);

  it('coming back into the area afterwards does nothing: only a new refusal starts a new pursuit', () => {
    const { w } = escaped();
    // right back to where they were last seen, with the officer beside them
    put(w.ada.driver, w.seg, 11800, 1, 150, 3); w.ada.driver.veh.beacons = true;
    put(w.bob.driver, w.seg, 12100, 1, 150, 3);
    w.net.run(20, 1 / 30, tail(w, w.B));
    expect(w.a.pursuits.active()).toEqual([]);
    expect(w.a.pursuits.suspect('b1')).toBeNull();
    // they can be stopped again like anybody, and refusing again is a new pursuit
    expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'nearest' })).toBe(true);
    const again = w.a.stops.openFor('b1')!;
    expect(again.id).toBe(2);
    (w.a.stops as unknown as { close(r: unknown, s: string, why: string): void }).close(again, 'refused', 'did not stop in time');
    w.net.run(0.3);
    expect(P(w)).toMatchObject({ state: 'warning', stop: 2 });
    expect(P(w)!.key).not.toBe(w.a.pursuits.ended()[0].p.key);
  }, 120_000);

  it('stays an escape through a reconnect, and through a restart from a save made while they were still wanted', () => {
    const { w, during } = escaped();
    w.net.run(PURSUIT.shownS + 1);
    w.net.disconnect('b1');
    const cb = w.net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
    w.net.run(1);
    expect(cb.pursuit).toEqual([]);
    expect(w.a.pursuits.suspect('b1')).toBeNull();
    // the world comes back from before the escape; the seats, saved with every outcome, know better
    expect(during.systems.pursuits).toMatchObject({ list: [{ state: 'wanted', target: { key: 'b1' } }] });
    const seats = JSON.parse(JSON.stringify(w.a.checkpoint().seats)) as typeof during.seats;
    const b = new Authority({ ...OPTS });
    b.restore({ ...during, seats }, 0, []);
    expect(b.pursuits.active()).toEqual([]);
    b.connect('a1', { name: 'ada' }); b.connect('b1', { name: 'bob' });
    for (let i = 0; i < 100; i++) b.step();
    expect(b.pursuits.active()).toEqual([]);
    expect(b.pursuits.suspect('b1')).toBeNull();
    expect(b.seat('b1')!.driver.noDock).toBeNull();
  }, 120_000);
});

describe('giving up, running dry and being away', () => {
  it('stopping off the running lanes is surrender: charged once by the level, and back into the stop with what was found', () => {
    const w = world();
    wanted(w);
    P(w)!.wantedMs = PURSUIT.levelS * 2000;
    w.net.run(1, 1 / 30, tail(w, w.B));
    expect(P(w)!.level).toBe(3);
    w.a.drainOutcomes();
    expect(runUntil(w, 40, () => !P(w), () => { tail(w, w.B)(); pullOver(w); })).toBe(true);
    expect(last(w)).toMatchObject({ how: 'surrendered', charge: 300 });
    expect(w.bob.driver.st.money).toBe(4700);
    const paid = w.a.drainOutcomes();
    expect(paid).toMatchObject([{ t: 'money', key: 'b1', amount: -300, reason: 'fine', contractId: null }]);
    expect(rec(w)).toMatchObject({ id: 1, state: 'stopped', officer: 'a1' });
    expect(w.cb.stop).toMatchObject({ id: 1, state: 'stopped' });
    expect(w.cb.pursuit).toMatchObject([{ state: 'ended', end: 'surrendered', charge: 300 }]);
    // the officer is not shown the charge, and earns nothing by it
    expect(w.ca.pursuit).toMatchObject([{ state: 'ended', end: 'surrendered', charge: 0 }]);
    expect(paid.filter((o) => o.key === 'a1')).toEqual([]);
    // it is charged once: nothing more as the stop goes on and ends
    w.net.run(5);
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
    expect(w.bob.driver.st.money).toBe(4700);
    expect(w.a.drainOutcomes().filter((o) => o.t === 'money')).toEqual([]);
  }, 120_000);

  it('the control gives up where the driver stands, in a lane too, and only at rest', () => {
    const w = world();
    wanted(w);
    expect(send(w, w.ca, { k: 'surrender' })).toBe(false);
    expect(refusal(w.ca)).toMatch(/not wanted/);
    expect(send(w, w.cb, { k: 'surrender' })).toBe(false);
    expect(refusal(w.cb)).toMatch(/come to a stop first/);
    put(w.bob.driver, w.seg, w.B.s, 1, 0, 0); w.bob.driver.st.braking = true;
    put(w.ada.driver, w.seg, w.B.s - 200, 1, 0, 0); w.ada.driver.st.braking = true;
    w.net.run(1);
    expect(send(w, w.cb, { k: 'surrender' })).toBe(true);
    expect(last(w)).toMatchObject({ how: 'surrendered', charge: 100 });
    expect(rec(w)).toMatchObject({ state: 'stopped' });
  }, 120_000);

  it('a wanted driver who runs out of fuel is stopped where they stand within seconds, through the stop', () => {
    const w = world();
    wanted(w);
    w.bob.driver.st.fuel = 0;
    put(w.bob.driver, w.seg, w.B.s, 1, 0, 0); w.bob.driver.st.braking = true;
    const t0 = w.a.worldMs();
    expect(runUntil(w, 10, () => !P(w), tail(w, w.B))).toBe(true);
    expect(w.a.worldMs() - t0).toBeLessThan((PURSUIT.restS + 1) * 1000);
    expect(last(w)).toMatchObject({ how: 'stopped', charge: 100 });
    expect(rec(w)).toMatchObject({ id: 1, state: 'stopped' });
    expect(w.cb.pursuit).toMatchObject([{ state: 'ended', end: 'stopped', charge: 100 }]);
  }, 120_000);

  it('with no officer left to take the stop the driver pays for fleeing and goes free', () => {
    const w = world();
    wanted(w);
    w.ada.driver.endDuty();
    w.net.run(0.5);
    put(w.bob.driver, w.seg, w.B.s, 1, 0, 0); w.bob.driver.st.braking = true;
    w.net.run(1);
    expect(send(w, w.cb, { k: 'surrender' })).toBe(true);
    expect(last(w)).toMatchObject({ how: 'surrendered', charge: 100 });
    expect(w.a.stops.openFor('b1')).toBeNull();
    expect(toasts(w.cb).join()).toMatch(/No officer could come/);
  }, 120_000);

  it('a driver who drives off after a check has found something is wanted at once at level 2, and the finding stays', () => {
    const w = world();
    put(w.bob.driver, w.seg, 11300, 1, 200, 3);
    w.net.run(0.3);
    expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'nearest' })).toBe(true);
    expect(runUntil(w, 60, () => rec(w).state === 'stopped', () => { tail(w, w.B)(); pullOver(w); })).toBe(true);
    const found = [{ check: 'papers', code: 'undeclared' }];
    (w.a.inspect as unknown as { groundsOf(stop: number): unknown[] }).groundsOf = (stop) => (stop === 1 ? found : []);
    put(w.bob.driver, w.seg, w.B.s, 1, 200, 4);
    expect(runUntil(w, 20, () => !!P(w))).toBe(true);
    expect(rec(w)).toMatchObject({ state: 'refused', why: 'drove off' });
    expect(P(w)).toMatchObject({ state: 'wanted', level: 2, base: 2, why: 'drove off from an inspection', warnLeftMs: 0 });
    // stopped again, the stop is open with the same record: what was found still supports an arrest
    expect(runUntil(w, 60, () => !P(w), () => { tail(w, w.B)(); pullOver(w); })).toBe(true);
    expect(last(w)).toMatchObject({ how: 'surrendered', charge: 200 });
    expect(rec(w)).toMatchObject({ id: 1, state: 'stopped' });
    expect(w.a.inspect.groundsOf(rec(w).id)).toBe(found);

    // with nothing found, driving off is a refusal like any other: the warning first
    const x = world();
    put(x.bob.driver, x.seg, 11300, 1, 200, 3);
    x.net.run(0.3);
    expect(send(x, x.ca, { k: 'stop', ship: x.B.id, dir: 'nearest' })).toBe(true);
    expect(runUntil(x, 60, () => rec(x).state === 'stopped', () => { tail(x, x.B)(); pullOver(x); })).toBe(true);
    put(x.bob.driver, x.seg, x.B.s, 1, 200, 4);
    expect(runUntil(x, 20, () => !!P(x))).toBe(true);
    expect(P(x)).toMatchObject({ state: 'warning', why: 'drove off', base: 1 });
  }, 240_000);

  it('disconnecting or changing client is never an escape: the pursuit waits, and is there on return with the circle where they were last seen', () => {
    const w = world({ graceSeconds: 20 });
    wanted(w);
    officerAway(w);
    // already outside the circle and counting when the connection drops
    put(w.bob.driver, w.seg, 22000, 1, 200, 3);
    w.net.run(2.5);
    const p = P(w)!, seen = { ...p.seen! }, out = p.outMs;
    expect(out).toBeGreaterThan(1500);
    w.net.disconnect('b1');
    w.net.run(15);
    expect(P(w)).toMatchObject({ state: 'wanted', away: true });
    expect(p.outMs).toBeLessThanOrEqual(out + 100);
    expect(p.seen).toMatchObject({ x: seen.x, y: seen.y });
    // another client takes the seat over within the grace period
    const cb = w.net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
    w.net.run(1);
    expect(cb.pursuit).toMatchObject([{ role: 'suspect', state: 'wanted', area: { x: seen.x, y: seen.y } }]);
    // gone past the grace period, for as long as they like: still wanted
    w.net.disconnect('b1');
    w.net.run(120);
    expect(P(w)).toMatchObject({ state: 'wanted', away: true });
    expect(w.a.pursuits.ended()).toEqual([]);
    const cb2 = w.net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
    w.net.run(1);
    expect(cb2.pursuit).toMatchObject([{ role: 'suspect', state: 'wanted', area: { x: seen.x, y: seen.y } }]);
    expect(w.a.pursuits.suspect('b1')).toBeTruthy();
  }, 180_000);

  it('a restart keeps a human suspect wanted, waiting for them, and ends an AI suspect’s pursuit', () => {
    const w = world();
    wanted(w);
    const was = JSON.parse(JSON.stringify(P(w))) as Pursuit;
    const cp = JSON.parse(JSON.stringify(w.a.checkpoint())) as ReturnType<Authority['checkpoint']>;
    const b = new Authority({ ...OPTS });
    b.restore(cp, 0, []);
    expect(b.pursuits.active()).toMatchObject([{ id: was.id, key: was.key, state: 'wanted', level: was.level, seen: { x: was.seen!.x, y: was.seen!.y }, away: true }]);
    b.connect('a1', { name: 'ada' }); b.connect('b1', { name: 'bob' });
    for (let i = 0; i < 50; i++) b.step();
    expect(b.pursuits.suspect('b1')).toMatchObject({ state: 'wanted', key: was.key });

    const x = world();
    aiRefuses(x, {});
    expect(P(x)).toMatchObject({ target: { kind: 'ai' } });
    const cp2 = JSON.parse(JSON.stringify(x.a.checkpoint())) as ReturnType<Authority['checkpoint']>;
    expect(cp2.systems.pursuits).toMatchObject({ list: [] });
    const c = new Authority({ ...OPTS });
    c.restore(cp2, 0, []);
    expect(c.pursuits.active()).toEqual([]);
    expect(c.crime.checkpoint().known).toEqual([]);
  }, 120_000);
});

describe('no way round it', () => {
  it('there is one warning for a stop: driving off after complying or giving up is wanted at once, one level above what they had', () => {
    const w = world();
    refuse(w);
    expect(runUntil(w, 40, () => !P(w), () => { tail(w, w.B)(); pullOver(w); })).toBe(true);
    expect(last(w)).toMatchObject({ how: 'complied' });
    expect(rec(w)).toMatchObject({ id: 1, state: 'stopped' });
    // off again from the stop they had gone back into: no second warning
    put(w.bob.driver, w.seg, w.B.s, 1, 200, 4);
    expect(runUntil(w, 20, () => !!P(w), tail(w, w.B))).toBe(true);
    expect(P(w)).toMatchObject({ state: 'wanted', level: 1, stop: 1 });
    expect(w.cb.pursuit[0]).toMatchObject({ role: 'suspect', state: 'wanted', leftS: 0 });
    // one more offence, then they give up at level 2 and pay for it
    P(w)!.offences = 1;
    put(w.bob.driver, w.seg, w.B.s, 1, 90, 1);
    expect(runUntil(w, 40, () => !P(w), () => { tail(w, w.B)(); pullOver(w); })).toBe(true);
    expect(last(w)).toMatchObject({ how: 'surrendered', charge: 200 });
    expect(rec(w)).toMatchObject({ id: 1, state: 'stopped' });
    // and off once more: wanted at once one level up, at 3, not at 1 after a new warning
    put(w.bob.driver, w.seg, w.B.s, 1, 200, 4);
    expect(runUntil(w, 20, () => !!P(w), tail(w, w.B))).toBe(true);
    expect(P(w)).toMatchObject({ state: 'wanted', level: 3 });
    // that is kept through a restart
    const cp = w.a.pursuits.checkpoint();
    expect(cp.past).toEqual([[1, 2]]);
  }, 240_000);

  it('a crash or a breakdown during the warning is not complying: the clock waits until the ship can move', () => {
    const w = world();
    refuse(w);
    w.net.run(2, 1 / 30, tail(w, w.B));
    const left = P(w)!.warnLeftMs;
    w.net.run(6, 1 / 30, () => { w.B.state = 'broken'; w.B.v = 0; });
    expect(P(w)).toMatchObject({ state: 'warning', waiting: true, note: 'your ship cannot move' });
    expect(P(w)!.warnLeftMs).toBeGreaterThan(left - 100);
    expect(w.cb.pursuit[0]).toMatchObject({ state: 'warning', wait: 'your ship cannot move' });
    expect(w.a.pursuits.ended()).toEqual([]);
  }, 120_000);

  it('a wanted driver who stands still in a running lane with a patrol car beside is stopped after thirty seconds', () => {
    const w = world();
    wanted(w);
    put(w.bob.driver, w.seg, w.B.s, 1, 0, 0); w.bob.driver.st.braking = true;
    put(w.ada.driver, w.seg, w.B.s - 150, 2, 0, 0); w.ada.driver.st.braking = true;
    w.net.run(PURSUIT.standS - 3);
    expect(P(w)).toMatchObject({ state: 'wanted' });
    expect(w.B.lane).toBe(1);
    w.net.run(5);
    expect(P(w)).toBeUndefined();
    expect(last(w)).toMatchObject({ how: 'stopped', charge: 100 * last(w).p.level });
    expect(rec(w)).toMatchObject({ id: 1, state: 'stopped', officer: 'a1' });
    // held by a queue ahead with the patrol car beside: that is not standing still by choice
    const q = world();
    wanted(q);
    put(q.bob.driver, q.seg, q.B.s, 1, 0, 0); q.bob.driver.st.braking = true;
    put(q.ada.driver, q.seg, q.B.s - 150, 2, 0, 0); q.ada.driver.st.braking = true;
    const hold = q.a.stops.holdUp.bind(q.a.stops);
    q.a.stops.holdUp = () => 'held up in a queue';
    q.net.run(PURSUIT.standS + 10);
    expect(P(q)).toMatchObject({ state: 'wanted' });
    q.a.stops.holdUp = hold;
    // with no patrol car beside they could stand there as long as they liked
    const x = world();
    wanted(x);
    officerAway(x);
    put(x.bob.driver, x.seg, x.B.s, 1, 0, 0); x.bob.driver.st.braking = true;
    x.net.run(PURSUIT.standS + 10);
    expect(P(x)).toMatchObject({ state: 'wanted' });
  }, 240_000);

  it('going away shakes nobody off: the circle goes on growing, officers are told, and one gone for good is in nobody’s way', () => {
    const w = world({ graceSeconds: 20 });
    wanted(w);
    put(w.ada.driver, w.seg, w.B.s - 200, 1, 0, 0); w.ada.driver.st.braking = true;
    put(w.bob.driver, w.seg, w.B.s, 1, 0, 0); w.bob.driver.st.braking = true;
    w.net.run(1);
    const seen = { x: P(w)!.seen!.x, y: P(w)!.seen!.y };
    w.net.disconnect('b1');
    w.net.run(10);
    // within the grace period: the officer is told, and the circle has grown where it was
    expect(P(w)).toMatchObject({ state: 'wanted', away: true, lost: false, seen });
    expect(w.ca.pursuit[0]).toMatchObject({ state: 'wanted', away: true, wait: 'the driver is away', area: { x: seen.x, y: seen.y } });
    expect(w.ca.pursuit[0].area!.r).toBeGreaterThan(PURSUIT.areaR0 + 8 * SPEEDS[5] * PURSUIT.areaGrow);
    expect(pursuitLine(w.ca.pursuit[0])).toMatch(/the driver is away/);
    const under = () => (w.a as unknown as { underStop(key: string): boolean }).underStop('b1');
    expect(under()).toBe(true);
    // past it: still wanted, but shown to no officer, and their contract is held up no longer
    w.net.run(40);
    expect(P(w)).toMatchObject({ state: 'wanted', away: true, lost: true, seen });
    expect(w.a.pursuits.radius(P(w)!)).toBe(PURSUIT.areaMax);
    expect(w.ca.pursuit).toEqual([]);
    expect(under()).toBe(false);
    // back, where the officer who waited sees them at once: wanted, and the officers are shown it again
    const cb = w.net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
    w.net.run(1);
    expect(cb.pursuit).toMatchObject([{ role: 'suspect', state: 'wanted', wait: null, area: { x: seen.x, y: seen.y, r: PURSUIT.areaR0 }, seen: { ageS: 0, by: 'patrol' } }]);
    expect(w.ca.pursuit).toMatchObject([{ role: 'officer', state: 'wanted', wait: null, ship: w.B.id }]);
    expect(w.ca.pursuit[0].away).toBeUndefined();
    // with the officer gone on meanwhile they come back into a circle at its widest, where they were last seen
    const x = world({ graceSeconds: 20 });
    wanted(x);
    put(x.bob.driver, x.seg, x.B.s, 1, 0, 0); x.bob.driver.st.braking = true;
    x.net.run(1);
    x.net.disconnect('b1');
    x.net.run(20);
    officerAway(x);
    x.net.run(40);
    const xb = x.net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
    x.net.run(1);
    expect(xb.pursuit).toMatchObject([{ role: 'suspect', state: 'wanted', area: { r: PURSUIT.areaMax }, outS: 0 }]);
    x.net.run(PURSUIT.outS + 4);
    expect(P(x)).toMatchObject({ state: 'wanted' });
  }, 240_000);
});

describe('while warned or wanted', () => {
  it('no dock takes the ship, the job cannot be given up and no shift can be started; all of it ends with the pursuit', () => {
    const w = world();
    refuse(w);
    const a = w.a as unknown as { underStop(key: string): boolean; startBlockers(seat: unknown): string[] };
    for (const state of ['warning', 'wanted']) {
      expect(P(w)!.state).toBe(state);
      expect(a.underStop('b1')).toBe(true);
      // (at the Police HQ desk itself)
      w.bob.driver.atHQDesk = () => ({}) as ReturnType<typeof w.bob.driver.atHQDesk>;
      expect(a.startBlockers(w.bob)).toContain('not while you are wanted by the police');
      expect(w.bob.driver.noDock).toMatch(state === 'warning' ? /ordered you to stop/ : /wanted by the police/);
      if (state === 'warning') expect(runUntil(w, 30, () => P(w)?.state === 'wanted', tail(w, w.B))).toBe(true);
    }
    // on the approach to a dock: refused and told why. The road ends there: they pull up at the closed door with their
    // load, and standing there is being stopped, within seconds of coming to rest
    const [dseg, dS] = [...w.a.sim.dockS][0];
    officerAway(w);
    put(w.bob.driver, dseg, dS - 900, 1, 120, 2);
    w.cb.driver.events.length = 0;
    // (last seen coming up to the dock, so they are inside the circle there)
    w.net.run(0.1);
    Object.assign(P(w)!.seen!, { x: Math.round(w.B.x), y: Math.round(w.B.y), ageMs: 0 }); P(w)!.outMs = 0;
    w.net.run(4);
    expect(w.bob.driver.pstate).toBe('drive');
    expect(toasts(w.cb).filter((m) => /The dock will not take you: you are wanted/.test(m))).toHaveLength(1);
    expect(runUntil(w, 40, () => !P(w))).toBe(true);
    expect(last(w)).toMatchObject({ how: 'stopped', charge: 100 });
    expect(w.bob.driver.pstate).toBe('drive');
    expect(w.B.s).toBeLessThan(dS + 5);
    expect(rec(w)).toMatchObject({ id: 1, state: 'stopped' });
    expect(w.bob.driver.st.deliveries).toBe(0);
    // held there by the stop, the dock still does not take them
    w.net.run(5);
    expect(w.bob.driver.pstate).toBe('drive');
    expect(w.bob.driver.noDock).toMatch(/the police are holding you/);
    // (the stop they are back in holds the job, as any stop does, until the officer ends it)
    expect(a.underStop('b1')).toBe(true);
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
    expect(a.underStop('b1')).toBe(false);
    expect(a.startBlockers(w.bob)).not.toContain('not while you are wanted by the police');
    // once it is over the dock takes them as it would anybody
    w.net.run(0.5);
    expect(w.bob.driver.noDock).toBeNull();
    w.bob.driver.st.braking = false; w.bob.driver.st.speedSet = 2;
    expect(runUntil(w, 30, () => w.bob.driver.pstate === 'docked')).toBe(true);
  }, 120_000);
});

describe('an AI suspect', () => {
  it('is warned, then flees; with a patrol on its tail it gives up by its temper and pulls over into the same stop', () => {
    const w = world();
    const t = aiRefuses(w, { personality: 'nervous' });
    expect(P(w)).toMatchObject({ state: 'warning', why: 'ignored the order', target: { kind: 'ai', ship: t.id } });
    expect(w.ca.pursuit).toMatchObject([{ role: 'officer', state: 'warning' }]);
    expect(runUntil(w, 30, () => P(w)?.state === 'wanted', tail(w, t))).toBe(true);
    expect(t.haste).toBe(PURSUIT.aiHaste);
    expect(P(w)).toMatchObject({ level: 1, seen: { by: 'patrol' } });
    expect(send(w, w.ca, { k: 'stop', ship: t.id, dir: 'nearest' })).toBe(false);
    const t0 = w.a.worldMs();
    expect(runUntil(w, 60, () => !P(w), tail(w, t, 150))).toBe(true);
    expect(w.a.worldMs() - t0).toBeGreaterThan(PURSUIT.aiYieldS.nervous * 1000 - 2000);
    expect(last(w)).toMatchObject({ how: 'surrendered', charge: 0 });
    expect(t.haste).toBe(1);
    // the same record, open again: it has still to pull over somewhere safe
    expect(rec(w)).toMatchObject({ id: 1, officer: 'a1' });
    expect(['complying', 'stopped']).toContain(rec(w).state);
    expect(runUntil(w, 90, () => rec(w).state === 'stopped', tail(w, t))).toBe(true);
    expect(t.v).toBeLessThan(3);
    expect(t.lane).toBeGreaterThanOrEqual(w.seg.lanes);
    // nobody is charged or paid anything for it
    expect(w.a.drainOutcomes().filter((o) => o.t === 'money' && o.reason === 'fine')).toEqual([]);
  }, 240_000);

  it('gets away by the same rule and is forgotten; one nobody is after any more is let go quietly', () => {
    const w = world();
    const t = aiRefuses(w, { personality: 'reckless' });
    expect(runUntil(w, 30, () => P(w)?.state === 'wanted', tail(w, t))).toBe(true);
    put(w.ada.driver, w.a.sim.net.roads.find((r) => r.name !== 'Polar Express')!.f[0], 500, 0, 0, 0); w.ada.driver.st.braking = true;
    // (with no camera on the way: the next one would see it again before it is out)
    for (const c of w.a.sim.net.cameras) if (c.seg === w.seg) c.s = -1e6;
    expect(runUntil(w, 120, () => !P(w))).toBe(true);
    expect(last(w)).toMatchObject({ how: 'escaped' });
    expect(last(w).p.outMs).toBeGreaterThanOrEqual(PURSUIT.outS * 1000);
    expect(t.haste).toBe(1);
    expect(w.a.crime.checkpoint().known).toEqual([]);
    expect(w.ca.pursuit).toMatchObject([{ state: 'ended', end: 'escaped' }]);

    // crawling inside the circle with no human officer anywhere near: over after three minutes, nobody's escape
    const x = world();
    const u = aiRefuses(x, { personality: 'reckless' });
    expect(runUntil(x, 30, () => P(x)?.state === 'wanted', tail(x, u))).toBe(true);
    put(x.ada.driver, x.a.sim.net.roads.find((r) => r.name !== 'Polar Express')!.f[0], 500, 0, 0, 0); x.ada.driver.st.braking = true;
    const t0 = x.a.worldMs();
    expect(runUntil(x, 240, () => !P(x), () => { u.vDes = 5; u.v = Math.min(u.v, 5); })).toBe(true);
    expect(x.a.worldMs() - t0).toBeGreaterThan(PURSUIT.aiAloneS * 1000 - 2000);
    expect(last(x)).toMatchObject({ how: 'gone' });
    expect(x.a.crime.checkpoint().known).toEqual([]);
  }, 300_000);

  it('a ship that crashes or is gone ends its pursuit', () => {
    const w = world();
    const t = aiRefuses(w, {});
    t.dead = true;
    w.net.run(0.5);
    expect(P(w)).toBeUndefined();
    expect(last(w)).toMatchObject({ how: 'gone' });
  }, 60_000);
});
