/**
 * Parking off the running lanes (#126): a rig in a lay-by or on the shoulder stands parallel to the road with its whole
 * body, trailers included, clear of the running lanes. Measured on the body as it is drawn (the cab and trailers laid
 * along the trail the nose has travelled), not on the one lateral position the traffic model keeps for a ship.
 *
 * The first part runs on the solo simulation, the police stops on the authority with real connections: the rule is one
 * piece of code for both (src/parking.ts, src/traffic.ts).
 */
import { describe, expect, it } from 'vitest';
import { LW, type Aux, type Seg } from './network';
import { PARKING, berth } from './parking';
import type { Veh, VType } from './traffic';
import { world } from './multiplayer/inspect-testkit';
import type { NetClient } from './multiplayer/client';
import { emptyRoads, npc, put, run, scene, type Scene } from './sim/patrol-testkit';

emptyRoads();

/** where a point lies across the road `seg`: its lateral offset from the centre line */
function roadPos(seg: Seg, p: { x: number; y: number }): { s: number; lat: number } {
  let s = seg.path.nearest(p.x, p.y).s, q = seg.path.at(s);
  for (let i = 0; i < 3; i++) { s += (p.x - q.x) * Math.cos(q.h) + (p.y - q.y) * Math.sin(q.h); q = seg.path.at(s); }
  return { s, lat: -(p.x - q.x) * Math.sin(q.h) + (p.y - q.y) * Math.cos(q.h) };
}
const latOf = (seg: Seg, p: { x: number; y: number }) => roadPos(seg, p).lat;
/** the drawn body of `v`, sampled along its length from nose to tail: points on the ground */
const points = (v: Veh): { x: number; y: number }[] => Array.from({ length: Math.floor(v.totLen / 4) + 1 }, (_, i) => (i === 0 ? { x: v.x, y: v.y } : v.back(i * 4)));
/** how far the body reaches into the nearside running lane (negative: clear by that much), and how far it is off parallel */
function stance(v: Veh): { out: number; skew: number } {
  const seg = v.seg, edge = seg.laneLat(seg.lanes - 1) + LW / 2, b = points(v).map((p) => latOf(seg, p));
  return { out: Math.round(Math.max(...b.map((l) => edge - (l - v.w / 2)))), skew: Math.round(Math.max(...b) - Math.min(...b)) };
}
/** whether the drawn bodies of two ships overlap on the ground */
function overlap(a: Veh, b: Veh): boolean {
  if (Math.hypot(a.x - b.x, a.y - b.y) > a.totLen + b.totLen + 40) return false;
  // (side by side at the same place along the road, by more than a scrape: nose to tail in line is a gap, not a touch)
  const lim = (a.w + b.w) / 2 - 3, pa = points(a).map((p) => roadPos(a.seg, p)), pb = points(b).map((p) => roadPos(a.seg, p));
  return pa.some((p) => pb.some((q) => Math.abs(p.s - q.s) < 2.5 && Math.abs(p.lat - q.lat) < lim));
}
const parked = (v: Veh) => expect(stance(v), `${v.type} at ${Math.round(v.s)}`).toMatchObject({ out: expect.toSatisfy((x: number) => x <= 0), skew: expect.toSatisfy((x: number) => x <= 2) });
const polar = (sc: Scene, dir: 'f' | 'r' = 'f') => sc.sim.net.roads.find((r) => r.name === 'Polar Express')![dir][0];
const layby = (seg: Seg, i = 0) => seg.aux.filter((x) => x.type === 'layby')[i];
/** a trucker's world with nobody else in it; the driver stands out of the way, far enough ahead to keep the road alive */
function solo(seg?: (sc: Scene) => Seg) {
  const sc = scene({ officer: false }), at = (seg ?? polar)(sc), z = layby(at);
  put(sc.d, at, z.s1 + 900, 0, 0, 0); sc.d.st.braking = true;
  return { sc, seg: at, z, tr: sc.sim.traffic };
}
/** an AI ship on its way to lay-by `z` */
function visitor(sc: Scene, seg: Seg, z: Aux, type: VType, back = 600, v = 200): Veh {
  const o = npc(sc.sim, seg, Math.max(60, z.s0 - back), seg.lanes - 1, type, v);
  o.wantLayby = z; o.laybyChecked = z;
  return o;
}

