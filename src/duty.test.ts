/** Duty pay and conduct (#72) against a plain clock: the sums, with nothing else going on. In the world itself: src/multiplayer/duty.test.ts. */
import { describe, expect, it } from 'vitest';
import { Duty, DUTY, newBook, type Counted, type DutyAccount, type DutyEvent } from './duty';
import type { ServiceRec } from './sim/dispatch';
import { CANCELLED_BY_OFFICER, stopKey, type StopRecord } from './stops';

const FOUND = { grounds: false, heavy: false, deep: false, complete: false };

function books(keys = ['ada'], drivers = ['bob']) {
  let now = 1_000_000;
  const make = (key: string, onDuty: boolean): DutyAccount => ({ key, book: newBook(), standing: { rank: 0, reputation: 0, funds: 0 }, counted: {} as Counted, onDuty, connected: true });
  const accounts = new Map([...keys.map((k) => make(k, true)), ...drivers.map((k) => make(k, false))].map((a) => [a.key, a]));
  const events: DutyEvent[] = [], told: string[] = [], stops: StopRecord[] = [];
  const at = { found: { ...FOUND }, working: false, present: true, backup: false };
  const world = {
    accounts: () => accounts.values(), account: (k: string) => accounts.get(k) ?? null,
    commit: (e: DutyEvent) => { events.push(structuredClone(e)); }, touched: () => {}, tell: (_k: string, m: string) => { told.push(m); },
    stops: () => stops, working: () => at.working, found: () => at.found, present: () => at.present, backupComing: () => at.backup,
  };
  let duty = new Duty(world, () => now), id = 0;
  duty.step(1000);
  const ada = accounts.get('ada')!;
  return {
    accounts, events, told, at, ada, stops, get duty() { return duty; }, get now() { return now; },
    /** `min` minutes a second at a time, with a control each minute unless `idle` */
    run(min: number, idle = false) { for (let i = 0; i < Math.round(min * 60); i++) { if (!idle && i % 60 === 0) duty.used('ada'); now += 1000; duty.step(1000); } },
    wait(s: number) { for (let i = 0; i < s; i++) { now += 1000; duty.step(1000); } },
    /** a restart from what is saved */
    restart() { const cp = JSON.parse(JSON.stringify(duty.checkpoint())) as unknown; duty = new Duty(world, () => now); duty.restarted(); duty.restore(cp); },
    order(by = 'ada', target: StopRecord['target'] = { kind: 'driver', key: 'bob' }, seenMs: number | null = null) {
      const r = { id: ++id, officer: by, target, state: 'stopped', why: '', orderedMs: now, stoppedMs: now } as StopRecord;
      stops.push(r); duty.ordered(r, seenMs);
      return r;
    },
    end(r: StopRecord, state: StopRecord['state'] = 'released', why = 'released by the officer', arrest = false) { r.state = state; r.why = why; duty.ended(r, arrest); },
    sum(balance: 'funds' | 'reputation', key = 'ada') { return events.filter((e) => e.key === key).flatMap((e) => e.entries).filter((e) => e.balance === balance).reduce((n, e) => n + e.amount, 0); },
    lines: (key = 'ada') => (accounts.get(key)!.book.shift ?? accounts.get(key)!.book.past[0]).lines.map((l) => [l.text, l.pay, l.reputation]),
  };
}

