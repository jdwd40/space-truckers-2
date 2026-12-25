/**
 * Interest management (#53): which ships a driver is told about, and how often, so that what every client is sent
 * stays bounded however busy the roads are and two drivers in sight of each other are told about the same ships.
 *
 * - Every ship within `inner` of the rig is in every snapshot, nearest first. That is the stretch the rig plans
 *   against (its leader, the gaps it merges into) and what the screen shows, so two rigs near each other are both
 *   told about everything between them: the selection depends only on where things are, never on who else is
 *   connected.
 * - Ships further out, to `outer`, are sent every `outerEvery`th snapshot each (by id, so the load spreads evenly),
 *   nearest first, within the cap. The client dead-reckons them between samples and keeps one it has not heard of
 *   for `lingerSnaps` snapshots (at the rate the welcome announced, see `lingerSeconds`) before dropping it, which
 *   outlasts the skipped snapshots at any supported snapshot rate and the authority's own memory of what it has told
 *   the client (`forgetAfter`): a ship the client has dropped is always one whose fixed details go again when it is next
 *   sent.
 * - A durable ship (an incident's casualties and crews, a patrol case, pinned freight) is in every snapshot wherever
 *   it is within `outer`: a scene a driver can see is never missing a vehicle.
 *
 * Pure: it runs the same in the authority and in tests, and nothing here knows about sockets or seats.
 */
import type { Veh } from '../traffic';
import { LIMITS } from './protocol';

export interface InterestPolicy {
  inner: number; outer: number; outerEvery: number; cap: number; lingerSnaps: number; forgetAfter: number;
}

export const INTEREST: InterestPolicy = {
  /** ships within this of the rig are in every snapshot */
  inner: 2200,
  /** ships out to here are sent too, thinned */
  outer: LIMITS.aoiRadius,
  /** a ship beyond `inner` is in one snapshot in this many */
  outerEvery: 3,
  /** the most ships one snapshot carries (the protocol's bound) */
  cap: LIMITS.maxSnapshotVehicles,
  /** snapshots a client keeps a ship it has not been told about again (0.3 s at 20 Hz, 1.2 s at 5 Hz); more than `outerEvery` and more than `forgetAfter` */
  lingerSnaps: 6,
  /** snapshots after which the authority forgets it has told a client a ship's fixed details, so they are sent again when the ship returns; fewer than the client's `lingerSnaps` */
  forgetAfter: 2,
};

/** how long a client keeps a ship it has not heard of, in seconds, at `snapshotHz` snapshots a second */
export function lingerSeconds(snapshotHz: number, policy: InterestPolicy = INTEREST): number {
  const hz = snapshotHz > 0 && Number.isFinite(snapshotHz) ? snapshotHz : 20;
  return policy.lingerSnaps / hz;
}

export interface Interested { v: Veh; d2: number; tier: 0 | 1 }

export interface InterestQuery {
  /** where the viewer's rig is */
  x: number; y: number;
  /** the snapshot's number: outer-ring ships are thinned by it */
  k: number;
  /** ships never sent this way (the drivers' rigs go as rig records) */
  skip?: (v: Veh) => boolean;
  /** ships sent in every snapshot wherever they are within `outer` (durable ones) */
  always?: (v: Veh) => boolean;
}

/** the ships a viewer is told about in one snapshot, nearest first, inner ring before outer */
export function selectInterest(vs: Iterable<Veh>, q: InterestQuery, policy: InterestPolicy = INTEREST): Interested[] {
  const R = policy.outer, R2 = R * R, I2 = policy.inner * policy.inner;
  const out: Interested[] = [];
  for (const v of vs) {
    if (v.dead || q.skip?.(v)) continue;
    const dx = v.x - q.x, dy = v.y - q.y;
    if (Math.abs(dx) > R || Math.abs(dy) > R) continue;
    const d2 = dx * dx + dy * dy;
    if (d2 > R2) continue;
    const tier: 0 | 1 = d2 <= I2 || q.always?.(v) ? 0 : 1;
    if (tier === 1 && (v.id + q.k) % policy.outerEvery !== 0) continue;
    out.push({ v, d2, tier });
  }
  out.sort((a, b) => a.tier - b.tier || a.d2 - b.d2 || a.v.id - b.v.id);
  if (out.length > policy.cap) out.length = policy.cap;
  return out;
}
