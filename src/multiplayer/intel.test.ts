/**
 * Sightings, registrations and speed cameras (#65, docs/intel.md): #37's camera rule, one fine for one crossing whatever
 * the cab and however often it is met; sightings that say little, age and never follow a ship; a registration that says
 * the same of a guilty ship as of an innocent one; and nothing of any of it sent to anyone but the officer.
 */
import { describe, expect, it } from 'vitest';
import type { Camera } from '../network';
import { Rng } from '../sim/rng';
import { CAMERA, LOOKUP, SIGHTING, UNKNOWN, cameraLine, compare, freshness, type Registration, type Sighting } from '../sim/sightings';
import { STEP, type SimEvent } from '../sim/sim';
import { emptyRoads, put } from '../sim/patrol-testkit';
import type { Job } from '../sim/rules';
import { SPEEDS } from '../speeds';
import { Veh, type VType } from '../traffic';
import { Authority, type AuthorityOptions } from './authority';
import type { Outcome } from './lifecycle';
import { LocalNet } from './link';
import { netBot } from './netbot';
import { parseClientMessage, type EvWire, type ServerMsg, type Snap } from './protocol';

const seeded = (seed: number) => { const r = new Rng(seed); return () => Math.floor(r.next() * 4294967296); };
/** crime numbers that make every AI cargo ship guilty, or none (`Crime.draw`: guilty when the first is under the chance) */
const ALL = () => 0, NONE = () => 4294967295;

/** a world with only what the test places; ada is on duty, bo drives a truck */
function staged(opts: AuthorityOptions = {}) {
  const a = new Authority({ seed: 11, roadworks: false, hauliers: 0, patrols: 0, populate: false, speeders: 0, intelEntropy: seeded(3), crimeEntropy: seeded(5), ...opts });
  a.sim.inc.spawnT = 1e9;
  a.connect('cop', { name: 'ada', station: 'terra', duty: 'patrol' });
  a.connect('hauler', { name: 'bo', station: 'terra', money: 5000 });
  for (const k of ['cop', 'hauler']) { a.seat(k)!.ready = true; a.outbox(k, true); }
  a.drainOutcomes();
  const seqs: Record<string, number> = { cop: 0, hauler: 0 };
  const step = (seconds: number) => { for (let i = 0, n = Math.round(seconds / STEP); i < n; i++) a.step(); };
  return {
    a, step,
    cam: (limit: number): Camera => a.sim.net.cameras.find((c) => c.seg.limitAt(c.s) === limit)!,
    drv: (k: string) => a.seat(k)!.driver,
    /** one control; what the sender is then sent */
    send(k: string, act: object): { why: string | null; ev: EvWire[]; raw: string } {
      const seq = ++seqs[k], r = a.receive(k, JSON.stringify({ t: 'in', seq, tick: a.tick, a: act }));
      expect(r.ok, JSON.stringify(act)).toBe(true);
      for (let i = 0; i < 5 && a.seat(k)!.acked < seq; i++) a.step();
      const out = JSON.parse(JSON.stringify(a.outbox(k, true))) as ServerMsg[];
      const no = out.find((m) => m.t === 'refused' && m.seq === seq) as { why: string } | undefined;
      return { why: no?.why ?? null, ev: out.flatMap((m) => (m.t === 'snap' ? m.ev : [])), raw: JSON.stringify(out) };
    },
    npc(type: VType, cam: { seg: Camera['seg'] }, s: number, lane: number, v: number): Veh {
      const o = a.sim.traffic.add(type, cam.seg, s, lane, v);
      o.vDes = v; o.haste = 2; o.age = 8; o.alpha = 1; o.lcCool = 1e9; o.dest = 'vesta';
      return o;
    },
  };
}
const fines = (o: Outcome[]) => o.filter((x) => x.t === 'money' && x.reason === 'fine');

