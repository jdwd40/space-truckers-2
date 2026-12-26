/**
 * Police HQ career switching and fleet checkout through the authority (#60): driving in from either carriageway,
 * parking at the duty desk, taking a department vehicle, leaving either way, coming back and getting the truck back;
 * the guards (contracts, passengers, locked vehicles, repeats, away from HQ); reconnecting and rejoining on duty; what
 * other drivers see. The server's side (careers kept, rejoining after a restart over a socket) is server/test/hq.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { STEP } from '../sim/sim';
import type { PoliceHQ, Seg } from '../network';
import { Authority, type SeatProfile } from './authority';
import type { EvWire, HQDesk, ServerMsg, Snap } from './protocol';

/** the career changes the authority has handed its host to commit since the last call (#49 outcomes) */
const roles = (a: Authority) => a.drainOutcomes().flatMap((o) => o.t === 'role' ? [{ key: o.key, tick: o.tick, role: o.role, vehicle: o.vehicle }] : []);

const run = (a: Authority, seconds: number, each?: () => void) => {
  for (let i = 0, n = Math.round(seconds / STEP); i < n; i++) { each?.(); a.step(); }
};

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
  /** the desks offered since the last call */
  desks(): HQDesk[] {
    const ev = this.seat.ev.splice(0);
    return ev.filter((e): e is Extract<EvWire, { kind: 'hqDesk' }> => e.kind === 'hqDesk').map((e) => e.desk);
  }
  /** drive at the posted limit while on the road */
  drive() {
    const d = this.d;
    if (d.pstate === 'drive' && d.st.mode === 'drive') { d.st.braking = false; d.st.speedSet = Math.max(2, d.veh.seg.limitAt(d.veh.s)); }
  }
}

function world(profile: Partial<SeatProfile> = {}) {
  const a = new Authority({ seed: 11, roadworks: false });
  // no chance breakdowns or crashes: a cordon across the patrol's lane is not what these tests are about (#62 changed the dice)
  a.sim.inc.spawnT = 1e9;
  const welcome = a.connect('a1', { name: 'ada', station: 'kestrel', ...profile });
  const c = new Client(a, 'a1');
  // the welcome would have handed the first board over; nothing is waiting for it here
  c.seat.ready = true;
  const net = a.sim.net;
  const link = net.roads.find((r) => r.name === 'Kestrel Link')!;
  const hq = net.facility('hq:kestrel') as PoliceHQ;
  return { a, c, net, link, hq, welcome };
}

/** the desks a welcome carried */
const welcomeDesks = (w: { snap: Snap }) => w.snap.ev.filter((e): e is Extract<EvWire, { kind: 'hqDesk' }> => e.kind === 'hqDesk').map((e) => e.desk);

/** the two ways in: the northbound carriageway near the Kestrel gate (turn left), the southbound one (turn right) */
const ENTRIES = {
  northbound: { at: (l: { f: Seg[] }) => [l.f[0], 150, 0] as const, turn: -1 },
  southbound: { at: (l: { r: Seg[] }) => [l.r[0], 600, 1] as const, turn: 1 },
} as const;

/** puts the rig on Kestrel Link, driving, as if it had come down the road */
function onLink(w: ReturnType<typeof world>, from: keyof typeof ENTRIES) {
  const { c, link } = w, d = c.d, p = d.veh;
  const [seg, s, lane] = ENTRIES[from].at(link as never);
  p.seg = seg; p.s = s; p.lane = lane; p.lat = seg.laneLat(lane); p.v = 200; p.pend = null; p.resetTrail();
  d.station = null; d.pstate = 'drive'; d.st.mode = 'drive'; d.st.braking = false; d.st.speedSet = 3;
  d.computeRoute(false);
}

