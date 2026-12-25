/**
 * The shared traffic population (#53): the drivers' neighbourhoods are filled to their roads' class densities from one
 * shared budget, through traffic keeps out of the reserved strips, ships never pop in where a driver can see them, and
 * a ship that matters (an incident, a case, pinned freight) keeps its identity however far from every driver it is.
 */
import { describe, expect, it } from 'vitest';
import { Sim, STEP, newDriverState, type Driver } from './sim/sim';
import { TRAFFIC_CFG, roadClass, type Veh } from './traffic';
import type { Seg } from './network';

/** a seeded world with one driver docked at Terra Nova per view, each view parked where it is told (not on its rig) */
function world(seed: number, views: { x: number; y: number }[]) {
  const sim = new Sim({ seed, roadworks: false });
  sim.inc.spawnT = sim.inc.stopT = Infinity;
  const drivers: Driver[] = views.map((at, i) => {
    const st = newDriverState(); st.fuel = 1;
    const d = sim.addDriver(`d${i}`, st, sim.net.byId.terra);
    d.followView = false; d.view.x = at.x; d.view.y = at.y;
    return d;
  });
  sim.populate();
  return { sim, drivers, tr: sim.traffic };
}
const trunk = (sim: Sim, name: string): Seg => sim.net.segs.find((s) => s.name === name && s.lanes === 10)!;
const live = (sim: Sim) => sim.traffic.vs.filter((v) => !v.dead && !v.isPlayer);
const within = (sim: Sim, x: number, y: number, r: number) => live(sim).filter((v) => Math.hypot(v.x - x, v.y - y) < r);
function run(sim: Sim, seconds: number, each?: (t: number) => void) {
  const n = Math.round(seconds / STEP);
  for (let i = 0; i < n; i++) { sim.step(STEP); each?.((i + 1) * STEP); }
}
/** AI traffic in a strip through traffic may not use: the emergency lane, or the shoulder away from a lay-by or slip road */
function trespass(v: Veh): boolean {
  if (v.isPlayer || v.emergency || v.goShoulder || v.state === 'park' || v.state === 'parked' || v.wantLayby || v.seg.kind !== 'motorway') return false;
  const kind = v.seg.stripAt(v.lane), pend = v.pend === null ? 'running' : v.seg.stripAt(v.pend);
  const inAux = v.seg.auxAt(v.s, 1) !== null;
  return kind === 'emergency' || pend === 'emergency' || ((kind === 'shoulder' || pend === 'shoulder') && !inAux);
}

