/**
 * Shared by the tests of roadside inspections (#67) and of how a stop ends (#68): two officers and a trucker on a long
 * empty road, with real connections, and a vehicle stopped with the load a test wants. A test file calls `emptyRoads()`.
 */
import { expect } from 'vitest';
import type { Contract } from '../freight';
import type { Identity } from '../crime';
import { INSPECT } from '../inspect';
import type { CheckKind, DriverInspection, OfficerInspection } from '../sim/inspection';
import { npc, put } from '../sim/patrol-testkit';
import { Rng } from '../sim/rng';
import { Veh } from '../traffic';
import { Authority, type AuthorityOptions } from './authority';
import type { NetClient } from './client';
import { LocalNet } from './link';

export const seeded = (seed: number) => { const r = new Rng(seed); return () => Math.floor(r.next() * 4294967296); };
/** a reading of this share of the scale, every time */
export const reads = (x: number) => () => Math.floor(x * 4294967295);
export const OPTS: AuthorityOptions = { seed: 11, roadworks: false, hauliers: 0, patrols: 0, speeders: 0 };

/** officer ada, trucker bob and, when `two`, a second officer cy, on a long empty road */
export function world(o: { bobAt?: string; two?: boolean; reading?: number; graceSeconds?: number; patrols?: number } = {}) {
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
export type World = ReturnType<typeof world>;
export const send = (w: World, c: NetClient, a: Parameters<NetClient['control']>[0]) => {
  const before = c.stats.refused;
  c.driver.events.length = 0;
  c.control(a); w.net.run(0.4);
  return c.stats.refused === before;
};
export const refusal = (c: NetClient) => (c.driver.events.filter((e) => e.kind === 'toast').pop() as { msg: string } | undefined)?.msg ?? '';
export const off = (w: World) => w.ca.inspect as OfficerInspection;
export const drv = (w: World) => w.cb.inspect as DriverInspection;
export const rec = (w: World) => w.a.stops.records()[0];

/** an officer's car standing on the shoulder just behind `v` */
export function park(w: World, v: Veh, who = w.ada, gap = 30) { put(who.driver, w.seg, v.s - v.totLen - gap, w.seg.lanes, 0, 0); who.driver.st.braking = true; who.driver.veh.emergency = true; }
/** `v` ordered to stop and standing in its place, with ada parked behind it */
export function halt(w: World, v: Veh) {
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
export function ship(w: World, id: Partial<Identity> = {}): Veh {
  const v = npc(w.a.sim, w.seg, 8250, 1, 'rig', 200);
  Object.assign(w.a.crime.identityOf(v)!, { guilty: false, personality: 'calculating', nerve: 0.5, manifest: { label: 'Food ×4', qty: 4 }, hidden: null, value: 0, ...id });
  halt(w, v);
  return v;
}
/** bob's rig with a load, stopped at the roadside */
export function rig(w: World, c: Partial<Contract> | null) {
  const f = w.a.freight, real = f.contractOf.bind(f);
  f.contractOf = (h) => (h === 'b1' && c ? { id: 'load-1', holder: 'b1', status: 'loaded', from: 'harbor', to: 'aurum', commodity: 'food', qty: 4, ...c } as Contract : real(h));
  put(w.bob.driver, w.seg, 8300, 1, 200, 3); w.net.run(0.3);
  halt(w, w.bob.driver.veh);
}
/** run a check to its end */
export function check(w: World, k: CheckKind, c = w.ca) {
  expect(send(w, c, { k: 'check', check: k }), refusal(c)).toBe(true);
  w.net.run(INSPECT.seconds[k] + 0.5);
  return (c.inspect as OfficerInspection).done.find((d) => d.check === k);
}
export const backup = (w: World, v: Veh) => {
  const u = npc(w.a.sim, w.seg, v.s - 250, w.seg.lanes, 'police', 0);
  u.state = 'stopped'; u.stopT = 1e9;
  w.a.patrols.states = () => [{ id: 'p1' }] as never; w.a.patrols.vehOf = () => (u.dead ? null : u);
  return u;
};

export const PERMITS = { label: 'Blank permits ×3', qty: 3 };
export const LOADS: Record<'genuine' | 'short' | 'forged' | 'hidden', Partial<Identity>> = {
  genuine: {},
  short: { guilty: true, hidden: { label: 'Food ×3', qty: 3 }, short: true, value: 400 },
  forged: { guilty: true, personality: 'nervous', hidden: PERMITS, value: 1500 },
  hidden: { guilty: true, personality: 'calculating', nerve: 1, hidden: PERMITS, value: 100 },
};

/** bob with a real black market load under forged papers, ordered to stop */
export const smuggler = () => {
  const w = world({ bobAt: 'harbor' }), job = w.bob.shady.find((j) => j.illegal!.source === 'market' && !j.locked)!;
  expect(send(w, w.cb, { k: 'accept', job: job.id, illegal: true })).toBe(true);
  expect(w.a.freight.contractOf('b1')).toMatchObject({ status: 'loaded', illicit: { manifest: 'forged' } });
  return { w, job };
};
