/**
 * Roadside inspections (#67) on the authority with real connections: the checks and what each finds in four kinds of
 * load with either scanner, what supports an arrest, the record, interruption, handing over, a restart, and that
 * nothing sent to anybody depends on the load until a check that could find it is finished.
 */
import { describe, expect, it } from 'vitest';
import type { Contract } from '../freight';
import type { Identity } from '../crime';
import { INSPECT } from '../inspect';
import { doneLine, runningLine, type CheckKind, type DriverInspection, type OfficerInspection } from '../sim/inspection';
import { emptyRoads, npc, put } from '../sim/patrol-testkit';
import { Rng } from '../sim/rng';
import { STOP } from '../stops';
import { Veh } from '../traffic';
import { Authority, type AuthorityOptions } from './authority';
import type { NetClient } from './client';
import { LocalNet } from './link';
import { parseClientMessage } from './protocol';

emptyRoads();

const seeded = (seed: number) => { const r = new Rng(seed); return () => Math.floor(r.next() * 4294967296); };
/** a reading of this share of the scale, every time */
const reads = (x: number) => () => Math.floor(x * 4294967295);
const OPTS: AuthorityOptions = { seed: 11, roadworks: false, hauliers: 0, patrols: 0, speeders: 0 };

/** officer ada, trucker bob and, when `two`, a second officer cy, on a long empty road */
function world(o: { bobAt?: string; two?: boolean; reading?: number; graceSeconds?: number; patrols?: number } = {}) {
  Veh.NID = 1;
  const a = new Authority({ ...OPTS, patrols: o.patrols ?? 0, crimeEntropy: seeded(5), underworldEntropy: seeded(2), intelEntropy: seeded(6), inspectEntropy: reads(o.reading ?? 0.9), graceSeconds: o.graceSeconds });
  a.sim.inc.spawnT = 1e9; a.sim.inc.stopT = 1e9;
  const net = new LocalNet(a);
  const ca = net.connect('a1', 'ada', { station: 'kestrel', rttMs: 60 }), cb = net.connect('b1', 'bob', { station: o.bobAt ?? 'kestrel', rttMs: 60 });
  const cc = o.two ? net.connect('c1', 'cy', { station: 'kestrel', rttMs: 60 }) : null;
  const ada = a.seat('a1')!, bob = a.seat('b1')!, cy = o.two ? a.seat('c1')! : null;
  ada.driver.startDuty('patrol'); cy?.driver.startDuty('patrol');
  const seg = a.sim.net.roads.find((r) => r.name === 'Polar Express')!.f[0];
  put(ada.driver, seg, 8000, 1, 200, 4); ada.driver.veh.beacons = true;
  if (!o.bobAt) { put(bob.driver, seg, 2000, 0, 0, 3); bob.driver.st.braking = true; }
  if (cy) { put(cy.driver, seg, 3000, 1, 0, 0); cy.driver.st.braking = true; cy.driver.veh.beacons = true; }
  net.run(0.5);
  return { a, net, ca, cb, cc, ada, bob, cy, seg };
}
type World = ReturnType<typeof world>;
const send = (w: World, c: NetClient, a: Parameters<NetClient['control']>[0]) => {
  const before = c.stats.refused;
  c.driver.events.length = 0;
  c.control(a); w.net.run(0.4);
  return c.stats.refused === before;
};
const refusal = (c: NetClient) => (c.driver.events.filter((e) => e.kind === 'toast').pop() as { msg: string } | undefined)?.msg ?? '';
const off = (w: World) => w.ca.inspect as OfficerInspection;
const drv = (w: World) => w.cb.inspect as DriverInspection;
const rec = (w: World) => w.a.stops.records()[0];

