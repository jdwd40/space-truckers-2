import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('phaser', async () => (await import('../test-phaser')).phaserStub);
import { Sim, STEP, type Driver, type SimEvent } from './sim';
import type { Layby, Seg } from '../network';
import type { WorldScene } from '../world';
import { headlessWorld, starterState } from '../test-world';
import { G, UP, load, save } from '../state';

/**
 * One scripted run from Harbor Prime to Kestrel Station along Harbor Run, in a world full of seeded traffic,
 * incidents and roadworks. On the way the driver pulls into a lay-by and loads the hitch-hikers waiting there, then
 * runs into a ship stopped dead in its lane, waits for the crew, is released, docks at Kestrel and delivers. The same
 * seed, the same inputs and the same frames must give the same world whether the bare `Sim` runs it or the solo
 * `WorldScene` does, through the scene's own inputs and frame advance.
 */
const SEED = 2024, FROM = 'harbor', TO = 'kestrel', LAYBY = 'Harbor Run lay-by 2', MAX_SECONDS = 420;

/** what a driver can do: the solo scene's inputs, or the same calls on a bare driver */
type Input = { kind: 'speed'; k: number } | { kind: 'lane'; d: number } | { kind: 'accept'; to: string };
interface Host { driver: Driver; apply(i: Input): void; frame(): void }

/**
 * The contract the board offers to `to` (the board is shuffled from the seed; both hosts draw the same). When the seed's
 * board does not offer that run, its first open contract is re-aimed at `to`, sized by the legal route, so the scenario
 * drives the road it claims whatever the traffic seeded before the board was drawn.
 */
function contract(d: Driver, to: string) {
  const here = d.station!, jobs = d.makeJobs(here), open = jobs.filter((j) => j.from === here.id && !j.locked);
  const offered = open.find((j) => j.to === to);
  if (offered) return offered;
  const base = open[0] ?? jobs[0], trip = d.sim.legalRoutes[`${here.id}>${to}`];
  return { ...base, id: `${here.id}-${to}`, to, dist: trip.distance, target: Math.max(base.target, trip.time * 2 + 600) };
}

/** the script: what the driver does each step, from what it can see of its own rig */
function script() {
  const state = { accepted: false, armed: false, parkedAt: -1, loaded: false, crashed: false, blocker: null as unknown };
  return (host: Host, step: number) => {
    const d = host.driver, p = d.veh, st = d.st, sim = d.sim;
    if (!state.accepted) { host.apply({ kind: 'accept', to: TO }); state.accepted = true; return; }
    if (st.mode !== 'drive' || p.state === 'crashed') return;
    const lb = sim.net.laybys.find((l) => l.name === LAYBY)!;
    // pull into the lay-by: move for its exit lane from the edge lane as it comes up
    if (!state.armed && p.seg === lb.seg && p.lane === p.seg.lanes - 1 && !d.armed && p.pend === null && lb.aux.s0 - p.s < 1000 && lb.aux.s0 - p.s > 300) { host.apply({ kind: 'lane', d: 1 }); state.armed = true; return; }
    if (d.pstate === 'park') return;
    if (d.pstate === 'parked') {
      if (state.parkedAt < 0) state.parkedAt = step;
      if (step - state.parkedAt < 150) return; // let the passengers climb aboard
      state.loaded = true;
    }
    // once out of the lay-by and up to speed: a ship stopped dead in the lane just ahead
    if (state.loaded && !state.crashed && p.lane >= 0 && p.lane < p.seg.lanes && p.s > lb.aux.s1 + 400 && p.v > 150 && d.pstate === 'drive') {
      const o = sim.traffic.add('van', p.seg, p.s + 14, p.lane, 0);
      o.vDes = 0; o.aMax = 0; o.age = 10;
      state.blocker = o; state.crashed = true;
    }
    // hold the lowest posted limit within braking distance
    const ahead = sim.net.place(p.seg, p.s + 450);
    const k = Math.min(p.seg.limitAt(p.s), ahead.seg.limitAt(ahead.s));
    if (d.pstate === 'drive' && (st.speedSet !== k || st.braking)) host.apply({ kind: 'speed', k });
    else if (d.pstate === 'parked') host.apply({ kind: 'speed', k }); // pull out
  };
}

