/**
 * AI hauliers in the authority (#59): what they choose to carry, that every load is real (reserved, driven, landed
 * once, paid to nobody), competition with a driver for the last units, and a named trip carried through traffic, a
 * quiet world and a restart. Long seeded runs with the books printed are in haul-evidence.ts; the database side is in
 * server/test/hauliers.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { COLONIES, type Commodity, type StockProfile } from '../colonies';
import type { EconomyCheckpoint } from '../economy';
import { FREIGHT, lotMin } from '../freight';
import { HAUL, type HaulierState } from '../hauliers';
import { STEP } from '../sim/sim';
import { Authority, type AuthorityOptions } from './authority';
import { HaulAudit } from './haulaudit';
import type { Checkpoint } from './lifecycle';

const BEAT = HAUL.beatMs;
/** a world whose stores hold their targets, but for those given: nothing to haul until a test makes it so */
function world(stock: Record<string, number> = {}, opts: AuthorityOptions = {}) {
  const a = new Authority({ seed: 11, roadworks: false, populate: false, graceSeconds: 1, ...opts });
  setStock(a, stock, true);
  return a;
}
function setStock(a: Authority, stock: Record<string, number>, targets = false) {
  const cp = a.economy.checkpoint() as EconomyCheckpoint;
  for (const s of cp.slots) {
    const at = stock[`${s.station}/${s.commodity}`];
    if (at !== undefined) s.available = at * 1000;
    else if (targets) s.available = a.economy.stock(s.station, s.commodity).target * 1000;
  }
  a.economy.restore(cp);
}
const run = (a: Authority, seconds: number, each?: () => boolean | void) => {
  for (let i = 0, n = Math.round(seconds / STEP); i < n; i++) { a.step(); if (each?.()) return true; }
  return false;
};
/** quiet beats until `done`, at most `max` */
const beats = (a: Authority, max: number, done: () => boolean) => { for (let i = 0; i < max && !done(); i++) a.quietStep(BEAT); return done(); };
const ai = (a: Authority) => [...a.freight.active(), ...a.freight.closed()].filter((c) => /^h\d+$/.test(c.holder));
const one = (a: Authority, id = 'h1') => a.hauliers.states().find((h) => h.id === id)!;
/** a fleet without the contract ids, which are random */
const plain = (hs: HaulierState[]) => hs.map(({ contractId, ...h }) => ({ ...h, loaded: contractId !== null }));

