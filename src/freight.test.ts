/**
 * The freight market (#57), on its own: quotes, shortage pricing, the one-action reservation, the last-unit race,
 * loading, settlement, cancellation, failure, expiry, checkpoints and the restore reconciliation. Roads are the real
 * network's legal routes; the colonies' stocks are set up per test.
 */
import { describe, expect, it } from 'vitest';
import { COLONIES, PROFILES, type Commodity, type StockProfile } from './colonies';
import { Economy } from './economy';
import { FREIGHT, Freight, cargoLabel, classFor, lotMax, lotMin, type FreightRoads } from './freight';
import { CLASSES } from './sim/rules';
import { Sim, DEADLINE, CORRIDOR_DEADLINE } from './sim/sim';

const sim = new Sim({ seed: 1, roadworks: false });
const roads: FreightRoads = { legal: sim.legalRoutes, corridor: (a, b) => !!sim.net.corridor(a, b), deadline: DEADLINE, corridorDeadline: CORRIDOR_DEADLINE };
const round5 = (n: number) => Math.round(n / 5) * 5;
const UUID = /^c_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** deterministic ids for tests that compare two markets */
const counter = () => { let n = 0; return () => `c_${(++n).toString().padStart(8, '0')}-0000-4000-8000-000000000000`; };
/** the standard profiles with some colonies' starting stock changed */
function profiles(over: Record<string, Partial<Record<Commodity, Partial<StockProfile>>>>): Record<string, StockProfile[]> {
  const out: Record<string, StockProfile[]> = {};
  for (const [st, ps] of Object.entries(PROFILES)) out[st] = ps.map((p) => ({ ...p, ...(over[st]?.[p.commodity] ?? {}) }));
  return out;
}
const market = (eco = new Economy(), ids = counter()) => new Freight(eco, roads, { seed: 7, ids });
const viewer = (first = false, rank = 0, nowMs = 0) => ({ first, rank, nowMs });
/** every unit in the world, wherever it is */
function units(eco: Economy): number {
  let n = 0;
  for (const c of eco.readModel()) for (const s of c.stocks) n += s.available + s.reserved + s.incoming;
  return n;
}
const colony = (station: string) => COLONIES.find((c) => c.station === station)!;

