/**
 * AI patrols and callable backup (#62), on the authority with real connections: the roster patrols with nobody
 * policing and when an officer joins; an officer asks for backup, sees it assigned and arrive or unavailable, and
 * cancels or releases it; duplicate calls and officers at one scene share one call and one unit; calls survive a
 * disconnect, a quiet period and a restart without holding a unit for somebody who has gone.
 */
import { describe, expect, it } from 'vitest';
import { emptyRoads, npc, put } from '../sim/patrol-testkit';
import { PATROL_AI } from '../patrols';
import { backupButton, backupLine } from '../sim/backup';
import { Sim } from '../sim/sim';
import type { Incident } from '../incidents';
import { isAcross, type Veh } from '../traffic';
import { Authority, type AuthorityOptions } from './authority';
import type { NetClient } from './client';
import { LocalNet } from './link';
import { parseClientMessage } from './protocol';

emptyRoads();

const OPTS: AuthorityOptions = { seed: 11, roadworks: false, hauliers: 0 };

/** a world with `patrols` units, an officer (ada) and a second driver (bob, an officer too when `both`), on a long road */
function world(o: { patrols?: number; both?: boolean; graceSeconds?: number } = {}) {
  const a = new Authority({ ...OPTS, patrols: o.patrols ?? 3, graceSeconds: o.graceSeconds });
  a.sim.inc.spawnT = 1e9; a.sim.inc.stopT = 1e9;
  const net = new LocalNet(a);
  const ca = net.connect('a1', 'ada', { station: 'kestrel', rttMs: 60 });
  const cb = net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
  const ada = a.seat('a1')!, bob = a.seat('b1')!;
  ada.driver.startDuty('patrol');
  if (o.both) bob.driver.startDuty('patrol');
  const seg = a.sim.net.roads.find((r) => r.name === 'Polar Express')!.f[0];
  stand(ada.driver, seg, 14000, 1);
  stand(bob.driver, seg, o.both ? 13800 : 2000, o.both ? 1 : 0);
  // the units leave their stations on the first beat
  net.run(PATROL_AI.beatMs / 1000 + 2);
  return { a, net, ca, cb, ada, bob, seg, A: ada.driver.veh, B: bob.driver.veh };
}
type World = ReturnType<typeof world>;

/** a driver's ship standing on the road, brake held */
function stand(d: World['ada']['driver'], seg: World['seg'], s: number, lane: number) {
  put(d, seg, s, lane, 0, 3);
  d.st.braking = true;
}
/** put a unit's ship at a place on the road, driving */
function place(w: { a: Authority }, id: string, seg: World['seg'], s: number, lane = 1): Veh {
  const v = w.a.patrols.vehOf(id)!;
  expect(v, `${id} is on the road`).toBeTruthy();
  v.seg = seg; v.s = s; v.lane = lane; v.lat = seg.laneLat(lane); v.v = 200; v.pend = null;
  v.prevSeg = seg; v.prevS = s; v.enterS = s; v.resetTrail();
  w.a.sim.traffic.reroute(v);
  return v;
}
/** the far road: units out of the scene under test, each standing broken down so it cannot be sent anywhere */
function away(w: World, ...ids: string[]) {
  const far = w.a.sim.net.roads.find((r) => r.name !== 'Polar Express' && r.f[0].kind === 'motorway' && r.f[0].len > 6000)!.f[0];
  ids.forEach((id, i) => { const v = place(w, id, far, 1500 + i * 600); v.state = 'broken'; v.v = 0; });
}
const control = (w: World, c: NetClient, on: boolean) => {
  const before = c.stats.refused;
  c.driver.events.length = 0;
  c.control({ k: 'backup', on });
  w.net.run(0.6);
  return c.stats.refused === before;
};
const refusal = (c: NetClient) => { const t = c.driver.events.filter((e) => e.kind === 'toast').pop() as { msg: string } | undefined; c.driver.events.length = 0; return t?.msg ?? ''; };
const unit = (w: { a: Authority }, id: string) => w.a.patrols.states().find((u) => u.id === id)!;
/** run until `done`, checking every frame that no unit's ship is moved outright or leaves its own carriageway */
function runUntil(w: World, seconds: number, done: () => boolean, watch: Veh[] = []): boolean {
  const was = watch.map((v) => ({ x: v.x, y: v.y }));
  let ok = false;
  w.net.run(seconds, 1 / 30, () => {
    watch.forEach((v, i) => {
      if (v.dead) return;
      expect(Math.hypot(v.x - was[i].x, v.y - was[i].y), 'a unit drives every unit of the way').toBeLessThan(40);
      was[i] = { x: v.x, y: v.y };
      expect(isAcross(v), 'never against the traffic').toBe(false);
      expect(v.lane).toBeGreaterThanOrEqual(-1);
      expect(v.lane).toBeLessThanOrEqual(v.seg.lanes);
    });
    if (done()) { ok = true; return true; }
  });
  return ok;
}