/** an officer's car standing on the shoulder just behind `v` */
function park(w: World, v: Veh, who = w.ada, gap = 30) { put(who.driver, w.seg, v.s - v.totLen - gap, w.seg.lanes, 0, 0); who.driver.st.braking = true; who.driver.veh.emergency = true; }
/** `v` ordered to stop and standing in its place, with ada parked behind it */
function halt(w: World, v: Veh) {
  put(w.ada.driver, w.seg, v.s - 260, 1, 200, 4);
  expect(send(w, w.ca, { k: 'stop', ship: v.id, dir: 'nearest' })).toBe(true);
  for (let i = 0; i < 200 && rec(w).target.kind === 'ai' && rec(w).state === 'ordered'; i++) w.net.run(0.1);
  const s = rec(w).place!.s0 + 200;
  if (v.isPlayer) { put(w.bob.driver, w.seg, s, w.seg.lanes, 0, 0); w.bob.driver.st.braking = true; }
  else { v.s = s; v.lane = w.seg.lanes; v.lat = w.seg.laneLat(v.lane); v.v = 0; v.pend = null; v.state = 'stopped'; v.stopT = 1e9; v.resetTrail(); }
  park(w, v); w.net.run(0.4);
  expect(rec(w).state).toBe('stopped');
}
/** an AI rig with the load the test wants, stopped at the roadside */
function ship(w: World, id: Partial<Identity> = {}): Veh {
  const v = npc(w.a.sim, w.seg, 8250, 1, 'rig', 200);
  Object.assign(w.a.crime.identityOf(v)!, { guilty: false, personality: 'calculating', nerve: 0.5, manifest: { label: 'Food ×4', qty: 4 }, hidden: null, value: 0, ...id });
  halt(w, v);
  return v;
}
/** bob's rig with a load, stopped at the roadside */
function rig(w: World, c: Partial<Contract> | null) {
  const f = w.a.freight, real = f.contractOf.bind(f);
  f.contractOf = (h) => (h === 'b1' && c ? { id: 'load-1', holder: 'b1', status: 'loaded', from: 'harbor', to: 'aurum', commodity: 'food', qty: 4, ...c } as Contract : real(h));
  put(w.bob.driver, w.seg, 8300, 1, 200, 3); w.net.run(0.3);
  halt(w, w.bob.driver.veh);
}
/** run a check to its end */
function check(w: World, k: CheckKind, c = w.ca) {
  expect(send(w, c, { k: 'check', check: k }), refusal(c)).toBe(true);
  w.net.run(INSPECT.seconds[k] + 0.5);
  return (c.inspect as OfficerInspection).done.find((d) => d.check === k);
}
const backup = (w: World, v: Veh) => {
  const u = npc(w.a.sim, w.seg, v.s - 250, w.seg.lanes, 'police', 0);
  u.state = 'stopped'; u.stopT = 1e9;
  w.a.patrols.states = () => [{ id: 'p1' }] as never; w.a.patrols.vehOf = () => (u.dead ? null : u);
  return u;
};

const PERMITS = { label: 'Blank permits ×3', qty: 3 };
const LOADS: Record<'genuine' | 'short' | 'forged' | 'hidden', Partial<Identity>> = {
  genuine: {},
  short: { guilty: true, hidden: { label: 'Food ×3', qty: 3 }, short: true, value: 400 },
  forged: { guilty: true, personality: 'nervous', hidden: PERMITS, value: 1500 },
  hidden: { guilty: true, personality: 'calculating', nerve: 1, hidden: PERMITS, value: 100 },
};

describe('the wire', () => {
  it('parses the three controls and nothing else', () => {
    const ok = (a: object) => parseClientMessage(JSON.stringify({ t: 'in', seq: 1, tick: 1, a })).ok;
    for (const a of [{ k: 'check', check: 'papers' }, { k: 'check', check: 'deep' }, { k: 'handOver', on: true }, { k: 'takeOver', ship: 4 }]) expect(ok(a), JSON.stringify(a)).toBe(true);
    for (const a of [{ k: 'check' }, { k: 'check', check: 'guilt' }, { k: 'check', check: 'papers', ship: 1 }, { k: 'handOver' }, { k: 'handOver', on: 1 }, { k: 'takeOver' }, { k: 'takeOver', ship: 0 }]) expect(ok(a), JSON.stringify(a)).toBe(false);
  });
  it('words a check for either party', () => {
    expect(runningLine({ check: 'cargo', leftS: 7, paused: null })).toBe('Cargo check under way · 7 s');
    expect(runningLine({ check: 'scan', leftS: 7, paused: 'park nearer the vehicle' })).toBe('Scan check paused: park nearer the vehicle');
    expect(doneLine({ check: 'papers', clear: true })).toBe('Papers: clear');
  });
});