/** turns off into HQ from `from` and drives up to the duty desk; returns the desk offered there */
function toDesk(w: ReturnType<typeof world>, from: keyof typeof ENTRIES): HQDesk {
  const { a, c, hq } = w;
  onLink(w, from);
  expect(c.send({ k: 'lane', d: ENTRIES[from].turn })).toBeNull();
  let t = 0;
  while (c.d.pstate !== 'hq' && t < 180) { run(a, 0.5, () => c.drive()); t += 0.5; }
  expect(c.d.pstate, `parks at the desk coming ${from}`).toBe('hq');
  expect(c.d.veh.seg).toBe(hq.loop);
  expect(Math.abs(c.d.veh.s - hq.stopS)).toBeLessThan(40);
  const desks = c.desks();
  expect(desks.length).toBeGreaterThan(0);
  return desks[desks.length - 1];
}

/** drives on from the desk until the rig is back on Kestrel Link; returns which carriageway */
function leave(w: ReturnType<typeof world>): 'f' | 'r' {
  const { a, c, link } = w;
  let t = 0;
  while (t < 120) {
    run(a, 0.5, () => c.drive());
    t += 0.5;
    const p = c.d.veh;
    if (p.lane >= 0 && p.lane < p.seg.lanes) {
      if (link.f.includes(p.seg)) return 'f';
      if (link.r.includes(p.seg)) return 'r';
    }
  }
  throw new Error('never left HQ');
}

describe('the Police HQ duty desk', () => {
  it.each([
    ['northbound', -1, 'f'],
    ['northbound', 1, 'r'],
    ['southbound', -1, 'f'],
    ['southbound', 1, 'r'],
  ] as const)('coming %s: parks at the desk, takes the patrol car and leaves the way picked (%i)', (from, way, onto) => {
    const w = world();
    const { a, c } = w;
    const money = c.d.st.money;
    const desk = toDesk(w, from);
    const fuel = c.d.st.fuel;
    expect(desk).toMatchObject({ role: 'trucker', duty: null, rank: 'Probationary Officer', reputation: 0, blockers: [] });
    // the standard car is always issued; the rest say why they are locked
    expect(desk.fleet[0]).toMatchObject({ id: 'patrol', locked: null });
    for (const f of desk.fleet.slice(1)) expect(f.locked).toMatch(/needs rank .* \(you are Probationary Officer\)/);
    expect(c.send({ k: 'lane', d: way })).toBeNull();
    expect(c.send({ k: 'duty', on: true, fleet: 'patrol' })).toBeNull();
    expect(c.d.duty).toMatchObject({ vehicle: 'patrol', truckFuel: fuel });
    expect(c.d.veh.livery).toBe('patrol');
    expect(c.d.veh.trailers).toEqual([]);
    expect(roles(a)).toEqual([{ key: 'a1', tick: expect.any(Number), role: 'officer', vehicle: 'patrol' }]);
    expect(leave(w)).toBe(onto);
    // the trucker's money is untouched by the change
    expect(c.d.st.money).toBe(money);
  }, 60_000);

  it.each(['northbound', 'southbound'] as const)('takes the patrol car back coming %s and restores the truck as it was parked', (from) => {
    const w = world();
    const { a, c } = w;
    const truck = { fuel: 0.61, up: { ...c.d.st.up } };
    toDesk(w, 'southbound');
    c.d.st.fuel = truck.fuel;
    expect(c.send({ k: 'duty', on: true, fleet: 'patrol' })).toBeNull();
    const parked = c.d.duty!.truckFuel;
    expect(parked).toBeCloseTo(truck.fuel, 4);
    leave(w);
    // a patrol leaves the fuel alone: the department's car
    run(a, 10, () => c.drive());
    expect(c.d.st.fuel).toBe(1);
    const desk = toDesk(w, from);
    expect(desk).toMatchObject({ role: 'officer', duty: 'patrol', blockers: [] });
    expect(c.send({ k: 'duty', on: false })).toBeNull();
    expect(c.d.duty).toBeNull();
    expect(c.d.veh.livery).toBe('truck');
    expect(c.d.st.fuel).toBeCloseTo(parked, 4); // less only what it burned pulling away
    expect(c.d.st.up).toEqual(truck.up);
    roles(a);
    leave(w);
    expect(roles(a)).toEqual([]);
  }, 60_000);

  it('patrols to Kestrel Station, turns round there without a job board, and drives back into HQ', () => {
    const w = world();
    const { a, c, hq } = w;
    toDesk(w, 'northbound');
    expect(c.send({ k: 'lane', d: 1 })).toBeNull(); // towards Kestrel Station
    expect(c.send({ k: 'duty', on: true, fleet: 'patrol' })).toBeNull();
    expect(leave(w)).toBe('r');
    let t = 0, turned = false;
    while (t < 240 && !(c.d.veh.seg.hq && c.d.pstate === 'hq')) {
      run(a, 0.5, () => {
        c.drive();
        // northbound again after the turn round: move over, lane by lane, and take the left turn into HQ
        const p = c.d.veh;
        if (w.link.f.includes(p.seg) && p.s < 900 && p.pend === null && c.d.pstate === 'drive' && !c.d.armed) c.d.laneChange(-1);
        if (p.seg.hq) turned = true;
      });
      t += 0.5;
      expect(c.d.st.mode).not.toBe('board');
    }
    expect(turned).toBe(true);
    expect(c.d.pstate).toBe('hq');
    expect(c.d.veh.seg).toBe(hq.loop);
  }, 60_000);
});