describe('an AI ship in a lay-by', () => {
  for (const type of ['van', 'rig', 'long', 'train'] as const) {
    it(`a ${type} parks with all of it in the bay, parallel to the road`, () => {
      const { sc, seg, z } = solo(), v = visitor(sc, seg, z, type);
      run(sc, 60, () => v.state === 'parked');
      expect(v.state).toBe('parked');
      parked(v);
      // inside the bay from end to end, with room left to pull out
      expect(v.s - v.totLen).toBeGreaterThanOrEqual(z.s0 + PARKING.gap);
      expect(v.s).toBeLessThanOrEqual(z.s1 - PARKING.exit);
    }, 120_000);
  }

  it('does so in every lay-by on the map: both carriageways, straight and curved', () => {
    const sc = scene({ officer: false }), all = sc.sim.net.laybys;
    expect(all.length).toBeGreaterThan(3);
    const roads = new Set<string>(), bends: number[] = [], passed: string[] = [];
    for (const lb of all) {
      const seg = lb.seg, z = lb.aux;
      for (const o of sc.sim.traffic.vs) if (!o.isPlayer) o.dead = true;
      put(sc.d, seg, Math.min(seg.len - 200, z.s1 + 900), 0, 0, 0); sc.d.st.braking = true;
      const v = visitor(sc, seg, z, 'train');
      // (where the nearside lane ends just beyond the bay a ship merges out of it instead, as it did before: it must then
      // pass without ever turning in)
      const ends = (sc.sim.traffic as unknown as { dropping(seg: Seg, lane: number, s: number): boolean }).dropping(seg, seg.lanes - 1, z.s0);
      let entered = false, slowest = Infinity;
      run(sc, 60, () => { if (v.lane >= seg.lanes) entered = true; if (v.seg === seg && v.s < z.s0) slowest = Math.min(slowest, v.v); return v.state === 'parked' || v.seg !== seg || v.s > z.s1 + 100; });
      if (ends) { expect(entered, lb.name).toBe(false); expect(slowest, lb.name).toBeGreaterThan(150); passed.push(lb.name); continue; }
      expect(v.state, `${lb.name}: at ${Math.round(v.s - z.s0)} of the bay, lane ${v.lane} of ${seg.lanes}, slot ${v.slot}, speed ${Math.round(v.v)}`).toBe('parked');
      expect(stance(v).out, lb.name).toBeLessThanOrEqual(0);
      // (round a bend the trailers follow the curve: parallel to the road is what counts, measured across it)
      expect(stance(v).skew, lb.name).toBeLessThanOrEqual(3);
      roads.add(`${seg.road} ${sc.sim.net.roads.find((r) => r.f.includes(seg)) ? 'f' : 'r'}`);
      const bend = Math.abs(seg.path.at(z.s1).h - seg.path.at(z.s0).h);
      bends.push(Math.min(bend, 2 * Math.PI - bend));
    }
    // both directions of a road, and at least one bay that bends
    expect([...roads].some((r) => r.endsWith(' f'))).toBe(true);
    expect([...roads].some((r) => r.endsWith(' r'))).toBe(true);
    expect(passed.length).toBeLessThan(all.length / 4);
    console.log(`lay-bys parked in: ${all.length - passed.length} of ${all.length} (merged out of an ending lane and drove by: ${passed.join(', ') || 'none'}); sharpest bend along a bay ${(Math.max(...bends) * 180 / Math.PI).toFixed(1)} degrees`);
  }, 600_000);

  it('a second and a third park behind the first, clear of each other; a fourth finds no room and drives on', () => {
    const { sc, seg, z } = solo(), vs: Veh[] = [];
    for (const [i, type] of (['rig', 'long', 'van', 'rig'] as const).entries()) {
      const v = visitor(sc, seg, z, type);
      vs.push(v);
      let slowest = Infinity, entered = false;
      run(sc, 50, () => { slowest = Math.min(slowest, v.v); if (v.lane >= seg.lanes) entered = true; for (const o of vs) if (o !== v) expect(overlap(v, o)).toBe(false); return v.state === 'parked' || v.s > z.s1 + 200; });
      if (i < 3) { expect(v.state, `ship ${i}`).toBe('parked'); parked(v); }
      else {
        // no berth fits: it never turns in, never stops in the lane, and keeps its speed
        expect(entered).toBe(false);
        expect(v.state).toBe('drive');
        expect(v.wantLayby).toBeNull();
        expect(slowest).toBeGreaterThan(150);
      }
      for (const o of vs.slice(0, 3)) if (o.state === 'parked') o.wait = 1e9;
    }
    const [a, b, c] = vs;
    // front first, each a gap behind the tail of the one before
    expect(a.s).toBeGreaterThan(b.s); expect(b.s).toBeGreaterThan(c.s);
    expect(a.s - a.totLen - b.s).toBeGreaterThanOrEqual(PARKING.gap);
    expect(b.s - b.totLen - c.s).toBeGreaterThanOrEqual(PARKING.gap);
    for (const v of [a, b, c]) parked(v);
  }, 240_000);

  it('a rig too long for the room that is left goes on to the next lay-by; a van takes it', () => {
    const { sc, seg, z } = solo();
    // the two front berths are taken
    for (const i of [1, 2]) { const o = npc(sc.sim, seg, z.slots![i].s, seg.lanes, 'rig', 0); o.state = 'parked'; o.wait = 1e9; o.slot = i; o.wantLayby = z; z.slots![i].occ = o; }
    expect(berth(z, 124, z.s0 - 300)).toBeNull();
    const train = visitor(sc, seg, z, 'train');
    run(sc, 20, () => train.s > z.s1);
    expect(train).toMatchObject({ state: 'drive', wantLayby: null, slot: -1 });
    expect(train.lane).toBe(seg.lanes - 1);
    const van = visitor(sc, seg, z, 'van');
    run(sc, 50, () => van.state === 'parked');
    expect(van.state).toBe('parked');
    expect(van.slot).toBe(0);
    parked(van);
  }, 240_000);

  it('keeps clear of a ship standing in the bay with no berth of its own, as one held there by the police has none', () => {
    const { sc, seg, z } = solo();
    const held = npc(sc.sim, seg, z.slots![2].s, seg.lanes, 'long', 0);
    held.state = 'held';
    expect(z.slots!.every((sl) => !sl.occ)).toBe(true);
    // without it the front berth would be the one; with it there, no berth runs through it
    expect(berth(z, 72, z.s0 - 300)).toMatchObject({ slot: 2 });
    const b = berth(z, 72, z.s0 - 300, { standing: sc.sim.traffic.standingIn(seg, z) });
    expect(b).not.toBeNull();
    expect(z.slots![b!.slot].s + PARKING.gap).toBeLessThanOrEqual(held.s - held.totLen);
    const v = visitor(sc, seg, z, 'rig');
    run(sc, 50, () => { expect(overlap(v, held)).toBe(false); return v.state === 'parked'; });
    expect(v.state).toBe('parked');
    parked(v);
    expect(held.s - held.totLen - v.s).toBeGreaterThanOrEqual(PARKING.gap);
  }, 240_000);

  it('pulls out again as it rolls, keeps its berth until it is out, and rejoins without being driven into', () => {
    const { sc, seg, z } = solo(), v = visitor(sc, seg, z, 'train');
    run(sc, 60, () => v.state === 'parked');
    const slot = z.slots![v.slot];
    expect(slot.occ).toBe(v);
    v.wait = 1;
    // traffic comes by in the nearside lane while it waits for a gap
    const stream = [0, 1, 2].map((i) => npc(sc.sim, seg, z.s0 - 900 - i * 500, seg.lanes - 1, 'van', 200));
    let inBayAtRest = 0, slid = 0, stillTaken = true, out = false, noseOutAt = 0;
    run(sc, 60, () => {
      for (const o of stream) expect(overlap(v, o), `at ${Math.round(v.s)}`).toBe(false);
      // it never moves across without rolling
      if (v.v < 1 && Math.abs(v.latVel) > 0.5) slid++;
      if (v.lane >= seg.lanes) { if (slot.occ !== v) stillTaken = false; if (v.v < 1) inBayAtRest++; }
      if (!noseOutAt && v.lane < seg.lanes && Math.abs(v.lat - seg.laneLat(v.lane)) < 2) noseOutAt = v.s;
      if (v.state === 'drive' && v.lane < seg.lanes && Math.abs(v.lat - seg.laneLat(v.lane)) < 2 && !v.swing.length) { out = true; return true; }
      return undefined;
    });
    expect(out).toBe(true);
    expect(slid).toBe(0);
    expect(stillTaken).toBe(true);
    expect(inBayAtRest).toBeGreaterThan(0);
    expect(slot.occ).toBeNull();
    expect(v.slot).toBe(-1);
    // and its nose was across before the bay ended
    expect(noseOutAt).toBeGreaterThan(0);
    expect(noseOutAt).toBeLessThan(z.s1 - 8);
    run(sc, 5);
    expect(v.v).toBeGreaterThan(60);
  }, 240_000);
});

