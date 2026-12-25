/**
 * Route policies in the Driver (#55): a policy chosen on the sector map steers the in-cab route (the gate a rig leaves
 * by, the route it follows, a missed turn, a pass-through and a waypoint) over the real road topology, and ends with the
 * contract's next stop. With nothing chosen the sat-nav routes exactly as before.
 */
import { describe, expect, it } from 'vitest';
import { Sim, STEP, newDriverState, bot, type Driver, type Goal, type Route, type RoutePolicy, type Seg } from './index';

const sig = (r: Route | { id: number }[] | null) => !r ? '' : Array.isArray(r) ? r.map((t) => t.id).join(',') : r.trans.map((t) => t.id).join(',');
/** a fresh career ready to pick a contract at the board */
function career() { const st = newDriverState(); st.fuel = 1; st.deliveries = 1; st.mode = 'board'; return st; }

/** an empty world (no AI traffic, incidents or roadworks) with one driver at `from` who has accepted a contract to `to` */
function contract(from: string, to: string, seed = 11) {
  const sim = new Sim({ seed, roadworks: false });
  const net = sim.net, d = sim.addDriver('d1', career(), net.byId[from]);
  // the board shuffles its destinations; put the wanted one first for this board only
  const rng = sim.rng as unknown as { shuffle: <T>(a: readonly T[]) => T[] }, shuffle = rng.shuffle;
  rng.shuffle = <T,>(a: readonly T[]) => [...a].sort((x, y) => Number((y as { id: string }).id === to) - Number((x as { id: string }).id === to));
  const job = d.makeJobs(net.byId[from])[0];
  rng.shuffle = shuffle;
  job.cls = 0; job.locked = false;
  expect(job.id).toBe(`${from}-${to}`);
  d.acceptJob(job);
  return { sim, net, d, job, p: d.veh };
}

/** put the rig on `seg` at `s`, stopped in `lane`, as if it had driven there */
function place(d: Driver, seg: Seg, s: number, lane: number) {
  const p = d.veh;
  p.seg = seg; p.s = s; p.lane = lane; p.lat = seg.laneLat(lane); p.v = 0; p.pend = null; p.sig = 0;
  p.prevSeg = seg; p.prevS = s; p.enterS = s; p.resetTrail();
}

/** the policy's route from where the rig is (both carriageways of a gate when it is waiting at one) */
function expected(d: Driver, policy: RoutePolicy | null, goals: Goal[] = d.goals()) {
  const p = d.veh;
  return policy ? d.net.routeBy(policy, p.seg, p.s, goals) : d.net.route(p.seg, p.s, goals, 0, true);
}

/** step the world for `seconds`, driving at the posted limit, running `each` first every step */
function drive(d: Driver, seconds: number, each?: () => void) {
  for (let t = 0; t < seconds; t += STEP) {
    each?.();
    d.st.braking = false;
    const p = d.veh, ahead = d.net.place(p.seg, p.s + 450);
    d.st.speedSet = Math.min(p.seg.limitAt(p.s), ahead.seg.limitAt(ahead.s));
    d.sim.step(STEP);
    d.drain(); d.sim.events.length = 0;
  }
}