describe('what the desk refuses', () => {
  it('starts no shift with passengers, a locked or unknown vehicle, twice, or away from the desk, and keeps everything as it was', () => {
    const w = world();
    const { a, c } = w;
    // docked at Kestrel with the board open: not at HQ
    expect(c.send({ k: 'duty', on: true, fleet: 'patrol' })).toMatch(/Police HQ desk/);
    const st = () => JSON.parse(JSON.stringify({ job: c.d.st.job, money: c.d.st.money, fines: c.d.st.fines }));
    toDesk(w, 'northbound');
    const before = st();
    c.d.st.pax = 2;
    expect(c.send({ k: 'duty', on: true, fleet: 'patrol' })).toMatch(/passengers/);
    c.d.st.pax = 0;
    expect(c.send({ k: 'duty', on: true, fleet: 'interceptor' })).toMatch(/Interceptor is locked: needs rank Senior Patrol Officer/);
    expect(c.send({ k: 'duty', on: true, fleet: 'tank' })).toMatch(/no such vehicle/);
    expect(c.send({ k: 'duty', on: true, fleet: 'Patrol' })).toBe('parse: bad-request');
    expect(c.send({ k: 'duty', on: true, vehicle: 'patrol' })).toBe('parse: forbidden-field');
    expect(c.send({ k: 'duty', on: false })).toMatch(/not on duty/);
    expect(c.d.duty).toBeNull();
    expect(roles(a)).toEqual([]);
    expect(st()).toEqual(before);
    // one shift; asking again is refused and changes nothing
    expect(c.send({ k: 'duty', on: true, fleet: 'patrol' })).toBeNull();
    expect(c.send({ k: 'duty', on: true, fleet: 'patrol' })).toMatch(/already on duty/);
    expect(roles(a)).toHaveLength(1);
    // away from the desk it cannot end either
    leave(w);
    expect(c.send({ k: 'duty', on: false })).toMatch(/end your shift at the Police HQ desk/);
    expect(c.send({ k: 'leaveHQ' })).toMatch(/not at the Police HQ desk/);
    expect(c.d.duty).toMatchObject({ vehicle: 'patrol' });
  }, 60_000);

  it('offers vehicles by rank and reputation, and issues an unlocked one', () => {
    const w = world({ officer: { rank: 3, reputation: 120 } });
    const { c } = w;
    const desk = toDesk(w, 'southbound');
    expect(desk.rank).toBe('Sergeant');
    expect(desk.fleet.map((f) => [f.id, f.locked === null])).toEqual([['patrol', true], ['interceptor', true], ['inspection', true], ['heavy', false]]);
    expect(desk.fleet[3].locked).toBe('needs rank Inspector (you are Sergeant); needs professional reputation 150 (you have 120)');
    expect(c.send({ k: 'duty', on: true, fleet: 'inspection' })).toBeNull();
    expect(c.d.duty?.vehicle).toBe('inspection');
  }, 60_000);

  it('drives on from the desk without changing anything, and stops at it again next time round', () => {
    const w = world();
    const { a, c } = w;
    toDesk(w, 'northbound');
    expect(c.send({ k: 'leaveHQ' })).toBeNull();
    expect(c.d.pstate).toBe('drive');
    leave(w);
    expect(c.d.duty).toBeNull();
    expect(roles(a)).toEqual([]);
    toDesk(w, 'southbound');
  }, 60_000);
});

