import { describe, expect, it } from 'vitest';
import { COLONIES, PROFILES, type Commodity, type StockProfile } from './colonies';
import { COMMODITIES, ColonyEconomy, CYCLE_MS, Economy, OUTPUT_MAX, validateProfile } from './economy';
import { Network } from './network';
import { Authority } from './multiplayer/authority';
import { Rng } from './sim/rng';

const HOUR = 3_600_000;
const stations = COLONIES.map((c) => c.station);

/** every number the books hold, whole: for comparing two economies exactly */
const books = (e: Economy) => JSON.stringify(e.checkpoint());

function lone(p: Partial<StockProfile> & { commodity?: Commodity }): Economy {
  return new Economy({ x: [{ commodity: 'water', produce: 0, consume: 0, capacity: 100, target: 50, start: 50, ...p }], y: [{ commodity: 'water', produce: 5, consume: 0, capacity: 100, target: 50, start: 50 }] });
}

describe('colony profiles', () => {
  it('has the eight colonies, each with stable IDs, one export and two needs that match the colony table', () => {
    expect(Object.keys(PROFILES).sort()).toEqual([...stations].sort());
    for (const c of COLONIES) {
      const made = PROFILES[c.station].filter((p) => p.produce > 0).map((p) => p.commodity);
      const used = PROFILES[c.station].filter((p) => p.consume > 0).map((p) => p.commodity);
      expect(made, c.station).toEqual([c.exports]);
      expect([...used].sort(), c.station).toEqual([...c.needs].sort());
      for (const p of PROFILES[c.station]) expect(() => validateProfile(p, c.station)).not.toThrow();
    }
  });

  it('has a producer and a consumer for every commodity, enough made to cover what is used, and not a flood', () => {
    for (const cm of COMMODITIES) {
      let make = 0, use = 0;
      const makers = new Set<string>(), users = new Set<string>();
      for (const [st, ps] of Object.entries(PROFILES)) for (const p of ps) if (p.commodity === cm) {
        make += p.produce; use += p.consume;
        if (p.produce > 0) makers.add(st);
        if (p.consume > 0) users.add(st);
      }
      expect(makers.size, `${cm} producers`).toBeGreaterThanOrEqual(1);
      expect(users.size, `${cm} consumers`).toBeGreaterThanOrEqual(3);
      expect(make / use, `${cm} make over use`).toBeGreaterThanOrEqual(1.1);
      expect(make / use, `${cm} make over use`).toBeLessThanOrEqual(1.5);
    }
  });

  it('gives each colony a useful export and two imports that another colony makes, and a drivable road between them', () => {
    const net = new Network();
    for (const c of COLONIES) {
      const buyers = COLONIES.filter((o) => o.station !== c.station && o.needs.includes(c.exports));
      expect(buyers.length, `${c.station} export`).toBeGreaterThanOrEqual(2);
      for (const n of c.needs) {
        const sellers = COLONIES.filter((o) => o.station !== c.station && o.exports === n);
        expect(sellers.length, `${c.station} import ${n}`).toBeGreaterThanOrEqual(1);
        for (const s of sellers) {
          const goals = net.stationGoals(net.byId[c.station]);
          expect(net.byId[s.station].dep.some((seg) => net.route(seg, 100, goals)), `${s.station} → ${c.station}`).toBe(true);
        }
      }
    }
  });

  it('keeps the starting stock and targets inside the stores, and starts no colony short', () => {
    for (const [st, ps] of Object.entries(PROFILES)) for (const p of ps) {
      expect(p.start, `${st}/${p.commodity}`).toBeLessThanOrEqual(p.capacity);
      expect(p.start, `${st}/${p.commodity} starts at or above its target`).toBeGreaterThanOrEqual(p.target);
    }
  });

  it('refuses a profile that is inconsistent', () => {
    const ok: StockProfile = { commodity: 'water', produce: 1, consume: 0, capacity: 10, target: 5, start: 5 };
    expect(() => validateProfile(ok)).not.toThrow();
    for (const bad of [
      { ...ok, produce: 0 }, { ...ok, consume: 1 }, { ...ok, produce: -1 }, { ...ok, produce: 0.05 }, { ...ok, produce: NaN },
      { ...ok, capacity: 0 }, { ...ok, start: 11 }, { ...ok, target: 11 }, { ...ok, start: 1.5 }, { ...ok, commodity: 'fuel' as Commodity },
    ]) expect(() => validateProfile(bad), JSON.stringify(bad)).toThrow();
  });
});

