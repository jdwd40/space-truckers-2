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
 * Starting balance, units per hour. Each commodity is made at a little over a quarter more than all colonies use, so a
 * hauled economy keeps up and an unhauled one runs dry in about a day (a need starts at 100 and costs 4 to 8 an hour):
 *   water  make 20+20 = 40, use 8+6+6+6+5 = 31     ore   make 10+10 = 20, use 5+6+5 = 16
 *   food   make 10+10+10 = 30, use 7+6+5+6 = 24    gold  make 22, use 4+5+5+4 = 18
 */
export const PROFILES: Readonly<Record<string, readonly StockProfile[]>> = {
  terra: [made('food', 10), needs('water', 8), needs('ore', 5)],
  kestrel: [made('food', 10), needs('water', 6), needs('gold', 4)],
  jove: [made('water', 20), needs('food', 7), needs('gold', 5)],
  vesta: [made('ore', 10), needs('water', 6), needs('food', 6)],
  harbor: [made('food', 10), needs('ore', 6), needs('gold', 5)],
  glacier: [made('water', 20), needs('food', 5), needs('ore', 5)],
  ember: [made('ore', 10), needs('water', 6), needs('gold', 4)],
  aurum: [made('gold', 22), needs('food', 6), needs('water', 5)],
};
