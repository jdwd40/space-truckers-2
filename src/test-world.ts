import { vi } from 'vitest';
import { WorldScene } from './world';
import { Network, type Station, type Seg } from './network';
import { Sim, Driver, STEP, newDriverState, type DriverState, type SimEvent } from './sim/sim';
import { G, type Job } from './state';

export { STEP };

/** the career the headless tests start from: one delivery done, no money, a full tank, no upgrades, ready to drive */
export function starterState(): DriverState {
  return { ...newDriverState(), deliveries: 1, money: 0, earned: 0, fuel: 1, pax: 0, job: null, mode: 'drive', braking: true, speedSet: 0 };
}
/** put a career's values into a state in place (the solo globals keep their identity, and `up` stays the same object) */
export function resetState(st: DriverState, to: DriverState = starterState()) {
  const { up, ...rest } = to;
  Object.assign(st, rest);
  Object.assign(st.up, up);
}

export interface HeadlessOptions {
  /** the simulation's seed (every run of a test sees the same world) */
  seed?: number;
  /** keep the AI traffic (off by default: a rig alone on the roads drives the same every time) */
  traffic?: boolean;
  /** keep the incidents (off by default) */
  incidents?: boolean;
  /** place roadworks (off by default) */
  roadworks?: boolean | number;
  /** the driver's state: the solo globals `G` by default, so the tests see what the HUD sees */
  state?: DriverState;
}

/**
 * A headless world for driving tests: the real network in a seeded `Sim`, no AI traffic and no incidents unless asked
 * for, and a starter rig (no trailer yet, no upgrades, a full tank) waiting at the first gate of station `at`. The solo
 * `WorldScene` is attached around it with Phaser stubbed (load `test-phaser` with
 * `vi.mock('phaser', async () => (await import('./test-phaser')).phaserStub)`), so what the HUD and the map read from
 * the scene is what the simulation holds.
 */
export function headlessWorld(at: string, opts: HeadlessOptions = {}) {
  vi.stubGlobal('window', {});
  const sim = new Sim({ seed: opts.seed ?? 7, roadworks: opts.roadworks ?? false });
  if (!opts.traffic) { sim.traffic.localT = Infinity; sim.traffic.spawnT.fill(Infinity); }
  if (!opts.incidents) sim.inc.spawnT = sim.inc.stopT = Infinity;
  const net = sim.net, station = net.byId[at];
  const st = opts.state ?? G;
  if (st === G) resetState(G);
  const driver = sim.addDriver('test', st, station);
  if (opts.traffic) sim.populate();
  const scene = new WorldScene();
  scene.attach(sim); scene.attachDriver(driver);
  scene.favours = { prompt: () => '', onExit() {}, onDocked() {}, act() {}, update() {}, draw() {} } as any;
  vi.spyOn(scene as any, 'drawRoute').mockImplementation(() => {});
  vi.spyOn(scene as any, 'buildUnits').mockImplementation(() => {});
  vi.spyOn(scene as any, 'addVis').mockImplementation(() => {});
  vi.spyOn(scene as any, 'drawPax').mockImplementation(() => {});
  driver.veh.gfx = {};
  return { scene, sim, driver, net, station, player: driver.veh };
}
export type Headless = ReturnType<typeof headlessWorld>;

/** the first contract the job board at `from` offers to deliver to station `toId`, in the starter rig's cargo class */
export function boardContract(scene: WorldScene, from: Station, toId: string): Job {
  // the board shuffles its destinations; put the wanted one first for this board only
  const shuffle = vi.spyOn(scene.sim.rng, 'shuffle').mockImplementation(<T,>(a: readonly T[]) => [...a].sort((x, y) => Number((y as { id: string }).id === toId) - Number((x as { id: string }).id === toId)));
  const job = scene.makeJobs(from)[0];
  shuffle.mockRestore();
  job.cls = 0;
  return job;
}

/** drive at the posted limit: pick the speed setting for the lowest limit within braking distance ahead */
export function holdLimit(scene: WorldScene) {
  const p = scene.player, ahead = scene.net.place(p.seg, p.s + 450), st = scene.driver.st;
  st.braking = false;
  st.speedSet = Math.min(p.seg.limitAt(p.s), ahead.seg.limitAt(ahead.s));
}

/** one step of the world: what the driver does (`drive`), then the simulation, then the scene applies the events */
export function tick(scene: WorldScene, drive: (scene: WorldScene) => void = () => {}, dt = STEP) {
  drive(scene);
  scene.sim.step(dt);
  scene.drainEvents();
}

/** step for up to `seconds`, stopping early once `until` holds; returns whether it did */
export function stepUntil(scene: WorldScene, seconds: number, until?: () => boolean, drive: (scene: WorldScene) => void = () => {}) {
  for (let t = 0; t < seconds; t += STEP) {
    tick(scene, drive);
    if (until?.()) return true;
  }
  return false;
}

/** put the rig somewhere on the road, driving, as if it had got there itself */
export function placeRig(scene: WorldScene, seg: Seg, s: number, v = 215, lane = seg.lanes - 1) {
  const p = scene.player;
  p.seg = seg; p.s = s; p.lane = lane; p.lat = seg.laneLat(lane); p.v = v; p.pend = null; p.sig = 0; p.state = 'drive';
  p.resetTrail(); p.prevSeg = null; p.prevS = 0; p.enterS = s;
  scene.driver.pstate = 'drive'; scene.driver.station = null;
  scene.driver.st.mode = 'drive'; scene.driver.st.braking = false; scene.driver.st.speedSet = 3;
  scene.computeRoute(false);
}

/** a map point just beside a road's forward carriageway, a fraction `f` of the way along it */
export function onRoad(net: Network, name: string, f: number) {
  const rd = net.roads.find((r) => r.name === name)!, at = net.place(rd.f[0], rd.fLen * f), q = at.seg.path.at(at.s);
  return { x: q.x + 20, y: q.y + 10 };
}

/** collect the events of a driver as they happen */
export function recordEvents(driver: Driver): SimEvent[] {
  const out: SimEvent[] = [];
  const emit = driver.emit.bind(driver);
  driver.emit = (e) => { out.push(e); emit(e); };
  return out;
}
