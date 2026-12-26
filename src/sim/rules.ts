/**
 * The game's rules as data and pure functions: cargo classes, ranks, upgrades and their effects, contracts, fares and
 * fuel prices. Nothing here touches Phaser, the browser or any one player's state; `state.ts` re-exports it all for the
 * presentation side and adds the solo player's globals on top.
 */
export { SPEEDS } from '../speeds';
import type { Commodity } from '../colonies';
import type { IllicitView } from '../underworld';
export const KMH = 4.5; // display factor

export interface HaulClass { name: string; trailers: number[]; payloadTonnes: number; mult: number; rank: number; }
export const CLASSES: HaulClass[] = [
  { name: 'Small load', trailers: [38], payloadTonnes: 6, mult: 1.0, rank: 0 },
  { name: 'Box trailer', trailers: [54], payloadTonnes: 14, mult: 1.3, rank: 1 },
  { name: 'Long hauler', trailers: [72], payloadTonnes: 24, mult: 1.7, rank: 2 },
  { name: 'Road train', trailers: [50, 50], payloadTonnes: 38, mult: 2.3, rank: 3 },
];
export const RANKS = [
  { name: 'Rookie', at: 0 },
  { name: 'Hauler', at: 1200 },
  { name: 'Road Pro', at: 3500 },
  { name: 'Veteran', at: 7500 },
  { name: 'Legend', at: 15000 },
];

export interface Job {
  id: string; cargo: string; from: string; to: string; cls: number; pay: number; dist: number;
  stage: 'pickup' | 'deliver'; target: number; elapsed: number; locked?: boolean; remote?: boolean; delayed?: boolean;
  /** a colony freight contract (#57): the commodity and whole units carried; absent on a solo flavour-text job */
  commodity?: Commodity; qty?: number;
  /** an illegal load (#63): what it is and what its papers say, for its own driver only */
  illegal?: IllicitView;
}

export const FUEL_PRICE = 2.4; // credits per percent
/** Lay-by passengers: seats per trip and the fare each pays on arrival at the next station. */
export const PAX_MAX = 3;
export const PAX_PAY = 300;

/** Rig upgrades bought in the garage with earnings. Three kinds, three levels each. */
export type UpId = 'tank' | 'bumper' | 'cab';
/** a rig's upgrade levels, 0 to 3 of each kind */
export type Upgrades = Record<UpId, number>;
export interface UpgradeDef { id: UpId; name: string; color: number; prices: number[]; now: string[]; }
export const UPGRADES: UpgradeDef[] = [
  { id: 'tank', name: 'Bigger fuel tank', color: 0x4fe08a, prices: [300, 800, 1700],
    now: ['Standard tank', 'Tank +35% — about 130 km per fill', 'Tank +70% — about 160 km per fill', 'Tank +110% — about 200 km per fill'] },
  { id: 'bumper', name: 'Sturdier bumpers', color: 0xffb03c, prices: [300, 700, 1500],
    now: ['Standard bumpers', 'Bump fees -25%, shrug off harder hits, repairs 15% quicker', 'Bump fees -45%, shrug off much harder hits, repairs 30% quicker', 'Bump fees -65%, only a real smash is an accident, repairs 45% quicker'] },
  { id: 'cab', name: 'Faster cab', color: 0x5ad8ff, prices: [400, 1000, 2000],
    now: ['Standard cab', 'Cruises 7% faster, pulls away 25% quicker', 'Cruises 14% faster, pulls away 50% quicker', 'Cruises 22% faster, pulls away 80% quicker'] },
];
/** the effect of each upgrade level */
export const tankMultOf = (level: number) => [1, 1.35, 1.7, 2.1][level];
export const cabSpeedOf = (level: number) => [1, 1.07, 1.14, 1.22][level];
export const cabAccelOf = (level: number) => [1, 1.25, 1.5, 1.8][level];
export const bumperFeeOf = (level: number) => [1, 0.75, 0.55, 0.35][level];
export const bumperCrashAtOf = (level: number) => [62, 74, 88, 104][level];
export const bumperRepairOf = (level: number) => [1, 0.85, 0.7, 0.55][level];
export function nextUpgradeOf(up: Upgrades, u: UpgradeDef): { price: number; text: string } | null {
  const l = up[u.id];
  return l >= 3 ? null : { price: u.prices[l], text: u.now[l + 1] };
}

export function rankOf(earned: number): number {
  let r = 0;
  for (let i = 0; i < RANKS.length; i++) if (earned >= RANKS[i].at) r = i;
  return r;
}

export function money(n: number): string { return '¢' + Math.round(n).toLocaleString('en-US'); }
export function distTxt(d: number): string {
  if (d >= 1000) return (Math.round(d / 100) / 10).toFixed(1) + ' km';
  return Math.max(0, Math.round(d / 50) * 50) + ' m';
}

/** what each station loads */
export const CARGO: Record<string, string[]> = {
  terra: ['Hydroponic greens', 'Fresh spring water', 'Medical kits', 'Colonist luggage', 'Fizzy drinks', 'Seed vaults'],
  kestrel: ['Starship parts', 'Robot spares', 'Data cores', 'Mail sacks', 'Solar sails'],
  jove: ['Helium-3 tanks', 'Fuel cells', 'Gas canisters', 'Coolant drums'],
  vesta: ['Iron ore', 'Ice blocks', 'Rare crystals', 'Mining drills', 'Nickel ingots'],
  harbor: ['Shipping containers', 'Trade goods', 'Souvenir crates', 'Spice barrels', 'Luxury furniture'],
  glacier: ['Frozen water cores', 'Cryo samples', 'Crystal ice', 'Coolant gel', 'Deep-freeze rations'],
  ember: ['Refined fuel', 'Smelted alloy', 'Plasma canisters', 'Slag bricks', 'Reactor rods'],
  aurum: ['Gold bullion', 'Gold concentrate', 'Refined gold bars', 'Assay samples'],
};
