/** Ranks, checkout and what each department vehicle can do (#73), on the authority. The rules by themselves: src/sim/career.test.ts; the books: server/test/career.test.ts. */
import { describe, expect, it } from 'vitest';
import { DISPATCH } from '../dispatch';
import { newWork, type CareerWork } from '../sim/career';
import { driveOf, FLEET, type OfficerStanding } from '../sim/fleet';
import { PATROL_CAR } from '../sim/patrol';
import { emptyRoads, npc, put, run, scene } from '../sim/patrol-testkit';
import { SPEEDS } from '../sim/rules';
import { STEP } from '../sim/sim';
import { Authority, type AuthorityOptions } from './authority';
import type { EvWire, HQDesk, Welcome } from './protocol';

emptyRoads();
const OPTS: AuthorityOptions = { seed: 11, roadworks: false, hauliers: 0, patrols: 0, speeders: 0 };
const PATROL_OFFICER: CareerWork = { salary: 3000, inspections: 2, motorists: 1, collisions: 1, captures: 0 };
const SENIOR: CareerWork = { salary: 12000, inspections: 5, motorists: 3, collisions: 3, captures: 1 };

function world(officer: OfficerStanding, duty: string | null = null, opts: Partial<AuthorityOptions> = {}) {
  const a = new Authority({ ...OPTS, ...opts });
  a.sim.inc.spawnT = 1e9; a.sim.inc.stopT = 1e9;
  a.connect('a1', { name: 'ada', station: 'kestrel', officer });
  const w = use(a);
  if (duty) { w.seat.driver.startDuty(duty); w.seat.ev = []; }
  return w;
}
const offer = (ev: readonly EvWire[]) => ({
  desk: ev.filter((e): e is Extract<EvWire, { kind: 'hqDesk' }> => e.kind === 'hqDesk').pop()!.desk, told: ev.flatMap((e) => (e.kind === 'toast' ? [e.msg] : [])),
});
/** what a driver standing at the desk is offered on joining */
const joined = (w: Welcome) => offer(w.snap.ev);
/** the world as another server has it after this one is lost */
function restarted(cp: ReturnType<Authority['checkpoint']>) { const a = new Authority({ ...OPTS, populate: false }); a.restore(JSON.parse(JSON.stringify(cp))); return a; }
function use(a: Authority) {
  const seat = a.seat('a1')!, hq = a.sim.net.policeHQs[0];
  let seq = seat.lastSeq;
  return {
    a, seat, hq,
    /** the rig arrives at the HQ desk: what it is offered there and told */
    arrive(): { desk: HQDesk; told: string[] } { seat.ev = []; a.sim.parkAtHQ(seat.driver, hq); a.step(); return offer(seat.ev); },
    /** one control: null, or why it was refused */
    send(act: object): string | null {
      seat.ready = true; seat.replies = [];
      expect(a.receive('a1', JSON.stringify({ t: 'in', seq: ++seq, tick: a.tick, a: act })).ok).toBe(true);
      a.step();
      const r = seat.replies.find((m) => m.t === 'refused');
      return r && 'why' in r ? String(r.why) : null;
    },
    ranks: () => a.drainOutcomes().filter((o) => o.t === 'rank' || o.t === 'duty').map((o) => o.eventId.replace(/^duty:.*/, 'duty')),
  };
}

