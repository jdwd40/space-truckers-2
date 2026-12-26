/**
 * How a stop ends (#68) on the authority with real connections: arrests with and without evidence, releases, the dock
 * against the inspection, overlapping officers, leaving, and a restart from an older save. The books are in
 * server/test/arrest.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { ARREST } from '../arrest';
import type { Contract } from '../freight';
import type { Identity } from '../crime';
import { DOCK_APPROACH } from '../sim/dock';
import { fleetVehicle, lockedReason } from '../sim/fleet';
import type { OfficerInspection } from '../sim/inspection';
import { emptyRoads, put } from '../sim/patrol-testkit';
import { stopLine } from '../sim/stop';
import { STOP } from '../stops';
import { Authority } from './authority';
import type { Outcome, SeatState } from './lifecycle';
import { parseClientMessage } from './protocol';
import { LOADS, OPTS, PERMITS, check, halt, off, park, rec, refusal, rig, send, ship, smuggler, world, type World } from './inspect-testkit';

emptyRoads();

const arrests = (out: Outcome[]) => out.filter((o) => o.t === 'arrest');
/** what the colonies' books hold for loads on their way, and what has been written off: production moves neither */
const books = (w: World) => { const e = w.a.economy.checkpoint(); return { diverted: e.diverted, slots: e.slots.map((s) => [s.station, s.commodity, s.reserved, s.incoming, s.claimed]) }; };
/** a real smuggler stopped, and the load found */
function caught() {
  const s = smuggler(), { w } = s;
  put(w.bob.driver, w.seg, 8300, 1, 200, 3); w.net.run(0.3);
  halt(w, w.bob.driver.veh);
  check(w, 'papers'); check(w, 'cargo');
  expect(off(w).grounds).toBe(true);
  w.a.drainOutcomes();
  return s;
}
/** bob with a real legal load, stopped */
function honest() {
  const w = world({ bobAt: 'harbor' }), job = w.bob.offered!.find((j) => !j.locked && !j.remote)!;
  expect(send(w, w.cb, { k: 'accept', job: job.id })).toBe(true);
  put(w.bob.driver, w.seg, 8300, 1, 200, 3); w.net.run(0.3);
  halt(w, w.bob.driver.veh);
  w.a.drainOutcomes();
  return { w, job };
}
/** bob's rig on the approach to the dock of station `id`, `before` short of where rigs stop */
function approach(w: World, id: string, before: number, v = 150) {
  const seg = w.a.sim.net.byId[id].arr[0], dS = w.a.sim.dockS.get(seg)!;
  put(w.bob.driver, seg, dS - before, seg.lanes - 1, v, 2);
  return { seg, dS };
}

describe('the control', () => {
  it('names nothing, and is for an officer at their own stopped vehicle', () => {
    const ok = (a: object) => parseClientMessage(JSON.stringify({ t: 'in', seq: 1, tick: 1, a })).ok;
    expect(ok({ k: 'arrest' })).toBe(true);
    expect(ok({ k: 'arrest', ship: 3 })).toBe(false);
    const w = world({ two: true });
    expect(send(w, w.cb, { k: 'arrest' })).toBe(false);
    expect(refusal(w.cb)).toMatch(/only an officer on duty/);
    expect(send(w, w.ca, { k: 'arrest' })).toBe(false);
    expect(refusal(w.ca)).toMatch(/no vehicle stopped/);
    const v = ship(w, LOADS.short);
    expect(send(w, w.cc!, { k: 'arrest' })).toBe(false);
    park(w, v, w.ada, 200); w.net.run(0.2);
    expect(send(w, w.ca, { k: 'arrest' })).toBe(false);
    expect(refusal(w.ca)).toMatch(/park nearer/);
    expect(w.a.drainOutcomes()).toEqual([]);
  }, 60_000);
  it('words the end for either party', () => {
    const v = { id: 1, state: 'arrested', dir: 'nearest', place: null, leftS: 0, wait: null, why: 'x', ship: null } as const;
    expect([stopLine({ ...v, role: 'driver' }), stopLine({ ...v, role: 'officer' })]).toEqual(['You have been arrested', 'Arrest made']);
  });
});