describe('quoting', () => {
  it('quotes every term of a load from a colony\'s spare export to a colony with room for it', () => {
    const eco = new Economy(), f = new Freight(eco, roads, { seed: 7 });
    const rows = f.board('terra', viewer(true));
    expect(rows.length).toBe(3);
    const ids = new Set(rows.map((r) => r.id));
    expect(ids.size).toBe(3);
    for (const job of rows) {
      expect(job.id).toMatch(UUID);
      expect(job.from).toBe('terra');
      expect(job.commodity).toBe('food');
      expect(colony(job.to).needs).toContain('food');
      expect(job.qty).toBeGreaterThanOrEqual(FREIGHT.minLot);
      expect(job.qty).toBeLessThanOrEqual(lotMax(job.cls));
      expect(classFor(job.qty!)).toBe(job.cls);
      expect(job.cargo).toBe(cargoLabel('food', job.qty!));
      const legal = sim.legalRoutes[`terra>${job.to}`];
      expect(job.dist).toBe(legal.distance);
      const rule = sim.net.corridor('terra', job.to) ? CORRIDOR_DEADLINE : DEADLINE;
      expect(job.target).toBeCloseTo((legal.time + rule.startStop) * rule.slack + rule.grace, 6);
      // a fresh world wants nothing below target, so the quote is the base rate for the class and distance
      expect(job.pay).toBe(round5((80 + (legal.distance / 1000) * 15) * CLASSES[job.cls].mult));
      expect(job.stage).toBe('deliver');
      expect(job.remote).toBe(false);
      expect(job.elapsed).toBe(0);
      expect(job.locked).toBe(CLASSES[job.cls].rank > 0);
    }
    // the first-timer's board leads with the starter load: the smallest class, open to a rookie
    expect(rows[0].cls).toBe(0);
    expect(rows[0].locked).toBe(false);
    // the offers are the market's, not the viewer's: the same board again shows the same ids
    expect(f.board('terra', viewer(true)).map((r) => r.id)).toEqual(rows.map((r) => r.id));
  });

  it('gives every colony a starter load a new driver can take on a fresh world, to the nearest colony that wants its export', () => {
    for (const c of COLONIES) {
      const f = market();
      const rows = f.board(c.station, viewer(true));
      const starter = rows[0];
      expect(starter, c.station).toBeDefined();
      expect(starter.cls, c.station).toBe(0);
      expect(starter.locked, c.station).toBe(false);
      expect(starter.from).toBe(c.station);
      expect(starter.commodity).toBe(c.exports);
      const takers = COLONIES.filter((o) => o.needs.includes(c.exports)).map((o) => o.station);
      const nearest = takers.sort((a, b) => sim.legalRoutes[`${c.station}>${a}`].time - sim.legalRoutes[`${c.station}>${b}`].time)[0];
      expect(starter.to, c.station).toBe(nearest);
    }
  });

  it('offers a pickup at the nearest other depot to a driver past their first delivery, with the empty leg priced and timed in', () => {
    const f = market();
    const rows = f.board('kestrel', viewer(false, 3));
    const remote = rows.find((r) => r.remote);
    expect(remote).toBeDefined();
    expect(remote!.from).not.toBe('kestrel');
    expect(remote!.stage).toBe('pickup');
    const offer = f.offer(remote!.id)!;
    expect(remote!.pay).toBe(round5(offer.pay * FREIGHT.remotePremium));
    const leg = sim.legalRoutes[`kestrel>${offer.from}`];
    expect(remote!.dist).toBe(offer.distance + leg.distance);
    expect(remote!.target).toBeCloseTo((offer.legalTime + leg.time + DEADLINE.startStop * 2) * DEADLINE.slack + DEADLINE.grace, 6);
    // the local rows are the depot's own loads
    expect(rows.filter((r) => !r.remote).every((r) => r.from === 'kestrel')).toBe(true);
  });

  it('raises comparable quotes as the destination runs short, within the configured bound, and never a quote already accepted', () => {
    // Terra Nova's food goes only to Jove here (the other takers are full), so every offer compares like for like
    const full = { food: { start: 160 } };
    const base = (joveFood: number) => profiles({ jove: { food: { start: joveFood } }, vesta: full, glacier: full, aurum: full });
    const calm = market(new Economy(base(100)));
    const low = market(new Economy(base(10)));
    const a = calm.board('terra', viewer(true)), b = low.board('terra', viewer(true));
    expect(a.map((r) => [r.to, r.cls, r.qty])).toEqual(b.map((r) => [r.to, r.cls, r.qty]));
    for (let i = 0; i < a.length; i++) {
      expect(b[i].pay).toBeGreaterThan(a[i].pay);
      expect(b[i].pay).toBeLessThanOrEqual(round5(a[i].pay * (1 + FREIGHT.shortagePayMax)));
      const o = low.offer(b[i].id)!;
      expect(o.urgency).toBeCloseTo((80 - 10) / 80, 6);
      expect(o.base).toBe(a[i].pay);
    }
    // a colony going short pays the full premium
    const eco = new Economy(base(0));
    eco.advance(36_000);
    expect(eco.stock('jove', 'food').short).toBe(true);
    const starving = market(eco).board('terra', viewer(true));
    for (let i = 0; i < a.length; i++) expect(starving[i].pay).toBe(round5(a[i].pay * (1 + FREIGHT.shortagePayMax)));
    // accepted pay is fixed: the shortage that follows raises only new quotes
    const c = calm.accept(a[0].id, 'ada', 'terra', 0)!;
    expect(c.pay).toBe(a[0].pay);
    calm.economy.setOutput('jove', 'water', 0);
    for (let h = 0; h < 30; h++) calm.economy.advance(3_600_000);
    expect(calm.economy.stock('jove', 'food').wanted).toBeGreaterThan(0);
    expect(calm.contract(c.id)!.pay).toBe(a[0].pay);
    calm.board('terra', viewer(true, 0, 30 * 3_600_000 + 1));
    // every taker has gone short meanwhile (nothing was hauled): every fresh quote carries a premium
    const fresh = calm.allOffers();
    expect(fresh.length).toBeGreaterThan(0);
    for (const o of fresh) { expect(o.urgency).toBeGreaterThan(0); expect(o.pay).toBeGreaterThan(o.base); }
  });

  it('withdraws offers past their time and quotes afresh', () => {
    const f = market();
    const first = f.board('vesta', viewer(true));
    const later = f.board('vesta', viewer(true, 0, FREIGHT.offerTtlMs));
    expect(later.length).toBe(3);
    expect(later.every((r) => !first.some((o) => o.id === r.id))).toBe(true);
    expect(f.accept(first[0].id, 'ada', 'vesta', FREIGHT.offerTtlMs)).toBeNull();
  });
});

