/**
 * Whether a job board that was waiting to be shown should still open (#57). Online, a board can arrive just as the
 * player chooses from the one already open (the authority re-sends an open board when its rows change): by the time its
 * short delay ends they are driving, and a board over the road could only be refused. Solo boards always open.
 */
export const boardStillWanted = (online: boolean, mode: string): boolean => !online || mode === 'board';
