/**
 * Officer-only patrol controls through the authority (#61, src/sim/patrol.ts): strict parsing; only an officer on duty
 * in a department vehicle may switch the lights and siren or ask for a manoeuvre; repeats and impossible requests are
 * refused and change nothing; the lights and siren are one public state that every driver sees the same; manoeuvres go
 * through the gameplay layer's rules (`Sim.patrolMoves`) only once the authority has allowed them; ordinary controls
 * never consult those rules.
 */
import { describe, expect, it } from 'vitest';
import { STEP } from '../sim/sim';
import { PATROL_MOVES, type PatrolMove, type PatrolMoveRules } from '../sim/patrol';
import { Authority, type SeatProfile } from './authority';
import { LocalNet } from './link';
import { FLAG, parseClientMessage, type ServerMsg, type Snap } from './protocol';

const run = (a: Authority, seconds: number) => { for (let i = 0, n = Math.round(seconds / STEP); i < n; i++) a.step(); };

class Client {
  seq = 0;
  constructor(public a: Authority, public key: string) {}
  get seat() { return this.a.seat(this.key)!; }
  get d() { return this.seat.driver; }
  /** sends one control and steps until the authority has applied or refused it; returns the refusal, if any */
  send(act: object): string | null {
    const seq = ++this.seq;
    const r = this.a.receive(this.key, JSON.stringify({ t: 'in', seq, tick: this.a.tick, a: act }));
    if (!r.ok) return `parse: ${r.code}`;
    for (let i = 0; i < 5 && this.seat.acked < seq; i++) this.a.step();
    const refusal = this.seat.replies.find((m): m is Extract<ServerMsg, { t: 'refused' }> => m.t === 'refused' && m.seq === seq);
    return refusal ? refusal.why : null;
  }
}

/** ada, on duty in the patrol car at the HQ desk (as a shift the careers record rejoins), and bob, a trucker nearby */
function world(ada: Partial<SeatProfile> = { duty: 'patrol' }) {
  const a = new Authority({ seed: 11, roadworks: false });
  a.connect('a1', { name: 'ada', station: 'kestrel', ...ada });
  a.connect('b1', { name: 'bob', station: 'kestrel' });
  const c = new Client(a, 'a1'), b = new Client(a, 'b1');
  c.seat.ready = true; b.seat.ready = true;
  return { a, c, b };
}

/** `name`'s rig as `viewer`'s snapshot shows it */
const seenBy = (a: Authority, viewer: string, name: string) => {
  const snap = a.outbox(viewer, true).find((m): m is Snap => m.t === 'snap')!;
  return snap.rigs.find((r) => r.name === name)!;
};
const lit = (flags: number) => ({ beacons: !!(flags & FLAG.beacons), siren: !!(flags & FLAG.siren) });

/** gameplay rules standing in for the road mechanics: records what the authority asked and made */
function fakeRules(refuse: Partial<Record<PatrolMove, string>> = {}) {
  const checked: PatrolMove[] = [], applied: PatrolMove[] = [];
  const rules: PatrolMoveRules = {
    check: (_d, m) => { checked.push(m); return refuse[m] ?? null; },
    apply: (_d, m) => { applied.push(m); },
  };
  return { rules, checked, applied };
}

describe('parsing officer controls', () => {
  const parse = (a: object) => parseClientMessage(JSON.stringify({ t: 'in', seq: 1, tick: 0, a }));
  it('takes exactly the documented shapes', () => {
    expect(parse({ k: 'lights', on: true })).toMatchObject({ ok: true, msg: { a: { k: 'lights', on: true } } });
    expect(parse({ k: 'siren', on: false })).toMatchObject({ ok: true, msg: { a: { k: 'siren', on: false } } });
    for (const m of PATROL_MOVES) expect(parse({ k: 'move', m })).toMatchObject({ ok: true, msg: { a: { k: 'move', m } } });
  });
  it.each([
    [{ k: 'lights' }, 'bad-request'],
    [{ k: 'lights', on: 1 }, 'bad-request'],
    [{ k: 'siren', on: 'yes' }, 'bad-request'],
    [{ k: 'lights', on: true, colour: 'blue' }, 'bad-request'],
    [{ k: 'move', m: 'teleport' }, 'bad-request'],
    [{ k: 'move', m: 'shoulder', s: 900 }, 'bad-request'],
    [{ k: 'move' }, 'bad-request'],
    // a control never names whose car it is
    [{ k: 'lights', on: true, vehicle: 'patrol' }, 'forbidden-field'],
    [{ k: 'move', m: 'uturn', rig: 3 }, 'forbidden-field'],
  ])('refuses %j (%s)', (a, code) => {
    expect(parse(a)).toMatchObject({ ok: false, code });
  });
});

