import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('phaser', async () => (await import('./test-phaser')).phaserStub);

import { G, UP, CLASSES, type Job } from './state';
import { headlessWorld, placeRig } from './test-world';

/** where on M1 the handling runs start: a clear stretch with no slip lane beside it for the next 800 m */
const START = 6400;
/** the rig on a long straight stretch of M1, driving, with no traffic about; the controls set before are kept */
function handlingScene() {
  const { braking, speedSet } = G;
  const { scene, net } = headlessWorld('terra');
  const seg = net.roads.find((r) => r.name === 'M1')!.f[1];
  placeRig(scene, seg, START, 215, 0);
  G.braking = braking; G.speedSet = speedSet;
  return scene;
}

const job = (stage: Job['stage'], cls = 3) => ({ cls, stage }) as Job;
afterEach(() => { G.job = null; G.braking = false; G.speedSet = 0; UP.cab = 0; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function simulatedRig(cls: number, speed: number) {
  const scene = handlingScene(), p = scene.player;
  p.s = START; p.v = speed; p.resetTrail();
  G.job = cls < 0 ? null : job('deliver', cls);
  scene.driver.refreshRig();
  return scene;
}

describe('real traffic handling integration', () => {
  it('makes empty, light and heavy rigs pull away progressively more slowly', () => {
    G.speedSet = 5; G.braking = false;
    const results = [-1, 0, 3].map((cls) => {
      const scene = simulatedRig(cls, 0);
      for (let i = 0; i < 100; i++) scene.traffic.update(0.02);
      return { speed: scene.player.v, distance: scene.player.s - START };
    });
    for (let i = 1; i < results.length; i++) {
      expect(results[i].speed).toBeLessThan(results[i - 1].speed);
      expect(results[i].distance).toBeLessThan(results[i - 1].distance);
    }
  });

  it.each(['manual', 'cruise'] as const)('takes longer and travels further to slow at equal initial speed under %s braking', (mode) => {
    G.speedSet = mode === 'manual' ? 5 : 0; G.braking = mode === 'manual';
    const results = [-1, 0, 3].map((cls) => {
      const scene = simulatedRig(cls, 215);
      let steps = 0;
      while (scene.player.v > 0 && steps < 2000) { scene.traffic.update(0.02); steps++; }
      expect(scene.player.v).toBe(0);
      return { seconds: steps * 0.02, distance: scene.player.s - START };
    });
    for (let i = 1; i < results.length; i++) {
      expect(results[i].seconds).toBeGreaterThan(results[i - 1].seconds);
      expect(results[i].distance).toBeGreaterThan(results[i - 1].distance);
    }
  });

  it.each(['docking', 'following'] as const)('applies the load-scaled service cap to automatic %s stops', (mode) => {
    G.speedSet = 5; G.braking = false;
    const braking = [-1, 0, 3].map((cls) => {
      const scene = simulatedRig(cls, 215), p = scene.player;
      if (mode === 'docking') { scene.pstate = 'docking'; scene.dockS.set(p.seg, p.s + 120); }
      else {
        const blocker = scene.traffic.add('van', p.seg, p.s + 154, p.lane, 0);
        blocker.state = 'held';
      }
      scene.traffic.update(0.02);
      expect(p.acc).toBeLessThan(0);
      expect(p.acc).toBeGreaterThanOrEqual(-p.maxBrake);
      return p.acc;
    });
    expect(braking[0]).toBeLessThan(braking[1]);
    expect(braking[1]).toBeLessThan(braking[2]);
  });
});

describe('world load lifecycle', () => {
  it('uses load-scaled manual and signal stops but retains crash emergency braking', () => {
    const scene = handlingScene(), p = scene.player;
    G.braking = true;
    const brakes: number[][] = [];
    for (const cls of [-1, 0, 3]) {
      G.job = cls < 0 ? null : job('deliver', cls);
      scene.driver.refreshRig();
      p.seg.stops = [];
      const manual = scene.brakeMin(p)!;
      p.seg.stops = [{ s: p.s + 300, group: 0, sig: { state: () => 'R' } } as any];
      const signal = scene.brakeMin(p)!;
      p.seg.stops[0].s = p.s + 1;
      const lateSignal = scene.brakeMin(p)!;
      expect(lateSignal).toBeGreaterThanOrEqual(-p.maxBrake);
      brakes.push([manual, signal]);
    }
    for (const channel of [0, 1]) {
      expect(brakes[0][channel]).toBeLessThan(brakes[1][channel]);
      expect(brakes[1][channel]).toBeLessThan(brakes[2][channel]);
    }
    G.braking = false;
    expect(scene.brakeMin(p)).toBeNull();
    p.state = 'crashed';
    expect(scene.brakeMin(p)).toBe(-430);
    p.v = 0;
    expect(scene.brakeMin(p)).toBeNull();
  });
  it('immediately reapplies non-compounding handling on pickup, loading, upgrades and unloading', () => {
    const scene = handlingScene(), p = scene.player;
    G.job = job('pickup');
    scene.driver.refreshRig();
    const empty = { aMax: p.aMax, bComf: p.bComf, maxBrake: p.maxBrake };
    expect(empty).toEqual({ aMax: 90, bComf: 150, maxBrake: 380 });
    expect(p.trailers).toEqual([]);
    G.job.stage = 'deliver';
    scene.driver.refreshRig();
    expect(p.trailers).toEqual(CLASSES[3].trailers);
    expect(p.aMax).toBeLessThan(empty.aMax);
    expect(p.bComf).toBeLessThan(empty.bComf);
    expect(p.maxBrake).toBeLessThan(empty.maxBrake);
    const loadedAcceleration = p.aMax;
    scene.driver.refreshRig();
    expect(p.aMax).toBe(loadedAcceleration);
    UP.cab = 3;
    scene.applyUpgrades();
    expect(p.aMax).toBeCloseTo(loadedAcceleration * 1.8);
    scene.applyUpgrades();
    expect(p.aMax).toBeCloseTo(loadedAcceleration * 1.8);
    G.job = null;
    scene.driver.refreshRig();
    expect(p.trailers).toEqual([]);
    expect(p.aMax).toBe(90 * 1.8);
    expect(p.bComf).toBe(150);
    expect(p.maxBrake).toBe(380);
  });
});

describe('changing lane at a closure', () => {
  /** the two outermost lanes of the carriageway coned off just ahead of the rig */
  function closedScene() {
    const scene = simulatedRig(-1, 0);
    const p = scene.player, seg = p.seg, n = seg.lanes;
    for (const lane of [n - 2, n - 1]) seg.blocks.push({ lane, s0: START + 12, s1: START + 1000, inc: null, warn: 2200 });
    G.mode = 'drive';
    return { scene, p, seg, n };
  }
  it('takes the player out of the far lane of a two-lane closure, one lane at a time', () => {
    const { scene, p, seg, n } = closedScene();
    p.lane = n - 1; p.lat = seg.laneLat(n - 1);
    scene.laneChange(-1);
    expect(p.pend).toBe(n - 2);
  });
  it('shows closed lanes on the sat-nav without a job as well', () => {
    const { scene, n } = closedScene();
    expect((scene.driver as any).computeNav().lanes).toEqual(Array.from({ length: n }, (_, i) => i < n - 2));
  });
  it('still refuses a move further into the closure', () => {
    const { scene, p, seg, n } = closedScene();
    p.lane = n - 2; p.lat = seg.laneLat(n - 2);
    scene.laneChange(1);
    expect(p.pend).toBeNull();
    p.lane = n - 3; p.lat = seg.laneLat(n - 3);
    scene.laneChange(1);
    expect(p.pend).toBeNull();
  });
});
