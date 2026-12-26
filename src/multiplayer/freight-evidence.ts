/**
 * `npm run mp:freight [-- --seconds 600 --seed 11 --out file.json]`: the freight market under scripted drivers (#57).
 * Prints the fresh boards at every colony (the quotes a new driver sees), then runs three drivers through the
 * authority (two at Terra Nova racing for the same board, one at Kestrel Station taking pickups) and prints every
 * contract with its accounting, the stock moved at each depot and destination, the outcomes the host would commit,
 * and the world's unit balance (held − made + used, constant but for write-offs). Repeatable: seeded, simulated time.
 */
import { writeFileSync } from 'node:fs';
import { COLONIES } from '../colonies';
import type { Contract } from '../freight';
import type { Job } from '../sim/rules';
import { Authority } from './authority';
import { LocalNet } from './link';
import { netBot } from './netbot';
import type { Outcome } from './lifecycle';

const args = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = args.indexOf(`--${k}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const seconds = Number(opt('seconds', '600'));
const seed = Number(opt('seed', '11'));
const out = opt('out', '');

const table = (head: string[], rows: (string | number)[][]) => {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const line = (r: (string | number)[]) => r.map((c, i) => String(c).padEnd(w[i])).join('  ');
  return [line(head), ...rows.map(line)].join('\n');
};
const short = (id: string) => id.slice(2, 10);

// ---- the quotes a new driver sees at every colony on a fresh world
const fresh = new Authority({ seed, populate: false });
const quoteRows: (string | number)[][] = [];
for (const c of COLONIES) {
  for (const j of fresh.freight.board(c.station, { rank: 0, first: true, nowMs: 0 })) {
    const o = fresh.freight.offer(j.id)!;
    quoteRows.push([c.station, j.to, j.cargo, j.cls, `${(j.dist / 1000).toFixed(1)} km`, `${o.legalTime.toFixed(0)} s`, `${j.target.toFixed(0)} s`, o.base, o.urgency.toFixed(2), j.pay, j.locked ? 'locked' : 'open']);
  }
}
console.log(`fresh boards, seed ${seed}: what a new driver is offered at each colony`);
console.log(table(['depot', 'to', 'load', 'cls', 'distance', 'legal', 'deadline', 'base', 'urgency', 'pay', 'rank'], quoteRows));

// ---- the same quotes with the destinations short: the premium and its bound
const starving = new Authority({ seed, populate: false });
// nothing hauled for thirty hours: every need runs dry
starving.economy.advance(30 * 3_600_000);
const shortRows: (string | number)[][] = [];
for (const c of COLONIES) for (const j of starving.freight.board(c.station, { rank: 0, first: true, nowMs: starving.economy.elapsedMs })) {
  const o = starving.freight.offer(j.id)!, dst = starving.economy.stock(j.to, j.commodity!);
  shortRows.push([c.station, j.to, j.cargo, dst.available, dst.short ? 'short' : `wants ${dst.wanted}`, o.base, o.urgency.toFixed(2), j.pay, (j.pay / o.base).toFixed(2)]);
}
console.log(`\nafter 30 unhauled hours: every destination short, every quote at the bound`);
console.log(table(['depot', 'to', 'load', 'dest stock', 'state', 'base', 'urgency', 'pay', 'pay/base'], shortRows));

// ---- three drivers through the authority
const a = new Authority({ seed });
const net = new LocalNet(a);
const clients = [
  net.connect('a1', 'ada', { rttMs: 50, station: 'terra' }),
  net.connect('a2', 'bo', { rttMs: 100, station: 'terra' }),
  net.connect('a3', 'cy', { rttMs: 80, station: 'kestrel' }),
];
a.seat('a3')!.driver.st.deliveries = 1; clients[2].driver.st.deliveries = 1; // past the first delivery: pickups on offer
a.seat('a3')!.driver.openFirstBoard(); a.step();
const bots = clients.map(() => netBot());
const outcomes: Outcome[] = [];
const before = a.economy.totals();
const stocksBefore = new Map(COLONIES.map((c) => [c.station, c.needs.concat(c.exports).map((k) => [k, a.economy.stock(c.station, k).available] as const)]));
const t0 = performance.now();
net.run(seconds, 1 / 60, () => { clients.forEach((c, i) => bots[i](c, c.driver.drain())); outcomes.push(...a.drainOutcomes()); });
const wall = (performance.now() - t0) / 1000;
const contracts: Contract[] = [...a.freight.closed(), ...a.freight.active()];
const ms = (x: number | null) => (x === null ? '-' : `${(x / 1000).toFixed(0)} s`);
console.log(`\n${seconds} s simulated with three drivers (${wall.toFixed(1)} s wall): contracts`);
console.log(table(['contract', 'holder', 'route', 'load', 'cls', 'pay', 'deadline', 'accepted', 'loaded', 'closed', 'status', 'reason'],
  contracts.map((c) => [short(c.id), c.holder, `${c.from}→${c.to}${c.remote ? ' (pickup)' : ''}`, `${c.commodity} ×${c.qty}`, c.cls, c.pay, `${c.target.toFixed(0)} s`, ms(c.acceptedMs), ms(c.loadedMs), ms(c.closedMs), c.status, c.reason ?? '-'])));
console.log('\noutcomes the host commits, in order (a run of per-tick fuel charges is shown as one line)');
const rows: (string | number)[][] = [];
for (const o of outcomes) {
  const last = rows[rows.length - 1];
  if (o.t === 'money' && o.reason === 'services' && last && last[1] === o.key && String(last[2]).startsWith('drive:') && String(last[3]).startsWith('services')) {
    const n = Number(String(last[3]).match(/× (\d+)/)?.[1] ?? 1) + 1, sum = Number(String(last[3]).match(/= (-?\d+)/)?.[1] ?? String(last[3]).split(' ')[1]) + o.amount;
    last[0] = `${String(last[0]).split('–')[0]}–${o.tick}`; last[3] = `services × ${n} = ${sum}`;
    continue;
  }
  rows.push([o.tick, o.key, o.eventId.replace(/c_([0-9a-f]{8})[0-9a-f-]*/, 'c_$1'),
    o.t === 'accept' ? `${o.contract.commodity} ×${o.contract.quantity} ${o.contract.from}→${o.contract.to} pay ${o.contract.pay}` : o.t === 'money' ? `${o.reason} ${o.amount > 0 ? '+' : ''}${o.amount}` : o.t === 'contract' ? `${o.to} (${o.reason})` : o.t === 'arrest' ? o.arrest.kind : o.t === 'duty' ? o.entries.map((e) => `${e.reason} ${e.amount}`).join(', ') : o.t === 'rank' ? `rank ${o.rank}` : `${o.role}`]);
}
console.log(table(['tick', 'seat', 'event', 'detail'], rows));
const after = a.economy.totals();
const lost = contracts.filter((c) => c.status === 'failed' && c.loadedMs !== null).reduce((n, c) => n + c.qty, 0);
console.log(`\nunit balance (thousandths): held ${before.held} → ${after.held}, made ${after.made - before.made}, used ${after.used - before.used}; held − made + used moved by ${(after.held - after.made + after.used) - (before.held - before.made + before.used)} = −${lost * 1000} written off`);
console.log('\nstock moved (available units, start → end) at the colonies the contracts touched');
const touched = new Set(contracts.flatMap((c) => [c.from, c.to]));
console.log(table(['colony', 'commodity', 'start', 'end', 'reserved', 'incoming', 'claimed', 'delivered in', 'sent out'],
  [...touched].flatMap((st) => stocksBefore.get(st)!.filter(([k]) => contracts.some((c) => c.commodity === k && (c.from === st || c.to === st))).map(([k, start]) => {
    const s = a.economy.stock(st, k);
    const inn = contracts.filter((c) => c.to === st && c.commodity === k && c.status === 'delivered').reduce((n, c) => n + c.qty, 0);
    const outq = contracts.filter((c) => c.from === st && c.commodity === k && c.loadedMs !== null).reduce((n, c) => n + c.qty, 0);
    return [st, k, start, s.available, s.reserved, s.incoming, s.claimed, inn, outq];
  }))));
const refused = clients.map((c) => c.stats.refused);
console.log(`\nrefused controls per driver: ${refused.join(', ')} (a lost race is one); deliveries: ${clients.map((c) => a.seat(c.you.name === 'ada' ? 'a1' : c.you.name === 'bo' ? 'a2' : 'a3')!.driver.st.deliveries).join(', ')}`);
if (out) { writeFileSync(out, JSON.stringify({ seed, seconds, quotes: quoteRows, short: shortRows, contracts, outcomes, balance: { before, after, lost } }, null, 2)); console.log(`written ${out}`); }