describe('getting to the desk', () => {
  it('leaves a job board with no contract for Police HQ, turns in by the signs and starts a shift; refused otherwise', () => {
    const w = world();
    const { a, c, link } = w;
    // docked at Kestrel Station with the board open and no contract
    expect(c.d.st.mode).toBe('board');
    expect(c.send({ k: 'toHQ', x: 1 } as never)).toBe('parse: bad-request');
    expect(c.send({ k: 'toHQ' })).toBeNull();
    expect(c.d.st.mode).toBe('drive');
    expect(c.d.st.job).toBeNull();
    // once on the road it is not offered again
    expect(c.send({ k: 'toHQ' })).toMatch(/from a job board/);
    // out by the gate towards HQ, northbound up Kestrel Link: move over and take the left turn
    let t = 0;
    while (c.d.pstate !== 'hq' && t < 240) {
      run(a, 0.5, () => {
        const d = c.d, p = d.veh;
        if (d.pstate === 'drive' && (d.st.braking || d.st.speedSet === 0)) d.setSpeed(3);
        if (link.f.includes(p.seg) && p.s < 640 && p.pend === null && !d.armed) d.laneChange(-1);
      });
      t += 0.5;
    }
    expect(c.d.pstate).toBe('hq');
    expect(c.d.atHQDesk()).toBe(w.hq);
    expect(c.send({ k: 'duty', on: true, fleet: 'patrol' })).toBeNull();
    expect(c.d.duty).toMatchObject({ vehicle: 'patrol' });
  }, 60_000);

  it('does not leave for HQ with a contract', () => {
    const w = world();
    const { c } = w;
    const job = c.seat.offered!.find((j) => !j.locked)!;
    // a contract is taken from the board, and the board closes with it; a stale HQ request is refused
    expect(c.send({ k: 'accept', job: job.id })).toBeNull();
    expect(c.send({ k: 'toHQ' })).toMatch(/from a job board/);
    expect(c.d.st.job?.id).toBe(job.id);
  });
});

describe('a contract under way (ADR 0002)', () => {
  it.each([['pickup'], ['deliver']] as const)('refuses a shift with an accepted contract (%s), says why at the desk, and keeps the contract, truck and careers', (stage) => {
    const w = world();
    const { a, c } = w;
    const job = c.seat.offered!.find((j) => !j.locked)!;
    expect(c.send({ k: 'accept', job: job.id })).toBeNull();
    const st = c.d.st;
    st.job!.stage = stage; c.d.refreshRig();
    const desk = toDesk(w, 'southbound');
    const why = stage === 'deliver' ? /deliver your .* first: a shift never starts with cargo aboard/ : /finish or hand back your .* contract first/;
    // the desk says which, before anything is asked
    expect(desk.blockers[0]).toMatch(why);
    // the contract as it stands; its clock keeps running in world time
    const kept = () => JSON.parse(JSON.stringify({ job: { ...st.job, elapsed: 0 }, money: st.money, fuel: st.fuel, trailers: c.d.veh.trailers.length }));
    const before = kept();
    for (const fleet of ['patrol', 'patrol']) expect(c.send({ k: 'duty', on: true, fleet })).toMatch(why);
    expect(c.d.duty).toBeNull();
    expect(c.d.veh.livery).toBe('truck');
    expect(roles(a)).toEqual([]);
    expect(kept()).toEqual(before);
    // the truck drives on with the contract
    expect(c.send({ k: 'leaveHQ' })).toBeNull();
    expect(c.d.pstate).toBe('drive');
    expect(c.d.jobStation()?.id).toBe(stage === 'pickup' ? st.job!.from : st.job!.to);
  }, 60_000);
});