describe('the checks', () => {
  it('need the officer’s own stopped vehicle, the car beside it, and one check at a time', () => {
    const w = world({ two: true });
    expect(send(w, w.ca, { k: 'check', check: 'papers' })).toBe(false);
    expect(refusal(w.ca)).toMatch(/no vehicle stopped/);
    expect(send(w, w.cb, { k: 'check', check: 'papers' })).toBe(false);
    expect(refusal(w.cb)).toMatch(/only an officer on duty/);
    const v = ship(w);
    expect(off(w)).toMatchObject({ stop: 1, role: 'officer', running: null, done: [], registration: null, declared: null, grounds: false, can: ['papers', 'scan'], blocked: null });
    expect(send(w, w.cc!, { k: 'check', check: 'papers' })).toBe(false);
    expect(send(w, w.ca, { k: 'check', check: 'cargo' })).toBe(false);
    expect(refusal(w.ca)).toMatch(/papers first/);
    expect(send(w, w.ca, { k: 'check', check: 'deep' })).toBe(false);
    expect(refusal(w.ca)).toMatch(/inspection unit/);
    park(w, v, w.ada, INSPECT.near + 40); w.net.run(0.4);
    expect(off(w)).toMatchObject({ can: [], blocked: 'park nearer the vehicle' });
    expect(send(w, w.ca, { k: 'check', check: 'papers' })).toBe(false);
    park(w, v); w.net.run(0.3);
    expect(send(w, w.ca, { k: 'check', check: 'papers' })).toBe(true);
    expect(off(w).running).toMatchObject({ check: 'papers', paused: null });
    expect(send(w, w.ca, { k: 'check', check: 'scan' })).toBe(false);
    expect(refusal(w.ca)).toMatch(/under way/);
    w.net.run(INSPECT.seconds.papers);
    expect(send(w, w.ca, { k: 'check', check: 'papers' })).toBe(false);
    expect(refusal(w.ca)).toMatch(/is done/);
  }, 120_000);

  for (const [name, load, want] of [
    ['genuine', LOADS.genuine, { cargo: 'matches', scan: 'clear', deep: 'clear' }],
    ['short', LOADS.short, { cargo: 'more', scan: 'clear', deep: 'clear' }],
    ['forged', LOADS.forged, { cargo: 'other', scan: 'clear', deep: 'clear' }],
    ['hidden', LOADS.hidden, { cargo: 'matches', scan: 'heavy', deep: 'compartment' }],
  ] as const) {
    it(`a ${name} load: papers in order, then what each check can find`, () => {
      // a reading of 0.4: heavy over a compartment, clear over anything else
      const w = world({ reading: 0.4 }), v = ship(w, load);
      expect(check(w, 'papers')).toMatchObject({ code: 'in-order', by: 'ada' });
      // the papers show what is declared, and are in order whatever is aboard
      expect(off(w)).toMatchObject({ declared: { cargo: 'Food ×4', to: null }, registration: { plate: expect.stringMatching(/^[A-Z]{2}\d{3}[A-Z]$/) }, discrepancies: [], grounds: false });
      expect(check(w, 'scan')).toMatchObject({ code: want.scan });
      expect(off(w).grounds).toBe(false); // a heavy reading is no evidence
      expect(check(w, 'cargo')).toMatchObject({ code: want.cargo });
      backup(w, v); w.net.run(0.3);
      expect(off(w).can).toEqual(['deep']);
      expect(check(w, 'deep')).toMatchObject({ code: want.deep });
      const o = off(w), guilty = name !== 'genuine';
      expect(o.grounds).toBe(guilty);
      expect(o.discrepancies).toEqual({ genuine: [], short: ['More aboard than declared: Food ×3'], forged: ['Not on the papers: Blank permits ×3'], hidden: ['Hidden compartment: Blank permits ×3'] }[name]);
      expect(o.declared).toEqual({ cargo: 'Food ×4', to: null });
      // the record: who, when, with what, and what they found
      const r = w.a.inspect.recordOf(1)!;
      expect(r.done.map((d) => [d.check, d.by, d.name, d.vehicle])).toEqual(['papers', 'scan', 'cargo', 'deep'].map((k) => [k, 'a1', 'ada', 'patrol']));
      for (const d of r.done) expect((d.endedMs - d.startedMs) / 1000).toBeCloseTo(INSPECT.seconds[d.check], 1);
      expect(w.a.inspect.groundsOf(1).length).toBe(guilty ? 1 : 0);
      // a release is offered throughout and costs the officer nothing
      const st = JSON.stringify([w.ada.driver.st.money, w.ada.driver.st.fines]);
      expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
      expect(w.ca.inspect).toBeNull();
      expect(JSON.stringify([w.ada.driver.st.money, w.ada.driver.st.fines])).toBe(st);
      expect(rec(w)).toMatchObject({ state: 'released' });
      expect(w.a.inspect.recordOf(1)!.done.length).toBe(4); // kept with the stop
    }, 120_000);
  }

  it('a load has one reading, however often it is scanned, and some innocent ones read heavy', () => {
    const w = world({ reading: 0.1 });
    let drawn = 0;
    (w.a.inspect as unknown as { entropy: () => number }).entropy = () => { drawn++; return drawn === 1 ? 0 : 4294967295; };
    const v = ship(w);
    expect(check(w, 'scan')).toMatchObject({ code: 'heavy', text: expect.stringMatching(/inconclusive/) });
    expect(off(w).grounds).toBe(false);
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
    v.stopAt = null; v.state = 'drive'; v.lane = 1; v.lat = w.seg.laneLat(1); v.s = 8250; v.v = 200; v.resetTrail();
    halt(w, v);
    expect(off(w).stopsBefore).toBe(1); // a repeated stop is on the record
    expect(check(w, 'scan')).toMatchObject({ code: 'heavy' });
    expect(drawn).toBe(1);
  }, 120_000);

  it('no figure on an AI ship’s papers is found on short ones only', () => {
    const w = world(), honest = new Set<string>(), short = new Set<string>();
    for (let i = 0; i < 6000; i++) {
      const v = w.a.sim.traffic.add((['van', 'rig', 'tanker', 'long', 'train'] as const)[i % 5], w.seg, 1000, 0, 200), id = w.a.crime.identityOf(v)!;
      if (!id.guilty) honest.add(`${v.type} ${id.manifest.qty}`); else if (id.short) short.add(`${v.type} ${id.manifest.qty}`);
      v.dead = true; w.seg.veh = w.seg.veh.filter((x) => x !== v); w.a.sim.traffic.vs = w.a.sim.traffic.vs.filter((x) => x !== v);
    }
    expect(short.size).toBeGreaterThan(5);
    expect([...short].filter((q) => !honest.has(q))).toEqual([]);
  });

  it('a human’s load: what the papers say, and what is found', () => {
    const illicit = (o: object) => ({ illicit: { source: 'market', goods: 'contraband', risk: 2, contact: null, truth: PERMITS, declared: { label: 'Gold', qty: 5 }, manifest: 'forged', compartment: false, gain: 4, lose: 5, cancel: 1, ...o } }) as unknown as Partial<Contract>;
    const run = (c: Partial<Contract> | null) => {
      const w = world({ reading: 0.4 });
      rig(w, c); backup(w, w.bob.driver.veh);
      const codes = (['papers', 'cargo', 'scan', 'deep'] as const).map((k) => check(w, k)!.code);
      return { w, codes, o: off(w) };
    };
    const legal = run({});
    expect(legal.codes).toEqual(['in-order', 'matches', 'clear', 'clear']);
    expect(legal.o).toMatchObject({ declared: { cargo: expect.stringMatching(/×4$/), to: 'aurum' }, registration: { keeper: 'bob' }, grounds: false });
    const empty = run(null);
    expect(empty.codes).toEqual(['in-order', 'matches', 'clear', 'clear']);
    expect(empty.o.declared).toEqual({ cargo: 'No cargo', to: null });
    const waiting = run({ ...illicit({}), status: 'accepted' }); // a job whose load is not aboard yet
    expect(waiting.codes).toEqual(['in-order', 'matches', 'clear', 'clear']);
    const forged = run(illicit({}));
    expect(forged.codes).toEqual(['in-order', 'other', 'clear', 'clear']);
    expect(forged.o).toMatchObject({ declared: { cargo: 'Gold ×5' }, grounds: true });
    const short = run(illicit({ truth: { label: 'Gold', qty: 12 }, manifest: 'short' }));
    expect(short.codes).toEqual(['in-order', 'more', 'clear', 'clear']);
    expect(short.o.discrepancies).toEqual(['More aboard than declared: Gold ×7']);
    const hidden = run(illicit({ compartment: true }));
    expect(hidden.codes).toEqual(['in-order', 'matches', 'heavy', 'compartment']);
    // the driver is told whether each check was clear, and nothing of what was found or missed
    expect(drv(hidden.w)).toEqual({ stop: 1, role: 'driver', running: null, done: [{ check: 'papers', clear: true }, { check: 'cargo', clear: true }, { check: 'scan', clear: false }, { check: 'deep', clear: false }] });
  }, 240_000);
});