/** what one step looked like: the rig, the driver's state and everything around them that the rules decide */
function digest(d: Driver, events: SimEvent[]) {
  const p = d.veh, st = d.st, sim = d.sim, seg = p.seg;
  // segments are numbered per process, not per network: name them by their place in the network
  const segNo = (x: Seg) => sim.net.segs.indexOf(x);
  const closed = Array.from({ length: seg.lanes }, (_, i) => sim.traffic.laneClosed(seg, i, p.s) ? 1 : 0).join('');
  const near = sim.traffic.vs.filter((v) => !v.dead && Math.hypot(v.x - p.x, v.y - p.y) < 2500).length;
  return [
    sim.clk.toFixed(3), segNo(seg), p.s.toFixed(3), p.lane, p.pend, p.v.toFixed(3), p.state, p.trailers.join('/'),
    d.pstate, st.mode, st.speedSet, st.braking, st.pax, st.money, st.deliveries, st.fuel.toFixed(5), st.job ? `${st.job.from}>${st.job.to}:${st.job.stage}:${st.job.target.toFixed(2)}` : '-',
    closed, near, sim.traffic.vs.length, sim.inc.list.map((i) => `${i.kind}@${segNo(i.seg)}:${i.phase}:${i.cas.length}`).join(','), sim.works.sites.length,
    seg.blocks.length, events.map(label).join(';'),
  ].join('|');
}
function label(e: SimEvent): string {
  switch (e.kind) {
    case 'toast': return `toast:${e.msg}`;
    case 'track': return `track:${e.name}`;
    case 'trans': return `trans:${e.trans.type}:${e.trans.label}`;
    case 'docked': return `docked:${e.station.id}`;
    case 'depart': return `depart:${e.seg.road}`;
    case 'sfx': return `sfx:${e.name}`;
    case 'board': return `board:${e.station.id}:${e.jobs.length}:${e.result ? e.result.pay : '-'}`;
    case 'paxChanged': return `pax:${e.layby.name}:${e.layby.waiting}`;
    default: return e.kind;
  }
}

/**
 * Roadworks on Harbor Run beyond the lay-by, closing the inside lane, so the run passes a site whatever the seed placed:
 * on the first of a few stretches the seeded sites have left free. Both hosts share the seed, so they pick the same one.
 */
function worksOnTheWay(sim: Sim) {
  const seg = sim.net.roads.find((r) => r.name === 'Harbor Run')!.f[0];
  if (sim.works.sites.some((site) => site.seg === seg && site.s0 > 4100)) return; // the seed already put one there
  for (const s0 of [5800, 7200, 4400]) if (sim.works.add(seg, s0, s0 + 800, [0])) return;
  throw new Error('no room for the roadworks on Harbor Run');
}

/** the bare simulation: no scene, no Phaser, its own driver state, stepping exactly STEP */
function bareHost(): Host {
  const sim = new Sim({ seed: SEED, roadworks: true });
  const driver = sim.addDriver('bare', starterState(), sim.net.byId[FROM]);
  driver.st.mode = 'board';
  sim.populate();
  worksOnTheWay(sim);
  return {
    driver,
    apply(i) { if (i.kind === 'speed') driver.setSpeed(i.k); else if (i.kind === 'lane') driver.laneChange(i.d); else driver.acceptJob(contract(driver, i.to)); },
    frame() { sim.step(STEP); driver.drain(); sim.events.length = 0; },
  };
}

/** the solo adapter: the scene's public inputs and its frame advance, at 20 ms frames, driving the solo globals */
function adapterHost(): Host & { scene: WorldScene } {
  const { scene, driver } = headlessWorld(FROM, { seed: SEED, traffic: true, incidents: true, roadworks: true });
  worksOnTheWay(scene.sim);
  G.mode = 'board';
  return {
    scene, driver,
    apply(i) { if (i.kind === 'speed') scene.setSpeed(i.k); else if (i.kind === 'lane') scene.laneChange(i.d); else scene.acceptJob(contract(driver, i.to)); },
    frame() { scene.advance(0.02); },
  };
}

/** run the script on a host until the contract is delivered (or MAX_SECONDS pass), recording every step */
function run(host: Host) {
  const d = host.driver, act = script(), out: string[] = [], events: SimEvent[] = [], seen: string[] = [];
  const emit = d.emit.bind(d);
  d.emit = (e) => { events.push(e); seen.push(label(e)); emit(e); };
  let crashed = false, delivered = -1;
  for (let i = 0; i < MAX_SECONDS / STEP && delivered < 0; i++) {
    act(host, i);
    host.frame();
    if (d.veh.state === 'crashed') crashed = true;
    if (d.st.deliveries > 1) delivered = i;
    out.push(digest(d, events.splice(0)));
  }
  return { out, seen, crashed, delivered, seconds: d.sim.clk };
}

/** the first step at which two traces differ, with both lines, for a readable failure */
function firstDifference(a: string[], b: string[]) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) return { step: i, bare: a[i], adapter: b[i] };
  return null;
}

