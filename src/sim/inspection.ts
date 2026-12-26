/**
 * A roadside inspection as its two parties are shown it (#67): shared by the server, the client and the screens. The
 * server's record (`src/inspect.ts`) holds more. An officer is told what a finished check found and nothing of what it
 * could have missed; the driver is told which check is under way and whether each finished one was clear.
 *
 * Controls: `{ k: 'check', check }`, `{ k: 'handOver', on }`, `{ k: 'takeOver', ship }`. Release is `{ k: 'stopEnd' }` (#66).
 */
import type { Registration } from './sightings';

/** `scan` is the standard scanner every patrol car has; `deep` is an inspection unit's, which sees into compartments */
export type CheckKind = 'papers' | 'cargo' | 'scan' | 'deep';
export const CHECKS: readonly CheckKind[] = ['papers', 'cargo', 'scan', 'deep'];
export const CHECK_LABEL: Record<CheckKind, string> = { papers: 'Papers', cargo: 'Cargo', scan: 'Scan', deep: 'Inspection unit scan' };

/** what a check found. Only `more`, `other` and `compartment` support an arrest */
export type FindingCode = 'in-order' | 'matches' | 'clear' | 'heavy' | 'more' | 'other' | 'compartment';
export const GROUNDS: readonly FindingCode[] = ['more', 'other', 'compartment'];

/** a check under way: `paused` says why its clock stands still, or is null while it runs */
export interface RunningCheck { check: CheckKind; leftS: number; paused: string | null }
/** what the papers say is aboard, and the station it is bound for */
export interface Declared { cargo: string; to: string | null }

export interface OfficerInspection {
  /** the stop it belongs to (`StopView.id`) */
  stop: number;
  role: 'officer';
  running: RunningCheck | null;
  /** finished checks, in order; `by` is the public name of the officer who made it */
  done: { check: CheckKind; code: FindingCode; text: string; by: string }[];
  /** from the papers, once they are checked; `declared.to` is a station id */
  registration: Registration | null;
  declared: Declared | null;
  /** what does not agree with the papers, apart from what they declare */
  discrepancies: string[];
  /** whether what has been found supports an arrest */
  grounds: boolean;
  /** the checks that can be started now, and why none can while the officer is not beside the vehicle */
  can: CheckKind[];
  blocked: string | null;
  /** times this vehicle was stopped in the half hour before */
  stopsBefore: number;
  /** offered to any officer who comes to take it over */
  handingOver: boolean;
}
export interface DriverInspection {
  stop: number;
  role: 'driver';
  running: RunningCheck | null;
  done: { check: CheckKind; clear: boolean }[];
}
/** a stop an officer beside it may take over: the stopped ship, and the public name of the officer who has it */
export interface TakeOver { ship: number; by: string }
export type InspectView = OfficerInspection | DriverInspection;

/** the line for a check under way */
export function runningLine(r: RunningCheck): string {
  return r.paused ? `${CHECK_LABEL[r.check]} check paused: ${r.paused}` : `${CHECK_LABEL[r.check]} check under way · ${r.leftS} s`;
}
/** the driver's line for a finished check */
export const doneLine = (d: DriverInspection['done'][number]): string => `${CHECK_LABEL[d.check]}: ${d.clear ? 'clear' : 'not clear'}`;