describe('what a haulier carries', () => {
  it('leaves a world at its targets alone', () => {
    const a = world();
    a.quietStep(10 * 60_000);
    expect(ai(a)).toEqual([]);
    expect(a.hauliers.states().every((h) => h.phase === 'idle')).toBe(true);
  });

  it('sends more loads to a water shortage until the demand is covered, then stops', () => {
    const a = world({ 'terra/water': 0, 'jove/water': 300, 'glacier/water': 300 });
    a.quietStep(BEAT * 4);
    // several hauliers within a few beats, from depots that make water, and never more than the shortage
    const sent = ai(a);
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.every((c) => c.to === 'terra' && c.commodity === 'water' && ['jove', 'glacier'].includes(c.from))).toBe(true);
    const k = a.economy.stock('terra', 'water');
    expect(k.claimed).toBe(sent.reduce((n, c) => n + c.qty, 0));
    expect(k.claimed).toBeLessThanOrEqual(k.target);
    expect(k.claimed).toBeGreaterThanOrEqual(k.target * (1 - HAUL.callShare) - 1);
    const n = sent.length;
    a.quietStep(BEAT * 2);
    expect(ai(a).filter((c) => c.to === 'terra' && c.commodity === 'water')).toHaveLength(n); // covered by what is coming
    expect(beats(a, 200, () => a.freight.active().every((c) => c.to !== 'terra'))).toBe(true);
    expect(a.economy.stock('terra', 'water').available).toBeGreaterThan(60);
  });

  it('never takes a starter load, and leaves a depot enough for them', () => {
    // terra has no water, and the depots have a unit too few to spare beyond the starter loads, then exactly enough
    const spare = HAUL.leaveSpare + HAUL.minLot - 1;
    const none = world({ 'terra/water': 0, 'jove/water': 60 + spare, 'glacier/water': 60 + spare });
    none.quietStep(BEAT);
    expect(ai(none)).toEqual([]);
    const some = world({ 'terra/water': 0, 'jove/water': 60 + spare + 1, 'glacier/water': 60 });
    some.quietStep(BEAT);
    expect(ai(some)).toHaveLength(1);
    expect(ai(some)[0].cls).toBeGreaterThan(0);
    // over days of supplying everyone, every depot still offers a newcomer a load they can take
    const a = new Authority({ seed: 11, populate: false });
    for (let h = 0; h < 48; h++) {
      a.quietStep(3_600_000);
      for (const col of COLONIES) {
        const rows = a.freight.board(col.station, { rank: 0, first: true, nowMs: a.worldMs() });
        expect(rows.some((j) => !j.locked && j.from === col.station), `${col.station} at hour ${h}`).toBe(true);
      }
    }
    expect(ai(a).every((c) => c.cls > 0 && c.qty >= lotMin(1))).toBe(true);
  }, 30_000);

  it('takes a load already on the board for that colony before asking for another', () => {
    const a = world({ 'terra/water': 40, 'jove/water': 300 });
    const o = a.freight.commission('jove', 'terra', 20, 0)!;
    a.quietStep(BEAT);
    expect(a.freight.offer(o.id)).toBeNull();
    expect(a.freight.contract(o.id)).toMatchObject({ status: 'accepted', holder: expect.stringMatching(/^h\d$/) });
  });

  it('only commissions what the market can fill', () => {
    const a = world({ 'jove/water': 100, 'terra/water': 150 });
    const f = a.freight;
    expect(f.commission('jove', 'terra', 20, 0)).toBeNull(); // room for 10
    expect(f.commission('jove', 'vesta', 41, 0)).toBeNull(); // more than the biggest rig carries
    expect(f.commission('jove', 'vesta', 2.5, 0)).toBeNull();
    expect(f.commission('jove', 'harbor', 10, 0)).toBeNull(); // harbor uses no water
    expect(f.commission('nowhere', 'vesta', 10, 0)).toBeNull();
    expect(f.commission('jove', 'vesta', 20, 0)).toMatchObject({ from: 'jove', to: 'vesta', commodity: 'water', qty: 20, cls: 2 });
  });
});