describe('the worked example', () => {
  it('pays 4,070 for a shift of 50 minutes, line for line, and the ledger entries add up to the statement and the wallet', () => {
    const b = books(['ada', 'cy']), { ada } = b;
    b.run(20);
    ada.connected = false; b.wait(4 * 60); ada.connected = true;
    // eight minutes without a control: the first three are paid
    b.run(1 / 60); b.wait(8 * 60 - 1);
    b.run(17.5);
    expect(ada.standing.funds).toBe(4000);
    for (let i = 0; i < 8; i++) { b.duty.contact('ada', 'bump', true, 7); b.wait(1); }
    const taken = b.duty.wrongful('ada'); // (it goes with the arrest's own outcome)
    b.duty.capture({ id: 'stop:9:9', kind: 'capture', atMs: b.now, by: 'ada', attended: ['cy', 'ada'], contractId: null }, 'bob');
    b.wait(50 * 60 - Math.round((b.now - ada.book.shift!.startedMs) / 1000));
    expect(b.now - ada.book.shift!.startedMs).toBe(50 * 60_000);
    ada.onDuty = false; b.wait(1);
    const s = b.duty.view(ada)!;
    expect(s).toMatchObject({ paidMin: 41, dueMin: 0, base: 4100, adjustment: -10, total: 4070, reputation: -3, wallet: 4070, standing: -3, counting: false });
    expect(s.lines.map((l) => [l.text, l.pay, l.reputation])).toEqual([['Bump, your fault', -20, -1], ['Wrongful arrest', -150, -5], ['Capture, shared by 2', 150, 3]]);
    expect(b.sum('funds') - taken).toBe(s.total);
    expect(b.sum('reputation') - 5).toBe(s.reputation);
    expect(new Set(b.events.map((e) => e.eventId)).size).toBe(b.events.length);
  });
});

describe('salary', () => {
  it('is paid five whole minutes at a time; the part of a minute left at the end of a shift is not', () => {
    const b = books(); b.run(4.9);
    expect(b.events).toEqual([]);
    expect(b.duty.view(b.ada)).toMatchObject({ paidMin: 4, dueMin: 4, total: 0, counting: true, why: null });
    b.run(2.8); b.ada.onDuty = false; b.wait(1);
    expect(b.events.map((e) => e.entries)).toEqual([[{ balance: 'funds', amount: 500, reason: 'duty pay' }], [{ balance: 'funds', amount: 200, reason: 'duty pay' }]]);
    b.run(30);
    expect(b.events).toHaveLength(2);
  });
  it('counts no time without a control, and says why', () => {
    const b = books(); b.wait(600);
    expect(b.duty.view(b.ada)).toMatchObject({ paidMin: 3, counting: false, why: 'no control used for 3 minutes' });
  });
  it('is trimmed below 0 and further below -20, and 30 paid minutes mend one point, up to 0', () => {
    const b = books(); b.ada.standing.reputation = -1;
    b.run(5.1); expect(b.events[0].entries).toEqual([{ balance: 'funds', amount: 500, reason: 'duty pay' }, { balance: 'funds', amount: -50, reason: 'conduct adjustment' }]);
    b.run(60); expect(b.ada.standing.reputation).toBe(0); expect(b.sum('reputation')).toBe(1);
    b.ada.standing.reputation = -21; b.events.length = 0;
    b.run(5); expect(b.events[0].entries[1]).toMatchObject({ amount: -100 });
  });
  it('goes on after a restart from the save, and no payment is made twice', () => {
    const b = books(); b.run(7);
    const kept = JSON.parse(JSON.stringify(b.ada.book)) as DutyAccount['book'];
    b.restart(); b.ada.book = kept; b.run(4);
    expect(b.events.map((e) => e.eventId)).toEqual([`duty:${kept.shift!.id}:1`, `duty:${kept.shift!.id}:2`]);
    expect(b.sum('funds')).toBe(1000);
  });
});