describe('a stopped driver’s load', () => {
  /** bob with a real black market load under forged papers, ordered to stop */
  const smuggler = () => {
    const w = world({ bobAt: 'harbor' }), job = w.bob.shady.find((j) => j.illegal!.source === 'market' && !j.locked)!;
    expect(send(w, w.cb, { k: 'accept', job: job.id, illegal: true })).toBe(true);
    expect(w.a.freight.contractOf('b1')).toMatchObject({ status: 'loaded', illicit: { manifest: 'forged' } });
    return { w, job };
  };
  it('cannot be given up from the order on, whichever check is under way, and is found', () => {
    const { w, job } = smuggler();
    const refused = () => {
      expect(send(w, w.cb, { k: 'cancel', loaded: true })).toBe(false);
      expect(refusal(w.cb)).toMatch(/cannot give the job up now/);
      expect(w.a.freight.contractOf('b1')?.status).toBe('loaded');
    };
    put(w.bob.driver, w.seg, 8300, 1, 200, 3); put(w.ada.driver, w.seg, 8040, 1, 200, 4); w.net.run(0.1);
    expect(send(w, w.ca, { k: 'stop', ship: w.bob.driver.veh.id, dir: 'nearest' })).toBe(true);
    refused(); // ordered, not stopped yet
    put(w.bob.driver, w.seg, rec(w).place!.s0 + 200, w.seg.lanes, 0, 0); w.bob.driver.st.braking = true;
    park(w, w.bob.driver.veh); w.net.run(0.4);
    check(w, 'papers'); refused();
    expect(send(w, w.ca, { k: 'check', check: 'cargo' })).toBe(true);
    refused(); // during the check
    w.net.run(INSPECT.seconds.cargo);
    expect(off(w)).toMatchObject({ grounds: true, declared: { cargo: `${job.illegal!.declared.label} ×${job.illegal!.declared.qty}` }, discrepancies: [`Not on the papers: ${job.illegal!.truth.label} ×${job.illegal!.truth.qty}`] });
    refused();
    // let go, the job is the driver's own to give up again
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
    expect(send(w, w.cb, { k: 'cancel', loaded: true })).toBe(true);
    expect(w.a.freight.contractOf('b1')).toBeNull();
  }, 120_000);

  it('does not run out of time during a stop, but does when it ends', () => {
    const { w } = smuggler();
    put(w.bob.driver, w.seg, 8300, 1, 200, 3); w.net.run(0.3);
    halt(w, w.bob.driver.veh);
    const job = w.bob.driver.st.job!;
    job.elapsed = job.target * 2 + 5; w.net.run(1);
    check(w, 'papers');
    expect(check(w, 'cargo')).toMatchObject({ code: 'other' });
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
    w.net.run(1);
    expect(w.a.freight.contractOf('b1')).toBeNull();
  }, 120_000);

  it('an empty rig’s reading is for that stop only', () => {
    const w = world({ reading: 0.1 });
    rig(w, null);
    expect(check(w, 'scan')).toMatchObject({ code: 'heavy' });
    expect(w.a.inspect.checkpoint().readings.map(([k]) => k)).toEqual(['none:1']);
  }, 60_000);
});