describe('the wire', () => {
  it('parses the backup control strictly', () => {
    const msg = (a: unknown) => parseClientMessage(JSON.stringify({ t: 'in', seq: 1, tick: 0, a }));
    expect(msg({ k: 'backup', on: true })).toMatchObject({ ok: true, msg: { a: { k: 'backup', on: true } } });
    expect(msg({ k: 'backup', on: false })).toMatchObject({ ok: true });
    expect(msg({ k: 'backup' })).toMatchObject({ ok: false, code: 'bad-request' });
    expect(msg({ k: 'backup', on: 1 })).toMatchObject({ ok: false, code: 'bad-request' });
    expect(msg({ k: 'backup', on: true, unit: 'u1' })).toMatchObject({ ok: false, code: 'bad-request' });
    expect(msg({ k: 'backup', on: true, vehicle: 3 })).toMatchObject({ ok: false, code: 'forbidden-field' });
  });
  it('words the status line and the button', () => {
    expect(backupLine(null)).toBe('');
    expect(backupButton(null)).toEqual({ label: 'Request backup', on: true });
    expect(backupLine({ state: 'pending', unit: 0, name: '', eta: 0, why: '' })).toBe('Backup requested — finding a unit');
    expect(backupLine({ state: 'assigned', unit: 7, name: 'Unit 3', eta: 42, why: '' })).toBe('Unit 3 on its way · 40 s');
    expect(backupLine({ state: 'assigned', unit: 7, name: 'Unit 3', eta: 150, why: '' })).toBe('Unit 3 on its way · 3 min');
    expect(backupLine({ state: 'arrived', unit: 7, name: 'Unit 3', eta: 0, why: '' })).toBe('Unit 3 on scene');
    expect(backupLine({ state: 'unavailable', unit: 0, name: '', eta: 0, why: 'every unit is busy' })).toBe('No unit available: every unit is busy');
    expect(backupButton({ state: 'assigned', unit: 7, name: 'Unit 3', eta: 42, why: '' })).toEqual({ label: 'Cancel backup', on: false });
    expect(backupButton({ state: 'arrived', unit: 7, name: 'Unit 3', eta: 0, why: '' })).toEqual({ label: 'Release unit', on: false });
  });
});

describe('patrolling', () => {
  it('solo play is unchanged: random police ships, no roster', () => {
    const sim = new Sim({ seed: 7, roadworks: false });
    expect(sim.traffic.ambientPolice).toBe(true);
    expect(sim.inc.responders).toBeNull();
  });

  it('patrols with no human officer, then alongside one, and never drops a unit that has a task', () => {
    const a = new Authority({ ...OPTS, patrols: 8 });
    a.sim.inc.spawnT = 1e9; a.sim.inc.stopT = 1e9;
    const net = new LocalNet(a);
    net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
    const bob = a.seat('b1')!;
    const seg = a.sim.net.roads.find((r) => r.name === 'Polar Express')!.f[0];
    stand(bob.driver, seg, 14000, 1);
    expect(a.officers()).toEqual([]);
    net.run(150);
    const p = a.patrols;
    // nobody is policing: every unit is out, each a police ship of the roster, and beats are being driven
    expect(p.states().length).toBe(8);
    const ships = () => a.sim.traffic.vs.filter((v) => v.type === 'police' && !v.dead);
    expect(ships().length).toBeGreaterThanOrEqual(6);
    for (const v of ships()) expect(p.unitOf(v), 'every police ship is a unit').not.toBeNull();
    const before = p.coverage();
    expect(before.beats.filter((b) => b.staleS < 150).length, 'beats driven end to end').toBeGreaterThan(3);
    // the driver's beat has drawn units to it
    const on = before.beats.filter((b) => b.units >= 1).length;
    expect(on).toBeGreaterThan(0);

    // one unit is given a task; then a human officer comes on duty on the same road
    net.connect('a1', 'ada', { station: 'kestrel', rttMs: 60 });
    const ada = a.seat('a1')!;
    ada.driver.startDuty('patrol');
    stand(ada.driver, seg, 13000, 1);
    net.run(0.5);
    expect(a.officers().map((o) => o.key)).toEqual(['a1']);
    expect(p.request('a1')).toBeNull();
    net.run(PATROL_AI.beatMs / 1000 + 1);
    const call = p.openCalls()[0];
    expect(call.unit, 'a unit is assigned').toMatch(/^u\d+$/);
    const tasked = call.unit!;
    net.run(120);
    // the roster is whole and still out, the human counts on their beat, and the tasked unit kept its task throughout
    expect(p.states().length).toBe(8);
    expect(ships().length).toBeGreaterThanOrEqual(6);
    expect(p.openCalls()[0].unit).toBe(tasked);
    expect(unit({ a }, tasked).task).not.toBe('patrol');
    const after = p.coverage();
    expect(after.busy).toBe(1);
    expect(after.onRoad + after.kept).toBe(8);
    console.log('[#62] coverage with no officer', JSON.stringify({ worstS: before.worstS, meanS: before.meanS, onRoad: before.onRoad }), 'with one', JSON.stringify({ worstS: after.worstS, meanS: after.meanS, onRoad: after.onRoad, busy: after.busy }));
  }, 120_000);
});

