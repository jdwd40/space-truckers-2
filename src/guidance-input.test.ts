import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('phaser', async () => (await import('./test-phaser')).phaserStub);
import { G } from './state';
import { SPEEDS } from './speeds';
import { headlessWorld, placeRig } from './test-world';
import { edgePressTarget, satNavGuidance, InsteadCache, type SatNavInput } from './guidance';
import type { Seg, Trans } from './network';

afterEach(() => { G.job = null; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

/**
 * The sat-nav must only draw the exit lane as the way to go when the driver's own lane input would take that exit (#54
 * review): on M1 East the Kestrel Station slip comes just before Vesta Colony's.
 */
describe('guidance agrees with the lane input', () => {
  const world = () => {
    const { scene, net } = headlessWorld('terra');
    const trunk = net.roads.find((r) => r.name === 'M1')!.f[1];
    const exits = trunk.outs.filter((t) => t.type === 'exit' && t.kind === 'jct').sort((a, b) => a.fromS - b.fromS);
    const vesta = exits.find((t) => t.label === 'Vesta Colony')!, kestrel = exits.find((t) => t.label === 'Kestrel Station')!;
    return { scene, net, trunk, vesta, kestrel };
  };
  const input = (seg: Seg, s: number, lane: number, route: Trans[], speed = 280): SatNavInput => ({
    seg, s, lane, speed, bComf: 88.7, route, destination: 'Vesta Colony', open: () => true,
    exitSpeed: (t) => SPEEDS[t.to.limit], instead: () => 'new route via X',
  });

  it('predicts exactly which exit or lay-by lane a press from the edge lane takes, all along the trunk', () => {
    const { scene, trunk } = world();
    const edge = trunk.lanes - 1;
    let checked = 0;
    for (let s = 200; s < trunk.len - 200; s += 37) {
      placeRig(scene, trunk, s, 280, edge);
      scene.driver.armed = null;
      const want = edgePressTarget(trunk, s, 1);
      scene.driver.laneChange(1);
      const p = scene.player;
      // the input either steps into the zone now (pend past the edge) or arms the next one
      const got = scene.driver.armed ?? (p.pend === trunk.lanes ? trunk.auxAt(s + 40, 1) || trunk.auxAt(s, 1) : null);
      expect(got, `s=${s}`).toBe(want);
      p.pend = null; checked++;
    }
    expect(checked).toBeGreaterThan(200);
  });

  it('beside the Kestrel slip, heading for Vesta: "not this exit", no exit-lane arrow and a straight-on main arrow', () => {
    const { trunk, vesta, kestrel } = world();
    const edge = trunk.lanes - 1;
    for (const s of [kestrel.aux!.s0 - 150, kestrel.aux!.s0 + 50, kestrel.fromS - 100]) {
      expect(edgePressTarget(trunk, s, 1)).toBe(kestrel.aux);
      const g = satNavGuidance(input(trunk, s, edge, [vesta]))!;
      expect(g.sub, `s=${s}`).toContain('Not this exit (Kestrel Station)');
      expect(g.aux).toBe(0);
      expect(g.arrow).toBe(0);
      // further in, a right press is just a lane change: no wrong-exit warning, but still no exit-lane arrow
      const inner = satNavGuidance(input(trunk, s, edge - 3, [vesta]))!;
      expect(inner.sub).not.toContain('Not this');
      expect(inner.aux).toBe(0);
    }
    // once a press would take Vesta's own lane, the exit lane and the exit arrow show
    const at = vesta.aux!.s0 + 50;
    expect(edgePressTarget(trunk, at, 1)).toBe(vesta.aux);
    const go = satNavGuidance(input(trunk, at, edge, [vesta]))!;
    expect(go.aux).toBe(1);
    expect(go.arrow).toBe(45);
    expect(go.sub).not.toContain('Not this');
  });

  it('points straight on when the exit is too late or blocked', () => {
    const { trunk, vesta } = world();
    const late = satNavGuidance(input(trunk, vesta.fromS - 500, 0, [vesta]))!;
    expect(late.guidance.phase).toBe('late');
    expect(late.arrow).toBe(0);
    const blocked = satNavGuidance({ ...input(trunk, vesta.fromS - 6000, 2, [vesta]), open: (_s, l) => l !== trunk.lanes - 1 })!;
    expect(blocked.guidance.phase).toBe('blocked');
    expect(blocked.arrow).toBe(0);
  });
});

describe('the "new route via" text follows the live route', () => {
  it('recomputes when the goals change, after the refresh interval, and for another exit, but not every frame', () => {
    const { net } = headlessWorld('terra');
    const trunk = net.roads.find((r) => r.name === 'M1')!.f[1];
    const [a, b] = trunk.outs.filter((t) => t.type === 'exit');
    const cache = new InsteadCache(2000);
    let calls = 0, answer = 'via Terra Nova';
    const compute = () => { calls++; return answer; };
    expect(cache.get(a, 'jove', 0, compute)).toBe('via Terra Nova');
    expect(cache.get(a, 'jove', 500, compute)).toBe('via Terra Nova');
    expect(calls).toBe(1);
    // a closure on the first alternative: the router now says something else, picked up within the interval
    answer = 'via Kestrel Station';
    expect(cache.get(a, 'jove', 1999, compute)).toBe('via Terra Nova');
    expect(cache.get(a, 'jove', 2000, compute)).toBe('via Kestrel Station');
    // a new goal at the same exit, or another exit, recomputes at once
    answer = 'via Ore Road';
    expect(cache.get(a, 'vesta', 2100, compute)).toBe('via Ore Road');
    answer = 'via Gilt Road';
    expect(cache.get(b, 'vesta', 2200, compute)).toBe('via Gilt Road');
    expect(calls).toBe(4);
  });
});
