/**
 * Duty pay and conduct (#72) on the authority with real connections: which controls count as being at work, real
 * contacts, a capture shared by two officers, and what is said about conduct. The sums are in src/duty.test.ts, the
 * books in server/test/arrest.test.ts.
 */
import { describe, expect, it } from 'vitest';
import type { Contract } from '../freight';
import type { Identity } from '../crime';
import type { OfficerInspection } from '../sim/inspection';
import { emptyRoads, npc, put } from '../sim/patrol-testkit';
import { Authority } from './authority';
import type { Outcome } from './lifecycle';
import { LOADS, OPTS, PERMITS, check, halt, park, rec, refusal, rig, send, ship, smuggler, world, type World } from './inspect-testkit';

emptyRoads();

const paid = (out: Outcome[]) => out.flatMap((o) => (o.t === 'duty' ? [[o.key, o.eventId.split(':')[0], ...o.entries.map((e) => e.amount)]] : []));
const end = (w: World) => { expect(send(w, w.ca, { k: 'stopEnd' }), refusal(w.ca)).toBe(true); };
/** the vehicle just let go, stopped once more */
const again = (w: World, v = w.bob.driver.veh) => {
  w.net.run(4);
  v.seg = w.seg; v.s = 8300; v.lane = 1; v.lat = w.seg.laneLat(1); v.v = 200; v.state = 'drive'; v.stopAt = null; v.goShoulder = false; v.pend = null; v.resetTrail();
  if (v.isPlayer) put(w.bob.driver, w.seg, 8300, 1, 200, 3);
  w.net.run(0.3); halt(w, v);
};

describe('time on duty', () => {
  it('counts for a control that does something, and not for one refused, repeated to no effect or only asked', () => {
    const w = world(), at = () => w.ada.book.activeMs, used = (a: Parameters<typeof send>[2]) => { const was = at(); w.net.run(0.2); send(w, w.ca, a); return at() > was; };
    put(w.ada.driver, w.seg, 3000, 1, 200, 4);
    expect(used({ k: 'speed', n: 3 })).toBe(true);
    expect(used({ k: 'speed', n: 3 })).toBe(false);
    expect(used({ k: 'lane', d: 1 })).toBe(true);
    w.net.run(3);
    put(w.ada.driver, w.seg, 3000, 0, 200, 4);
    expect(used({ k: 'lane', d: -1 })).toBe(false); // no lane there: not refused, and nothing done
    expect(used({ k: 'lights', on: true })).toBe(false); // refused: they are on
    expect(used({ k: 'lights', on: false })).toBe(true);
    expect(used({ k: 'cancel' })).toBe(false);
    expect(used({ k: 'lookup', ship: 99_999 })).toBe(false);
    expect(used({ k: 'stopPlaces', ship: 99_999 })).toBe(false);
  }, 60_000);

  it('the officer alone is shown the statement; it is resent on reconnecting, and once more when the shift ends', () => {
    const w = world(); w.net.run(1);
    expect(w.ca.statement).toMatchObject({ counting: true, paidMin: 0, total: 0, endedMs: null, wallet: 0 });
    expect(w.cb.statement).toBeNull();
    w.ada.book.shift!.paidMs = 4 * 60_000 + 59_000; w.net.run(2);
    expect(w.ca.statement).toMatchObject({ paidMin: 5, dueMin: 0, base: 500, total: 500, wallet: 500 });
    w.net.disconnect('a1'); w.net.run(1); const before = w.ada.book.shift!.paidMs; w.net.run(3);
    expect(w.ada.book.shift!.paidMs).toBe(before);
    const ca = w.net.connect('a1', 'ada', { station: 'kestrel', rttMs: 60 }); w.net.run(0.5);
    expect(ca.statement).toMatchObject({ total: 500 });
    w.ada.driver.endDuty(); w.net.run(0.5);
    expect(ca.statement).toMatchObject({ total: 500, counting: false, why: 'the shift has ended' }); expect(ca.statement!.endedMs).not.toBeNull();
    // the HQ desk has it from then on
    w.a.sim.parkAtHQ(w.ada.driver, w.a.sim.net.policeHQs[0]); w.net.disconnect('a1');
    const cd = w.net.connect('a1', 'ada', { station: 'kestrel', rttMs: 60 }); w.net.run(0.5);
    expect(cd.statement).toBeNull();
    expect(w.ada.driver.pstate).toBe('hq');
    expect(cd.driver.events.filter((e) => e.kind === 'hqDesk').pop()).toMatchObject({ desk: { statements: [{ total: 500 }] } });
  }, 60_000);
});