describe('a trip on the road', () => {
  it('collects, drives a real route, lands its load once, is paid to nobody and takes another job from there', () => {
    // the one haulier starts at terra, which makes the food jove is short of
    const a = world({ 'jove/food': 60, 'terra/food': 200, 'jove/water': 200, 'ember/water': 80 }, { hauliers: 1 });
    const audit = new HaulAudit(a);
    a.step(); // the first beat is at tick 300
    run(a, 6);
    const c = ai(a)[0], h = () => one(a);
    expect(c).toMatchObject({ from: 'terra', to: 'jove', commodity: 'food', status: 'accepted' });
    expect(h()).toMatchObject({ phase: 'load', at: 'terra' });
    expect(a.economy.stock('terra', 'food').reserved).toBe(c.qty);
    expect(run(a, 30, () => a.hauliers.vehOf('h1') !== null)).toBe(true);
    const v = a.hauliers.vehOf('h1')!;
    expect(a.sim.traffic.vs).toContain(v);
    expect(a.sim.traffic.durableOf(v)).toBe('freight');
    expect(v.seg.depStation?.id).toBe('terra');
    expect(a.freight.contract(c.id)!.status).toBe('loaded');
    expect(a.economy.stock('jove', 'food')).toMatchObject({ incoming: c.qty });
    // it is on the road for as long as the road takes, always further along it, and nothing lands before it is there
    let lastX = v.x, lastY = v.y, jump = 0, i = 0;
    const left = a.worldMs();
    const landed = run(a, 600, () => {
      if (++i % 300 === 0) audit.check();
      if (h().phase === 'road') { jump = Math.max(jump, Math.hypot(v.x - lastX, v.y - lastY)); lastX = v.x; lastY = v.y; }
      return a.freight.contract(c.id)!.status !== 'loaded';
    });
    expect(landed).toBe(true);
    expect(a.freight.contract(c.id)!.status).toBe('delivered');
    expect((a.worldMs() - left) / 1000).toBeGreaterThan(a.sim.legalRoutes['terra>jove'].time * 0.8);
    expect(jump).toBeLessThan(60);
    expect(h()).toMatchObject({ phase: 'unload', at: 'jove', trips: 1, units: c.qty, failed: 0 });
    expect(a.economy.stock('jove', 'food')).toMatchObject({ incoming: 0 });
    audit.check();
    expect(audit.errors).toEqual([]);
    // the next job starts from where it unloaded (the store is emptied by hand, so the audit ends here)
    setStock(a, { 'ember/water': 40 });
    expect(run(a, 60, () => h().phase === 'load')).toBe(true);
    expect(a.freight.contractOf('h1')).toMatchObject({ from: 'jove', to: 'ember', remote: false });
    expect(a.drainOutcomes()).toEqual([]);
  }, 240_000);

  it('goes round a road that closes ahead of it, and still arrives', () => {
    const a = world({ 'terra/water': 60, 'glacier/water': 200 }, { hauliers: 1 });
    setStock(a, { 'jove/water': 60 });
    a.sim.traffic.views = []; // nobody is near: the whole trip is simulated at the traffic's coarse rate
    run(a, 6);
    const c = ai(a)[0];
    expect(c).toMatchObject({ from: 'glacier', to: 'terra' });
    let v = null as ReturnType<typeof a.hauliers.vehOf>;
    expect(run(a, 400, () => (v = a.hauliers.vehOf('h1')) !== null && a.freight.contract(c.id)!.status === 'loaded' && v.s > 1500)).toBe(true);
    // shut every lane but one of the longest road still ahead: the router then prices it out
    const planned = v!.route.map((t) => t.to).filter((s) => s.kind === 'motorway' && s !== v!.seg).sort((x, y) => y.len - x.len)[0];
    for (let lane = 0; lane < planned.lanes; lane++) planned.blocks.push({ lane, s0: 100, s1: planned.len - 100, inc: { kind: 'roadworks' }, warn: 1200 });
    expect(run(a, 60, () => !a.hauliers.vehOf('h1')!.route.some((t) => t.to === planned))).toBe(true);
    let used = false;
    expect(run(a, 900, () => { used ||= a.hauliers.vehOf('h1')?.seg === planned; return a.freight.contract(c.id)!.status !== 'loaded'; })).toBe(true);
    expect(a.freight.contract(c.id)!.status).toBe('delivered');
    expect(used).toBe(false);
  }, 240_000);

  it('writes the load off if its ship is lost, or its clock runs far past the deadline', () => {
    const a = world({ 'jove/food': 60, 'terra/food': 200 }, { hauliers: 1 });
    const audit = new HaulAudit(a);
    const out = () => run(a, 40, () => a.hauliers.vehOf('h1') !== null);
    expect(out()).toBe(true);
    const c = a.freight.contractOf('h1')!;
    a.hauliers.vehOf('h1')!.dead = true;
    a.step();
    expect(a.freight.contract(c.id)).toMatchObject({ status: 'failed', reason: 'lost' });
    expect(one(a)).toMatchObject({ phase: 'idle', failed: 1, trips: 0 });
    audit.check();
    expect(audit.writtenOff()).toBe(c.qty);
    // the colony is still short, so it goes again; this time the clock runs out on the way
    expect(out()).toBe(true);
    const d = a.freight.contractOf('h1')!;
    d.acceptedMs -= d.target * FREIGHT.timeoutFactor * 1000;
    run(a, 6);
    expect(a.freight.contract(d.id)).toMatchObject({ status: 'failed', reason: 'timeout' });
    expect(one(a)).toMatchObject({ phase: 'road', to: 'jove', contractId: null, failed: 2 });
    a.quietStep(20 * 60_000); // it drives on empty to where it was going
    expect(one(a)).toMatchObject({ trips: expect.any(Number) });
    audit.check();
    expect(audit.errors).toEqual([]);
    expect(audit.writtenOff()).toBe(c.qty + d.qty);
  }, 60_000);
});

