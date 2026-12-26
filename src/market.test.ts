import { describe, expect, it } from 'vitest';
import { Authority, BOARD_REFRESH_TICKS } from './multiplayer/authority';
import { COLONIES } from './colonies';
import { FREIGHT } from './freight';
import { marketWire, type Landed, type MarketWire } from './market';
import { colonyMarketLines, dockStockLine, emptyBoardText, landedLine, offerLine, supplyWord } from './marketview';

const a = new Authority({ seed: 11, populate: false });
for (const c of COLONIES) a.freight.refresh(c.station, a.worldMs());
const market = marketWire(a.economy, a.freight);
const viewer = { rank: 0, nameOf: (s: string) => a.sim.net.byId[s].name };

describe('the public market', () => {
  it('copies every colony\'s stocks and every open offer, and names no holder', () => {
    for (const c of COLONIES) {
      const rows = market.stocks.filter((s) => s.station === c.station);
      expect(rows.map((s) => s.commodity).sort()).toEqual([c.exports, ...c.needs].sort());
      for (const r of rows) expect(r.available).toBe(Math.floor(a.economy.stock(c.station, r.commodity).available + 1e-6));
    }
    expect(market.offers.map((o) => [o.id, o.pay])).toEqual(a.freight.allOffers().map((o) => [o.id, o.pay]));
    expect(JSON.stringify(market)).not.toMatch(/holder|reserved|contract/);
  });
  it('says why a depot has nothing on offer', () => {
    for (const c of COLONIES) expect(!!market.none[c.station]).toBe(!market.offers.some((o) => o.from === c.station));
  });
});

describe('the market in words', () => {
  const offer = market.offers.find((o) => o.cls === 0)!;
  it('names the other end, distance, time and pay, and whether it loads here or is collected elsewhere', () => {
    expect(offerLine(offer, offer.from, viewer)).toContain(`→ ${viewer.nameOf(offer.to)}`);
    expect(offerLine(offer, offer.to, viewer)).toContain(`from ${viewer.nameOf(offer.from)}`);
    expect(offerLine(offer, offer.from, viewer)).toMatch(/km · ETA \d+:\d\d · ¢/);
    const twice: MarketWire = { ...market, offers: [offer, { ...offer, id: 'other' }] };
    expect(colonyMarketLines(twice, offer.from, viewer).filter((l) => l.includes('2 loads')).length).toBe(1);
  });
  it('names the rank a locked job needs', () => {
    expect(offerLine({ ...offer, cls: 2 }, offer.from, viewer)).toContain('needs rank');
    expect(offerLine(offer, offer.from, viewer)).not.toContain('needs rank');
  });
  it('lists goods and jobs for a colony, and says when no shipments are needed', () => {
    const lines = colonyMarketLines(market, offer.from, viewer);
    expect(lines.filter((l) => l.startsWith('Exports')).length).toBe(1);
    expect(lines.filter((l) => l.startsWith('Imports')).length).toBe(2);
    expect(lines).toContain('Jobs loading at this dock');
    const quiet: MarketWire = { ...market, offers: [], none: { [offer.from]: 'no-room' } };
    expect(colonyMarketLines(quiet, offer.from, viewer).join()).toContain('No shipments needed');
    expect(emptyBoardText(quiet, offer.from)).toContain('No shipments needed');
  });
  it('names exports and imports without stocks on a solo drive', () => {
    const lines = colonyMarketLines(null, 'jove', viewer);
    expect(lines[0]).toContain('Exports Water');
    expect(dockStockLine(null, 'jove')).toBeNull();
  });
  it('reports supply and what a delivery changed', () => {
    const s = market.stocks.find((x) => x.role === 'consumer')!;
    expect(supplyWord({ ...s, short: true })).toBe('SHORT');
    expect(supplyWord({ ...s, short: false, available: 1, target: 9 })).toBe('low');
    const l = { station: 'terra', commodity: 'water' as const, qty: 12, before: 10, after: 22, target: 40 };
    expect(landedLine(l, viewer.nameOf)).toContain('10 → 22 · 18 more wanted');
    expect(landedLine({ ...l, after: 41 }, viewer.nameOf)).toContain('demand met');
  });
});