describe('bumps and crashes', () => {
  it('a scrape is one bump however long it lasts, and another ship or a later touch is another', () => {
    const b = books(); b.ada.standing.funds = 1000;
    for (let i = 0; i < 20; i++) { b.duty.contact('ada', 'bump', true, 7); b.wait(5); }
    expect(b.sum('funds')).toBe(-20);
    b.duty.contact('ada', 'bump', true, 8); b.wait(11); b.duty.contact('ada', 'bump', true, 8);
    expect(b.sum('funds')).toBe(-60);
  });
  it('a crash takes the place of the bump that led to it: 100 and 3 in all', () => {
    const b = books(); b.ada.standing.funds = 1000;
    b.duty.contact('ada', 'bump', true, 7); b.wait(3); b.duty.contact('ada', 'crash', true, 8); b.duty.contact('ada', 'crash', true, 8);
    expect([b.sum('funds'), b.sum('reputation')]).toEqual([-100, -3]);
  });
  it('contacts that go back and forth between two ships are one bump each, and one bump only makes good one crash', () => {
    const b = books(); b.ada.standing.funds = 1000;
    for (let i = 0; i < 12; i++) { b.duty.contact('ada', 'bump', true, 7 + (i % 2)); b.wait(5); }
    expect([b.sum('funds'), b.sum('reputation')]).toEqual([-40, -2]);
    b.wait(11); b.events.length = 0;
    b.duty.contact('ada', 'bump', true, 7); b.duty.contact('ada', 'crash', true, 8); b.duty.contact('ada', 'crash', true, 9);
    expect([b.sum('funds'), b.sum('reputation')]).toEqual([-200, -6]);
    // two ships touched in one tick are two events, or the ledger would miss one
    b.wait(11); b.events.length = 0; b.duty.contact('ada', 'bump', true, 7); b.duty.contact('ada', 'bump', true, 8);
    expect(new Set(b.events.map((e) => e.eventId)).size).toBe(2);
  });
  it('costs nothing when it was the other ship’s fault, or off duty', () => {
    const b = books(); b.duty.contact('ada', 'crash', false, 7); b.duty.contact('bob', 'crash', true, 7);
    expect(b.events).toEqual([]);
  });
  it('never takes more than the officer has, counting minutes not yet paid; the rest is written off and shown', () => {
    const b = books(); b.duty.contact('ada', 'bump', true, 7);
    expect(b.lines()).toEqual([['Bump, your fault (20 written off)', 0, -1]].map((l) => [l[0], expect.closeTo(0), l[2]]));
    b.run(1.1); b.duty.contact('ada', 'crash', true, 9);
    // one minute at 90, all of it taken
    expect(b.ada.standing.funds).toBe(0); expect(b.sum('funds')).toBe(0);
    expect(b.lines()[1][0]).toBe('Crash, your fault (10 written off)');
  });
});

describe('the capture bonus', () => {
  const caught = (id: string, attended = ['ada']) => ({ id, kind: 'capture' as const, atMs: 0, by: 'ada', attended, contractId: null });
  it('is 300 in all, the odd credit to the arresting officer, and marks the capture paid once', () => {
    const b = books(['ada', 'cy', 'di', 'ed', 'flo', 'gus', 'hal']); b.duty.capture(caught('s1', ['cy', 'di', 'ed', 'flo', 'gus', 'hal']), null);
    expect(b.events.map((e) => e.entries[0].amount)).toEqual([48, 42, 42, 42, 42, 42, 42]);
    expect(b.events.map((e) => e.capture!.first)).toEqual([true, false, false, false, false, false, false]);
    expect(b.events.map((e) => e.eventId)).toContain('bonus:s1:cy');
  });
  it('is paid for one human driver once in six hours whoever arrests them, and says so without naming anybody', () => {
    const b = books(['ada', 'cy']); b.duty.capture({ ...caught('s1'), by: 'cy', attended: ['cy'] }, 'bob');
    b.duty.capture(caught('s2'), 'bob');
    expect(b.sum('funds')).toBe(0);
    expect(b.lines()).toEqual([['Capture: no bonus, a driver counts once in 6 hours', 0, 0]]);
    b.wait(6 * 3600); b.duty.capture(caught('s3'), 'bob');
    expect(b.events.filter((e) => e.capture).map((e) => e.eventId)).toEqual(['bonus:s1:cy', 'bonus:s3:ada']);
  });
  it('goes on the last statement when the shift is over by then', () => {
    const b = books(['ada', 'cy']); b.accounts.get('cy')!.onDuty = false; b.wait(1);
    b.duty.capture(caught('s1', ['cy']), null);
    expect(b.duty.view(b.accounts.get('cy')!)).toMatchObject({ total: 150, reputation: 3 }); expect(b.accounts.get('cy')!.book.past[0].endedMs).not.toBeNull();
  });
});

