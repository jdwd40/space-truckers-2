/**
 * The persistent world's lifecycle in the authority (#49, ADR 0002): what a disconnect does to a rig and to what its
 * driver carries and owes, grace periods and admission slots, quiet steps, checkpoints and restore, and the outcomes
 * the host commits. The server side (database, restart, capacity over real sockets) is in server/test/lifecycle.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { STEP } from '../sim/sim';
import { bot } from '../sim/bot';
import { Authority } from './authority';
import type { Outcome } from './lifecycle';

const run = (a: Authority, seconds: number, each?: () => void) => {
  for (let i = 0, n = Math.round(seconds / STEP); i < n; i++) { each?.(); a.step(); }
};

/** a driver at Terra Nova who takes a job through the authority, as a client would */
function hired(a: Authority, key = 'a1', toward = 'vesta') {
  a.connect(key, { name: key, station: 'terra', money: 500 });
  const seat = a.seat(key)!;
  const job = seat.offered!.find((j) => !j.locked && j.to === toward) ?? seat.offered!.find((j) => !j.locked)!;
  expect(a.receive(key, JSON.stringify({ t: 'in', seq: 1, tick: a.tick, a: { k: 'accept', job: job.id } })).ok).toBe(true);
  a.step();
  expect(seat.driver.st.job?.id).toBe(job.id);
  const drive = bot(toward);
  return { seat, drive: () => { if (!seat.driver.held) drive(seat.driver, a.tick); } };
}

describe('a driver who disconnects', () => {
  it('has their rig taken off the road where it is, keeping cargo, contract and money, with their slot kept for the grace period', () => {
    const a = new Authority({ seed: 11, graceSeconds: 10 });
    const { seat, drive } = hired(a);
    run(a, 40, drive);
    a.drainOutcomes();
    const p = seat.driver.veh, st = seat.driver.st;
    expect(st.mode).toBe('drive');
    const at = { seg: p.seg, s: p.s, x: p.x, y: p.y }, job = { ...st.job! }, money = st.money, contract = seat.contractId;
    a.disconnect('a1');
    expect(seat.driver.held).toBe(true);
    expect(a.sim.traffic.vs.includes(p)).toBe(false);
    expect(a.holdsSlot('a1')).toBe(true);
    expect(a.isQuiet()).toBe(false);
    run(a, 8);
    // nothing escapes, is cleared or paid: the rig has not moved, the contract and money are as they were
    expect([p.seg, p.s, p.x, p.y]).toEqual([at.seg, at.s, at.x, at.y]);
    expect(st.job).toMatchObject({ id: job.id, stage: job.stage, pay: job.pay });
    expect(st.job!.elapsed).toBeCloseTo(job.elapsed + 8, 6); // the contract's clock runs in world time
    expect([st.money, seat.contractId]).toEqual([money, contract]);
    expect(a.drainOutcomes()).toEqual([]);
    // the grace period ends: the slot is free and, with nobody left, the world can go quiet
    run(a, 2.1);
    expect(a.holdsSlot('a1')).toBe(false);
    expect(a.slotCount()).toBe(0);
    expect(a.isQuiet()).toBe(true);
    // back again: the same rig, standing at its place, and the same contract
    const w = a.connect('a1', { name: 'a1' });
    expect(w.you.id).toBe(p.id);
    expect(seat.driver.held).toBe(false);
    expect(a.sim.traffic.vs.includes(p)).toBe(true);
    expect(p.seg).toBe(at.seg);
    expect(Math.abs(p.s - at.s)).toBeLessThanOrEqual(6 * 60);
    expect(p.v).toBe(0);
    expect(st.job?.id).toBe(job.id);
  }, 60_000);

  it('gives up the grace period when leaving on purpose', () => {
    const a = new Authority({ seed: 11, graceSeconds: 120 });
    a.connect('a1', { name: 'a1', station: 'terra' });
    a.disconnect('a1', true);
    expect(a.holdsSlot('a1')).toBe(false);
    expect(a.isQuiet()).toBe(true);
  });

  it('stays in a breakdown until it is cleared, and the world stays awake for it meanwhile', () => {
    const a = new Authority({ seed: 11, graceSeconds: 1 });
    const { seat, drive } = hired(a);
    run(a, 20, drive);
    // out on a motorway running lane, in no other incident: where a dry tank strands a rig
    const rig = seat.driver.veh;
    const stranded = () => rig.seg.kind === 'motorway' && rig.lane >= 0 && rig.lane < rig.seg.lanes && rig.state === 'drive' && seat.driver.pstate === 'drive' && !a.sim.inc.playerIncident(rig);
    for (let t = 0; t < 120 && !stranded(); t++) run(a, 1, drive);
    const inc = a.sim.inc.playerBreakdown(rig);
    expect(inc).not.toBeNull();
    a.disconnect('a1');
    run(a, 2);
    expect(seat.driver.held).toBe(false);
    expect(a.isQuiet()).toBe(false);
    let t = 0;
    while (!seat.driver.held && t < 400) { run(a, 1); t++; }
    expect(seat.driver.held).toBe(true);
    expect(a.sim.inc.playerIncident(seat.driver.veh)).toBeNull();
    expect(a.isQuiet()).toBe(true);
    expect(seat.driver.st.job).not.toBeNull();
  }, 120_000);
});