describe('driving up to it', () => {
  it('an officer who pulls in behind on the shoulder and brakes can start the checks', () => {
    const w = world(), v = npc(w.a.sim, w.seg, 8250, 1, 'rig', 200), d = w.ada.driver;
    Object.assign(w.a.crime.identityOf(v)!, { guilty: false, personality: 'nervous', nerve: 0.5, hidden: null, value: 0 });
    expect(send(w, w.ca, { k: 'stop', ship: v.id, dir: 'nearest' })).toBe(true);
    let onto = false, t = 0;
    for (; t < 900 && !(w.ca.inspect as OfficerInspection | null)?.can.length; t++) {
      const gap = v.s - v.totLen - d.veh.s;
      if (d.veh.lane < w.seg.lanes - 1 && d.veh.pend === null && gap > 150) w.ca.control({ k: 'lane', d: 1 });
      else if (!onto && v.lane >= w.seg.lanes && d.veh.lane === w.seg.lanes - 1) { onto = true; w.ca.control({ k: 'move', m: 'shoulder' }); }
      const want = gap < 45 ? 0 : gap < 250 ? 1 : 3;
      if (want === 0 ? !d.st.braking : d.st.braking) w.ca.control({ k: 'brake' });
      else if (want && d.st.speedSet !== want) w.ca.control({ k: 'speed', n: want });
      w.net.run(0.1);
    }
    expect(d.veh.lane).toBe(w.seg.lanes);
    expect(d.veh.state).toBe('drive'); // no collision
    expect(off(w)).toMatchObject({ can: ['papers', 'scan'], blocked: null });
    expect(t).toBeLessThan(900);
    expect(check(w, 'papers')).toMatchObject({ code: 'in-order' });
  }, 180_000);
});

