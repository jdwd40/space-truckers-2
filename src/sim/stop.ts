/**
 * A traffic stop as both parties are shown it (#66): shared by the server, the client and the screens. The server's
 * record (`src/stops.ts`) holds more; nothing here says anything about what the stopped driver carries.
 */
export type StopDir = 'nearest' | 'place' | 'follow';
export const STOP_DIRS: readonly StopDir[] = ['nearest', 'place', 'follow'];
/**
 * `ordered`: the order is given. `complying`: the driver is on the way to stopping. `stopped`: at rest in a safe
 * place. `refused`: a real chance to stop was ignored. `cancelled`: ended before the vehicle stopped. `released`:
 * let go after stopping. `arrested`: arrested on what an inspection found (#68).
 */
export type StopState = 'ordered' | 'complying' | 'stopped' | 'refused' | 'cancelled' | 'released' | 'arrested';
export type StopPlaceKind = 'shoulder' | 'layby';

/** a safe place to stop, as it is offered and shown: `dist` is along the road from the stopped vehicle, to the nearest 50 */
export interface StopPlaceView { kind: StopPlaceKind; name: string; dist: number }

export interface StopView {
  id: number;
  role: 'officer' | 'driver';
  state: StopState;
  dir: StopDir;
  /** where to stop; null when following, when no safe place is in reach yet, and once stopped or ended */
  place: StopPlaceView | null;
  /** whole seconds left to comply; 0 once stopped or ended. It stands still while `wait` is set */
  leftS: number;
  /** why the clock stands still, in plain words; null while it runs */
  wait: string | null;
  /** how the stop ended, in plain words; null while it is open */
  why: string | null;
  /** the other party's ship id, to mark on the road: the stopped vehicle for the officer, the patrol car for the driver */
  ship: number | null;
}

/** the line of guidance for a stop, the same words for both parties but for who is addressed */
export function stopLine(v: StopView): string {
  const you = v.role === 'driver';
  if (v.state === 'stopped') return you ? 'Stopped. Wait for the officer' : 'Vehicle stopped';
  if (v.state === 'released') return you ? 'You are free to go' : 'Vehicle released';
  if (v.state === 'arrested') return you ? 'You have been arrested' : 'Arrest made';
  if (v.state === 'cancelled') return `Stop cancelled: ${v.why}`;
  if (v.state === 'refused') return you ? `You did not stop: ${v.why}` : `Refused: ${v.why}`;
  const where = v.dir === 'follow' ? (you ? 'Follow the patrol car and stop behind it' : 'Lead the vehicle to a safe place and stop')
    : v.place ? `${you ? 'Pull over' : 'Pulling over'}: ${v.place.name}, ${v.place.dist >= 1000 ? `${(v.place.dist / 1000).toFixed(1)} km` : `${v.place.dist} m`}`
    : you ? 'Pull over at the next safe place' : 'Pulling over at the next safe place';
  return v.wait ? `${where} · waiting: ${v.wait}` : v.dir === 'follow' ? where : `${where} · ${v.leftS} s`;
}