describe('the quiet world', () => {
  /** a world whose only driver is away with a contract, past their grace period */
  function quietWorld() {
    const a = new Authority({ seed: 11, graceSeconds: 1 });
    const { drive } = hired(a);
    run(a, 20, drive);
    a.disconnect('a1');
    run(a, 1.5);
    expect(a.isQuiet()).toBe(true);
    a.drainOutcomes();
    return a.checkpoint();
  }
  const resumed = (cp: ReturnType<Authority['checkpoint']>) => {
    const b = new Authority({ seed: 11, graceSeconds: 1, populate: false });
    b.restore(cp);
    return b;
  };

  it('gives the same clock, contracts and outcomes for one long quiet step as for many short ones', () => {
    const cp = quietWorld();
    const long = resumed(cp), short = resumed(cp), ragged = resumed(cp);
    long.quietStep(240_000);
    for (let i = 0; i < 4; i++) short.quietStep(60_000);
    for (const ms of [1, 33_333, 7, 120_000.4, 56_659, 29_999.6]) ragged.quietStep(ms);
    for (const w of [short, ragged]) {
      expect(w.tick).toBe(long.tick);
      expect(w.worldMs()).toBe(long.worldMs());
      const [x, y] = [w.seatState('a1')!, long.seatState('a1')!];
      expect(x.st.job!.elapsed).toBeCloseTo(y.st.job!.elapsed, 6);
      expect({ ...x.st, job: { ...x.st.job, elapsed: 0 } }).toEqual({ ...y.st, job: { ...y.st.job, elapsed: 0 } });
      expect([x.contractId, x.place, x.graceUntil]).toEqual([y.contractId, y.place, y.graceUntil]);
      expect(w.drainOutcomes()).toEqual(long.drainOutcomes());
    }
    expect(long.tick - cp.tick).toBe(240_000 / 20);
    expect(long.seatState('a1')!.st.job!.elapsed - cp.seats[0].st.job!.elapsed).toBeCloseTo(240, 6);
    // far past its deadline the contract times out in the quiet world too (#57), the same way however the time is cut
    long.quietStep(600_000);
    for (let i = 0; i < 10; i++) short.quietStep(60_000);
    const ended = (w: Authority) => w.drainOutcomes().map((o) => ({ t: o.t, eventId: o.eventId, ...(o.t === 'contract' ? { to: o.to, reason: o.reason } : {}) }));
    const closedByLong = ended(long);
    expect(closedByLong).toEqual([expect.objectContaining({ t: 'contract', to: 'failed', reason: 'timeout' })]);
    expect(ended(short)).toEqual(closedByLong);
    for (const w of [long, short]) {
      expect(w.seatState('a1')!.st.job).toBeNull();
      expect(w.seatState('a1')!.contractId).toBeNull();
      expect(w.freight.active()).toEqual([]);
    }
  }, 60_000);

  it('wakes with fresh traffic around the rigs and drives on at full rate', () => {
    const b = resumed(quietWorld());
    b.quietStep(60_000);
    b.wake();
    expect(b.sim.traffic.vs.filter((v) => !v.dead && !v.isPlayer).length).toBeGreaterThan(50);
    b.connect('a1', { name: 'a1' });
    const p = b.seat('a1')!.driver.veh, s0 = p.s;
    const drive = bot('vesta');
    run(b, 10, () => drive(b.seat('a1')!.driver, b.tick));
    expect(p.s).toBeGreaterThan(s0 + 50);
  }, 60_000);
});

describe('waking', () => {
  it('drops incidents that had no driver with their lane closures, keeps the roadworks, and frees what the old traffic held', () => {
    const a = new Authority({ seed: 11, graceSeconds: 1 });
    const { drive } = hired(a);
    const ambient = () => a.sim.inc.list.filter((i) => !i.withPlayer && !i.done && i.blocks.length > 0);
    let t = 0;
    while (!ambient().length && t < 600) { run(a, 1, drive); t++; }
    const dropped = ambient();
    expect(dropped.length).toBeGreaterThan(0);
    const closures = dropped.flatMap((i) => i.blocks);
    const segs = a.sim.net.segs;
    const works = () => segs.flatMap((g) => g.blocks.filter((b) => (b.inc as { kind?: string }).kind === 'roadworks'));
    const works0 = works();
    expect(works0.length).toBeGreaterThan(0);
    const old = a.sim.traffic.vs.filter((v) => !v.isPlayer);
    a.disconnect('a1', true);
    run(a, 0.1);
    expect(a.isQuiet()).toBe(true);
    a.quietStep(60_000);
    a.wake();
    const left = segs.flatMap((g) => g.blocks);
    for (const b of closures) expect(left).not.toContain(b);
    expect(works()).toEqual(works0);
    expect(left.every((b) => (b.inc as { kind?: string }).kind === 'roadworks' || a.sim.inc.list.includes(b.inc as never))).toBe(true);
    const vs = new Set(a.sim.traffic.vs);
    expect(old.every((v) => v.dead && !vs.has(v))).toBe(true);
    for (const v of a.sim.traffic.leaving.values()) if (v) expect(vs.has(v)).toBe(true);
    for (const g of segs) for (const v of g.veh) expect(vs.has(v)).toBe(true);
  }, 60_000);
});