describe('interrupted', () => {
  it('stands still while the officer is away and goes on from there; the time counts as time held', () => {
    const w = world(), v = ship(w, LOADS.short);
    check(w, 'papers');
    expect(send(w, w.ca, { k: 'check', check: 'cargo' })).toBe(true);
    w.net.run(4);
    const left = off(w).running!.leftS;
    expect(left).toBeLessThan(7);
    park(w, v, w.ada, 200); w.net.run(8);
    expect(off(w).running).toEqual({ check: 'cargo', leftS: left, paused: 'park nearer the vehicle' });
    const held = rec(w).heldMs;
    park(w, v); w.net.run(left + 0.5);
    expect(off(w).done.map((d) => d.code)).toEqual(['in-order', 'more']);
    expect(rec(w).heldMs - held).toBeGreaterThan(left * 1000);
    // a check left standing does not keep the driver: three minutes away and they are free
    expect(send(w, w.ca, { k: 'check', check: 'scan' })).toBe(true);
    put(w.ada.driver, w.seg, 2000, 1, 0, 0); w.ada.driver.st.braking = true;
    w.net.run(STOP.absentS + 1);
    expect(rec(w)).toMatchObject({ state: 'released', why: 'the officer did not come' });
  }, 240_000);

  it('comes back as it was after the officer or the driver reconnects', () => {
    const w = world();
    rig(w, {});
    check(w, 'papers');
    expect(send(w, w.ca, { k: 'check', check: 'cargo' })).toBe(true);
    w.net.run(3);
    w.net.disconnect('b1'); w.net.run(3);
    expect(off(w).running).toMatchObject({ check: 'cargo', paused: 'the driver is away' });
    const left = off(w).running!.leftS;
    const cb = w.net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 });
    w.net.run(0.5);
    expect(cb.inspect).toMatchObject({ role: 'driver', done: [{ check: 'papers', clear: true }] });
    w.net.disconnect('a1'); w.net.run(3);
    const ca = w.net.connect('a1', 'ada', { station: 'kestrel', rttMs: 60 });
    w.net.run(0.4);
    expect(ca.inspect).toMatchObject({ role: 'officer', done: [{ check: 'papers' }], declared: { to: 'aurum' } });
    park(w, w.bob.driver.veh); w.net.run(left + 1);
    expect((ca.inspect as OfficerInspection).done.map((d) => d.check)).toEqual(['papers', 'cargo']);
  }, 180_000);

  it('a restart keeps a human driver’s inspection: finished checks, time spent and the reading', () => {
    const w = world({ reading: 0.1 });
    rig(w, {});
    check(w, 'papers'); check(w, 'scan');
    expect(send(w, w.ca, { k: 'check', check: 'cargo' })).toBe(true);
    w.net.run(4);
    const cp = JSON.parse(JSON.stringify(w.a.checkpoint())), was = JSON.parse(JSON.stringify(w.a.inspect.recordOf(1)));
    const b = new Authority({ ...OPTS, inspectEntropy: reads(0.99) });
    b.restore(cp);
    expect(b.inspect.recordOf(1)).toEqual(was);
    expect(was.spent.cargo.ms).toBeGreaterThan(3000);
    expect((b.inspect.checkpoint()).readings).toEqual([['load-1', expect.closeTo(0.1, 5)]]);
    delete cp.systems.inspect; // an older save
    const c = new Authority({ ...OPTS });
    expect(() => c.restore(cp)).not.toThrow();
    expect(c.inspect.recordOf(1)).toBeNull();
  }, 120_000);
});