describe('a ship boxed in', () => {
  it('parked close behind one that stays, an AI rig turns its nose out on the spot and drives away round it', () => {
    const { sc, seg, z } = solo();
    const front = npc(sc.sim, seg, z.slots![2].s, seg.lanes, 'long', 0);
    front.state = 'parked'; front.wait = 1e9; front.slot = 2; front.wantLayby = z; z.slots![2].occ = front;
    // (closer than two berths ever are: as after a police stop, or behind a ship that stopped where it could)
    const v = npc(sc.sim, seg, front.s - front.totLen - 24, seg.lanes, 'rig', 0);
    v.state = 'parked'; v.wait = 0.5; v.slot = 1; v.wantLayby = z; z.slots![1].occ = v;
    v.vDes = 200;
    let out = false;
    run(sc, 30, () => { expect(overlap(v, front)).toBe(false); out = v.state === 'drive' && v.lane < seg.lanes && !v.swing.length && v.s - v.totLen > front.s; return out; });
    expect(out).toBe(true);
    expect(z.slots!.filter((sl) => sl.occ).length).toBe(1);
  }, 240_000);

  it('a driver stopped on the shoulder close behind a broken-down ship gets out the same way', () => {
    const sc = scene({ officer: false }), seg = polar(sc), n = seg.lanes, d = sc.d, p = sc.p;
    p.setTrailers([46]);
    const wreck = npc(sc.sim, seg, 9000, n, 'van', 0); wreck.state = 'broken';
    put(d, seg, wreck.s - wreck.totLen - 12, n, 0, 0);
    run(sc, 1);
    d.setSpeed(2);
    d.laneChange(-1);
    let out = false;
    run(sc, 30, () => { expect(overlap(p, wreck)).toBe(false); out = p.lane < n && !p.swing.length && p.s - p.totLen > wreck.s; return out; });
    expect(out).toBe(true);
    expect(sc.bumps).toBe(0);
  }, 240_000);
});

