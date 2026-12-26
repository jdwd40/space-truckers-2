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
 * - `clear`: a body counts as inside a strip within this of its centre line;
 * - `creep`: a driver braking on the way on to a strip rolls on at this until the rig is straight, then stops;
 * - `boxed`, `lock`: a ship at rest within `boxed` of a ship standing ahead of it on the strip has no room to roll out:
 *   it turns its nose out on the spot at `lock` a second, and its body follows as it drives away.
 */
export const PARKING = { slope: 0.45, enterV: 100, slowing: 70, cross: 120, spare: 20, gap: 10, exit: 80, clear: 6, creep: 45, boxed: 30, lock: 20 };

/** how far a ship `len` long rolls, once its nose is across, until all of it stands straight behind it */
export const straightIn = (len: number): number => len + PARKING.spare;
/** how far a ship `len` long rolls from where it starts to move over at low speed until all of it stands straight */
export const runIn = (len: number, across = LW): number => across / PARKING.slope + straightIn(len);

interface Occupant { totLen?: number }
/** a ship standing in the strip: its nose and its length */
export interface Standing { s: number; totLen: number }
export interface Berth { slot: number; /** where the ship starts to move over */ from: number }

/**
 * The berth in lay-by `z` for a ship `len` long, or null when it does not fit: the slot its nose stops at, with all of
 * it inside the bay, clear of the ships parked there, and with room to get straight on the way in.
 *
 * - `s`: the ship's nose now. `inBay`: its nose is already across, in the bay; otherwise it is in the running lane and
 *   turns in at the start of the bay, or past the last ship parked before its berth.
 * - `prefer`: `front` takes the furthest berth it fits, which leaves the room behind it for the next ship (AI);
 *   `near` takes the first one (a driver, who is being waited for).
 * - `standing`: the ships in the bay now, whether they have a berth or not: one held there by the police has none, and
 *   one pulling out has not left yet.
 */
export function berth(z: Aux, len: number, s: number, o: { inBay?: boolean; prefer?: 'front' | 'near'; self?: unknown; standing?: Standing[] } = {}): Berth | null {
  const slots = z.slots ?? [], order = slots.map((_, i) => i);
  if ((o.prefer ?? 'front') === 'front') order.reverse();
  // what is in the way: every berth taken, where its ship stands or will stand, and every other ship in the bay
  const taken: { nose: number; tail: number }[] = [];
  for (const sl of slots) if (sl.occ && sl.occ !== o.self) taken.push({ nose: sl.s, tail: sl.s - ((sl.occ as Occupant).totLen ?? 0) });
  for (const v of o.standing ?? []) if (v !== o.self && !slots.some((sl) => sl.occ === v)) taken.push({ nose: v.s, tail: v.s - v.totLen });
  for (const i of order) {
    const sl = slots[i];
    if (sl.occ && sl.occ !== o.self) continue;
    const tail = sl.s - len;
    if (tail < z.s0 + PARKING.gap || sl.s > z.s1 - PARKING.exit) continue;
    let from = Math.max(s, z.s0), ok = true;
    for (const t of taken) {
      if (t.nose + PARKING.gap <= tail) {
        // a ship before the berth: the turn in is beyond its nose; from inside the bay behind it there is no way past
        if (o.inBay && s < t.nose) ok = false;
        from = Math.max(from, t.nose + PARKING.gap);
      } else if (sl.s + PARKING.gap > t.tail) ok = false;
    }
    if (!ok || from + (o.inBay ? straightIn(len) : PARKING.cross + straightIn(len)) > sl.s) continue;
    return { slot: i, from };
  }
  return null;
}
