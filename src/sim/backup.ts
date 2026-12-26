/**
 * Backup an officer has asked for (#62), as that officer is shown it. Pure data and one line of text: the authority
 * fills the record from the patrol roster (src/patrols.ts), the wire carries it, and the patrol panel prints
 * `backupLine`. An officer asks with the control `{ k: 'backup', on: true }` and cancels, or lets the unit go once
 * it has come, with `{ k: 'backup', on: false }`.
 */

/**
 * - `pending`: asked for; no unit chosen yet (it is chosen within one six-second beat);
 * - `assigned`: a unit is driving to the officer, `eta` seconds away;
 * - `arrived`: the unit is with the officer, and stays until it is released;
 * - `unavailable`: no unit can come, for the reason in `why`. The call stays open and is tried again on every beat
 *   until the officer cancels it.
 */
export type BackupState = 'pending' | 'assigned' | 'arrived' | 'unavailable';

export interface BackupRec {
  state: BackupState;
  /** the ship coming, by its id on the road; 0 when there is none, or it is out of sight */
  unit: number;
  /** what to call it: `Unit 3`, or `Response crew` for a crew already attending the incident the officer is at */
  name: string;
  /** seconds until it arrives, while `assigned` */
  eta: number;
  /** why no unit can come, while `unavailable` */
  why: string;
}

/** what the button does now: ask, cancel a call that has not arrived, or let the unit go */
export function backupButton(rec: BackupRec | null): { label: string; on: boolean } {
  if (!rec) return { label: 'Request backup', on: true };
  return { label: rec.state === 'arrived' ? 'Release unit' : 'Cancel backup', on: false };
}

/** the status line under the button; empty with no call */
export function backupLine(rec: BackupRec | null): string {
  if (!rec) return '';
  const who = rec.name || 'A unit';
  switch (rec.state) {
    case 'pending': return 'Backup requested — finding a unit';
    case 'assigned': return rec.eta > 0 ? `${who} on its way · ${rec.eta >= 90 ? `${Math.round(rec.eta / 60)} min` : `${Math.max(5, Math.round(rec.eta / 5) * 5)} s`}` : `${who} on its way`;
    case 'arrived': return `${who} on scene`;
    case 'unavailable': return `No unit available: ${rec.why || 'try again shortly'}`;
  }
}