describe('against a driver for the last units', () => {
  /** a driver at jove's board with one load of water left for hauliers and drivers alike, and terra short of it */
  function lastLoad() {
    const a = world({ 'terra/water': 20, 'jove/water': 60 + HAUL.leaveSpare + 10, 'glacier/water': 60 }, { hauliers: 1 });
    a.connect('a1', { name: 'ada', station: 'jove', money: 500 });
    const seat = a.seat('a1')!;
    seat.driver.st.earned = 3500; seat.driver.st.deliveries = 5; // ranked for the long hauler the load needs
    const o = a.freight.commission('jove', 'terra', HAUL.leaveSpare + 10, a.worldMs())!;
    // the board as the driver last saw it, the load on it
    const take = (seq: number) => { seat.offered = [a.freight.quote(o, 'jove', 2)]; return a.receive('a1', JSON.stringify({ t: 'in', seq, tick: a.tick, a: { k: 'accept', job: o.id } })); };
    return { a, seat, o, take, spare: () => a.economy.stock('jove', 'water').spare };
  }
  it('the driver who is first keeps the load, and no haulier is sent for it', () => {
    const { a, seat, o, take, spare } = lastLoad();
    while (a.tick % 300 !== 299) a.step();
    expect(take(1).ok).toBe(true);
    a.step(); // the driver's control and the hauliers' beat fall in the same tick
    expect(seat.contractId).toBe(o.id);
    expect(spare()).toBe(0);
    expect(ai(a)).toEqual([]);
  });
  it('a haulier who is first leaves the driver with a refusal and the books in order', () => {
    const { a, seat, o, take } = lastLoad();
    const audit = new HaulAudit(a);
    while (a.tick % 300 !== 0 || a.tick === 0) a.step();
    const mine = a.freight.contractOf('h1')!;
    expect(mine).toMatchObject({ from: 'jove', to: 'terra', qty: 10 });
    expect(take(1).ok).toBe(true);
    a.step();
    expect(seat.contractId).toBeNull();
    expect(a.freight.contract(o.id)).toBeNull();
    expect(a.economy.stock('jove', 'water').reserved).toBe(10);
    // what is left is still enough for a load the driver can take
    a.step();
    expect(a.freight.board('jove', { rank: 0, first: true, nowMs: a.worldMs() }).some((j) => !j.locked)).toBe(true);
    audit.check();
    expect(audit.errors).toEqual([]);
    expect(a.outbox('a1', true).some((m) => m.t === 'refused' && m.code === 'illegal')).toBe(true);
    expect(a.drainOutcomes().filter((x) => x.t === 'accept')).toEqual([]);
  });
});

