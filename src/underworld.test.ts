import { describe, expect, it } from 'vitest';
import { COLONIES } from './colonies';
import { Economy } from './economy';
import { FREIGHT, Freight, lotMax, lotMin, type Contract, type FreightRoads } from './freight';
import { Rng } from './sim/rng';
import type { Job } from './sim/rules';
import { contactsFor, declarationOf, UNDERWORLD, Underworld, type ShadyViewer } from './underworld';

const HOUR = 3_600_000, stations = COLONIES.map((c) => c.station);
const legal: FreightRoads['legal'] = Object.fromEntries(stations.flatMap((a, i) => stations.map((b, j) => [`${a}>${b}`, { time: 40 + 12 * Math.abs(i - j), distance: 9000 + 3000 * Math.abs(i - j) }])));
const rule = { slack: 1.5, startStop: 10, grace: 20 };
/** repeatable numbers in place of the secure ones */
const entropy = (seed: number) => { const r = new Rng(seed); return () => Math.floor(r.next() * 2 ** 32); };
function world(seed = 11) {
  let n = 0;
  const economy = new Economy();
  const freight = new Freight(economy, { legal, corridor: () => false, deadline: rule, corridorDeadline: rule }, { seed, ids: () => `c_${++n}` });
  return { economy, freight, shady: new Underworld(freight, entropy(seed)) };
}
const who = (standing: number, nowMs = 0, rank = 9): ShadyViewer => ({ rank, standing, nowMs });
const units = (e: Economy) => { const t = e.totals(); return t.held - t.made + t.used + t.diverted; };
/** the first illegal job from `source` in any window, with where and when it is offered */
function find(w: ReturnType<typeof world>, source: string, standing = 99): { job: Job; at: string; now: number } {
  for (let k = 0; k < 50; k++) for (const at of stations) {
    const now = k * UNDERWORLD.windowMs, job = w.shady.board(at, who(standing, now)).find((j) => j.illegal!.source === source);
    if (job) return { job, at, now };
  }
  throw new Error(`no ${source} work`);
}
const books = (c: Contract) => ({ status: c.status, reason: c.reason });

describe('illegal offers', () => {
  it('come from three sources, each marked, riskier and better paid than the last and than the same legal run', () => {
    const w = world(), by = ['board', 'market', 'contact'].map((s) => find(w, s));
    by.forEach(({ job }, i) => {
      const x = job.illegal!, run = w.freight.price(job.from, job.to, job.cls);
      expect(x.risk).toBe(i + 1);
      expect(x.gain).toBeGreaterThan(0); expect(x.lose).toBeGreaterThan(x.gain);
      const pay = x.source === 'contact' ? job.pay / FREIGHT.remotePremium : job.pay;
      expect(pay / run.base).toBeGreaterThan(1.4);
      expect(Math.abs(pay / run.base - UNDERWORLD.terms[x.source].pay)).toBeLessThan(0.05);
    });
    const t = UNDERWORLD.terms;
    expect(t.board.pay < t.market.pay && t.market.pay < t.contact.pay).toBe(true);
    expect(t.board.gain < t.market.gain && t.market.gain < t.contact.gain).toBe(true);
  });

  it('keeps black markets to their docks, and always has one there for a new driver', () => {
    const w = world();
    for (let k = 0; k < 12; k++) for (const at of stations) {
      const rows = w.shady.board(at, who(0, k * UNDERWORLD.windowMs, 0)).filter((j) => j.illegal!.source === 'market');
      expect(rows.length).toBe(UNDERWORLD.sites.includes(at) ? UNDERWORLD.siteOffers : 0);
      if (rows.length) expect(rows.some((j) => !j.locked)).toBe(true);
    }
  });

  it('shows a contact only from the standing they ask for, and refuses a guess at one', () => {
    const w = world();
    for (const c of UNDERWORLD.contacts) {
      const met = w.shady.board(c.station, who(c.standing)).find((j) => j.illegal!.contact === c.id)!;
      expect(met.illegal!.contactName).toBe(c.name);
      expect(JSON.stringify(w.shady.board(c.station, who(c.standing - 1)))).not.toContain(c.name);
      expect(contactsFor(c.standing - 1)).not.toContain(c);
      // the id is real, but not for this driver, nor for anyone at another dock
      expect(w.shady.accept(met.id, 'a1', c.station, who(c.standing - 1))).toBeNull();
      expect(w.shady.accept(met.id, 'a1', stations.find((s) => s !== c.station)!, who(99))).toBeNull();
      expect(w.freight.contractOf('a1')).toBeNull();
      expect(w.shady.accept(met.id, `a-${c.id}`, c.station, who(c.standing))).not.toBeNull();
    }
  });

  it('stays as first drawn for its window, whoever looks and however often, and is taken by one driver', () => {
    const a = world(), first = stations.map((at) => a.shady.board(at, who(99)));
    for (let i = 0; i < 3; i++) for (const [k, at] of stations.entries()) expect(a.shady.board(at, who(99, i * 60_000))).toEqual(first[k]);
    const { job, at } = find(a, 'market');
    expect(a.shady.accept(job.id, 'a1', at, who(0))).not.toBeNull();
    expect(a.shady.accept(job.id, 'a2', at, who(0))).toBeNull();
    expect(a.shady.board(at, who(0)).some((j) => j.id === job.id)).toBe(false);
    // the next window brings another
    expect(a.shady.board(at, who(0, UNDERWORLD.windowMs)).filter((j) => j.illegal!.source === 'market').length).toBe(UNDERWORLD.siteOffers);
  });

  it('leaves every legal load that is on offer, and two starter loads, to legal drivers', () => {
    const w = world(), { job, at, now } = find(w, 'board'), col = COLONIES.find((c) => c.station === at)!;
    w.freight.refresh(at, now);
    const most = () => Math.max(FREIGHT.starters * lotMax(0), ...w.freight.offersFrom(at).map((o) => o.qty));
    const listed = () => w.shady.board(at, who(0, now)).some((j) => j.id === job.id);
    // take stock away until the diverted load would eat into what a legal driver could have had
    while (w.economy.stock(at, col.exports).spare - job.qty! >= most()) { expect(listed()).toBe(true); w.economy.reserve(at, col.exports, 1); }
    expect(listed()).toBe(false);
    expect(w.shady.accept(job.id, 'a1', at, who(0, now))).toBeNull();
    for (const o of w.freight.offersFrom(at)) expect(o.qty).toBeLessThanOrEqual(w.economy.stock(at, col.exports).spare);
    // one unit back, and it is on offer again; taken, every legal load can still be filled
    w.economy.release(at, col.exports, 1);
    expect(w.shady.accept(job.id, 'a1', at, who(0, now))).not.toBeNull();
    const before = w.freight.offersFrom(at).map((o) => o.id);
    w.freight.refresh(at, now);
    expect(w.freight.offersFrom(at).map((o) => o.id)).toEqual(expect.arrayContaining(before));
  });
});