describe('route policies in the cab', () => {
  it('leaves the default routing as it was, and tells the comparison which policy is followed', () => {
    const { d, p, net } = contract('harbor', 'glacier');
    expect(d.routePolicy).toBeNull();
    expect(p.seg.road).toBe('Polar Express');
    expect(sig(p.route)).toBe(sig(net.route(p.seg, p.s, d.goals(), 0, true)));
    const plans = d.routePlans()!;
    expect(plans.policy).toBeNull();
    expect(plans.deadline).toBe(d.st.job!.target);
    expect(plans.options.map((o) => o.option.name)).toEqual(['Polar Express', 'Via Kestrel Station']);
    expect(plans.options.map((o) => o.policies)).toEqual([['fastest', 'congestion', 'safest'], ['shortest']]);
    // the legal arrival, from the gate, with pulling away: the same clock as the two-way comparison
    const cmp = d.routeComparison()!;
    expect(plans.options[0].eta).toBeCloseTo(cmp.options[0].eta, 6);
    expect(plans.options[1].eta).toBeGreaterThan(plans.options[0].eta);
    expect(plans.options[1].distance).toBeLessThan(plans.options[0].distance);
  });

  it('changes the gate and the route when the chosen policy drives another way, and goes back when cleared', () => {
    const { d, p, net } = contract('harbor', 'glacier');
    expect(d.setRoutePolicy('shortest')).toBe(true);
    expect(d.routePolicy).toBe('shortest');
    // the rig is moved to the Harbor Run gate and the sat-nav leads it round by Kestrel Station
    expect(p.seg.road).toBe('Harbor Run');
    expect(sig(p.route)).toBe(sig(expected(d, 'shortest')));
    expect(p.route.some((t) => t.kind === 'dock')).toBe(true);
    expect(d.routePlans()!.policy).toBe('shortest');
    // a policy whose route is the fastest one keeps the fastest gate
    expect(d.setRoutePolicy('safest')).toBe(true);
    expect(p.seg.road).toBe('Polar Express');
    expect(sig(p.route)).toBe(sig(expected(d, 'safest')));
    // an unknown policy is refused and changes nothing; the same policy again is a no-op
    expect(d.setRoutePolicy('quickest' as RoutePolicy)).toBe(false);
    expect(d.routePolicy).toBe('safest');
    expect(d.setRoutePolicy('safest')).toBe(true);
    // back to the default
    expect(d.setRoutePolicy(null)).toBe(true);
    expect(d.routePolicy).toBeNull();
    expect(p.seg.road).toBe('Polar Express');
    expect(sig(p.route)).toBe(sig(net.route(p.seg, p.s, d.goals(), 0, true)));
  });

  it('keeps the policy on the five-second refresh and lets the two-way comparison and the policy replace each other', () => {
    const { d, p } = contract('harbor', 'glacier');
    d.setRoutePolicy('shortest');
    drive(d, 12);
    expect(p.seg.road).toBe('Harbor Run'); expect(p.s).toBeGreaterThan(1000);
    expect(d.routePolicy).toBe('shortest');
    expect(sig(p.route)).toBe(sig(expected(d, 'shortest')));
    // the legacy two-way pick is kept as it was, and the last choice wins
    d.pickRoute(1);
    expect(d.routeChoice?.name).toContain('Kestrel Station');
    expect(d.routePolicy).toBeNull();
    d.setRoutePolicy('fastest');
    expect(d.routeChoice).toBeNull();
    expect(d.routePolicy).toBe('fastest');
    expect(sig(p.route)).toBe(sig(expected(d, 'fastest')));
  });

  it('survives a missed turn: the sat-nav replans by the same policy from the road the rig is actually on', () => {
    // bound for Harbor Prime on the M1, every route leaves at the Kestrel junction; the rig stays in the far lane and
    // misses it, and from there the shortest way on is not the default one
    const { d, p, net } = contract('terra', 'harbor');
    const goals = d.goals();
    const m1 = net.segs.find((s) => s.road === 'M1' && s.outs.some((t) => t.type === 'exit' && t.kind === 'jct' && t.label === 'Kestrel Station'
      && net.routeBy('shortest', s, t.fromS - 900, goals)?.trans[0] === t && sig(net.routeBy('shortest', s, t.fromS + 200, goals)) !== sig(net.route(s, t.fromS + 200, goals, 0, true))))!;
    const exit = m1.outs.find((t) => t.type === 'exit' && t.label === 'Kestrel Station')!;
    place(d, m1, exit.fromS - 900, 0);
    d.setRoutePolicy('shortest');
    expect(p.route[0]).toBe(exit);
    expect(sig(p.route)).toBe(sig(expected(d, null)));
    drive(d, 14, () => { if (p.seg === m1 && p.lane !== 0 && p.pend === null) d.laneChange(-1); });
    expect(p.seg).toBe(m1); expect(p.s).toBeGreaterThan(exit.fromS + 200);
    // replanned from here, still the shortest way, which is not the default route from here
    expect(d.routePolicy).toBe('shortest');
    expect(p.route[0]).not.toBe(exit);
    expect(sig(p.route)).toBe(sig(expected(d, 'shortest')));
    expect(sig(p.route)).not.toBe(sig(expected(d, null)));
    expect(p.goal).not.toBeNull();
    // and the rig drives on along it
    drive(d, 45);
    expect(p.seg).not.toBe(m1);
    expect(p.v).toBeGreaterThan(100);
    expect(d.routePolicy).toBe('shortest');
    expect(sig(p.route)).toBe(sig(expected(d, 'shortest')));
  }, 30000);

  it('keeps the policy through a missed turn-back and a pass-through: the rig leaves the station by the shortest way', () => {
    // bound for Jove Gasport, heading down Harbor Run towards Harbor Prime: the shortest route turns back at the Kestrel slip
    const { d, p, net } = contract('terra', 'jove');
    const run = net.segs.find((s) => s.road === 'Harbor Run' && net.routeBy('shortest', s, 3800, d.goals())?.trans[0]?.kind === 'uturn')!;
    place(d, run, 3800, 0);
    d.setRoutePolicy('shortest');
    const back = p.route[0];
    expect(back.type).toBe('exit'); expect(back.kind).toBe('uturn');
    const stops: string[] = [];
    drive(d, 60, () => { if (d.station && !stops.includes(d.station.id)) stops.push(d.station.id); });
    // it drove into Harbor Prime, waited for clearance and was sent on
    expect(p.seg).not.toBe(run);
    expect(p.seg.road).toBe('Harbor Run');
    expect(p.s).toBeGreaterThan(1000);
    expect(d.routePolicy).toBe('shortest');
    expect(sig(p.route)).toBe(sig(expected(d, 'shortest')));
    expect(sig(p.route)).not.toBe(sig(expected(d, null)));
  }, 30000);

  it('plans both legs of a waypoint by the policy, and keeps it when the waypoint is cleared', () => {
    const { d, p, net } = contract('jove', 'ember');
    expect(d.setRoutePolicy('safest')).toBe(true);
    const gate = p.seg;
    // a waypoint on the M1, which the fastest route drives, placed where the way on from it differs by policy
    const fast = net.routeBy('fastest', net.byId.jove.dep[0], 150, d.goals())!;
    const spots = net.routeStretches(fast, net.byId.jove.dep[0], 150).filter((x) => x.seg.road === 'M1')
      .flatMap((x) => { const out: Goal[] = []; for (let s = x.s0 + 500; s < x.s1 - 500; s += 500) out.push({ seg: x.seg, s }); return out; });
    const spot = spots.find((g) => { const w = net.waypointGoals(g.seg.path.at(g.s).x, g.seg.path.at(g.s).y); return sig(net.routeViaBy('safest', p.seg, p.s, w, d.goals())) !== sig(net.routeVia(p.seg, p.s, w, d.goals(), 0, true)); })!;
    expect(spot).toBeDefined();
    const q = spot.seg.path.at(spot.s);
    expect(d.setWaypoint(q.x, q.y)).toBe(true);
    expect(d.routePolicy).toBe('safest');
    const via = net.routeViaBy('safest', p.seg, p.s, d.waypoint!.via, d.goals(), 0)!;
    expect(sig(p.route)).toBe(sig(via));
    expect(sig(p.route)).not.toBe(sig(net.routeVia(p.seg, p.s, d.waypoint!.via, d.goals(), 0, true)));
    // the gate it left by is the cheapest for the policy through the waypoint
    const costs = net.byId.jove.dep.map((seg) => net.routeViaBy('safest', seg, 150, d.waypoint!.via, d.goals())?.cost ?? Infinity);
    expect(costs.indexOf(Math.min(...costs))).toBe(net.byId.jove.dep.indexOf(p.seg));
    d.clearWaypoint();
    expect(d.routePolicy).toBe('safest');
    expect(p.seg).toBe(gate);
    expect(sig(p.route)).toBe(sig(expected(d, 'safest')));
  });

  it('follows the policy through a pass-through to delivery, then ends with the contract', () => {
    const { sim, d, p } = contract('harbor', 'glacier');
    d.setRoutePolicy('shortest');
    const b = bot('glacier'), roads: string[] = [];
    for (let t = 0; t < 400 && d.st.job; t += STEP) {
      b(d, 0); sim.step(STEP); d.drain(); sim.events.length = 0;
      if (p.seg.kind === 'motorway' && roads[roads.length - 1] !== p.seg.road) roads.push(p.seg.road);
      if (d.st.job) expect(d.routePolicy).toBe('shortest');
    }
    expect(d.st.job).toBeNull();
    expect(roads).toEqual(['Harbor Run', 'Frost Line']);
    expect(d.station?.id).toBe('glacier');
    expect(d.routePolicy).toBeNull();
    expect(d.routeChoice).toBeNull();
  }, 30000);

  it('compares routes from the exit lane the rig is in, as the sat-nav plans them (#86 review)', () => {
    const { d, net, p } = contract('kestrel', 'vesta');
    // M1 East, 30 units before the Vesta ramp: from the exit lane the ramp is still takeable, from the main lanes it is not
    const seg = net.segs.find((g) => g.name === 'M1 East' && g.outs.some((t) => t.type === 'exit' && t.to.name === 'M1 ramp Vesta Colony'))!;
    const ramp = seg.outs.find((t) => t.to.name === 'M1 ramp Vesta Colony')!;
    const goals = d.goals(), s = ramp.fromS - 30;
    const fromExitLane = net.routeBy('fastest', seg, s, goals, ramp.side)!, fromMainLanes = net.routeBy('fastest', seg, s, goals, 0)!;
    expect(fromExitLane.trans[0]).toBe(ramp);
    expect(sig(fromMainLanes)).not.toBe(sig(fromExitLane));
    const timeOf = (r: Route) => net.routeTime(r, seg, s).time;
    for (const [lane, want] of [[seg.lanes, fromExitLane], [seg.lanes - 1, fromMainLanes]] as const) {
      place(d, seg, s, lane);
      expect(d.setRoutePolicy('fastest')).toBe(true);
      expect(sig(p.route)).toBe(sig(want));
      const fastest = d.routePlans()!.options.find((o) => o.policies.includes('fastest'))!;
      expect(fastest.time).toBeCloseTo(timeOf(want), 6);
      d.setRoutePolicy(null);
    }
  });
});
