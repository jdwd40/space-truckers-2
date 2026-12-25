/**
 * `npm run mp:capacity [-- --seconds 60 --seed 11 --out file.json]`: the shared traffic's capacity figures (#53).
 * Seeded scripted drivers share one authoritative world in three arrangements: one driver alone, two in sight of
 * each other at the same station, and two at opposite ends of the map. For each it prints the authority's cost per
 * tick, how many ships are alive and how many of them are simulated coarsely, what each driver has around it, how
 * many ships a snapshot carries and the bytes each client is sent (raw, and deflated as the WebSocket sends them),
 * and for the pair in sight of each other how consistently they are told about the ships between them. Repeatable:
 * the world and the drivers are seeded, and time is simulated.
 */
import { writeFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { STEP } from '../sim/sim';
import { Authority } from './authority';
import { INTEREST } from './interest';
import { LocalNet } from './link';
import { netBot } from './netbot';
import type { Snap } from './protocol';

export interface DriverFigures {
  name: string; seg: string;
  /** ships within the view radius, the inner interest radius and the outer one */
  near1600: number; nearInner: number; nearOuter: number;
  /** ships per snapshot, and bytes per second sent to this client */
  snapVehMean: number; snapVehMax: number; kBps: number; kBpsDeflated: number; maxSnapBytes: number;
}
export interface CapacityFigures {
  label: string; seconds: number; ticks: number;
  msPerTick: number; realTimeShare: number;
  live: number; local: number; far: number; durable: number;
  drivers: DriverFigures[];
  /** the two drivers' distance apart, and of the ships within the inner radius of both rigs how many each was not told about */
  apart?: number; sharedInner?: number; missing?: [number, number];
}

const r1 = (x: number) => Math.round(x * 10) / 10;
const r3 = (x: number) => Math.round(x * 1000) / 1000;

export function measureCapacity(label: string, stations: string[], seconds: number, seed = 11): CapacityFigures {
  const authority = new Authority({ seed, roadworks: true });
  const net = new LocalNet(authority);
  const keys = stations.map((_, i) => `acct-${i}`);
  const clients = stations.map((st, i) => net.connect(keys[i], `d${i}`, { rttMs: 100, station: st }));
  const bots = clients.map(() => netBot('vesta'));
  const raw = keys.map(() => 0), packed = keys.map(() => 0), sampled = keys.map(() => 0), n = keys.map(() => 0), vehN = keys.map(() => [] as number[]);
  net.tap = (key, text) => {
    const i = keys.indexOf(key);
    raw[i] += text.length; n[i]++;
    if (text.startsWith('{"t":"snap"')) vehN[i].push((JSON.parse(text) as Snap).vehs.length);
    // every tenth message deflated on its own: a conservative estimate of what the WebSocket's compression sends
    if (n[i] % 10 === 0) { sampled[i] += text.length; packed[i] += deflateRawSync(text).length; }
  };
  let stepMs = 0, steps = 0;
  const step = authority.step.bind(authority);
  authority.step = () => { const t0 = performance.now(); step(); stepMs += performance.now() - t0; steps++; };
  net.run(0.5);
  net.run(seconds, 1 / 60, () => clients.forEach((c, i) => bots[i](c, c.driver.drain())));
  const tr = authority.sim.traffic;
  const live = tr.vs.filter((v) => !v.dead && !v.isPlayer);
  const count = (x: number, y: number, r: number) => live.filter((v) => Math.hypot(v.x - x, v.y - y) < r).length;
  const rigs = keys.map((k) => authority.seat(k)!.driver.veh);
  const drivers: DriverFigures[] = rigs.map((p, i) => ({
    name: `d${i}`, seg: p.seg.name,
    near1600: count(p.x, p.y, 1600), nearInner: count(p.x, p.y, INTEREST.inner), nearOuter: count(p.x, p.y, INTEREST.outer),
    snapVehMean: Math.round(vehN[i].reduce((a, b) => a + b, 0) / Math.max(1, vehN[i].length)), snapVehMax: Math.max(0, ...vehN[i]),
    kBps: r1(raw[i] / 1000 / (seconds + 0.5)), kBpsDeflated: r1(raw[i] / 1000 / (seconds + 0.5) * (packed[i] / Math.max(1, sampled[i]))),
    maxSnapBytes: clients[i].stats.maxSnapBytes,
  }));
  const out: CapacityFigures = {
    label, seconds, ticks: steps, msPerTick: r3(stepMs / steps), realTimeShare: r3(stepMs / steps / (STEP * 1000)),
    live: live.length, local: live.filter((v) => v.local).length, far: live.filter((v) => v.far).length, durable: live.filter((v) => tr.durableOf(v)).length,
    drivers,
  };
  if (rigs.length === 2) {
    const [a, b] = rigs;
    out.apart = Math.round(Math.hypot(a.x - b.x, a.y - b.y));
    const sent = keys.map((k) => new Set(authority.snapshot(authority.seat(k)!).vehs.map((t) => t[0])));
    const both = live.filter((v) => Math.hypot(v.x - a.x, v.y - a.y) < INTEREST.inner && Math.hypot(v.x - b.x, v.y - b.y) < INTEREST.inner);
    out.sharedInner = both.length;
    out.missing = [both.filter((v) => !sent[0].has(v.id)).length, both.filter((v) => !sent[1].has(v.id)).length];
  }
  return out;
}

export const ARRANGEMENTS: [string, string[]][] = [
  ['one driver, Terra Nova', ['terra']],
  ['two drivers in sight of each other, Terra Nova', ['terra', 'terra']],
  ['two drivers at opposite ends, Terra Nova and Glacier', ['terra', 'glacier']],
];

const isMain = typeof process !== 'undefined' && process.argv[1] && /capacity\.(ts|mjs|js)$/.test(process.argv[1]);
if (isMain) {
  const args = process.argv.slice(2);
  const opt = (k: string, d: string) => { const i = args.indexOf(`--${k}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
  const seconds = Number(opt('seconds', '60')), seed = Number(opt('seed', '11')), file = opt('out', '');
  const results = ARRANGEMENTS.map(([label, stations]) => measureCapacity(label, stations, seconds, seed));
  console.log(`shared traffic capacity, ${seconds} s simulated per arrangement, seed ${seed}; interest inner ${INTEREST.inner}, outer ${INTEREST.outer} every ${INTEREST.outerEvery}, cap ${INTEREST.cap}`);
  for (const r of results) {
    console.log(`\n${r.label}: ${r.msPerTick} ms/tick (${Math.round(r.realTimeShare * 100)}% of real time), ${r.live} ships alive (${r.local} local, ${r.far} coarse, ${r.durable} durable)`);
    const head = ['driver', 'on', 'near 1.6 km', `inner ${INTEREST.inner}`, `outer ${INTEREST.outer}`, 'snap ships', 'max', 'kB/s', 'deflated', 'max snap B'];
    const rows = r.drivers.map((d) => [d.name, d.seg, d.near1600, d.nearInner, d.nearOuter, d.snapVehMean, d.snapVehMax, d.kBps, d.kBpsDeflated, d.maxSnapBytes]);
    const w = head.map((h, i) => Math.max(h.length, ...rows.map((x) => String(x[i]).length)));
    const line = (x: (string | number)[]) => x.map((c, i) => String(c).padStart(w[i])).join('  ');
    console.log(line(head));
    for (const x of rows) console.log(line(x));
    if (r.apart !== undefined) console.log(`rigs ${r.apart} apart; ships within ${INTEREST.inner} of both: ${r.sharedInner}, missing from either driver's snapshot: ${r.missing!.join(' / ')}`);
  }
  if (file) { writeFileSync(file, JSON.stringify(results, null, 2)); console.log(`written ${file}`); }
}
