/**
 * The duty statement (#72) as an officer is shown it: what a shift has earned, line by line. Rules: docs/duty-pay.md.
 * Shared with the browser, so nothing here decides anything.
 */

/** salary for a paid minute. A career's time on duty is read back from the salary paid (#73), so this cannot change by itself */
export const PAY_RATE = 100;

/** one thing that changed an officer's pay or reputation, or that was looked at and changed neither */
export interface DutyLine { atMs: number; text: string; pay: number; reputation: number }

export interface DutyStatement {
  startedMs: number;
  /** null while the shift is under way */
  endedMs: number | null;
  /** whole minutes on duty that count for pay, and how many of them have not been paid yet */
  paidMin: number; dueMin: number;
  /** salary for the time paid, before anything else */
  base: number;
  /** what a poor reputation took off the salary (0 or less) */
  adjustment: number;
  /** `base`, `adjustment` and every line's pay: what this shift has put into the officer's wallet */
  total: number;
  /** the change in professional reputation over the shift */
  reputation: number;
  /** everything but salary, oldest first */
  lines: DutyLine[];
  /** older lines no longer listed; they still count in the totals */
  earlier: number;
}

/** the statement of the shift under way, or once the one just finished, with the officer's standing now */
export interface DutyRec extends DutyStatement {
  /** whether time is counting for pay now, and why not */
  counting: boolean; why: string | null;
  wallet: number; standing: number;
}