describe('traffic passing a lay-by', () => {
  it('queues behind a rig while its trailer is still in the lane, never through it, and passes at speed once it is in', () => {
    const { sc, seg, z } = solo(), v = visitor(sc, seg, z, 'train');
    const behind = [0, 1].map((i) => npc(sc.sim, seg, z.s0 - 600 - 130 - 90 - i * 110, seg.lanes - 1, 'van', 200));
    let tailInLane = 0, least = Infinity;
    run(sc, 60, () => {
      const [a] = v.bodyLat(), edge = seg.laneLat(seg.lanes - 1) + LW / 2;
      const astride = v.lane >= seg.lanes && a - v.w / 2 < edge;
      if (astride) tailInLane++;
      for (const o of behind) { expect(overlap(v, o)).toBe(false); if (astride && o.s < v.s) least = Math.min(least, v.s - v.totLen - o.s); }
      return v.state === 'parked';
    });
    expect(v.state).toBe('parked');
    // the trailer was in the lane for a while on the way in, and the ships behind kept off it
    expect(tailInLane).toBeGreaterThan(10);
    expect(least).toBeGreaterThan(3);
    parked(v);
    // parked: the next ship along the lane goes by at speed, as if it were not there
    v.wait = 1e9;
    const next = npc(sc.sim, seg, z.s0 - 500, seg.lanes - 1, 'van', 220);
    let by = 0;
    run(sc, 20, () => { expect(overlap(v, next)).toBe(false); if (next.s > v.s - v.totLen && next.s - next.totLen < v.s) by = Math.max(by, next.v); return next.s > z.s1; });
    expect(by, `the next ship is at ${Math.round(next.s - z.s0)} of the bay doing ${Math.round(next.v)}, the rig at ${Math.round(v.s - z.s0)}`).toBeGreaterThan(200);
  }, 240_000);

  it('a driver who runs into a trailer still in the lane has hit it; beside the cab already in the bay, and beside a parked rig, there is nothing to hit', () => {
    const turningIn = () => {
      const { sc, seg, z } = solo(), v = visitor(sc, seg, z, 'train');
      // the nose is across and the trailers are not yet
      run(sc, 60, () => v.lane >= seg.lanes && Math.abs(v.lat - seg.laneLat(seg.lanes)) < 2 && v.swing.length > 0);
      expect(v.swing.length).toBeGreaterThan(0);
      expect(v.latAt(v.totLen - 5)).toBeLessThan(seg.laneLat(seg.lanes - 1) + 6);
      expect(v.latAt(10)).toBeGreaterThan(seg.laneLat(seg.lanes) - 8);
      return { sc, seg, z, v };
    };
    // into the last trailer, in the nearside lane
    const hit = turningIn();
    put(hit.sc.d, hit.seg, hit.v.s - hit.v.totLen + 20, hit.seg.lanes - 1, hit.v.v, 1);
    hit.sc.bumps = 0;
    run(hit.sc, 0.1);
    expect(hit.sc.bumps).toBe(1);
    // alongside the cab, which is in the bay: clear
    const miss = turningIn();
    put(miss.sc.d, miss.seg, miss.v.s - 2, miss.seg.lanes - 1, miss.v.v, 1);
    miss.sc.bumps = 0;
    run(miss.sc, 0.1);
    expect(miss.sc.bumps).toBe(0);
    // and past a rig that has parked, from behind its tail to beyond its nose
    const { sc, seg, z } = solo(), v = visitor(sc, seg, z, 'train');
    run(sc, 60, () => v.state === 'parked');
    v.wait = 1e9;
    put(sc.d, seg, v.s - v.totLen - 200, seg.lanes - 1, 200, 3);
    sc.bumps = 0;
    run(sc, 6, () => sc.p.s > v.s + 200);
    expect(sc.p.s).toBeGreaterThan(v.s + 200);
    expect(sc.bumps).toBe(0);
  }, 240_000);
});