describe('production and consumption', () => {
  it('makes and uses stock by the hour at the profile rates', () => {
    const e = new Economy();
    expect(e.stock('terra', 'food').available).toBe(150);
    expect(e.stock('terra', 'water').available).toBe(100);
    e.advance(4 * HOUR);
    expect(e.stock('terra', 'food').available).toBe(270);
    expect(e.stock('terra', 'water').available).toBe(4);
    expect(e.stock('terra', 'ore').available).toBe(40);
    expect(e.elapsedMs).toBe(4 * HOUR);
  });

  it('stops making at capacity and keeps what it holds', () => {
    const e = new Economy();
    e.advance(100 * HOUR);
    const food = e.stock('terra', 'food');
    expect(food.available).toBe(food.capacity);
    expect(food.free).toBe(0);
    e.advance(HOUR);
    expect(e.stock('terra', 'food').available).toBe(300);
  });

  it('records unmet demand when a store is empty, stays at zero and never goes negative', () => {
    const e = new Economy();
    e.advance(40 * HOUR);
    const s = e.stock('terra', 'water'); // 100 units, 24 an hour: dry after 4 hours 10 minutes
    expect(s.available).toBe(0);
    expect(s.short).toBe(true);
    expect(s.unmet).toBe(40 * 24 - 100);
    expect(s.hoursOfCover).toBe(0);
    for (const c of e.readModel()) for (const k of c.stocks) { expect(k.available).toBeGreaterThanOrEqual(0); expect(k.available).toBeLessThanOrEqual(k.capacity); }
  });

  it('uses a partly met cycle as far as the stock goes, counting only the rest as unmet', () => {
    const e = lone({ produce: 0, consume: 5, start: 0, capacity: 10, target: 0 });
    e.advance(CYCLE_MS);
    expect(e.stock('x', 'water').unmet).toBe(0);
    expect(e.checkpoint().slots[0].unmet).toBe(50);
    const f = lone({ produce: 0, consume: 5, start: 1, capacity: 10, target: 0 });
    f.advance(CYCLE_MS);
    expect(f.checkpoint().slots[0].available).toBe(950); // 1 unit covers the 0.05 used each cycle
    f.advance(19 * CYCLE_MS);
    expect(f.checkpoint().slots[0]).toMatchObject({ available: 0, unmet: 0, short: false });
    f.advance(CYCLE_MS);
    expect(f.checkpoint().slots[0]).toMatchObject({ available: 0, unmet: 50, short: true });
  });

  it('runs every colony and commodity at once without any one touching another', () => {
    const e = new Economy();
    e.advance(2 * HOUR); // short of the time any store fills or empties
    const view = e.readModel();
    expect(view.map((c) => c.station)).toEqual(stations);
    for (const c of view) {
      expect(c.stocks.length).toBe(3);
      for (const k of c.stocks) {
        const p = PROFILES[c.station].find((q) => q.commodity === k.commodity)!;
        expect(k.available, `${c.station}/${k.commodity}`).toBe(p.start + 2 * p.produce - 2 * p.consume);
      }
    }
  });

  it('reads the same however far the clock jumps: nothing overflows at a century of world time', () => {
    const e = new Economy();
    e.advance(100 * 365 * 24 * HOUR);
    for (const c of e.readModel()) for (const k of c.stocks) {
      expect(Number.isSafeInteger(k.unmet)).toBe(true);
      expect(k.available).toBeGreaterThanOrEqual(0);
      expect(k.available).toBeLessThanOrEqual(k.capacity);
      expect(k.role === 'producer' ? k.available : 0).toBe(k.role === 'producer' ? k.capacity : 0);
    }
    expect(e.stock('terra', 'water').unmet).toBeGreaterThan(0);
  });

  it('ignores a step that is not a positive finite time', () => {
    const e = new Economy(), before = books(e);
    for (const ms of [0, -5, NaN, Infinity, -Infinity]) e.advance(ms);
    expect(books(e)).toBe(before);
  });
});