describe('who may use them', () => {
  it('refuses a trucker every officer control, says why, and changes nothing', () => {
    const { a, b } = world();
    const rig = b.d.veh;
    const { rules, checked } = fakeRules();
    a.sim.patrolMoves = rules;
    for (const act of [{ k: 'lights', on: true }, { k: 'siren', on: true }, { k: 'move', m: 'shoulder' }]) {
      expect(b.send(act)).toBe('only an officer on duty can use police controls');
    }
    expect([rig.beacons, rig.siren]).toEqual([false, false]);
    expect(checked).toEqual([]);
    expect(lit(seenBy(a, 'a1', 'bob').flags)).toEqual({ beacons: false, siren: false });
  });

  it('refuses an officer whose car is not an issued department vehicle', () => {
    const { c } = world();
    c.d.veh.livery = 'truck';
    expect(c.send({ k: 'lights', on: true })).toBe('not in a department vehicle');
    c.d.veh.livery = 'patrol';
    c.d.duty = { vehicle: 'hovercraft', truckFuel: 1 };
    expect(c.send({ k: 'lights', on: true })).toBe('not in a department vehicle');
    expect(c.d.veh.beacons).toBe(false);
  });

  it('switches off with the shift and when the car comes off the road', () => {
    const { c } = world();
    expect(c.send({ k: 'lights', on: true })).toBeNull();
    expect(c.send({ k: 'siren', on: true })).toBeNull();
    expect(c.send({ k: 'duty', on: false })).toBeNull();
    expect([c.d.veh.beacons, c.d.veh.siren]).toEqual([false, false]);
    // on duty again later, and the connection drops: the held car shows nothing
    const w2 = world();
    expect(w2.c.send({ k: 'lights', on: true })).toBeNull();
    expect(w2.c.send({ k: 'siren', on: true })).toBeNull();
    w2.a.disconnect('a1');
    run(w2.a, 0.2);
    expect(w2.c.d.held).toBe(true);
    expect([w2.c.d.veh.beacons, w2.c.d.veh.siren]).toEqual([false, false]);
    // a held car is not on the road, so no other driver is sent it
    expect(w2.a.outbox('b1', true).find((m): m is Snap => m.t === 'snap')!.rigs.some((r) => r.name === 'ada')).toBe(false);
  });
});

describe('the lights and siren', () => {
  it('are switched strictly: the siren needs the lights, a repeat is refused, lights off silences the siren', () => {
    const { c } = world();
    expect(c.send({ k: 'siren', on: true })).toBe('turn the lights on first');
    expect(c.send({ k: 'lights', on: false })).toBe('the lights are already off');
    expect(c.send({ k: 'lights', on: true })).toBeNull();
    expect(c.send({ k: 'lights', on: true })).toBe('the lights are already on');
    expect(c.send({ k: 'siren', on: true })).toBeNull();
    expect(c.send({ k: 'siren', on: true })).toBe('the siren is already on');
    expect([c.d.veh.beacons, c.d.veh.siren]).toEqual([true, true]);
    expect(c.send({ k: 'siren', on: false })).toBeNull();
    expect(c.send({ k: 'siren', on: false })).toBe('the siren is already off');
    expect(c.send({ k: 'siren', on: true })).toBeNull();
    expect(c.send({ k: 'lights', on: false })).toBeNull();
    expect([c.d.veh.beacons, c.d.veh.siren]).toEqual([false, false]);
  });

  it('are one public state: the officer and every other driver see the same, through real clients', () => {
    const authority = new Authority({ seed: 11, roadworks: false });
    // ada's shift is already under way (as a rejoin): her seat exists on duty before the clients connect
    authority.connect('a1', { name: 'ada', station: 'kestrel', duty: 'patrol' });
    authority.disconnect('a1');
    const net = new LocalNet(authority);
    const ada = net.connect('a1', 'ada', { rttMs: 80, station: 'kestrel' });
    const bob = net.connect('b1', 'bob', { rttMs: 120, station: 'kestrel' });
    net.run(1);
    const adaVid = authority.seat('a1')!.vid;
    const seen = () => {
      const ghost = bob.sim.traffic.vs.find((v) => v.ghost && v.id === adaVid);
      return { own: { beacons: ada.driver.veh.beacons, siren: ada.driver.veh.siren }, bob: ghost && { beacons: ghost.beacons, siren: ghost.siren }, patrol: ghost?.livery };
    };
    expect(seen()).toEqual({ own: { beacons: false, siren: false }, bob: { beacons: false, siren: false }, patrol: 'patrol' });
    ada.control({ k: 'lights', on: true });
    ada.control({ k: 'siren', on: true });
    net.run(1);
    expect(seen()).toEqual({ own: { beacons: true, siren: true }, bob: { beacons: true, siren: true }, patrol: 'patrol' });
    ada.control({ k: 'lights', on: false });
    net.run(1);
    expect(seen()).toEqual({ own: { beacons: false, siren: false }, bob: { beacons: false, siren: false }, patrol: 'patrol' });
    // a refused control (the siren with no lights) changes nothing anywhere
    ada.control({ k: 'siren', on: true });
    net.run(1);
    expect(seen()).toEqual({ own: { beacons: false, siren: false }, bob: { beacons: false, siren: false }, patrol: 'patrol' });
  });
});