describe('a driver in a lay-by', () => {
  /** drive in from the nearside lane: over as the bay opens, then leave it to the rig */
  const pullIn = (sc: Scene, seg: Seg, z: Aux, trailers: number[], how: 'steady' | 'slow' | 'braking') => {
    const d = sc.d, p = sc.p;
    p.setTrailers(trailers);
    put(d, seg, z.s0 - 400, seg.lanes - 1, 90, 1);
    let asked = false, slid = 0;
    run(sc, 90, () => {
      if (how === 'slow' && !asked) d.st.braking = p.s > z.s0 - 150 && p.v > 30;
      if (!asked && p.s > z.s0 + 20) { d.st.braking = false; d.laneChange(1); asked = true; }
      // (the driver who stands on the brake as soon as the rig starts across)
      if (how === 'braking' && asked) d.st.braking = true;
      if (p.v < 1 && Math.abs(p.latVel) > 0.5) slid++;
      // (on the brake throughout, the rig stops as soon as it is all across: short of its berth, and not parked)
      return d.pstate === 'parked' || (how === 'braking' && asked && p.v < 1 && !p.swing.length && p.lane >= seg.lanes);
    });
    return { slid };
  };
  for (const [name, trailers, how] of [['an empty cab', [], 'steady'], ['a short rig', [46], 'steady'], ['a road train', [46, 46], 'steady'], ['a road train, at a crawl', [46, 46], 'slow'], ['a road train, braking all the way', [46, 46], 'braking']] as const) {
    it(`${name} parks with all of it in the bay, parallel to the road`, () => {
      for (const dir of ['f', 'r'] as const) {
        const sc = scene({ officer: false }), seg = polar(sc, dir), z = layby(seg);
        const { slid } = pullIn(sc, seg, z, [...trailers], how);
        expect(sc.d.pstate, dir).toBe(how === 'braking' ? 'park' : 'parked');
        expect(sc.p.v).toBeLessThan(3);
        expect(slid).toBe(0);
        parked(sc.p);
        expect(sc.p.s - sc.p.totLen).toBeGreaterThanOrEqual(z.s0);
        expect(sc.p.s).toBeLessThanOrEqual(z.s1 - PARKING.exit + 30);
        expect(sc.d.laybySlot!.occ).toBe(sc.p);
      }
    }, 240_000);
  }

  it('finds the berth behind a parked ship, and with no room is told so and pulls out again rather than stand astride', () => {
    // one ship in the front berth: the rig stops in a berth behind it, clear of it
    const a = scene({ officer: false }), seg = polar(a), z = layby(seg);
    const front = npc(a.sim, seg, z.slots![2].s, seg.lanes, 'long', 0);
    front.state = 'parked'; front.wait = 1e9; front.slot = 2; front.wantLayby = z; z.slots![2].occ = front;
    pullIn(a, seg, z, [46, 46], 'steady');
    expect(a.d.pstate).toBe('parked');
    parked(a.p);
    expect(front.s - front.totLen - a.p.s).toBeGreaterThanOrEqual(PARKING.gap);
    expect(overlap(a.p, front)).toBe(false);

    // every berth taken: no parking, a plain reason, and back out into the lane
    const b = scene({ officer: false }), seg2 = polar(b), z2 = layby(seg2);
    for (const sl of z2.slots!) sl.occ = { totLen: 0 };
    b.p.setTrailers([46, 46]);
    put(b.d, seg2, z2.s0 - 400, seg2.lanes - 1, 90, 1);
    const toasts: string[] = [];
    let asked = false, entered = false, atRestAstride = 0;
    for (let i = 0; i < 40 * 50; i++) {
      b.sim.step(0.02);
      for (const e of b.d.drain()) if (e.kind === 'toast') toasts.push((e as { msg: string }).msg);
      if (!asked && b.p.s > z2.s0 + 20) { b.d.laneChange(1); asked = true; }
      if (b.p.lane >= seg2.lanes) entered = true;
      if (b.p.v < 1 && b.p.swing.length) atRestAstride++;
      if (entered && b.p.lane < seg2.lanes && !b.p.swing.length && Math.abs(b.p.lat - seg2.laneLat(b.p.lane)) < 2) break;
    }
    expect(entered).toBe(true);
    expect(toasts).toContain('No room for your rig in this lay-by');
    expect(b.d.pstate).toBe('drive');
    expect(b.p.lane).toBe(seg2.lanes - 1);
    expect(atRestAstride).toBe(0);
  }, 240_000);

  it('pulls out as it rolls and keeps the berth until it is out of the bay', () => {
    const sc = scene({ officer: false }), seg = polar(sc), z = layby(seg);
    pullIn(sc, seg, z, [46, 46], 'steady');
    const slot = sc.d.laybySlot!;
    sc.d.setSpeed(2);
    expect(sc.d.pstate).toBe('drive');
    let slid = 0, taken = true;
    run(sc, 40, () => {
      if (sc.p.v < 1 && Math.abs(sc.p.latVel) > 0.5) slid++;
      if (sc.p.lane >= seg.lanes && slot.occ !== sc.p) taken = false;
      return sc.p.lane < seg.lanes && !sc.p.swing.length && Math.abs(sc.p.lat - seg.laneLat(sc.p.lane)) < 2;
    });
    expect(sc.p.lane).toBe(seg.lanes - 1);
    expect(slid).toBe(0);
    expect(taken).toBe(true);
    expect(slot.occ).toBeNull();
    expect(sc.d.laybySlot).toBeNull();
    expect(sc.p.s).toBeLessThan(z.s1 + 60);
  }, 240_000);
});