describe('the market in a shared world', () => {
  const drive = () => {
    const w = new Authority({ seed: 11, populate: false, hauliers: 0 });
    const first = w.connect('a1', { name: 'ada', station: 'jove' }).snap.market, second = w.connect('a2', { name: 'bob', station: 'terra' }).snap.market;
    return { w, first, second };
  };
  const run = (w: Authority, ticks: number) => { for (let i = 0; i < ticks; i++) w.step(); };

  it('is sent to both drivers alike on joining, then only when it changes', () => {
    const { w, first, second } = drive();
    expect(first).toBeTruthy();
    expect(second).toEqual(first);
    const a1 = w.seat('a1')!, a2 = w.seat('a2')!;
    let sent = 0, last = JSON.stringify(first);
    for (let i = 0; i < 12 * BOARD_REFRESH_TICKS; i++) {
      w.step();
      if (i % 30) continue;
      const m1 = w.snapshot(a1).market, m2 = w.snapshot(a2).market;
      expect(m2).toEqual(m1);
      if (!m1) continue;
      expect(JSON.stringify(m1)).not.toBe(last);
      last = JSON.stringify(m1); sent++;
    }
    expect(sent).toBeLessThanOrEqual(12);
    expect(last).not.toMatch(/"(ada|bob|a1|a2)"|holder/);
    // about 8 KB is a snapshot or two; it goes only on a change
    expect(last.length).toBeLessThan(12_000);
    if (process.env.MARKET_BYTES) console.log(`market message ${last.length} bytes, ${sent} sent in 60 s`);
  }, 30_000);

  it('reserves nothing and quotes the board\'s own pay', () => {
    const { w } = drive();
    run(w, BOARD_REFRESH_TICKS * 2);
    for (const c of w.economy.readModel()) for (const s of c.stocks) expect([s.reserved, s.claimed]).toEqual([0, 0]);
    const m = marketWire(w.economy, w.freight);
    for (const o of m.offers) expect(w.freight.quote(w.freight.offer(o.id)!, o.from, 0).pay).toBe(o.pay);
  }, 30_000);

  it('is the same on every run of a seed, ids aside', () => {
    const market = () => { const { w } = drive(); run(w, BOARD_REFRESH_TICKS * 6); const m = marketWire(w.economy, w.freight); return { ...m, offers: m.offers.map(({ id: _id, ...o }) => o) }; };
    expect(market()).toEqual(market());
  }, 30_000);

  it('shows the second driver a load taken, then the stock it landed, and tells the first what it changed', () => {
    const { w } = drive();
    const a1 = w.seat('a1')!, a2 = w.seat('a2')!;
    const job = a1.offered!.find((j) => !j.locked && !j.remote)!, stock = () => w.economy.stock(job.to, 'water');
    a1.ready = a2.ready = true;
    w.accept(a1, { t: 'in', seq: 1, tick: w.tick, a: { k: 'accept', job: job.id } });
    run(w, BOARD_REFRESH_TICKS + 1);
    const taken = w.snapshot(a2).market!;
    expect(taken.offers.some((o) => o.id === job.id)).toBe(false);
    expect(taken.stocks.find((s) => s.station === job.to && s.commodity === 'water')!.incoming).toBe(job.qty);
    // the drive itself is the sim's: put the rig on the destination's dock, with its load
    const d = a1.driver, dst = w.sim.net.byId[job.to], before = stock().available;
    w.snapshot(a1);
    Object.assign(d.veh, { seg: dst.arr[0], s: w.sim.dockS.get(dst.arr[0])! - 5, v: 1, pend: null }); d.pstate = 'docking';
    run(w, 5);
    const board = w.snapshot(a1).ev.find((e) => e.kind === 'board') as { result: { landed: Landed } };
    expect(board.result.landed).toMatchObject({ station: job.to, commodity: 'water', qty: job.qty });
    expect(board.result.landed.after - board.result.landed.before).toBeCloseTo(job.qty!, 6);
    expect(stock().available).toBeGreaterThan(before);
    run(w, BOARD_REFRESH_TICKS + 1);
    const after = w.snapshot(a2).market!.stocks.find((s) => s.station === job.to && s.commodity === 'water')!;
    expect(after.incoming).toBe(0);
    expect(after.available).toBeGreaterThan(taken.stocks.find((s) => s.station === job.to && s.commodity === 'water')!.available);
  }, 30_000);

  it('shows the second driver the same load requoted for less once the colony is better supplied and the old quote runs out', () => {
    const w = new Authority({ seed: 11, populate: false, hauliers: 0 });
    w.quietStep(14 * 1200_000); // the colonies have used most of what they had
    w.connect('a1', { name: 'ada', station: 'jove' });
    const second = w.connect('a2', { name: 'bob', station: 'terra' }).snap.market!, a1 = w.seat('a1')!, a2 = w.seat('a2')!;
    a1.ready = a2.ready = true;
    const job = a1.offered!.find((j) => !j.locked && !j.remote && j.to === 'aurum')!;
    const same = (m: MarketWire) => m.offers.filter((o) => o.from === job.from && o.to === job.to && o.qty === job.qty).map((o) => o.pay);
    w.accept(a1, { t: 'in', seq: 1, tick: w.tick, a: { k: 'accept', job: job.id } });
    run(w, 2);
    w.freight.deliver(job.id, w.worldMs());
    // and a bigger load from elsewhere: a starter load alone is used up again while the old quote runs out
    expect(w.economy.reserve('glacier', 'water', 30) && w.economy.dispatch('glacier', 'aurum', 'water', 30)).toBe(true);
    expect(w.economy.arrive('aurum', 'water', 30)).toBe(30);
    w.quietStep(FREIGHT.offerTtlMs);
    run(w, BOARD_REFRESH_TICKS + 1);
    const later = w.snapshot(a2).market!;
    expect(same(second).length).toBeGreaterThan(0);
    expect(same(later).length).toBeGreaterThan(0);
    expect(Math.max(...same(later))).toBeLessThan(Math.min(...same(second)));
  }, 30_000);
});