describe('handing over', () => {
  it('needs the first officer’s offer; findings and time spent go with it', () => {
    const w = world({ two: true }), v = ship(w, LOADS.short);
    check(w, 'papers');
    expect(send(w, w.ca, { k: 'check', check: 'cargo' })).toBe(true);
    w.net.run(4);
    // cy parks behind ada
    park(w, w.ada.driver.veh, w.cy!); w.net.run(0.4);
    expect(w.cc!.takeOver).toBeNull();
    expect(send(w, w.cc!, { k: 'takeOver', ship: v.id })).toBe(false);
    expect(refusal(w.cc!)).toMatch(/another officer has this stop/);
    expect(send(w, w.ca, { k: 'handOver', on: true })).toBe(true);
    expect(off(w).handingOver).toBe(true);
    expect(w.cc!.takeOver).toEqual({ ship: v.id, by: 'ada' });
    expect(send(w, w.cc!, { k: 'takeOver', ship: v.id })).toBe(true);
    w.net.run(0.3);
    expect(w.ca.stop).toBeNull(); expect(w.ca.inspect).toBeNull(); expect(w.cc!.takeOver).toBeNull();
    expect(w.cc!.stop).toMatchObject({ id: 1, role: 'officer', state: 'stopped' });
    const o = w.cc!.inspect as OfficerInspection;
    expect(o).toMatchObject({ handingOver: false, declared: { cargo: 'Food ×4' }, done: [{ check: 'papers', by: 'ada' }], running: { check: 'cargo' } });
    expect(o.running!.leftS).toBeLessThan(7);
    // behind the first car they are too far off to go on; it makes room and they pull up
    expect(o.running!.paused).toBe('park nearer the vehicle');
    put(w.ada.driver, w.seg, v.s + 1200, 1, 200, 3); park(w, v, w.cy!);
    w.net.run(INSPECT.seconds.cargo - 3);
    expect(w.a.inspect.recordOf(1)).toMatchObject({ officers: ['a1', 'c1'], done: [{ by: 'a1' }, { by: 'c1', code: 'more' }] });
    // the first officer has nothing to end, and may stop somebody else
    expect(w.a.stops.end('a1')).toMatch(/no vehicle stopped/);
    expect(send(w, w.cc!, { k: 'stopEnd' })).toBe(true);
  }, 120_000);

  it('or ten seconds of absence', () => {
    const w = world({ two: true }), v = ship(w);
    park(w, w.ada.driver.veh, w.cy!);
    put(w.ada.driver, w.seg, v.s - 900, 1, 0, 0); w.ada.driver.st.braking = true;
    w.net.run(INSPECT.awayS - 2);
    expect(send(w, w.cc!, { k: 'takeOver', ship: v.id })).toBe(false);
    w.net.run(3);
    expect(w.cc!.takeOver).toEqual({ ship: v.id, by: 'ada' });
    expect(send(w, w.cc!, { k: 'takeOver', ship: v.id })).toBe(true);
    expect(rec(w)).toMatchObject({ officer: 'c1', state: 'stopped' });
  }, 120_000);
});

