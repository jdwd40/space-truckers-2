/**
 * The police department's fleet and the officer ranks (#60, #73, docs/careers.md). Vehicles are issued at Police HQ for
 * a shift, never bought; which ones an officer may take depends on rank and professional reputation, looked at only when
 * the shift starts. Each better vehicle can do something no other can, and the authority asks the vehicle, not the
 * officer. Names and figures are tuning values; what a rank asks for is in src/sim/career.ts.
 */
import type { CareerView, CareerWork } from './career';
import type { DutyStatement } from './duty';
import { PATROL_CAR } from './patrol';

/** provisional ranks, lowest first; an officer career's `rank` indexes this */
export const OFFICER_RANKS = [
  'Probationary Officer', 'Patrol Officer', 'Senior Patrol Officer', 'Sergeant', 'Inspector', 'Chief Inspector', 'Superintendent',
] as const;

export const rankName = (rank: number) => OFFICER_RANKS[Math.max(0, Math.min(OFFICER_RANKS.length - 1, Math.floor(rank)))];

export interface FleetVehicle {
  id: string;
  name: string;
  /** what the department issues it for */
  role: string;
  minRank: number;
  minReputation: number;
  /** how it drives: as `PATROL_CAR`, whose size and manoeuvres every department vehicle has */
  drive: { readonly speed: number; readonly aMax: number; readonly bComf: number; readonly maxBrake: number };
  /** what only this vehicle can do, in words; null for the patrol car, which does all the basic police work */
  ability: string | null;
  /** its scanner sees into hidden compartments (#67) */
  deepScan?: boolean;
  /** it carries the engine immobiliser (#70) */
  immobiliser?: boolean;
  /** it can put up a roadblock (#70) */
  roadblock?: boolean;
  /** how many times faster it does an officer's timed work at a collision or a queue (#71); 1 when absent */
  sceneWork?: number;
}

export const FLEET: readonly FleetVehicle[] = [
  {
    id: 'patrol', name: 'Patrol car', role: 'General patrol', minRank: 0, minReputation: 0,
    drive: { speed: PATROL_CAR.speed, aMax: PATROL_CAR.aMax, bComf: PATROL_CAR.bComf, maxBrake: PATROL_CAR.maxBrake }, ability: null,
  },
  {
    id: 'interceptor', name: 'Interceptor', role: 'Interception', minRank: 2, minReputation: 15,
    drive: { speed: 1.375, aMax: 160, bComf: 220, maxBrake: 540 }, ability: 'Faster than any other, with an engine immobiliser', immobiliser: true,
  },
  {
    id: 'inspection', name: 'Inspection unit', role: 'Specialist inspection', minRank: 3, minReputation: 35,
    drive: { speed: 1.2, aMax: 120, bComf: 210, maxBrake: 520 }, ability: 'Scanner that sees into hidden compartments', deepScan: true,
  },
  {
    id: 'heavy', name: 'Heavy response', role: 'Heavy response', minRank: 4, minReputation: 60,
    drive: { speed: 1.15, aMax: 105, bComf: 240, maxBrake: 600 }, ability: 'Roadblocks, and half the time to secure a scene or manage a queue', roadblock: true, sceneWork: 2,
  },
];

export const fleetVehicle = (id: string) => FLEET.find((v) => v.id === id) ?? null;
/** how the vehicle issued for a shift drives */
export const driveOf = (id: string) => (fleetVehicle(id) ?? FLEET[0]).drive;

/** an officer's standing, as the department sees it. `funds`: their pay, apart from the trucker's money (#72); `work`: what they have been credited with (#73) */
export interface OfficerStanding { rank: number; reputation: number; funds?: number; work?: CareerWork }

/** why `v` cannot be issued to an officer of this standing, or null when it can */
export function lockedReason(v: FleetVehicle, o: OfficerStanding): string | null {
  const why: string[] = [];
  if (o.rank < v.minRank) why.push(`needs rank ${rankName(v.minRank)} (you are ${rankName(o.rank)})`);
  // (a vehicle that asks for none is open to an officer whose reputation has fallen below 0: nobody is suspended by it, #68)
  if (v.minReputation > 0 && o.reputation < v.minReputation) why.push(`needs professional reputation ${v.minReputation} (you have ${o.reputation})`);
  return why.length ? why.join('; ') : null;
}

/** one line of the HQ desk's fleet list */
export interface FleetChoice { id: string; name: string; role: string; ability: string | null; locked: string | null }

export const fleetFor = (o: OfficerStanding): FleetChoice[] =>
  FLEET.map((v) => ({ id: v.id, name: v.name, role: v.role, ability: v.ability, locked: lockedReason(v, o) }));

/**
 * The Police HQ desk (#60), as the authority offers it to one driver: their careers' standing, the department fleet
 * with why each locked vehicle is locked, and why a shift cannot start or end here now.
 */
export interface HQDesk {
  hq: string;
  role: 'trucker' | 'officer';
  /** the vehicle issued for the shift under way, if any */
  duty: string | null;
  rank: string; reputation: number;
  /** the next rank and how far along the officer is with everything it asks for (#73) */
  career: CareerView;
  fleet: FleetChoice[];
  /** why starting a shift (as a trucker) or ending one (as an officer) is not possible here now; empty when it is */
  blockers: string[];
  /** the officer's last shifts, newest first (#72) */
  statements?: DutyStatement[];
}