describe('an arrest on evidence', () => {
  it('takes the load, fails the contract unpaid, fines half its pay and puts the driver back at the depot, free to work at once', () => {
    const { w, job } = caught(), d = w.bob.driver, before = { books: books(w), money: (d.st.money = 5000), deliveries: d.st.deliveries, epoch: w.bob.epoch };
    w.bob.moneySeen = 5000;
    const id = w.bob.contractId!, r = rec(w), fine = Math.floor(job.pay / 2);
    expect(send(w, w.ca, { k: 'arrest' })).toBe(true);
    const out = w.a.drainOutcomes();
    const caseId = `stop:${r.id}:${r.orderedMs}`;
    expect(out.map((o) => o.t)).toEqual(['contract', 'arrest', 'duty']); // (the bonus: #72)
    expect(out[0]).toMatchObject({ t: 'contract', key: 'b1', eventId: `contract:${id}:failed`, contractId: id, to: 'failed', reason: 'confiscated', fine, legit: -ARREST.legit });
    expect(out[1]).toMatchObject({ t: 'arrest', key: 'a1', eventId: caseId, subject: 'b1', arrest: { id: caseId, kind: 'capture', by: 'a1', attended: ['a1'], contractId: id } });
    expect(out[1]).not.toHaveProperty('reputation');
    // both seats go with it, in the same tick
    expect(out[0].tick).toBe(out[1].tick);
    expect(out[0].seat).toMatchObject({ key: 'b1', contractId: null, station: 'harbor', pstate: 'docked', st: { job: null, money: before.money - fine } });
    expect(out[1].seat).toMatchObject({ key: 'a1', ended: [{ id: caseId, state: 'arrested' }], book: { shift: { lines: [{ text: 'Capture' }] } } });
    expect(d).toMatchObject({ pstate: 'docked', station: { id: 'harbor' } });
    expect(d.st).toMatchObject({ job: null, mode: 'board', deliveries: before.deliveries, fines: fine });
    expect(d.veh.trailers).toEqual([]);
    expect(w.bob.epoch).toBeGreaterThan(before.epoch);
    expect(w.a.freight.contractOf('b1')).toBeNull();
    // an illegal load was in no colony's books, and is in none now
    expect(books(w)).toEqual(before.books);
    expect(w.ca.stop).toMatchObject({ state: 'arrested' }); expect(w.cb.stop).toMatchObject({ state: 'arrested' });
    // no waiting: the board is open and a job can be taken
    w.net.run(0.5);
    const next = w.bob.offered!.find((j) => !j.locked)!;
    expect(send(w, w.cb, { k: 'accept', job: next.id })).toBe(true);
    expect(d.st).toMatchObject({ mode: 'drive', job: { id: next.id } });
  }, 120_000);

  it('returns the driver to the depot the load came from, not the one it was taken at', () => {
    const { w } = caught();
    // (illegal work is all from the board's own depot for now: this is a remote pickup already collected)
    Object.assign(w.bob.driver.st.job!, { from: 'aurum', remote: true }); Object.assign(w.a.freight.contractOf('b1')!, { from: 'aurum', remote: true });
    expect(send(w, w.ca, { k: 'arrest' })).toBe(true);
    expect(w.bob.driver).toMatchObject({ pstate: 'docked', station: { id: 'aurum' } });
    expect(w.a.sim.net.byId.aurum.dep).toContain(w.bob.driver.veh.seg);
    expect((w.cb.driver.events.filter((e) => e.kind === 'board').pop() as { station: { id: string } } | undefined)?.station.id).toBe('aurum');
  }, 120_000);

  it('never takes more money than the driver has', () => {
    const { w } = caught();
    w.bob.driver.st.money = 12.7; w.bob.moneySeen = 13;
    expect(send(w, w.ca, { k: 'arrest' })).toBe(true);
    expect(w.a.drainOutcomes()[0]).toMatchObject({ fine: 12 });
    expect(w.bob.driver.st.money).toBeCloseTo(0.7);
    w.net.run(1);
    expect(w.a.drainOutcomes().filter((o) => o.key === 'b1')).toEqual([]);
  }, 120_000);

  it('counts once: a repeat is refused, and the same ship stopped again has nothing left to find', () => {
    const w = world(), v = ship(w, LOADS.short);
    check(w, 'papers'); check(w, 'cargo');
    expect(send(w, w.ca, { k: 'arrest' })).toBe(true);
    expect(send(w, w.ca, { k: 'arrest' })).toBe(false);
    expect(arrests(w.a.drainOutcomes())).toEqual([expect.objectContaining({ key: 'a1', subject: null, arrest: expect.objectContaining({ kind: 'capture', contractId: null }) })]);
    expect(w.a.crime.identityOf(v)).toMatchObject({ guilty: false, hidden: null, value: 0, manifest: { label: 'Food ×4', qty: 4 } });
    // it drives on
    w.net.run(8);
    expect(v.dead).toBe(false); expect(v.v).toBeGreaterThan(5);
    v.seg = w.seg; v.s = 8250; v.lane = 1; v.lat = w.seg.laneLat(1); v.v = 200; v.state = 'drive'; v.stopAt = null; v.goShoulder = false; v.resetTrail();
    halt(w, v);
    check(w, 'papers');
    expect(check(w, 'cargo')).toMatchObject({ code: 'matches' });
    expect(send(w, w.ca, { k: 'arrest' })).toBe(true);
    expect(arrests(w.a.drainOutcomes())).toEqual([expect.objectContaining({ arrest: expect.objectContaining({ kind: 'wrongful' }) })]);
    expect(w.ada.book.shift!.lines.map((l) => l.text)).toEqual(['Capture', 'Wrongful arrest']);
  }, 180_000);

  it('is the holding officer’s, and names everyone who finished a check', () => {
    const w = world({ two: true }), v = ship(w, LOADS.short);
    check(w, 'papers');
    expect(send(w, w.ca, { k: 'handOver', on: true })).toBe(true);
    park(w, v, w.cy!, 30); park(w, v, w.ada, 150); w.net.run(0.4);
    expect(send(w, w.cc!, { k: 'takeOver', ship: v.id }), refusal(w.cc!)).toBe(true);
    check(w, 'cargo', w.cc!);
    expect((w.cc!.inspect as OfficerInspection).grounds).toBe(true);
    // both at once: only the officer who holds the stop makes it
    w.ca.control({ k: 'arrest' }); w.cc!.control({ k: 'arrest' }); w.net.run(0.5);
    expect(arrests(w.a.drainOutcomes())).toEqual([expect.objectContaining({ key: 'c1', arrest: expect.objectContaining({ by: 'c1', attended: ['a1', 'c1'] }) })]);
  }, 120_000);
});