describe('backup', () => {
  it('is refused to a trucker, and to an officer who would change nothing', () => {
    const w = world();
    expect(control(w, w.cb, true)).toBe(false);
    expect(refusal(w.cb)).toMatch(/only an officer on duty/);
    expect(control(w, w.ca, false)).toBe(false);
    expect(refusal(w.ca)).toMatch(/not asked for backup/);
    expect(w.a.patrols.openCalls()).toEqual([]);
  });

  it('assigns the nearest unit from where it is, shows it coming and arrived, and lets it go', () => {
    const w = world();
    const u1 = place(w, 'u1', w.seg, 6000), u2 = place(w, 'u2', w.seg, 1000);
    away(w, 'u3');
    expect(w.ca.backup).toBeNull();
    expect(control(w, w.ca, true)).toBe(true);
    // assigned at once: the nearer unit, by name, with a time
    expect(w.ca.backup).toMatchObject({ state: 'assigned', name: 'Unit 1', unit: u1.id });
    expect(w.ca.backup!.eta).toBeGreaterThan(5);
    expect(w.ca.backup!.eta).toBeLessThan(60);
    expect(unit(w, 'u1')).toMatchObject({ task: 'assigned' });
    expect(unit(w, 'u2')).toMatchObject({ task: 'patrol', call: null });
    expect(u1.siren).toBe(true);
    const s0 = u1.s;
    expect(runUntil(w, 90, () => w.ca.backup?.state === 'arrived', [u1])).toBe(true);
    expect(u1.s).toBeGreaterThan(s0 + 6000);
    w.net.run(4);
    // it has pulled up behind the patrol car, in its lane
    expect(u1.seg).toBe(w.A.seg);
    expect(u1.lane).toBe(w.A.lane);
    const gap = w.A.s - w.A.totLen - u1.s;
    expect(gap).toBeGreaterThan(5);
    expect(gap).toBeLessThan(PATROL_AI.arrive);
    expect(u1.v).toBeLessThan(3);
    expect(w.ca.backup).toMatchObject({ state: 'arrived', name: 'Unit 1' });
    // a second request changes nothing
    expect(control(w, w.ca, true)).toBe(false);
    expect(refusal(w.ca)).toMatch(/already asked/);
    expect(w.a.patrols.openCalls().length).toBe(1);
    // released: the unit is free and drives on
    expect(control(w, w.ca, false)).toBe(true);
    expect(w.ca.backup).toBeNull();
    const calls = w.a.patrols.stats.requested;
    // asking again at once is refused; cancelling never is
    w.net.run(PATROL_AI.askAgainS + 0.1);
    expect(w.a.patrols.request('a1')).toBeNull();
    expect(w.a.patrols.cancel('a1')).toBeNull();
    expect(w.a.patrols.request('a1')).toMatch(/wait a moment/);
    expect(w.a.patrols.stats.requested).toBe(calls + 1);
    w.net.run(PATROL_AI.askAgainS + 0.1);
    expect(w.a.patrols.request('a1')).toBeNull();
    expect(w.a.patrols.cancel('a1')).toBeNull();
    expect(w.a.patrols.openCalls()).toEqual([]);
    expect(unit(w, 'u1')).toMatchObject({ task: 'patrol', call: null });
    expect(u1).toMatchObject({ siren: false, emergency: false, stopAt: null, target: null });
    w.net.run(10);
    expect(u1.v).toBeGreaterThan(60);
    expect(w.a.patrols.stats).toMatchObject({ requested: 3, arrived: 1, released: 1, cancelled: 2 });
  }, 60_000);

  it('follows the officer onto the shoulder', () => {
    const w = world();
    stand(w.ada.driver, w.seg, 14000, w.seg.lanes);
    w.A.emergency = true; w.A.beacons = true; // lights on: the car keeps the shoulder (#61)
    const u1 = place(w, 'u1', w.seg, 9000);
    away(w, 'u2', 'u3');
    expect(control(w, w.ca, true)).toBe(true);
    const ok = runUntil(w, 90, () => w.ca.backup?.state === 'arrived' && u1.v < 2 && u1.lane === w.seg.lanes, [u1]);
    expect(ok).toBe(true);
    w.net.run(3);
    expect(u1.lane).toBe(w.seg.lanes);
    expect(Math.abs(u1.lat - w.A.lat)).toBeLessThan(3);
    expect(w.A.s - w.A.totLen - u1.s).toBeGreaterThan(5);
  }, 60_000);

  it('can be cancelled on the way', () => {
    const w = world();
    const u1 = place(w, 'u1', w.seg, 3000);
    away(w, 'u2', 'u3');
    expect(control(w, w.ca, true)).toBe(true);
    w.net.run(5);
    expect(w.ca.backup).toMatchObject({ state: 'assigned' });
    expect(control(w, w.ca, false)).toBe(true);
    expect(w.ca.backup).toBeNull();
    expect(unit(w, 'u1')).toMatchObject({ task: 'patrol', call: null });
    expect(u1.siren).toBe(false);
    expect(w.a.patrols.stats).toMatchObject({ cancelled: 1, released: 0 });
  });

  it('is unavailable with a reason when every unit is busy or none can reach, and is given a unit when one frees', () => {
    const w = world();
    away(w, 'u1', 'u2', 'u3'); // none can be sent
    expect(control(w, w.ca, true)).toBe(true);
    expect(w.ca.backup).toMatchObject({ state: 'unavailable', why: 'every unit is busy', unit: 0 });
    expect(backupLine(w.ca.backup)).toBe('No unit available: every unit is busy');
    // free, but too far to come in time
    const reach = PATROL_AI.reachS;
    (PATROL_AI as { reachS: number }).reachS = 1;
    try {
      for (const id of ['u1', 'u2', 'u3']) w.a.patrols.vehOf(id)!.state = 'drive';
      w.net.run(PATROL_AI.beatMs / 1000 + 1);
      expect(w.ca.backup).toMatchObject({ state: 'unavailable', why: 'no unit can reach you in time' });
      expect(w.a.patrols.states().every((u) => u.task === 'patrol' && u.call === null)).toBe(true);
    } finally { (PATROL_AI as { reachS: number }).reachS = reach; }
    // a unit comes within reach: the open call gets it on the next beat
    place(w, 'u2', w.seg, 8000);
    w.net.run(PATROL_AI.beatMs / 1000 + 1);
    expect(w.ca.backup).toMatchObject({ state: 'assigned', name: 'Unit 2' });
    expect(w.a.patrols.stats.unavailable).toBe(1);
  });

  it('tries the next unit when the way is blocked, then reports it', () => {
    const w = world({ patrols: 2 });
    const u1 = place(w, 'u1', w.seg, 6000), u2 = place(w, 'u2', w.seg, 3000);
    // a wall of standing ships across every lane between the units and the officer
    for (let l = 0; l < w.seg.lanes; l++) { const o = npc(w.a.sim, w.seg, 9000, l, 'long', 0); o.state = 'broken'; o.hazard = true; }
    expect(control(w, w.ca, true)).toBe(true);
    expect(w.ca.backup).toMatchObject({ state: 'assigned', name: 'Unit 1' });
    expect(runUntil(w, 120, () => w.ca.backup?.name === 'Unit 2', [u1, u2]), 'the second unit is tried').toBe(true);
    expect(unit(w, 'u1')).toMatchObject({ task: 'patrol', call: null });
    expect(runUntil(w, 120, () => w.ca.backup?.state === 'unavailable', [u1, u2])).toBe(true);
    expect(w.ca.backup).toMatchObject({ state: 'unavailable', why: 'the way to you is blocked' });
    expect(w.a.patrols.states().every((u) => u.task === 'patrol' && u.call === null)).toBe(true);
    expect(w.a.patrols.stats.reassigned).toBe(1);
    expect(u1.s).toBeLessThan(9000);
    expect(u2.s).toBeLessThan(9000);
    // the road clears: the units that were blocked are tried again, and one comes
    for (const o of w.a.sim.traffic.vs) if (o.state === 'broken' && o.type === 'long') o.dead = true;
    expect(runUntil(w, 30, () => w.ca.backup?.state === 'assigned', [u1, u2]), 'tried again once the road is clear').toBe(true);
    expect(runUntil(w, 90, () => w.ca.backup?.state === 'arrived', [u1, u2])).toBe(true);
  }, 120_000);

  it('a unit whose traffic stop was given up is free again, and many calls at once are given units one a tick', () => {
    const w = world({ both: true });
    stand(w.bob.driver, w.seg, 4000, 1);
    const u1 = place(w, 'u1', w.seg, 9000), u2 = place(w, 'u2', w.seg, 1000);
    away(w, 'u3');
    // what the traffic leaves behind when a stop is abandoned: driving again, the other ship still noted
    u1.partner = npc(w.a.sim, w.seg, 20000, 0);
    expect(w.a.patrols.request('a1')).toBeNull();
    expect(w.a.patrols.request('b1')).toBeNull();
    // nothing is searched for in the request itself
    expect(w.a.patrols.openCalls().map((c) => c.unit)).toEqual([null, null]);
    w.a.step();
    expect(w.a.patrols.openCalls().map((c) => c.unit)).toEqual(['u1', null]);
    w.a.step();
    expect(w.a.patrols.openCalls().map((c) => c.unit)).toEqual(['u1', 'u2']);
    void u2;
  });
});

