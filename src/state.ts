import Phaser from 'phaser';
import { type UpId, type UpgradeDef, type Job, tankMultOf, cabSpeedOf, cabAccelOf, bumperFeeOf, bumperCrashAtOf, bumperRepairOf, nextUpgradeOf } from './sim/rules';

// the rules themselves (classes, ranks, upgrades, fares, prices) are Phaser-free and live in sim/rules; everything
// here is the solo player's globals and the presentation bus on top of them
export {
  SPEEDS, KMH, CLASSES, RANKS, FUEL_PRICE, PAX_MAX, PAX_PAY, UPGRADES, rankOf, money, distTxt,
  type HaulClass, type Job, type UpId, type UpgradeDef, type Upgrades,
} from './sim/rules';

export const bus = new Phaser.Events.EventEmitter();

/** the solo player's rig upgrades (levels 0-3), saved with the profile */
export const UP: Record<UpId, number> = { tank: 0, bumper: 0, cab: 0 };
export const tankMult = () => tankMultOf(UP.tank);
export const cabSpeed = () => cabSpeedOf(UP.cab);
export const cabAccel = () => cabAccelOf(UP.cab);
export const bumperFee = () => bumperFeeOf(UP.bumper);
export const bumperCrashAt = () => bumperCrashAtOf(UP.bumper);
export const bumperRepair = () => bumperRepairOf(UP.bumper);
export function nextUpgrade(u: UpgradeDef): { price: number; text: string } | null { return nextUpgradeOf(UP, u); }

/**
 * The solo player's state. It is also the solo driver's `DriverState` in the simulation (see sim/driver.ts): the
 * simulation reads and writes these fields through the driver, and the UI keeps reading them here.
 */
export const G = {
  money: 250,
  earned: 0,
  deliveries: 0,
  fuel: 0.32,
  speedSet: 0,
  braking: true,
  job: null as Job | null,
  muted: false,
  mode: 'title' as 'title' | 'board' | 'drive',
  hintsSeen: {} as Record<string, boolean>,
  fines: 0,
  warned: false,
  /** passengers aboard this trip, picked up at lay-bys; paid out at the next station docked */
  pax: 0,
  paxFrom: '' as string,
  /** gameplay frozen by the pause menu; the UI scene keeps running */
  paused: false,
  /** the rig's upgrades: the same object as `UP` */
  up: UP,
};

/** whether progress is kept in this browser; a shared drive's progress is the server's (#48) */
let saving = true;
export function setSaving(on: boolean): void { saving = on; }
export function save(): void {
  if (!saving) return;
  try {
    localStorage.setItem('spacetrucker-v1', JSON.stringify({ money: G.money, earned: G.earned, deliveries: G.deliveries, hints: G.hintsSeen, up: UP }));
  } catch { /* ignore */ }
}
export function load(): void {
  try {
    const raw = localStorage.getItem('spacetrucker-v1');
    if (!raw) return;
    const d = JSON.parse(raw);
    if (typeof d.money === 'number') G.money = d.money;
    if (typeof d.earned === 'number') G.earned = d.earned;
    if (typeof d.deliveries === 'number') G.deliveries = d.deliveries;
    if (d.hints) G.hintsSeen = d.hints;
    if (d.up) for (const k of ['tank', 'bumper', 'cab'] as UpId[]) if (typeof d.up[k] === 'number') UP[k] = Math.max(0, Math.min(3, Math.floor(d.up[k])));
  } catch { /* ignore */ }
}

export function toast(msg: string, color = '#ffffff', dur = 3200): void { bus.emit('toast', msg, color, dur); }
export function hint(key: string, msg: string): void {
  if (G.hintsSeen[key]) return;
  G.hintsSeen[key] = true;
  bus.emit('hint', msg);
  save();
}
