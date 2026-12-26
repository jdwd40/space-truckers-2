/**
 * What queues at roadworks look like in ordinary traffic, and how many queue calls dispatch opens for them (#71).
 * Traffic only exists near drivers, so a driver is parked on the other carriageway beside each of up to four sites.
 * Every second, for each site, the ships in the running lanes within `DISPATCH.queueBack` behind the closure are
 * counted by speed. `npm run mp:queues -- <seconds> <seeds>`.
 */
import { DISPATCH } from '../dispatch';
import { put } from '../sim/patrol-testkit';
import { Rng } from '../sim/rng';
import { Authority } from './authority';
import { LocalNet } from './link';


export function queueRun(seed: number, seconds: number) {
  const rng = new Rng(seed * 7919 + 1);
  const a = new Authority({ seed, roadworks: true, patrols: 0, crimeEntropy: () => Math.floor(rng.next() * 4294967296), intelEntropy: () => Math.floor(rng.next() * 4294967296) });
  const net = new LocalNet(a), world = a.sim.net;
  const sites = a.sim.works.sites.slice(0, 4);
  sites.forEach((site, i) => {
    net.connect(`w-${i}`, `watch${i}`, { rttMs: 60, station: 'kestrel' });
    const d = a.seat(`w-${i}`)!.driver, p = site.seg.path.at(site.s0 - 700), own = new Set(world.carriageway(site.seg));
    let best: { seg: typeof site.seg; s: number; d: number } | null = null;
    for (const seg of world.segs) {
      if (seg.kind !== 'motorway' || own.has(seg)) continue;
      const n = seg.path.nearest(p.x, p.y);
      if (!best || n.d < best.d) best = { seg, s: n.s, d: n.d };
    }
    put(d, best!.seg, best!.s, 0, 0, 0);
    d.st.braking = true;
  });
  // every candidate rule (ships, under what speed, for how long), per site: the calls it would have opened, with
  // `DISPATCH.againS` between two at one site. Seconds when something other than the works holds traffic up do not count
  const rules = [3, 4, 5].flatMap((n) => [80, 120, 160, 200].flatMap((v) => [8, 12, 20].map((secs) => ({ n, v, secs }))));
  const state = sites.map(() => rules.map(() => ({ run: 0, last: -Infinity, calls: 0 })));
  const total = sites.map(() => ({ sum: 0, n: 0, caused: 0 }));
  let next = 1;
  net.run(seconds, 1 / 30, () => {
    if (net.t < next) return;
    next += 1;
    sites.forEach((site, i) => {
      const speeds: number[] = [];
      for (const { seg, off } of world.span(site.seg, site.s0 - DISPATCH.queueBack, site.s0)) {
        for (const v of seg.veh) {
          const s = off + v.s;
          if (v.dead || v.isPlayer || v.lane < 0 || v.lane >= seg.lanes || v.state !== 'drive' || s <= site.s0 - DISPATCH.queueBack || s >= site.s0) continue;
          speeds.push(v.v);
        }
      }
      const caused = a.dispatch.caused(site);
      total[i].sum += speeds.length; total[i].n++; if (caused) total[i].caused++;
      rules.forEach((r, k) => {
        const st = state[i][k], on = !caused && speeds.filter((x) => x < r.v).length >= r.n;
        st.run = on ? st.run + 1 : 0;
        if (st.run >= r.secs && net.t - st.last >= DISPATCH.againS) { st.calls++; st.last = net.t; st.run = 0; }
      });
    });
  });
  return {
    seed, seconds, opened: { ...a.dispatch.stats }, queueCalls: a.dispatch.queueCalls, rules,
    sites: sites.map((site, i) => ({
      road: site.seg.road, lanes: site.seg.lanes, closed: site.lanes.length, meanShips: Math.round(total[i].sum / Math.max(1, total[i].n) * 10) / 10,
      causedS: total[i].caused, calls: state[i].map((st) => st.calls),
    })),
  };
}

const [secs, seeds] = [Number(process.argv[2] ?? 600), (process.argv[3] ?? '11').split(',').map(Number)];
for (const seed of seeds) {
  const r = queueRun(seed, secs);
  console.log(`seed ${seed}, ${secs} s: calls opened ${r.opened.opened}, of them queue calls ${r.queueCalls} (as tuned: ${DISPATCH.queueShips} ships under ${DISPATCH.queueV} for ${DISPATCH.queueS} s)`);
  for (const s of r.sites) console.log(`  ${s.road} (${s.lanes} lanes, ${s.closed} closed): mean ships behind ${s.meanShips}; ${s.causedS} s held up by something else`);
  console.log('  would-be queue calls by rule, summed over the sites (per site):');
  r.rules.forEach((rule, k) => console.log(`    ${rule.n} ships under ${rule.v} for ${rule.secs} s: ${r.sites.reduce((n, s) => n + s.calls[k], 0)} (${r.sites.map((s) => s.calls[k]).join(', ')})`));
}