describe('on duty, other drivers and reconnecting', () => {
  it('is one ship to everyone, the patrol car, and stays on duty across a reconnect without a fresh choice', () => {
    const w = world();
    const { a, c } = w;
    a.connect('b1', { name: 'bob', station: 'kestrel' });
    a.seat('b1')!.ready = true;
    toDesk(w, 'northbound');
    expect(c.send({ k: 'duty', on: true, fleet: 'patrol' })).toBeNull();
    run(a, 1);
    const rigsFor = () => {
      const snap = a.outbox('b1', true).find((m): m is Snap => m.t === 'snap')!;
      return { mine: snap.rigs.filter((r) => r.name === 'ada'), vehs: snap.vehs.filter((v) => v[0] === c.d.veh.id) };
    };
    expect(rigsFor().mine).toHaveLength(1);
    expect(rigsFor().mine[0]).toMatchObject({ id: c.d.veh.id, patrol: true, trailers: [] });
    expect(rigsFor().vehs).toHaveLength(0);
    expect(a.sim.traffic.players).toHaveLength(2);
    // the connection drops and comes back: the same shift, the same car, no desk offered away from HQ
    a.disconnect('a1');
    run(a, 1);
    a.connect('a1', { name: 'ada', station: 'harbor', duty: null });
    c.seat.ready = true;
    expect(c.d.duty).toMatchObject({ vehicle: 'patrol' });
    expect(c.d.veh.livery).toBe('patrol');
    expect(c.seat.ev.some((e) => e.kind === 'hqDesk' || e.kind === 'board')).toBe(false);
    expect(a.sim.traffic.players).toHaveLength(2);
    expect(rigsFor().mine).toHaveLength(1);
  }, 60_000);

  it('reconnecting at the desk shows the same desk again, with nothing changed', () => {
    const w = world();
    const { a, c } = w;
    toDesk(w, 'southbound');
    a.disconnect('a1');
    const desks = welcomeDesks(a.connect('a1', { name: 'ada' }));
    expect(desks).toHaveLength(1);
    expect(desks[0]).toMatchObject({ role: 'trucker', duty: null });
    expect(roles(a)).toEqual([]);
  });

  it('rejoins a shift the careers still record (after a restart) in the patrol car at the desk, where it can end', () => {
    const w = world({ duty: 'patrol' });
    const { a, c, hq, welcome } = w;
    expect(c.d.duty).toMatchObject({ vehicle: 'patrol' });
    expect(c.d.veh.livery).toBe('patrol');
    expect(c.d.pstate).toBe('hq');
    expect(c.d.veh.seg).toBe(hq.loop);
    expect(c.seat.offered).toBeNull();
    const desks = welcomeDesks(welcome);
    expect(desks[desks.length - 1]).toMatchObject({ role: 'officer', duty: 'patrol', blockers: [] });
    expect(c.send({ k: 'duty', on: false })).toBeNull();
    expect(c.d.veh.livery).toBe('truck');
    expect(roles(a)).toEqual([{ key: 'a1', tick: expect.any(Number), role: 'trucker', vehicle: null }]);
  });

  it.each([[false], [true]])('speeding past a camera (#65): a trucker is fined once and drives on, an officer on duty is left alone (on duty: %s)', (onDuty) => {
    const w = world();
    const { a, c, net } = w;
    toDesk(w, 'southbound');
    expect(c.send(onDuty ? { k: 'duty', on: true, fleet: 'patrol' } : { k: 'leaveHQ' })).toBeNull();
    leave(w);
    const cam = net.cameras.find((k) => k.seg.kind === 'motorway' && k.s > 800)!;
    const d = c.d, p = d.veh;
    p.seg = cam.seg; p.s = cam.s - 500; p.lane = 0; p.lat = cam.seg.laneLat(0); p.pend = null; p.resetTrail();
    d.computeRoute(false);
    const money = d.st.money, fines = d.st.fines, warned = d.st.warned;
    let pulled = false;
    run(a, 4, () => { if (d.pstate === 'drive') { d.st.braking = false; d.st.speedSet = 5; p.v = 700; } pulled ||= d.pstate === 'pulled'; });
    expect(pulled).toBe(false);
    expect(d.st).toMatchObject(onDuty ? { fines, money, warned } : { fines: fines + 100, money: money - 100, warned });
  }, 60_000);
});

