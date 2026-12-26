/**
 * Traffic stops (#66) on the authority with real connections: who may order whom, the three directions, safe places
 * and the time allowed, obeying, a justified delay and a real refusal, an AI driver's answer, cancelling, leaving and
 * coming back, a restart, and one stable record throughout.
 */
import { describe, expect, it } from 'vitest';
import { emptyRoads, npc, put } from '../sim/patrol-testkit';
import { Rng } from '../sim/rng';
import { stopLine, type StopView } from '../sim/stop';
import { STOP } from '../stops';
import type { Identity } from '../crime';
import type { Veh } from '../traffic';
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
  // (past the first lay-by, with a long clear shoulder ahead)
  put(ada.driver, seg, 8000, 1, 200, 4); ada.driver.veh.beacons = true;
  put(bob.driver, seg, 2000, 0, 0, 3); bob.driver.st.braking = true;
  if (cy) { put(cy.driver, seg, 7900, 2, 200, 4); cy.driver.veh.beacons = true; }
  net.run(0.5);
  return { a, net, ca, cb, cc, ada, bob, cy, seg, A: ada.driver.veh, B: bob.driver.veh };
}
type World = ReturnType<typeof world>;

/** an AI ship ahead of the officer, with the identity the test wants */
function target(w: World, id: Partial<Identity> | null, s = 8250, lane = 1, type: Veh['type'] = 'rig'): Veh {
  const v = npc(w.a.sim, w.seg, s, lane, type, 200);
  if (id) Object.assign(w.a.crime.identityOf(v)!, { guilty: false, personality: 'calculating', nerve: 0.5, hidden: null, value: 0, ...id });
  return v;
}
const send = (w: World, c: NetClient, a: Parameters<NetClient['control']>[0]) => {
  const before = c.stats.refused;
  c.driver.events.length = 0;
  c.control(a);
  w.net.run(0.4);
  return c.stats.refused === before;
};
const refusal = (c: NetClient) => { const t = c.driver.events.filter((e) => e.kind === 'toast').pop() as { msg: string } | undefined; c.driver.events.length = 0; return t?.msg ?? ''; };
function runUntil(w: World, seconds: number, done: () => boolean, each?: () => void): boolean {
  let ok = false;
  w.net.run(seconds, 1 / 30, () => { each?.(); if (done()) { ok = true; return true; } return undefined; });
  w.net.run(0.3); // the snapshot that says so reaches the clients
  return ok;
}
/** keep the officer's car a steady way behind `v`, as a player following would */
const tail = (w: World, v: Veh, gap = 250) => () => { const d = w.ada.driver; if (v.seg === w.A.seg) { d.st.speedSet = v.s - w.A.s > gap + 80 ? 5 : v.s - w.A.s < gap ? 1 : 3; d.st.braking = v.s - w.A.s < gap - 120; } };
const rec = (w: World) => w.a.stops.records()[0];
/** the human trucker pulls onto the shoulder and brakes to a stop */
function pullOver(w: World) {
  const d = w.bob.driver;
  if (d.veh.lane < w.seg.lanes && d.veh.pend === null) d.laneChange(1);
  if (d.veh.lane >= w.seg.lanes) { d.st.braking = true; d.st.speedSet = 0; }
}
/** the trucker driving ahead of the officer at speed */
function cruising(w: World, s = 8300, lane = 1) {
  put(w.bob.driver, w.seg, s, lane, 200, 3);
  w.net.run(0.3);
}