describe('available, reserved and incoming stay apart', () => {
  it('never consumes reserved stock', () => {
    const e = new Economy();
    expect(e.reserve('terra', 'water', 100)).toBe(true);
    const s0 = e.stock('terra', 'water');
    expect(s0).toMatchObject({ available: 0, reserved: 100, held: 100 });
    e.advance(20 * HOUR);
    const s = e.stock('terra', 'water');
    expect(s.reserved).toBe(100);
    expect(s.available).toBe(0);
    expect(s.short).toBe(true);
    expect(s.unmet).toBe(20 * 24);
  });

  it('does not count reserved or incoming goods as usable, spare or wanted', () => {
    const e = new Economy();
    e.reserve('jove', 'water', 140);          // of 150
    e.reserve('glacier', 'water', 10);
    const jove = e.stock('jove', 'water');
    expect(jove).toMatchObject({ available: 10, reserved: 140, spare: 0, wanted: 50 });
    e.dispatch('glacier', 'terra', 'water', 10);
    const terra = e.stock('terra', 'water');
    expect(terra).toMatchObject({ available: 100, incoming: 10, wanted: 0 });
    // a dry colony with a load on the road is still short until the load arrives
    const dry = new Economy();
    dry.advance(20 * HOUR);
    dry.reserve('glacier', 'water', 10);
    dry.dispatch('glacier', 'terra', 'water', 10);
    const t = dry.stock('terra', 'water');
    expect(t.available).toBe(0);
    expect(t.incoming).toBe(10);
    expect(t.wanted).toBe(80);
    dry.advance(HOUR);
    expect(dry.stock('terra', 'water').incoming).toBe(10);
    expect(dry.stock('terra', 'water').short).toBe(true);
    expect(dry.arrive('terra', 'water', 10)).toBe(10);
    expect(dry.stock('terra', 'water')).toMatchObject({ available: 10, incoming: 0 });
  });

  it('moves goods between the three places with nothing made or lost', () => {
    const e = new Economy();
    const total = () => e.readModel().flatMap((c) => c.stocks).filter((k) => k.commodity === 'water').reduce((n, k) => n + k.available + k.reserved + k.incoming, 0);
    const start = total();
    expect(e.reserve('jove', 'water', 30)).toBe(true);
    expect(total()).toBe(start);
    expect(e.release('jove', 'water', 10)).toBe(true);
    expect(e.stock('jove', 'water')).toMatchObject({ available: 130, reserved: 20 });
    expect(e.dispatch('jove', 'terra', 'water', 20)).toBe(true);
    expect(e.stock('jove', 'water')).toMatchObject({ reserved: 0, held: 130 });
    expect(total()).toBe(start);
    expect(e.arrive('terra', 'water', 20)).toBe(20);
    expect(e.stock('terra', 'water').available).toBe(120);
    expect(total()).toBe(start);
  });

  it('refuses what is not there, what is not whole and what will not fit, changing nothing', () => {
    const e = new Economy(), before = books(e);
    expect(e.reserve('terra', 'water', 101)).toBe(false);
    expect(e.reserve('terra', 'water', 0)).toBe(false);
    expect(e.reserve('terra', 'water', -3)).toBe(false);
    expect(e.reserve('terra', 'water', 1.5)).toBe(false);
    expect(e.reserve('terra', 'water', NaN)).toBe(false);
    expect(e.release('terra', 'water', 1)).toBe(false);
    expect(e.dispatch('jove', 'terra', 'water', 1)).toBe(false);          // nothing reserved
    expect(e.arrive('terra', 'water', 5)).toBe(0);                        // nothing incoming
    expect(books(e)).toBe(before);
    e.reserve('jove', 'water', 100);
    expect(e.dispatch('jove', 'terra', 'water', 100)).toBe(false);        // 100 + 100 > 160: no room, so it does not leave
    expect(e.stock('jove', 'water').reserved).toBe(100);
    expect(() => e.reserve('terra', 'gold', 1)).toThrow(/does not keep/);
    expect(() => e.setOutput('terra', 'water', 0)).toThrow(/does not make/);
  });

  it('counts reserved goods against capacity, so a store cannot be overfilled', () => {
    const e = lone({ produce: 50, consume: 0, start: 90, capacity: 100, target: 10 });
    e.reserve('x', 'water', 90);
    e.advance(10 * HOUR);
    const s = e.stock('x', 'water');
    expect(s.available).toBe(10);
    expect(s.held).toBe(100);
    expect(s.free).toBe(0);
  });
});

