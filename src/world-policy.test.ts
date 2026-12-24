import { describe, expect, it, vi } from 'vitest';

vi.mock('phaser', () => ({
  default: { Events: { EventEmitter: class { emit() {} } }, Scene: class {} },
}));

import { WorldScene } from './world';
import type { RoutePolicy } from './network';

/** a bare scene with a driver that records its policy, and optionally a shared-world client that records controls */
function scene(shared: boolean) {
  const s = new WorldScene();
  const driver = { routePolicy: null as RoutePolicy | null, setRoutePolicy(p: RoutePolicy | null) { this.routePolicy = p; return true; }, drain: () => [] };
  const sent: unknown[] = [];
  const set = (k: string, v: unknown) => Object.defineProperty(s, k, { value: v, writable: true, configurable: true });
  set('driver', driver); set('sim', { events: [] }); set('mp', shared ? { control: (a: unknown) => sent.push(a) } : null);
  return { s, driver, sent };
}

describe('following a route policy from the sector map (#55)', () => {
  it('sets the policy on the driver in solo, and null goes back to the default', () => {
    const { s, driver, sent } = scene(false);
    s.followPolicy('shortest');
    expect(driver.routePolicy).toBe('shortest');
    expect(s.routePolicy).toBe('shortest');
    s.followPolicy(null);
    expect(s.routePolicy).toBeNull();
    expect(sent).toEqual([]);
  });

  it('asks the authority by policy id in a shared world and leaves the local driver to its mirror', () => {
    const { s, driver, sent } = scene(true);
    s.followPolicy('safest');
    s.followPolicy(null);
    expect(sent).toEqual([{ k: 'policy', p: 'safest' }, { k: 'unpolicy' }]);
    expect(driver.routePolicy).toBeNull();
  });
});