it('a reconnection opened before a deduction was settled does not bring the old pay and reputation back', () => {
  const a = new Authority({ ...OPTS }), was = { rank: 0, reputation: 4, funds: 500 };
  a.connect('a1', { name: 'ada', officer: was, duty: 'patrol' }); a.step();
  a.duty.contact('a1', 'bump', true, 7);
  a.connect('a1', { name: 'ada', officer: { ...was, rank: 1 }, duty: 'patrol' });
  expect(a.seat('a1')!.officer).toMatchObject({ rank: 1, reputation: 3, funds: 480 });
}, 60_000);

describe('contacts', () => {
  it('a bump and a crash at fault come out of duty pay, never the trucker’s money', () => {
    const w = world(), p = w.ada.driver.veh, money = (w.ada.driver.st.money = 5000); w.ada.moneySeen = 5000; w.ada.officer.funds = 1000;
    put(w.ada.driver, w.seg, 3000, 1, 200, 4);
    const v = npc(w.a.sim, w.seg, 3000 + p.totLen + 20, 1, 'rig', 150);
    w.a.sim.inc.collision(p, v, 20); w.net.run(0.2); w.a.sim.inc.collision(p, v, 20); w.net.run(0.2);
    expect(paid(w.a.drainOutcomes())).toEqual([['a1', 'bump', -20, -1]]);
    put(w.ada.driver, w.seg, v.s - v.totLen - 20, 1, 250, 4);
    w.a.sim.inc.collision(p, v, 200); w.net.run(0.4);
    expect(p.state).toBe('crashed');
    expect(w.a.drainOutcomes()).toEqual([expect.objectContaining({ t: 'duty', entries: [{ balance: 'funds', amount: -80, reason: 'crash' }, { balance: 'reputation', amount: -2, reason: 'crash' }] })]);
    expect(w.ada.driver.st).toMatchObject({ money, fines: 0 });
    expect(w.ca.statement).toMatchObject({ total: -100, reputation: -3, wallet: 900 });
  }, 60_000);
});

