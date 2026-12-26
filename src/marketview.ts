/** The colony market in words (#58), for the sector map's colony card and the dock's job board. Formatting only. */
import { COLONIES, type Commodity } from './colonies';
import { cargoLabel } from './freight';
import type { Landed, MarketOffer, MarketStock, MarketWire } from './market';
import { CLASSES, distTxt, money, RANKS } from './sim/rules';

const NAME: Record<Commodity, string> = { water: 'Water', ore: 'Ore', gold: 'Gold', food: 'Food' };
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** who is looking */
export interface MarketViewer { rank: number; nameOf: (station: string) => string }

/** how well supplied a colony is, never by colour alone */
export function supplyWord(s: MarketStock): 'SHORT' | 'low' | 'supplied' | 'full' {
  if (s.short || s.available <= 0) return 'SHORT';
  if (s.available < s.target) return 'low';
  return s.free <= 0 ? 'full' : 'supplied';
}

export function stockLine(s: MarketStock): string {
  if (s.role === 'producer') return `Exports ${NAME[s.commodity]}: ${s.available}/${s.capacity} in stock, ${s.spare} to sell · makes ${s.rate}/h`;
  const way = s.incoming > 0 ? ` · ${s.incoming} on the way` : '';
  return `Imports ${NAME[s.commodity]}: ${supplyWord(s)}, ${s.available}/${s.capacity} in stock · uses ${s.rate}/h${way}`;
}

/** one open offer on a colony's card: the other end of the run, how far, how long and what it pays at its depot */
export function offerLine(o: MarketOffer, station: string, v: MarketViewer, count = 1): string {
  const way = o.from === station ? `→ ${v.nameOf(o.to)}` : `from ${v.nameOf(o.from)}`;
  const rank = CLASSES[o.cls].rank;
  return `${cargoLabel(o.commodity, o.qty)} ${way} · ${distTxt(o.distance)} · ETA ${clock(o.legalTime)} · ${money(o.pay)}`
    + (count > 1 ? ` · ${count} loads` : '') + (rank > v.rank ? ` · needs rank ${RANKS[rank].name}` : '');
}

const NONE = {
  'nothing-spare': 'No shipments out: nothing to spare above its own needs',
  'no-room': 'No shipments needed: every buyer is full or already being supplied',
} as const;

/** rows shown each way on a colony's card before "and N more" */
const ROWS = 2;
function jobRows(title: string, offers: MarketOffer[], station: string, v: MarketViewer): string[] {
  // the ones this driver's rank can take first, then the best paid; loads on the same terms share a row
  const locked = (o: MarketOffer) => (CLASSES[o.cls].rank > v.rank ? 1 : 0);
  const same = new Map<string, MarketOffer[]>();
  for (const o of [...offers].sort((a, b) => locked(a) - locked(b) || b.pay - a.pay)) {
    const k = `${o.from}>${o.to}:${o.commodity}:${o.qty}:${o.pay}`;
    same.set(k, [...(same.get(k) ?? []), o]);
  }
  const rows = [...same.values()], more = rows.slice(ROWS).reduce((n, r) => n + r.length, 0);
  return [title, ...rows.slice(0, ROWS).map((r) => `• ${offerLine(r[0], station, v, r.length)}`), ...(more > 0 ? [`  and ${more} more`] : [])];
}

/** a colony's card: its goods, what it is short of, and the jobs out of and into it. Null market: a solo drive */
export function colonyMarketLines(market: MarketWire | null, station: string, v: MarketViewer): string[] {
  const col = COLONIES.find((c) => c.station === station);
  if (!col) return ['No colony market here'];
  if (!market) return [`Exports ${NAME[col.exports]} · imports ${col.needs.map((n) => NAME[n]).join(' and ')}`, 'Live stock and jobs are shown in a shared world'];
  const lines = market.stocks.filter((s) => s.station === station).sort((a, b) => (a.role === b.role ? 0 : a.role === 'producer' ? -1 : 1)).map(stockLine);
  const none = market.none[station];
  lines.push(...(none ? [NONE[none]] : jobRows('Jobs loading at this dock', market.offers.filter((o) => o.from === station), station, v)));
  const into = market.offers.filter((o) => o.to === station);
  lines.push(...(into.length ? jobRows('Jobs delivering here, collected elsewhere', into, station, v) : ['No shipments to here on offer now']));
  return lines;
}

/** the dock's own trade in one line, above its jobs */
export function dockStockLine(market: MarketWire | null, station: string): string | null {
  if (!market) return null;
  const rows = market.stocks.filter((s) => s.station === station);
  if (!rows.length) return null;
  const out = rows.filter((s) => s.role === 'producer').map((s) => `${NAME[s.commodity]} ${s.spare} to sell`);
  const needs = rows.filter((s) => s.role === 'consumer').map((s) => `${NAME[s.commodity]} ${supplyWord(s)} (${s.available}/${s.capacity})`);
  return [...out, ...needs].join(' · ');
}

/** what an empty job board says */
export function emptyBoardText(market: MarketWire | null, station: string): string {
  const why = market?.none[station];
  return `${why ? NONE[why] : 'No shipments on offer here just now'}. This board updates by itself.`;
}

/** how the delivery changed local demand */
export function landedLine(l: Landed, nameOf: (station: string) => string): string {
  const still = Math.max(0, Math.ceil(l.target - l.after));
  return `${nameOf(l.station)} ${NAME[l.commodity]} stock ${whole(l.before)} → ${whole(l.after)} · ${still ? `${still} more wanted` : 'demand met for now'}`;
}
const whole = (n: number) => Math.floor(n + 1e-6);