describe('a wrongful arrest', () => {
  it('lets an innocent driver go with their load, and is on the officer’s record alone', () => {
    const { w, job } = honest(), d = w.bob.driver, money = d.st.money, before = books(w), target = d.st.job!.target;
    check(w, 'papers'); check(w, 'cargo');
    const at = { seg: d.veh.seg, s: d.veh.s };
    expect(send(w, w.ca, { k: 'arrest' })).toBe(true);
    const out = w.a.drainOutcomes(), r = rec(w);
    expect(out).toEqual([expect.objectContaining({ t: 'arrest', key: 'a1', subject: 'b1', reputation: -ARREST.wrongful, arrest: expect.objectContaining({ kind: 'wrongful', contractId: null }) })]);
    expect(w.ada.officer.reputation).toBe(-ARREST.wrongful);
    expect(lockedReason(fleetVehicle('patrol')!, w.ada.officer)).toBeNull(); // no suspension
    expect(r).toMatchObject({ state: 'released' });
    expect(d.st).toMatchObject({ money, fines: 0, job: { id: job.id, stage: 'deliver' } });
    expect(d.veh).toMatchObject(at);
    expect(w.a.freight.contractOf('b1')).toMatchObject({ status: 'loaded' });
    expect(books(w)).toEqual(before);
    expect(before.slots.some((s) => Number(s[3]) > 0)).toBe(true);
    expect(d.st.job!.target).toBeCloseTo(target + Math.round(r.heldMs / 1000));
    expect(r.heldMs).toBeGreaterThan(15_000);
  }, 120_000);

  /** every byte sent to everyone, from the order to a few seconds after an arrest made after `checks` */
  const heard = (stopped: (w: World) => void, checks: ('papers' | 'cargo' | 'scan')[]) => {
    const w = world({ two: true }), said: string[] = [];
    for (const c of [w.ca, w.cb, w.cc!]) { const take = c.receive.bind(c); c.receive = (m, b) => { said.push(`${w.a.tick} ${c.you.name} ${JSON.stringify(m)}`); take(m, b); }; }
    stopped(w);
    for (const k of checks) check(w, k);
    expect(send(w, w.ca, { k: 'arrest' })).toBe(true);
    w.net.run(5);
    return said.map((s) => s.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'UUID').replace(/"(route|trans|c)":-?[\d.]+/g, '"$1":0'));
  };
  const ai = (load: Partial<Identity>) => (w: World) => { ship(w, { personality: 'calculating', nerve: 1, ...load }); };
  const human = (illicit: object | null) => (w: World) => rig(w, { ...(illicit && { illicit: { truth: PERMITS, declared: { label: 'Food', qty: 4 }, manifest: 'forged', compartment: true, ...illicit } }) } as unknown as Partial<Contract>);
  it.each([
    ['an AI driver, with no check made', ai({}), ai(LOADS.hidden), []],
    ['an AI driver, after checks that missed it', ai({}), ai(LOADS.hidden), ['papers', 'cargo', 'scan']],
    ['a human driver, after checks that missed it', human(null), human({}), ['papers', 'cargo']],
  ] as const)('of a guilty driver reads the same byte for byte as of an innocent one: %s', (_n, innocent, guilty, checks) => {
    const a = heard(innocent, [...checks]), b = heard(guilty, [...checks]);
    expect(a.length).toBeGreaterThan(300);
    expect(a.join()).toContain('Wrongful arrest');
    expect(b).toEqual(a);
  }, 240_000);
});

