import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('phaser', async () => (await import('../test-phaser')).phaserStub);
import { Sim, STEP, type Driver, type SimEvent } from './sim';
import { bot } from './bot';
import { headlessWorld, starterState } from '../test-world';
import { G } from '../state';

/**
 * The input trace both runs follow: a driver who holds the posted limit and takes the sat-nav's exits, plus a few
 * lane changes by hand at fixed steps. The same seed, state and trace must give the same world whichever host runs it.
 */
const SEED = 2024, SECONDS = 60, STEPS = Math.round(SECONDS / STEP);
const MANUAL: Record<number, number> = { 400: -1, 700: 1, 1500: -1, 2300: 1 };
function trace(toward: string) {
  const b = bot(toward);
  return (d: Driver, step: number) => {
    b(d, step);
    if (MANUAL[step]) d.laneChange(MANUAL[step]);
  };
}

/** what one step looked like: the rig, the driver's state and everything around them that the rules decide */
function digest(d: Driver, events: SimEvent[]) {
  const p = d.veh, st = d.st, sim = d.sim, seg = p.seg;
  // segments are numbered per process, not per network: name them by their place in the network
  const segNo = (x: typeof seg) => sim.net.segs.indexOf(x);
  const closed = Array.from({ length: seg.lanes }, (_, i) => sim.traffic.laneClosed(seg, i, p.s) ? 1 : 0).join('');
  const near = sim.traffic.vs.filter((v) => !v.dead && Math.hypot(v.x - p.x, v.y - p.y) < 2500).length;
  return [
    sim.clk.toFixed(3), segNo(seg), p.s.toFixed(3), p.lane, p.pend, p.v.toFixed(3), p.state, p.trailers.join('/'),
    d.pstate, st.mode, st.speedSet, st.braking, st.pax, st.money, st.fuel.toFixed(5), st.job ? `${st.job.from}>${st.job.to}:${st.job.stage}` : '-',
    closed, near, sim.traffic.vs.length, sim.inc.list.map((i) => `${i.kind}@${segNo(i.seg)}:${i.phase}`).join(','), sim.works.sites.length,
    events.map((e) => e.kind === 'toast' ? `toast:${e.msg}` : e.kind === 'track' ? `track:${e.name}` : e.kind === 'trans' ? `trans:${e.trans.type}:${e.trans.label}` : e.kind === 'docked' ? `docked:${e.station.id}` : e.kind === 'depart' ? `depart:${segNo(e.seg)}` : e.kind === 'sfx' ? `sfx:${e.name}` : e.kind).join(';'),
  ].join('|');
}

/** the bare simulation: no scene, no Phaser, its own driver state */
function bareRun(from: string, toward: string, seed = SEED) {
  const sim = new Sim({ seed, roadworks: true });
  const d = sim.addDriver('bare', starterState(), sim.net.byId[from]);
  d.st.mode = 'board';
  sim.populate();
  const drive = trace(toward), out: string[] = [];
  for (let i = 0; i < STEPS; i++) {
    drive(d, i);
    sim.step(STEP);
    out.push(digest(d, d.drain()));
    sim.events.length = 0;
  }
  return { sim, d, out };
}

/** the solo adapter: the same simulation attached to a WorldScene with Phaser stubbed, driving the solo globals */
function adapterRun(from: string, toward: string, seed = SEED) {
  const { scene, driver: d } = headlessWorld(from, { seed, traffic: true, incidents: true, roadworks: true });
  G.mode = 'board';
  const drive = trace(toward), out: string[] = [], events: SimEvent[] = [];
  const emit = d.emit.bind(d);
  d.emit = (e) => { events.push(e); emit(e); };
  for (let i = 0; i < STEPS; i++) {
    drive(d, i);
    scene.sim.step(STEP);
    scene.drainEvents(); // the adapter applies the events to toasts, hints, the bus and the camera
    out.push(digest(d, events.splice(0)));
  }
  return { scene, d, out };
}

/** the first step at which two traces differ, with both lines, for a readable failure */
function firstDifference(a: string[], b: string[]) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) return { step: i, bare: a[i], adapter: b[i] };
  return null;
}

afterEach(() => { G.job = null; G.mode = 'title'; G.paused = false; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('headless and solo adapter parity', () => {
  it.each([['harbor', 'glacier'], ['terra', 'jove']])('runs the same seeded trace identically from %s toward %s: lane changes, traffic, collisions, roadworks, loading, docking and delivery', (from, toward) => {
    const bare = bareRun(from, toward), adapter = adapterRun(from, toward);
    expect(firstDifference(bare.out, adapter.out)).toBeNull();
    expect(adapter.out).toEqual(bare.out);
    // and the trace exercised what it claims to
    const all = bare.out.join('\n');
    expect(all).toMatch(/depart:/);
    expect(bare.sim.works.sites.length).toBeGreaterThan(0);
    expect(new Set(bare.out.map((l) => l.split('|')[3])).size).toBeGreaterThan(1); // the rig changed lane
    expect(bare.sim.traffic.vs.length).toBeGreaterThan(50);
    expect(bare.d.st.job).not.toBeNull();
  }, 120_000);

  it('replays to the same world for the same seed and diverges for another', () => {
    const a = bareRun('harbor', 'glacier'), b = bareRun('harbor', 'glacier'), c = bareRun('harbor', 'glacier', SEED + 1);
    expect(b.out).toEqual(a.out);
    expect(c.out).not.toEqual(a.out);
  }, 120_000);

  it('keeps the solo globals and the adapter in step with the driver it hosts', () => {
    const { scene, d } = adapterRun('harbor', 'glacier');
    expect(scene.driver).toBe(d);
    expect(scene.player).toBe(d.veh);
    expect(scene.traffic.player).toBe(d.veh);
    expect(d.st).toBe(G);
    expect(scene.pstate).toBe(d.pstate);
    expect(scene.clk).toBe(scene.sim.clk);
  }, 120_000);
});
