/**
 * The police department's fleet and the officer ranks (#60, plan "Pay, reputation and fleet"). Vehicles are issued at
 * Police HQ for a shift, never bought; which ones an officer may take depends on rank and professional reputation.
 * Names and thresholds are tuning values (promotion itself is #73).
 */
import type { DutyStatement } from './duty';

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
  /** its scanner sees into hidden compartments (#67) */
  deepScan?: boolean;
}

export const FLEET: readonly FleetVehicle[] = [
  { id: 'patrol', name: 'Patrol car', role: 'General patrol', minRank: 0, minReputation: 0 },
  { id: 'interceptor', name: 'Interceptor', role: 'Interception', minRank: 2, minReputation: 50 },
  { id: 'inspection', name: 'Inspection unit', role: 'Specialist inspection', minRank: 3, minReputation: 100, deepScan: true },
  { id: 'heavy', name: 'Heavy response', role: 'Heavy response', minRank: 4, minReputation: 150 },
];

export const fleetVehicle = (id: string) => FLEET.find((v) => v.id === id) ?? null;

/** an officer's standing, as the department sees it. `funds`: their pay, apart from the trucker's money (#72) */
export interface OfficerStanding { rank: number; reputation: number; funds?: number }

/** why `v` cannot be issued to an officer of this standing, or null when it can */
export function lockedReason(v: FleetVehicle, o: OfficerStanding): string | null {
  const why: string[] = [];
  if (o.rank < v.minRank) why.push(`needs rank ${rankName(v.minRank)} (you are ${rankName(o.rank)})`);
  // (a vehicle that asks for none is open to an officer whose reputation has fallen below 0: nobody is suspended by it, #68)
  if (v.minReputation > 0 && o.reputation < v.minReputation) why.push(`needs professional reputation ${v.minReputation} (you have ${o.reputation})`);
  return why.length ? why.join('; ') : null;
}

/** one line of the HQ desk's fleet list */
export interface FleetChoice { id: string; name: string; role: string; locked: string | null }

export const fleetFor = (o: OfficerStanding): FleetChoice[] =>
  FLEET.map((v) => ({ id: v.id, name: v.name, role: v.role, locked: lockedReason(v, o) }));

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
  fleet: FleetChoice[];
  /** why starting a shift (as a trucker) or ending one (as an officer) is not possible here now; empty when it is */
  blockers: string[];
  /** the officer's last shifts, newest first (#72) */
  statements?: DutyStatement[];
}