describe('one scene, one call, one unit', () => {
  it('two officers side by side share a call and a unit', () => {
    const w = world({ both: true });
    place(w, 'u1', w.seg, 6000); place(w, 'u2', w.seg, 5000);
    away(w, 'u3');
    expect(control(w, w.ca, true)).toBe(true);
    expect(control(w, w.cb, true)).toBe(true);
    const calls = w.a.patrols.openCalls();
    expect(calls.length).toBe(1);
    expect(calls[0]).toMatchObject({ officers: ['a1', 'b1'], unit: 'u1', incident: null });
    expect(w.a.patrols.states().filter((u) => u.call !== null).map((u) => u.id)).toEqual(['u1']);
    expect(w.cb.backup).toMatchObject({ state: 'assigned', name: 'Unit 1' });
    // one officer cancels: the call and its unit stay for the other; then it ends
    expect(control(w, w.ca, false)).toBe(true);
    expect(w.ca.backup).toBeNull();
    expect(w.a.patrols.openCalls()[0]).toMatchObject({ officers: ['b1'], unit: 'u1' });
    expect(control(w, w.cb, false)).toBe(true);
    expect(w.a.patrols.openCalls()).toEqual([]);
    expect(unit(w, 'u1')).toMatchObject({ task: 'patrol', call: null });
    expect(w.a.patrols.stats).toMatchObject({ requested: 2, joined: 1, assigned: 1 });
  });

  /** a breakdown staged at `s` on the test road */
  function breakdown(w: { a: Authority; seg: World['seg'] }, s: number): Incident {
    const wreck = npc(w.a.sim, w.seg, s, 1, 'van', 0);
    wreck.state = 'broken'; wreck.hazard = true;
    return (w.a.sim.inc as unknown as { create(k: string, seg: unknown, cas: Veh[], p: boolean): Incident }).create('breakdown', w.seg, [wreck], false);
  }
  const policeAt = (w: { a: Authority }, inc: Incident) => w.a.sim.traffic.vs.filter((v) => !v.dead && v.type === 'police' && (v.resp === inc || v === inc.police));

  it('a unit near an incident attends it through the existing scene, and officers there share its call', () => {
    const w = world({ both: true });
    stand(w.ada.driver, w.seg, 11700, 2);
    stand(w.bob.driver, w.seg, 11500, 2);
    const u1 = place(w, 'u1', w.seg, 9000);
    away(w, 'u2', 'u3');
    const inc = breakdown(w, 12000);
    w.net.run(1);
    // sent as soon as the scene settled, from where it was; no ship was brought in
    expect(inc.phase).toBe('wait');
    expect(inc.police).toBe(u1);
    expect(w.a.patrols.openCalls()).toMatchObject([{ incident: inc.id, unit: 'u1', officers: [] }]);
    // both officers at the scene ask for backup: the same call, and nobody else is sent
    expect(control(w, w.ca, true)).toBe(true);
    expect(control(w, w.cb, true)).toBe(true);
    expect(w.a.patrols.openCalls()).toMatchObject([{ incident: inc.id, unit: 'u1', officers: ['a1', 'b1'] }]);
    expect(w.ca.backup).toMatchObject({ state: 'assigned', name: 'Unit 1', unit: u1.id });
    expect(runUntil(w, 60, () => inc.policeHere, [u1])).toBe(true);
    w.net.run(0.5);
    expect(w.cb.backup).toMatchObject({ state: 'arrived', name: 'Unit 1' });
    expect(policeAt(w, inc)).toEqual([u1]);
    expect(w.a.sim.inc.list.length).toBe(1);
    expect(unit(w, 'u1').task).toBe('scene');
    // the scene runs its course; the unit is released to its beat, the capacity is free, and the officers' calls are gone
    expect(runUntil(w, 120, () => inc.done, [u1])).toBe(true);
    expect(w.a.patrols.openCalls()).toEqual([]);
    expect(unit(w, 'u1')).toMatchObject({ task: 'patrol', call: null });
    expect(u1).toMatchObject({ dead: false, emergency: false, siren: false, resp: null, stopAt: null });
    w.net.run(1);
    expect(w.ca.backup).toBeNull();
    expect(w.a.patrols.stats).toMatchObject({ incidentUnit: 1, incidentCrew: 0, joined: 2 });
  }, 120_000);

  it('with no unit near, the crew brought in is the incident’s one police assignment', () => {
    const w = world();
    stand(w.ada.driver, w.seg, 11700, 2);
    away(w, 'u1', 'u2', 'u3');
    for (const id of ['u1', 'u2', 'u3']) w.a.patrols.vehOf(id)!.state = 'drive'; // free, but far away
    const inc = breakdown(w, 12000);
    w.net.run(1);
    expect(inc.police).toBeNull();
    expect(control(w, w.ca, true)).toBe(true);
    expect(w.ca.backup).toMatchObject({ state: 'pending' });
    expect(runUntil(w, 40, () => !!inc.police)).toBe(true);
    const crew = inc.police!;
    expect(w.a.patrols.unitOf(crew)).toBeNull();
    expect(w.a.patrols.openCalls()).toMatchObject([{ incident: inc.id, unit: 'crew', officers: ['a1'] }]);
    w.net.run(1);
    expect(w.ca.backup).toMatchObject({ state: 'assigned', name: 'Response crew', unit: crew.id });
    expect(runUntil(w, 60, () => inc.policeHere)).toBe(true);
    // the call was duplicated by the officer, and still only the crew came
    expect(policeAt(w, inc)).toEqual([crew]);
    expect(w.a.patrols.states().every((u) => u.task === 'patrol' && u.call === null)).toBe(true);
    expect(runUntil(w, 120, () => inc.done)).toBe(true);
    expect(w.a.patrols.openCalls()).toEqual([]);
    expect(w.a.patrols.stats).toMatchObject({ incidentUnit: 0, incidentCrew: 1 });
  }, 120_000);

  it('backup asked for before a scene exists joins that scene: its unit becomes the scene’s police, and no second one is sent', () => {
    const w = world();
    stand(w.ada.driver, w.seg, 11700, 2);
    const u1 = place(w, 'u1', w.seg, 9000), u2 = place(w, 'u2', w.seg, 6500);
    away(w, 'u3');
    expect(control(w, w.ca, true)).toBe(true);
    expect(w.a.patrols.openCalls()).toMatchObject([{ incident: null, unit: 'u1', officers: ['a1'] }]);
    // a wreck 300 ahead of the officer, after the call
    const inc = breakdown(w, 12000);
    w.net.run(1);
    expect(inc.phase).toBe('wait');
    expect(w.a.patrols.openCalls()).toMatchObject([{ incident: inc.id, unit: 'u1', officers: ['a1'] }]);
    expect(inc.police).toBe(u1);
    expect(unit(w, 'u2')).toMatchObject({ task: 'patrol', call: null });
    expect(runUntil(w, 60, () => inc.policeHere, [u1, u2]), 'police reach the scene').toBe(true);
    expect(policeAt(w, inc)).toEqual([u1]);
    const t0 = w.net.t;
    expect(runUntil(w, 90, () => inc.done, [u1, u2])).toBe(true);
    expect(w.net.t - t0).toBeLessThan(60);
    expect(w.a.patrols.openCalls()).toEqual([]);
    expect(w.a.patrols.states().every((u) => u.task === 'patrol' && u.call === null)).toBe(true);
  }, 120_000);

  it('a backup unit too far away is not given to the scene: it is freed and the crew comes on time', () => {
    const cleared = (ask: boolean) => {
      const w = world();
      stand(w.ada.driver, w.seg, 31700, 2);
      const u1 = place(w, 'u1', w.seg, 12000); // 20 km behind
      away(w, 'u2', 'u3');
      if (ask) { expect(control(w, w.ca, true)).toBe(true); expect(unit(w, 'u1').task).toBe('assigned'); }
      else w.net.run(0.6);
      const inc = breakdown(w, 32000), t0 = w.net.t;
      let here = 0;
      expect(runUntil(w, 120, () => { if (inc.policeHere && !here) here = w.net.t - t0; return inc.done; }, [u1])).toBe(true);
      return { here, due: inc.policeAt, done: w.net.t - t0, crew: w.a.patrols.stats.incidentCrew, unit: w.a.patrols.stats.incidentUnit, u1: unit(w, 'u1').task, calls: w.a.patrols.openCalls().length };
    };
    const without = cleared(false), asked = cleared(true);
    console.log('[#62] scene 20 km ahead of the nearest unit', JSON.stringify(without), 'with backup asked first', JSON.stringify(asked));
    expect(asked).toMatchObject({ crew: 1, unit: 0, u1: 'patrol', calls: 0 });
    expect(asked.here).toBeGreaterThan(0);
    // the crew comes when the scene's own (random) police delay says, as it does with no call open
    expect(asked.here - asked.due).toBeLessThanOrEqual(without.here - without.due + 1);
    expect(asked.done).toBeLessThanOrEqual(without.done + 1);
  }, 120_000);

  it('a scene clears no later when backup was asked for first', () => {
    const cleared = (ask: boolean) => {
      const w = world();
      stand(w.ada.driver, w.seg, 11700, 2);
      place(w, 'u1', w.seg, 9000); place(w, 'u2', w.seg, 6500);
      away(w, 'u3');
      if (ask) expect(control(w, w.ca, true)).toBe(true);
      else w.net.run(0.6);
      const inc = breakdown(w, 12000), t0 = w.net.t;
      let here = 0;
      expect(runUntil(w, 120, () => { if (inc.policeHere && !here) here = w.net.t - t0; return inc.done; })).toBe(true);
      return { here, done: w.net.t - t0, police: w.a.patrols.stats.incidentUnit + w.a.patrols.stats.incidentCrew };
    };
    const without = cleared(false), asked = cleared(true);
    console.log('[#62] scene with no backup call', JSON.stringify(without), 'with backup asked first', JSON.stringify(asked));
    expect(asked.here).toBeGreaterThan(0);
    expect(asked.police).toBe(1);
    expect(asked.here).toBeLessThanOrEqual(without.here + 1);
    expect(asked.done).toBeLessThanOrEqual(without.done + 1);
  }, 120_000);

  it('an officer whose own car breaks down with backup on the way gets that one unit as the scene’s police', () => {
    const w = world();
    stand(w.ada.driver, w.seg, 12000, 1);
    const u1 = place(w, 'u1', w.seg, 9000), u2 = place(w, 'u2', w.seg, 6500);
    away(w, 'u3');
    expect(control(w, w.ca, true)).toBe(true);
    w.net.run(1);
    const inc = w.a.sim.inc.playerBreakdown(w.A)!;
    expect(inc).toBeTruthy();
    expect(runUntil(w, 20, () => inc.phase === 'wait')).toBe(true);
    w.net.run(0.2);
    expect(w.a.patrols.openCalls()).toMatchObject([{ incident: inc.id, unit: 'u1', officers: ['a1'] }]);
    expect(inc.police).toBe(u1);
    expect(runUntil(w, 60, () => inc.policeHere, [u1, u2])).toBe(true);
    expect(policeAt(w, inc)).toEqual([u1]);
    expect(unit(w, 'u2')).toMatchObject({ task: 'patrol', call: null });
    expect(runUntil(w, 120, () => inc.done, [u1, u2])).toBe(true);
    expect(w.a.patrols.openCalls()).toEqual([]);
  }, 120_000);

  it('an officer who drives up to a scene with a call open joins it, and the unit that was coming is freed', () => {
    const w = world();
    stand(w.ada.driver, w.seg, 9000, 2);
    place(w, 'u2', w.seg, 4000);
    const u1 = place(w, 'u1', w.seg, 10500);
    away(w, 'u3');
    const inc = breakdown(w, 12000);
    w.net.run(1);
    expect(inc.police).toBe(u1); // the scene has its own unit; the officer is too far back to be at it
    expect(control(w, w.ca, true)).toBe(true);
    expect(w.a.patrols.openCalls().length).toBe(2);
    expect(unit(w, 'u2').task).toBe('assigned');
    stand(w.ada.driver, w.seg, 11650, 2); // now at the scene
    w.net.run(PATROL_AI.beatMs / 1000 + 1);
    expect(w.a.patrols.openCalls()).toMatchObject([{ incident: inc.id, unit: 'u1', officers: ['a1'] }]);
    expect(unit(w, 'u2')).toMatchObject({ task: 'patrol', call: null });
    expect(policeAt(w, inc)).toEqual([u1]);
  }, 60_000);

  it('police reach a scene about as soon with the roster as without it', () => {
    const arrival = (patrols: number, unitAt: number | null) => {
      const a = new Authority({ ...OPTS, patrols });
      a.sim.inc.spawnT = 1e9; a.sim.inc.stopT = 1e9;
      const net = new LocalNet(a);
      net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
      const seg = a.sim.net.roads.find((r) => r.name === 'Polar Express')!.f[0];
      stand(a.seat('b1')!.driver, seg, 2000, 0);
      net.run(PATROL_AI.beatMs / 1000 + 2);
      if (unitAt !== null) place({ a }, 'u1', seg, unitAt);
      const inc = breakdown({ a, seg }, 12000);
      const t0 = net.t;
      net.run(90, 1 / 30, () => inc.policeHere);
      expect(inc.policeHere).toBe(true);
      return { s: net.t - t0, unit: !!a.patrols.unitOf(inc.police) };
    };
    const main = arrival(0, null), near = arrival(1, 8000), far = arrival(1, 500);
    console.log('[#62] police on scene after', JSON.stringify({ noRoster: main.s.toFixed(1), unitNear: near.s.toFixed(1), unitFar: far.s.toFixed(1) }));
    expect(main.unit).toBe(false);
    expect(near.unit, 'a unit 4 km behind the scene is sent').toBe(true);
    expect(near.s).toBeLessThan(main.s + PATROL_AI.slackS + 2);
    expect(far.unit, 'a unit too far behind is not: a crew is brought in as before').toBe(false);
    expect(far.s).toBeLessThan(main.s + 3);
  }, 120_000);
});