describe('a finished dispatch call', () => {
  const call = (id: number, drivers: string[], officers = ['ada']): ServiceRec => ({ id, type: 'collision', officers, atMs: id, tookS: 60, drivers });
  it('earns every credited officer reputation and no pay, and a human driver counts once in six hours', () => {
    const b = books(['ada', 'cy']), first = call(1, ['bob'], ['ada', 'cy']);
    b.duty.served('ada', first); b.duty.served('cy', first); b.duty.served('ada', call(2, ['bob'])); b.duty.served('ada', call(3, []));
    expect([b.sum('funds'), b.sum('reputation'), b.sum('reputation', 'cy')]).toEqual([0, 4, 2]);
    expect(b.events[0]).toMatchObject({ eventId: 'service:1:1:ada', entries: [{ reason: 'service: collision' }] });
  });
});

describe('conduct at a stop', () => {
  const quick = (b: ReturnType<typeof books>, ...o: Parameters<ReturnType<typeof books>['order']>) => { const r = b.order(...o); b.wait(30); b.end(r); b.wait(60); return r; };
  it('one clean stop is neutral; the same driver again costs 2, and after that 5 each time', () => {
    const b = books(); const r = quick(b); expect(b.lines()).toEqual([]);
    quick(b); quick(b); quick(b);
    expect(b.lines().map((l) => l[2])).toEqual([-2, -5, -5]);
    expect(b.events[0].eventId).toBe(`conduct:stop:2:${r.orderedMs + 90_000}:ada`);
    b.wait(1800); quick(b); expect(b.lines()).toHaveLength(3);
  });
  it('is by vehicle and by officer: another driver, another ship or another officer starts at one', () => {
    const b = books(['ada', 'cy'], ['bob', 'dan']); quick(b); quick(b, 'ada', { kind: 'driver', key: 'dan' }); quick(b, 'cy');
    quick(b, 'ada', { kind: 'ai', ship: 3, key: null }); quick(b, 'ada', { kind: 'ai', ship: 4, key: 'k4' });
    expect([...b.lines(), ...b.lines('cy')]).toEqual([]);
    quick(b, 'ada', { kind: 'ai', ship: 3, key: null }); expect(b.lines()).toHaveLength(1);
    // a ship's number means another ship after a restart; a kept key does not
    b.restart(); quick(b, 'ada', { kind: 'ai', ship: 3, key: null }); expect(b.lines()).toHaveLength(1);
    quick(b, 'ada', { kind: 'ai', ship: 9, key: 'k4' }); expect(b.lines()).toHaveLength(2);
  });
  const callOff = (b: ReturnType<typeof books>, why = CANCELLED_BY_OFFICER) => { const r = b.order(); r.stoppedMs = null; b.wait(4); b.end(r, 'cancelled', why); b.wait(4); };
  it('orders called off and given again within two minutes are one encounter: the stop they lead to costs nothing', () => {
    const b = books(); callOff(b); callOff(b); quick(b); expect(b.lines()).toEqual([]);
    // the next one is a second stop and not a third, called off first or not
    callOff(b); quick(b); expect(b.lines().map((l) => l[2])).toEqual([-2]);
  });
  it('without an earlier real stop there is no harassment, however far apart the orders were', () => {
    const b = books(); for (let i = 0; i < 3; i++) { callOff(b); b.wait(150); }
    quick(b); expect(b.lines()).toEqual([]);
    // with one, an order called off long before this stop counts towards the third
    b.wait(60); callOff(b); b.wait(150); quick(b); expect(b.lines().map((l) => l[2])).toEqual([-2, -5]);
  });
  it('calling off four orders to one vehicle in half an hour costs 2 and says so; those that came to nothing by themselves do not count', () => {
    const b = books(); for (let i = 0; i < 5; i++) callOff(b, 'the vehicle reached the dock first');
    for (let i = 0; i < 3; i++) callOff(b); expect(b.lines()).toEqual([]);
    callOff(b); expect(b.lines()).toEqual([['4 orders to the same vehicle called off within 30 minutes', expect.closeTo(0), -2]]);
    for (let i = 0; i < 3; i++) callOff(b); expect(b.lines()).toHaveLength(1);
    callOff(b); expect(b.lines()).toHaveLength(2);
    const c = books(); for (let i = 0; i < 3; i++) callOff(c); c.wait(1800); callOff(c); expect(c.lines()).toEqual([]);
  });
  it('is excused by a sighting since, a refusal, or an inspection unit after a heavy scan', () => {
    const b = books(); quick(b); quick(b, 'ada', undefined, b.now); expect(b.lines()).toEqual([]);
    const ran = b.order(); b.end(ran, 'refused', 'drove off'); quick(b); expect(b.lines()).toEqual([]);
    const c = books(); c.at.found = { ...FOUND, heavy: true }; quick(c); c.at.found = { ...FOUND, deep: true }; quick(c); expect(c.lines()).toEqual([]);
    // the sighting was before the last stop: nothing new
    const d = books(), seen = d.now; quick(d); quick(d, 'ada', undefined, seen); expect(d.lines()).toHaveLength(1);
  });
  it('time held counts only with nothing being checked, and not while waiting for backup, disconnected or in a crash', () => {
    const b = books(); const r = b.order();
    b.at.working = true; b.wait(100); b.at.working = false;
    b.at.backup = true; b.wait(170); b.at.backup = false;
    b.at.present = false; b.wait(100); b.at.present = true;
    b.ada.connected = false; b.wait(100); b.ada.connected = true;
    b.wait(89); b.end(r); expect(b.lines()).toEqual([]);
    const s = b.order('ada', { kind: 'ai', ship: 3, key: null }); b.wait(91); b.end(s); expect(b.lines()).toEqual([['Held a vehicle longer than needed', expect.closeTo(0), -2]]);
    // waiting for backup is left out for three minutes, and no longer
    const t = b.order('ada', { kind: 'ai', ship: 4, key: null }); b.at.backup = true; b.wait(180 + 241); b.end(t); expect(b.lines()[1][2]).toBe(-5);
  });
  it('each officer answers for their own time, and nobody twice for one stop', () => {
    const b = books(['ada', 'cy']); quick(b);
    const r = b.order(); b.wait(300); r.officer = 'cy'; b.wait(20); b.end(r);
    expect(b.lines()).toEqual([['Held a vehicle far longer than needed', expect.closeTo(0), -5]]); expect(b.lines('cy')).toEqual([]);
  });
  it('time held survives a restart', () => {
    const b = books(); const r = b.order(); b.wait(60); b.restart(); b.wait(40); b.end(r); expect(b.lines()).toHaveLength(1);
  });
  it('evidence, and an arrest either way, leave no mark for conduct', () => {
    const b = books(); quick(b); b.at.found = { ...FOUND, grounds: true }; const r = b.order(); b.wait(300); b.end(r); expect(b.lines()).toEqual([]);
    b.at.found = FOUND; const w = b.order(); b.wait(300); b.end(w, 'released', 'x', true); expect(b.lines()).toEqual([]);
    // but a wrongful arrest was a stop with nothing found
    quick(b); expect(b.lines().map((l) => l[2])).toEqual([-2]);
  });
  it('a complete inspection is recorded once per human driver in six hours, and pays nothing', () => {
    const b = books(); b.at.found = { ...FOUND, complete: true }; quick(b);
    expect(b.events).toEqual([expect.objectContaining({ entries: [], inspection: true })]); expect(b.lines()).toEqual([['Inspection complete', 0, 0]]);
    b.wait(3600); quick(b); expect(b.events).toHaveLength(1);
    quick(b, 'ada', { kind: 'ai', ship: 3, key: null }); expect(b.events).toHaveLength(2);
  });
});

it('a statement keeps its totals when old lines are dropped, and ten shifts are kept', () => {
  const b = books(); b.ada.standing.funds = 1e6;
  for (let i = 0; i < DUTY.linesKept + 5; i++) b.duty.contact('ada', 'bump', true, 100 + i);
  expect(b.duty.view(b.ada)).toMatchObject({ earlier: 5, total: -20 * 45, reputation: -45 }); expect(b.duty.view(b.ada)!.lines).toHaveLength(40);
  for (let i = 0; i < 12; i++) { b.ada.onDuty = false; b.wait(1); b.ada.onDuty = true; b.wait(1); }
  expect(b.ada.book.past).toHaveLength(10); expect(b.duty.past(b.ada)).toHaveLength(5);
  expect(stopKey({ id: 1, orderedMs: 2 })).toBe('stop:1:2');
});