afterEach(() => { G.job = null; G.mode = 'title'; G.paused = false; G.pax = 0; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('headless and solo adapter parity', () => {
  it('runs the same seeded scenario identically through the bare Sim and through the scene: lane changes, traffic, a collision, roadworks, lay-by loading, docking and delivery', () => {
    const bare = run(bareHost()), adapter = run(adapterHost());
    expect(firstDifference(bare.out, adapter.out)).toBeNull();
    expect(adapter.out).toEqual(bare.out);
    // the scenario did what it claims, on both sides
    for (const r of [bare, adapter]) {
      const all = r.seen.join('\n');
      expect(all).toMatch(/depart:Harbor Run/);
      expect(all).toMatch(/^pax:Harbor Run lay-by 2:/m); // hitch-hikers boarded at the lay-by
      expect(all).toMatch(/climbed aboard/);
      expect(r.crashed).toBe(true); // the collision
      expect(all).toMatch(/track:death/);
      expect(all).toMatch(/All fixed — back on the road/); // released by the crew
      expect(all).toMatch(/docked:kestrel/);
      expect(all).toMatch(/track:levelComplete/); // delivered
      expect(all).toMatch(/dropped off at Kestrel Station/); // and the passengers paid
      expect(r.delivered).toBeGreaterThan(0);
    }
    const d = bare.out[bare.out.length - 1].split('|');
    expect(Number(d[14])).toBe(2); // deliveries
    expect(Number(d[13])).toBeGreaterThan(0); // paid
    expect(new Set(bare.out.map((l) => l.split('|')[3])).size).toBeGreaterThan(1); // the rig changed lane
    expect(bare.out.some((l) => /\w+@\d+:/.test(l.split('|')[20]))).toBe(true); // incidents were about
    expect(bare.out.some((l) => Number(l.split('|')[22]) > 0)).toBe(true); // the rig drove a road with lanes closed on it
  }, 300_000);

  it('replays to the same world for the same seed and diverges for another', () => {
    const a = run(bareHost()), b = run(bareHost());
    expect(b.out).toEqual(a.out);
    const sim = new Sim({ seed: SEED + 1, roadworks: true });
    const driver = sim.addDriver('other', starterState(), sim.net.byId[FROM]);
    driver.st.mode = 'board'; sim.populate(); worksOnTheWay(sim);
    const c = run({ driver, apply(i) { if (i.kind === 'speed') driver.setSpeed(i.k); else if (i.kind === 'lane') driver.laneChange(i.d); else driver.acceptJob(contract(driver, i.to)); }, frame() { sim.step(STEP); driver.drain(); sim.events.length = 0; } });
    expect(c.out).not.toEqual(a.out);
  }, 300_000);

  it('keeps the solo globals and the adapter in step with the driver it hosts', () => {
    const host = adapterHost(), { scene, driver: d } = host, act = script();
    for (let i = 0; i < 200; i++) { act(host, i); host.frame(); }
    expect(scene.driver).toBe(d);
    expect(scene.player).toBe(d.veh);
    expect(scene.traffic.player).toBe(d.veh);
    expect(d.st).toBe(G);
    expect(scene.pstate).toBe(d.pstate);
    expect(scene.clk).toBe(scene.sim.clk);
    expect(G.job?.to).toBe(TO);
  });
});

describe('the solo adapter', () => {
  it('pauses the world with G.paused: no frame advances the clock, the rig or the traffic, and it resumes where it was', () => {
    const host = adapterHost(), { scene } = host, act = script();
    for (let i = 0; i < 300; i++) { act(host, i); host.frame(); }
    const snap = () => ({ clk: scene.clk, s: scene.player.s, v: scene.player.v, vs: scene.traffic.vs.map((v) => v.s), pending: scene.pending.map((q) => q.t) });
    const before = snap();
    G.paused = true;
    for (let i = 0; i < 120; i++) scene.update(i * 16, 16);
    expect(snap()).toEqual(before);
    G.paused = false;
    scene.advance(0.02);
    expect(scene.clk).toBeCloseTo(before.clk + STEP, 9);
    expect(scene.player.s).toBeGreaterThan(before.s);
  });

  it('loads the legacy spacetrucker-v1 profile into the driver it hosts and saves it back in the same shape', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) });
    const legacy = { money: 1234, earned: 5678, deliveries: 9, hints: { crash: true }, up: { tank: 1, bumper: 2, cab: 3 } };
    store.set('spacetrucker-v1', JSON.stringify(legacy));
    const { scene, driver } = headlessWorld(FROM, { seed: SEED });
    const stock = driver.veh.aMax;
    load();
    scene.applyUpgrades();
    // the driver's state is the solo globals: the profile is what the rules now see
    expect(driver.st).toBe(G);
    expect([driver.st.money, driver.st.earned, driver.st.deliveries]).toEqual([1234, 5678, 9]);
    expect(driver.st.up).toBe(UP);
    expect(driver.st.up).toEqual({ tank: 1, bumper: 2, cab: 3 });
    expect(driver.veh.aMax).toBeGreaterThan(stock); // the cab upgrade reached the rig
    expect(driver.bumper()).toBe(2);
    // a save the rules ask for writes the same record the legacy UI reads
    driver.emit({ kind: 'save' });
    scene.drainEvents();
    const saved = JSON.parse(store.get('spacetrucker-v1')!);
    expect(Object.keys(saved).sort()).toEqual(Object.keys(legacy).sort());
    expect(saved).toEqual(legacy);
    save();
    expect(JSON.parse(store.get('spacetrucker-v1')!)).toEqual(legacy);
  });
});