describe('time held', () => {
  it('goes on the delivery clock of whoever is let go, once, the officer’s absence included', () => {
    const { w } = honest(), job = w.bob.driver.st.job!, target = job.target, held = rec(w).heldMs;
    w.net.disconnect('a1'); w.net.run(4);
    expect(rec(w)).toMatchObject({ state: 'stopped' });
    expect(rec(w).heldMs).toBeGreaterThan(held + 3500);
    const ca = w.net.connect('a1', 'ada', { station: 'kestrel', rttMs: 60 });
    w.ada.driver.veh.beacons = true; park(w, w.bob.driver.veh); w.net.run(0.4);
    expect(send(w, ca, { k: 'stopEnd' })).toBe(true);
    expect(job.target).toBeCloseTo(target + Math.round(rec(w).heldMs / 1000));
    const after = job.target; w.net.run(2);
    expect(job.target).toBe(after);
  }, 60_000);
  it('goes on a haulier’s contract too', () => {
    const w = world(), given: [string, number][] = [];
    w.a.freight.extend = (id, s) => { given.push([id, s]); };
    const v = ship(w);
    w.a.hauliers.states = () => [{ id: 'h1', contractId: 'c-9' }] as never; w.a.hauliers.vehOf = () => v;
    w.net.run(5);
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
    expect(given[0][1]).toBeGreaterThan(3);
    expect(given).toEqual([['c-9', Math.round(rec(w).heldMs / 1000)]]);
  }, 60_000);
  it('is nothing while the driver is still driving, however long or often they are under an order', () => {
    const w = world({ bobAt: 'harbor' });
    expect(send(w, w.cb, { k: 'accept', job: w.bob.offered!.find((j) => !j.locked && !j.remote)!.id })).toBe(true);
    const job = w.bob.driver.st.job!, target = job.target, p = w.bob.driver.veh;
    // led at full speed: a patrol car in front that never stops
    put(w.bob.driver, w.seg, 3000, 1, 200, 4); put(w.ada.driver, w.seg, 2800, 1, 200, 4); w.net.run(0.1);
    expect(send(w, w.ca, { k: 'stop', ship: p.id, dir: 'follow' })).toBe(true);
    put(w.ada.driver, w.seg, p.s + 300, 1, 200, 4); w.ada.driver.veh.beacons = true;
    const from = p.s; w.net.run(20);
    expect(p.s - from).toBeGreaterThan(3000);
    expect(['ordered', 'complying']).toContain(rec(w).state);
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
    expect(rec(w)).toMatchObject({ state: 'cancelled', heldMs: 0 });
    // ordered over and over
    for (let i = 0; i < 3; i++) {
      put(w.ada.driver, w.seg, p.s - 260, 1, 200, 4); w.ada.driver.veh.beacons = true; w.net.run(3);
      expect(send(w, w.ca, { k: 'stop', ship: p.id, dir: 'nearest' }), refusal(w.ca)).toBe(true);
      w.net.run(2);
      expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
    }
    expect(w.a.stops.records().map((r) => r.state)).toEqual(['cancelled', 'cancelled', 'cancelled', 'cancelled']);
    expect(job.target).toBe(target);
  }, 120_000);
  it('is not given to a driver who refuses', () => {
    const { w } = honest(), target = w.bob.driver.st.job!.target;
    put(w.bob.driver, w.seg, w.bob.driver.veh.s + 60, 1, 200, 4); w.net.run(0.5);
    expect(rec(w)).toMatchObject({ state: 'refused', why: 'drove off' });
    expect(w.bob.driver.st.job!.target).toBe(target);
  }, 60_000);
});

