/**
 * The measured share of criminal AI cargo ships by sector (#64). Scripted drivers haul contracts from four colonies so
 * that traffic exists over much of the map; every sector's target, measured share and sample are printed at the end,
 * with the whole run's share by sector beside the last window's. `npm run mp:crime -- <seconds> <seeds>`.
 */
import type { SimEvent } from '../sim/sim';
import { Rng } from '../sim/rng';
import { CRIME, type SectorReport } from '../crime';
import { Authority } from './authority';
import { LocalNet } from './link';
import { netBot } from './netbot';

export interface ShareRun { seed: number; seconds: number; sectors: (SectorReport & { runShare: number | null; runTarget: number; runShipSeconds: number })[]; overall: number; eligibleNow: number }

export function crimeShare(seed: number, seconds: number, opts: ConstructorParameters<typeof Authority>[0] = {}, each?: (a: Authority, t: number) => void): ShareRun {
  const rng = new Rng(seed * 7919 + 1);
  const authority = new Authority({ seed, roadworks: true, crimeEntropy: () => Math.floor(rng.next() * 4294967296), ...opts });
  const net = new LocalNet(authority);
  const starts = ['terra', 'vesta', 'harbor', 'aurum'], ends = ['jove', 'ember', 'glacier', 'kestrel'];
  const clients = starts.map((s, i) => net.connect(`c-${i}`, `bot${i}`, { rttMs: 60, station: s }));
  const bots = clients.map((_, i) => netBot(ends[i]));
  const n = authority.crime.sectors.length, e = new Array(n).fill(0), g = new Array(n).fill(0), t = new Array(n).fill(0);
  let next = CRIME.beatMs / 1000, samples = 0;
  net.run(seconds, 1 / 30, () => {
    clients.forEach((c, i) => { const ev: SimEvent[] = c.driver.drain(); c.sim.events.length = 0; bots[i](c, ev); });
    each?.(authority, net.t);
    if (net.t < next) return;
    next += CRIME.beatMs / 1000; samples++;
    for (const { veh, identity } of authority.crime.all()) { const s = authority.crime.sectorAt(veh.x, veh.y); e[s]++; if (identity.guilty) g[s]++; }
    for (let i = 0; i < n; i++) t[i] += authority.crime.targetOf(i);
  });
  const r = (x: number | null) => x === null ? null : Math.round(x * 1000) / 1000;
  const sectors = authority.crime.report().map((s, i) => ({
    ...s, target: r(s.target)!, meanTarget: r(s.meanTarget)!, share: r(s.share), presence: r(s.presence)!, pressure: r(s.pressure)!,
    runShare: r(e[i] ? g[i] / e[i] : null), runTarget: r(t[i] / Math.max(1, samples))!, runShipSeconds: e[i] * CRIME.beatMs / 1000,
  }));
  const E = e.reduce((a, b) => a + b, 0);
  return { seed, seconds, sectors, overall: r(E ? g.reduce((a, b) => a + b, 0) / E : 0)!, eligibleNow: authority.crime.all().length };
}

if (process.argv[1]?.includes('crime-share')) {
  const seconds = Number(process.argv[2] ?? 1500);
  for (const seed of (process.argv[3] ?? '11,23,37').split(',').map(Number)) {
    const run = crimeShare(seed, seconds);
    console.log(`seed ${seed}, ${seconds} s: overall share ${run.overall}, eligible ships now ${run.eligibleNow}`);
    console.table(run.sectors.map((s) => ({ sector: s.sector, 'run target': s.runTarget, 'run share': s.runShare, 'run ship-s': s.runShipSeconds, 'window target': s.meanTarget, 'window share': s.share, 'window ships': s.ships, pressure: s.pressure })));
  }
}