describe('reservations', () => {
  it('reserves the goods and claims the room as one action, or does neither', () => {
    const eco = new Economy(), f = market(eco);
    const job = f.board('terra', viewer(true))[0];
    const before = { src: eco.stock('terra', 'food'), dst: eco.stock(job.to, 'food') };
    // every other room at the destination is spoken for: the claim cannot be made, so the goods are not reserved either
    expect(eco.claim(job.to, 'food', before.dst.free)).toBe(true);
    expect(f.accept(job.id, 'ada', 'terra', 0)).toBeNull();
    expect(eco.stock('terra', 'food').available).toBe(before.src.available);
    expect(eco.stock('terra', 'food').reserved).toBe(before.src.reserved);
    expect(f.offer(job.id)).toBeNull();
    // with the room back, the next board offers and the claim goes through with the reservation
    expect(eco.unclaim(job.to, 'food', before.dst.free)).toBe(true);
    const next = f.board('terra', viewer(true))[0];
    const c = f.accept(next.id, 'ada', 'terra', 0)!;
    expect(c).not.toBeNull();
    expect(eco.stock('terra', 'food').available).toBe(before.src.available - next.qty!);
    expect(eco.stock('terra', 'food').reserved).toBe(next.qty);
    expect(eco.stock(next.to, 'food').claimed).toBe(next.qty);
    expect(eco.stock(next.to, 'food').free).toBe(eco.stock(next.to, 'food').capacity - 100 - next.qty!);
    expect(f.contractOf('ada')).toBe(c);
    // one contract at a time per holder
    expect(f.accept(f.board('terra', viewer(true))[0].id, 'ada', 'terra', 0)).toBeNull();
  });

  it('lets exactly one of two claims on the last units through, and the loser gets a refreshed board, never negative stock', () => {
    // Terra Nova has five spare crates: both offers on its board want them
    const eco = new Economy(profiles({ terra: { food: { start: 65 } } })), f = market(eco);
    const rows = f.board('terra', viewer(true));
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows.every((r) => r.qty! <= 5)).toBe(true);
    const [a, b] = rows;
    const spare = eco.stock('terra', 'food').spare;
    const win = f.accept(a.id, 'ada', 'terra', 0), lose = f.accept(b.id, 'bo', 'terra', 0);
    expect(win).not.toBeNull();
    expect(lose).toBeNull();
    expect(win!.holder).toBe('ada');
    expect(eco.stock('terra', 'food').available).toBe(65 - a.qty!);
    expect(eco.stock('terra', 'food').spare).toBe(spare - a.qty!);
    expect(eco.stock('terra', 'food').available).toBeGreaterThanOrEqual(0);
    // the stale offer is gone, and the board shows what can still be had: nothing from here of a size worth a run, so
    // a pickup the driver can take at another depot leads it
    expect(f.offer(b.id)).toBeNull();
    const after = f.board('terra', viewer(true));
    expect(after.filter((r) => r.from === 'terra')).toEqual([]);
    expect(after[0]).toMatchObject({ remote: true, locked: false });
    // the same race the other way round, in a fresh world, lets the other driver win: the first claim wins, not a name
    const eco2 = new Economy(profiles({ terra: { food: { start: 65 } } })), g = market(eco2);
    const [a2, b2] = g.board('terra', viewer(true));
    expect(g.accept(b2.id, 'bo', 'terra', 0)).not.toBeNull();
    expect(g.accept(a2.id, 'ada', 'terra', 0)).toBeNull();
  });
});