describe('speed cameras', () => {
  emptyRoads();
  /** bo passes a camera at `v`, with `cab` upgrades */
  function pass(limit: number, v: number, cab = 0) {
    const w = staged(), cam = w.cam(limit), d = w.drv('hauler');
    d.st.up.cab = cab; d.refreshRig();
    put(d, cam.seg, cam.s - 200, 1, v); d.drain();
    // held at that speed: what is under test is the camera, not how fast a truck can go
    for (let i = 0; i < 100; i++) { d.veh.v = v; w.a.step(); }
    return { ...w, cam, d };
  }

  it('fine a driver 100 once, over the posted limit and the tolerance, whatever cab they have', () => {
    const at = SPEEDS[4] + CAMERA.tolerance;
    for (const cab of [0, 1, 2]) {
      const over = pass(4, at + 5, cab), charged = fines(over.a.drainOutcomes());
      expect(charged, `cab ${cab}`).toHaveLength(1);
      expect(charged[0]).toMatchObject({ key: 'hauler', amount: -100, reason: 'fine', contractId: null });
      expect(over.d.st.money).toBe(4900);
      expect(over.d.st.fines).toBe(100);
      // they drive on: a camera pulls nobody over in a shared world
      expect(over.d.pstate).toBe('drive');
      expect(over.a.intel.sightingsFor('cop')).toHaveLength(1);
      expect(over.a.intel.sightingsFor('cop')[0]).toMatchObject({ source: 'camera', limit: SPEEDS[4], x: Math.round(over.cam.x), dest: null });
      expect(Math.abs(over.a.intel.sightingsFor('cop')[0].speed! - (at + 5))).toBeLessThan(3);
      const under = pass(4, at - 5, cab);
      expect(fines(under.a.drainOutcomes()), `cab ${cab}`).toHaveLength(0);
      expect(under.d.st.money).toBe(5000);
      expect(under.a.intel.sightingsFor('cop')).toHaveLength(0);
    }
  });

  it('tell the driver plainly, with the amount and the limit, and tell nobody else', () => {
    const w = pass(4, 330), out = JSON.parse(JSON.stringify(w.a.outbox('hauler', true))) as ServerMsg[];
    const e = out.flatMap((m) => (m.t === 'snap' ? m.ev : [])).filter((x) => x.kind === 'camera');
    expect(e).toEqual([{ kind: 'camera', fine: 100, speed: expect.any(Number), limit: SPEEDS[4] }]);
    expect(cameraLine({ fine: 100, speed: 330, limit: SPEEDS[4] })).toBe('Speed camera: 100 fine. You were doing 1485 km/h where the limit is 1260 km/h.');
    expect(JSON.stringify(w.a.outbox('cop', true))).not.toContain('"camera","fine"');
  });

  it('never take more than a driver has', () => {
    const w = staged(), cam = w.cam(4), d = w.drv('hauler');
    d.st.money = 30; w.a.seat('hauler')!.moneySeen = 30;
    put(d, cam.seg, cam.s - 100, 1, 330);
    for (let i = 0; i < 60; i++) { d.veh.v = 330; w.a.step(); }
    expect(d.st.money).toBe(0);
    expect(fines(w.a.drainOutcomes())).toMatchObject([{ amount: -30 }]);
  });

  it('charge one crossing once through a reconnect, a rig put back, and a restart', () => {
    const w = pass(4, 330), { a, cam, d } = w;
    const first = fines(a.drainOutcomes());
    expect(first).toHaveLength(1);
    // the crossing is in the very seat the fine is committed with
    expect(first[0].seat!.camera).toMatchObject({ id: cam.id });
    expect(first[0].seat!.st.money).toBe(4900);
    a.disconnect('hauler'); a.connect('hauler', { name: 'bo' });
    // back where it was a moment ago, as after a correction: the same crossing
    put(d, cam.seg, cam.s - 50, 1, 330);
    for (let i = 0; i < 30; i++) { d.veh.v = 330; a.step(); }
    expect(fines(a.drainOutcomes())).toHaveLength(0);
    const b = new Authority({ seed: 11, roadworks: false, hauliers: 0, patrols: 0, populate: false });
    b.restore(JSON.parse(JSON.stringify(a.checkpoint())));
    b.connect('hauler', { name: 'bo' });
    const e = b.seat('hauler')!.driver, again = b.sim.net.cameras.find((c) => c.id === cam.id)!;
    put(e, again.seg, again.s - 50, 1, 330);
    for (let i = 0; i < 30; i++) { e.veh.v = 330; b.step(); }
    expect(fines(b.drainOutcomes())).toHaveLength(0);
    expect(e.st.money).toBe(4900);
    // driving round and past it again is another offence
    b.seat('hauler')!.odo += 5000;
    put(e, again.seg, again.s - 50, 1, 330);
    for (let i = 0; i < 30; i++) { e.veh.v = 330; b.step(); }
    expect(fines(b.drainOutcomes())).toHaveLength(1);
  });

  it('leave a police shift alone, and an AI patrol does not stop a driver for the same burst of speed', () => {
    const w = staged(), cam = w.cam(4), cop = w.drv('cop'), d = w.drv('hauler');
    put(cop, cam.seg, cam.s - 100, 2, 340);
    for (let i = 0; i < 40; i++) { cop.veh.v = 340; w.a.step(); }
    expect(fines(w.a.drainOutcomes())).toHaveLength(0);
    expect(w.a.intel.sightingsFor('cop')).toHaveLength(0);
    d.st.warned = true; d.policeCool = 0;
    put(d, cam.seg, cam.s - 100, 1, 330);
    const patrol = w.npc('police', cam, cam.s + 100, 3, 330);
    for (let i = 0; i < 150; i++) { d.veh.v = 330; patrol.v = 330; w.a.step(); }
    expect(Math.hypot(patrol.x - d.veh.x, patrol.y - d.veh.y)).toBeLessThan(650);
    expect(d.pstate).toBe('drive');
    expect(fines(w.a.drainOutcomes())).toHaveLength(1);
  });

  it('record an AI ship as they do a driver, and pay no officer', () => {
    const w = pass(4, 330);
    const v = w.npc('tanker', w.cam, w.cam.s - 100, 2, 330);
    for (let i = 0; i < 60; i++) { v.v = 330; w.a.step(); }
    const [ai, human] = w.a.intel.sightingsFor('cop');
    expect(ai.desc.kind).toBe('tanker'); expect(human.desc.kind).toBe('rig');
    expect(Object.entries(ai).map(([k, x]) => `${k}:${typeof x}`)).toEqual(Object.entries(human).map(([k, x]) => `${k}:${typeof x}`));
    expect(w.a.drainOutcomes().filter((o) => o.key === 'cop')).toEqual([]);
  });
});