describe('what nobody may learn', () => {
  /** every byte sent to all three from the order to the end of the checks, with the loads the same but for `load` */
  const heard = (load: Partial<Identity>, checks: CheckKind[], reading = 0.9) => {
    const w = world({ two: true, reading });
    const said: string[] = [];
    for (const c of [w.ca, w.cb, w.cc!]) { const take = c.receive.bind(c); c.receive = (m, b) => { said.push(`${c.you.name} ${JSON.stringify(m)}`); take(m, b); }; }
    ship(w, { personality: 'calculating', nerve: 1, ...load });
    for (const k of checks) check(w, k);
    w.net.run(1);
    const mask = (s: string) => s.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'UUID').replace(/"(route|trans|c)":-?[\d.]+/g, '"$1":0');
    return { said: said.map(mask), w };
  };
  it('papers, and a clear scan or cargo check over a compartment, read the same byte for byte as an honest ship’s', () => {
    const honest = heard({}, ['papers', 'cargo', 'scan']), hidden = heard({ guilty: true, hidden: PERMITS, value: 100 }, ['papers', 'cargo', 'scan']);
    expect(hidden.said.length).toBeGreaterThan(500);
    expect(hidden.said).toEqual(honest.said);
    expect(hidden.w.a.inspect.groundsOf(1)).toEqual([]);
  }, 180_000);

  it('a check says nothing before it ends, and only its officer hears what it found', () => {
    const honest = heard({}, ['papers', 'cargo']), short = heard(LOADS.short, ['papers', 'cargo']);
    const first = short.said.findIndex((s, i) => s !== honest.said[i]);
    expect(short.said[first]).toMatch(/^ada .*"code":"more"/);
    const rest = (h: typeof short) => h.said.filter((s) => !s.startsWith('ada '));
    expect(rest(short)).toEqual(rest(honest));
  }, 180_000);

  it('the driver is not told what was found, nor another trucker that there is an inspection', () => {
    const w = world({ two: true, reading: 0.4 });
    rig(w, { illicit: { truth: PERMITS, declared: { label: 'Gold', qty: 5 }, manifest: 'forged', compartment: true } } as unknown as Partial<Contract>);
    backup(w, w.bob.driver.veh);
    const toBob: string[] = [], toCy: string[] = [];
    for (const [c, to] of [[w.cb, toBob], [w.cc!, toCy]] as const) { const take = c.receive.bind(c); c.receive = (m, b) => { to.push(JSON.stringify(m)); take(m, b); }; }
    for (const k of ['papers', 'cargo', 'scan', 'deep'] as const) check(w, k);
    expect(off(w).grounds).toBe(true);
    expect(toBob.join()).not.toMatch(/permits|compartment|grounds|heavy|discrep/i);
    expect(toBob.join()).toContain('"inspect"');
    expect(toCy.join()).not.toMatch(/"inspect"|permits/i);
  }, 120_000);
});

describe('a backup unit', () => {
  it('that an officer calls comes to the stop and its scanner can be used there', () => {
    const w = world({ patrols: 6 }), v = ship(w, LOADS.hidden);
    expect(send(w, w.ca, { k: 'backup', on: true })).toBe(true);
    let at = -1;
    for (let t = 0; t < 400 && at < 0; t++) { w.net.run(1); if (off(w).can.includes('deep')) at = t; }
    expect(at, `backup ${JSON.stringify(w.ca.backup)}`).toBeGreaterThan(0);
    expect(check(w, 'deep')).toMatchObject({ code: 'compartment' });
    expect(v.v).toBe(0);
  }, 300_000);
});