describe('a named trip through a quiet world and a restart', () => {
  const kept = (a: Authority) => JSON.parse(JSON.stringify(a.checkpoint())) as Checkpoint;

  it('gives the same trips and stocks for one long quiet step as for many uneven ones', () => {
    const make = () => new Authority({ seed: 11, roadworks: false, populate: false });
    const long = make(), short = make(), ms = 30 * 3_600_000;
    long.quietStep(ms);
    for (let left = ms, i = 0; left > 0; i++) { const n = Math.min(left, [60_000, 7_340, 13, 401_000][i % 4]); short.quietStep(n); left -= n; }
    expect(long.worldMs()).toBe(short.worldMs());
    expect(ai(long).length).toBeGreaterThan(20);
    expect(plain(short.hauliers.states())).toEqual(plain(long.hauliers.states()));
    expect(short.economy.checkpoint()).toEqual(long.economy.checkpoint());
  }, 60_000);

  it('keeps its place and its load from traffic to a quiet world, a restart and back, and settles once', () => {
    const a = world({ 'jove/food': 60, 'terra/food': 200 }, { hauliers: 1 });
    expect(run(a, 200, () => (a.hauliers.vehOf('h1')?.s ?? 0) > 3000)).toBe(true);
    const v = a.hauliers.vehOf('h1')!, c = { ...a.freight.contractOf('h1')! };
    expect(c.status).toBe('loaded');
    const net = a.sim.net, goals = net.stationGoals(net.byId.jove);
    const remaining = (w: Authority) => { const p = one(w).place!; return w.sim.net.route(w.sim.net.segs[p.seg], p.s, w.sim.net.stationGoals(w.sim.net.byId.jove))!.cost; };
    const before = net.route(v.seg, v.s, goals)!.cost;
    // the world goes quiet, runs twenty seconds, and the server is lost and started again
    a.quietStep(20_000);
    expect(a.hauliers.vehOf('h1')).toBeNull();
    const b = new Authority({ seed: 11, roadworks: false, populate: false, hauliers: 1 });
    b.restore(kept(a));
    expect(b.freight.contract(c.id)).toMatchObject({ status: 'loaded', holder: 'h1', qty: c.qty });
    expect(one(b)).toEqual(one(a));
    expect(b.economy.checkpoint()).toEqual(a.economy.checkpoint());
    // somebody joins: the same trip, on the road as far on as twenty seconds took it
    b.connect('a1', { name: 'ada', station: 'harbor' });
    b.wake();
    const w = b.hauliers.vehOf('h1')!;
    expect(b.sim.traffic.vs.filter((x) => b.sim.traffic.durableOf(x) === 'freight')).toEqual([w]);
    expect(w.dest).toBe('jove');
    expect(before - remaining(b)).toBeGreaterThan(20 * HAUL.keptPace - 3);
    expect(before - remaining(b)).toBeLessThan(20 * HAUL.keptPace + 3);
    const audit = new HaulAudit(b);
    expect(run(b, 600, () => { if (b.tick % 300 === 0) audit.check(); return b.freight.contract(c.id)!.status !== 'loaded'; })).toBe(true);
    expect(b.freight.contract(c.id)!.status).toBe('delivered');
    expect(one(b)).toMatchObject({ trips: 1, units: c.qty });
    // restored again from the copy kept after it arrived, there is nothing left to land
    const d = new Authority({ seed: 11, roadworks: false, populate: false, hauliers: 1 });
    d.restore(kept(b));
    expect(d.freight.active()).toEqual([]);
    expect(one(d)).toMatchObject({ trips: 1, units: c.qty });
    expect(d.economy.stock('jove', 'food')).toMatchObject({ incoming: 0, available: b.economy.stock('jove', 'food').available });
    audit.check();
    expect(audit.errors).toEqual([]);
    expect(b.drainOutcomes().every((o) => o.key === 'a1')).toBe(true);
  }, 120_000);

  it('carries on from a world saved at other rates with its stock and contracts as they were, at the rates of today', () => {
    const a = new Authority({ seed: 11, roadworks: false, populate: false });
    // the world as it was before #98: a third of the rates, which a checkpoint does not hold
    const slots = (a.economy as unknown as { slots: Map<string, { profile: StockProfile }> }).slots;
    for (const s of slots.values()) s.profile = { ...s.profile, produce: s.profile.produce / 3, consume: s.profile.consume / 3 };
    expect(a.economy.stock('terra', 'water').consumePerHour).toBe(8);
    a.connect('a1', { name: 'ada', station: 'terra' });
    const seat = a.seat('a1')!, job = seat.offered!.find((j) => !j.locked && !j.remote)!;
    a.receive('a1', JSON.stringify({ t: 'in', seq: 1, tick: a.tick, a: { k: 'accept', job: job.id } }));
    run(a, 2);
    a.disconnect('a1', true);
    // on until a haulier has a load on the road as well
    expect(beats(a, 6000, () => ai(a).some((c) => c.status === 'loaded'))).toBe(true);
    const saved = kept(a);
    const b = new Authority({ seed: 11, roadworks: false, populate: false });
    b.restore(saved);
    expect(b.economy.checkpoint()).toEqual(a.economy.checkpoint());
    expect(b.freight.active()).toEqual(a.freight.active());
    expect(b.hauliers.states()).toEqual(a.hauliers.states());
    expect(b.economy.stock('terra', 'water').consumePerHour).toBe(24);
    const trips = b.freight.active().filter((c) => /^h\d+$/.test(c.holder)).map((c) => c.id), audit = new HaulAudit(b);
    expect(trips.length).toBeGreaterThan(0);
    for (let i = 0; i < 24 * 60; i++) { b.quietStep(60_000); audit.check(); }
    for (const id of trips) expect(audit.closed.get(id)?.status).toBe('delivered');
    expect(audit.errors).toEqual([]);
    expect(audit.shortages).toEqual([]);
  }, 60_000);

  it('arrives while nobody is there, and is found at the dock on rejoining', () => {
    const a = world({ 'jove/food': 60, 'terra/food': 200 }, { hauliers: 1 });
    expect(run(a, 40, () => a.hauliers.vehOf('h1') !== null)).toBe(true);
    const c = { ...a.freight.contractOf('h1')! };
    const legal = a.sim.legalRoutes['terra>jove'].time;
    a.quietStep(legal * 500); // half the legal time: still on the way
    expect(a.freight.contract(c.id)!.status).toBe('loaded');
    a.quietStep(legal * 1500);
    expect(a.freight.contract(c.id)!.status).toBe('delivered');
    expect(one(a)).toMatchObject({ at: 'jove', trips: 1 });
    a.connect('a1', { name: 'ada', station: 'jove' });
    a.wake();
    expect(a.sim.traffic.vs.some((x) => a.sim.traffic.durableOf(x) === 'freight')).toBe(false);
    expect(a.hauliers.states().filter((h) => h.trips).length).toBe(1);
  }, 60_000);

  it('puts right a kept fleet that does not match the road or the market', () => {
    const a = world({ 'jove/food': 40, 'terra/food': 200 }, { hauliers: 2 });
    expect(beats(a, 20, () => one(a).phase === 'road')).toBe(true);
    const cp = kept(a), h = cp.systems.hauliers as { fleet: HaulierState[] };
    h.fleet[0].place!.seg = 99_999;
    const b = new Authority({ seed: 11, roadworks: false, populate: false, hauliers: 2 });
    b.restore(cp);
    // its base again, and the load nobody has any more is written off, once
    expect(one(b)).toMatchObject({ phase: 'idle', at: 'terra', contractId: null });
    expect(b.freight.active().some((c) => c.holder === 'h1')).toBe(false);
    const incoming = (w: Authority) => w.economy.stock('jove', 'food' as Commodity).incoming;
    expect(incoming(b)).toBe(b.freight.active().filter((c) => c.status === 'loaded').reduce((n, c) => n + c.qty, 0));
    // a world kept before there were hauliers starts with a fresh fleet
    delete cp.systems.hauliers;
    const old = new Authority({ seed: 11, roadworks: false, populate: false, hauliers: 2 });
    old.restore(cp);
    expect(old.hauliers.states().every((x) => x.phase === 'idle')).toBe(true);
    expect(old.freight.active()).toEqual([]);
  });
});