describe('sightings', () => {
  emptyRoads();
  /** a road with ships on it and ada on patrol, run until a report has come in */
  function patrolled(opts: AuthorityOptions = {}, seconds = 100) {
    const w = staged(opts), cam = w.cam(5);
    put(w.drv('cop'), cam.seg, 1500, 1, 0, 1); w.drv('cop').st.braking = true;
    const kinds: VType[] = ['van', 'rig', 'tanker', 'long', 'train'];
    const ships = kinds.map((k, i) => w.npc(k, cam, 2500 + i * 300, i % 3, 0));
    for (const s of ships) s.aMax = 0;
    w.step(seconds);
    return { ...w, ships, road: cam };
  }

  it('say little: some of the plate, one part left out, a rounded place, and no ship id', () => {
    const w = patrolled(), list = w.a.intel.sightingsFor('cop');
    expect(list.length).toBeGreaterThan(0);
    for (const s of list) {
      expect(s.source).toBe('report');
      const known = [...s.desc.plate].filter((c) => c !== UNKNOWN).length, gaps = [s.desc.kind, s.desc.colour, s.desc.trailers].filter((x) => x === null).length;
      expect([known, gaps]).toEqual(known ? [3, 1] : [0, 0]);
      expect(s.speed).toBeNull();
      expect(Object.keys(s).sort()).toEqual(['atMs', 'desc', 'dest', 'h', 'id', 'limit', 'pinned', 'road', 'source', 'speed', 'towards', 'x', 'y']);
      const p = w.road.seg.path.at(Math.round(2900 / SIGHTING.roundTo) * SIGHTING.roundTo);
      expect(Math.hypot(s.x - p.x, s.y - p.y)).toBeLessThan(1100);
    }
  });

  it('age, never move with the ship, and go at three minutes, pinned or not', () => {
    const w = patrolled(), s = w.a.intel.sightingsFor('cop')[0], was = JSON.stringify({ ...s, pinned: true });
    expect(w.a.intel.pin('cop', s.id, true)).toBe(true);
    // every ship drives away, and one is gone altogether: the sighting says what it said
    for (const v of w.ships) { v.aMax = 90; v.vDes = 300; }
    w.ships[1].dead = true;
    const age = () => w.a.worldMs() - s.atMs;
    expect(freshness(s, s.atMs + SIGHTING.freshMs - 1)).toBe('fresh');
    expect(freshness(s, s.atMs + SIGHTING.freshMs)).toBe('stale');
    while (age() < SIGHTING.goneMs - 1000) {
      w.step(5);
      const now = w.a.intel.sightingsFor('cop').find((x) => x.id === s.id);
      if (age() < SIGHTING.goneMs) { expect(JSON.stringify(now)).toBe(was); expect(w.a.intel.sightingsFor('cop')[0].id).toBe(s.id); }
    }
    w.step(5);
    expect(w.a.intel.sightingsFor('cop').some((x) => x.id === s.id)).toBe(false);
  });

  it('are pinned and dismissed by one officer for themselves, and only those shown', () => {
    const w = patrolled(), s = w.a.intel.sightingsFor('cop')[0];
    expect(w.send('cop', { k: 'pin', id: s.id, on: true }).why).toBeNull();
    expect(w.a.intel.sightingsFor('cop').find((x) => x.id === s.id)!.pinned).toBe(true);
    expect(w.a.intel.sightingsFor('other').find((x) => x.id === s.id)!.pinned).toBe(false);
    expect(w.send('cop', { k: 'dismiss', id: s.id }).why).toBeNull();
    expect(w.a.intel.sightingsFor('cop').some((x) => x.id === s.id)).toBe(false);
    expect(w.a.intel.sightingsFor('other').some((x) => x.id === s.id)).toBe(true);
    for (const act of [{ k: 'pin', id: s.id, on: true }, { k: 'dismiss', id: 999_999 }]) expect(w.send('cop', act).why).toBe('that sighting is gone');
    // a trucker cannot, and is told nothing by trying
    for (const act of [{ k: 'pin', id: s.id, on: true }, { k: 'dismiss', id: s.id }, { k: 'lookup', ship: w.ships[0].id }]) {
      const r = w.send('hauler', act);
      expect(r.why).toBe('only an officer on duty can use police controls');
      expect(r.raw).not.toMatch(/"intel"|"reg"|"plate"/);
    }
  });

  it('are about a guilty ship half the time, and about an honest one otherwise', () => {
    // two worlds' worth of reports, with half the ships guilty
    let bad = 0, n = 0;
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const w = patrolled({ intelEntropy: seeded(seed) }, 1);
      const honest = w.ships.slice(0, 3);
      for (const v of w.ships) Object.assign(w.a.crime.identityOf(v)!, { guilty: !honest.includes(v) });
      const seen = new Set<object>(), pending = (w.a.intel as unknown as { due: { s: { ship: Veh } }[] });
      for (let i = 0; i < 900; i++) {
        w.step(1);
        for (const d of pending.due) if (!seen.has(d)) { seen.add(d); n++; if (!honest.includes(d.s.ship)) bad++; }
      }
    }
    expect(n).toBeGreaterThan(100);
    expect(bad / n).toBeGreaterThan(0.35); expect(bad / n).toBeLessThan(0.65);
  }, 60_000);

  it('say nothing of a human driver’s load: a smuggler and an honest driver are reported alike, and as often as any ship', () => {
    const reports = (smuggler: string, honest: string) => {
      const w = patrolled({ intelEntropy: seeded(3) }, 1), { a, ships } = w, seg = w.road.seg;
      a.connect('second', { name: 'cat', station: 'kestrel' });
      put(w.drv('hauler'), seg, 5000, 0, 0, 0); put(w.drv('second'), seg, 5600, 1, 0, 0);
      const job = { from: 'harbor', to: 'aurum', cargo: 'Gold ×2', stage: 'deliver' };
      w.drv(smuggler).st.job = { ...job, illegal: { source: 'market', goods: 'contraband' } } as unknown as Job;
      w.drv(honest).st.job = { ...job } as unknown as Job;
      ships.forEach((v, i) => Object.assign(a.crime.identityOf(v)!, { guilty: i < 2 }));
      const intel = a.intel as unknown as { due: { s: { ship: Veh; dest: string | null } }[]; tip(now: number): void }, who: string[] = [];
      for (let i = 0; i < 20_000; i++) {
        intel.due = []; intel.tip(a.worldMs());
        const v = intel.due[0].s.ship;
        who.push(v === w.drv('hauler').veh ? 'hauler' : v === w.drv('second').veh ? 'second' : ships.indexOf(v) < 2 ? 'guilty' : 'honest');
      }
      return who;
    };
    const one = reports('hauler', 'second'), share = (k: string) => one.filter((x) => x === k).length / one.length;
    // two drivers and five AI ships: a seventh each, whoever smuggles; the reports about AI ships are half and half
    expect(share('hauler')).toBeCloseTo(1 / 7, 1); expect(share('second')).toBeCloseTo(1 / 7, 1);
    expect(share('hauler') / (share('hauler') + share('second'))).toBeGreaterThan(0.47);
    expect(share('hauler') / (share('hauler') + share('second'))).toBeLessThan(0.53);
    expect(share('guilty') / (share('guilty') + share('honest'))).toBeCloseTo(0.5, 1);
    // and with the loads the other way round, every report is about the same ship as before
    expect(reports('second', 'hauler')).toEqual(one);
  }, 60_000);

  it('are kept through a restart with their pins, and an older save starts with none', () => {
    const w = patrolled(), s = w.a.intel.sightingsFor('cop')[0];
    w.a.intel.pin('cop', s.id, true);
    const list = w.a.intel.sightingsFor('cop'), cp = JSON.parse(JSON.stringify(w.a.checkpoint()));
    const b = new Authority({ seed: 11, roadworks: false, hauliers: 0, patrols: 0, populate: false });
    b.restore(cp);
    expect(b.intel.sightingsFor('cop')).toEqual(list);
    delete cp.systems.intel; for (const seat of cp.seats) delete seat.camera;
    const c = new Authority({ seed: 11, roadworks: false, hauliers: 0, patrols: 0, populate: false });
    expect(() => c.restore(cp)).not.toThrow();
    expect(c.intel.sightingsFor('cop')).toEqual([]);
  });
});

