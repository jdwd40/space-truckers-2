/**
 * Route policies over the wire (#55): a client follows a policy by its public id, the authority applies it to that
 * driver alone and tells only that driver which policy it follows; anything else on the wire is refused.
 */
import { describe, expect, it } from 'vitest';
import { Authority } from './authority';
import { LocalNet } from './link';
import { parseClientMessage, type Action, type Snap } from './protocol';
import { ROUTE_POLICIES } from '../network';

const sig = (r: { id: number }[]) => r.map((t) => t.id).join(',');
const frame = (a: unknown) => JSON.stringify({ t: 'in', seq: 1, tick: 0, a });

/** the authority's next snapshot for `key`, as it would go out */
function snapFor(authority: Authority, key: string): Snap {
  authority.seat(key)!.ready = true;
  return authority.outbox(key, true).find((m): m is Snap => m.t === 'snap')!;
}

describe('route policies on the wire', () => {
  it('accepts every public policy id and refuses anything else: unknown names, numbers, indexes and extra fields', () => {
    for (const p of ROUTE_POLICIES) expect(parseClientMessage(frame({ k: 'policy', p }))).toEqual({ ok: true, msg: { t: 'in', seq: 1, tick: 0, a: { k: 'policy', p } } });
    expect(parseClientMessage(frame({ k: 'unpolicy' }))).toEqual({ ok: true, msg: { t: 'in', seq: 1, tick: 0, a: { k: 'unpolicy' } } });
    const bad = [{ k: 'policy', p: 'quickest' }, { k: 'policy', p: 'Fastest' }, { k: 'policy', p: 1 }, { k: 'policy', p: null }, { k: 'policy' }, { k: 'policy', i: 0 }, { k: 'policy', p: 'safest', i: 1 }, { k: 'unpolicy', p: 'safest' }];
    for (const a of bad) {
      const r = parseClientMessage(frame(a));
      expect(r.ok, JSON.stringify(a)).toBe(false);
      if (!r.ok) expect(r.code).toBe('bad-request');
    }
    const named = parseClientMessage(frame({ k: 'policy', p: 'safest', driver: 'bo' }));
    expect(named.ok).toBe(false);
    if (!named.ok) expect(named.code).toBe('forbidden-field');
  });

  it('applies a policy to the driver who sent it, reflects it in their own state only, and clears it on request', () => {
    const authority = new Authority({ seed: 11 });
    const net = new LocalNet(authority);
    const a = net.connect('acct-1', 'ada', { rttMs: 100, station: 'harbor' });
    const b = net.connect('acct-2', 'bo', { rttMs: 100, station: 'harbor' });
    net.run(0.5);
    // no contract yet: refused, nothing changes
    a.control({ k: 'policy', p: 'shortest' });
    net.run(0.5);
    expect(a.stats.refused).toBe(1);
    const seat = authority.seat('acct-1')!, d = seat.driver;
    expect(d.routePolicy).toBeNull();
    const job = seat.offered!.find((j) => !j.locked && j.to === 'glacier')!;
    a.control({ k: 'accept', job: job.id });
    net.run(0.5);
    expect(d.st.job?.id).toBe('harbor-glacier');
    expect(d.veh.seg.road).toBe('Polar Express');
    expect(a.driver.routePolicy).toBeNull();
    // the policy moves the rig to the Harbor Run gate and the route round by Kestrel Station, on the authority and the client
    a.control({ k: 'policy', p: 'shortest' });
    net.run(0.5);
    expect(a.stats.refused).toBe(1);
    expect(d.routePolicy).toBe('shortest');
    expect(d.veh.seg.road).toBe('Harbor Run');
    expect(sig(d.veh.route)).toBe(sig(authority.sim.net.routeBy('shortest', d.veh.seg, d.veh.s, d.goals())!.trans));
    expect(a.driver.routePolicy).toBe('shortest');
    expect(sig(a.driver.veh.route)).toBe(sig(d.veh.route));
    expect(a.driver.veh.seg.road).toBe('Harbor Run');
    // only the driver's own record carries it: the other driver sees a rig, not a policy
    const mine = snapFor(authority, 'acct-1'), theirs = snapFor(authority, 'acct-2');
    expect(mine.me.policy).toBe('shortest');
    expect(theirs.me.policy).toBeNull();
    expect(theirs.rigs.map((r) => r.id)).toContain(d.veh.id);
    for (const r of theirs.rigs) expect(r).not.toHaveProperty('policy');
    expect(b.driver.routePolicy).toBeNull();
    // back to the default routing; a second clear has nothing to clear
    a.control({ k: 'unpolicy' });
    net.run(0.5);
    expect(d.routePolicy).toBeNull();
    expect(d.veh.seg.road).toBe('Polar Express');
    expect(a.driver.routePolicy).toBeNull();
    expect(a.stats.refused).toBe(1);
    a.control({ k: 'unpolicy' });
    net.run(0.5);
    expect(a.stats.refused).toBe(2);
    // an invalid id never reaches the driver
    const r = authority.receive('acct-1', JSON.stringify({ t: 'in', seq: 999, tick: authority.tick, a: { k: 'policy', p: 'quickest' } as unknown as Action }));
    expect(r.ok).toBe(false);
    expect(d.routePolicy).toBeNull();
  });
});
