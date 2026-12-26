/**
 * `npm run mp:hauliers [-- --seed 11 --drivers 0 --illegal 0 --hauliers 8 --quiet 24 --minutes 30 --rounds 2 --out file.json]`:
 * freight with and without drivers (#59). Each round is a quiet stretch (`--quiet` world hours, in one-minute steps as
 * the server takes them) and then a live one (`--minutes`, every tick simulated, with `--drivers` scripted drivers on
 * the road). The books are checked on every beat (haulaudit.ts). Prints the stock at every colony, production, use,
 * transit and write-offs reconciled, every spell of shortage with whether a haulier could have prevented it, what AI
 * and drivers carried and were paid, how long trips took against the posted limits, and how long drivers waited at a
 * board with nothing they could take. Repeatable: seeded, simulated time (contract ids are random).
 *
 * `--illegal n`: the first n drivers take illegal work (#63) whenever they are shown any.
 *
 * The drivers keep to the limits and take the first load they may. Their tanks are filled at every dock, which costs
 * them nothing: fuel is not what this measures.
 */
import { writeFileSync } from 'node:fs';
import { COLONIES } from '../colonies';
import { FREIGHT } from '../freight';
import { CLASSES } from '../sim/rules';
import { bot } from '../sim/bot';
import { STEP } from '../sim/sim';
import { Authority } from './authority';
import { HaulAudit } from './haulaudit';
import type { Outcome } from './lifecycle';