describe('a contract', () => {
  function taken(station = 'terra', holder = 'ada') {
    const eco = new Economy(), f = market(eco);
    const total = units(eco);
    const job = f.board(station, viewer(true))[0];
    const c = f.accept(job.id, holder, station, 1000)!;
    return { eco, f, job, c, total };
  }

  it('moves its units shelf → reserved → on the road → delivered, each step once, and settles once', () => {
    const { eco, f, job, c, total } = taken();
    const q = job.qty!, src = () => eco.stock('terra', 'food'), dst = () => eco.stock(job.to, 'food');
    expect(c.status).toBe('accepted');
    expect([src().available, src().reserved, dst().claimed, dst().incoming]).toEqual([150 - q, q, q, 0]);
    expect(f.deliver(c.id, 2000)).toBeNull(); // nothing aboard yet
    expect(f.load(c.id, 2000)).toBe(true);
    expect(c.status).toBe('loaded');
    expect([src().available, src().reserved, dst().claimed, dst().incoming]).toEqual([150 - q, 0, 0, q]);
    expect(f.load(c.id, 2000)).toBe(false);
    expect(f.deliver(c.id, 3000)).toBe(q);
    expect([dst().incoming, dst().available]).toEqual([0, 100 + q]);
    expect(c.status).toBe('delivered');
    expect(c.closedMs).toBe(3000);
    expect(f.deliver(c.id, 3000)).toBeNull();
    expect(f.contractOf('ada')).toBeNull();
    expect(f.contract(c.id)).toBe(c);
    expect(f.active()).toEqual([]);
    expect(units(eco)).toBe(total);
  });

  it('cancelled before loading gives the goods and the room back; cancelled after loading writes the load off', () => {
    const a = taken();
    expect(a.f.cancel(a.c.id, 1500)).toBe('released');
    expect(a.c.status).toBe('cancelled');
    expect(a.c.reason).toBe('cancelled');
    expect(a.eco.stock('terra', 'food').available).toBe(150);
    expect(a.eco.stock('terra', 'food').reserved).toBe(0);
    expect(a.eco.stock(a.job.to, 'food').claimed).toBe(0);
    expect(units(a.eco)).toBe(a.total);
    expect(a.f.cancel(a.c.id, 1500)).toBeNull();
    const b = taken();
    b.f.load(b.c.id, 1500);
    expect(b.f.cancel(b.c.id, 1600)).toBe('lost');
    expect(b.c.status).toBe('failed');
    expect(b.c.reason).toBe('lost');
    expect(b.eco.stock(b.job.to, 'food').incoming).toBe(0);
    expect(b.eco.stock(b.job.to, 'food').available).toBe(100);
    expect(b.eco.stock('terra', 'food').available).toBe(150 - b.job.qty!);
    // the lost crates are gone from the world: nothing was made to balance them
    expect(units(b.eco)).toBe(b.total - b.job.qty!);
  });

  it('failed by its clock or its holder releases or loses what it held the same way', () => {
    const a = taken();
    expect(a.f.fail(a.c.id, 'timeout', 1500)).toBe('released');
    expect(a.c).toMatchObject({ status: 'failed', reason: 'timeout' });
    expect(units(a.eco)).toBe(a.total);
    expect(a.eco.stock('terra', 'food').reserved).toBe(0);
    const b = taken();
    b.f.load(b.c.id, 1500);
    expect(b.f.fail(b.c.id, 'confiscated', 1600)).toBe('lost');
    expect(b.c).toMatchObject({ status: 'failed', reason: 'confiscated' });
    expect(units(b.eco)).toBe(b.total - b.job.qty!);
    expect(b.f.fail(b.c.id, 'timeout', 1700)).toBeNull();
  });

  it('is kept in the checkpoint with the open offers and comes back the same', () => {
    const { eco, f, c } = taken();
    f.board('vesta', viewer(false, 2, 1000));
    const cp = f.checkpoint();
    const g = new Freight(eco, roads, { seed: 7 });
    g.restore(JSON.parse(JSON.stringify(cp)));
    expect(g.checkpoint()).toEqual(cp);
    expect(g.contract(c.id)).toEqual(c);
    expect(g.allOffers().map((o) => o.id).sort()).toEqual(f.allOffers().map((o) => o.id).sort());
    expect(() => g.restore({ v: 99 })).toThrow(/freight checkpoint/);
    // closed contracts are kept for the record, up to a limit
    g.load(c.id, 2000); g.deliver(c.id, 3000);
    expect(g.checkpoint().closed.map((k) => k.id)).toEqual([c.id]);
  });
});