describe('the wire', () => {
  it('parses the three controls and nothing else', () => {
    const msg = (a: object) => parseClientMessage(JSON.stringify({ t: 'in', seq: 1, tick: 1, a }));
    expect(msg({ k: 'stop', ship: 7, dir: 'nearest' })).toMatchObject({ ok: true, msg: { a: { k: 'stop', ship: 7, dir: 'nearest' } } });
    expect(msg({ k: 'stop', ship: 7, dir: 'follow' })).toMatchObject({ ok: true, msg: { a: { k: 'stop', dir: 'follow' } } });
    expect(msg({ k: 'stop', ship: 7, dir: 'place', place: 2 })).toMatchObject({ ok: true, msg: { a: { k: 'stop', dir: 'place', place: 2 } } });
    expect(msg({ k: 'stopPlaces', ship: 7 })).toMatchObject({ ok: true, msg: { a: { k: 'stopPlaces', ship: 7 } } });
    expect(msg({ k: 'stopEnd' })).toMatchObject({ ok: true, msg: { a: { k: 'stopEnd' } } });
    for (const bad of [{ k: 'stop', ship: 7 }, { k: 'stop', ship: 7, dir: 'ram' }, { k: 'stop', ship: 7, dir: 'place' }, { k: 'stop', ship: 7, dir: 'place', place: 3 },
      { k: 'stop', ship: 7, dir: 'nearest', place: 0 }, { k: 'stop', ship: 0, dir: 'nearest' }, { k: 'stop', ship: 7, dir: 'nearest', guilty: true }, { k: 'stopEnd', id: 1 }, { k: 'stopPlaces' }]) {
      expect(msg(bad).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it('words the guidance the same for both parties', () => {
    const v: StopView = { id: 1, role: 'driver', state: 'ordered', dir: 'nearest', place: { kind: 'shoulder', name: 'Polar Express hard shoulder', dist: 850 }, leftS: 31, wait: null, why: null, ship: 4 };
    expect(stopLine(v)).toBe('Pull over: Polar Express hard shoulder, 850 m · 31 s');
    expect(stopLine({ ...v, role: 'officer' })).toBe('Pulling over: Polar Express hard shoulder, 850 m · 31 s');
    expect(stopLine({ ...v, wait: 'held up in a queue' })).toBe('Pull over: Polar Express hard shoulder, 850 m · waiting: held up in a queue');
    expect(stopLine({ ...v, dir: 'follow', place: null })).toBe('Follow the patrol car and stop behind it');
    expect(stopLine({ ...v, state: 'stopped', place: null })).toBe('Stopped. Wait for the officer');
    expect(stopLine({ ...v, state: 'refused', why: 'did not stop in time' })).toBe('You did not stop: did not stop in time');
    expect(stopLine({ ...v, role: 'officer', state: 'released', why: 'released by the officer' })).toBe('Vehicle released');
  });
});

describe('giving the order', () => {
  it('needs an officer on duty with lights on, close behind the vehicle on its carriageway', () => {
    const w = world();
    const t = target(w, {});
    // a trucker cannot
    expect(send(w, w.cb, { k: 'stop', ship: t.id, dir: 'nearest' })).toBe(false);
    expect(refusal(w.cb)).toMatch(/only an officer on duty/);
    // lights
    w.A.beacons = false;
    expect(send(w, w.ca, { k: 'stop', ship: t.id, dir: 'nearest' })).toBe(false);
    expect(refusal(w.ca)).toMatch(/lights on first/);
    w.A.beacons = true;
    // too far, in front, the other carriageway, a lane too far, no such ship
    const at = w.A.s;
    const far = target(w, {}, at + 900), behind = target(w, {}, at - 500);
    const other = npc(w.a.sim, w.a.sim.net.roads.find((r) => r.name === 'Polar Express')!.r[0], 8000, 1, 'rig', 200);
    const wide = target(w, {}, at + 200, 2);
    expect(w.a.stops.order('a1', far.id, 'nearest')).toMatch(/too far away/);
    expect(w.a.stops.order('a1', behind.id, 'nearest')).toMatch(/get behind/);
    expect(w.a.stops.order('a1', other.id, 'nearest')).toMatch(/own carriageway|too far|get behind/);
    // (this road has three lanes: with the rule at one lane, two lanes across is too far)
    (STOP as { lanes: number }).lanes = 1;
    w.A.lane = 0;
    expect(w.a.stops.order('a1', wide.id, 'nearest')).toMatch(/lane nearer/);
    (STOP as { lanes: number }).lanes = 2;
    w.A.lane = 1;
    expect(w.a.stops.order('a1', 999999, 'nearest')).toMatch(/no such vehicle/);
    // police, crews and ships that are not driving
    const cop = target(w, null, at + 200, 1, 'police'), broken = target(w, {}, at + 220, 0);
    broken.state = 'broken';
    expect(w.a.stops.order('a1', cop.id, 'nearest')).toMatch(/not a vehicle you can stop/);
    expect(w.a.stops.order('a1', broken.id, 'nearest')).toMatch(/cannot be stopped now/);
    expect(w.a.stops.order('a1', w.A.id, 'nearest')).toMatch(/no such vehicle/);
    // a place that is not on offer
    expect(w.a.stops.order('a1', t.id, 'place', 9)).toMatch(/ask for the stopping places again/);
    expect(w.a.stops.options('a1', t.id).length).toBeGreaterThan(0);
    expect(w.a.stops.order('a1', t.id, 'place', 9)).toMatch(/ask for the stopping places again/);
    expect(w.a.stops.records()).toEqual([]);
    // and now it is given
    expect(send(w, w.ca, { k: 'stop', ship: t.id, dir: 'nearest' })).toBe(true);
    expect(rec(w)).toMatchObject({ id: 1, officer: 'a1', state: 'ordered', dir: 'nearest', target: { kind: 'ai', ship: t.id } });
    // one stop at a time for an officer
    expect(w.a.stops.order('a1', wide.id, 'nearest')).toMatch(/already have a vehicle stopped/);
  }, 60_000);

  it('two officers cannot stop one vehicle: the first order stands', () => {
    const w = world({ two: true });
    const t = target(w, {});
    w.cc!.control({ k: 'stop', ship: t.id, dir: 'nearest' });
    w.ca.control({ k: 'stop', ship: t.id, dir: 'follow' });
    w.net.run(0.5);
    const open = w.a.stops.records().filter((r) => r.endedMs === null);
    expect(open.length).toBe(1);
    const lost = open[0].officer === 'a1' ? w.cc! : w.ca;
    expect(refusal(lost)).toMatch(/already being stopped/);
    expect(w.a.stops.openFor(open[0].officer === 'a1' ? 'c1' : 'a1')).toBeNull();
  }, 60_000);

  it('a human trucker can be ordered, an officer cannot', () => {
    const w = world({ two: true });
    cruising(w);
    expect(w.a.stops.order('a1', w.cy!.driver.veh.id, 'nearest')).toMatch(/not a vehicle you can stop/);
    expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'nearest' })).toBe(true);
    expect(rec(w)).toMatchObject({ target: { kind: 'driver', key: 'b1' }, state: 'ordered' });
    // both are shown it, each with the other's ship; nobody else is
    expect(w.ca.stop).toMatchObject({ id: 1, role: 'officer', state: 'ordered', ship: w.B.id });
    expect(w.cb.stop).toMatchObject({ id: 1, role: 'driver', state: 'ordered', ship: w.A.id });
    expect(w.cc!.stop).toBeNull();
    expect(w.cb.stop!.place).toMatchObject({ kind: 'shoulder' });
  }, 60_000);
});

describe('an AI driver', () => {
  it('who obeys pulls onto the shoulder at the nearest safe place and waits there until released', () => {
    const w = world();
    const t = target(w, { personality: 'nervous', nerve: 0.5 });
    expect(send(w, w.ca, { k: 'stop', ship: t.id, dir: 'nearest' })).toBe(true);
    const place = rec(w).place!;
    expect(place).toMatchObject({ kind: 'shoulder' });
    expect(w.ca.stop).toMatchObject({ state: 'ordered', dir: 'nearest', place: { kind: 'shoulder', name: 'Polar Express hard shoulder' } });
    expect(runUntil(w, 10, () => rec(w).state === 'complying', tail(w, t))).toBe(true);
    // a nervous driver starts after 1.5 to 3.5 s
    expect((rec(w).decidedMs! - rec(w).orderedMs) / 1000).toBeCloseTo(2.5, 0);
    expect(runUntil(w, 60, () => rec(w).state === 'stopped', tail(w, t))).toBe(true);
    expect(t.v).toBeLessThan(STOP.rest);
    expect(t.lane).toBe(w.seg.lanes);
    expect(t.s).toBeGreaterThan(place.s0 - 100); expect(t.s).toBeLessThan(place.s1 + 100);
    expect(w.ca.stop).toMatchObject({ id: 1, state: 'stopped', place: null, leftS: 0 });
    // it stays while the officer is there
    put(w.ada.driver, w.seg, t.s - 200, w.seg.lanes - 1, 0, 0); w.ada.driver.st.braking = true;
    w.net.run(20);
    expect(t.v).toBeLessThan(STOP.rest);
    expect(rec(w)).toMatchObject({ id: 1, state: 'stopped' });
    expect(w.a.crime.identityOf(t)!.known).toBe(true);
    // released: it drives on, the record keeps how it went, and the guidance goes
    const s0 = t.s;
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
    expect(rec(w)).toMatchObject({ id: 1, state: 'released', why: 'released by the officer' });
    expect(rec(w).heldMs).toBeGreaterThan(20_000);
    expect(w.ca.stop).toMatchObject({ id: 1, state: 'released' });
    expect(runUntil(w, 40, () => t.s > s0 + 300 && t.lane < w.seg.lanes)).toBe(true);
    w.net.run(STOP.shownS + 1);
    expect(w.ca.stop).toBeNull();
    expect(w.a.crime.identityOf(t)!.known).toBe(false);
    expect(w.a.sim.traffic.durableOf(t)).toBeNull();
    expect(w.a.stops.records().length).toBe(1);
  }, 120_000);

  it('who refuses drives on, and until it acts nothing shown differs from an innocent driver', () => {
    const views = (id: Partial<Identity>) => {
      const w = world();
      const t = target(w, id);
      expect(send(w, w.ca, { k: 'stop', ship: t.id, dir: 'nearest' })).toBe(true);
      const seen: string[] = [];
      let last = '';
      runUntil(w, 12, () => rec(w).state !== 'ordered', () => { tail(w, t)(); const v = JSON.stringify({ ...w.ca.stop, ship: 0 }); if (v !== last) seen.push(last = v); });
      return { w, t, seen, r: rec(w) };
    };
    // the same temper and nerve, one of them with a valuable hidden load and a way out
    const honest = views({ personality: 'reckless', nerve: 0.2 });
    const guilty = views({ personality: 'reckless', nerve: 0.2, guilty: true, hidden: { label: 'Blank permits ×3', qty: 3 }, value: 2500 });
    expect(honest.r.state).toBe('complying');
    expect(guilty.r).toMatchObject({ state: 'refused', why: 'ignored the order' });
    // both answered at the same moment, and everything the officer was shown before it is the same
    expect(guilty.r.decidedMs! - guilty.r.orderedMs).toBe(honest.r.decidedMs! - honest.r.orderedMs);
    expect(guilty.seen.slice(0, -1)).toEqual(honest.seen.slice(0, -1));
    expect(guilty.seen.length).toBeGreaterThan(2);
    // the one who refused keeps driving, engaged still for a pursuit; with none, it is let go after a while
    const { w, t } = guilty;
    expect(t.state).toBe('drive');
    expect(w.a.crime.identityOf(t)!.known).toBe(true);
    expect(w.ca.stop).toMatchObject({ state: 'refused' });
    w.net.run(STOP.absentS + 2);
    expect(w.a.crime.identityOf(t)?.known ?? false).toBe(false);
    expect(w.ca.stop).toBeNull();
    // the officer can stop somebody else now
    expect(w.a.stops.openFor('a1')).toBeNull();
  }, 240_000);

  it('goes to the place the officer chose', () => {
    const w = world();
    const t = target(w, { personality: 'experienced' });
    w.ca.driver.events.length = 0;
    w.ca.control({ k: 'stopPlaces', ship: t.id });
    w.net.run(0.4);
    const ev = w.ca.driver.events.find((e) => (e as { kind: string }).kind === 'stopPlaces') as unknown as { ship: number; places: { kind: string; name: string; dist: number }[] };
    expect(ev.ship).toBe(t.id);
    expect(ev.places.length).toBeGreaterThanOrEqual(2);
    expect(ev.places[1].dist).toBeGreaterThan(ev.places[0].dist + 1000);
    expect(send(w, w.ca, { k: 'stop', ship: t.id, dir: 'place', place: 1 })).toBe(true);
    const place = rec(w).place!;
    expect(runUntil(w, 90, () => rec(w).state === 'stopped', tail(w, t))).toBe(true);
    expect(t.s).toBeGreaterThan(place.s0 - 100); expect(t.s).toBeLessThan(place.s1 + 100);
    expect(rec(w).dir).toBe('place');
  }, 120_000);

  it('follows the patrol car and stops behind it', () => {
    const w = world();
    const t = target(w, { personality: 'calculating' });
    expect(send(w, w.ca, { k: 'stop', ship: t.id, dir: 'follow' })).toBe(true);
    expect(w.ca.stop).toMatchObject({ dir: 'follow', place: null });
    expect(runUntil(w, 10, () => rec(w).state === 'complying')).toBe(true);
    // the officer overtakes, leads on for a while, then pulls onto the shoulder and stops
    put(w.ada.driver, w.seg, t.s + 300, 2, 200, 3);
    let far = -1e9;
    w.net.run(15, 1 / 30, () => { far = Math.max(far, t.s - w.A.s); });
    expect(far, 'the ship does not pass the patrol car').toBeLessThan(0);
    // (slowing first, as a driver leading somebody would)
    w.ada.driver.st.speedSet = 1;
    w.net.run(8);
    put(w.ada.driver, w.seg, w.A.s, w.seg.lanes, w.A.v, 0); w.ada.driver.st.braking = true; w.A.emergency = true;
    expect(runUntil(w, 90, () => rec(w).state === 'stopped')).toBe(true);
    expect(t.lane).toBe(w.seg.lanes);
    expect(w.A.s - t.s).toBeGreaterThan(40); expect(w.A.s - t.s).toBeLessThan(500);
  }, 120_000);

  it('without an identity (a bus) always stops', () => {
    const w = world();
    const t = target(w, null, 8250, 1, 'bus');
    expect(w.a.crime.identityOf(t)).toBeNull();
    expect(send(w, w.ca, { k: 'stop', ship: t.id, dir: 'nearest' })).toBe(true);
    expect(runUntil(w, 60, () => rec(w).state === 'stopped', tail(w, t))).toBe(true);
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
    expect(w.a.sim.traffic.durableOf(t)).toBeNull();
  }, 120_000);
});

describe('a human driver', () => {
  it('keeps the controls, pulls onto the shoulder in the time allowed and is recorded as stopped', () => {
    const w = world();
    cruising(w);
    w.B.setTrailers([60, 60]); // a loaded rig
    expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'nearest' })).toBe(true);
    const allowed = w.cb.stop!.leftS;
    // a loaded rig is given longer than an empty one from the same place
    const again = world(); cruising(again);
    expect(send(again, again.ca, { k: 'stop', ship: again.B.id, dir: 'nearest' })).toBe(true);
    expect(allowed).toBeGreaterThan(again.cb.stop!.leftS);
    // the client lets its own rig onto the shoulder; the server never moves it
    expect(w.cb.driver.veh.goShoulder).toBe(true);
    w.net.run(3); // the driver takes a moment
    expect(rec(w).state).toBe('ordered');
    expect(w.B.v).toBeGreaterThan(150);
    expect(runUntil(w, 60, () => rec(w).state === 'stopped', () => { tail(w, w.B)(); pullOver(w); })).toBe(true);
    expect(w.B.lane).toBe(w.seg.lanes);
    expect(rec(w).leftMs).toBeGreaterThan(5000);
    expect(w.cb.stop).toMatchObject({ id: 1, role: 'driver', state: 'stopped' });
    expect(w.ca.stop).toMatchObject({ id: 1, role: 'officer', state: 'stopped' });
    // released
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
    expect(w.cb.stop).toMatchObject({ state: 'released' });
    expect(stopLine(w.cb.stop!)).toBe('You are free to go');
    w.net.run(STOP.shownS + 1);
    expect(w.cb.stop).toBeNull(); expect(w.ca.stop).toBeNull();
    expect(w.cb.driver.veh.goShoulder).toBe(false);
    expect(rec(w)).toMatchObject({ id: 1, state: 'released' });
    // time standing still, not the drive to the place (#68)
    expect(rec(w).heldMs).toBeGreaterThan(0);
    expect(Math.abs(rec(w).heldMs - (rec(w).endedMs! - rec(w).stoppedMs!))).toBeLessThanOrEqual(40);
  }, 180_000);

  it('who ignores the order with a clear shoulder beside them has refused', () => {
    const w = world();
    cruising(w);
    expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'nearest' })).toBe(true);
    expect(runUntil(w, 120, () => rec(w).state !== 'ordered', tail(w, w.B))).toBe(true);
    expect(rec(w).state).toBe('refused');
    expect(rec(w).why).toMatch(/did not stop in time|drove past the stopping place/);
    expect(w.cb.stop).toMatchObject({ state: 'refused' });
    expect(stopLine(w.ca.stop!)).toMatch(/^Refused: /);
  }, 180_000);

  it('is not refused while there is no safe chance: a queue, a blocked place, no shoulder', () => {
    const w = world();
    cruising(w);
    expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'nearest' })).toBe(true);
    const first = rec(w).place!;
    // a broken-down ship stands on the shoulder in the stopping place: another place is given
    const wreck = npc(w.a.sim, w.seg, first.s0 + 200, w.seg.lanes, 'van', 0);
    wreck.state = 'broken'; wreck.v = 0; wreck.vDes = 0;
    w.net.run(0.5);
    const second = rec(w).place!;
    expect(second.s0).toBeGreaterThanOrEqual(first.s1);
    expect(rec(w).state).toBe('ordered');
    // a queue: the driver crawls behind standing traffic and the clock stands still
    const jam = [0, 1, 2, 3].map((l) => { const o = npc(w.a.sim, w.seg, w.B.s + 60, l, 'long', 0); o.vDes = 0; o.state = 'broken'; return o; });
    put(w.bob.driver, w.seg, w.B.s, 1, 2, 1);
    w.net.run(1.5);
    expect(rec(w)).toMatchObject({ state: 'ordered', waiting: true, why: 'held up in a queue' });
    const left = rec(w).leftMs;
    w.net.run(60);
    expect(rec(w)).toMatchObject({ state: 'ordered', waiting: true });
    expect(rec(w).leftMs).toBe(left);
    expect(w.cb.stop).toMatchObject({ wait: 'held up in a queue' });
    expect(stopLine(w.cb.stop!)).toMatch(/waiting: held up in a queue$/);
    // the queue clears: the clock runs again and the driver stops
    for (const o of jam) o.dead = true;
    w.net.run(0.5);
    put(w.bob.driver, w.seg, w.B.s, 1, 150, 3);
    put(w.ada.driver, w.seg, w.B.s - 250, 1, 150, 3);
    w.net.run(0.5);
    expect(rec(w).waiting).toBe(false);
    expect(runUntil(w, 90, () => rec(w).state !== 'ordered' && rec(w).state !== 'complying', () => { tail(w, w.B)(); pullOver(w); })).toBe(true);
    expect(rec(w).state).toBe('stopped');
  }, 180_000);

  it('with no safe place in reach waits for one, however long', () => {
    const w = world();
    cruising(w);
    // every shoulder for miles is taken away
    for (const seg of w.a.sim.net.segs) seg.shoulder = false;
    for (const lb of w.a.sim.net.laybys) for (const sl of lb.aux.slots!) sl.occ = sl.occ ?? {};
    expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'nearest' })).toBe(true);
    w.net.run(40, 1 / 30, tail(w, w.B));
    expect(rec(w)).toMatchObject({ state: 'ordered', place: null, waiting: true, why: 'no safe place to stop yet' });
    expect(stopLine(w.cb.stop!)).toBe('Pull over at the next safe place · waiting: no safe place to stop yet');
    // the shoulder comes back: a place and a clock
    for (const seg of w.a.sim.net.segs) if (seg.kind === 'motorway') seg.shoulder = true;
    w.net.run(1, 1 / 30, tail(w, w.B));
    expect(rec(w).place).toMatchObject({ kind: 'shoulder' });
    expect(rec(w).waiting).toBe(false);
    expect(rec(w).leftMs).toBeGreaterThan(10_000);
  }, 120_000);

  it('follows the patrol car and stops behind it; one who goes their own way has refused', () => {
    const w = world();
    cruising(w);
    expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'follow' })).toBe(true);
    expect(stopLine(w.cb.stop!)).toBe('Follow the patrol car and stop behind it');
    put(w.ada.driver, w.seg, w.B.s + 300, 2, 200, 3);
    w.net.run(12);
    expect(rec(w).state).toBe('ordered'); // following for as long as it takes
    put(w.bob.driver, w.seg, w.A.s - 400, 1, 200, 3);
    w.net.run(20);
    expect(rec(w).state).toBe('ordered');
    // the officer stops on the shoulder; the driver pulls in behind
    put(w.ada.driver, w.seg, w.A.s, w.seg.lanes, 0, 0); w.ada.driver.st.braking = true; w.A.emergency = true;
    put(w.bob.driver, w.seg, w.A.s - 400, w.seg.lanes - 1, 120, 2);
    expect(runUntil(w, 60, () => rec(w).state === 'stopped', () => pullOver(w))).toBe(true);
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);

    // another driver is told to follow and turns away from the patrol car instead
    const x = world();
    cruising(x);
    expect(send(x, x.ca, { k: 'stop', ship: x.B.id, dir: 'follow' })).toBe(true);
    put(x.ada.driver, x.seg, x.B.s + 300, 2, 200, 3);
    x.net.run(5);
    put(x.bob.driver, x.seg, x.A.s + 2000, 1, 250, 5); // far ahead and away
    expect(runUntil(x, 60, () => rec(x).state !== 'ordered')).toBe(true);
    expect(rec(x)).toMatchObject({ state: 'refused', why: 'did not follow the patrol car' });
  }, 240_000);

  it('who drives off after stopping has refused', () => {
    const w = world();
    cruising(w);
    expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'nearest' })).toBe(true);
    expect(runUntil(w, 60, () => rec(w).state === 'stopped', () => { tail(w, w.B)(); pullOver(w); })).toBe(true);
    put(w.bob.driver, w.seg, w.B.s, 1, 200, 4);
    expect(runUntil(w, 20, () => rec(w).state !== 'stopped')).toBe(true);
    expect(rec(w)).toMatchObject({ state: 'refused', why: 'drove off' });
  }, 120_000);
});