describe('many officers asking at once', () => {
  it('sixteen requests in one tick open sixteen calls and search nothing; units are chosen one call a tick', () => {
    const a = new Authority({ ...OPTS, patrols: 16 });
    a.sim.inc.spawnT = 1e9; a.sim.inc.stopT = 1e9;
    const net = new LocalNet(a);
    const roads = a.sim.net.roads.filter((r) => r.f[0].kind === 'motorway' && r.f[0].len > 20000).slice(0, 4);
    const keys = Array.from({ length: 16 }, (_, i) => `o${i + 1}`);
    keys.forEach((k, i) => {
      net.connect(k, k, { station: 'kestrel', rttMs: 60 });
      const d = a.seat(k)!.driver;
      d.startDuty('patrol');
      // spread out, more than a scene apart, so every call is its own
      stand(d, roads[i % roads.length].f[0], 3000 + Math.floor(i / roads.length) * 4000, 1);
    });
    net.run(PATROL_AI.beatMs / 1000 + 6);
    expect(a.officers().filter((o) => o.road).length).toBe(16);
    let searches = 0;
    const route = a.sim.net.route.bind(a.sim.net);
    a.sim.net.route = (...args: Parameters<typeof route>) => { searches++; return route(...args); };
    for (const k of keys) expect(a.patrols.request(k)).toBeNull();
    expect(searches, 'a request searches no route').toBe(0);
    expect(a.patrols.openCalls().length).toBe(16);
    const chosen = () => a.patrols.openCalls().filter((c) => c.unit || c.state === 'unavailable').length;
    expect(chosen()).toBe(0);
    let worst = 0;
    for (let tick = 1; tick <= 16; tick++) {
      const before = searches, had = chosen();
      a.step();
      // a tick decides one call at most, with one search for each free unit at most
      expect(chosen() - had).toBeLessThanOrEqual(1);
      worst = Math.max(worst, searches - before);
    }
    console.log('[#62] 16 officers asking at once: most route searches in one tick', worst);
    expect(chosen()).toBe(16);
    // 16 units to choose from, and the few searches the traffic makes for its own ships
    expect(worst).toBeLessThanOrEqual(16 + 4);
    // every unit has one call at most
    const held = a.patrols.openCalls().map((c) => c.unit).filter(Boolean);
    expect(new Set(held).size).toBe(held.length);
  }, 60_000);
});

