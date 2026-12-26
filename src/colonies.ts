/** The goods colonies trade. Per-colony stock rates and limits are in PROFILES below; the economy that moves them is src/economy.ts. */
export type Commodity = 'water' | 'ore' | 'gold' | 'food';
export interface Colony { station: string; exports: Commodity; needs: [Commodity, Commodity] }
/** The trading colonies, keyed by the station that is each one's dock. Police HQ, services and lay-bys are not colonies. */
export const COLONIES: readonly Colony[] = [
  { station: 'terra', exports: 'food', needs: ['water', 'ore'] },
  { station: 'kestrel', exports: 'food', needs: ['water', 'gold'] },
  { station: 'jove', exports: 'water', needs: ['food', 'gold'] },
  { station: 'vesta', exports: 'ore', needs: ['water', 'food'] },
  { station: 'harbor', exports: 'food', needs: ['ore', 'gold'] },
  { station: 'glacier', exports: 'water', needs: ['food', 'ore'] },
  { station: 'ember', exports: 'ore', needs: ['water', 'gold'] },
  { station: 'aurum', exports: 'gold', needs: ['food', 'water'] },
];

/**
 * How one commodity is kept at one colony, in whole units (a unit is one tradable lot: a crate of food, a cask of
 * water). Rates are units per world hour, to one decimal place.
 */
export interface StockProfile {
  commodity: Commodity;
  /** made here per hour (exports only; 0 for goods the colony needs) */
  produce: number;
  /** used here per hour (needs only; 0 for the export) */
  consume: number;
  /** most the stores hold, available and reserved together */
  capacity: number;
  /** what the colony wants on hand: below it the colony asks for more, above it the rest is spare to export */
  target: number;
  /** stock on a fresh world */
  start: number;
}

/** the export's profile is the same everywhere; each colony differs in what it needs and how fast it uses it */
const EXPORT = { capacity: 300, target: 60, start: 150 } as const;
const NEED = { capacity: 160, target: 80, start: 100 } as const;
const made = (commodity: Commodity, produce: number): StockProfile => ({ commodity, produce, consume: 0, ...EXPORT });
const needs = (commodity: Commodity, consume: number): StockProfile => ({ commodity, produce: 0, consume, ...NEED });

/**
 * The balance, units per hour, set so that four drivers in constant work always find a load (#98; three times the first
 * values). Each commodity is made at a little over a quarter more than all colonies use, so a hauled economy keeps up
 * and an unhauled one runs dry in 4 to 8 hours (a need starts at 100 and costs 12 to 24 an hour):
 *   water  make 60+60 = 120, use 24+18+18+18+15 = 93     ore   make 30+30 = 60, use 15+18+15 = 48
 *   food   make 30+30+30 = 90, use 21+18+15+18 = 72      gold  make 66, use 12+15+15+12 = 54
 */
export const PROFILES: Readonly<Record<string, readonly StockProfile[]>> = {
  terra: [made('food', 30), needs('water', 24), needs('ore', 15)],
  kestrel: [made('food', 30), needs('water', 18), needs('gold', 12)],
  jove: [made('water', 60), needs('food', 21), needs('gold', 15)],
  vesta: [made('ore', 30), needs('water', 18), needs('food', 18)],
  harbor: [made('food', 30), needs('ore', 18), needs('gold', 15)],
  glacier: [made('water', 60), needs('food', 15), needs('ore', 15)],
  ember: [made('ore', 30), needs('water', 18), needs('gold', 12)],
  aurum: [made('gold', 66), needs('food', 18), needs('water', 15)],
};
