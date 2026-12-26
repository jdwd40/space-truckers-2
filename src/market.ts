/**
 * The colony market as every driver may see it (#58): the authority's stocks (#56) and open offers (#57), copied into
 * one public message. Nothing here decides anything: quotes, stock and eligibility are the authority's, and this names
 * no holder, contract or reservation. Pure, so the authority builds it and the page only reads it.
 */
import { COLONIES, type Commodity } from './colonies';
import type { Economy, StockView } from './economy';
import { FREIGHT, type Freight, type Offer } from './freight';

/** one commodity at one colony, in whole units */
export interface MarketStock {
  station: string; commodity: Commodity; role: 'producer' | 'consumer';
  available: number;
  /** on the road to here */
  incoming: number;
  capacity: number; target: number;
  /** units jobs may take away (a producer's) */
  spare: number;
  /** room left for another load, after everything on its way or promised */
  free: number;
  /** units an hour made here, or used here */
  rate: number;
  /** it ran out and is going without */
  short: boolean;
}

/** an open offer, as quoted at its own depot */
export type MarketOffer = Pick<Offer, 'id' | 'from' | 'to' | 'commodity' | 'qty' | 'cls' | 'distance' | 'legalTime' | 'deadline' | 'pay'>;

/** why a depot has no load on offer: nothing above its own target to sell, or no colony with room for it */
export type NoOffers = 'nothing-spare' | 'no-room';

export interface MarketWire {
  stocks: MarketStock[];
  offers: MarketOffer[];
  none: Record<string, NoOffers>;
}

/** what a delivery did to the destination's stock, for the dock's summary */
export interface Landed { station: string; commodity: Commodity; qty: number; before: number; after: number; target: number }

const whole = (n: number) => Math.floor(n + 1e-6);

function stockRow(station: string, s: StockView): MarketStock {
  return {
    station, commodity: s.commodity, role: s.role, available: whole(s.available), incoming: whole(s.incoming),
    capacity: whole(s.capacity), target: whole(s.target), spare: whole(s.spare), free: whole(s.free),
    rate: Math.round((s.role === 'producer' ? s.producePerHour : s.consumePerHour) * 10) / 10, short: s.short,
  };
}

/** the market now, from the authority's own books (`Freight.refresh` each depot first, or old offers are listed) */
export function marketWire(economy: Economy, freight: Freight): MarketWire {
  const stocks = economy.readModel().flatMap((c) => c.stocks.map((s) => stockRow(c.station, s)));
  const offers = freight.allOffers().map((o): MarketOffer => ({
    id: o.id, from: o.from, to: o.to, commodity: o.commodity, qty: o.qty, cls: o.cls,
    distance: Math.round(o.distance), legalTime: Math.round(o.legalTime), deadline: Math.round(o.deadline), pay: o.pay,
  }));
  const none: Record<string, NoOffers> = {};
  for (const c of COLONIES) {
    if (offers.some((o) => o.from === c.station)) continue;
    none[c.station] = economy.stock(c.station, c.exports).spare < FREIGHT.minLot ? 'nothing-spare' : 'no-room';
  }
  return { stocks, offers, none };
}