describe('officers who go away', () => {
  it('a disconnect frees the unit for another officer; reconnecting gets one again', () => {
    const w = world({ both: true });
    stand(w.bob.driver, w.seg, 4000, 1); // too far from ada to share her call
    const u1 = place(w, 'u1', w.seg, 9000);
    away(w, 'u2', 'u3');
    expect(control(w, w.ca, true)).toBe(true);
    expect(w.ca.backup).toMatchObject({ state: 'assigned', name: 'Unit 1' });
    w.net.disconnect('a1');
    w.net.run(PATROL_AI.beatMs / 1000 + 1);
    // her call is kept through the grace period, without a unit
    expect(w.a.patrols.openCalls()).toMatchObject([{ officers: ['a1'], unit: null, state: 'pending' }]);
    expect(unit(w, 'u1')).toMatchObject({ task: 'patrol', call: null });
    expect(u1.siren).toBe(false);
    // the unit is free for the other officer
    place(w, 'u1', w.seg, 1000);
    expect(control(w, w.cb, true)).toBe(true);
    expect(w.cb.backup).toMatchObject({ state: 'assigned', name: 'Unit 1' });
    expect(control(w, w.cb, false)).toBe(true);
    // she is back within her grace period: the call is still hers and is given a unit again
    const c = w.net.connect('a1', 'ada', { station: 'kestrel', rttMs: 60 });
    place(w, 'u1', w.seg, 9000);
    w.net.run(PATROL_AI.beatMs / 1000 + 1);
    expect(c.backup).toMatchObject({ state: 'assigned', name: 'Unit 1' });
    expect(w.a.patrols.openCalls().length).toBe(1);
  });

  it('an officer who times out never leaves a unit held', () => {
    const w = world({ graceSeconds: 20 });
    place(w, 'u1', w.seg, 12500);
    away(w, 'u2', 'u3');
    expect(control(w, w.ca, true)).toBe(true);
    expect(runUntil(w, 60, () => w.ca.backup?.state === 'arrived')).toBe(true);
    w.net.disconnect('a1');
    w.net.run(20 + PATROL_AI.beatMs / 1000 + 1);
    expect(w.a.officers()).toEqual([]);
    expect(w.a.patrols.openCalls()).toEqual([]);
    expect(w.a.patrols.states().every((u) => u.task === 'patrol' && u.call === null)).toBe(true);
    expect(w.a.patrols.stats.dropped).toBe(1);
  }, 60_000);

  it('ending the shift ends the call', () => {
    const w = world();
    place(w, 'u1', w.seg, 9000);
    away(w, 'u2', 'u3');
    expect(control(w, w.ca, true)).toBe(true);
    w.ada.driver.endDuty();
    w.net.run(PATROL_AI.beatMs / 1000 + 1);
    expect(w.a.patrols.openCalls()).toEqual([]);
    expect(unit(w, 'u1')).toMatchObject({ task: 'patrol', call: null });
    expect(w.ca.backup).toBeNull();
  });
});

