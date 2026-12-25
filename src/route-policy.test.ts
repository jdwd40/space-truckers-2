import { describe, expect, it } from 'vitest';
import { Network, ROUTE_POLICIES, type Goal, type Route, type Seg } from './network';

/** #55: route policies are an optional extension; the sat-nav's own route and the two-way comparison are unchanged. */
const net = new Network();
const goalsOf = (id: string) => net.stationGoals(net.byId[id]);
const startOf = (id: string): Goal[] => net.byId[id].dep.map((seg) => ({ seg, s: 150 }));
const sig = (r: Route | null) => r && r.trans.map((t) => t.id).join(',');

describe('route policies', () => {
  it('leaves the fastest route identical to route(), with and without congestion', () => {
    for (const from of net.stations) for (const to of net.stations) {
      if (from === to) continue;
      const seg = from.dep[0];
      expect(sig(net.routeBy('fastest', seg, 150, goalsOf(to.id)))).toBe(sig(net.route(seg, 150, goalsOf(to.id))));
      expect(sig(net.routeBy('congestion', seg, 150, goalsOf(to.id)))).toBe(sig(net.route(seg, 150, goalsOf(to.id), 0, true)));
    }
  });

  it('finds a route no longer than the fastest for shortest, and costs every option in legal time', () => {
    let differs = 0;
    for (const from of net.stations) for (const to of net.stations) {
      if (from === to) continue;
      const cmp = net.comparePolicies(startOf(from.id), goalsOf(to.id));
      expect(cmp.length).toBeGreaterThan(0);
      const fast = cmp.find((o) => o.policies.includes('fastest'))!, short = cmp.find((o) => o.policies.includes('shortest'))!;
      expect(short.distance).toBeLessThanOrEqual(fast.distance + 1e-6);
      expect(fast.time).toBeLessThanOrEqual(short.time + 1e-6);
      // every policy is answered exactly once, by the entry that drives that way
      expect(cmp.flatMap((o) => o.policies).sort()).toEqual([...ROUTE_POLICIES].sort());
      // the legal time includes the pass-through stops
      for (const o of cmp) expect(o.time).toBeGreaterThanOrEqual(o.passThroughTime);
      if (cmp.length > 1) differs++;
    }
    expect(differs).toBeGreaterThan(0);
  });

  it('merges policies that drive the same way and keeps distinct routes apart', () => {
    // on a clear network the congestion route is the fastest one
    const cmp = net.comparePolicies(startOf('terra'), goalsOf('jove'));
    const fast = cmp.find((o) => o.policies.includes('fastest'))!;
    expect(fast.policies).toContain('congestion');
    const keys = cmp.map((o) => `${o.option.start.seg.id}|${o.option.route.trans.map((t) => t.id).join(',')}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('steers the safest and congestion routes off a closed road, and the safest off it sooner', () => {
    const fresh = new Network();
    const from = fresh.byId.terra, to = fresh.stationGoals(fresh.byId.jove);
    const base = fresh.routeBy('fastest', from.dep[0], 150, to)!;
    // close every lane of the longest stretch of the fastest route
    const parts = fresh.routeStretches(base, from.dep[0], 150).filter((p) => p.seg.kind === 'motorway').sort((a, b) => (b.s1 - b.s0) - (a.s1 - a.s0));
    const hit = parts[0], mid = (hit.s0 + hit.s1) / 2;
    hit.seg.blocks = Array.from({ length: hit.seg.lanes }, (_, lane) => ({ lane, s0: mid - 500, s1: mid + 500, inc: null }));
    const on = (r: Route | null, seg: Seg) => !!r && fresh.routeStretches(r, from.dep[0], 150).some((p) => p.seg === seg && p.s0 < mid && p.s1 > mid);
    expect(on(fresh.routeBy('fastest', from.dep[0], 150, to), hit.seg)).toBe(true);
    expect(on(fresh.routeBy('congestion', from.dep[0], 150, to), hit.seg)).toBe(false);
    expect(on(fresh.routeBy('safest', from.dep[0], 150, to), hit.seg)).toBe(false);
    // a single closed lane: congestion may still drive it, the safest pays twice its penalty
    hit.seg.blocks = [{ lane: 0, s0: mid - 500, s1: mid + 500, inc: null }];
    const c = fresh.routeBy('congestion', from.dep[0], 150, to)!, s = fresh.routeBy('safest', from.dep[0], 150, to)!;
    expect(s.cost).toBeGreaterThanOrEqual(c.cost - 1e-6);
  });

  it('keeps compareRoutes as it was: the fastest and the best that avoids its main road', () => {
    const cmp = net.compareRoutes(startOf('terra'), goalsOf('jove'));
    expect(sig(cmp[0].route)).toBe(sig(net.routeBy('fastest', cmp[0].start.seg, cmp[0].start.s, goalsOf('jove'))));
    if (cmp[1]) expect(cmp[1].roads).not.toContain(cmp[0].mainRoad);
  });
});