describe('the dock and the inspection', () => {
  it('a rig on its docking approach cannot be ordered to stop', () => {
    const { w } = smuggler();
    const { seg, dS } = approach(w, 'harbor', DOCK_APPROACH - 100);
    put(w.ada.driver, seg, dS - DOCK_APPROACH - 150, seg.lanes - 1, 150, 2); w.net.run(0.1);
    expect(send(w, w.ca, { k: 'stop', ship: w.bob.driver.veh.id, dir: 'nearest' })).toBe(false);
    expect(refusal(w.ca)).toMatch(/is docking/);
  }, 60_000);

  it('an order not yet obeyed ends at the dock, as nobody’s refusal, and the delivery stands', () => {
    const { w, job } = smuggler(), { seg, dS } = approach(w, job.to, DOCK_APPROACH + 60);
    put(w.ada.driver, seg, dS - DOCK_APPROACH - 260, seg.lanes - 1, 150, 2); w.net.run(0.04);
    // no place to stop is offered on the approach
    expect(w.a.stops.places(w.bob.driver.veh).filter((p) => w.a.sim.net.segs[p.seg] === seg)).toEqual([]);
    w.a.drainOutcomes();
    expect(w.a.stops.order('a1', w.bob.driver.veh.id, 'nearest')).toBeNull();
    for (let i = 0; i < 400 && w.bob.driver.pstate !== 'docked'; i++) w.net.run(0.1);
    expect(rec(w)).toMatchObject({ state: 'cancelled', why: 'the vehicle reached the dock first' });
    const out = w.a.drainOutcomes();
    expect(out.filter((o) => o.t === 'money' && o.reason === 'delivery')).toHaveLength(1);
    expect(out.filter((o) => o.t === 'contract' || o.t === 'arrest')).toEqual([]);
    expect(send(w, w.ca, { k: 'arrest' })).toBe(false);
  }, 120_000);

  it('a stopped rig cannot creep away to a dock, even while the officer is gone', () => {
    const { w } = caught(), v = w.bob.driver.veh, rest = rec(w).restS!;
    w.net.disconnect('a1'); w.net.run(0.4);
    // along the shoulder, slower than would count as driving
    v.v = 5; v.s = rest + STOP.driveOff - 5; w.net.run(0.1);
    expect(rec(w).state).toBe('stopped');
    v.s = rest + STOP.driveOff + 2; w.net.run(0.1);
    expect(rec(w)).toMatchObject({ state: 'refused', why: 'drove off' });
    expect(w.a.freight.contractOf('b1')).toMatchObject({ status: 'loaded' });
  }, 120_000);
});