describe('the shared population', () => {
  it('fills the ten-lane trunk and the roads around it to their class densities, in every running lane and nowhere else', () => {
    const E0 = new Sim({ seed: 1, roadworks: false });
    const E = trunk(E0, 'M1 East'), mid = E.path.at(E.len / 2);
    const { sim, tr } = world(7, [mid]);
    expect(roadClass(E)).toBe('spaceway');
    const lanesSeen = new Set<number>(), tresp: string[] = [];
    const Eh = trunk(sim, 'M1 East');
    run(sim, 40, () => {
      for (const v of live(sim)) {
        if (v.seg === Eh && v.lane >= 0 && v.lane < Eh.lanes && Math.abs(v.lat - Eh.laneLat(v.lane)) < 2) lanesSeen.add(v.lane);
        if (trespass(v)) tresp.push(`${v.type} lane ${v.lane} on ${v.seg.name} ${v.s | 0}`);
      }
    });
    const [reg] = tr.regions();
    const plan = tr.regionPlan(reg);
    // the neighbourhood holds what its roads should, give or take the ships on their way in and out
    expect(plan.want).toBeGreaterThan(80);
    expect(plan.have).toBeGreaterThanOrEqual(plan.want * 0.75);
    expect(plan.have).toBeLessThanOrEqual(plan.want * 1.35);
    const both = plan.segs.filter((c) => c.seg.lanes === 10);
    expect(both.map((c) => c.seg.name)).toEqual(expect.arrayContaining(['M1 East', 'M1 West']));
    // each ten-lane carriageway holds its own share: the spaceway density × ten lanes × the kilometres inside, scaled
    // down together where the neighbourhood's cap bites (four of them meet at the stack)
    const scale = plan.want / plan.segs.reduce((a, c) => a + c.want, 0);
    for (const c of both) {
      expect(c.want).toBeGreaterThan(TRAFFIC_CFG.laneDensity.spaceway * 10 * 5);
      expect(c.have, c.seg.name).toBeGreaterThanOrEqual(c.want * scale * 0.4);
    }
    expect([...lanesSeen].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(tresp.slice(0, 5).join('; '), 'through traffic in a reserved strip').toBe('');
    // and the work stays bounded
    expect(live(sim).length).toBeLessThanOrEqual(TRAFFIC_CFG.maxVehicles);
    expect(live(sim).filter((v) => v.local).length).toBeLessThanOrEqual(TRAFFIC_CFG.maxLocals);
    expect(plan.want).toBeLessThanOrEqual(TRAFFIC_CFG.regionMax);
  }, 120_000);

  it('gives two drivers in sight of each other one neighbourhood at the roads\' density, and drivers far apart one each', () => {
    const E0 = new Sim({ seed: 1, roadworks: false });
    const E = trunk(E0, 'M1 East'), mid = E.path.at(E.len / 2), on = E.path.at(E.len / 2 + 900);
    const solo = world(7, [mid]);
    const pair = world(7, [mid, on]);
    expect(pair.tr.regions()).toHaveLength(1);
    // nothing ever appears where a driver can see it
    const popIns: string[] = [];
    pair.tr.onAdd = (v) => { if (v.local) for (const w of pair.tr.views) if (Math.hypot(v.x - w.x, v.y - w.y) < w.r + 250) popIns.push(`${v.type} ${Math.hypot(v.x - w.x, v.y - w.y) | 0} from a view`); };
    run(solo.sim, 40);
    run(pair.sim, 40);
    const alone = within(solo.sim, mid.x, mid.y, 2500).length, together = within(pair.sim, mid.x, mid.y, 2500).length;
    expect(alone).toBeGreaterThan(40);
    // one population between them, not two on top of each other
    expect(together).toBeLessThanOrEqual(alone * 1.3);
    expect(together).toBeGreaterThanOrEqual(alone * 0.7);
    expect(popIns.slice(0, 3).join('; ')).toBe('');
    // far apart, each driver's roads are filled on their own
    const glacier = E0.net.byId.glacier;
    const apart = world(7, [mid, { x: glacier.x, y: glacier.y }]);
    const regions = apart.tr.regions();
    expect(regions).toHaveLength(2);
    run(apart.sim, 40);
    for (const reg of apart.tr.regions()) {
      const plan = apart.tr.regionPlan(reg);
      expect(plan.want).toBeGreaterThan(30);
      expect(plan.have, `neighbourhood at ${reg.x | 0},${reg.y | 0}`).toBeGreaterThanOrEqual(plan.want * 0.6);
    }
    expect(live(apart.sim).filter((v) => v.local).length).toBeLessThanOrEqual(TRAFFIC_CFG.maxLocals);
  }, 180_000);

  it('keeps a pinned ship and an incident\'s casualty alive out of view under the same identity, and recycles ordinary traffic there', () => {
    const E0 = new Sim({ seed: 1, roadworks: false });
    const E = trunk(E0, 'M1 East'), mid = E.path.at(E.len / 2);
    const { sim, tr, drivers } = world(7, [mid]);
    const Eh = trunk(sim, 'M1 East');
    run(sim, 5);
    const ordinary = live(sim).filter((v) => v.local && v.state === 'drive' && !tr.durableOf(v) && v.seg === Eh && v.s < Eh.len - 7000 && v.lane >= 0 && v.lane < Eh.lanes);
    expect(ordinary.length).toBeGreaterThanOrEqual(4);
    const freight = ordinary[0], twin = ordinary[1];
    tr.pin(freight, 'freight');
    expect(tr.durableOf(freight)).toBe('freight');
    expect(tr.durableOf(twin)).toBeNull();
    // a breakdown a little past the stack, on the first clear stretch
    let inc = null;
    for (let s = Eh.len / 2 + 300; s < Eh.len - 600 && !inc; s += 150) inc = sim.inc.pileUp(Eh, s, [4]);
    expect(inc).toBeTruthy();
    inc = inc!;
    const casualty = inc.cas[0];
    expect(tr.durableOf(casualty)).toBe('incident');
    const ids = { freight: freight.id, casualty: casualty.id }, wasAt = freight.s;
    // the driver's view goes to the far end of the map
    const glacier = sim.net.byId.glacier;
    drivers[0].view.x = glacier.x; drivers[0].view.y = glacier.y;
    run(sim, 30);
    expect(tr.vs.includes(freight) && !freight.dead).toBe(true);
    expect(freight.id).toBe(ids.freight);
    expect(freight.durable).toBe('freight');
    // still simulated, coarsely: it has driven on
    expect(freight.seg !== Eh || freight.s > wasAt + 2000).toBe(true);
    expect(freight.far).toBe(true);
    expect(tr.vs.includes(casualty) && !casualty.dead && casualty.id === ids.casualty).toBe(true);
    // its ordinary twin and every other ordinary local left behind were recycled
    expect(tr.vs.includes(twin) && !twin.dead).toBe(false);
    const left = ordinary.filter((v) => v !== freight && tr.vs.includes(v) && !v.dead && !tr.durableOf(v));
    expect(left.map((v) => `${v.type} ${v.id}`).slice(0, 5).join('; ')).toBe('');
    tr.unpin(freight);
    expect(tr.durableOf(freight)).toBeNull();
  }, 120_000);
});