describe('a police stop', () => {
  type W = ReturnType<typeof world>;
  const send = (w: W, c: NetClient, a: Parameters<NetClient['control']>[0]) => { const before = c.stats.refused; c.control(a); w.net.run(0.4); return c.stats.refused === before; };
  const rec = (w: W) => w.a.stops.records()[0];
  const tail = (w: W) => { const d = w.ada.driver, A = d.veh, B = w.bob.driver.veh; if (A.seg === B.seg) { d.st.speedSet = B.s - A.s > 330 ? 5 : B.s - A.s < 250 ? 1 : 3; d.st.braking = B.s - A.s < 130; } };
  const until = (w: W, seconds: number, done: () => boolean, each: () => void) => { let ok = false; w.net.run(seconds, 1 / 30, () => { each(); if (done()) { ok = true; return true; } return undefined; }); w.net.run(0.3); return ok; };

  it('a driver’s road train pulled over on the shoulder stands clear of the lane, however early they brake; then it is let go and rejoins', () => {
    const w = world(), d = w.bob.driver, B = d.veh, n = w.seg.lanes;
    B.setTrailers([46, 46]);
    put(d, w.seg, 8300, 1, 200, 3);
    w.net.run(0.3);
    expect(send(w, w.ca, { k: 'stop', ship: B.id, dir: 'nearest' })).toBe(true);
    let slid = 0, stoodAstride = 0;
    expect(until(w, 60, () => rec(w).state === 'stopped', () => {
      tail(w);
      if (B.lane < n && B.pend === null) d.laneChange(1);
      // on the brake from the moment the rig starts across
      if (B.lane >= n) { d.st.braking = true; d.st.speedSet = 0; }
      if (B.v < 1 && Math.abs(B.latVel) > 0.5) slid++;
      if (B.v < 1 && B.swing.length) stoodAstride++;
    })).toBe(true);
    expect(slid).toBe(0);
    expect(stoodAstride).toBe(0);
    expect(B.lane).toBe(n);
    expect(B.v).toBeLessThan(3);
    parked(B);
    expect(w.a.sim.traffic.bodyOff(B)).toBe(true);
    // the stop carries on as before: the driver is held where they are, the officer ends it, and the rig pulls out
    expect(w.cb.stop).toMatchObject({ role: 'driver', state: 'stopped' });
    expect(send(w, w.ca, { k: 'stopEnd' })).toBe(true);
    expect(rec(w).state).not.toBe('stopped');
    d.setSpeed(3);
    w.net.run(30, 1 / 30, () => { if (B.v < 1 && Math.abs(B.latVel) > 0.5) slid++; return B.lane < n && !B.swing.length && Math.abs(B.lat - w.seg.laneLat(B.lane)) < 2; });
    expect(B.lane).toBe(n - 1);
    expect(slid).toBe(0);
  }, 240_000);

  it('a driver who turns into a lay-by for it stands inside the bay, clear of the lane', () => {
    const w = world(), d = w.bob.driver, B = d.veh, n = w.seg.lanes, z = layby(w.seg, 1);
    B.setTrailers([46, 46]);
    put(w.ada.driver, w.seg, z.s0 - 1700, 1, 200, 4);
    put(d, w.seg, z.s0 - 1400, n - 1, 200, 3);
    w.net.run(0.3);
    expect(send(w, w.ca, { k: 'stop', ship: B.id, dir: 'nearest' })).toBe(true);
    expect(until(w, 60, () => rec(w).state === 'stopped', () => {
      tail(w);
      d.st.speedSet = B.s < z.s0 - 300 ? 3 : 1;
      if (B.s > z.s0 + 20 && B.lane < n && B.pend === null) d.laneChange(1);
      if (B.lane >= n) { d.st.braking = true; d.st.speedSet = 0; }
    })).toBe(true);
    expect(B.lane).toBe(n);
    parked(B);
    expect(B.s - B.totLen).toBeGreaterThanOrEqual(z.s0);
    expect(B.s).toBeLessThanOrEqual(z.s1);
  }, 240_000);

  it('a rig at rest with its trailer still in the lane has not pulled over: the driver is told to pull forward, and the clock waits a little for it', () => {
    const w = world(), d = w.bob.driver, B = d.veh, n = w.seg.lanes;
    B.setTrailers([46, 46]);
    put(d, w.seg, 8300, 1, 200, 3);
    w.net.run(0.3);
    expect(send(w, w.ca, { k: 'stop', ship: B.id, dir: 'nearest' })).toBe(true);
    // the nose on the shoulder and the trailers across the lane, at rest behind something it cannot pass
    put(d, w.seg, 9000, n, 0, 0); d.st.braking = true;
    B.goShoulder = true;
    B.swing.push(B.odo - 60, w.seg.laneLat(n - 1), B.odo, w.seg.laneLat(n));
    const wall = npc(w.a.sim, w.seg, B.s + 12 + 34, n, 'van', 0); wall.state = 'held';
    expect(w.a.sim.traffic.bodyOff(B)).toBe(false);
    w.net.run(2);
    expect(rec(w)).toMatchObject({ state: 'complying', waiting: true, why: 'pull forward: part of your rig is still in the lane' });
    expect(w.cb.stop).toMatchObject({ wait: 'pull forward: part of your rig is still in the lane' });
    const left = rec(w).leftMs;
    w.net.run(5);
    expect(rec(w).leftMs).toBe(left);
    // only for so long
    w.net.run(10);
    expect(rec(w).leftMs).toBeLessThan(left);
    // the way ahead clears and the rig rolls on, still on the brake: stopped once the tail is across
    wall.dead = true;
    expect(until(w, 30, () => rec(w).state === 'stopped', () => tail(w))).toBe(true);
    parked(B);
  }, 240_000);

  it('an AI patrol car and the ship it pulls over both stand clear of the lane', () => {
    const { sc, seg } = solo((s) => polar(s));
    put(sc.d, seg, 12000, 0, 0, 0); sc.d.st.braking = true;
    const cop = npc(sc.sim, seg, 10000, 1, 'police', 300), off = npc(sc.sim, seg, 10400, 1, 'long', 360);
    off.vDes = 400;
    run(sc, 0.1);
    (sc.sim.inc as unknown as { tryTrafficStop(): void }).tryTrafficStop();
    expect(off).toMatchObject({ state: 'stopped', goShoulder: true });
    expect(cop).toMatchObject({ state: 'stopped' });
    let slid = 0;
    run(sc, 40, () => { for (const v of [cop, off]) if (v.v < 1 && Math.abs(v.latVel) > 0.5) slid++; expect(overlap(cop, off)).toBe(false); return cop.v < 1 && off.v < 1 && cop.lane >= seg.lanes && off.lane >= seg.lanes && !cop.swing.length && !off.swing.length; });
    expect(slid).toBe(0);
    for (const v of [cop, off]) { expect(v.lane).toBe(seg.lanes); expect(v.v).toBeLessThan(1); parked(v); }
    // and both drive off again when it is over
    cop.stopT = 0.5; off.stopT = 0.5;
    run(sc, 40, () => [cop, off].every((v) => v.lane < seg.lanes && !v.swing.length));
    for (const v of [cop, off]) { expect(v.lane).toBeLessThan(seg.lanes); expect(v.state).toBe('drive'); }
    expect(slid).toBe(0);
  }, 240_000);
});
