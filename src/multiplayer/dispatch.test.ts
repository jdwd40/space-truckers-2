/**
 * Dispatch (#71) on the authority with real connections: the three kinds of call, what an officer does at each and
 * when it counts, taking a scene from the world's police and giving it back, and a whole shift with no crime in it.
 */
import { describe, expect, it } from 'vitest';
import { DISPATCH } from '../dispatch';
import type { Incident } from '../incidents';
import type { Seg } from '../network';
import { emptyRoads, npc, put } from '../sim/patrol-testkit';
import { Rng } from '../sim/rng';
import { callLine, mineLine } from '../sim/dispatch';
import type { Driver } from '../sim/sim';
import type { Veh } from '../traffic';
import { Authority, type AuthorityOptions } from './authority';
import type { NetClient } from './client';
import { LocalNet } from './link';
import { parseClientMessage } from './protocol';

emptyRoads();

const seeded = (seed: number) => { const r = new Rng(seed); return () => Math.floor(r.next() * 4294967296); };
const OPTS: AuthorityOptions = { seed: 11, roadworks: false, hauliers: 0, patrols: 0, speeders: 0 };

/** ada, an officer on a long empty road; bob, a trucker; cy, a second officer when `two` */
function world(o: { two?: boolean; graceSeconds?: number; patrols?: number } = {}) {
  const a = new Authority({ ...OPTS, patrols: o.patrols ?? 0, crimeEntropy: seeded(5), intelEntropy: seeded(6), graceSeconds: o.graceSeconds });
  a.sim.inc.spawnT = 1e9; a.sim.inc.stopT = 1e9;
  const net = new LocalNet(a);
  const ca = net.connect('a1', 'ada', { station: 'kestrel', rttMs: 60 });
  const cb = net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
  const cc = o.two ? net.connect('c1', 'cy', { station: 'kestrel', rttMs: 60 }) : null;
  const ada = a.seat('a1')!, bob = a.seat('b1')!, cy = o.two ? a.seat('c1')! : null;
  ada.driver.startDuty('patrol'); cy?.driver.startDuty('patrol');
  const seg = a.sim.net.roads.find((r) => r.name === 'Polar Express')!.f[0];
  stand(ada.driver, seg, 9000, 1);
  put(bob.driver, seg, 2000, 0, 0, 3); bob.driver.st.braking = true;
  if (cy) stand(cy.driver, seg, 8800, 2);
  net.run(0.5);
  return { a, net, ca, cb, cc, ada, bob, cy, seg, A: ada.driver.veh, B: bob.driver.veh };
}
type World = ReturnType<typeof world>;

/** a patrol car standing at `s` with its lights on (on the shoulder when `lane` is past the running lanes) */
function stand(d: Driver, seg: Seg, s: number, lane: number) {
  put(d, seg, s, lane, 0, 0);
  d.st.braking = true; d.veh.beacons = true; d.veh.emergency = lane >= seg.lanes;
}
const send = (w: World, c: NetClient, a: Parameters<NetClient['control']>[0]) => {
  const before = c.stats.refused;
  c.driver.events.length = 0;
  c.control(a);
  w.net.run(0.4);
  return c.stats.refused === before;
};
const toasts = (c: NetClient) => c.driver.events.filter((e) => e.kind === 'toast').map((e) => (e as { msg: string }).msg);
const refusal = (c: NetClient) => { const t = toasts(c).pop(); c.driver.events.length = 0; return t ?? ''; };
const services = (c: NetClient) => c.driver.events.filter((e) => (e as { kind: string }).kind === 'service') as unknown as { call: number; type: string; tookS: number }[];
function runUntil(w: World, seconds: number, done: () => boolean, each?: () => void): boolean {
  let ok = false;
  w.net.run(seconds, 1 / 30, () => { each?.(); if (done()) { ok = true; return true; } return undefined; });
  w.net.run(0.3);
  return ok;
}
const create = (w: World, kind: 'accident' | 'breakdown', seg: Seg, cas: Veh[]) =>
  (w.a.sim.inc as unknown as { create(k: string, seg: unknown, cas: Veh[], p: boolean): Incident }).create(kind, seg, cas, false);
/** a collision staged at `s`, settled and with its call open */
function collision(w: World, s = 12000, lanes = [1]): Incident {
  const inc = w.a.sim.inc.pileUp(w.seg, s, lanes)!;
  expect(inc).toBeTruthy();
  expect(runUntil(w, 20, () => inc.phase === 'wait')).toBe(true);
  return inc;
}
/** a broken-down van at `s`, settled and with its call open */
function stranded(w: World, s = 12000): Incident {
  const wreck = npc(w.a.sim, w.seg, s, 1, 'van', 0);
  wreck.state = 'broken'; wreck.hazard = true;
  const inc = create(w, 'breakdown', w.seg, [wreck]);
  expect(runUntil(w, 20, () => inc.phase === 'wait')).toBe(true);
  return inc;
}
const callOf = (w: World, inc: Incident) => w.a.dispatch.openCalls().find((c) => c.key === `inc:${inc.id}`)!;
const police = (w: World) => w.a.sim.traffic.vs.filter((v) => !v.dead && v.type === 'police' && !v.isPlayer);
const cordons = (w: World, inc: Incident) => w.a.sim.net.segs.reduce((n, s) => n + s.blocks.filter((b) => b.inc === inc).length, 0);
/** the patrol car placed to secure `inc`: standing just behind it in its closed lane */
const atScene = (w: World, d: Driver, inc: Incident, back = 150) => { const at = w.a.sim.net.place(inc.seg, inc.rear - back); stand(d, at.seg, at.s, inc.lanes[0]); };