describe('what a load is, and what its papers say', () => {
  it('short papers name a figure a legal load on the same trailer could have (#67)', () => {
    const seen = new Set<string>();
    for (let seed = 1; seed < 60; seed++) {
      const w = world(seed);
      for (const { station } of COLONIES) for (const j of w.shady.board(station, who(99, 0))) {
        const x = j.illegal!;
        if (x.source !== 'board') continue;
        seen.add(`${j.cls}`);
        expect(x.declared.qty).toBeGreaterThanOrEqual(lotMin(j.cls));
        expect(x.declared.qty).toBeLessThan(x.truth.qty);
        expect(x.truth.qty).toBeLessThanOrEqual(lotMax(j.cls));
      }
    }
    expect(seen.size).toBeGreaterThan(1);
  });

  it('declares an ordinary load and never what is aboard', () => {
    const w = world();
    for (const source of ['board', 'market', 'contact']) {
      const { job, at, now } = find(w, source), c = w.shady.accept(job.id, source, at, who(99, now))!, x = c.illicit!, d = declarationOf(c);
      expect(Object.keys(d).sort()).toEqual(['cargo', 'from', 'to']);
      const col = COLONIES.find((k) => k.station === c.from)!;
      expect(d.cargo.toLowerCase()).toContain(col.exports);
      expect(COLONIES.find((k) => k.station === c.to)!.needs).toContain(col.exports);
      if (source === 'board') { expect(x).toMatchObject({ goods: 'diverted', manifest: 'short', compartment: false }); expect(x.declared.qty).toBeLessThan(x.truth.qty); }
      else { expect(x).toMatchObject({ goods: 'contraband', manifest: 'forged', compartment: source === 'contact' }); expect(d.cargo).not.toContain(x.truth.label); }
      expect(job.cargo).toContain(x.truth.label);
    }
    const o = w.freight.board('jove', { rank: 9, first: false, nowMs: 0 })[0], c = w.freight.accept(o.id, 'legal', 'jove', 0)!;
    expect(c.illicit).toBeUndefined();
    expect(declarationOf(c)).toEqual({ cargo: o.cargo, from: c.from, to: c.to });
  });
});