describe('after a restart', () => {
  it('adopts a contract a seat carries that the kept market does not know, reserving or dispatching its units now', () => {
    const eco = new Economy(), f = market(eco);
    const q = 8;
    const k = f.adopt({ id: 'c_x', holder: 'a1', from: 'terra', to: 'jove', commodity: 'food', qty: q, cls: 1, pay: 300, target: 400, remote: false, acceptedMs: 0, loadedMs: null, loaded: false });
    expect(k).toMatchObject({ status: 'accepted', backed: true });
    expect(eco.stock('terra', 'food').reserved).toBe(q);
    expect(eco.stock('jove', 'food').claimed).toBe(q);
    const l = f.adopt({ id: 'c_y', holder: 'a2', from: 'terra', to: 'jove', commodity: 'food', qty: q, cls: 1, pay: 300, target: 400, remote: false, acceptedMs: 0, loadedMs: null, loaded: true });
    expect(l).toMatchObject({ status: 'loaded', backed: true });
    expect(eco.stock('jove', 'food').incoming).toBe(q);
    expect(f.adopt({ ...k, loaded: false })).toBe(k); // once
    // units that cannot be found (the depot has none spare) make an unbacked contract: it never delivers stock it has not got
    const bare = new Economy(profiles({ terra: { food: { start: 0 } } })), g = market(bare), total = units(bare);
    const u = g.adopt({ id: 'c_z', holder: 'a3', from: 'terra', to: 'jove', commodity: 'food', qty: q, cls: 1, pay: 300, target: 400, remote: false, acceptedMs: 0, loadedMs: null, loaded: true });
    expect(u.backed).toBe(false);
    expect(g.deliver('c_z', 10)).toBe(0);
    expect(units(bare)).toBe(total);
  });

  it('lands, releases or writes off what the books say was settled since the checkpoint, once', () => {
    const eco = new Economy(), f = market(eco);
    const rows = f.board('terra', viewer(true));
    const d = f.accept(rows[0].id, 'a1', 'terra', 0)!, c = f.accept(rows[1].id, 'a2', 'terra', 0)!, x = f.accept(rows[2].id, 'a3', 'terra', 0)!;
    f.load(d.id, 0); f.load(x.id, 0);
    const total = units(eco), jove = eco.stock(d.to, 'food').available;
    f.reconcile([{ id: d.id, status: 'delivered' }, { id: c.id, status: 'cancelled' }, { id: x.id, status: 'failed' }, { id: 'c_unknown', status: 'delivered' }], 5);
    expect(f.contract(d.id)).toMatchObject({ status: 'delivered' });
    expect(f.contract(c.id)).toMatchObject({ status: 'cancelled' });
    expect(f.contract(x.id)).toMatchObject({ status: 'failed', reason: 'restore' });
    expect(eco.stock(d.to, 'food').available).toBe(jove + d.qty);
    expect(eco.stock('terra', 'food').reserved).toBe(0);
    expect(units(eco)).toBe(total - x.qty);
    f.reconcile([{ id: d.id, status: 'delivered' }], 6);
    expect(eco.stock(d.to, 'food').available).toBe(jove + d.qty);
    expect(f.active()).toEqual([]);
  });
});

