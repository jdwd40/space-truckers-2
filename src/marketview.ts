/** The colony market in words (#58), for the sector map's colony card and the dock's job board. Formatting only. */
import { COLONIES, type Commodity } from './colonies';
import { cargoLabel } from './freight';
import type { Landed, MarketOffer, MarketStock, MarketWire } from './market';
import { CLASSES, distTxt, money, RANKS } from './sim/rules';

const NAME: Record<Commodity, string> = { water: 'Water', ore: 'Ore', gold: 'Gold', food: 'Food' };
const mins = (s: number) => `${Math.max(1, Math.round(s / 60))} min`;

/** who is looking, and from where: the dock their rig stands at, or null on the road */
export interface MarketViewer { rank: number; dock: string | null; nameOf: (station: string) => string }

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

/** one open offer: where it loads, where it goes, how far, how long and what it pays at its depot */
export function offerLine(o: MarketOffer, v: MarketViewer): string {
  const pickup = v.dock === o.from ? 'load here' : `collect at ${v.nameOf(o.from)}`;
  const rank = CLASSES[o.cls].rank;
  const lock = rank > v.rank ? ` · needs rank ${RANKS[rank].name}` : '';
  return `${cargoLabel(o.commodity, o.qty)}: ${pickup} → ${v.nameOf(o.to)} · ${distTxt(o.distance)} · ETA ${mins(o.legalTime)} · ${money(o.pay)}${lock}`;
}

const NONE = {
  'nothing-spare': 'No shipments out: nothing to spare above its own needs',
  'no-room': 'No shipments needed: every buyer is full or already being supplied',
} as const;

/** rows shown each way on a colony's card before "and N more" */
const ROWS = 2;
function jobRows(title: string, offers: MarketOffer[], v: MarketViewer): string[] {
  if (!offers.length) return [];
  // the ones this driver's rank can take first, then the best paid
  const locked = (o: MarketOffer) => (CLASSES[o.cls].rank > v.rank ? 1 : 0);
  const rows = [...offers].sort((a, b) => locked(a) - locked(b) || b.pay - a.pay);
  const more = rows.length - ROWS;
  return [title, ...rows.slice(0, ROWS).map((o) => `• ${offerLine(o, v)}`), ...(more > 0 ? [`  and ${more} more`] : [])];
}

/** a colony's card: its goods, what it is short of, and the jobs out of and into it. Null market: a solo drive */
export function colonyMarketLines(market: MarketWire | null, station: string, v: MarketViewer): string[] {
  const col = COLONIES.find((c) => c.station === station);
  if (!col) return ['No colony market here'];
  if (!market) return [`Exports ${NAME[col.exports]} · imports ${col.needs.map((n) => NAME[n]).join(' and ')}`, 'Live stock and jobs are shown in a shared world'];
  const lines = market.stocks.filter((s) => s.station === station).sort((a, b) => (a.role === b.role ? 0 : a.role === 'producer' ? -1 : 1)).map(stockLine);
  const none = market.none[station];
  lines.push(...(none ? [NONE[none]] : jobRows('Jobs from here', market.offers.filter((o) => o.from === station), v)));
  const into = market.offers.filter((o) => o.to === station);
  lines.push(...(into.length ? jobRows('Jobs to here', into, v) : ['No shipments to here on offer now']));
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