const args = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = args.indexOf(`--${k}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const num = (k: string, d: number) => Number(opt(k, String(d)));
const seed = num('seed', 11), drivers = num('drivers', 0), crooked = num('illegal', 0), size = num('hauliers', 8), quietH = num('quiet', 24), minutes = num('minutes', 30), rounds = num('rounds', 2);
const out = opt('out', '');

const table = (head: string[], rows: (string | number)[][]) => {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const line = (r: (string | number)[]) => r.map((c, i) => String(c).padEnd(w[i])).join('  ');
  return [line(head), ...rows.map(line)].join('\n');
};
const r1 = (x: number) => Math.round(x * 10) / 10;
const hm = (ms: number | null) => (ms === null ? 'still' : `${Math.floor(ms / 3_600_000)}:${String(Math.floor(ms / 60_000) % 60).padStart(2, '0')}`);

const a = new Authority({ seed, hauliers: size, graceSeconds: 1 });
const audit = new HaulAudit(a), eco = a.economy;
const outcomes: Outcome[] = [];
const failures: string[] = [];
const keys = Array.from({ length: drivers }, (_, i) => `a${i + 1}`);
const at = (i: number) => COLONIES[(i * 3) % COLONIES.length].station;
const seqs = keys.map(() => 0);
let waitMs = 0, boards = 0, dry = 0, liveMs = 0, firstDry: number | null = null, roadMs = 0;
const onRoad = new Map<string, { from: string; to: string; ms: number }>();
const legs: { from: string; to: string; seconds: number; legal: number }[] = [];
/** what the live ticks cost (wall ms, and this thread's own processor ms: a busy machine stretches the first, hardly the second) and how many ships were about, and ships that should be driving but have not moved for five minutes */
const stepMs: number[] = [], cpuMs: number[] = [], stuckShips = new Map<number, string>(), last = new Map<number, { seg: number; s: number; since: number }>();
let ships = 0, looks = 0;
const cpu = () => { const c = (process as unknown as { threadCpuUsage?: () => { user: number; system: number } }).threadCpuUsage?.(); return c ? (c.user + c.system) / 1000 : NaN; };
function lookForStuck() {
  const now = a.worldMs(), here = new Set<number>();
  looks++; ships += a.sim.traffic.vs.length;
  for (const v of a.sim.traffic.vs) {
    if (v.isPlayer || v.dead || v.state !== 'drive') continue;
    here.add(v.id);
    const was = last.get(v.id);
    if (!was || was.seg !== v.seg.id || Math.abs(was.s - v.s) > 20) { last.set(v.id, { seg: v.seg.id, s: v.s, since: now }); continue; }
    if (now - was.since >= 300_000) stuckShips.set(v.id, `${v.durable ?? 'ambient'} ship ${v.id} at ${v.seg.id} ${v.s.toFixed(0)}, ${r1((now - was.since) / 60_000)} min`);
  }
  for (const id of last.keys()) if (!here.has(id)) last.delete(id);
}

function live(ms: number) {
  keys.forEach((k, i) => { a.connect(k, { name: `d${i + 1}`, station: at(i) }); seqs[i] = 0; });
  const bots = keys.map(() => bot()), stuck = keys.map(() => false);
  for (let t = 0; t < ms; t += STEP * 1000) {
    // a long live stretch says how it is getting on every ten minutes
    if (t && t % 600_000 === 0) console.log(`  ${t / 60_000} min: ${audit.of('ai').length} AI and ${audit.of('driver').length} driver contracts closed; ${boards} boards opened, ${dry} with nothing to take, ${r1(waitMs / 60_000)} driver-minutes waited; ${audit.errors.length} errors in the books`);
    keys.forEach((k, i) => {
      const seat = a.seat(k)!, d = seat.driver;
      if (d.st.mode !== 'board') { stuck[i] = false; bots[i](d, a.tick); return; }
      d.st.fuel = 1;
      if (a.tick % 50) { if (stuck[i]) waitMs += STEP * 1000; return; }
      const rows = (seat.offered ?? []).filter((j) => !j.locked), bad = i < crooked ? seat.shady.find((j) => !j.locked) : undefined;
      const job = bad ?? rows.find((j) => j.from === d.station?.id) ?? rows[0];
      if (!stuck[i]) boards++;
      if (!job) { if (!stuck[i]) { dry++; firstDry ??= a.worldMs(); } stuck[i] = true; waitMs += STEP * 1000; return; }
      stuck[i] = false;
      a.receive(k, JSON.stringify({ t: 'in', seq: ++seqs[i], tick: a.tick, a: { k: 'accept', job: job.id, ...(bad && { illegal: true }) } }));
    });
    const s0 = performance.now(), c0 = cpu();
    a.step();
    cpuMs.push(cpu() - c0); stepMs.push(performance.now() - s0);
    outcomes.push(...a.drainOutcomes());
    if (a.tick % 25) continue;
    if (a.tick % 500 === 0) lookForStuck();
    if (a.tick % 300 === 0) audit.check();
    for (const h of a.hauliers.states()) {
      const run = onRoad.get(h.id);
      if (h.phase === 'road') roadMs += 500;
      if (h.phase === 'road' && !run) { if (h.place!.s < 200) onRoad.set(h.id, { from: h.at, to: h.to!, ms: a.worldMs() }); }
      else if (run && h.phase !== 'road') {
        onRoad.delete(h.id);
        if (h.at === run.to) legs.push({ from: run.from, to: run.to, seconds: (a.worldMs() - run.ms) / 1000, legal: a.sim.legalRoutes[`${run.from}>${run.to}`].time });
      }
    }
  }
  liveMs += ms;
  onRoad.clear(); last.clear();
  for (const k of keys) a.disconnect(k, true);
  // a rig in a crash is cleared before the world can go quiet
  for (let i = 0; keys.length && !a.isQuiet() && i < 300 / STEP; i++) { a.step(); outcomes.push(...a.drainOutcomes()); if (a.tick % 300 === 0) audit.check(); }
}

console.log(`seed ${seed}: ${rounds} rounds of ${quietH} quiet hours and ${minutes} live minutes, ${size} hauliers, ${drivers} drivers`);
const t0 = performance.now(), quietMs = { t: 0, wall: 0 };
for (let r = 0; r < rounds; r++) {
  const w0 = performance.now();
  for (let m = 0; m < quietH * 60; m++) { a.quietStep(60_000); audit.check(); outcomes.push(...a.drainOutcomes()); }
  quietMs.t += quietH * 3_600_000; quietMs.wall += performance.now() - w0;
  a.wake();
  live(minutes * 60_000);
  audit.check();
  const n = audit.of('ai').filter((c) => c.status === 'delivered').length;
  console.log(`round ${r + 1} ends at ${hm(a.worldMs())}: ${n} AI and ${audit.of('driver').filter((c) => c.status === 'delivered').length} driver loads delivered so far (${((performance.now() - t0) / 1000).toFixed(0)} s wall)`);
}

const now = a.worldMs(), hours = now / 3_600_000;
const ai = audit.of('ai'), dr = audit.of('driver');
console.log('\nstock at every colony (units)');
console.log(table(['colony', 'goods', 'role', 'available', 'target', 'reserved', 'incoming', 'claimed', 'AI in', 'drivers in', 'sent out', 'unmet', 'short'],
  eco.readModel().flatMap((c) => c.stocks.map((k) => {
    const done = (l: typeof ai) => l.filter((x) => x.status === 'delivered' && !x.illicit && x.to === c.station && x.commodity === k.commodity).reduce((n, x) => n + x.qty, 0);
    const sent = [...ai, ...dr, ...a.freight.active()].filter((x) => x.loadedMs !== null && x.illicit?.goods !== 'contraband' && x.from === c.station && x.commodity === k.commodity).reduce((n, x) => n + x.qty, 0);
    return [c.station, k.commodity, k.role, k.available, k.target, k.reserved, k.incoming, k.claimed, done(ai), done(dr), sent, k.unmet, k.short ? 'yes' : 'no'];
  }))));

const t = eco.totals(), transit = a.freight.active().filter((c) => c.status === 'loaded').reduce((n, c) => n + c.qty, 0), lost = audit.writtenOff();
const u = (milli: number) => r1(milli / 1000);
console.log(`\nunit balance: started with ${u(audit.start.held)}, made ${u(t.made)}, used ${u(t.used)}, lost ${lost}, diverted ${u(t.diverted)}, holds ${u(t.held)} (${transit} of it on the road)`);
console.log(`  ${u(audit.start.held)} + ${u(t.made)} - ${u(t.used)} - ${lost} - ${u(t.diverted)} = ${u(audit.start.held + t.made - t.used - lost * 1000 - t.diverted)}: ${audit.start.held + t.made - t.used - lost * 1000 - t.diverted === t.held ? 'reconciled exactly' : 'DOES NOT RECONCILE'}`);

console.log('\ncarried');
const row = (name: string, l: typeof ai) => {
  const ok = l.filter((c) => c.status === 'delivered'), pay = ok.reduce((n, c) => n + c.pay, 0);
  const cls = CLASSES.map((_, k) => ok.filter((c) => c.cls === k).length).join('/');
  return [name, ok.length, r1(ok.length / hours), ok.reduce((n, c) => n + c.qty, 0), cls, l.filter((c) => c.status === 'cancelled').length, l.filter((c) => c.status === 'failed').length, pay, ok.length ? Math.round(pay / ok.length) : 0, ok.length ? Math.max(...ok.map((c) => c.pay)) : 0];
};
console.log(table(['by', 'loads', 'per hour', 'units', 'by class 0-3', 'cancelled', 'failed', 'paid', 'mean', 'most'], [row('AI', ai), row('drivers', dr)]));
if (crooked) { const bad = dr.filter((c) => c.illicit); console.log(`  of the drivers' loads ${bad.length} were illegal: ${bad.filter((c) => c.illicit!.goods === 'diverted').length} diverted, ${bad.filter((c) => c.illicit!.goods === 'contraband').length} contraband; standing at the end ${keys.map((k) => a.seat(k)?.standing ?? '-').join(', ')}`); }

// ---- what counts as a failure
for (const e of audit.errors) failures.push(`books: ${e}`);
for (const c of [...ai, ...dr].filter((x) => x.status === 'failed')) failures.push(`${c.holder}'s ${c.commodity} ×${c.qty} ${c.from}→${c.to} failed: ${c.reason}, ${c.loadedMs === null ? 'not loaded' : 'load written off'}`);
if (audit.longestTripMs > 20 * 60_000) failures.push(`a haulier spent ${r1(audit.longestTripMs / 60_000)} min on one leg`);
const maxPay = Math.max(0, ...Object.values(a.sim.legalRoutes).filter((x) => Number.isFinite(x.distance)).map((x) => 80 + (x.distance / 1000) * 15)) * Math.max(...CLASSES.map((c) => c.mult)) * (1 + FREIGHT.shortagePayMax) * FREIGHT.remotePremium + 10;
for (const c of [...ai, ...dr]) if (!c.illicit && c.pay > maxPay) failures.push(`contract pays ${c.pay}, above the most a quote can reach (${Math.round(maxPay)})`);
const strangers = outcomes.filter((o) => !keys.includes(o.key));
if (strangers.length) failures.push(`${strangers.length} outcomes name nobody who drives`);
const earned = outcomes.reduce((n, o) => n + (o.t === 'money' && o.reason === 'delivery' ? o.amount : 0), 0);
const contracted = dr.filter((c) => c.status === 'delivered').reduce((n, c) => n + c.pay, 0);
console.log(`\noutcomes: ${outcomes.length}, all for drivers' accounts: ${strangers.length === 0 ? 'yes' : 'NO'}; delivery pay ${earned} for contracts quoted at ${contracted} (the rest is the on-time bonus and other charges in the same tick)`);

console.log(`\nshortages (a use not met in full): ${audit.shortages.length}`);
if (audit.shortages.length) console.log(table(['colony', 'goods', 'from', 'to', 'lasted min', 'a haulier idle with goods to send, min'],
  audit.shortages.map((s) => [s.station, s.commodity, hm(s.fromMs), hm(s.toMs), r1(((s.toMs ?? now) - s.fromMs) / 60_000), r1(s.idleMs / 60_000)])));
for (const s of audit.shortages) if (size && s.idleMs > 60_000) failures.push(`${s.station} went short of ${s.commodity} at ${hm(s.fromMs)} with a haulier idle and goods to send for ${r1(s.idleMs / 60_000)} min`);

for (const m of stuckShips.values()) failures.push(`stood still for five minutes or more: ${m}`);
if (stepMs.length) {
  const spread = (ms: number[]) => {
    const by = Float64Array.from(ms).sort(), pc = (p: number) => by[Math.min(by.length - 1, Math.floor(by.length * p))].toFixed(2);
    return `${(ms.reduce((x, y) => x + y, 0) / ms.length).toFixed(2)} ms mean, ${pc(0.5)} median, ${pc(0.99)} at the 99th percentile, ${pc(1)} most`;
  };
  if (!Number.isNaN(cpuMs[0])) console.log(`\nlive ticks, processor time: ${spread(cpuMs)}`);
  console.log(`\nlive ticks: ${spread(stepMs)} (20 ms is real time); ${Math.round(ships / looks)} ships about; ${stuckShips.size} stood still for five minutes or more`);
}
if (legs.length) {
  const pace = legs.map((l) => l.legal / l.seconds).sort((x, y) => x - y);
  console.log(`\nlive AI legs: ${legs.length}; pace against the posted limits: median ${pace[pace.length >> 1].toFixed(2)}, ${pace[0].toFixed(2)} to ${pace[pace.length - 1].toFixed(2)}; ${(roadMs / liveMs).toFixed(2)} hauliers on the road at a time; longest leg ${r1(audit.longestTripMs / 60_000)} min`);
}
if (drivers) {
  const secs = dr.filter((c) => c.status === 'delivered').map((c) => (c.closedMs! - c.acceptedMs) / 1000).sort((x, y) => x - y);
  console.log(`\ndrivers: ${boards} boards opened, ${dry} with nothing they could take${firstDry === null ? '' : ` (the first at ${hm(firstDry)})`}, ${r1(waitMs / 60_000)} driver-minutes waiting in ${r1((liveMs * drivers) / 60_000)}; accept to delivery: median ${secs.length ? r1(secs[secs.length >> 1] / 60) : '-'} min`);
}
if (quietMs.t) console.log(`\nquiet steps: ${r1(quietMs.wall / (quietMs.t / 3_600_000))} ms of wall time per world hour, the audit included`);
console.log(`\nfailures: ${failures.length}`);
for (const f of failures) console.log(`  ${f}`);
if (out) { writeFileSync(out, JSON.stringify({ seed, drivers, hauliers: size, quietH, minutes, rounds, failures, shortages: audit.shortages, ai, drivers_: dr, legs, stocks: eco.readModel(), totals: { start: audit.start, end: t, lost }, waitMs, boards, dry }, null, 1)); console.log(`written ${out}`); }
