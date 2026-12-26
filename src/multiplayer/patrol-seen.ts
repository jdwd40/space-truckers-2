/**
 * How many police ships a driver has around them (#62): the measure the AI patrol roster is sized by. Two scripted
 * drivers haul contracts; once a second the police ships within sight (1200) and within the snapshot radius of each
 * rig are counted. `npx esbuild` this file and run it with the seconds to drive.
 */
import type { SimEvent } from '../sim/sim';
import { Authority } from './authority';
import { LocalNet } from './link';
import { netBot } from './netbot';
import { LIMITS } from './protocol';
import { PATROL_AI } from '../patrols';

export function policeSeen(seed: number, seconds: number, opts: ConstructorParameters<typeof Authority>[0] = {}, warm = 120) {
  const authority = new Authority({ seed, roadworks: true, ...opts });
  const net = new LocalNet(authority);
  const starts = ['terra', 'vesta'];
  const clients = ['ada', 'bo'].map((n, i) => net.connect(`a-${n}`, n, { rttMs: 60, station: starts[i] }));
  const bots = clients.map((_, i) => netBot(starts[1 - i]));
  let sight = 0, aoi = 0, any = 0, samples = 0, world = 0, next = 1;
  net.run(seconds, 1 / 30, () => {
    clients.forEach((c, i) => { const ev: SimEvent[] = c.driver.drain(); c.sim.events.length = 0; bots[i](c, ev); });
    if (net.t < next) return;
    next += 1;
    if (net.t < warm) return;
    const tr = authority.sim.traffic, cops = tr.vs.filter((v) => v.type === 'police' && !v.dead);
    world += cops.length;
    for (const p of tr.players) {
      const d = cops.map((v) => Math.hypot(v.x - p.x, v.y - p.y));
      const s = d.filter((x) => x < 1200).length;
      sight += s; aoi += d.filter((x) => x < LIMITS.aoiRadius).length; if (s) any++;
      samples++;
    }
  });
  const r = (x: number) => Math.round(x * 1000) / 1000;
  const cov = authority.patrols.coverage();
  return { seed, seconds, units: authority.patrols.states().length, worstS: cov.worstS, meanS: cov.meanS, stats: authority.patrols.stats, inSight: r(sight / samples), inRadius: r(aoi / samples), shareOfTimeInSight: r(any / samples), inWorld: r(world / (samples / 2)) };
}

if (process.argv[1]?.includes('patrol-seen')) {
  const seconds = Number(process.argv[2] ?? 300);
  const fleet = process.argv[3] === undefined ? undefined : Number(process.argv[3]);
  if (process.argv[4]) (PATROL_AI as { perDriver: number }).perDriver = Number(process.argv[4]);
  for (const seed of (process.argv[5] ?? '11,23').split(',').map(Number)) console.log(JSON.stringify(policeSeen(seed, seconds, { patrols: fleet })));
}
