/**
 * Parking off the running lanes (#126): a rig in a lay-by or on the shoulder stands parallel to the road with its whole
 * body, trailers included, clear of the running lanes. Measured on the body as it is drawn (the cab and trailers laid
 * along the trail the nose has travelled), not on the one lateral position the traffic model keeps for a ship.
 */
import { describe, expect, it } from 'vitest';
import { LW, type Seg } from './network';
import type { Veh } from './traffic';
import { world } from './multiplayer/inspect-testkit';
import { npc, put } from './sim/patrol-testkit';

/** where a point lies across the road `seg`: its lateral offset from the centre line */
function latOf(seg: Seg, p: { x: number; y: number }): number {
  let s = seg.path.nearest(p.x, p.y).s, q = seg.path.at(s);
  for (let i = 0; i < 3; i++) { s += (p.x - q.x) * Math.cos(q.h) + (p.y - q.y) * Math.sin(q.h); q = seg.path.at(s); }
  return -(p.x - q.x) * Math.sin(q.h) + (p.y - q.y) * Math.cos(q.h);
}
/** the drawn body of `v`, sampled along its length: lateral offsets from nose to tail */
function body(v: Veh): number[] {
  const out: number[] = [];
  for (let d = 0; d <= v.totLen; d += 4) out.push(latOf(v.seg, d === 0 ? { x: v.x, y: v.y } : v.back(d)));
  return out;
}
/** how far the body reaches into the nearside running lane (negative: clear by that much), and how far it is off parallel */
function stance(v: Veh): { out: number; skew: number } {
  const seg = v.seg, edge = seg.laneLat(seg.lanes - 1) + LW / 2, b = body(v);
  return { out: Math.round(Math.max(...b.map((l) => edge - (l - v.w / 2)))), skew: Math.round(Math.max(...b) - Math.min(...b)) };
}

describe('as reported', () => {
  for (const type of ['van', 'rig', 'long', 'train'] as const) {
    it(`an AI ${type} parks in a lay-by`, () => {
      const w = world(), sim = w.a.sim, seg = w.seg, z = seg.aux.find((x) => x.type === 'layby')!;
      const v = npc(sim, seg, z.s0 - 600, seg.lanes - 1, type, 200);
      v.wantLayby = z; v.laybyChecked = z;
      let worst = -Infinity;
      w.net.run(60, 1 / 30, () => { if (v.lane === seg.lanes) worst = Math.max(worst, stance(v).out); return v.state === 'parked'; });
      console.log(type, 'len', v.totLen, 'state', v.state, 'slot', v.slot, 'nose at +', Math.round(v.s - z.s0), 'tail at +', Math.round(v.s - v.totLen - z.s0), stance(v));
      expect(v.state).toBe('parked');
      expect(stance(v).out).toBeLessThanOrEqual(0);
      expect(stance(v).skew).toBeLessThanOrEqual(2);
    }, 120_000);
  }
  for (const [name, trailers, speed] of [['short rig', [46], 1], ['road train', [46, 46], 1], ['road train, slowly', [46, 46], 0]] as const) {
    it(`a driver's ${name} pulls into a lay-by`, () => {
      const w = world(), seg = w.seg, z = seg.aux.find((x) => x.type === 'layby')!, d = w.bob.driver, p = d.veh;
      p.setTrailers([...trailers]);
      put(d, seg, z.s0 - 400, seg.lanes - 1, 90, 1);
      let asked = false;
      w.net.run(90, 1 / 30, () => {
        if (!asked && p.s > z.s0 + 20) { if (speed === 0) { d.st.speedSet = 1; } d.laneChange(1); asked = true; }
        if (speed === 0 && !asked && p.s > z.s0 - 150) d.st.braking = p.v > 30; else if (!asked) d.st.braking = false;
        return d.pstate === 'parked';
      });
      console.log(name, 'len', p.totLen, 'pstate', d.pstate, 'nose at +', Math.round(p.s - z.s0), 'tail at +', Math.round(p.s - p.totLen - z.s0), stance(p));
      expect(d.pstate).toBe('parked');
      expect(stance(p).out).toBeLessThanOrEqual(0);
      expect(stance(p).skew).toBeLessThanOrEqual(2);
    }, 120_000);
  }
});