describe('stops', () => {
  it('a capture is shared by two officers who worked on it, once however often it is sent', () => {
    const w = world({ two: true }), v = ship(w, LOADS.short);
    check(w, 'papers');
    expect(send(w, w.ca, { k: 'handOver', on: true })).toBe(true);
    park(w, v, w.cy!, 30); park(w, v, w.ada, 150); w.net.run(0.4);
    expect(send(w, w.cc!, { k: 'takeOver', ship: v.id }), refusal(w.cc!)).toBe(true);
    check(w, 'cargo', w.cc!);
    expect((w.cc!.inspect as OfficerInspection).grounds).toBe(true);
    for (let i = 0; i < 3; i++) w.cc!.control({ k: 'arrest' });
    w.net.run(0.6);
    const out = w.a.drainOutcomes();
    expect(out.map((o) => [o.t, o.key])).toEqual([['arrest', 'c1'], ['duty', 'c1'], ['duty', 'a1']]);
    expect(paid(out)).toEqual([['c1', 'bonus', 150, 3], ['a1', 'bonus', 150, 3]]);
    // each share goes with the seat of the officer it is for
    expect(out.map((o) => o.seat!.key)).toEqual(['c1', 'c1', 'a1']); expect(out[2].seat).toMatchObject({ officer: { funds: 150, reputation: 3 } });
    for (const c of [w.ca, w.cc!]) expect(c.statement).toMatchObject({ total: 150, reputation: 3, lines: [{ text: 'Capture, shared by 2' }] });
  }, 120_000);

  it('a human driver’s capture pays once in six hours; the arrest itself still stands', () => {
    const { w } = smuggler();
    put(w.bob.driver, w.seg, 8300, 1, 200, 3); w.net.run(0.3); halt(w, w.bob.driver.veh); check(w, 'papers'); check(w, 'cargo');
    w.bob.counted.capture = w.a.worldMs() - 1000; w.a.drainOutcomes();
    expect(send(w, w.ca, { k: 'arrest' })).toBe(true);
    expect(w.a.drainOutcomes().map((o) => o.t)).toEqual(['contract', 'arrest']);
    expect(w.ca.statement).toMatchObject({ total: 0, reputation: 0, lines: [{ text: 'Capture: no bonus, a driver counts once in 6 hours' }] });
  }, 120_000);

  it('a speeding fine and a stop with nothing found earn the officer nothing', () => {
    const w = world(); rig(w, null); w.bob.driver.st.money = 500; w.bob.moneySeen = 500;
    w.bob.cameraFines.push({ id: 'cam', speed: 400, limit: 3 }); check(w, 'papers'); end(w); w.net.run(0.5);
    const out = w.a.drainOutcomes();
    expect(out).toEqual([expect.objectContaining({ t: 'money', key: 'b1', reason: 'fine' })]);
    expect(w.ca.statement).toMatchObject({ total: 0, reputation: 0, lines: [] });
  }, 60_000);

  it('a wrongful arrest takes pay and reputation in the arrest’s own event', () => {
    const w = world(); w.ada.officer.funds = 100; ship(w); check(w, 'papers');
    expect(send(w, w.ca, { k: 'arrest' })).toBe(true);
    expect(w.a.drainOutcomes()).toEqual([expect.objectContaining({ t: 'arrest', reputation: -5, pay: -100 })]);
    expect(w.ca.statement).toMatchObject({ total: -100, reputation: -5, wallet: 0, lines: [{ text: 'Wrongful arrest (50 written off)', pay: -100 }] });
  }, 60_000);

  it('a sighting of the vehicle since the last stop excuses the next one', () => {
    const run = (seen: boolean) => {
      const w = world(), v = ship(w); end(w);
      w.a.intel.lastSeen = (x) => (seen && x === v ? w.a.worldMs() : null);
      again(w, v); end(w);
      return w.ada.officer.reputation;
    };
    expect([run(false), run(true)]).toEqual([-2, 0]);
  }, 120_000);

  /** every byte sent to everyone while a vehicle is stopped twice, checked, held too long and let go */
  const heard = (first: (w: World) => ReturnType<typeof ship> | void, checks: ('papers' | 'cargo' | 'scan')[]) => {
    const w = world({ two: true }), said: string[] = [];
    for (const c of [w.ca, w.cb, w.cc!]) { const take = c.receive.bind(c); c.receive = (m, b) => { said.push(`${w.a.tick} ${c.you.name} ${JSON.stringify(m)}`); take(m, b); }; }
    const v = first(w) ?? undefined;
    for (const k of checks) check(w, k);
    w.net.run(95); end(w); again(w, v);
    for (const k of checks) check(w, k);
    end(w); w.net.run(5);
    expect(rec(w).state).toBe('released');
    return said.map((s) => s.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'UUID').replace(/"(route|trans|c)":-?[\d.]+/g, '"$1":0'));
  };
  const ai = (load: Partial<Identity>) => (w: World) => ship(w, { personality: 'calculating', nerve: 1, ...load });
  const human = (illicit: boolean) => (w: World) => rig(w, { ...(illicit && { illicit: { truth: PERMITS, declared: { label: 'Food', qty: 4 }, manifest: 'forged', compartment: true } }) } as unknown as Partial<Contract>);
  it.each([
    ['an AI driver', ai({}), ai(LOADS.hidden), ['papers', 'cargo', 'scan']],
    ['a human driver', human(false), human(true), ['papers', 'cargo']],
  ] as const)('what is said about a long and a repeated stop is the same byte for byte for a guilty driver who was missed: %s', (_n, innocent, guilty, checks) => {
    const a = heard(innocent, [...checks]), b = heard(guilty, [...checks]);
    expect(a.join()).toContain('Held a vehicle longer than needed'); expect(a.join()).toContain('stopped twice in 30 minutes with nothing found');
    expect(b).toEqual(a);
  }, 400_000);
});

it('after a restart from the save the shift, its time and the time held go on, and nothing is counted again', () => {
  const w = world(); w.net.run(2); ship(w); w.net.run(60);
  const cp = JSON.parse(JSON.stringify(w.a.checkpoint())) as ReturnType<Authority['checkpoint']>, shift = w.ada.book.shift!;
  const b = new Authority({ ...OPTS }); b.restore(cp); b.connect('a1', { name: 'ada' });
  for (let i = 0; i < 100; i++) b.step();
  expect(b.seat('a1')!.book.shift).toMatchObject({ id: shift.id, startedMs: shift.startedMs });
  expect(b.seat('a1')!.book.shift!.paidMs).toBeGreaterThan(shift.paidMs); expect(b.seat('a1')!.officer).toEqual(w.ada.officer);
  expect((b.duty.checkpoint().timers[0]?.[1].idleMs.a1 ?? 0)).toBeGreaterThan(55_000);
  expect(b.drainOutcomes()).toEqual([]);
}, 60_000);