describe('quiet periods and restarts', () => {
  it('covers the beats through a quiet period, the same in one step or many, and comes back on the road', () => {
    const make = () => {
      const a = new Authority({ ...OPTS });
      a.sim.inc.spawnT = 1e9; a.sim.inc.stopT = 1e9;
      const net = new LocalNet(a);
      net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
      net.run(120);
      net.disconnect('b1');
      net.run(1);
      return { a, net };
    };
    const one = make(), many = make();
    const before = one.a.patrols.coverage();
    expect(one.a.patrols.states().length).toBe(PATROL_AI.fleet);
    one.a.quietStep(3_600_000);
    for (let i = 0; i < 60; i++) many.a.quietStep(60_000);
    expect(many.a.patrols.states()).toEqual(one.a.patrols.states());
    const after = one.a.patrols.coverage();
    console.log('[#62] coverage before a quiet hour', JSON.stringify({ worstS: before.worstS, meanS: before.meanS, onRoad: before.onRoad, kept: before.kept }), 'after', JSON.stringify({ worstS: after.worstS, meanS: after.meanS, onRoad: after.onRoad, kept: after.kept }));
    // every unit is kept and still on its rounds, and no beat has gone long without one
    expect(after.kept).toBe(PATROL_AI.fleet);
    expect(after.busy).toBe(0);
    expect(after.worstS).toBeLessThan(900);
    expect(after.beats.every((b) => b.staleS < 900)).toBe(true);
    // waking: the units are back on the road where they had got to, and every police ship is one of them
    one.a.wake();
    const c = one.net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
    void c;
    one.net.run(10);
    const woke = one.a.patrols.coverage();
    expect(woke.onRoad).toBeGreaterThanOrEqual(PATROL_AI.fleet - 4);
    for (const v of one.a.sim.traffic.vs) if (v.type === 'police' && !v.dead) expect(one.a.patrols.unitOf(v)).not.toBeNull();
  }, 120_000);

  it('a restart during a backup call brings the call back and gives it a unit; with no officer it ends', () => {
    const w = world({ graceSeconds: 30 });
    place(w, 'u1', w.seg, 9000);
    away(w, 'u2', 'u3');
    expect(control(w, w.ca, true)).toBe(true);
    expect(unit(w, 'u1').task).toBe('assigned');
    const cp = JSON.parse(JSON.stringify(w.a.checkpoint()));
    expect(cp.systems.patrols.calls).toEqual([{ id: 1, officers: ['a1'] }]);

    for (const returns of [true, false]) {
      const b = new Authority({ ...OPTS, patrols: 3, graceSeconds: 30 });
      b.sim.inc.spawnT = 1e9; b.sim.inc.stopT = 1e9;
      b.restore(JSON.parse(JSON.stringify(cp)));
      // the call is hers still, waiting; no unit is held by it
      expect(b.patrols.openCalls()).toMatchObject([{ id: 1, officers: ['a1'], unit: null, state: 'pending' }]);
      expect(b.patrols.states().every((u) => u.task === 'patrol' && u.call === null)).toBe(true);
      const net = new LocalNet(b);
      if (returns) {
        const c = net.connect('a1', 'ada', { station: 'kestrel', rttMs: 60 });
        net.run(PATROL_AI.beatMs / 1000 + 2);
        place({ a: b }, 'u1', b.seat('a1')!.driver.veh.seg, Math.max(100, b.seat('a1')!.driver.veh.s - 4000));
        net.run(PATROL_AI.beatMs / 1000 + 1);
        expect(c.backup).toMatchObject({ state: 'assigned', name: 'Unit 1' });
        expect(b.patrols.openCalls().length).toBe(1);
      } else {
        net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 }); // somebody is playing, so time runs
        net.run(30 + PATROL_AI.beatMs / 1000 + 2);
        expect(b.patrols.openCalls()).toEqual([]);
        expect(b.patrols.states().every((u) => u.task === 'patrol' && u.call === null)).toBe(true);
      }
    }
  }, 60_000);

  it('a restart during a live accident frees the unit and leaves the driver able to drive', () => {
    const w = world();
    stand(w.bob.driver, w.seg, 12000, 1);
    const u1 = place(w, 'u1', w.seg, 9500);
    away(w, 'u2', 'u3');
    const inc = w.a.sim.inc.playerBreakdown(w.B)!;
    expect(inc).toBeTruthy();
    expect(runUntil(w, 20, () => inc.police === u1)).toBe(true);
    expect(unit(w, 'u1').task).toBe('assigned');
    const cp = JSON.parse(JSON.stringify(w.a.checkpoint()));

    const b = new Authority({ ...OPTS, patrols: 3 });
    b.sim.inc.spawnT = 1e9; b.sim.inc.stopT = 1e9;
    b.restore(cp);
    expect(b.patrols.openCalls()).toEqual([]);
    expect(b.patrols.states().every((u) => u.task === 'patrol' && u.call === null)).toBe(true);
    const net = new LocalNet(b);
    const c = net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
    net.run(2);
    const rig = b.seat('b1')!.driver.veh;
    expect(b.sim.inc.playerIncident(rig)).toBeNull();
    expect(rig.state).toBe('drive');
    c.control({ k: 'speed', n: 3 });
    net.run(0.6);
    if (b.seat('b1')!.driver.st.braking) { c.control({ k: 'brake' }); net.run(0.6); }
    net.run(12);
    const d = b.seat('b1')!.driver;
    console.log('[#62] after a restart mid-accident', JSON.stringify({ state: rig.state, pstate: d.pstate, mode: d.st.mode, braking: d.st.braking, set: d.st.speedSet, v: Math.round(rig.v), fuel: d.st.fuel, held: d.held, refused: c.stats.refusedCodes }));
    expect(rig.v, 'the driver is not left stuck').toBeGreaterThan(40);
    // the roster carries on: units back on the road
    expect(b.patrols.coverage().onRoad).toBeGreaterThan(0);
  }, 60_000);

  it('a save from before the roster loads, with a fresh roster', () => {
    const a = new Authority({ ...OPTS });
    const cp = JSON.parse(JSON.stringify(a.checkpoint()));
    delete cp.systems.patrols;
    const b = new Authority({ ...OPTS });
    expect(() => b.restore(cp)).not.toThrow();
    expect(b.patrols.states().length).toBe(PATROL_AI.fleet);
    expect(b.patrols.states().every((u) => u.task === 'patrol')).toBe(true);
    expect(b.sim.traffic.ambientPolice).toBe(false);
  });
});
