/** The goods colonies trade. Stock quantities and prices are not simulated yet. */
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
