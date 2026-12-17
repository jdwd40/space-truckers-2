import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('phaser', async () => (await import('./test-phaser')).phaserStub);
import type { PlayerCtl } from './traffic';
import { G } from './state';
import { headlessWorld, placeRig } from './test-world';

function worldOnM1() {
  const { scene, net } = headlessWorld('terra');
  const seg = net.roads.find((r) => r.name === 'M1')!.f[1];
  const exit = seg.outs.find((t) => t.label === 'Meridian Bypass')!;
  G.job = { from: 'terra', to: 'jove', stage: 'deliver', cls: 0 } as any;
  placeRig(scene, seg, exit.fromS - 1200, 150);
  return { scene, net, seg, exit };
}
afterEach(() => { G.job = null; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('live navigation integration', () => {
  it('routes the actual player around a closure and communicates the bypass in guidance', () => {
    const { scene, seg, exit } = worldOnM1();
    const mid = seg.path.nearest(0, 0).s;
    seg.blocks = Array.from({ length: seg.lanes }, (_, lane) => ({ lane, s0: mid - 600, s1: mid + 600, inc: null }));
    scene.computeRoute(false);
    expect(scene.player.route).toContain(exit);
    expect(scene.driver.routeDiverted).toBe(true);
    vi.spyOn(scene.inc, 'hazardAhead').mockReturnValue(null);
    expect((scene.driver as any).computeNav().sub).toContain('Diversion');
  });

  it('rechecks on a bounded interval and restores normal routing after the jam clears', () => {
    const { scene, net, seg, exit } = worldOnM1();
    const route = vi.spyOn(net, 'route');
    const mid = seg.path.nearest(0, 0).s;
    seg.blocks = Array.from({ length: seg.lanes }, (_, lane) => ({ lane, s0: mid - 600, s1: mid + 600, inc: null }));
    (scene.driver as any).refreshNavigation(0.02);
    expect(scene.player.route).toContain(exit);
    const first = route.mock.calls.length;
    for (let i = 0; i < 100; i++) (scene.driver as any).refreshNavigation(0.02);
    expect(route.mock.calls.length).toBe(first);
    // Move back from the imminent exit so the driver is not committed to a signposted slip lane.
    scene.player.s = exit.fromS - 3000;
    seg.blocks = [];
    (scene.driver as any).refreshNavigation(5);
    expect(route.mock.calls.length).toBeGreaterThan(first);
    expect(scene.player.route).not.toContain(exit);
    expect(scene.driver.routeDiverted).toBe(false);
  });

  it('keeps an imminent indicated diversion stable instead of switching at the slip lane', () => {
    const { scene, seg, exit } = worldOnM1();
    const mid = seg.path.nearest(0, 0).s;
    seg.blocks = Array.from({ length: seg.lanes }, (_, lane) => ({ lane, s0: mid - 600, s1: mid + 600, inc: null }));
    scene.computeRoute(false);
    seg.blocks = [];
    (scene.driver as any).refreshNavigation(5);
    expect(scene.player.route).toContain(exit);
  });

  it('opts NPC routing into live traffic costs and spreads rechecks rather than searching every frame', () => {
    const { scene, net, seg, exit } = worldOnM1();
    const mid = seg.path.nearest(0, 0).s;
    seg.blocks = Array.from({ length: seg.lanes }, (_, lane) => ({ lane, s0: mid - 600, s1: mid + 600, inc: null }));
    const npc = scene.traffic.add('van', seg, exit.fromS - 2400, 0, 100);
    npc.dest = 'jove';
    scene.traffic.reroute(npc);
    expect(npc.route).toContain(exit);
    const route = vi.spyOn(scene.traffic, 'reroute');
    npc.routeRefresh = 0;
    scene.traffic.localT = 1e6;
    scene.traffic.spawnT.fill(1e6);
    scene.traffic.ctl = { desired: () => 150, extraGap: () => Infinity, obeySignal: () => false, brakeMin: () => null, onTrans() {}, onBlocked() {}, onRouteNeeded() {} } satisfies PlayerCtl;
    scene.traffic.update(0.02);
    expect(route).toHaveBeenCalledWith(npc);
    const first = route.mock.calls.length;
    for (let i = 0; i < 50; i++) scene.traffic.update(0.02);
    expect(route.mock.calls.length).toBe(first);
  });
});