describe('ending, leaving and coming back', () => {
  it('a cancelled order frees the driver at once and clears the guidance', () => {
    const w = world();
    const t = target(w, { personality: 'nervous' });
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(false);
    expect(refusal(w.ca)).toMatch(/no vehicle stopped/);
    expect(send(w, w.ca, { k: 'stop', ship: t.id, dir: 'nearest' })).toBe(true);
    expect(runUntil(w, 10, () => rec(w).state === 'complying', tail(w, t))).toBe(true);
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
    expect(rec(w)).toMatchObject({ state: 'cancelled', why: 'cancelled by the officer' });
    expect(w.a.sim.traffic.durableOf(t)).toBeNull();
    w.net.run(STOP.shownS + 1);
    expect(w.ca.stop).toBeNull();
    expect(runUntil(w, 30, () => t.state === 'drive' && t.lane < w.seg.lanes && t.v > 100)).toBe(true);
    // and the same vehicle can be stopped again: a new record, the old one kept
    put(w.ada.driver, w.seg, t.s - 250, 1, 200, 4);
    w.net.run(0.3);
    expect(send(w, w.ca, { k: 'stop', ship: t.id, dir: 'nearest' })).toBe(true);
    expect(w.a.stops.records().map((r) => [r.id, r.state])).toEqual([[2, 'ordered'], [1, 'cancelled']]);
  }, 120_000);

  it('a driver who disconnects has the stop kept through the grace period and gets it back; leaving for good is not a refusal', () => {
    const w = world({ graceSeconds: 30 });
    cruising(w);
    expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'nearest' })).toBe(true);
    w.net.run(2, 1 / 30, tail(w, w.B));
    const left = rec(w).leftMs;
    w.net.disconnect('b1');
    w.net.run(20);
    expect(rec(w)).toMatchObject({ id: 1, state: 'ordered', waiting: true, why: 'the driver is away' });
    expect(rec(w).leftMs).toBe(left);
    expect(w.ca.stop).toMatchObject({ state: 'ordered', wait: 'the driver is away' });
    // back within the grace period: the same stop, the clock where it was
    const cb = w.net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
    w.net.run(1);
    expect(cb.stop).toMatchObject({ id: 1, role: 'driver', state: 'ordered' });
    expect(cb.driver.veh.goShoulder).toBe(true);
    expect(rec(w).leftMs).toBeGreaterThan(left - 1500);
    // gone for good: over, and neither obeyed, refused nor escaped
    w.net.disconnect('b1');
    w.net.run(35);
    expect(rec(w)).toMatchObject({ id: 1, state: 'cancelled', why: 'the driver left' });
    expect(w.a.stops.openFor('a1')).toBeNull();
  }, 120_000);

  it('an officer who disconnects keeps the stop through the grace period; gone for good, the driver is free', () => {
    const w = world({ graceSeconds: 30 });
    const t = target(w, { personality: 'nervous' });
    expect(send(w, w.ca, { k: 'stop', ship: t.id, dir: 'nearest' })).toBe(true);
    expect(runUntil(w, 60, () => rec(w).state === 'stopped', tail(w, t))).toBe(true);
    w.net.disconnect('a1');
    w.net.run(10);
    expect(rec(w)).toMatchObject({ id: 1, state: 'stopped' });
    expect(t.v).toBeLessThan(STOP.rest);
    const ca = w.net.connect('a1', 'ada', { station: 'kestrel', rttMs: 60 });
    w.net.run(1);
    expect(ca.stop).toMatchObject({ id: 1, role: 'officer', state: 'stopped', ship: t.id });
    w.net.disconnect('a1');
    w.net.run(35);
    expect(rec(w)).toMatchObject({ id: 1, state: 'cancelled', why: 'the officer left' });
    expect(w.a.sim.traffic.durableOf(t)).toBeNull();
    expect(runUntil(w, 40, () => t.dead || (t.lane < w.seg.lanes && t.v > 100))).toBe(true);
  }, 120_000);

  it('nobody is held for ever: a stop the officer leaves alone for three minutes releases the driver', () => {
    const w = world();
    cruising(w);
    expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'nearest' })).toBe(true);
    expect(runUntil(w, 60, () => rec(w).state === 'stopped', () => { tail(w, w.B)(); pullOver(w); })).toBe(true);
    // the officer drives away
    put(w.ada.driver, w.seg, w.B.s + 6000, 1, 0, 0); w.ada.driver.st.braking = true;
    w.net.run(STOP.absentS - 20);
    expect(rec(w).state).toBe('stopped');
    w.net.run(25);
    expect(rec(w)).toMatchObject({ state: 'released', why: 'the officer did not come' });
    expect(w.cb.stop).toMatchObject({ state: 'released' });
    expect(rec(w).heldMs).toBeGreaterThan(STOP.absentS * 1000);
  }, 240_000);

  it('a restart keeps a human driver’s stop, waiting, and ends an AI ship’s', () => {
    const w = world();
    cruising(w);
    const pinned = w.a.intel.lookup('a1', w.A, w.B.id);
    expect(pinned).toBeTruthy();
    expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'nearest' })).toBe(true);
    expect(rec(w).evidence.lookups.length).toBe(1);
    expect(rec(w).plate).toMatch(/^[A-Z]{2}\d{3}[A-Z]$/);
    expect(runUntil(w, 60, () => rec(w).state === 'stopped', () => { tail(w, w.B)(); pullOver(w); })).toBe(true);
    const cp = JSON.parse(JSON.stringify(w.a.checkpoint())), was = JSON.parse(JSON.stringify(rec(w)));
    const b = new Authority({ ...OPTS, crimeEntropy: seeded(7), intelEntropy: seeded(8) });
    b.restore(cp);
    expect(b.stops.records()[0]).toMatchObject({ ...was, waiting: true, why: 'the server restarted' });

    // an AI ship's stop: the ship is gone with the old traffic, so the stop is over and its driver let go
    const x = world();
    const t = target(x, { personality: 'nervous', guilty: true, hidden: { label: 'Blank permits ×1', qty: 1 }, value: 100 });
    expect(send(x, x.ca, { k: 'stop', ship: t.id, dir: 'nearest' })).toBe(true);
    const key = rec(x).target.kind === 'ai' ? rec(x).target.key : null;
    expect(key).toBeTruthy();
    const cp2 = JSON.parse(JSON.stringify(x.a.checkpoint()));
    expect(cp2.systems.crime.known.length).toBe(1);
    const c = new Authority({ ...OPTS, crimeEntropy: seeded(9), intelEntropy: seeded(10) });
    c.restore(cp2);
    expect(c.stops.records()[0]).toMatchObject({ id: 1, state: 'cancelled', why: 'the vehicle is gone' });
    expect(c.crime.checkpoint().known).toEqual([]);
    // and the same when everybody leaves and somebody comes back
    x.net.disconnect('a1'); x.net.disconnect('b1');
    x.a.quietStep(60_000);
    x.a.wake();
    expect(rec(x)).toMatchObject({ state: 'cancelled' });
    expect(x.a.crime.checkpoint().known).toEqual([]);
    // an older save has no stops
    delete cp.systems.stops;
    const d = new Authority({ ...OPTS });
    expect(() => d.restore(cp)).not.toThrow();
    expect(d.stops.records()).toEqual([]);
  }, 180_000);
});

