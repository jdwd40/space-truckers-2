/**
 * Where the crews of a scene end up (#105): past another scene's wreck on the way, round a ship standing in their lane,
 * and as near as they can get when every lane is shut. Staged on empty roads; src/incidents.ts has the rules.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('phaser', () => ({ default: { Events: { EventEmitter: class { emit() {} } } } }));

import { Network } from './network';
import { Traffic, type PlayerCtl, type Veh } from './traffic';
import { Incidents, type Incident } from './incidents';

const ctl: PlayerCtl = {
  desired: () => 0, extraGap: () => Infinity, obeySignal: () => true,
  brakeMin: () => null, onTrans: () => {}, onBlocked: () => {}, onRouteNeeded: () => {},
};
afterEach(() => { vi.restoreAllMocks(); });

function road(name = 'Polar Express') {
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const net = new Network(), seg = net.roads.find((r) => r.name === name)!.f[0], tr = new Traffic(net, ctl);
  tr.spawnT.fill(Infinity); tr.localT = Infinity;
  const inc = new Incidents(net, tr, { playerCrashed() {}, playerReleased() {}, bump() {} });
  const p = seg.path.at(12000);
  tr.view = { x: p.x, y: p.y, r: 1500 };
  /** a ship that has broken down in `lane`, with its nose at `s` */
  const wreck = (s: number, lane: number): Incident => {
    const v = tr.add('van', seg, s, lane, 0);
    v.age = 8; v.alpha = 1; v.state = 'broken'; v.hazard = true;
    return (inc as unknown as { create(k: string, seg: unknown, cas: Veh[], own: boolean): Incident }).create('breakdown', seg, [v], false);
  };
  const standing = (s: number, lane: number) => { const p = tr.add('player', seg, s, lane, 0); tr.player = p; return p; };
  /** run until `scene` is cleared; when each crew got there, and how long it all took */
  const clear = (scene: Incident) => {
    let police = -1, tow = -1, t = 0;
    for (; t < 130 && scene.phase !== 'clear'; t += 0.05) {
      tr.update(0.05); inc.update(0.05, false);
      if (police < 0 && scene.policeHere) police = t;
      if (tow < 0 && scene.towHere) tow = t;
    }
    return { police, tow, t };
  };
  return { net, seg, tr, inc, wreck, standing, clear };
}
/** parked in front of its own casualties, in their lane */
const parked = (scene: Incident, r: Veh, ahead: number) => {
  expect(r.dead).toBe(false);
  expect(Math.abs(r.s - (scene.front + ahead))).toBeLessThan(40);
  expect(r.lane).toBe(scene.lanes[0]);
};

describe('crews on their way to a scene', () => {
  it('go round another scene that has shut the lane they set out in, and park at their own', () => {
    const w = road();
    // the crews for the far scene start behind the near one, in the lane its wreck stands in
    const far = w.wreck(14000, 1), near = w.wreck(11500, 0);
    near.repairDur = Infinity; // it is still there when they come by
    const done = w.clear(far);
    expect(done.police).toBeGreaterThan(0); expect(done.tow).toBeGreaterThan(0);
    parked(far, far.police!, 52); parked(far, far.tow!, 110);
    expect(done.t).toBeLessThan(75);
    // and the near scene has crews of its own, still at work
    expect(near.policeHere && near.towHere).toBe(true);
    expect(near.phase).toBe('repair');
  });

  it('go round a driver standing in the open lane beside the wreck', () => {
    const w = road();
    const p = w.standing(13700, 0), scene = w.wreck(14000, 1), done = w.clear(scene);
    expect(done.police).toBeGreaterThan(0); expect(done.tow).toBeGreaterThan(0);
    parked(scene, scene.police!, 52); parked(scene, scene.tow!, 110);
    expect(done.t).toBeLessThan(75);
    expect(p.v).toBe(0);
  });

  it('get a patrol unit out of the shut lane, and round a stopped driver, once it is on its approach', () => {
    for (const from of [0, 1]) {
      const w = road();
      w.standing(13700, 0);
      const unit = w.tr.add('police', w.seg, 11500, from, 300);
      w.inc.responders = { alert: (scene) => { w.inc.approach(scene, unit); return unit; }, crew: () => { throw new Error('no crew is wanted'); }, released: () => true };
      const scene = w.wreck(14000, 1), done = w.clear(scene);
      expect(scene.police).toBe(unit);
      expect(done.police).toBeGreaterThan(0); expect(done.police).toBeLessThan(25);
      parked(scene, unit, 52); parked(scene, scene.tow!, 110);
      expect(done.t).toBeLessThan(75);
    }
  });

  it('get a patrol unit off a merge lane before it ends', () => {
    let tried = 0;
    for (const name of ['Polar Express', 'M1', 'Ore Road']) {
      const w = road(name), z = w.seg.aux.find((x) => x.type === 'merge' && x.s0 + 3200 < w.seg.len);
      if (!z) continue;
      const unit = w.tr.add('police', w.seg, z.s0 + 30, z.side > 0 ? w.seg.lanes : -1, 200);
      w.inc.responders = { alert: (scene) => { w.inc.approach(scene, unit); return unit; }, crew: () => { throw new Error('no crew is wanted'); }, released: () => true };
      const scene = w.wreck(z.s0 + 2600, 1), done = w.clear(scene);
      expect(done.police, name).toBeGreaterThan(0); expect(done.police, name).toBeLessThan(25);
      parked(scene, unit, 52);
      tried++;
    }
    expect(tried).toBeGreaterThan(0);
  });

  it('work from behind the wrecks when every lane is shut', () => {
    const w = road(), scene = w.inc.pileUp(w.seg, 14000, [...Array(w.seg.lanes).keys()])!;
    const done = w.clear(scene);
    expect(done.police).toBeGreaterThan(0); expect(done.tow).toBeGreaterThan(0);
    for (const r of [scene.police!, scene.tow!]) { expect(r.s).toBeLessThan(scene.rear); expect(r.s).toBeGreaterThan(scene.rear - 200); }
    expect(done.t).toBeLessThan(75);
  });

  it('keep to the lane beside the wreck, and take no longer, when nothing is in the way', () => {
    const w = road(), scene = w.wreck(14000, 1), lanes = new Set<number>();
    const run = w.tr.update.bind(w.tr);
    w.tr.update = (dt: number) => { run(dt); if (scene.police && scene.police.s < scene.rear) lanes.add(scene.police.lane); };
    const done = w.clear(scene);
    expect([...lanes]).toEqual([0]);
    parked(scene, scene.police!, 52); parked(scene, scene.tow!, 110);
    expect(done.t).toBeLessThan(75);
  });
});
