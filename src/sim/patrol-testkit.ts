/**
 * Shared by the patrol road tests (#61): a world holding only the ships a test puts in it.
 */
import { afterAll, beforeAll } from 'vitest';
import type { Network, Seg } from '../network';
import { TRAFFIC_CFG, type Veh, type VType } from '../traffic';
import { Sim, STEP, newDriverState, type Driver } from './sim';

/** an empty road: no ambient traffic is spawned while these tests run, so every ship is one the test placed */
const ambient = TRAFFIC_CFG.maxVehicles;
export const emptyRoads = () => { beforeAll(() => { TRAFFIC_CFG.maxVehicles = 0; }); afterAll(() => { TRAFFIC_CFG.maxVehicles = ambient; }); };
export interface Scene { sim: Sim; d: Driver; p: Veh; bumps: number }

/** a world with one officer on duty in the patrol car (or a trucker), no ambient traffic: every other ship is placed by the test */
export function scene(opts: { net?: Network; officer?: boolean; seed?: number } = {}): Scene {
  const sim = new Sim({ seed: opts.seed ?? 7, roadworks: false, net: opts.net });
  const st = newDriverState();
  st.fuel = 1; st.deliveries = 1; st.mode = 'drive';
  const d = sim.addDriver('a', st, sim.net.stations[0]);
  if (opts.officer !== false) d.startDuty('patrol');
  d.drain();
  sim.inc.spawnT = 1e9; // no chance breakdowns or accidents: the road holds only what the test puts on it
  const sc: Scene = { sim, d, p: d.veh, bumps: 0 };
  const collide = sim.traffic.onCollide, headOn = sim.traffic.onHeadOn;
  sim.traffic.onCollide = (a, b, rv) => { sc.bumps++; collide(a, b, rv); };
  sim.traffic.onHeadOn = (a, b, rv) => { sc.bumps++; headOn(a, b, rv); };
  return sc;
}
/** put the driver's ship on the road at a place, driving */
export function put(d: Driver, seg: Seg, s: number, lane: number, v = 0, speedSet = 5) {
  const p = d.veh;
  p.seg = seg; p.s = s; p.lane = lane; p.lat = seg.laneLat(lane); p.v = v; p.pend = null; p.state = 'drive'; p.emergency = false;
  p.prevSeg = seg; p.prevS = s; p.enterS = s; p.resetTrail();
  d.pstate = 'drive'; d.station = null; d.st.mode = 'drive'; d.st.braking = false; d.st.speedSet = speedSet;
  p.route = []; p.goal = null;
}
/** an AI ship placed by hand, with no route to follow (it keeps to the carriageway) */
export function npc(sim: Sim, seg: Seg, s: number, lane: number, type: VType = 'van', v = 250): Veh {
  const o = sim.traffic.add(type, seg, s, lane, v);
  o.vDes = v; o.age = 8; o.alpha = 1; o.lcCool = 1e9; // no overtaking of its own: only what the test provokes
  return o;
}
/** advance, watching that the driver's ship is never moved further than it can drive in a step */
export function run(sc: Scene, seconds: number, each?: (t: number) => boolean | void): { maxJump: number } {
  const p = sc.p;
  let maxJump = 0;
  for (let i = 0, n = Math.round(seconds / STEP); i < n; i++) {
    const was = mid(p);
    sc.sim.step(STEP);
    sc.sim.events.length = 0;
    const now = mid(p);
    maxJump = Math.max(maxJump, Math.hypot(now.x - was.x, now.y - was.y));
    if (each?.(i * STEP)) break;
  }
  return { maxJump };
}
/** the middle of a ship's cab on the ground: what stays put when a car turns round within its own length */
export function mid(v: Veh): { x: number; y: number } {
  const at = v.seg.path.at(v.s - v.totLen / 2, v.lat);
  return { x: at.x, y: at.y };
}