describe('leaving', () => {
  it('a disconnected driver can be arrested on what was found, and comes back to the depot’s board', () => {
    const { w } = caught();
    w.net.disconnect('b1'); w.net.run(1);
    expect(w.bob.driver.held).toBe(true);
    expect(send(w, w.ca, { k: 'arrest' }), refusal(w.ca)).toBe(true);
    expect(w.a.drainOutcomes().map((o) => o.t)).toEqual(['contract', 'arrest', 'duty']);
    const cb = w.net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 }); w.net.run(1);
    expect(cb.driver.st).toMatchObject({ mode: 'board', job: null });
    expect(w.bob.driver).toMatchObject({ held: false, pstate: 'docked', station: { id: 'harbor' } });
  }, 120_000);

  it('and coming back puts each party where they stood', () => {
    const { w } = caught(), at = [w.ada, w.bob].map((s) => ({ s: s.driver.veh.s, lane: s.driver.veh.lane }));
    for (const k of ['a1', 'b1']) { w.net.disconnect(k); w.net.run(1); }
    const cb = w.net.connect('b1', 'bob', { station: 'kestrel', rttMs: 60 }), ca = w.net.connect('a1', 'ada', { station: 'kestrel', rttMs: 60 });
    expect([w.ada, w.bob].map((s) => ({ s: s.driver.veh.s, lane: s.driver.veh.lane }))).toEqual(at);
    w.net.run(1);
    expect(rec(w)).toMatchObject({ state: 'stopped', waiting: false });
    expect(cb.stop).toMatchObject({ state: 'stopped' });
    expect(send(w, ca, { k: 'arrest' }), refusal(ca)).toBe(true);
    expect(w.bob.driver.pstate).toBe('docked');
  }, 120_000);

  it('for good is no way out once the load is found, and no guilt before it is', () => {
    const { w } = caught();
    w.a.disconnect('b1', true); w.net.run(0.5);
    expect(w.a.drainOutcomes().filter((o) => o.t !== 'duty')).toMatchObject([{ t: 'contract', key: 'b1' }, { t: 'arrest', key: 'a1', arrest: { kind: 'capture' } }]);
    expect(rec(w).state).toBe('arrested');

    const s = smuggler();
    put(s.w.bob.driver, s.w.seg, 8300, 1, 200, 3); s.w.net.run(0.3); halt(s.w, s.w.bob.driver.veh);
    check(s.w, 'papers'); s.w.a.drainOutcomes();
    s.w.a.disconnect('b1', true); s.w.net.run(0.5);
    expect(rec(s.w)).toMatchObject({ state: 'cancelled', why: 'the driver left' });
    expect(s.w.a.drainOutcomes()).toEqual([]);
    expect(s.w.a.freight.contractOf('b1')).toMatchObject({ status: 'loaded' });
  }, 180_000);
});