describe('a checkpoint', () => {
  it('brings each driver back where they were, with the grace period the restart leaves them', () => {
    const a = new Authority({ seed: 11, graceSeconds: 10 });
    const one = hired(a, 'a1');
    a.connect('a2', { name: 'a2', station: 'glacier', money: 80 });
    a.connect('a3', { name: 'a3', station: 'harbor' });
    run(a, 30, one.drive);
    a.disconnect('a3');
    run(a, 11); // a3's grace period has ended
    a.disconnect('a2');
    run(a, 4); // a2 has 6 s left
    const cp = a.checkpoint();
    const graceA2 = a.seat('a2')!.graceUntil!;
    const b = new Authority({ seed: 11, graceSeconds: 10, populate: false });
    b.restore(cp, cp.tick + 50);
    expect(b.tick).toBe(cp.tick + 50); // never before the last committed outcome
    expect(b.allSeats().every((s) => s.driver.held && !s.connected)).toBe(true);
    // interrupted while connected: a fresh grace period; already away: what was left; past it: no slot
    expect(b.seat('a1')!.graceUntil).toBe(b.tick + b.graceTicks);
    expect(b.seat('a2')!.graceUntil).toBe(graceA2);
    expect(b.seat('a3')!.graceUntil).toBeNull();
    expect(['a1', 'a2', 'a3'].map((k) => b.holdsSlot(k))).toEqual([true, true, false]);
    // the same places, contracts and money
    for (const k of ['a1', 'a2', 'a3']) {
      const x = b.seatState(k)!, y = cp.seats.find((s) => s.key === k)!;
      // a rig that was on the road comes back standing: its controls are released
      expect({ ...x.st, braking: true, speedSet: 0 }).toEqual({ ...y.st, braking: true, speedSet: 0 });
      if (y.pstate !== 'docked') expect([x.st.braking, x.st.speedSet]).toEqual([true, 0]);
      expect(x.contractId).toBe(y.contractId);
      if (y.pstate === 'docked') expect([x.pstate, x.station]).toEqual(['docked', y.station]);
      else expect([x.place.seg, x.place.s, x.place.lane]).toEqual([y.place.seg, y.place.s, y.place.lane]);
    }
    expect(b.seat('a1')!.contractId).toBe(a.seat('a1')!.contractId);
    expect(() => new Authority({ seed: 12, populate: false }).restore(cp)).toThrow(/world 11/);
  }, 60_000);
});

describe('outcomes', () => {
  it('make a contract and its pay one-time events for the host to commit', () => {
    const a = new Authority({ seed: 11 });
    const { seat, drive } = hired(a);
    const accepted = a.drainOutcomes();
    expect(accepted).toHaveLength(1);
    const acc = accepted[0] as Extract<Outcome, { t: 'accept' }>;
    expect(acc).toMatchObject({ t: 'accept', key: 'a1', contract: { to: seat.driver.st.job!.to, pay: seat.driver.st.job!.pay } });
    expect(acc.eventId).toBe(`contract:${acc.contract.id}:accepted`);
    expect(seat.contractId).toBe(acc.contract.id);
    const money0 = seat.driver.st.money;
    const out: Outcome[] = [];
    let t = 0;
    while (seat.driver.st.deliveries < 1 && t < 600) { run(a, 1, drive); out.push(...a.drainOutcomes()); t++; }
    expect(seat.driver.st.deliveries).toBe(1);
    run(a, 2); out.push(...a.drainOutcomes());
    const delivery = out.filter((o): o is Extract<Outcome, { t: 'money' }> => o.t === 'money' && o.reason === 'delivery');
    expect(delivery).toHaveLength(1);
    expect(delivery[0]).toMatchObject({ eventId: `contract:${acc.contract.id}:delivered`, contractId: acc.contract.id });
    expect(delivery[0].amount).toBeGreaterThanOrEqual(acc.contract.pay);
    // every change of money is an outcome, and they add up to the change
    const total = out.reduce((n, o) => n + (o.t === 'money' ? o.amount : 0), 0);
    expect(Math.abs(seat.driver.st.money - money0 - total)).toBeLessThan(1);
    expect(seat.contractId).toBeNull();
    expect(new Set(out.map((o) => o.eventId)).size).toBe(out.length);
  }, 180_000);
});
