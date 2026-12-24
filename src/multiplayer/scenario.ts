/**
 * The shared-drive scenario (#48) the tests and `npm run mp:evidence` run: two drivers, each on their own client
 * behind a link with a given round trip, driving contracts in one authoritative world. It records, per client, how far
 * the predicted rig was from the authority's, how often it was corrected, overruled or put back, the bytes it was
 * sent, what it drove through (merges, turns, queues, docking), and how closely each client's view of the other's
 * rig matched that driver's own.
 */
import { STEP, type SimEvent } from '../sim/sim';
import { Authority } from './authority';
import { LocalNet } from './link';
import { netBot } from './netbot';
import type { NetClient } from './client';

export interface ScenarioOptions {
  rttMs: number;
  jitterMs?: number;
  seconds: number;
  seed?: number;
  /** where each driver starts */
  starts?: [string, string];
  /** the station each driver's first contract should go to, when offered */
  toward?: string;
  /** sees every message sent to a client, as text */
  tap?: (key: string, raw: string) => void;
}

export interface DriverReport {
  name: string;
  /** prediction error at each snapshot, road units: mean, 95th and 99th percentile, worst */
  err: { mean: number; p95: number; p99: number; max: number; samples: number };
  corrections: number; overrules: number; hard: number; refused: number;
  /** what this driver's rig did, from the authority's events */
  merges: number; exits: number; docked: number; delivered: number; queueBrakes: number;
  kBps: number; maxSnapBytes: number;
  /** how far this client drew the other driver's rig from where that driver's own client had it, world units */
  peerGap: { p95: number; max: number; samples: number };
}

const pct = (xs: number[], f: number) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * f))]; };
const r2 = (x: number) => Math.round(x * 100) / 100;

export function runScenario(o: ScenarioOptions) {
  const authority = new Authority({ seed: o.seed ?? 11, roadworks: true });
  const net = new LocalNet(authority);
  net.tap = o.tap ?? null;
  const starts = o.starts ?? ['terra', 'terra'];
  const names = ['ada', 'bo'];
  const clients: NetClient[] = names.map((n) => net.connect(`a-${n}`, n, { rttMs: o.rttMs, jitterMs: o.jitterMs, station: starts[names.indexOf(n)] }));
  const bots = clients.map(() => netBot(o.toward ?? 'vesta'));
  const counts = clients.map(() => ({ merges: 0, exits: 0, docked: 0, delivered: 0, queueBrakes: 0 }));
  const peer = clients.map(() => [] as number[]);
  const queueState = clients.map(() => false);
  net.run(0.5);
  net.run(o.seconds, 1 / 60, () => {
    clients.forEach((c, i) => {
      const events: SimEvent[] = c.driver.drain();
      for (const e of events) {
        if (e.kind === 'trans') { if (e.trans.type === 'merge') counts[i].merges++; else if (e.trans.type === 'exit') counts[i].exits++; }
        if (e.kind === 'docked') counts[i].docked++;
        if (e.kind === 'board' && e.result) counts[i].delivered++;
      }
      c.sim.events.length = 0;
      bots[i](c, events);
      // braking in a queue: the rig slowing hard behind a ship that is itself nearly stopped
      const p = c.driver.veh;
      const inQueue = p.leadGap < 120 && p.leadV < 40 && p.acc < -60 && p.v > 15;
      if (inQueue && !queueState[i]) counts[i].queueBrakes++;
      queueState[i] = inQueue;
      // the other driver's rig as this client draws it, against that driver's own prediction
      const other = clients[1 - i], ghost = c.vehicle(other.you.id);
      if (ghost && Math.abs(c.ct - other.ct) < 0.02) peer[i].push(Math.hypot(ghost.x - other.driver.veh.x, ghost.y - other.driver.veh.y));
    });
  });
  const reports: DriverReport[] = clients.map((c, i) => {
    const e = c.stats.err, link = net.links.get(`a-${names[i]}`)!;
    return {
      name: names[i],
      err: { mean: r2(e.reduce((a, b) => a + b, 0) / Math.max(1, e.length)), p95: r2(pct(e, 0.95)), p99: r2(pct(e, 0.99)), max: r2(pct(e, 1)), samples: e.length },
      corrections: c.stats.corrections, overrules: c.stats.overrules, hard: c.stats.hard, refused: c.stats.refused,
      ...counts[i],
      kBps: r2(link.bytesDown / 1000 / Math.max(1e-9, net.t - link.since)), maxSnapBytes: c.stats.maxSnapBytes,
      peerGap: { p95: r2(pct(peer[i], 0.95)), max: r2(pct(peer[i], 1)), samples: peer[i].length },
    };
  });
  return { rttMs: o.rttMs, jitterMs: o.jitterMs ?? 0, seconds: o.seconds, ticks: authority.tick, step: STEP, reports, authority, net, clients };
}