describe('a restart from a save made during the stop', () => {
  const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
  const restored = (cp: ReturnType<Authority['checkpoint']>, seats: SeatState[], tick: number, settled: { id: string; status: string }[]) => {
    const b = new Authority({ ...OPTS });
    b.restore({ ...cp, seats }, tick, settled);
    return b;
  };
  it('goes on with a stop that was still open, and the arrest can then be made', () => {
    const { w } = caught(), cp = copy(w.a.checkpoint()), b = restored(cp, cp.seats, 0, []);
    expect(b.stops.records()[0]).toMatchObject({ state: 'stopped', waiting: true });
    b.connect('a1', { name: 'ada' }); b.connect('b1', { name: 'bob' }); for (let i = 0; i < 5; i++) b.step();
    const from = b.seat('a1')!;
    expect(b.receive('a1', JSON.stringify({ t: 'in', seq: 1, tick: b.tick, a: { k: 'arrest' } })).ok).toBe(true);
    b.step();
    expect(b.drainOutcomes().map((o) => o.t)).toEqual(['contract', 'arrest', 'duty']);
    expect(from.book.shift!.lines).toHaveLength(1);
  }, 120_000);
  it('does not take up again a stop whose arrest was committed since', () => {
    const { w } = caught(), cp = copy(w.a.checkpoint()), id = w.bob.contractId!;
    expect(send(w, w.ca, { k: 'arrest' })).toBe(true);
    const out = copy(w.a.drainOutcomes()), b = restored(cp, [out[0].seat!, out[1].seat!], out[1].tick, [{ id, status: 'failed' }]);
    expect(b.stops.records()[0]).toMatchObject({ state: 'arrested' });
    expect(b.stops.openFor('a1')).toBeNull();
    expect(b.freight.contractOf('b1')).toBeNull();
    expect(b.seat('b1')!.driver).toMatchObject({ pstate: 'docked', station: { id: 'harbor' }, st: { job: null } });
    expect(b.seat('a1')!.book.shift!.lines).toHaveLength(1);
    b.connect('a1', { name: 'ada' }); b.connect('b1', { name: 'bob' }); for (let i = 0; i < 50; i++) b.step();
    expect(b.drainOutcomes()).toEqual([]);
  }, 120_000);
  it('gives the time held once, whichever seat was saved after the release', () => {
    const { w } = honest(); w.net.run(5);
    const cp = copy(w.a.checkpoint()), was = w.bob.driver.st.job!.target;
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
    const now = w.bob.driver.st.job!.target, seat = (k: string, from: ReturnType<Authority['checkpoint']>) => from.seats.find((s) => s.key === k)!;
    expect(now).toBeGreaterThan(was);
    const later = copy(w.a.checkpoint());
    const byDriver = restored(copy(cp), [seat('a1', cp), seat('b1', later)], 0, []);
    expect(byDriver.stops.records()[0].state).toBe('released');
    expect(byDriver.seat('b1')!.driver.st.job!.target).toBe(now);
    const byOfficer = restored(copy(cp), [seat('a1', later), seat('b1', cp)], 0, []);
    expect(byOfficer.stops.records()[0].state).toBe('released');
    expect(byOfficer.seat('b1')!.driver.st.job!.target).toBeGreaterThan(was);
  }, 120_000);
  it('keeps an AI driver’s load taken', () => {
    const w = world(); ship(w, LOADS.short);
    check(w, 'papers'); check(w, 'cargo');
    const cp = copy(w.a.checkpoint());
    expect(send(w, w.ca, { k: 'arrest' })).toBe(true);
    const out = copy(w.a.drainOutcomes()), bob = cp.seats.find((s) => s.key === 'b1')!;
    const b = restored(cp, [out[0].seat!, bob], out[0].tick, []);
    expect(b.stops.records()[0]).toMatchObject({ state: 'arrested' });
    expect(b.seat('a1')!.book.shift!.lines).toHaveLength(1);
  }, 120_000);
});
