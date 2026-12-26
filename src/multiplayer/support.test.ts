/**
 * Pursuit support (#70) on the authority with real connections: what an officer may ask for and why not, a roadblock
 * from request to removal, the immobiliser, AI units by wanted level, and everything gone with the pursuit and on a
 * restart.
 */
import { describe, expect, it } from 'vitest';
import { emptyRoads, npc, put } from '../sim/patrol-testkit';
import { Rng } from '../sim/rng';
import { PURSUIT, type Pursuit } from '../pursuit';
import { SUPPORT, type Roadblock } from '../support';
import type { Veh } from '../traffic';
import { Authority, type AuthorityOptions } from './authority';
import type { NetClient } from './client';
import { LocalNet } from './link';
import { parseClientMessage } from './protocol';

emptyRoads();

const seeded = (seed: number) => { const r = new Rng(seed); return () => Math.floor(r.next() * 4294967296); };
const OPTS: AuthorityOptions = { seed: 11, roadworks: false, hauliers: 0, patrols: 0, speeders: 0 };

/** an officer (ada) in `car` and a trucker (bob) on a long empty road; cy is a second officer in `car2` */
function world(o: { car?: string; car2?: string; patrols?: number } = {}) {
  const a = new Authority({ ...OPTS, patrols: o.patrols ?? 0, crimeEntropy: seeded(5), intelEntropy: seeded(6) });
  a.sim.inc.spawnT = 1e9; a.sim.inc.stopT = 1e9;
  const net = new LocalNet(a);
  const ca = net.connect('a1', 'ada', { station: 'kestrel', rttMs: 60 });
  const cb = net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
  const cc = o.car2 ? net.connect('c1', 'cy', { station: 'kestrel', rttMs: 60 }) : null;
  const ada = a.seat('a1')!, bob = a.seat('b1')!, cy = o.car2 ? a.seat('c1')! : null;
  ada.driver.startDuty(o.car ?? 'patrol'); cy?.driver.startDuty(o.car2!);
  const seg = a.sim.net.roads.find((r) => r.name === 'Polar Express')!.f[0];
  put(ada.driver, seg, 1700, 1, 90, 1); ada.driver.veh.beacons = true;
  put(bob.driver, seg, 2000, 1, 90, 1);
  if (cy) { put(cy.driver, seg, 1400, 1, 90, 1); cy.driver.veh.beacons = true; }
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
/** keep a car a steady way behind `v` */
const tail = (w: World, v: Veh, gap = 200) => () => {
  for (const seat of [w.ada, w.cy]) {
    if (!seat) continue;
    const d = seat.driver, g = v.s - d.veh.s - (seat === w.cy ? 150 : 0);
    if (v.seg !== d.veh.seg) continue;
    d.st.speedSet = g > gap + 80 ? 5 : g < gap ? 1 : 3; d.st.braking = g < gap - 120;
  }
};
const P = (w: World) => w.a.pursuits.active()[0] as Pursuit | undefined;
const last = (w: World) => w.a.pursuits.ended()[0];
const rec = (w: World) => w.a.stops.records()[0];
function runUntil(w: World, seconds: number, done: () => boolean, each?: () => void): boolean {
  let ok = false;
  w.net.run(seconds, 1 / 30, () => { each?.(); if (done()) { ok = true; return true; } return undefined; });
  return ok;
}
/** bob is ordered to stop, refuses, and is wanted at `level` */
function wanted(w: World, level = 1) {
  expect(send(w, w.ca, { k: 'stop', ship: w.B.id, dir: 'nearest' })).toBe(true);
  (w.a.stops as unknown as { close(r: unknown, s: string, why: string): void }).close(rec(w), 'refused', 'did not stop in time');
  w.net.run(0.3);
  P(w)!.warnLeftMs = 100;
  w.net.run(0.5, 1 / 30, tail(w, w.B));
  expect(P(w)).toMatchObject({ state: 'wanted' });
  if (level > 1) { P(w)!.offences = level - 1; w.net.run(0.3, 1 / 30, tail(w, w.B)); expect(P(w)!.level).toBe(level); }
}
const help = (c: NetClient) => c.pursuit[0]?.support;
const blocksOn = (a: Authority) => a.sim.net.segs.flatMap((s) => s.blocks.filter((b) => (b.inc as { kind?: string }).kind === 'roadblock'));

describe('asking for support', () => {
  it('parses the control', () => {
    const msg = (a: object) => parseClientMessage(JSON.stringify({ t: 'in', seq: 1, tick: 1, a }));
    expect(msg({ k: 'support', do: 'roadblock', id: 3 })).toMatchObject({ ok: true, msg: { a: { k: 'support', do: 'roadblock', id: 3 } } });
    expect(msg({ k: 'support', do: 'immobilise', id: 1 }).ok).toBe(true);
    expect(msg({ k: 'support', do: 'tank', id: 1 }).ok).toBe(false);
    expect(msg({ k: 'support', do: 'roadblock' }).ok).toBe(false);
    expect(msg({ k: 'support', do: 'roadblock', id: 1, more: 1 }).ok).toBe(false);
  });

  it('a low-level pursuit and no specialist vehicle: both are refused with the reason, and the officer is shown why beforehand', () => {
    const w = world();
    wanted(w);
    w.net.run(1, 1 / 30, tail(w, w.B));
    expect(help(w.ca)).toMatchObject({ units: 0, unitsWanted: 0, roadblock: null, immobiliser: null, can: { roadblock: 'needs the Heavy response vehicle, or wanted level 4', immobilise: 'needs the Interceptor' } });
    // the suspect is shown the same help, without what an officer may ask for
    expect(help(w.cb)).toMatchObject({ units: 0, roadblock: null, immobiliser: null });
    expect(help(w.cb)!.can).toBeUndefined();
    expect(send(w, w.ca, { k: 'support', do: 'roadblock', id: P(w)!.id })).toBe(false);
    expect(refusal(w.ca)).toMatch(/needs the Heavy response vehicle, or wanted level 4/);
    expect(send(w, w.ca, { k: 'support', do: 'immobilise', id: P(w)!.id })).toBe(false);
    expect(refusal(w.ca)).toMatch(/needs the Interceptor/);
    expect(blocksOn(w.a)).toEqual([]);
    expect(w.bob.driver.capV).toBeNull();
    // nobody but an officer on duty may ask, and only for a pursuit that is on
    expect(send(w, w.cb, { k: 'support', do: 'roadblock', id: P(w)!.id })).toBe(false);
    expect(send(w, w.ca, { k: 'support', do: 'roadblock', id: 99 })).toBe(false);
    expect(refusal(w.ca)).toMatch(/no such pursuit/);
    expect(w.a.support.stats).toMatchObject({ roadblocks: 0, immobilised: 0 });
  }, 120_000);

  it('the Interceptor needs level 3 for the immobiliser and to be close; the Heavy response vehicle may block the road at any level', () => {
    const w = world({ car: 'interceptor', car2: 'heavy' });
    wanted(w, 2);
    w.net.run(1, 1 / 30, tail(w, w.B));
    expect(help(w.ca)!.can).toEqual({ roadblock: 'needs the Heavy response vehicle, or wanted level 4', immobilise: 'needs wanted level 3' });
    expect(help(w.cc!)!.can).toEqual({ roadblock: null, immobilise: 'needs the Interceptor' });
    P(w)!.offences = 2;
    put(w.ada.driver, w.seg, w.B.s - 1200, 1, 90, 1);
    w.net.run(1);
    expect(P(w)!.level).toBe(3);
    expect(help(w.ca)!.can!.immobilise).toBe('get closer to the suspect');
    expect(send(w, w.cc!, { k: 'support', do: 'roadblock', id: P(w)!.id })).toBe(true);
  }, 120_000);
});

describe('a roadblock', () => {
  it('goes up ahead of the suspect after its notice, leaves one lane open, is shown to both and to every client’s road, and comes down on time', () => {
    const w = world({ car2: 'patrol' });
    wanted(w, 4);
    const id = P(w)!.id, at = w.B.s, ahead = w.a.support.ahead(w.B);
    expect(ahead).toBeGreaterThanOrEqual(SUPPORT.blockAhead);
    w.cb.driver.events.length = 0;
    expect(send(w, w.ca, { k: 'support', do: 'roadblock', id })).toBe(true);
    const b = w.a.support.roadblockOf(id) as Roadblock;
    expect(b).toMatchObject({ up: false });
    expect(b.seg).toBe(w.seg);
    // every lane but one, against one edge
    expect(b.lanes).toHaveLength(2);
    expect(b.open).toHaveLength(1);
    expect([...b.lanes, ...b.open].sort()).toEqual([0, 1, 2]);
    expect(b.s0 - at).toBeGreaterThanOrEqual(ahead);
    expect(b.s0 - at).toBeLessThan(ahead + SUPPORT.blockTries * SUPPORT.blockStep + 200);
    // both are told what is coming and how long it lasts; nothing is on the road yet
    expect(toasts(w.cb).some((m) => /Police roadblock ahead on Polar Express in 15 s: one lane stays open/.test(m))).toBe(true);
    expect(help(w.cb)).toMatchObject({ roadblock: { road: 'Polar Express', leftS: SUPPORT.blockS } });
    expect(help(w.cb)!.roadblock!.inS).toBeGreaterThan(SUPPORT.blockInS - 2);
    expect(help(w.ca)).toMatchObject({ roadblock: { road: 'Polar Express' }, can: { roadblock: 'a roadblock is on its way for this pursuit' } });
    expect(blocksOn(w.a)).toEqual([]);
    expect(w.cb.roadblocks).toEqual([]);
    // one for a pursuit, whoever asks; and none anywhere for a while
    expect(send(w, w.cc!, { k: 'support', do: 'roadblock', id })).toBe(false);
    expect(refusal(w.cc!)).toMatch(/a roadblock is on its way for this pursuit/);
    // (the suspect waits short of it, with the officer beside, so it is still ahead when it goes up)
    put(w.bob.driver, w.seg, at, 0, 0, 0); w.bob.driver.st.braking = true;
    put(w.ada.driver, w.seg, at - 200, 1, 0, 0); w.ada.driver.st.braking = true;
    P(w)!.standMs = -1e9;
    w.net.run(SUPPORT.blockInS + 1);
    expect(blocksOn(w.a).map((k) => k.lane).sort()).toEqual(b.lanes);
    expect(blocksOn(w.a).every((k) => k.s0 === b.s0 && k.s1 === b.s0 + SUPPORT.blockLen)).toBe(true);
    expect(help(w.ca)).toMatchObject({ roadblock: { inS: 0 }, can: { roadblock: 'a roadblock is up for this pursuit' } });
    // every client has it on its own road, the suspect's and a bystander officer's alike
    for (const c of [w.ca, w.cb, w.cc!]) {
      expect(c.roadblocks).toMatchObject([{ kind: 'roadblock', s0: Math.round(b.s0), lanes: b.lanes, open: b.open }]);
      expect(c.sim.net.segs.flatMap((s) => s.blocks).filter((k) => (k.inc as { kind?: string }).kind === 'roadblock')).toHaveLength(2);
    }
    // a client that joins or comes back now is sent it in full
    w.net.disconnect('c1');
    w.net.run(1);
    const cc2 = w.net.connect('c1', 'cy', { station: 'kestrel', rttMs: 60 });
    w.net.run(1);
    expect(cc2.roadblocks).toMatchObject([{ kind: 'roadblock', s0: Math.round(b.s0), lanes: b.lanes }]);
    // and it is a closure like any other to the road's own listing: one lane open
    expect(w.a.sim.net.closures().find((c) => c.closed.length === 2)).toMatchObject({ open: b.open, lanes: 3 });
    P(w)!.standMs = -1e9;
    w.net.run(SUPPORT.blockS - 5);
    expect(blocksOn(w.a)).toHaveLength(2);
    P(w)!.standMs = -1e9;
    w.net.run(7);
    expect(blocksOn(w.a)).toEqual([]);
    expect(w.a.support.roadblockOf(id)).toBeNull();
    expect(help(w.ca)!.roadblock).toBeNull();
    for (const c of [w.ca, w.cb, cc2]) expect(c.roadblocks).toEqual([]);
    // no second one at once, for this pursuit or any: the crew is not free yet
    expect(help(w.ca)!.can!.roadblock).toMatch(/no roadblock crew is free for \d+ s/);
    P(w)!.standMs = -1e9;
    w.net.run(SUPPORT.blockAgainS - SUPPORT.blockInS - SUPPORT.blockS);
    expect(help(w.ca)!.can!.roadblock).toBeNull();
  }, 240_000);

  it('stands before a suspect going flat out gets there', () => {
    const w = world();
    wanted(w, 4);
    const id = P(w)!.id;
    w.bob.driver.st.braking = false; w.bob.driver.st.speedSet = 5;
    runUntil(w, 40, () => w.B.v > 320, tail(w, w.B));
    expect(w.B.v).toBeGreaterThan(300);
    const at = w.B.s, v = w.B.v;
    expect(send(w, w.ca, { k: 'support', do: 'roadblock', id })).toBe(true);
    const b = w.a.support.roadblockOf(id)!;
    // further off than the notice at this speed, where 3000 would have put it behind them
    expect(v * SUPPORT.blockInS).toBeGreaterThan(SUPPORT.blockAhead);
    expect(b.s0 - at).toBeGreaterThan(v * (SUPPORT.blockInS + SUPPORT.blockSpareS) - 50);
    expect(b.seg).toBe(w.B.seg);
    expect(runUntil(w, SUPPORT.blockInS + 2, () => b.up, tail(w, w.B))).toBe(true);
    expect(w.B.seg).toBe(b.seg);
    expect(w.B.s).toBeLessThan(b.s0);
    expect(w.B.v).toBeGreaterThan(300);
  }, 120_000);

  it('gives way to an accident beside it: it is called off before it goes up, taken down at once when it stands, and both are told', () => {
    for (const when of ['notice', 'standing'] as const) {
      const w = world();
      wanted(w, 4);
      const id = P(w)!.id;
      expect(send(w, w.ca, { k: 'support', do: 'roadblock', id })).toBe(true);
      const b = w.a.support.roadblockOf(id)!;
      put(w.ada.driver, w.seg, 30000, 1, 0, 0); w.ada.driver.st.braking = true;
      put(w.bob.driver, w.seg, w.B.s, 1, 0, 0); w.bob.driver.st.braking = true;
      if (when === 'standing') { w.net.run(SUPPORT.blockInS + 1); expect(blocksOn(w.a)).toHaveLength(2); expect(w.a.sim.net.closures()).toMatchObject([{ kind: 'incident', incident: 'roadblock', status: b.sign, closed: b.lanes, open: b.open }]); }
      // a crash in the lane left open
      w.ca.driver.events.length = 0; w.cb.driver.events.length = 0;
      // (as a collision makes one: wherever it happens, with no regard for what stands near)
      const wreck = npc(w.a.sim, b.seg, b.s0 + 100, b.open[0], 'rig', 0), scene = w.a.sim.inc as unknown as { create(k: string, seg: unknown, cas: Veh[], withPlayer: boolean): unknown; crash(v: Veh): void };
      scene.create('accident', b.seg, [wreck], false); scene.crash(wreck);
      w.net.run(1);
      expect(w.a.support.roadblockOf(id)).toBeNull();
      expect(blocksOn(w.a)).toEqual([]);
      expect(w.a.support.stats.blocksCleared).toBe(1);
      const said = when === 'standing' ? /roadblock on Polar Express is taken down: the road is needed for an incident/ : /roadblock on Polar Express is called off: the road is needed for an incident/;
      expect(toasts(w.ca).some((m) => said.test(m))).toBe(true);
      expect(toasts(w.cb).some((m) => said.test(m))).toBe(true);
      expect(help(w.ca)).toMatchObject({ roadblock: null });
      expect(w.cb.roadblocks).toEqual([]);
      // the road keeps the lanes the accident leaves it: not every lane is shut
      // and it does not come back; once the cordon is up the accident has its own lane shut and no other
      w.net.run(SUPPORT.blockInS + 20);
      expect(blocksOn(w.a)).toEqual([]);
      const shut = new Set(b.seg.blocks.map((k) => k.lane));
      expect([...shut]).toEqual([b.open[0]]);
      expect(P(w)).toMatchObject({ state: 'wanted' });
    }
  }, 240_000);

  it('the suspect coming through it is seen there, and has to use the open lane', () => {
    const w = world();
    wanted(w, 4);
    const id = P(w)!.id;
    expect(send(w, w.ca, { k: 'support', do: 'roadblock', id })).toBe(true);
    const b = w.a.support.roadblockOf(id)!;
    // the officer drops out of sight; the suspect waits, then drives at the closed lanes
    put(w.ada.driver, w.seg, 30000, 1, 0, 0); w.ada.driver.st.braking = true;
    const shut = b.lanes.includes(1) ? 1 : b.lanes[0], step = Math.sign(b.open[0] - shut);
    // (where they were last seen, so they stay inside the search circle all the way)
    put(w.bob.driver, w.seg, w.B.s, shut, 0, 0); w.bob.driver.st.braking = true;
    w.net.run(SUPPORT.blockInS + 1);
    w.bob.driver.st.braking = false; w.bob.driver.st.speedSet = 3;
    expect(runUntil(w, 60, () => w.B.v < 1 && w.B.s > b.s0 - 100)).toBe(true);
    // held at the barrier in a closed lane, not through it
    expect(w.B.s).toBeLessThan(b.s0 + 5);
    expect(w.B.lane).toBe(shut);
    expect(P(w)!.seen!.by).toBe('patrol');
    // over to the open lane and through: seen at the roadblock
    w.net.run(20, 1 / 30, () => { if (w.B.lane !== b.open[0] && w.B.pend === null) w.bob.driver.laneChange(step as 1 | -1); return w.B.s > b.s1 + 200; });
    expect(w.B.s).toBeGreaterThan(b.s1);
    const at = b.seg.path.at(b.s0);
    expect(P(w)).toMatchObject({ seen: { by: 'roadblock', x: Math.round(at.x), y: Math.round(at.y) } });
    expect(w.ca.pursuit[0].seen).toMatchObject({ by: 'roadblock' });
  }, 240_000);
});

describe('the immobiliser', () => {
  it('slows the ship to a crawl after its notice, never to a halt in a lane; beside a patrol car it holds until the driver has pulled over, and the stop then stays open', () => {
    const w = world({ car: 'interceptor' });
    wanted(w, 3);
    const id = P(w)!.id;
    w.net.run(4, 1 / 30, () => { tail(w, w.B)(); w.bob.driver.st.speedSet = 3; });
    const v0 = w.B.v;
    expect(v0).toBeGreaterThan(150);
    w.cb.driver.events.length = 0;
    expect(help(w.ca)!.can!.immobilise).toBeNull();
    expect(send(w, w.ca, { k: 'support', do: 'immobilise', id })).toBe(true);
    expect(toasts(w.cb).some((m) => /Engine immobiliser in 3 s: your ship will slow to a crawl for 20 s/.test(m))).toBe(true);
    expect(help(w.cb)).toMatchObject({ immobiliser: { leftS: SUPPORT.immobS } });
    expect(help(w.ca)).toMatchObject({ immobiliser: { leftS: SUPPORT.immobS }, can: { immobilise: 'the immobiliser is in use on this ship' } });
    // the notice: nothing yet
    w.net.run(SUPPORT.immobInS - 1.2, 1 / 30, tail(w, w.B));
    expect(w.bob.driver.capV).toBeNull();
    expect(w.B.v).toBeGreaterThan(v0 - 20);
    // it takes hold: the top speed falls over a few seconds, on the suspect's own screen too
    let least = Infinity, capped = false;
    w.net.run(8, 1 / 30, () => { tail(w, w.B)(); if (w.bob.driver.capV !== null) { capped = true; least = Math.min(least, w.B.v); } if (w.cb.driver.capV !== null) expect(w.cb.driver.capV).toBeGreaterThanOrEqual(SUPPORT.crawl); });
    expect(capped).toBe(true);
    expect(w.bob.driver.capV).toBe(SUPPORT.crawl);
    expect(w.cb.driver.capV).toBe(SUPPORT.crawl);
    expect(w.B.v).toBeLessThan(SUPPORT.crawl + 6);
    // never a dead halt in a running lane
    expect(least).toBeGreaterThan(SUPPORT.crawl - 10);
    expect(w.B.lane).toBe(1);
    // crawling with the patrol car beside: caught. The hold now stays past its 20 s, and the driver is told to pull over;
    // nothing is opened on a ship still moving in a lane
    w.cb.driver.events.length = 0;
    w.net.run(SUPPORT.immobStopS + SUPPORT.immobS, 1 / 30, tail(w, w.B));
    expect(P(w)).toMatchObject({ state: 'wanted', level: 3 });
    expect(toasts(w.cb)).toContain('Engine immobiliser: pull over and stop');
    expect(help(w.cb)).toMatchObject({ immobiliser: { caught: true, leftS: 0 }, cap: SUPPORT.crawl });
    expect(w.bob.driver.capV).toBe(SUPPORT.crawl);
    expect(w.B.v).toBeGreaterThan(SUPPORT.crawl - 10);
    expect(rec(w)).toMatchObject({ state: 'refused' });
    // on to the shoulder: still crawling on the way over, nothing left once across; at rest there, the stop opens
    const n = w.seg.lanes;
    let astride = 0;
    expect(runUntil(w, 40, () => { if (!P(w)) w.bob.driver.st.braking = true; return !P(w); }, () => {
      tail(w, w.B)();
      if (w.B.lane < n && w.B.pend === null) w.bob.driver.laneChange(1);
      if (w.B.lane >= n && Math.abs(w.B.lat - w.seg.laneLat(n)) > 3 && w.bob.driver.capV === 0) astride++;
    })).toBe(true);
    expect(astride).toBe(0);
    expect(w.B.lane).toBe(n);
    expect(w.B.v).toBeLessThanOrEqual(SUPPORT.restV);
    expect(Math.abs(w.B.lat - w.seg.laneLat(n))).toBeLessThan(3);
    expect(last(w)).toMatchObject({ how: 'stopped', charge: 300 });
    expect(last(w).p.level).toBe(3);
    expect(rec(w)).toMatchObject({ id: 1, state: 'stopped', officer: 'a1' });
    // and it stays open: seconds later the driver is still stopped there, not wanted again a level up, and has paid once
    const money = w.bob.driver.st.money;
    w.net.run(8, 1 / 30, tail(w, w.B));
    expect(P(w)).toBeUndefined();
    expect(w.a.pursuits.ended()).toHaveLength(1);
    expect(rec(w)).toMatchObject({ id: 1, state: 'stopped' });
    expect(w.a.stops.records()).toHaveLength(1);
    expect(w.bob.driver.st.money).toBe(money);
    // its hold is gone with the pursuit
    expect(w.bob.driver.capV).toBeNull();
    expect(w.cb.driver.capV).toBeNull();
  }, 240_000);

  it('a caught driver who brakes in the lane instead is not stopped there by it, and one the patrol car leaves is let go', () => {
    const w = world({ car: 'interceptor' });
    wanted(w, 3);
    expect(send(w, w.ca, { k: 'support', do: 'immobilise', id: P(w)!.id })).toBe(true);
    w.net.run(SUPPORT.immobInS + 8 + SUPPORT.immobStopS, 1 / 30, tail(w, w.B));
    expect(help(w.cb)).toMatchObject({ immobiliser: { caught: true } });
    // at rest in a running lane, with a shoulder beside it: the immobiliser opens no stop there
    w.bob.driver.st.braking = true;
    w.net.run(6, 1 / 30, tail(w, w.B));
    expect(w.B.v).toBe(0);
    expect(w.B.lane).toBe(1);
    expect(P(w)).toMatchObject({ state: 'wanted' });
    expect(help(w.cb)).toMatchObject({ immobiliser: { caught: true }, cap: SUPPORT.crawl });
    // the patrol car drives off: after a few seconds the ship is its own again
    put(w.ada.driver, w.seg, w.B.s + 3000, 1, 0, 0); w.ada.driver.st.braking = true;
    w.net.run(SUPPORT.immobLoseS + 1);
    expect(P(w)).toMatchObject({ state: 'wanted' });
    expect(help(w.cb)).toMatchObject({ immobiliser: null });
    expect(w.bob.driver.capV).toBeNull();
  }, 240_000);

  it('a caught driver who just drives on is brought in: after 30 s the ship is steered to the shoulder, stops there, and the stop opens and stays open', () => {
    const w = world({ car: 'interceptor' });
    wanted(w, 3);
    const id = P(w)!.id, n = w.seg.lanes, d = w.bob.driver;
    // (the patrol car keeps behind the rig's tail: alongside it would be in the way of the move across, as any ship is)
    const follow = tail(w, w.B, 290);
    // (a road train: the stop must wait for its trailers too, #126)
    w.B.setTrailers([46, 46]);
    put(d, w.seg, w.B.s, 0, 200, 3);
    w.net.run(1, 1 / 30, follow);
    expect(send(w, w.ca, { k: 'support', do: 'immobilise', id })).toBe(true);
    // the driver keeps their speed set, never brakes and never steers
    expect(runUntil(w, 40, () => w.a.support.caught(id), follow)).toBe(true);
    expect(w.B.lane).toBe(0);
    w.cb.driver.events.length = 0;
    // nothing is done for them before the 30 s are up
    w.net.run(SUPPORT.immobForceS - 2, 1 / 30, follow);
    expect(w.B.lane).toBe(0);
    expect(w.B.v).toBeGreaterThan(SUPPORT.crawl - 10);
    expect(P(w)).toMatchObject({ state: 'wanted' });
    // then: across the lanes a lane at a time, still at the crawl, on to the shoulder, and at rest
    let halted = 0, fastest = 0, cutAstride = 0;
    expect(runUntil(w, 60, () => !P(w), () => { follow(); fastest = Math.max(fastest, w.B.v); if (w.B.lane < n && w.B.v < 1) halted++; if (d.capV === 0 && !w.a.sim.traffic.bodyOff(w.B)) cutAstride++; })).toBe(true);
    // the hold never fell to nothing while a trailer was still in the lane, and the whole rig is off it now
    expect(cutAstride).toBe(0);
    expect(w.a.sim.traffic.bodyOff(w.B)).toBe(true);
    expect(toasts(w.cb)).toContain('Engine immobiliser: your ship is being brought to rest');
    expect(halted).toBe(0);
    expect(fastest).toBeLessThan(SUPPORT.crawl + 6);
    expect(w.B.lane).toBe(n);
    expect(Math.abs(w.B.lat - w.seg.laneLat(n))).toBeLessThan(3);
    // (at rest when the stop opened; a rig not yet quite straight rolls the last of it in on the brake, #126)
    expect(w.B.v).toBeLessThan(10);
    expect(last(w)).toMatchObject({ how: 'stopped' });
    expect(rec(w)).toMatchObject({ state: 'stopped', officer: 'a1' });
    // the engine is cut, on the driver's own screen too: the speed they had set does not carry them out of the stop
    expect(d.st).toMatchObject({ braking: true, speedSet: 0 });
    w.net.run(1, 1 / 30, follow);
    expect(w.cb.driver.st).toMatchObject({ braking: true, speedSet: 0 });
    w.net.run(7, 1 / 30, follow);
    expect(P(w)).toBeUndefined();
    expect(w.a.pursuits.ended()).toHaveLength(1);
    expect(rec(w)).toMatchObject({ state: 'stopped' });
    expect(w.B.v).toBeLessThan(1);
  }, 240_000);

  it('going away waits nothing out: its clock stands still until the driver is back', () => {
    const w = world({ car: 'interceptor' });
    wanted(w, 3);
    const id = P(w)!.id;
    expect(send(w, w.ca, { k: 'support', do: 'immobilise', id })).toBe(true);
    w.net.run(SUPPORT.immobInS + 2, 1 / 30, tail(w, w.B));
    expect(w.bob.driver.capV).not.toBeNull();
    w.net.disconnect('b1');
    w.net.run(SUPPORT.immobS + 4);
    expect(P(w)).toMatchObject({ away: true });
    const cb = w.net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
    w.net.run(1);
    expect(P(w)).toMatchObject({ state: 'wanted', away: false });
    expect(help(cb)!.immobiliser!.leftS).toBeGreaterThan(SUPPORT.immobS - 5);
    expect(w.a.seat('b1')!.driver.capV).not.toBeNull();
  }, 240_000);

  it('with no patrol car beside it wears off; once for a pursuit, and not again anywhere for a while', () => {
    const w = world({ car: 'interceptor', car2: 'interceptor' });
    wanted(w, 3);
    const id = P(w)!.id;
    expect(send(w, w.ca, { k: 'support', do: 'immobilise', id })).toBe(true);
    // both officers fall right back
    put(w.ada.driver, w.seg, 30000, 1, 0, 0); w.ada.driver.st.braking = true;
    put(w.cy!.driver, w.seg, 31000, 1, 0, 0); w.cy!.driver.st.braking = true;
    w.bob.driver.st.speedSet = 3;
    w.net.run(SUPPORT.immobInS + 10);
    expect(w.B.v).toBeLessThan(SUPPORT.crawl + 6);
    expect(P(w)).toMatchObject({ state: 'wanted' });
    w.net.run(SUPPORT.immobS - 8);
    expect(w.bob.driver.capV).toBeNull();
    expect(help(w.cb)!.immobiliser).toBeNull();
    w.net.run(6);
    expect(w.B.v).toBeGreaterThan(150);
    expect(P(w)).toMatchObject({ state: 'wanted' });
    // a second officer cannot use it on the same pursuit
    put(w.cy!.driver, w.seg, w.B.s - 200, 1, 150, 3);
    w.net.run(0.5);
    expect(send(w, w.cc!, { k: 'support', do: 'immobilise', id })).toBe(false);
    expect(refusal(w.cc!)).toMatch(/has been used on this pursuit/);
    // nor on another pursuit until it is ready again: an AI ship that has refused, wanted at level 3
    const ai = npc(w.a.sim, w.seg, w.cy!.driver.veh.s + 150, 2, 'rig', 150);
    expect(send(w, w.cc!, { k: 'stop', ship: ai.id, dir: 'nearest' })).toBe(true);
    (w.a.stops as unknown as { close(r: unknown, s: string, why: string): void }).close(w.a.stops.records().find((r) => r.officer === 'c1'), 'refused', 'ignored the order');
    w.net.run(0.3);
    const q = w.a.pursuits.active().find((p) => p.target.kind === 'ai')! as Pursuit;
    q.warnLeftMs = 100; q.offences = 2;
    w.net.run(1);
    expect(q).toMatchObject({ state: 'wanted', level: 3 });
    expect(send(w, w.cc!, { k: 'support', do: 'immobilise', id: q.id })).toBe(false);
    expect(refusal(w.cc!)).toMatch(/the immobiliser is ready again in \d+ s/);
  }, 240_000);

  it('off the running lanes it leaves nothing: the driver who pulls over stops; an AI suspect gives in at once', () => {
    const w = world({ car: 'interceptor' });
    wanted(w, 3);
    expect(send(w, w.ca, { k: 'support', do: 'immobilise', id: P(w)!.id })).toBe(true);
    w.net.run(SUPPORT.immobInS + 1, 1 / 30, tail(w, w.B));
    let cap0 = false;
    w.net.run(20, 1 / 30, () => {
      tail(w, w.B)();
      const d = w.bob.driver;
      if (d.veh.lane < w.seg.lanes && d.veh.pend === null) d.laneChange(1);
      if (d.veh.lane >= w.seg.lanes && d.capV === 0) cap0 = true;
      return !P(w);
    });
    expect(cap0).toBe(true);
    expect(last(w)).toMatchObject({ how: 'surrendered' });

    const x = world({ car: 'interceptor' });
    const ai = npc(x.a.sim, x.seg, x.A.s + 200, 2, 'rig', 150);
    expect(send(x, x.ca, { k: 'stop', ship: ai.id, dir: 'nearest' })).toBe(true);
    (x.a.stops as unknown as { close(r: unknown, s: string, why: string): void }).close(rec(x), 'refused', 'ignored the order');
    x.net.run(0.3);
    const q = P(x)!;
    q.warnLeftMs = 100; q.offences = 2;
    x.net.run(1, 1 / 30, tail(x, ai));
    expect(send(x, x.ca, { k: 'support', do: 'immobilise', id: q.id })).toBe(true);
    x.net.run(SUPPORT.immobInS + 1, 1 / 30, tail(x, ai));
    expect(P(x)).toBeUndefined();
    expect(last(x)).toMatchObject({ how: 'stopped', charge: 0 });
    expect(rec(x)).toMatchObject({ state: 'complying' });
  }, 240_000);
});

describe('everything ends with the pursuit', () => {
  /** a wanted driver at level 4 with a roadblock up and the immobiliser holding */
  function loaded() {
    const w = world({ car: 'interceptor' });
    wanted(w, 4);
    const id = P(w)!.id;
    expect(send(w, w.ca, { k: 'support', do: 'roadblock', id })).toBe(true);
    put(w.bob.driver, w.seg, w.B.s, 0, 0, 0); w.bob.driver.st.braking = true;
    put(w.ada.driver, w.seg, w.B.s - 600, 1, 0, 0); w.ada.driver.st.braking = true;
    w.net.run(SUPPORT.blockInS + 1);
    put(w.ada.driver, w.seg, w.B.s - 350, 1, 0, 0);
    w.net.run(0.3);
    expect(send(w, w.ca, { k: 'support', do: 'immobilise', id })).toBe(true);
    w.net.run(SUPPORT.immobInS + 0.5);
    expect(blocksOn(w.a)).toHaveLength(2);
    expect(w.bob.driver.capV).not.toBeNull();
    expect(w.cb.roadblocks).toHaveLength(1);
    return w;
  }
  const clean = (w: World) => {
    w.net.run(1);
    expect(blocksOn(w.a)).toEqual([]);
    expect(w.a.sim.net.segs.every((s) => s.blocks.length === 0)).toBe(true);
    expect(w.bob.driver.capV).toBeNull();
    expect(w.cb.driver.capV).toBeNull();
    for (const c of [w.ca, w.cb]) {
      expect(c.roadblocks).toEqual([]);
      expect(c.sim.net.segs.every((s) => s.blocks.length === 0)).toBe(true);
      expect(c.pursuit.every((p) => p.support === undefined)).toBe(true);
    }
    expect(w.a.patrols.states().some((u) => u.task === 'pursuit')).toBe(false);
  };

  it('on surrender', () => {
    const w = loaded();
    expect(send(w, w.cb, { k: 'surrender' })).toBe(true);
    expect(last(w)).toMatchObject({ how: 'surrendered' });
    clean(w);
  }, 120_000);

  it('on being stopped, through to the arrest or release at the stop', () => {
    const w = loaded();
    w.a.pursuits.halt(P(w)!.id);
    expect(last(w)).toMatchObject({ how: 'stopped' });
    clean(w);
    expect(rec(w)).toMatchObject({ state: 'stopped' });
  }, 120_000);

  it('on a successful escape', () => {
    const w = loaded();
    put(w.ada.driver, w.seg, 33000, 1, 0, 0);
    put(w.bob.driver, w.seg, 22000, 1, 0, 0);
    w.net.run(PURSUIT.outS + 2);
    expect(last(w)).toMatchObject({ how: 'escaped' });
    clean(w);
  }, 120_000);

  it('on a restart: the save holds none of it, and the roads come back clear', () => {
    const w = loaded();
    const cp = JSON.parse(JSON.stringify(w.a.checkpoint())) as ReturnType<Authority['checkpoint']>;
    expect(cp.systems.support).toEqual({ v: 1 });
    const b = new Authority({ ...OPTS });
    b.restore(cp, 0, []);
    expect(b.pursuits.active()).toMatchObject([{ state: 'wanted' }]);
    expect(blocksOn(b)).toEqual([]);
    b.connect('a1', { name: 'ada' }); b.connect('b1', { name: 'bob' });
    for (let i = 0; i < 100; i++) b.step();
    expect(blocksOn(b)).toEqual([]);
    expect(b.seat('b1')!.driver.capV).toBeNull();
    expect(b.support.roadblockOf(b.pursuits.active()[0].id)).toBeNull();
  }, 120_000);
});