describe('promotion at the HQ desk', () => {
  it('is given on arrival, saved with the seat after the pay it rests on, and announced with what it opens', () => {
    // the last minute it needs has been worked and not yet paid
    const w = world({ rank: 1, reputation: 20, work: { ...SENIOR, salary: 11900 } }, 'patrol'); w.a.step();
    w.seat.book.shift!.paidMs = 60_000; w.a.drainOutcomes();
    const { desk, told } = w.arrive();
    expect(desk).toMatchObject({ rank: 'Senior Patrol Officer', career: { rank: 'Senior Patrol Officer', next: 'Sergeant', promoted: ['Senior Patrol Officer'] } });
    expect(desk.career.goals).toContainEqual({ id: 'minutes', have: 120, need: 240 });
    expect(told).toContain('Promoted to Senior Patrol Officer. Now open to you: Interceptor');
    const out = w.a.drainOutcomes();
    expect(out.map((o) => o.t)).toEqual(['duty', 'rank']);
    expect(out[1]).toMatchObject({ eventId: 'rank:a1:2', rank: 2, needs: { ...SENIOR, reputation: 20 }, seat: { officer: { rank: 2 } } });
    // once: not again while it stands there, nor on the next visit, and then nothing more is announced
    for (let i = 0; i < 50; i++) w.a.step();
    expect(w.send({ k: 'leaveHQ' })).toBeNull(); w.a.step();
    expect(w.arrive().desk.career).not.toHaveProperty('promoted'); expect(w.ranks()).toEqual([]);
  });
  it('gives every rank that is due, one at a time', () => {
    const w = world({ rank: 0, reputation: 20, work: SENIOR });
    expect(w.arrive().desk.career.promoted).toEqual(['Patrol Officer', 'Senior Patrol Officer']);
    expect(w.ranks()).toEqual(['rank:a1:1', 'rank:a1:2']);
  });
  it('is not given anywhere else, nor with anything missing; the desk says what', () => {
    const w = world({ rank: 0, reputation: 4, work: { ...PATROL_OFFICER, motorists: 0 } }), { desk } = w.arrive();
    expect(desk.career).toEqual({ rank: 'Probationary Officer', next: 'Patrol Officer', goals: [
      { id: 'minutes', have: 30, need: 30 }, { id: 'reputation', have: 4, need: 4 }, { id: 'inspections', have: 2, need: 2 }, { id: 'motorists', have: 0, need: 1 }, { id: 'collisions', have: 1, need: 1 },
    ] });
    w.send({ k: 'leaveHQ' }); w.seat.officer.work!.motorists = 1;
    for (let i = 0; i < 50; i++) w.a.step();
    expect(w.ranks()).toEqual([]);
    w.arrive(); expect(w.ranks()).toEqual(['rank:a1:1']);
  });
  it('is told again to a driver who reconnects at the desk, and figures read before it was saved do not undo it', () => {
    const was = { rank: 0, reputation: 4, work: PATROL_OFFICER }, w = world(was);
    w.arrive(); w.a.drainOutcomes(); w.a.disconnect('a1'); w.seat.ev = [];
    expect(joined(w.a.connect('a1', { name: 'ada', officer: was })).desk).toMatchObject({ rank: 'Patrol Officer', career: { promoted: ['Patrol Officer'] } });
    expect(w.ranks()).toEqual([]);
  });
  it('lost in a crash, it is given again on coming back to the desk', () => {
    const was = { rank: 0, reputation: 4, work: PATROL_OFFICER }, w = world(was); w.arrive();
    const cp = w.a.checkpoint();
    cp.seats[0].officer = was; // (as the books still have it)
    const a = restarted(cp);
    expect(a.drainOutcomes()).toEqual([]);
    expect(joined(a.connect('a1', { name: 'ada' })).desk.career.promoted).toEqual(['Patrol Officer']);
    a.step(); expect(a.drainOutcomes()).toMatchObject([{ eventId: 'rank:a1:1', seat: { officer: { rank: 1 } } }]);
  });
});

describe('checkout', () => {
  it('refuses a locked vehicle with everything that is missing, and nothing changes', () => {
    const w = world({ rank: 2, reputation: 10 }); w.arrive(); w.a.drainOutcomes();
    expect(w.send({ k: 'duty', on: true, fleet: 'inspection' })).toBe('Inspection unit is locked: needs rank Sergeant (you are Senior Patrol Officer); needs professional reputation 35 (you have 10)');
    expect(w.send({ k: 'duty', on: true, fleet: 'interceptor' })).toBe('Interceptor is locked: needs professional reputation 15 (you have 10)');
    expect(w.seat.driver.duty).toBeNull(); expect(w.a.drainOutcomes()).toEqual([]);
  });
  it('reputation lost on a shift leaves the vehicle until it ends, through a reconnection and a restart; then it is locked, and the rank stays', () => {
    const w = world({ rank: 2, reputation: 15, work: SENIOR }); w.arrive();
    expect(w.send({ k: 'duty', on: true, fleet: 'interceptor' })).toBeNull();
    w.a.duty.contact('a1', 'crash', true, 7); expect(w.seat.officer.reputation).toBe(12);
    w.a.disconnect('a1'); w.a.connect('a1', { name: 'ada' });
    expect(w.seat.driver.duty!.vehicle).toBe('interceptor');
    const a = restarted(w.a.checkpoint()); a.connect('a1', { name: 'ada' });
    const r = use(a);
    expect(r.seat.driver.duty!.vehicle).toBe('interceptor'); expect(r.seat.driver.veh.aMax).toBe(driveOf('interceptor').aMax);
    expect(r.seat.officer.work).toEqual(SENIOR);
    r.arrive(); expect(r.send({ k: 'duty', on: false })).toBeNull();
    // a trucker again, and back for another shift
    expect(r.seat.driver.veh.livery).toBe('truck');
    const { desk } = r.arrive();
    expect(desk).toMatchObject({ role: 'trucker', rank: 'Senior Patrol Officer', reputation: 12 });
    expect(r.send({ k: 'duty', on: true, fleet: 'interceptor' })).toMatch(/needs professional reputation 15 \(you have 12\)/);
    r.seat.officer.reputation = -50;
    expect(r.send({ k: 'duty', on: true, fleet: 'patrol' })).toBeNull();
    // basic police work is open to anyone in a department vehicle
    r.send({ k: 'leaveHQ' }); expect(r.send({ k: 'lights', on: true })).toBeNull();
  });
});