describe('a registration lookup', () => {
  emptyRoads();
  function nearby(opts: AuthorityOptions = {}) {
    const w = staged(opts), cam = w.cam(5), cop = w.drv('cop');
    put(cop, cam.seg, 4000, 1, 0, 1); cop.st.braking = true;
    const v = w.npc('rig', cam, 4300, 1, 0); v.aMax = 0;
    w.step(0.1);
    return { ...w, seg: cam.seg, cop, v, ask: (id: number) => { w.step(LOOKUP.everyMs / 1000); return w.send('cop', { k: 'lookup', ship: id }); } };
  }
  const reg = (ev: EvWire[]) => (ev.find((e) => e.kind === 'lookup') as { ship: number; reg: Registration | null } | undefined);

  it('gives the plate, looks, keeper and speeding of a ship nearby, and names a driver by their public name', () => {
    const w = nearby(), r = reg(w.ask(w.v.id).ev)!;
    expect(r.ship).toBe(w.v.id);
    expect(r.reg).toMatchObject({ kind: 'rig', trailers: 1, offences: [] });
    expect(r.reg!.plate).toMatch(/^[A-Z]{2}\d{3}[A-Z]$/);
    expect(reg(w.ask(w.v.id).ev)!.reg).toEqual(r.reg);
    expect(w.a.intel.lookupsOf('cop').map((l) => [l.ship, l.plate])).toEqual([[w.v.id, r.reg!.plate], [w.v.id, r.reg!.plate]]);
    const d = w.drv('hauler');
    put(d, w.seg, 4200, 2, 0, 1); d.st.braking = true;
    const ans = w.ask(d.veh.id);
    expect(reg(ans.ev)!.reg).toMatchObject({ kind: 'rig', keeper: 'bo' });
    // the account key is never sent
    expect(ans.raw).not.toContain('hauler"');
  });

  it('answers every ship it will not look up in the same way', () => {
    const w = nearby(), far = w.npc('rig', { seg: w.seg }, 4900, 1, 0), taxi = w.npc('taxi', { seg: w.seg }, 4250, 2, 0);
    far.aMax = taxi.aMax = 0;
    // on the other side of the road, beside the officer
    const at = w.a.sim.traffic.acrossAt(w.seg, w.cop.veh.x, w.cop.veh.y)!, against = w.npc('rig', { seg: at.seg }, at.s, 0, 0); against.aMax = 0;
    w.step(0.1);
    expect(Math.hypot(against.x - w.cop.veh.x, against.y - w.cop.veh.y)).toBeLessThan(LOOKUP.range);
    const said = [far.id, taxi.id, against.id, w.drv('cop').veh.id, 987_654_321].map((id) => { const r = w.ask(id); expect(r.why).toBeNull(); return { ...reg(r.ev)!, ship: 0 }; });
    expect(new Set(said.map((x) => JSON.stringify(x)))).toEqual(new Set([JSON.stringify({ kind: 'lookup', ship: 0, reg: null })]));
    expect(w.a.intel.lookupsOf('cop')).toEqual([]);
    // one at a time
    w.ask(w.v.id);
    expect(w.send('cop', { k: 'lookup', ship: w.v.id }).why).toBe('wait a moment before checking another ship');
  });

  it('says the same, at the same moment, of a guilty ship and an innocent one', () => {
    const answer = (crimeEntropy: () => number) => {
      Veh.NID = 1;
      const w = nearby({ crimeEntropy }), guilty = w.a.crime.identityOf(w.v)!.guilty, t0 = w.a.tick, r = w.ask(w.v.id);
      return { guilty, raw: r.raw, ticks: w.a.tick - t0 };
    };
    const bad = answer(ALL), good = answer(NONE);
    expect([bad.guilty, good.guilty]).toEqual([true, false]);
    expect(bad.ticks).toBe(good.ticks);
    expect(bad.raw).toBe(good.raw);
    expect(bad.raw).toContain('"plate"');
  });

  it('fits an innocent ship to a sighting as readily as a criminal one: a match, speeding or not, proves nothing', () => {
    const w = staged(), cam = w.cam(5);
    put(w.drv('cop'), cam.seg, cam.s - 100, 1, 0, 1); w.drv('cop').st.braking = true;
    // a speeding civilian and a law-abiding smuggler, alike to look at
    const civilian = w.npc('rig', cam, cam.s - 90, 1, 380), smuggler = w.npc('rig', cam, cam.s - 300, 2, 200);
    civilian.variant = smuggler.variant = 3;
    Object.assign(w.a.crime.identityOf(civilian)!, { guilty: false, hidden: null }); Object.assign(w.a.crime.identityOf(smuggler)!, { guilty: true });
    for (let i = 0; i < 20; i++) { civilian.v = 380; w.a.step(); }
    const [s] = w.a.intel.sightingsFor('cop');
    expect(w.a.intel.sightingsFor('cop')).toHaveLength(1);
    const look = (v: Veh) => { v.v = 0; v.aMax = 0; w.step(LOOKUP.everyMs / 1000); return reg(w.send('cop', { k: 'lookup', ship: v.id }).ev)!.reg!; };
    const fast = look(civilian), slow = look(smuggler);
    // the innocent ship has the offence and fits in every detail; the criminal one has a clean record
    expect(compare(s.desc, fast).every((c) => c.fits)).toBe(true);
    expect(fast.offences).toMatchObject([{ speed: s.speed, limit: SPEEDS[5] }]);
    expect(s.speed).toBeGreaterThan(SPEEDS[5] + CAMERA.tolerance);
    expect(slow.offences).toEqual([]);
    // with the plate not given, both fit, and nothing on either record tells them apart
    const vague: Sighting['desc'] = { ...s.desc, plate: UNKNOWN.repeat(6) };
    for (const r of [fast, slow]) expect(compare(vague, r).map((c) => c.fits)).toEqual([null, true, true, true]);
    expect(Object.keys(fast)).toEqual(Object.keys(slow));
  });

  it('is parsed strictly', () => {
    const parse = (act: object) => parseClientMessage(JSON.stringify({ t: 'in', seq: 1, tick: 0, a: act })).ok;
    expect([{ k: 'lookup', ship: 4 }, { k: 'pin', id: 1, on: false }, { k: 'dismiss', id: 2 }].map(parse)).toEqual([true, true, true]);
    expect([{ k: 'lookup' }, { k: 'lookup', ship: '4' }, { k: 'lookup', ship: 4, vehicle: 4 }, { k: 'lookup', ship: -1 }, { k: 'pin', id: 1 }, { k: 'dismiss', id: 1.5 }, { k: 'dismiss', id: 1, on: true }].map(parse)).toEqual(Array(7).fill(false));
  });
});