describe('review corrections', () => {
  it('a driver slowed by traffic, or stopped by a crash, is not refused when the clock would have run out', () => {
    const w = world();
    cruising(w);
    // slow traffic in every lane just ahead: the place is further off than the clock allows at that pace
    const slow = [0, 1, 2].map((l) => { const o = npc(w.a.sim, w.seg, w.B.s + 150, l, 'long', 20); o.vDes = 20; return o; });
    expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'nearest' })).toBe(true);
    const allowed = rec(w).leftMs / 1000;
    w.net.run(allowed + 8, 1 / 30, () => { tail(w, w.B)(); w.bob.driver.st.speedSet = 2; });
    expect(slow.every((o) => !o.dead)).toBe(true);
    expect(rec(w).state).toBe('ordered');
    expect(w.cb.stop).toMatchObject({ wait: 'slowed by traffic' });
    // the shoulder is beside them all the same: they pull onto it and have stopped
    expect(runUntil(w, 30, () => rec(w).state === 'stopped', () => pullOver(w))).toBe(true);

    const x = world();
    cruising(x);
    expect(send(x, x.ca, { k: 'stop', ship: x.B.id, dir: 'nearest' })).toBe(true);
    x.net.run(60, 1 / 30, () => { x.B.state = 'crashed'; x.B.v = 0; put(x.ada.driver, x.seg, x.B.s - 200, 1, 0, 0); });
    expect(rec(x)).toMatchObject({ state: 'ordered', waiting: true });
  }, 240_000);

  it('Follow Me: an officer who never gets in front cannot cause a refusal', () => {
    const w = world();
    cruising(w);
    expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'follow' })).toBe(true);
    // the officer just brakes; the driver carries on, then slows to a crawl
    w.ada.driver.st.braking = true; w.ada.driver.st.speedSet = 0;
    w.net.run(20);
    w.bob.driver.st.speedSet = 1;
    w.net.run(60);
    expect(rec(w)).toMatchObject({ state: 'ordered', led: null });
  }, 120_000);

  it('a stop ends when its officer goes off duty', () => {
    const w = world();
    cruising(w);
    expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'nearest' })).toBe(true);
    expect(runUntil(w, 60, () => rec(w).state === 'stopped', () => { tail(w, w.B)(); pullOver(w); })).toBe(true);
    w.ada.driver.endDuty();
    w.net.run(0.5);
    expect(rec(w)).toMatchObject({ state: 'released', why: 'the officer went off duty' });
    expect(w.cb.stop).toMatchObject({ state: 'released' });
    expect(w.a.stops.openFor('b1')).toBeNull();
  }, 120_000);

  it('a driver who runs along the shoulder past the stopping place has refused', () => {
    const w = world();
    cruising(w);
    expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'nearest' })).toBe(true);
    const place = rec(w).place!;
    expect(runUntil(w, 60, () => rec(w).state !== 'ordered' && rec(w).state !== 'complying', () => {
      tail(w, w.B)();
      if (w.B.lane < w.seg.lanes && w.B.pend === null) w.bob.driver.laneChange(1);
    })).toBe(true);
    expect(rec(w)).toMatchObject({ state: 'refused', why: 'drove past the stopping place' });
    expect(w.B.s).toBeLessThan(place.s1 + 300);
  }, 120_000);

  it('two officers leading AI ships: both ships are steered after their own patrol car', () => {
    const w = world({ two: true });
    const t1 = target(w, { personality: 'nervous' }, w.A.s + 250, 1), t2 = target(w, { personality: 'nervous' }, w.cy!.driver.veh.s + 250, 2);
    expect(w.a.stops.order('a1', t1.id, 'follow')).toBeNull();
    expect(w.a.stops.order('c1', t2.id, 'follow')).toBeNull();
    w.net.run(5);
    put(w.ada.driver, w.seg, t1.s + 300, 1, 200, 3); put(w.cy!.driver, w.seg, t2.s + 300, 2, 200, 3);
    let n1 = 0, n2 = 0;
    w.net.run(10, 1 / 30, () => { if (t1.target) { n1++; t1.target = null; } if (t2.target) { n2++; t2.target = null; } });
    expect(n1).toBeGreaterThan(5); expect(n2).toBeGreaterThan(5);
  }, 120_000);

  it('a ship that refused cannot be ordered afresh while it is warned (#69); once that is called off it can, and stays engaged through the second stop', () => {
    const w = world();
    const t = target(w, { personality: 'reckless', nerve: 0.2, guilty: true, hidden: { label: 'Blank permits ×3', qty: 3 }, value: 2500 });
    expect(send(w, w.ca, { k: 'stop', ship: t.id, dir: 'nearest' })).toBe(true);
    expect(runUntil(w, 12, () => rec(w).state === 'refused', tail(w, t))).toBe(true);
    // it thinks better of it
    Object.assign(w.a.crime.identityOf(t)!, { personality: 'nervous', guilty: false, hidden: null, value: 0 });
    w.net.run(3.2, 1 / 30, tail(w, t));
    expect(send(w, w.ca, { k: 'stop', ship: t.id, dir: 'nearest' })).toBe(false);
    expect(refusal(w.ca)).toMatch(/refused already/);
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
    w.net.run(3.2, 1 / 30, tail(w, t));
    expect(send(w, w.ca, { k: 'stop', ship: t.id, dir: 'nearest' })).toBe(true);
    const second = w.a.stops.openFor('a1')!;
    // the clock an officer is shown for an AI driver counts down
    const l0 = w.ca.stop!.leftS;
    w.net.run(4, 1 / 30, tail(w, t));
    expect(w.ca.stop!.leftS).toBeLessThan(l0 - 2);
    expect(runUntil(w, 60, () => second.state === 'stopped', tail(w, t))).toBe(true);
    put(w.ada.driver, w.seg, t.s - 200, w.seg.lanes - 1, 0, 0); w.ada.driver.st.braking = true;
    w.net.run(STOP.absentS + 5);
    expect(second.state).toBe('stopped');
    expect(w.a.crime.identityOf(t)!.known).toBe(true);
    expect(w.a.sim.traffic.durableOf(t)).toBe('case');
  }, 240_000);

  it('an order for an offered place means the place that was shown, not whatever stands at that position by then', () => {
    const w = world();
    const t = target(w, { personality: 'experienced' });
    const shown = w.a.stops.options('a1', t.id);
    expect(shown.length).toBeGreaterThanOrEqual(2);
    // the ship drives on past the first place: the list an officer would be offered now begins further on
    w.net.run(12, 1 / 30, tail(w, t));
    const now = w.a.stops.places(t);
    expect(now[0].s0).toBeGreaterThan(shown[0].s0);
    // tapping the second place shown is an order for that place
    expect(w.a.stops.order('a1', t.id, 'place', 1)).toBeNull();
    expect(rec(w).place).toMatchObject({ seg: shown[1].seg, s0: shown[1].s0 });
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
    // the first place shown is behind the ship by now: it cannot be ordered, and nothing else is ordered in its stead
    w.net.run(4, 1 / 30, tail(w, t));
    const again = w.a.stops.options('a1', t.id);
    put(w.ada.driver, w.seg, again[0].s0 + 100, 1, 200, 4); w.ada.driver.veh.beacons = true;
    // (the ship is moved past the place it was offered)
    t.s = again[0].s0 + 400;
    w.net.run(0.3);
    expect(w.a.stops.order('a1', t.id, 'place', 0)).toMatch(/cannot be used any more/);
    expect(w.a.stops.openFor('a1')).toBeNull();
    // a place offered for one ship is not an order for another
    const u = target(w, {}, w.A.s + 200, 2);
    expect(w.a.stops.options('a1', t.id).length).toBeGreaterThan(0);
    expect(w.a.stops.order('a1', u.id, 'place', 0)).toMatch(/ask for the stopping places again/);
  }, 120_000);

  it('the first place offered can still be ordered three seconds after the list was sent, at any speed', () => {
    for (const speed of [120, 200, 300]) {
      const w = world();
      const t = target(w, { personality: 'experienced' });
      t.v = speed; t.vDes = speed;
      put(w.ada.driver, w.seg, t.s - 250, 1, speed, speed > 250 ? 5 : speed > 150 ? 3 : 2); w.ada.driver.veh.beacons = true;
      w.net.run(1, 1 / 30, tail(w, t));
      w.ca.driver.events.length = 0;
      w.ca.control({ k: 'stopPlaces', ship: t.id });
      w.net.run(0.4, 1 / 30, tail(w, t));
      const ev = w.ca.driver.events.find((e) => (e as { kind: string }).kind === 'stopPlaces') as unknown as { places: { kind: string; dist: number }[] };
      expect(ev.places.length, `speed ${speed}`).toBeGreaterThan(0);
      w.net.run(3, 1 / 30, tail(w, t));
      expect(send(w, w.ca, { k: 'stop', ship: t.id, dir: 'place', place: 0 }), `speed ${speed}: ${refusal(w.ca)}`).toBe(true);
      expect(rec(w)).toMatchObject({ dir: 'place', state: 'ordered' });
      // the nearest safe place may still be as close as the braking room allows
      expect(w.a.stops.places(t)[0].s0).toBeLessThanOrEqual(rec(w).place!.s0);
    }
  }, 180_000);

  it('Follow Me: a driver who stops close behind the parked patrol car is stopped, at any gap', () => {
    for (const gap of [40, 120, 320]) {
      const w = world();
      cruising(w);
      expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'follow' })).toBe(true);
      // the officer gets in front, leads for a moment and stops on the shoulder
      put(w.ada.driver, w.seg, w.B.s + 300, 2, 200, 3);
      w.net.run(2);
      put(w.ada.driver, w.seg, w.A.s + 600, w.seg.lanes, 0, 0); w.ada.driver.st.braking = true; w.A.emergency = true;
      // the driver comes to rest on the shoulder with their nose `gap` behind the patrol car's tail
      put(w.bob.driver, w.seg, w.A.s - w.A.totLen - gap, w.seg.lanes, 0, 0); w.bob.driver.st.braking = true;
      w.net.run(1.5);
      expect(rec(w).state, `gap ${gap}`).toBe('stopped');
      expect(w.cb.stop, `gap ${gap}`).toMatchObject({ state: 'stopped' });
      expect(stopLine(w.ca.stop!)).toBe('Vehicle stopped');
      // and they stay stopped there until released
      w.net.run(20);
      expect(rec(w).state, `gap ${gap}`).toBe('stopped');
      expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
      expect(rec(w).state).toBe('released');
    }
  }, 180_000);

  it('the patrol car parked close does not stop a driver counting as stopped, nor spoil the place, in the other directions', () => {
    for (const dir of ['nearest', 'place'] as const) {
      for (const where of ['in the place, officer just ahead', 'in the place, officer just behind', 'short of the place, officer just ahead'] as const) {
        const w = world();
        cruising(w);
        const shown = w.a.stops.options('a1', w.B.id);
        expect(send(w, w.ca, dir === 'place' ? { k: 'stop', ship: w.B.id, dir, place: 0 } : { k: 'stop', ship: w.B.id, dir })).toBe(true);
        const place = rec(w).place!;
        expect(place.kind).toBe('shoulder');
        if (dir === 'place') expect(place.s0).toBe(shown[0].s0);
        // the officer parks on the shoulder, in the stopping place or right by where the driver will stand
        const at = where.startsWith('short') ? place.s0 - 180 : place.s0 + 250;
        const officerS = where.endsWith('ahead') ? at + 90 : at - w.B.totLen - 60;
        put(w.ada.driver, w.seg, officerS, w.seg.lanes, 0, 0); w.ada.driver.st.braking = true; w.A.emergency = true;
        w.net.run(1);
        // the place is still the place: a patrol car standing in it has not made it unusable
        expect(rec(w).place, `${dir}, ${where}`).toMatchObject({ s0: place.s0 });
        put(w.bob.driver, w.seg, at, w.seg.lanes, 0, 0); w.bob.driver.st.braking = true;
        w.net.run(1.5);
        expect(rec(w).state, `${dir}, ${where}`).toBe('stopped');
      }
    }
    // a broken-down police car on the shoulder is in the way like any other ship
    const w = world();
    cruising(w);
    expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'nearest' })).toBe(true);
    const first = rec(w).place!;
    const wreck = npc(w.a.sim, w.seg, first.s0 + 200, w.seg.lanes, 'police', 0);
    wreck.state = 'broken'; wreck.v = 0; wreck.vDes = 0;
    w.net.run(0.5);
    expect(rec(w).place!.s0).toBeGreaterThanOrEqual(first.s1);
  }, 240_000);

  it('cancelled orders cannot push a refusal out of the records', () => {
    const w = world();
    const kept = STOP.closedKept;
    (STOP as { closedKept: number }).closedKept = 3;
    try {
      const bad = target(w, { personality: 'reckless', nerve: 0.2, guilty: true, hidden: { label: 'Blank permits ×3', qty: 3 }, value: 2500 });
      expect(send(w, w.ca, { k: 'stop', ship: bad.id, dir: 'nearest' })).toBe(true);
      expect(runUntil(w, 12, () => rec(w).state === 'refused', tail(w, bad))).toBe(true);
      const t = target(w, {}, w.A.s + 300, 2);
      for (let i = 0; i < 6; i++) {
        w.net.run(3.2, 1 / 30, tail(w, t));
        expect(w.a.stops.order('a1', t.id, 'nearest')).toBeNull();
        expect(w.a.stops.end('a1')).toBeNull();
        expect(w.a.stops.order('a1', t.id, 'nearest')).toMatch(/wait a moment/);
      }
      const all = w.a.stops.records();
      expect(all.filter((r) => r.state === 'cancelled').length).toBe(3);
      expect(all.find((r) => r.id === 1)).toMatchObject({ state: 'refused' });
    } finally { (STOP as { closedKept: number }).closedKept = kept; }
  }, 120_000);
});

describe('AI police and human drivers', () => {
  it('a speeding driver is not pulled over by a passing AI police ship in multiplayer', () => {
    const w = world();
    put(w.bob.driver, w.seg, 12000, 1, 330, 5);
    const cop = npc(w.a.sim, w.seg, 12200, 2, 'police', 250);
    w.net.run(8);
    expect(cop.dead).toBe(false);
    expect(w.bob.driver.pstate).toBe('drive');
    expect(w.bob.driver.st.fines).toBe(0);
  }, 60_000);
});