describe('kept by the world (#49): the shift commits with its seat and survives a restart', () => {
  /** the world as a restart leaves it: a new authority given `a`'s checkpoint, then `key` joining again */
  function restarted(a: Authority, key = 'a1') {
    const b = new Authority({ seed: 11, roadworks: false });
    b.restore(JSON.parse(JSON.stringify(a.checkpoint())));
    // the careers would say trucker with no shift: a kept seat comes back as it was kept, not from the profile
    const welcome = b.connect(key, { name: 'ada', station: 'kestrel' });
    const c = new Client(b, key);
    c.seat.ready = true;
    const net = b.sim.net;
    return { a: b, c, net, link: net.roads.find((r) => r.name === 'Kestrel Link')!, hq: net.facility('hq:kestrel') as PoliceHQ, welcome };
  }

  it('hands over each change as an outcome with the seat on duty and the truck parked with a part-full tank', () => {
    const w = world();
    const { a, c } = w;
    toDesk(w, 'southbound');
    c.d.st.fuel = 0.43;
    a.drainOutcomes();
    expect(c.send({ k: 'duty', on: true, fleet: 'patrol' })).toBeNull();
    const [o, ...rest] = a.drainOutcomes();
    expect(rest).toEqual([]);
    expect(o).toMatchObject({ t: 'role', key: 'a1', role: 'officer', vehicle: 'patrol', eventId: expect.stringMatching(/^role:a1:\d+:\d+$/) });
    expect(o.seat!.duty).toEqual({ vehicle: 'patrol', truckFuel: expect.closeTo(0.43, 6) });
    expect(o.seat!.st.fuel).toBe(1);
  });

  it('restarts mid-shift in the patrol car with the parked tank, and again at the desk, where ending the shift gives the same tank back', () => {
    const w = world();
    toDesk(w, 'southbound');
    w.c.d.st.fuel = 0.43;
    expect(w.c.send({ k: 'duty', on: true, fleet: 'patrol' })).toBeNull();
    leave(w);
    run(w.a, 5, () => w.c.drive());
    // a restart on the road
    const r1 = restarted(w.a);
    expect(r1.c.d.duty).toEqual({ vehicle: 'patrol', truckFuel: expect.closeTo(0.43, 6) });
    expect(r1.c.d.veh.livery).toBe('patrol');
    expect(r1.c.d.st.fuel).toBe(1);
    expect(r1.c.d.pstate).toBe('drive');
    // back to the desk, and a restart there
    const desk = toDesk(r1, 'northbound');
    expect(desk).toMatchObject({ role: 'officer', duty: 'patrol' });
    const r2 = restarted(r1.a);
    expect(r2.c.d.pstate).toBe('hq');
    expect(r2.c.d.veh.seg).toBe(r2.hq.loop);
    expect(r2.c.d.veh.livery).toBe('patrol');
    const desks = welcomeDesks(r2.welcome);
    expect(desks[desks.length - 1]).toMatchObject({ role: 'officer', duty: 'patrol', blockers: [] });
    expect(r2.c.send({ k: 'duty', on: false })).toBeNull();
    expect(r2.c.d.veh.livery).toBe('truck');
    expect(r2.c.d.st.fuel).toBeCloseTo(0.43, 4);
    expect(roles(r2.a)).toEqual([{ key: 'a1', tick: expect.any(Number), role: 'trucker', vehicle: null }]);
  }, 60_000);

  it('reads a seat kept before #60 (no duty field) as off duty, in the truck', () => {
    const w = world();
    const cp = JSON.parse(JSON.stringify(w.a.checkpoint()));
    for (const ss of cp.seats) { delete ss.duty; delete ss.hqDone; }
    const b = new Authority({ seed: 11, roadworks: false });
    b.restore(cp);
    b.connect('a1', { name: 'ada', station: 'kestrel' });
    expect(b.seat('a1')!.driver.duty).toBeNull();
    expect(b.seat('a1')!.driver.veh.livery).toBe('truck');
  });
});