describe('the wire', () => {
  it('parses the call control and words the lines', () => {
    const msg = (a: object) => parseClientMessage(JSON.stringify({ t: 'in', seq: 1, tick: 1, a }));
    expect(msg({ k: 'call', do: 'accept', id: 3 })).toMatchObject({ ok: true, msg: { a: { k: 'call', do: 'accept', id: 3 } } });
    expect(msg({ k: 'call', do: 'handback' })).toMatchObject({ ok: true, msg: { a: { k: 'call', do: 'handback' } } });
    expect(msg({ k: 'call', do: 'assist' })).toMatchObject({ ok: true, msg: { a: { k: 'call', do: 'assist' } } });
    for (const bad of [{ k: 'call' }, { k: 'call', do: 'accept' }, { k: 'call', do: 'accept', id: 0 }, { k: 'call', do: 'handback', id: 2 }, { k: 'call', do: 'close', id: 2 }, { k: 'call', do: 'assist', force: true }]) {
      expect(msg(bad).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(callLine({ id: 1, type: 'collision', priority: 1, x: 0, y: 0, road: 'Polar Express', towards: 'Glacier', state: 'open', responders: [] })).toBe('P1 Collision · Polar Express towards Glacier · nobody yet');
    expect(callLine({ id: 2, type: 'traffic', priority: 3, x: 0, y: 0, road: 'M1 East', towards: null, state: 'attended', responders: [{ kind: 'officer', name: 'ada' }, { kind: 'unit', name: 'u2' }] })).toBe('P3 Queue · M1 East · ada, u2');
    expect(mineLine({ id: 1, stage: 'act', lead: true, step: 'Securing the scene: hold here', progress: 0.5, leftS: 30 })).toBe('Securing the scene: hold here · 50% · 30 s');
    expect(mineLine({ id: 1, stage: 'hold', lead: true, step: 'Scene secured. Stay until the lanes reopen', progress: 1, leftS: 0 })).toBe('Scene secured. Stay until the lanes reopen');
  });
});

describe('a collision', () => {
  it('is called, accepted, secured from the closed lane beside a blocked shoulder, and served once', () => {
    const w = world();
    const inc = collision(w);
    // the call: where, how urgent, nobody on it yet
    expect(w.ca.dispatch!.calls).toMatchObject([{ type: 'collision', priority: 1, road: 'Polar Express', state: 'open', responders: [] }]);
    expect(w.ca.dispatch!.mine).toBeNull();
    expect(w.cb.dispatch).toBeNull(); // a trucker is shown nothing
    const id = w.ca.dispatch!.calls[0].id;
    // only an officer can accept, and only a call there is
    expect(send(w, w.cb, { k: 'call', do: 'accept', id })).toBe(false);
    expect(refusal(w.cb)).toMatch(/only an officer on duty/);
    expect(send(w, w.ca, { k: 'call', do: 'accept', id: 99 })).toBe(false);
    expect(refusal(w.ca)).toMatch(/finished/);
    expect(send(w, w.ca, { k: 'call', do: 'accept', id })).toBe(true);
    expect(callOf(w, inc)).toMatchObject({ officers: ['a1'], lead: 'a1' });
    expect(w.ca.dispatch!.mine).toMatchObject({ id, stage: 'travel', lead: true, step: 'Drive to the scene' });
    expect(w.ca.dispatch!.mine!.leftS).toBeGreaterThan(30);
    expect(w.ca.dispatch!.calls[0]).toMatchObject({ state: 'attended', responders: [{ kind: 'officer', name: 'ada' }] });
    // the scene is the officer's: no police crew is brought in, however long past its time
    w.net.run(25);
    expect(inc.officer).toBe('a1');
    expect(police(w)).toEqual([]);
    // a broken-down ship stands on the shoulder beside the wreck: the patrol car takes the closed lane
    const onShoulder = npc(w.a.sim, w.seg, inc.rear - 120, w.seg.lanes, 'van', 0);
    onShoulder.state = 'broken'; onShoulder.vDes = 0;
    // arriving is not securing: wrong place first
    stand(w.ada.driver, w.seg, inc.rear - 500, 1);
    w.net.run(1);
    expect(w.ca.dispatch!.mine).toMatchObject({ stage: 'act', step: 'Secure the scene: stop just behind the casualties', progress: 0 });
    atScene(w, w.ada.driver, inc);
    w.net.run(3);
    expect(w.ca.dispatch!.mine).toMatchObject({ stage: 'act', step: 'Securing the scene: hold here' });
    expect(w.ca.dispatch!.mine!.progress).toBeGreaterThan(0.3);
    expect(inc.policeHere).toBe(false);
    w.net.run(DISPATCH.secureS - 2);
    // secured: that is the police on scene, and the rescue truck is called at once
    expect(inc.policeHere).toBe(true);
    expect(w.ca.dispatch!.mine).toMatchObject({ stage: 'hold', progress: 1, leftS: 0 });
    expect(runUntil(w, 5, () => !!inc.tow)).toBe(true);
    w.ca.driver.events.length = 0;
    expect(runUntil(w, 120, () => inc.done)).toBe(true);
    // finished: one service, the cordon gone, no police ship ever sent, nothing left of the call
    expect(services(w.ca)).toMatchObject([{ call: id, type: 'collision' }]);
    expect(w.a.dispatch.services).toMatchObject([{ id, type: 'collision', officers: ['a1'], drivers: [] }]);
    expect(cordons(w, inc)).toBe(0);
    expect(police(w)).toEqual([]);
    expect(w.a.dispatch.openCalls()).toEqual([]);
    expect(w.ca.dispatch).toMatchObject({ calls: [], mine: null });
    // and no second call for it, ever
    w.net.run(30);
    expect(w.a.dispatch.stats).toMatchObject({ opened: 1, served: 1 });
    expect(services(w.ca).length).toBe(1);
  }, 240_000);

  it('across a join of two sections is secured from the section behind', () => {
    const w = world();
    const net = w.a.sim.net;
    const first = net.segs.find((s) => s.kind === 'motorway' && s.next?.kind === 'motorway' && s.len > 1800 && s.next.len > 800 && s.lanes >= 2 && s.next.lanes >= 2)!;
    expect(first).toBeTruthy();
    const second = first.next!;
    // one wreck each side of the join; the incident belongs to the further section, so its tail lies before that section's start
    const c1 = npc(w.a.sim, first, first.len - 30, 1, 'van', 0), c2 = npc(w.a.sim, second, 60, 1, 'rig', 0);
    for (const c of [c1, c2]) { c.state = 'crashed'; c.hazard = true; }
    const inc = create(w, 'accident', second, [c1, c2]);
    expect(runUntil(w, 20, () => inc.phase === 'wait')).toBe(true);
    expect(inc.rear).toBeLessThan(0);
    stand(w.ada.driver, first, first.len - 1500, 1);
    w.net.run(0.5);
    expect(send(w, w.ca, { k: 'call', do: 'accept', id: callOf(w, inc).id })).toBe(true);
    expect(callOf(w, inc).lead).toBe('a1');
    atScene(w, w.ada.driver, inc);
    expect(w.A.seg).toBe(first);
    w.net.run(DISPATCH.secureS + 1);
    expect(inc.policeHere).toBe(true);
    expect(runUntil(w, 120, () => inc.done)).toBe(true);
    expect(w.a.dispatch.services).toMatchObject([{ type: 'collision', officers: ['a1'] }]);
    expect(cordons(w, inc)).toBe(0);
  }, 240_000);

  it('gives no credit to an officer who was part of it', () => {
    const w = world();
    const inc = collision(w);
    inc.cas.push(w.A);
    expect(send(w, w.ca, { k: 'call', do: 'accept', id: callOf(w, inc).id })).toBe(false);
    expect(refusal(w.ca)).toMatch(/part of this incident/);
    inc.cas.pop();
    // and one who accepted before driving into it gets none either
    expect(send(w, w.ca, { k: 'call', do: 'accept', id: callOf(w, inc).id })).toBe(true);
    atScene(w, w.ada.driver, inc);
    w.net.run(DISPATCH.secureS + 1);
    inc.cas.push(w.A);
    w.A.state = 'drive';
    expect(runUntil(w, 120, () => inc.done || inc.phase === 'clear')).toBe(true);
    w.net.run(1);
    expect(w.a.dispatch.services).toEqual([]);
    expect(w.a.dispatch.stats.aiFinished).toBe(1);
  }, 240_000);
});

describe('a stranded ship', () => {
  it('a driver out of fuel is recovered when the officer arranges it', () => {
    const w = world();
    put(w.bob.driver, w.seg, 12000, 1, 0, 0);
    w.bob.driver.st.fuel = 0;
    const inc = w.a.sim.inc.playerBreakdown(w.B)!;
    expect(inc).toBeTruthy();
    expect(runUntil(w, 20, () => inc.phase === 'wait')).toBe(true);
    expect(w.ca.dispatch!.calls).toMatchObject([{ type: 'stranded', priority: 2, state: 'open' }]);
    const id = callOf(w, inc).id;
    expect(send(w, w.ca, { k: 'call', do: 'assist' })).toBe(false);
    expect(refusal(w.ca)).toMatch(/no call/);
    expect(send(w, w.ca, { k: 'call', do: 'accept', id })).toBe(true);
    // not from back here
    expect(send(w, w.ca, { k: 'call', do: 'assist' })).toBe(false);
    expect(refusal(w.ca)).toMatch(/stop just behind the casualties/);
    atScene(w, w.ada.driver, inc);
    w.net.run(1);
    expect(w.ca.dispatch!.mine).toMatchObject({ stage: 'act', step: 'Arrange recovery now' });
    // standing there is not enough for this one: it takes the order
    w.net.run(DISPATCH.secureS + 2);
    expect(inc.policeHere).toBe(false);
    w.A.beacons = false;
    expect(send(w, w.ca, { k: 'call', do: 'assist' })).toBe(false);
    expect(refusal(w.ca)).toMatch(/lights on/);
    w.A.beacons = true;
    expect(send(w, w.ca, { k: 'call', do: 'assist' })).toBe(true);
    expect(inc.policeHere).toBe(true);
    expect(send(w, w.ca, { k: 'call', do: 'assist' })).toBe(false);
    expect(refusal(w.ca)).toMatch(/already arranged/);
    expect(runUntil(w, 5, () => !!inc.tow)).toBe(true);
    w.ca.driver.events.length = 0;
    expect(runUntil(w, 120, () => inc.done)).toBe(true);
    // the usual rescue: a quarter of a tank, and the driver is on their way
    expect(w.bob.driver.st.fuel).toBeCloseTo(0.25, 1);
    expect(w.B.state).toBe('drive');
    expect(services(w.ca)).toMatchObject([{ call: id, type: 'stranded' }]);
    // the ledger names the driver who was helped (for duty pay); the event the officer is sent does not
    expect(w.a.dispatch.services).toMatchObject([{ type: 'stranded', officers: ['a1'], drivers: ['b1'] }]);
    expect(JSON.stringify(services(w.ca))).not.toContain('b1');
    expect(police(w)).toEqual([]);
    expect(cordons(w, inc)).toBe(0);
  }, 240_000);
});

describe('a queue', () => {
  /** roadworks closing the right lane, and seven ships standing behind them */
  function queue(w: World) {
    const site = w.a.sim.works.add(w.seg, 28000, 29000, [2])!;
    expect(site).toBeTruthy();
    const ships = [0, 1, 2, 3, 4, 5, 6].map((i) => { const o = npc(w.a.sim, w.seg, 27900 - Math.floor(i / 2) * 90, i % 2, 'van', 0); o.vDes = 0; return o; });
    return { site, ships, blocks: w.seg.blocks.filter((b) => b.inc === site) };
  }

  it('is called once it has stood a while, managed from behind it, and served when it clears', () => {
    const w = world();
    const { site, ships, blocks } = queue(w);
    const warn = blocks[0].warn;
    w.net.run(DISPATCH.queueS - 3);
    expect(w.a.dispatch.openCalls()).toEqual([]);
    w.net.run(5);
    expect(w.ca.dispatch!.calls).toMatchObject([{ type: 'traffic', priority: 3, state: 'open' }]);
    const id = w.ca.dispatch!.calls[0].id;
    expect(send(w, w.ca, { k: 'call', do: 'accept', id })).toBe(true);
    expect(w.ca.dispatch!.mine).toMatchObject({ stage: 'travel', step: 'Drive to the back of the queue' });
    expect(send(w, w.ca, { k: 'call', do: 'assist' })).toBe(false);
    expect(refusal(w.ca)).toMatch(/stand behind the queue/);
    expect(blocks.every((b) => !b.wave)).toBe(true);
    // on the shoulder behind the queue, lights on: approaching ships are moved over early, and waved across at the cones
    stand(w.ada.driver, w.seg, site.s0 - 1200, w.seg.lanes);
    w.net.run(2);
    expect(blocks.every((b) => b.wave && b.warn === DISPATCH.warn)).toBe(true);
    expect(w.ca.dispatch!.mine).toMatchObject({ stage: 'hold' });
    // lights off: not managing
    w.A.beacons = false;
    w.net.run(1);
    expect(blocks.every((b) => !b.wave && b.warn === warn)).toBe(true);
    w.A.beacons = true;
    w.net.run(DISPATCH.manageS);
    // the queue moves off; once it has been gone a while the call is served and the road is as it was
    for (const o of ships) o.vDes = 250;
    w.ca.driver.events.length = 0;
    expect(runUntil(w, 90, () => !w.a.dispatch.openCalls().length)).toBe(true);
    expect(services(w.ca)).toMatchObject([{ call: id, type: 'traffic' }]);
    expect(blocks.every((b) => !b.wave && b.warn === warn)).toBe(true);
    expect(w.ca.dispatch).toMatchObject({ calls: [], mine: null });
  }, 240_000);

  it('made by a patrol car in a running lane is no call, even after the car has pulled over, until it has cleared; one who manages a queue and drives off is not credited', () => {
    const w = world();
    const made = queue(w), site = made.site;
    // the officer stands in an open lane at the works, with the ships held up behind
    stand(w.ada.driver, w.seg, site.s0 - 60, 0);
    w.net.run(DISPATCH.queueS * 3);
    expect(w.a.dispatch.openCalls()).toEqual([]);
    // pulling over does not make it the works' queue: it is theirs for as long as it stands
    stand(w.ada.driver, w.seg, site.s0 - 1200, w.seg.lanes);
    w.A.beacons = false;
    w.net.run(DISPATCH.queueS * 5);
    expect(w.a.dispatch.openCalls()).toEqual([]);
    // crawling through at the speed of a queue makes one as well as standing does
    for (const o of made.ships) o.dead = true;
    w.net.run(DISPATCH.scanMs / 1000 * 3);
    const slow = [0, 1, 2, 3, 4, 5, 6].map((i) => { const o = npc(w.a.sim, w.seg, 27900 - Math.floor(i / 2) * 90, i % 2, 'van', 0); o.vDes = 0; return o; });
    put(w.ada.driver, w.seg, site.s0 - 900, 0, DISPATCH.queueV - 40, 1);
    w.net.run(2, 1 / 30, () => { w.A.v = DISPATCH.queueV - 40; });
    stand(w.ada.driver, w.seg, site.s0 - 1200, w.seg.lanes);
    w.A.beacons = false;
    w.net.run(DISPATCH.queueS * 3);
    expect(w.a.dispatch.openCalls()).toEqual([]);
    // once it has cleared, a queue that forms with the officer off the road is the works' own, and is called
    for (const o of slow) o.dead = true;
    w.net.run(DISPATCH.scanMs / 1000 * 3);
    const ships = [0, 1, 2, 3, 4, 5, 6].map((i) => { const o = npc(w.a.sim, w.seg, 27900 - Math.floor(i / 2) * 90, i % 2, 'van', 0); o.vDes = 0; return o; });
    w.net.run(DISPATCH.queueS + 2);
    expect(w.a.dispatch.openCalls().length).toBe(1);
    expect(send(w, w.ca, { k: 'call', do: 'accept', id: w.a.dispatch.openCalls()[0].id })).toBe(true);
    w.A.beacons = true;
    w.net.run(DISPATCH.manageS + 2);
    // long enough for the credit, but they drive away before it clears
    stand(w.ada.driver, w.seg, site.s1 + 3000, 1);
    w.ca.driver.events.length = 0;
    w.net.run(DISPATCH.awayS + 2);
    expect(toasts(w.ca).join()).toMatch(/You left the queue/);
    expect(w.ca.dispatch!.mine).toBeNull();
    for (const o of ships) o.vDes = 250;
    expect(runUntil(w, 90, () => !w.a.dispatch.openCalls().length)).toBe(true);
    expect(w.a.dispatch.services).toEqual([]);
  }, 240_000);

  it('that clears with nobody there is closed with no service, and is not called again at once', () => {
    const w = world();
    const { ships } = queue(w);
    w.net.run(DISPATCH.queueS + 2);
    expect(w.a.dispatch.openCalls().length).toBe(1);
    for (const o of ships) o.dead = true;
    w.net.run(DISPATCH.clearS + 2);
    expect(w.a.dispatch.openCalls()).toEqual([]);
    expect(w.a.dispatch.services).toEqual([]);
    // it forms again straight away: no new call inside the quiet time
    [0, 1, 2, 3, 4, 5, 6].forEach((i) => { const o = npc(w.a.sim, w.seg, 27900 - Math.floor(i / 2) * 90, i % 2, 'van', 0); o.vDes = 0; });
    w.net.run(DISPATCH.queueS + 10);
    expect(w.a.dispatch.openCalls()).toEqual([]);
    w.net.run(DISPATCH.againS);
    expect(w.a.dispatch.openCalls().length).toBe(1);
    expect(w.a.dispatch.stats.opened).toBe(2);
  }, 240_000);
});

describe('several calls and several officers', () => {
  it('calls are listed most urgent first; an officer holds one at a time; a second officer on a call joins it', () => {
    const w = world({ two: true });
    const broke = stranded(w, 14000), crash = collision(w, 12000);
    expect(w.ca.dispatch!.calls.map((c) => c.type)).toEqual(['collision', 'stranded']);
    expect(w.cc!.dispatch!.calls.map((c) => c.type)).toEqual(['collision', 'stranded']);
    const idCrash = callOf(w, crash).id, idBroke = callOf(w, broke).id;
    expect(send(w, w.ca, { k: 'call', do: 'accept', id: idCrash })).toBe(true);
    expect(send(w, w.ca, { k: 'call', do: 'accept', id: idBroke })).toBe(false);
    expect(refusal(w.ca)).toMatch(/already have a call/);
    // cy joins ada's collision: the scene stays ada's
    expect(send(w, w.cc!, { k: 'call', do: 'accept', id: idCrash })).toBe(true);
    expect(callOf(w, crash)).toMatchObject({ officers: ['a1', 'c1'], lead: 'a1' });
    expect(w.cc!.dispatch!.mine).toMatchObject({ id: idCrash, lead: false });
    expect(w.ca.dispatch!.calls[0].responders).toMatchObject([{ name: 'ada' }, { name: 'cy' }]);
    // cy thinks again and takes the stranded ship instead; both work at once
    expect(send(w, w.cc!, { k: 'call', do: 'handback' })).toBe(true);
    expect(send(w, w.cc!, { k: 'call', do: 'accept', id: idBroke })).toBe(true);
    atScene(w, w.ada.driver, crash); atScene(w, w.cy!.driver, broke);
    w.net.run(DISPATCH.secureS + 1);
    expect(send(w, w.cc!, { k: 'call', do: 'assist' })).toBe(true);
    expect(crash.policeHere && broke.policeHere).toBe(true);
    expect(runUntil(w, 150, () => crash.done && broke.done)).toBe(true);
    expect(w.a.dispatch.services.map((s) => [s.type, s.officers])).toEqual(expect.arrayContaining([['collision', ['a1']], ['stranded', ['c1']]]));
    expect(w.a.dispatch.services.length).toBe(2);
    expect(police(w)).toEqual([]);
    expect(cordons(w, crash) + cordons(w, broke)).toBe(0);
  }, 240_000);

  it('an officer who asks for backup at their scene is sent a unit, and the call still counts once', () => {
    const w = world({ patrols: 2 });
    const inc = collision(w);
    // whatever the roster sent is stood down when the officer, close by, accepts
    stand(w.ada.driver, w.seg, inc.rear - 900, 1);
    w.net.run(0.5);
    expect(send(w, w.ca, { k: 'call', do: 'accept', id: callOf(w, inc).id })).toBe(true);
    expect(callOf(w, inc).lead).toBe('a1');
    expect(inc.police).toBeNull();
    atScene(w, w.ada.driver, inc);
    w.net.run(DISPATCH.secureS + 1);
    expect(inc.policeHere).toBe(true);
    expect(send(w, w.ca, { k: 'backup', on: true })).toBe(true);
    w.net.run(2);
    expect(w.a.patrols.openCalls().some((c) => c.officers.includes('a1'))).toBe(true);
    // whatever becomes of the unit that came (lost, blocked), the scene keeps its police while the officer holds it
    inc.policeHere = false;
    w.net.run(0.1);
    expect(inc.policeHere).toBe(true);
    expect(runUntil(w, 150, () => inc.done)).toBe(true);
    expect(w.a.dispatch.services).toMatchObject([{ type: 'collision', officers: ['a1'] }]);
    expect(w.a.dispatch.services.length).toBe(1);
    expect(cordons(w, inc)).toBe(0);
  }, 240_000);
});

describe('giving a call back to the world', () => {
  /** the world's police then come, the scene is cleared, nothing is left behind, and nobody is credited */
  function aiFinishes(w: World, inc: Incident) {
    expect(inc.officer).toBeNull();
    expect(runUntil(w, 30, () => !!inc.police)).toBe(true);
    expect(runUntil(w, 200, () => inc.done)).toBe(true);
    expect(cordons(w, inc)).toBe(0);
    expect(w.a.dispatch.services).toEqual([]);
    expect(w.a.dispatch.openCalls()).toEqual([]);
    expect(w.a.dispatch.stats.aiFinished).toBe(1);
  }

  it('unanswered, a call is dealt with by the world exactly as before', () => {
    const w = world();
    const inc = collision(w);
    expect(runUntil(w, 30, () => !!inc.police)).toBe(true);
    expect(w.ca.dispatch!.calls[0]).toMatchObject({ state: 'attended', responders: [{ kind: 'crew', name: 'Police crew' }] });
    // too late to take it once a unit is there
    expect(runUntil(w, 60, () => inc.policeHere)).toBe(true);
    expect(send(w, w.ca, { k: 'call', do: 'accept', id: callOf(w, inc).id })).toBe(false);
    expect(refusal(w.ca)).toMatch(/already on scene|already being cleared/);
    expect(runUntil(w, 200, () => inc.done)).toBe(true);
    expect(w.a.dispatch.stats).toMatchObject({ opened: 1, served: 0, aiFinished: 1 });
  }, 240_000);

  it('handed back: police are sent that moment; taking it again does not stand them down a second time', () => {
    const w = world();
    const inc = collision(w);
    const id = callOf(w, inc).id;
    expect(send(w, w.ca, { k: 'call', do: 'accept', id })).toBe(true);
    w.net.run(20);
    expect(police(w)).toEqual([]);
    expect(send(w, w.ca, { k: 'call', do: 'handback' })).toBe(true);
    expect(w.ca.dispatch!.mine).toBeNull();
    w.net.run(0.5);
    expect(police(w).length).toBe(1);
    const crew = inc.police;
    // again and again: the officer only joins now, and the crew keeps coming
    for (let i = 0; i < 3; i++) {
      expect(send(w, w.ca, { k: 'call', do: 'accept', id })).toBe(true);
      expect(callOf(w, inc)).toMatchObject({ officers: ['a1'], lead: null });
      expect(w.ca.dispatch!.mine).toMatchObject({ lead: false });
      expect(inc.police).toBe(crew);
      expect(send(w, w.ca, { k: 'call', do: 'handback' })).toBe(true);
    }
    expect(send(w, w.ca, { k: 'call', do: 'handback' })).toBe(false);
    expect(refusal(w.ca)).toMatch(/no call/);
    aiFinishes(w, inc);
    expect(police(w).filter((v) => v.resp === inc)).toEqual([]);
  }, 240_000);

  it('an officer who disconnects loses the scene at once, and may take the call again on coming back while it is open', () => {
    const w = world({ graceSeconds: 60 });
    const inc = collision(w);
    const id = callOf(w, inc).id;
    expect(send(w, w.ca, { k: 'call', do: 'accept', id })).toBe(true);
    expect(inc.officer).toBe('a1');
    w.net.disconnect('a1');
    w.net.run(0.5);
    expect(inc.officer).toBeNull();
    expect(callOf(w, inc)).toMatchObject({ officers: [], lead: null });
    expect(police(w).length).toBe(1); // well inside the grace period
    const ca = w.net.connect('a1', 'ada', { station: 'kestrel', rttMs: 60 });
    w.net.run(1);
    expect(ca.dispatch!.calls).toMatchObject([{ id, state: 'attended' }]);
    expect(send(w, ca, { k: 'call', do: 'accept', id })).toBe(true);
    expect(ca.dispatch!.mine).toMatchObject({ id, lead: false });
    w.net.disconnect('a1');
    aiFinishes(w, inc);
  }, 240_000);

  it('an officer who does not arrive in time, or arrives and does nothing, loses the call', () => {
    const w = world();
    const inc = collision(w);
    expect(send(w, w.ca, { k: 'call', do: 'accept', id: callOf(w, inc).id })).toBe(true);
    // held to when the world's police would have been there plus the slack, not to the route time alone
    const due = w.ca.dispatch!.mine!.leftS;
    expect(due).toBeLessThanOrEqual(30 + DISPATCH.slackS);
    w.net.run(due - 3);
    expect(inc.officer).toBe('a1');
    w.ca.driver.events.length = 0;
    w.net.run(5);
    expect(toasts(w.ca).join()).toMatch(/did not reach your call in time/);
    expect(w.ca.dispatch!.mine).toBeNull();
    aiFinishes(w, inc);

    const x = world();
    const inc2 = collision(x);
    expect(send(x, x.ca, { k: 'call', do: 'accept', id: callOf(x, inc2).id })).toBe(true);
    stand(x.ada.driver, x.seg, inc2.rear - 400, 0); // at the scene, in a lane that is open: not securing it
    x.net.run(DISPATCH.idleS - 3);
    expect(inc2.officer).toBe('a1');
    expect(x.ca.dispatch!.mine).toMatchObject({ stage: 'act' });
    x.ca.driver.events.length = 0;
    x.net.run(5);
    expect(toasts(x.ca).join()).toMatch(/Nothing was done at the scene/);
    aiFinishes(x, inc2);

    // arriving at the last moment does not buy the whole idle time on top
    const y = world();
    const inc3 = collision(y);
    expect(send(y, y.ca, { k: 'call', do: 'accept', id: callOf(y, inc3).id })).toBe(true);
    const left = y.ca.dispatch!.mine!.leftS, t0 = y.net.t;
    y.net.run(left - 4);
    stand(y.ada.driver, y.seg, inc3.rear - 400, 0);
    y.net.run(1);
    expect(y.ca.dispatch!.mine).toMatchObject({ stage: 'act' });
    // arriving and acting together stay inside the slack after the world's police would have come
    const more = y.ca.dispatch!.mine!.leftS;
    expect(y.net.t - t0 + more).toBeLessThanOrEqual(30 + DISPATCH.slackS);
    expect(more).toBeLessThan(DISPATCH.idleS);
    y.net.run(more + 1);
    expect(y.ca.dispatch!.mine).toBeNull();
    expect(inc3.officer).toBeNull();
  }, 480_000);

  it('an officer who secures the scene and then leaves loses it, and it is policed again', () => {
    const w = world();
    const inc = collision(w);
    // (a rescue truck that never comes, so the scene still needs police when the officer goes)
    inc.towAt = 1e9;
    expect(send(w, w.ca, { k: 'call', do: 'accept', id: callOf(w, inc).id })).toBe(true);
    atScene(w, w.ada.driver, inc);
    w.net.run(DISPATCH.secureS + 1);
    expect(inc.policeHere).toBe(true);
    inc.towAt = 1e9; inc.tow = null;
    stand(w.ada.driver, w.seg, inc.rear - 5000, 1);
    w.ca.driver.events.length = 0;
    w.net.run(DISPATCH.awayS + 2);
    expect(toasts(w.ca).join()).toMatch(/You left the scene/);
    expect(inc.policeHere).toBe(false);
    inc.towAt = inc.t;
    aiFinishes(w, inc);
  }, 240_000);

  it('an officer too far to be there about as soon only joins: the world keeps coming, and gets there first', () => {
    const w = world();
    // (on the other carriageway: the way round is through the station at its end)
    stand(w.ada.driver, w.a.sim.net.roads.find((r) => r.name === 'Polar Express')!.r[0], 3000, 1);
    const inc = collision(w, 30000);
    expect(send(w, w.ca, { k: 'call', do: 'accept', id: callOf(w, inc).id })).toBe(true);
    expect(callOf(w, inc)).toMatchObject({ officers: ['a1'], lead: null });
    expect(inc.officer).toBeNull();
    w.ca.driver.events.length = 0;
    expect(runUntil(w, 60, () => inc.policeHere)).toBe(true);
    w.net.run(0.5);
    expect(toasts(w.ca).join()).toMatch(/A patrol unit got to your call first/);
    expect(w.ca.dispatch!.mine).toBeNull();
    expect(runUntil(w, 200, () => inc.done)).toBe(true);
    expect(w.a.dispatch.services).toEqual([]);
  }, 240_000);

  it('with the roster on the road, the unit on its way is stood down for the officer and sent again when the call comes back', () => {
    const w = world({ patrols: 3 });
    const inc = collision(w);
    stand(w.ada.driver, w.seg, inc.rear - 900, 1);
    w.net.run(0.5);
    expect(send(w, w.ca, { k: 'call', do: 'accept', id: callOf(w, inc).id })).toBe(true);
    expect(inc.police).toBeNull();
    expect(w.a.patrols.states().every((u) => u.task !== 'scene')).toBe(true);
    expect(send(w, w.ca, { k: 'call', do: 'handback' })).toBe(true);
    expect(runUntil(w, 30, () => !!inc.police)).toBe(true);
    expect(runUntil(w, 200, () => inc.done)).toBe(true);
    expect(cordons(w, inc)).toBe(0);
    expect(w.a.patrols.openCalls()).toEqual([]);
    expect(w.a.patrols.states().every((u) => u.call === null)).toBe(true);
  }, 240_000);
});

describe('a whole shift with no crime', () => {
  it('a collision, a stranded ship and a queue, one service each, no stop and no offence anywhere, saved across a restart', () => {
    const w = world();
    const served: string[] = [];
    const note = () => { for (const s of services(w.ca)) served.push(s.type); w.ca.driver.events.length = 0; };
    // a collision
    const crash = collision(w, 12000);
    expect(send(w, w.ca, { k: 'call', do: 'accept', id: callOf(w, crash).id })).toBe(true);
    atScene(w, w.ada.driver, crash);
    expect(runUntil(w, 150, () => crash.done)).toBe(true);
    note();
    // a stranded ship further on
    const broke = stranded(w, 16000 + 1500);
    expect(send(w, w.ca, { k: 'call', do: 'accept', id: callOf(w, broke).id })).toBe(true);
    atScene(w, w.ada.driver, broke);
    w.net.run(1);
    expect(send(w, w.ca, { k: 'call', do: 'assist' })).toBe(true);
    expect(runUntil(w, 150, () => broke.done)).toBe(true);
    note();
    // a queue at roadworks
    const site = w.a.sim.works.add(w.seg, 28000, 29000, [2])!;
    const ships = [0, 1, 2, 3, 4, 5, 6].map((i) => { const o = npc(w.a.sim, w.seg, 27900 - Math.floor(i / 2) * 90, i % 2, 'van', 0); o.vDes = 0; return o; });
    expect(runUntil(w, 40, () => w.a.dispatch.openCalls().length === 1)).toBe(true);
    expect(send(w, w.ca, { k: 'call', do: 'accept', id: w.a.dispatch.openCalls()[0].id })).toBe(true);
    stand(w.ada.driver, w.seg, site.s0 - 1200, w.seg.lanes);
    w.net.run(DISPATCH.manageS + 2);
    for (const o of ships) o.vDes = 250;
    expect(runUntil(w, 90, () => !w.a.dispatch.openCalls().length)).toBe(true);
    note();
    // the shift: three services, one per call, and nothing criminal in it
    expect(served).toEqual(['collision', 'stranded', 'traffic']);
    expect(w.a.dispatch.services.map((s) => s.type)).toEqual(['traffic', 'stranded', 'collision']);
    expect(new Set(w.a.dispatch.services.map((s) => s.id)).size).toBe(3);
    expect(w.a.dispatch.stats).toMatchObject({ opened: 3, served: 3, aiFinished: 0, lost: 0 });
    expect(w.a.stops.records()).toEqual([]);
    expect(w.a.crime.all().filter((i) => i.identity.guilty)).toEqual([]);
    expect(w.ada.driver.st.fines).toBe(0);
    expect(w.a.sim.net.segs.every((s) => s.blocks.every((b) => b.inc === site))).toBe(true);
    w.ada.driver.endDuty();
    w.net.run(1);
    expect(w.ca.dispatch).toBeNull();
    // what was served is kept; open calls are not, as incidents are not
    collision(w, 22000);
    const cp = JSON.parse(JSON.stringify(w.a.checkpoint()));
    expect(cp.systems.dispatch.services.length).toBe(3);
    const b = new Authority({ ...OPTS, crimeEntropy: seeded(7), intelEntropy: seeded(8) });
    b.restore(cp);
    expect(b.dispatch.services).toEqual(w.a.dispatch.services);
    expect(b.dispatch.openCalls()).toEqual([]);
    delete cp.systems.dispatch;
    const c = new Authority({ ...OPTS });
    expect(() => c.restore(cp)).not.toThrow();
    expect(c.dispatch.services).toEqual([]);
    // the world sleeping ends every call with nothing left behind
    w.net.disconnect('a1'); w.net.disconnect('b1');
    w.a.quietStep(60_000);
    w.a.wake();
    expect(w.a.dispatch.openCalls()).toEqual([]);
  }, 480_000);
});