describe('the vehicles', () => {
  it('each drives in its own way, stops short of the end of the shoulder, and hands the truck back as it was', () => {
    const top: Record<string, number> = {}, stop: Record<string, number> = {};
    for (const { id, drive } of FLEET) {
      const sc = scene(), truck = scene({ officer: false }), was = { aMax: truck.p.aMax, bComf: truck.p.bComf, maxBrake: truck.p.maxBrake };
      sc.d.duty!.vehicle = id; sc.d.refreshRig();
      expect(sc.p).toMatchObject({ aMax: drive.aMax, bComf: drive.bComf, maxBrake: drive.maxBrake, w: PATROL_CAR.w, cab: PATROL_CAR.cab });
      const seg = sc.sim.net.roads.find((r) => r.name === 'Polar Express')!.f[0];
      put(sc.d, seg, 300, 1, 0, 5); run(sc, 15); top[id] = sc.p.v;
      expect(sc.p.v / SPEEDS[5]).toBeCloseTo(drive.speed, 1);
      const s0 = sc.p.s; sc.d.toggleBrake(); run(sc, 20, () => sc.p.v <= 0.5); stop[id] = sc.p.s - s0;
      // on the hard shoulder at full speed, the lane beside it full: it waits short of where the strip ends
      const ore = sc.sim.net.roads.find((r) => r.name === 'Ore Road')!.f[1], exit = ore.aux.find((z) => z.side > 0 && z.type === 'exit')!, n = ore.lanes, rules = sc.sim.patrolMoves!;
      put(sc.d, ore, exit.s0 - 1700, n - 1, 200, 5); sc.p.beacons = true; run(sc, 0.05);
      expect(rules.check(sc.d, 'shoulder')).toBeNull(); rules.apply(sc.d, 'shoulder'); run(sc, 1.5);
      expect(sc.p.lane).toBe(n);
      for (let at = exit.s0 + 100; at > exit.s0 - 1300; at -= 55) npc(sc.sim, ore, at, n - 1, 'van', 0).state = 'broken';
      run(sc, 18);
      expect(sc.p.seg, id).toBe(ore); expect(sc.p.lane, id).toBe(n); expect(sc.p.v, id).toBeLessThan(1); expect(exit.s0 - sc.p.s, id).toBeGreaterThan(PATROL_CAR.holdShort - 15); expect(sc.bumps, id).toBe(0);
      sc.d.endDuty(); expect(sc.p).toMatchObject(was);
    }
    expect(Object.entries(top).sort((x, y) => y[1] - x[1]).map(([id]) => id)).toEqual(['interceptor', 'patrol', 'inspection', 'heavy']);
    expect(Math.min(...Object.values(stop))).toBe(stop.heavy);
  }, 60_000);

  it.each([['patrol', 1], ['heavy', 2]] as const)('the %s secures a collision at %i times the pace', (vehicle, pace) => {
    const w = world({ rank: 6, reputation: 200 }, vehicle), { a, seat } = w, seg = a.sim.net.roads.find((r) => r.name === 'Polar Express')!.f[0], p = seat.driver.veh;
    const hold = (s: number) => { put(seat.driver, seg, s, 1, 0, 0); seat.driver.st.braking = true; p.beacons = true; };
    hold(9000);
    const inc = a.sim.inc.pileUp(seg, 12000, [1])!;
    for (let i = 0; i < 20 / STEP && inc.phase !== 'wait'; i++) a.step();
    a.step(); a.step();
    const call = a.dispatch.viewFor('a1')!.calls[0];
    expect(w.send({ k: 'call', do: 'accept', id: call.id })).toBeNull();
    hold(inc.seg === seg ? inc.rear - 150 : 0);
    let t = 0; while (!inc.policeHere && t < 30) { a.step(); t += STEP; }
    expect(t).toBeCloseTo(DISPATCH.secureS / pace, 0);
  }, 60_000);

  it('work is counted from the very events the ledger keeps', () => {
    const w = world({ rank: 0, reputation: 0, work: newWork() }, 'patrol'); w.a.step();
    const call = (id: number, type: 'collision' | 'stranded' | 'traffic') => ({ id, type, officers: ['a1'], atMs: id, tookS: 5, drivers: [] });
    w.a.duty.served('a1', call(1, 'collision')); w.a.duty.served('a1', call(2, 'stranded')); w.a.duty.served('a1', call(3, 'traffic'));
    w.a.duty.capture({ id: 'stop:9:9', kind: 'capture', atMs: 0, by: 'a1', attended: ['a1'], contractId: null }, null);
    w.seat.book.shift!.paidMs = 7 * 60_000; w.a.duty.settle('a1');
    expect(w.seat.officer.work).toEqual({ salary: 700, inspections: 0, motorists: 1, collisions: 1, captures: 1 });
    const entries = w.a.drainOutcomes().flatMap((o) => (o.t === 'duty' ? o.entries : [])), n = (reason: string) => entries.filter((e) => e.balance === 'reputation' && e.reason === reason).length;
    expect([n('service: stranded'), n('service: collision'), n('capture bonus')]).toEqual([1, 1, 1]);
    expect(entries.filter((e) => e.reason === 'duty pay').reduce((sum, e) => sum + e.amount, 0)).toBe(700);
  });
});