describe('one settlement path', () => {
  type End = 'deliver' | 'cancel' | 'confiscate' | 'timeout';
  const end = (w: ReturnType<typeof world>, id: string, how: End, now: number) => how === 'deliver' ? w.freight.deliver(id, now) : how === 'cancel' ? w.freight.cancel(id, now) : w.freight.fail(id, how === 'confiscate' ? 'confiscated' : 'timeout', now);

  it('takes a diverted load out of circulation when it is loaded, once, however the job ends', () => {
    for (const how of ['deliver', 'cancel', 'confiscate', 'timeout'] as const) {
      const w = world(), { job, at, now } = find(w, 'board'), k = job.commodity!, all = units(w.economy), s0 = w.economy.stock(at, k), d0 = w.economy.stock(job.to, k);
      const c = w.shady.accept(job.id, 'a1', at, who(0, now))!;
      expect(w.economy.stock(at, k)).toMatchObject({ available: s0.available - c.qty, reserved: c.qty });
      expect(w.economy.stock(job.to, k)).toEqual(d0); // no room is claimed: it is not going to the colony
      expect(w.freight.load(c.id, now)).toBe(true);
      expect(w.economy.totals().diverted).toBe(c.qty * 1000);
      for (let i = 0; i < 2; i++) end(w, c.id, how, now);
      expect(books(w.freight.contract(c.id)!)).toEqual({ deliver: { status: 'delivered', reason: null }, cancel: { status: 'failed', reason: 'lost' }, confiscate: { status: 'failed', reason: 'confiscated' }, timeout: { status: 'failed', reason: 'timeout' } }[how]);
      expect(w.economy.stock(at, k)).toMatchObject({ available: s0.available - c.qty, reserved: 0 });
      expect(w.economy.stock(job.to, k)).toEqual(d0);
      expect(w.economy.totals().diverted).toBe(c.qty * 1000);
      expect(units(w.economy)).toBe(all);
    }
  });

  it('gives a diverted load back if the job ends before it is loaded', () => {
    const w = world(), { job, at, now } = find(w, 'board'), was = w.economy.checkpoint();
    const c = w.shady.accept(job.id, 'a1', at, who(0, now))!;
    expect(w.freight.cancel(c.id, now)).toBe('released');
    expect(w.economy.checkpoint()).toEqual(was);
  });

  it('moves no legal stock for contraband at any step', () => {
    for (const source of ['market', 'contact']) for (const how of ['deliver', 'cancel', 'confiscate'] as const) for (const loaded of [true, false]) {
      const w = world(), { job, at, now } = find(w, source), was = w.economy.checkpoint();
      expect(job.commodity).toBeUndefined();
      const c = w.shady.accept(job.id, 'a1', at, who(99, now))!;
      if (loaded) expect(w.freight.load(c.id, now)).toBe(true);
      end(w, c.id, how, now);
      expect(w.economy.checkpoint()).toEqual(was);
    }
  });
});

describe('the legal market', () => {
  it('is the same with illegal work on offer beside it, looked at or not', () => {
    const plain = (rows: Job[]) => rows.map(({ id: _, ...j }) => j);
    const a = world(), b = world();
    for (let k = 0; k < 30; k++) {
      const now = k * 7 * 60_000;
      for (const at of stations) {
        for (const standing of [0, 40, 99]) b.shady.board(at, who(standing, now));
        expect(plain(b.freight.board(at, { rank: 1, first: k === 0, nowMs: now }))).toEqual(plain(a.freight.board(at, { rank: 1, first: k === 0, nowMs: now })));
      }
      a.economy.advance(HOUR / 10); b.economy.advance(HOUR / 10);
    }
    expect(b.economy.checkpoint()).toEqual(a.economy.checkpoint());
    expect(b.freight.allOffers().every((o) => !('illicit' in o))).toBe(true);
  });
});

describe('kept and restored', () => {
  const copy = <T,>(x: T): T => JSON.parse(JSON.stringify(x));
  it('keeps its offers and what was taken, and starts afresh from a world without any', () => {
    const w = world(), { job, at, now } = find(w, 'market');
    w.shady.accept(job.id, 'a1', at, who(0, now));
    for (const s of stations) w.shady.board(s, who(99, now));
    const v = world(); v.shady.restore(copy(w.shady.checkpoint()));
    for (const s of stations) expect(v.shady.board(s, who(99, now))).toEqual(w.shady.board(s, who(99, now)));
    for (const bad of [undefined, null, {}, { v: 9, slots: [] }, { v: 1, slots: [{ slot: 'x', offer: 5 }, null] }]) {
      const u = world(); u.shady.restore(copy(bad ?? null));
      expect(u.shady.board('harbor', who(0)).length).toBeGreaterThanOrEqual(UNDERWORLD.siteOffers);
    }
  });

  it('withdraws an offer the books say was taken, and moves a diverted load delivered since then once', () => {
    for (const status of ['delivered', 'failed', 'cancelled']) {
      const w = world(), { job, at, now } = find(w, 'board'), k = job.commodity!, s0 = w.economy.stock(at, k).available;
      for (let i = 0; i < 2; i++) w.shady.reconcile([], [{ id: job.id, status }]);
      expect(w.shady.board(at, who(0, now)).some((j) => j.id === job.id)).toBe(false);
      expect(w.economy.stock(at, k).available).toBe(s0 - (status === 'delivered' ? job.qty! : 0));
    }
  });
});