describe('two clients on real roads', () => {
  /** ada patrols and bo hauls through ordinary traffic; every byte each is sent */
  function shared(crimeEntropy: () => number, seconds: number, everyone?: boolean) {
    Veh.NID = 1;
    const a = new Authority({ seed: 23, roadworks: false, patrols: 4, crimeEntropy, intelEntropy: seeded(9), underworldEntropy: seeded(2), speeders: 0.3 });
    // every AI driver a criminal, or none: the draw alone stops at each sector's share
    const of = a.crime.identityOf.bind(a.crime);
    if (everyone !== undefined) a.crime.identityOf = (v) => { const i = of(v); return i && Object.assign(i, { guilty: everyone }); };
    const net = new LocalNet(a), sent: Record<string, string[]> = { cop: [], hauler: [] };
    net.tap = (k, raw) => { sent[k].push(raw); };
    const cop = net.connect('cop', 'ada', { station: 'terra', rttMs: 60 }), hauler = net.connect('hauler', 'bo', { station: 'terra', rttMs: 60 });
    a.seat('cop')!.driver.startDuty('patrol');
    const bots = [netBot('vesta'), netBot('jove')], clients = [cop, hauler], events: SimEvent[] = [];
    let next = 5;
    const run = (secs: number) => net.run(secs, 1 / 30, () => {
      clients.forEach((c, i) => { const ev: SimEvent[] = c.driver.drain(); if (!i) events.push(...ev); c.sim.events.length = 0; bots[i](c, ev); });
      if (net.t < next) return;
      next = net.t + 2.5;
      const p = cop.driver.veh, o = cop.sim.traffic.vs.filter((v) => v !== p && ['van', 'rig', 'long', 'tanker', 'train'].includes(v.type)).sort((x, y) => Math.hypot(x.x - p.x, x.y - p.y) - Math.hypot(y.x - p.x, y.y - p.y))[0];
      if (o && cop.driver.duty) cop.control({ k: 'lookup', ship: o.id });
    });
    run(seconds);
    return { a, net, sent, cop, hauler, events, run };
  }

  it('only the officer is told, a sighting cannot be acted on as a ship, and it all goes with the shift', () => {
    const w = shared(seeded(4), 150);
    expect(w.cop.intel!.sightings.length).toBeGreaterThan(0);
    expect(w.cop.intel!.sightings).toEqual(w.a.intel.sightingsFor('cop'));
    expect(w.events.filter((e) => e.kind === 'lookup' && e.reg).length).toBeGreaterThan(0);
    expect(w.hauler.intel).toBeNull();
    const trucker = w.sent.hauler.join('\n'), officer = w.sent.cop.join('\n');
    expect(w.sent.hauler.length).toBeGreaterThan(1000);
    for (const word of ['"intel"', 'sighting', '"plate"', '"lookup"', '"reg"', 'keeper']) expect(trucker.includes(word), word).toBe(false);
    for (const word of ['guilty', 'nerve', 'personality', 'manifest', '"hidden"', 'crime']) expect((trucker + officer).includes(word), word).toBe(false);
    // the marker's numbers are not a ship's: nothing that takes a ship id accepts a sighting's id as one
    const ids = new Set(w.a.sim.traffic.vs.map((v) => v.id));
    for (const s of w.cop.intel!.sightings) if (!ids.has(s.id)) expect(w.a.intel.lookup('x', w.a.seat('cop')!.driver.veh, s.id)).toBeNull();
    // off duty, the sightings are gone from the client and are not sent
    const from = w.sent.cop.length;
    w.a.seat('cop')!.driver.endDuty();
    w.run(2);
    expect(w.cop.intel).toBeNull();
    expect(w.sent.cop.slice(from + 5).join('')).not.toContain('"intel"');
  }, 120_000);

  it('neither can tell a world of criminals from a world of honest drivers by a single byte', () => {
    const bad = shared(ALL, 100, true), good = shared(NONE, 100, false);
    for (const [w, is] of [[bad, true], [good, false]] as const) { const all = w.a.crime.all().map((x) => w.a.crime.identityOf(x.veh)!.guilty); expect(all.length).toBeGreaterThan(40); expect(new Set(all)).toEqual(new Set([is])); }
    expect(bad.a.intel.sightingsFor('cop').length).toBeGreaterThan(0);
    // (road joins are numbered on across worlds made in one run, and a contract's id is a random one)
    const plain = (l: string[]) => l.map((m) => m.replace(/"route":\[[^\]]*\]/g, '"route"').replace(/"trans":\d+/g, '"trans"').replace(/c_[0-9a-f-]{36}/g, 'c_'));
    for (const k of ['cop', 'hauler']) {
      expect(bad.sent[k].length).toBe(good.sent[k].length);
      const x = plain(bad.sent[k]), y = plain(good.sent[k]);
      const i = x.findIndex((m, j) => m !== y[j]), at = i < 0 ? 0 : [...x[i]].findIndex((c, j) => c !== y[i][j]);
      expect(i < 0 ? '' : `message ${i}: ${x[i].slice(Math.max(0, at - 80), at + 60)} / ${y[i].slice(Math.max(0, at - 80), at + 60)}`, k).toBe('');
    }
  }, 240_000);
});

describe('AI ships that speed', () => {
  it('are the share asked for, are caught by cameras, and are guilty no more often than the rest', () => {
    const a = new Authority({ seed: 5, roadworks: false, populate: false, hauliers: 0, patrols: 0, speeders: 0.04, crimeEntropy: seeded(12) });
    const seg = a.sim.net.cameras[0].seg, all: { fast: boolean; guilty: boolean }[] = [];
    for (let i = 0; i < 8000; i++) {
      const v = a.sim.traffic.add('rig', seg, 1000, 0, 200);
      a.intel.step(0);
      all.push({ fast: v.haste > 1, guilty: a.crime.identityOf(v)!.guilty });
      v.dead = true; v.seg.veh.length = 0; a.sim.traffic.vs.length = 0;
    }
    const fast = all.filter((x) => x.fast), share = (l: typeof all) => l.filter((x) => x.guilty).length / l.length;
    expect(fast.length / all.length).toBeGreaterThan(0.03); expect(fast.length / all.length).toBeLessThan(0.05);
    expect(Math.abs(share(fast) - share(all))).toBeLessThan(4 * Math.sqrt(share(all) * (1 - share(all)) / fast.length));
  });
});