describe('a board past the first delivery', () => {
  it('always leads with a row the driver can take while the market has one, however many bigger loads are older', () => {
    for (const seed of [11, 5, 1]) {
      const eco = new Economy(), f = new Freight(eco, roads, { seed, ids: counter() });
      const rookie = { rank: 0, first: false, nowMs: 0 };
      // many drivers take the open loads one after another: the starters are replaced, the old big loads stay
      for (let n = 0; n < 12; n++) {
        const rows = f.board('terra', { ...rookie, nowMs: n * 1000 });
        const open = rows.find((r) => !r.locked);
        const any = f.allOffers().some((o) => CLASSES[o.cls].rank === 0);
        if (any) expect(open, `seed ${seed}, board ${n}`).toBeDefined();
        if (!open) break;
        expect(rows[0].locked).toBeFalsy();
        const c = f.accept(open.id, `a${n}`, 'terra', n * 1000, 0)!;
        expect(c).not.toBeNull();
        f.cancel(c.id, n * 1000);
      }
    }
  });
  it('keeps starter loads on the market when the depot\'s board is already full of bigger ones', () => {
    const eco = new Economy(), f = market(eco);
    f.board('terra', viewer(true));
    for (const o of f.offersFrom('terra').filter((x) => x.cls === 0)) f.accept(o.id, `h_${o.id}`, 'terra', 0);
    // the board is topped up to its size with whatever lots fit, then both starters are taken again
    f.refresh('terra', 1);
    for (const o of f.offersFrom('terra').filter((x) => x.cls === 0)) f.accept(o.id, `h_${o.id}`, 'terra', 1);
    f.refresh('terra', 2);
    expect(f.offersFrom('terra').filter((o) => o.cls === 0).length).toBeGreaterThan(0);
  });
});

describe('an offer settled after the checkpoint', () => {
  it('is withdrawn on restore whatever became of it, and a delivery moves its units once', () => {
    const ids = counter(), eco = new Economy(), f = market(eco, ids);
    const rows = f.board('terra', viewer(true));
    const kept = f.checkpoint(), stock = eco.checkpoint();
    // after the checkpoint: one taken and cancelled, one taken and delivered; then the process is lost
    const [x, y] = rows;
    const eco2 = new Economy(); eco2.restore(stock);
    const g = market(eco2, ids); g.restore(kept);
    expect(g.offer(x.id)).not.toBeNull();
    const before = { src: eco2.stock('terra', 'food').available, dst: eco2.stock(y.to, 'food').available }, total = units(eco2);
    g.reconcile([{ id: x.id, status: 'cancelled' }, { id: y.id, status: 'delivered' }], 5);
    expect(g.offer(x.id)).toBeNull();
    expect(g.offer(y.id)).toBeNull();
    expect(g.board('terra', viewer(true)).some((r) => r.id === x.id || r.id === y.id)).toBe(false);
    expect(g.accept(x.id, 'a9', 'terra', 6)).toBeNull();
    expect(eco2.stock('terra', 'food').available).toBe(before.src - y.qty!);
    expect(eco2.stock(y.to, 'food').available).toBe(before.dst + y.qty!);
    expect(eco2.stock('terra', 'food').reserved).toBe(0);
    expect(units(eco2)).toBe(total);
    g.reconcile([{ id: y.id, status: 'delivered' }], 7);
    expect(eco2.stock(y.to, 'food').available).toBe(before.dst + y.qty!);
  });
});

describe('lots', () => {
  it('size each rig class by its payload, from three units up', () => {
    expect(lotMin(0)).toBe(FREIGHT.minLot);
    for (let c = 1; c < CLASSES.length; c++) expect(lotMin(c)).toBe(lotMax(c - 1) + 1);
    expect(classFor(3)).toBe(0); expect(classFor(6)).toBe(0); expect(classFor(7)).toBe(1); expect(classFor(38)).toBe(3); expect(classFor(99)).toBe(3);
  });
});