describe('patrol manoeuvres', () => {
  it('are refused until the officer is driving with the lights on, and in a world with no gameplay rules installed', () => {
    const { a, c } = world();
    a.sim.patrolMoves = null;
    // at the HQ desk
    expect(c.send({ k: 'move', m: 'shoulder' })).toBe('not driving');
    expect(c.send({ k: 'leaveHQ' })).toBeNull();
    run(a, 1);
    expect(c.send({ k: 'move', m: 'shoulder' })).toBe('turn the lights on first');
    // getting back into normal running needs no lights, but there are no rules yet
    expect(c.send({ k: 'move', m: 'rejoin' })).toBe('patrol manoeuvres are not available yet');
    expect(c.send({ k: 'lights', on: true })).toBeNull();
    expect(c.send({ k: 'move', m: 'uturn' })).toBe('patrol manoeuvres are not available yet');
  });

  it('go to the gameplay rules only once allowed, are made only when the rules allow them, and in the same tick', () => {
    const { a, c } = world();
    const { rules, checked, applied } = fakeRules({ uturn: 'a barrier is in the way' });
    a.sim.patrolMoves = rules;
    expect(c.send({ k: 'leaveHQ' })).toBeNull();
    run(a, 1);
    expect(c.send({ k: 'move', m: 'shoulder' })).toBe('turn the lights on first');
    expect(checked).toEqual([]);
    expect(c.send({ k: 'lights', on: true })).toBeNull();
    expect(c.send({ k: 'move', m: 'uturn' })).toBe('a barrier is in the way');
    expect(applied).toEqual([]);
    const tick = a.tick;
    expect(c.send({ k: 'move', m: 'shoulder' })).toBeNull();
    expect(checked).toEqual(['uturn', 'shoulder']);
    expect(applied).toEqual(['shoulder']);
    expect(a.tick - tick).toBe(1);
    expect(c.send({ k: 'move', m: 'rejoin' })).toBeNull();
    expect(applied).toEqual(['shoulder', 'rejoin']);
    // crashed: refused before the rules are asked
    c.d.veh.state = 'crashed';
    expect(c.send({ k: 'move', m: 'contraflow' })).toBe('not while crashed');
    expect(checked).toEqual(['uturn', 'shoulder', 'rejoin']);
  });

  it('leave ordinary controls as they are for an officer: speed, brake and lane changes never consult the rules', () => {
    const { a, c } = world();
    const { rules, checked } = fakeRules();
    a.sim.patrolMoves = rules;
    expect(c.send({ k: 'leaveHQ' })).toBeNull();
    expect(c.send({ k: 'lights', on: true })).toBeNull();
    run(a, 1);
    expect(c.send({ k: 'speed', n: 3 })).toBeNull();
    expect(c.d.st.speedSet).toBe(3);
    expect(c.send({ k: 'brake' })).toBeNull();
    expect(c.send({ k: 'brake' })).toBeNull();
    c.send({ k: 'lane', d: 1 });
    c.send({ k: 'lane', d: -1 });
    expect(checked).toEqual([]);
  });
});