describe('equivalence of one interval and many', () => {
  const sizes = (seed: number, total: number) => {
    const rng = new Rng(seed), out: number[] = [];
    let left = total;
    while (left > 0) { const n = Math.min(left, 1 + rng.int(rng.chance(0.5) ? 5_000 : 400_000)); out.push(n); left -= n; }
    return out;
  };

  it('gives the same books for one 30-hour step, a thousand uneven steps and one-second steps', () => {
    const total = 30 * HOUR + 12_345;
    const one = new Economy(); one.advance(total);
    for (const seed of [1, 2, 3, 77]) {
      const many = new Economy();
      for (const n of sizes(seed, total)) many.advance(n);
      expect(books(many), `seed ${seed}`).toBe(books(one));
    }
    const secs = new Economy();
    for (let i = 0; i < 30 * 3600; i++) secs.advance(1000);
    secs.advance(12_345);
    expect(books(secs)).toBe(books(one));
  });

  it('keeps the part of a cycle it has not run, and runs it with the next step', () => {
    const e = new Economy();
    e.advance(CYCLE_MS - 1);
    expect(e.cycleCount).toBe(0);
    expect(e.stock('terra', 'water').available).toBe(100);
    e.advance(1);
    expect(e.cycleCount).toBe(1);
    expect(e.elapsedMs).toBe(CYCLE_MS);
  });

  it('is unchanged by shortage or full stores in between, with reservations made between steps', () => {
    const script = (e: Economy, split: boolean) => {
      const step = (ms: number) => { if (split) for (let left = ms; left > 0; left -= Math.min(left, 777_000)) e.advance(Math.min(left, 777_000)); else e.advance(ms); };
      step(10 * HOUR);
      e.reserve('jove', 'water', 60);
      step(15 * HOUR);
      e.dispatch('jove', 'terra', 'water', 60);
      step(5 * HOUR);
      e.arrive('terra', 'water', 60);
      e.setOutput('glacier', 'water', 0);
      step(20 * HOUR);
      e.setOutput('glacier', 'water', 1000);
      step(40 * HOUR);
    };
    const a = new Economy(), b = new Economy();
    script(a, false); script(b, true);
    expect(books(b)).toBe(books(a));
  });

  it('gives the same books after a restart in the middle as without one', () => {
    const through = new Economy(); through.advance(50 * HOUR + 4321);
    const first = new Economy(); first.advance(20 * HOUR + 1111);
    const saved = JSON.parse(JSON.stringify(first.checkpoint()));
    const second = new Economy(); second.restore(saved);
    expect(books(second)).toBe(books(first));
    second.advance(30 * HOUR + 3210);
    expect(books(second)).toBe(books(through));
  });

  it('matches in the world: full ticks, one quiet step and many quiet steps', () => {
    const ticks = 6000; // 120 world seconds, 3.33 cycles
    const full = new Authority({ seed: 11, populate: false });
    for (let i = 0; i < ticks; i++) full.step();
    const quiet = new Authority({ seed: 11, populate: false });
    quiet.quietStep(ticks * 20);
    const bits = new Authority({ seed: 11, populate: false });
    const pieces = Array.from({ length: 60 }, (_, i) => 1000 + (i % 3) * 7);
    for (const ms of pieces) bits.quietStep(ms);
    bits.quietStep(ticks * 20 - pieces.reduce((a, b) => a + b, 0));
    expect(books(quiet.economy)).toBe(books(full.economy));
    expect(books(bits.economy)).toBe(books(full.economy));
    expect(full.economy.cycleCount).toBe(3);
  }, 60_000);

  it('matches as a world system over an hour of 20 ms ticks against one quiet hour and a restart halfway', () => {
    const full = new ColonyEconomy(), quiet = new ColonyEconomy(), restarted = new ColonyEconomy();
    for (let i = 0; i < 180_000; i++) full.step(20);
    quiet.quietStep(180_000 * 20);
    for (let i = 0; i < 90_000; i++) restarted.step(20);
    const next = new ColonyEconomy();
    next.restore(JSON.parse(JSON.stringify(restarted.checkpoint())));
    for (let i = 0; i < 90_000; i++) next.step(20);
    expect(books(quiet.economy)).toBe(books(full.economy));
    expect(books(next.economy)).toBe(books(full.economy));
    expect(full.economy.elapsedMs).toBe(HOUR);
  });

  it('survives the world checkpoint and restore with the stocks intact', () => {
    const a = new Authority({ seed: 11, populate: false });
    a.quietStep(7 * HOUR);
    a.economy.reserve('jove', 'water', 25);
    const cp = JSON.parse(JSON.stringify(a.checkpoint()));
    expect(cp.systems.colonies).toBeDefined();
    const b = new Authority({ seed: 11, populate: false });
    b.restore(cp);
    expect(books(b.economy)).toBe(books(a.economy));
    a.quietStep(3 * HOUR); b.quietStep(3 * HOUR);
    expect(books(b.economy)).toBe(books(a.economy));
  });
});

