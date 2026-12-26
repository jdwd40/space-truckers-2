/**
 * Parking off the running lanes (#126): one rule for drivers, AI ships and police stops, in a lay-by or on the shoulder.
 *
 * A ship is longer than the one position the traffic model keeps for it. Its body follows where its nose has been, so a
 * rig that moves across while it hardly rolls ends up lying across the road with its trailer in the running lane. Hence:
 *
 * - on to or off a lay-by or the shoulder a ship moves across only as it rolls forward (`slope`): never sideways at rest;
 * - its body counts where it really is: until the tail has followed the nose over, the ship still stands in the lane it
 *   is leaving, to the ships behind it and to anything that hits it (`Veh.swing`, in src/traffic.ts);
 * - it is parked once all of it stands straight in the strip, and a place to park is one with room to get there
 *   (`berth` below for a lay-by; `runIn` for the shoulder).
 */
import { LW, type Aux } from './network';

/**
 * Tuning.
 * - `slope`: the most a ship moves across for what it rolls forward: a lane's width takes about 70;
 * - `enterV`, `slowing`: an AI ship is down to this speed where it turns into a lay-by, braking this hard at most;
 * - `cross`: what an AI ship is allowed from the start of the bay until its nose is across (it signals, then turns);
 * - `spare`: added to every length needed, for stopping short;
 * - `gap`: kept between two parked ships, and from the start of the bay;
 * - `exit`: kept clear at the far end of a lay-by, so that a ship leaving has room to roll while it moves out;
 * - `clear`: a body counts as inside a strip within this of its centre line.
 */
export const PARKING = { slope: 0.45, enterV: 70, slowing: 70, cross: 120, spare: 20, gap: 10, exit: 80, clear: 6 };

/** how far a ship `len` long rolls, once its nose is across, until all of it stands straight behind it */
export const straightIn = (len: number): number => len + PARKING.spare;
/** how far a ship `len` long rolls from where it starts to move over at low speed until all of it stands straight */
export const runIn = (len: number, across = LW): number => across / PARKING.slope + straightIn(len);

interface Occupant { totLen?: number }
export interface Berth { slot: number; /** where the ship starts to move over */ from: number }

/**
 * The berth in lay-by `z` for a ship `len` long, or null when it does not fit: the slot its nose stops at, with all of
 * it inside the bay, clear of the ships parked there, and with room to get straight on the way in.
 *
 * - `s`: the ship's nose now. `inBay`: its nose is already across, in the bay; otherwise it is in the running lane and
 *   turns in at the start of the bay, or past the last ship parked before its berth.
 * - `prefer`: `front` takes the furthest berth it fits, which leaves the room behind it for the next ship (AI);
 *   `near` takes the first one (a driver, who is being waited for).
 */
export function berth(z: Aux, len: number, s: number, o: { inBay?: boolean; prefer?: 'front' | 'near'; self?: unknown } = {}): Berth | null {
  const slots = z.slots ?? [], order = slots.map((_, i) => i);
  if ((o.prefer ?? 'front') === 'front') order.reverse();
  for (const i of order) {
    const sl = slots[i];
    if (sl.occ && sl.occ !== o.self) continue;
    const tail = sl.s - len;
    if (tail < z.s0 + PARKING.gap || sl.s > z.s1 - PARKING.exit) continue;
    let from = Math.max(s, z.s0), ok = true;
    for (const [j, other] of slots.entries()) {
      if (j === i || !other.occ || other.occ === o.self) continue;
      if (j < i) {
        // a ship parked before the berth: clear of its nose, turning in beyond it; from inside the bay there is no way past it
        if (other.s + PARKING.gap > tail || (o.inBay && s < other.s)) ok = false;
        from = Math.max(from, other.s + PARKING.gap);
      } else if (sl.s + PARKING.gap > other.s - ((other.occ as Occupant).totLen ?? 0)) ok = false;
    }
    if (!ok || from + (o.inBay ? straightIn(len) : PARKING.cross + straightIn(len)) > sl.s) continue;
    return { slot: i, from };
  }
  return null;
}
