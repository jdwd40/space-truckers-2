/**
 * `npm run mp:evidence [-- --seconds 150 --rtt 50,100,200 --jitter 0 --out file.json]`: two scripted drivers share
 * one authoritative world, each behind a link with the given round trip, and drive contracts from Terra Nova towards
 * Vesta (merges, an exit, queues, a dock). Prints, per round trip and driver, the prediction error against the
 * authority, corrections, lane overrules, outright resets, what the rig drove through and the bandwidth it was sent.
 * Repeatable: the world and the drivers are seeded, and time is simulated.
 */
import { writeFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { runScenario } from './scenario';

const args = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = args.indexOf(`--${k}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const seconds = Number(opt('seconds', '240'));
const rtts = opt('rtt', '50,100,200').split(',').map(Number);
const jitterMs = Number(opt('jitter', '0'));
const out = opt('out', '');

const results = rtts.map((rttMs) => {
  const t0 = performance.now();
  // every tenth message compressed on its own: a conservative estimate of what the WebSocket's compression sends
  const raw = new Map<string, number>(), packed = new Map<string, number>(), n = new Map<string, number>();
  const tap = (key: string, text: string) => {
    const k = (n.get(key) ?? 0) + 1; n.set(key, k);
    if (k % 10) return;
    raw.set(key, (raw.get(key) ?? 0) + text.length);
    packed.set(key, (packed.get(key) ?? 0) + deflateRawSync(text).length);
  };
  const r = runScenario({ rttMs, jitterMs, seconds, tap });
  const reports = r.reports.map((d) => {
    const key = [...r.net.links.keys()].find((k) => k.endsWith(d.name))!;
    return { ...d, kBpsCompressed: Math.round(d.kBps * (packed.get(key) ?? 0) / Math.max(1, raw.get(key) ?? 0) * 10) / 10 };
  });
  return { rttMs, jitterMs, seconds, wallSeconds: Math.round((performance.now() - t0) / 100) / 10, reports };
});

const rows = results.flatMap((r) => r.reports.map((d) => [
  `${r.rttMs} ms`, d.name, d.err.mean, d.err.p95, d.err.max, d.corrections, d.overrules, d.hard, d.refused,
  d.merges, d.exits, d.queueBrakes, d.docked, d.delivered, d.peerGap.p95, d.kBps, d.kBpsCompressed,
]));
const head = ['RTT', 'driver', 'err mean', 'err p95', 'err max', 'corr', 'overrule', 'reset', 'refused', 'merge', 'exit', 'queue', 'dock', 'deliver', 'peer p95', 'kB/s', 'deflated'];
const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
const line = (r: (string | number)[]) => r.map((c, i) => String(c).padStart(w[i])).join('  ');
console.log(`shared drive, ${seconds} s simulated per round trip${jitterMs ? `, jitter up to ${jitterMs} ms each way` : ''}; errors in road units (a rig is ~60 long)`);
console.log(line(head));
for (const r of rows) console.log(line(r));
if (out) { writeFileSync(out, JSON.stringify(results, null, 2)); console.log(`written ${out}`); }