describe('restoring a saved economy', () => {
  it('refuses an unreadable checkpoint and pulls bad numbers into range', () => {
    const e = new Economy();
    for (const bad of [null, 5, 'x', {}, { v: 99, slots: [] }, { v: 1 }]) expect(() => e.restore(bad)).toThrow();
    const cp = e.checkpoint();
    cp.slots[0] = { ...cp.slots[0], available: -50, reserved: 1e12, incoming: NaN as unknown as number, unmet: -1, output: 1e9 };
    cp.slots.push({ station: 'nowhere', commodity: 'water', available: 5, reserved: 0, incoming: 0, unmet: 0, short: false, recovered: 0, output: 1000 });
    cp.carry = CYCLE_MS * 9; cp.cycles = -4;
    const f = new Economy(); f.restore(cp);
    const out = f.checkpoint();
    const s = out.slots[0], cap = PROFILES[s.station].find((p) => p.commodity === s.commodity)!.capacity * 1000;
    expect(s.available).toBe(0);
    expect(s.reserved).toBeLessThanOrEqual(cap);
    expect(s.available + s.reserved + s.incoming).toBeLessThanOrEqual(cap);
    expect(s.incoming).toBe(0);
    expect(s.unmet).toBe(0);
    expect(s.output).toBe(OUTPUT_MAX);
    expect(out.carry).toBe(CYCLE_MS - 1);
    expect(out.cycles).toBe(0);
  });

  it('leaves a slot the checkpoint does not mention at its starting stock', () => {
    const e = new Economy();
    e.restore({ v: 1, carry: 0, cycles: 0, slots: [] });
    expect(books(e)).toBe(books(new Economy()));
  });
});

