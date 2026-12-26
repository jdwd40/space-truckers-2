/** what decides whether a waiting job board opens in a shared world: the page's own mode, and what the authority last said */
export interface BoardGate {
  /** the page's mode; it stays behind the authority's while any control is unanswered, so only the title screen counts */
  mode: string;
  /** the mode the authority last reported for this driver */
  authorityMode: string;
  /** an accept or a departure for Police HQ is still unanswered */
  choosing: boolean;
}

/**
 * Whether a job board that was waiting to be shown should still open (#57). Online, a board can arrive just as the
 * player chooses from the one already open (the authority re-sends an open board when its rows change): by the time its
 * short delay ends they have chosen, and a board over the road could only be refused. A key pressed while docking must
 * not hide the board, however slow the link (#58), so the page's own mode does not decide. Solo boards (null) always open.
 */
export const boardStillWanted = (gate: BoardGate | null): boolean =>
  !gate || (gate.mode !== 'title' && gate.authorityMode === 'board' && !gate.choosing);

/** what a driver is told when a job they chose is not theirs after all, whatever the reason the server gave */
export function refusedJob(code: string, why: string): string {
  if (code === 'illegal') return /gone|not on offer/.test(why) ? 'That job has just gone. Here is what is left.' : `You could not take that job: ${why}`;
  if (code === 'stale') return 'The connection was slow and your choice did not get through. Please choose again.';
  return 'Your choice did not get through. Please choose again.';
}

/** what a player is told when a control was refused: the authority's reason when a rule forbade it, and never the network's own words */
export const plainRefusal = (msg: { code: string; why: string }): string =>
  msg.code === 'illegal' ? msg.why : 'That did not get through. Please try again.';
