/// <reference types="node" />
/**
 * The headless host: runs the simulation in plain Node with scripted drivers and prints what happened. No browser, no
 * Phaser. Build and run it with `npm run sim:headless` (arguments: seconds to simulate, seed, number of drivers).
 *
 *   npm run sim:headless -- 300 42 2
 */
import { Sim, STEP, newDriverState, type SimEvent } from './sim';
import { bot } from './bot';

const [secondsArg, seedArg, driversArg] = process.argv.slice(2);
const seconds = Number(secondsArg ?? 120), seed = Number(seedArg ?? 1), nDrivers = Math.max(1, Math.min(8, Number(driversArg ?? 2)));

const sim = new Sim({ seed });
const starts = ['harbor', 'terra', 'glacier', 'kestrel', 'jove', 'vesta', 'ember'];
const drivers = Array.from({ length: nDrivers }, (_, i) => {
  const st = newDriverState(); st.fuel = 1; st.deliveries = 1; st.mode = 'drive';
  const d = sim.addDriver(`driver-${i + 1}`, st, sim.net.byId[starts[i % starts.length]]);
  // the board is a presentation event: the bot accepts straight from the driver's own job list
  d.st.mode = 'board';
  return d;
});
sim.populate();
const bots = drivers.map(() => bot());
const log: { t: number; who: string; what: string }[] = [];
const counts: Record<string, number> = {};
const note = (d: { id: string }, e: SimEvent) => {
  if (e.kind === 'docked' || e.kind === 'depart' || e.kind === 'police' || e.kind === 'trans' && e.trans.type === 'exit' || e.kind === 'track' && (e.name === 'bump' || e.name === 'death' || e.name === 'levelComplete' || e.name === 'levelStart')) {
    const what = e.kind === 'track' ? e.name : e.kind === 'trans' ? `exit ${e.trans.label}` : e.kind === 'docked' ? `docked ${e.station.name}` : e.kind === 'depart' ? `depart ${e.seg.road}` : e.kind;
    log.push({ t: Math.round(sim.clk * 10) / 10, who: d.id, what });
    counts[what.split(' ')[0]] = (counts[what.split(' ')[0]] ?? 0) + 1;
  }
};
const t0 = performance.now();
let ticks = 0, worst = 0;
const total = Math.round(seconds / STEP);
for (let n = 0; n < total; n++) {
  drivers.forEach((d, i) => bots[i](d, ticks));
  const a = performance.now();
  sim.step(STEP);
  worst = Math.max(worst, performance.now() - a);
  for (const d of drivers) for (const e of d.drain()) note(d, e);
  sim.events.length = 0;
  ticks++;
}
const wall = performance.now() - t0;
const out = {
  seed, seconds, drivers: drivers.map((d) => ({ id: d.id, road: d.veh.seg.road, pstate: d.pstate, money: Math.round(d.st.money), deliveries: d.st.deliveries - 1, job: d.st.job ? `${d.st.job.from}>${d.st.job.to}` : null })),
  ships: sim.traffic.vs.filter((v) => !v.dead).length,
  incidents: sim.inc.list.length,
  roadworks: sim.works.sites.length,
  counts,
  ticks, tickMeanMs: Math.round((wall / ticks) * 1000) / 1000, tickWorstMs: Math.round(worst * 100) / 100,
  log: log.slice(0, 40),
};
console.log(JSON.stringify(out, null, 2));