describe('a seeded water shortage and its recovery', () => {
  const WATER_USERS = ['terra', 'kestrel', 'vesta', 'ember', 'aurum'];

  /** The seed picks the colony that is cut off and how long the road stays closed. Water is hauled from the producers' spare. */
  function scenario(seed: number) {
    const rng = new Rng(seed);
    const victim = WATER_USERS[rng.int(WATER_USERS.length)];
    const closedHours = 20 + rng.int(20);
    const e = new Economy();
    const log: string[] = [];
    // glacier's pumps fail for the first stretch, jove carries on alone
    e.setOutput('glacier', 'water', 0);
    e.advance(closedHours * HOUR);
    const dry = e.stock(victim, 'water');
    log.push(`${victim} dry after ${closedHours}h: available ${dry.available} unmet ${dry.unmet}`);
    // the pumps come back and a haul goes out for what the victim wants
    e.setOutput('glacier', 'water', 1000);
    const want = e.stock(victim, 'water').wanted;
    let sent = 0;
    for (const from of ['jove', 'glacier']) {
      const take = Math.min(want - sent, e.stock(from, 'water').spare);
      if (take > 0 && e.reserve(from, 'water', take) && e.dispatch(from, victim, 'water', take)) sent += take;
    }
    return { e, victim, closedHours, sent, want, dry, log };
  }

  it('runs a colony dry, counts what it went without, then restores it once the water arrives', () => {
    for (const seed of [4, 9, 2026]) {
      const { e, victim, closedHours, sent, want, dry } = scenario(seed);
      const use = PROFILES[victim].find((p) => p.commodity === 'water')!.consume;
      expect(closedHours).toBeGreaterThanOrEqual(20);
      expect(dry.available, `seed ${seed}`).toBe(0);
      expect(dry.short).toBe(true);
      expect(dry.unmet).toBe(Math.floor(closedHours * use - 100)); // started with 100, nothing came
      expect(sent).toBe(want);
      expect(e.stock(victim, 'water').incoming).toBe(sent);
      // the load is on the road: not usable, still short
      e.advance(2 * HOUR);
      const road = e.stock(victim, 'water');
      expect(road).toMatchObject({ available: 0, incoming: sent, short: true });
      expect(road.unmet).toBeGreaterThan(dry.unmet);
      // it arrives; the colony drinks again and the shortage ends
      expect(e.arrive(victim, 'water', sent)).toBe(sent);
      e.advance(CYCLE_MS);
      const back = e.stock(victim, 'water');
      expect(back.short).toBe(false);
      expect(back.recovered).toBe(1);
      expect(back.available).toBeGreaterThan(0);
      expect(back.unmet).toBe(road.unmet);   // nothing more is owed once it is met
      // the producers refill their spare after the haul
      e.advance(30 * HOUR);
      for (const from of ['jove', 'glacier']) expect(e.stock(from, 'water').available).toBeGreaterThan(e.stock(from, 'water').target);
    }
  });

  it('gives the same shortage and recovery whether the time passes in one step or hundreds', () => {
    const a = scenario(2026);
    a.e.advance(2 * HOUR);
    a.e.arrive(a.victim, 'water', a.sent);
    a.e.advance(40 * HOUR);
    const b = (() => {
      const rng = new Rng(2026);
      const victim = WATER_USERS[rng.int(WATER_USERS.length)];
      const closedHours = 20 + rng.int(20);
      const e = new Economy();
      e.setOutput('glacier', 'water', 0);
      for (let i = 0; i < closedHours * 60; i++) e.advance(60_000);
      e.setOutput('glacier', 'water', 1000);
      const want = e.stock(victim, 'water').wanted;
      let sent = 0;
      for (const from of ['jove', 'glacier']) {
        const take = Math.min(want - sent, e.stock(from, 'water').spare);
        if (take > 0 && e.reserve(from, 'water', take) && e.dispatch(from, victim, 'water', take)) sent += take;
      }
      for (let i = 0; i < 120; i++) e.advance(60_000);
      e.arrive(victim, 'water', sent);
      for (let i = 0; i < 40 * 60; i++) e.advance(60_000);
      return e;
    })();
    expect(books(b)).toBe(books(a.e));
  });

  it('reads the shortage in the read model: a colony card and a job generator see wanted, spare and cover', () => {
    const e = new Economy();
    e.advance(3.5 * HOUR);
    const terra = e.colony('terra').stocks.find((k) => k.commodity === 'water')!;
    expect(terra).toMatchObject({ role: 'consumer', available: 16, consumePerHour: 24, producePerHour: 0, wanted: 64, spare: 0, hoursOfCover: 0.7, short: false });
    const jove = e.colony('jove').stocks.find((k) => k.commodity === 'water')!;
    expect(jove).toMatchObject({ role: 'producer', producePerHour: 60, consumePerHour: 0, wanted: 0, hoursOfCover: null, output: 1 });
    expect(jove.spare).toBe(jove.available - jove.target);
    e.advance(2 * HOUR);
    expect(e.stock('terra', 'water')).toMatchObject({ available: 0, short: true });
    expect(e.stock('terra', 'water').hoursOfCover).toBe(0);
  });
});
