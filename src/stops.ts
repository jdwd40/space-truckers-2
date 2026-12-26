/**
 * Traffic stops (#66): an officer gets behind a vehicle, puts the lights on and orders it to pull over at the nearest
 * safe place, at a safe place of the officer's choosing, or to follow the patrol car. The driver, human or AI, keeps
 * control; the server judges from where and when the vehicle stops whether the order was obeyed.
 *
 * One record per stop, kept by the server and saved: who ordered whom, how, where, the clock, what the officer had
 * looked up, and how it ended. Both parties are shown the same guidance from it. A stop ends `stopped` and later
 * `released`, or `refused`, or `cancelled`; inspection (#67) takes up a stopped vehicle and pursuit (#69) a refusal.
 *
 * An AI driver answers through `Crime.decide` (#64), once, after the delay of its personality, which does not depend on
 * what it carries. Nothing a record or a message says differs between a guilty and an innocent driver before the
 * driver acts.
 */
import type { Crime, Risk } from './crime';
import type { Aux, Network, Seg } from './network';
import type { Traffic, Veh } from './traffic';
import { berth } from './parking';
import type { WorldSystem } from './multiplayer/lifecycle';
import { DOCK_APPROACH } from './sim/dock';
import type { Sighting } from './sim/sightings';
import type { StopDir, StopPlaceKind, StopPlaceView, StopState, StopView } from './sim/stop';

export type { StopDir, StopState, StopView } from './sim/stop';

/**
 * Tuning.
 * - `range`, `lanes`: the target must be this near ahead of the officer on the same carriageway, and within so many lanes.
 * - `look`: how far ahead safe places are looked for.
 * - `shoulderLen`, `clear`: a shoulder stopping place is a stretch this long with this much clear of slip roads, closed
 *   lanes and standing vehicles on either side.
 * - `brake`, `brakeLoaded`, `react`, `perLane`: how far ahead of the vehicle the first place may start: reaction time,
 *   braking from its speed (a rig with trailers brakes more gently) and room to cross each lane.
 * - `margin`, `pace`: the time allowed is the reaction time, the distance at `pace` of the vehicle's speed, the braking
 *   and `margin` on top.
 * - `queueV`, `queueGap`: slower than this with something this close ahead is a queue: the clock stands still.
 * - `rest`: at rest below this speed.
 * - `followGap`, `followAhead`, `followS`: following means within `followGap` behind the patrol car and not more than
 *   `followAhead` past it; out of that for `followS` of running clock is a refusal.
 * - `behind`: an AI driver stops this far behind the patrol car when following.
 * - `absentS`: a stop whose officer is not within `near` of the vehicle (or has left the road) for this long ends, and
 *   the driver is free: nobody is held for ever.
 * - `driveOff`: a stopped driver who moves this far has driven off.
 * - `plainDelayS`: how long an AI driver without an identity (a bus, a taxi) takes to start stopping.
 * - `closedKept`: finished records kept for inspection, pursuit and the delivery clock.
 */
export const STOP = {
  range: 450, lanes: 2,
  look: 7000,
  shoulderLen: 500, clear: 150,
  brake: 45, brakeLoaded: 30, react: 1.5, perLane: 90,
  margin: 12, pace: 0.7,
  queueV: 10, queueGap: 80,
  rest: 3,
  followGap: 2500, followAhead: 600, followS: 25, behind: 70,
  absentS: 180, near: 1500,
  driveOff: 150,
  plainDelayS: 3,
  closedKept: 50,
  /** refusals are kept apart from other ended stops, so cancelled orders cannot push them out (#67 to #69 rely on them) */
  refusedKept: 200,
  /** an officer's next order comes no sooner than this after their last */
  againS: 3,
  /** traffic this close ahead holding the driver under the pace the clock assumed: the clock stands still */
  trafficGap: 250,
  /** a place passed faster than this is passed, whatever the lane */
  passV: 60,
  /** a driver at rest with the tail of the rig still in a running lane is told to pull forward: the clock waits this long, once */
  askewS: 12,
  /** told to follow, a driver slower than this while the patrol car pulls away has dropped back */
  followMin: 100,
  /** places offered for the officer to choose from start this many seconds of the ship's travel beyond its braking room */
  offerS: 5,
  /** how long a stop that has ended is still shown to both parties */
  shownS: 6,
} as const;

export interface StopPlace { kind: StopPlaceKind; seg: number; s0: number; s1: number; name: string }
type Target = { kind: 'ai'; ship: number; key: string | null } | { kind: 'driver'; key: string };

/** a stop as the server keeps it */
export interface StopRecord {
  id: number;
  officer: string;
  target: Target;
  dir: StopDir;
  place: StopPlace | null;
  state: StopState;
  /** why it ended, or why the clock stands still; plain words for both parties */
  why: string;
  orderedMs: number; decidedMs: number | null; stoppedMs: number | null; endedMs: number | null;
  /** clock left to comply, and whether it is standing still (no safe place in reach, a queue, a slip road, somebody away) */
  leftMs: number; waiting: boolean;
  /** how long the driver has been kept standing: from coming to rest, never while still driving. Added to the delivery clock of a driver who is let go (#68) */
  heldMs: number;
  /** how long the officer has been away from the vehicle */
  absentMs: number;
  /** the clock ran while the vehicle passed its stopping place: there was a real chance to stop */
  chance: boolean;
  /** the speed the clock assumed on the way to the place */
  paceV: number;
  /** told to follow: the road the patrol car was on when it was last in front and in reach; null until it has been */
  led: string | null;
  /** where the vehicle came to rest */
  restS: number | null;
  /** the vehicle's plate, when the officer had looked it up (#65) before the order; an ordinary ship's plate is kept nowhere else */
  plate: string | null;
  /**
   * what the officer had to go on when the order was given (#65): their lookups of this vehicle, and the sightings
   * they had pinned, copied whole since a sighting is gone after a few minutes
   */
  evidence: { lookups: { atMs: number; plate: string }[]; sightings: Sighting[] };
}

export interface StopOfficer { key: string; veh: Veh; road: boolean }
/** `docking`: on the approach to a station's dock, or in it */
export interface StopDriver { key: string; veh: Veh; road: boolean; officer: boolean; docking: boolean }
export interface StopWorld {
  net: Network; traffic: Traffic; crime: Crime;
  /** where rigs stop at a station's dock, by its arrival road */
  dockS: ReadonlyMap<Seg, number>;
  officers(): StopOfficer[];
  drivers(): StopDriver[];
  /** whether `key` still has a place in the world: connected, or away within the grace period */
  holdsSlot(key: string): boolean;
  /** whether `key` is on a patrol shift, connected or not */
  onDuty(key: string): boolean;
  /** officer `key`'s lookups of ship `ship` and their pinned sightings */
  evidence(key: string, ship: number): StopRecord['evidence'];
  /** a stop has ended, however it did (#68); `v` is its vehicle, while there is one */
  ended(r: StopRecord, v: Veh | null): void;
  /**
   * the driver of `r` has given up their place in the world: true when that is dealt with (an arrest on evidence already
   * found, #68), or has to wait; false, and the stop is cancelled
   */
  left(r: StopRecord): boolean;
}
/** a stop's name for good: its number alone can come round again after a crash, as the world restarts from its last save */
export const stopKey = (r: Pick<StopRecord, 'id' | 'orderedMs'>) => `stop:${r.id}:${r.orderedMs}`;

/** why an order the officer called off themselves ended (#72 counts those) */
export const CANCELLED_BY_OFFICER = 'cancelled by the officer';

export interface StopsCheckpoint { v: number; next: number; open: StopRecord[]; closed: StopRecord[] }
export const STOPS_VERSION = 1;

const OPEN: readonly StopState[] = ['ordered', 'complying', 'stopped'];
const isOpen = (r: StopRecord) => OPEN.includes(r.state);
const offRunning = (v: Veh) => v.lane >= v.seg.lanes;
/** a patrol car: an officer's, or one of the roster's */
const isPolice = (v: Veh) => v.type === 'police' || (v.isPlayer && v.livery === 'patrol');

export class Stops implements WorldSystem {
  readonly name = 'stops';
  /** goes up whenever any record changes */
  v = 1;
  private open: StopRecord[] = [];
  private closed: StopRecord[] = [];
  private next = 1;
  private readonly segIndex = new Map<Seg, number>();
  /** AI ships held for a stop, to let go again */
  private held = new Map<number, Veh>();
  /** refused AI ships stay engaged for a pursuit to take up; with none, they are let go after a while */
  private loose: { key: string | null; ship: Veh; untilMs: number }[] = [];

  constructor(private readonly world: StopWorld, private readonly nowMs: () => number) {
    world.net.segs.forEach((s, i) => this.segIndex.set(s, i));
  }

  // ---------- giving and ending an order ----------

  /** why `officer` cannot order ship `shipId` to stop now, or null with the order given */
  order(officerKey: string, shipId: number, dir: StopDir, choice?: number): string | null {
    const o = this.world.officers().find((x) => x.key === officerKey);
    if (!o || !o.road) return 'the patrol car is not on the road';
    if (!o.veh.beacons) return 'put your lights on first';
    if (this.open.some((r) => r.officer === officerKey)) return 'you already have a vehicle stopped';
    const now = this.nowMs(), last = this.ordered.get(officerKey);
    if (last !== undefined && now - last < STOP.againS * 1000) return 'wait a moment before ordering again';
    const t = this.world.traffic.vs.find((v) => v.id === shipId && !v.dead);
    if (!t || t === o.veh) return 'no such vehicle';
    const bad = this.unfit(o.veh, t);
    if (bad) return bad;
    if (this.recordOf(t)) return 'that vehicle is already being stopped';
    let place: StopPlace | null = null;
    if (dir === 'place') {
      // the place the officer was shown and tapped, not whatever stands at that position in the list by now
      const shown = this.offered.get(officerKey), picked = shown?.ship === shipId && choice !== undefined ? shown.places[choice] : undefined;
      if (!picked) return 'ask for the stopping places again';
      if (!this.usable(picked, t) || !this.brakeRoomTo(t, picked)) return 'that stopping place cannot be used any more';
      place = picked;
    } else if (dir === 'nearest') place = this.places(t)[0] ?? null;
    this.ordered.set(officerKey, now);
    // a ship that refused before is engaged afresh: its old engagement no longer runs out under this stop
    this.loose = this.loose.filter((l) => l.ship !== t);
    const driver = t.isPlayer ? this.world.drivers().find((d) => d.veh === t)! : null;
    const target: Target = driver ? { kind: 'driver', key: driver.key } : { kind: 'ai', ship: t.id, key: this.world.crime.know(t) };
    if (!driver) { if (!this.world.traffic.durableOf(t)) this.world.traffic.pin(t, 'case'); this.held.set(t.id, t); }
    const r: StopRecord = {
      id: this.next++, officer: officerKey, target, dir, place, state: 'ordered', why: '',
      orderedMs: now, decidedMs: null, stoppedMs: null, endedMs: null, leftMs: 0, waiting: false, heldMs: 0, absentMs: 0, chance: false, paceV: 60, led: null, restS: null,
      plate: null, evidence: this.world.evidence(officerKey, t.id),
    };
    r.plate = r.evidence.lookups[0]?.plate ?? null;
    this.allow(r, t);
    this.open.push(r);
    this.v++;
    return null;
  }

  /** the officer ends their stop: an order not yet obeyed is cancelled, a stopped vehicle released */
  end(officerKey: string): string | null {
    const r = this.open.find((x) => x.officer === officerKey);
    if (!r) return 'you have no vehicle stopped';
    this.close(r, r.state === 'stopped' ? 'released' : 'cancelled', r.state === 'stopped' ? 'released by the officer' : CANCELLED_BY_OFFICER);
    return null;
  }

  /** end the stop of a stopped vehicle as `state` (#68); false when it is over already */
  finish(id: number, state: 'released' | 'arrested', why: string): boolean {
    const r = this.open.find((x) => x.id === id && x.state === 'stopped');
    if (!r) return false;
    this.close(r, state, why);
    return true;
  }
  /** the server has put `key`'s stopped rig down elsewhere: it has not driven off, and is held where it is now (#68) */
  moved(key: string): void {
    const r = this.open.find((x) => x.state === 'stopped' && x.target.kind === 'driver' && x.target.key === key), v = r && this.vehicle(r.id);
    if (r && v) r.restS = v.s;
  }
  /** after a restart: stops that ended after the save the world came back from, as the kept seats tell (#68), end as they did */
  reconcile(how: (r: StopRecord) => { state: StopState; why: string } | null): void {
    for (const r of [...this.open]) { const e = how(r); if (e) this.close(r, e.state, e.why); }
    for (const r of this.closed) { const e = how(r); if (e) { r.state = e.state; r.why = e.why; } }
  }

  /** the safe places ahead of ship `shipId` that an officer could choose from; empty when it cannot be stopped by them */
  options(officerKey: string, shipId: number): StopPlace[] {
    const o = this.world.officers().find((x) => x.key === officerKey), t = this.world.traffic.vs.find((v) => v.id === shipId && !v.dead);
    this.offered.delete(officerKey);
    if (!o || !o.road || !t || t === o.veh || this.unfit(o.veh, t)) return [];
    // (with time for the officer to look and tap: a place that starts just beyond the braking room is gone a moment later)
    const places = this.places(t, STOP.offerS * t.v);
    this.offered.set(officerKey, { ship: shipId, places });
    return places;
  }
  /** the places each officer was last offered, and for which ship: a choice names one of those, wherever it is in the list by now */
  private offered = new Map<string, { ship: number; places: StopPlace[] }>();

  /** why `t` is not a vehicle `officer` can stop from where they are; null when it is */
  private unfit(officer: Veh, t: Veh): string | null {
    if (t.type === 'police' || t.type === 'tow' || t.emergency || t.resp || t.incidentResponder) return 'that is not a vehicle you can stop';
    if (t.isPlayer) {
      const d = this.world.drivers().find((x) => x.veh === t);
      if (!d || d.officer) return 'that is not a vehicle you can stop';
      if (d.docking) return 'that vehicle is docking';
      if (!d.road) return 'that vehicle cannot be stopped now';
    } else if (t.state !== 'drive') return 'that vehicle cannot be stopped now';
    if (t.seg.kind !== 'motorway' || t.lane < 0 || t.lane >= t.seg.lanes) return 'that vehicle cannot be stopped here';
    if (t.seg.road !== officer.seg.road || Math.cos(t.h - officer.h) < 0.5) return 'get behind the vehicle on its own carriageway';
    const dx = t.x - officer.x, dy = t.y - officer.y, ahead = dx * Math.cos(officer.h) + dy * Math.sin(officer.h);
    if (ahead <= 0) return 'get behind the vehicle first';
    if (Math.hypot(dx, dy) > STOP.range) return 'too far away: get closer behind the vehicle';
    if (Math.abs(t.lane - Math.min(officer.lane, officer.seg.lanes - 1)) > STOP.lanes) return 'get into a lane nearer the vehicle';
    return null;
  }

  // ---------- safe places ----------

  private brakeRoom(v: Veh): number {
    const a = v.trailers.length ? STOP.brakeLoaded : STOP.brake;
    return v.v * STOP.react + (v.v * v.v) / (2 * a) + STOP.perLane * Math.max(1, v.seg.lanes - v.lane);
  }

  /** whether a ship may come to rest on the shoulder of `seg` between `s0` and `s1` */
  private shoulderClear(seg: Seg, s0: number, s1: number, but?: Veh): boolean {
    if (seg.kind !== 'motorway' || !seg.shoulder || s0 < STOP.clear || s1 > seg.len - STOP.clear || s1 > (this.world.dockS.get(seg) ?? Infinity) - DOCK_APPROACH) return false;
    const a = s0 - STOP.clear, b = s1 + STOP.clear;
    if (seg.aux.some((z) => z.side === 1 && z.s1 > a && z.s0 < b)) return false;
    if (seg.blocks.some((k) => k.s1 > a - 300 && k.s0 < b + 300)) return false;
    // (a police car standing there is not in the way: the officer's own car at the stop, or a unit that came to help.
    // One that has crashed or broken down is, like any other ship)
    return !seg.veh.some((o) => o !== but && !o.dead && o.lane >= seg.lanes && o.s > a && o.s - o.totLen < b && !(isPolice(o) && o.state !== 'crashed' && o.state !== 'broken'));
  }

  /** up to three safe places ahead of `v` on its carriageway: the next two shoulder stretches and the next lay-by */
  places(v: Veh, beyond = 0): StopPlace[] {
    const out: StopPlace[] = [], first = this.brakeRoom(v) + beyond;
    let layby: StopPlace | null = null, lastShoulder = -Infinity;
    // `off`: how far the start of `seg` is ahead of the ship
    for (let seg: Seg | null = v.seg, off = -v.s; seg && off < STOP.look; off += seg.len, seg = seg.next) {
      if (seg.kind !== 'motorway') break;
      const idx = this.segIndex.get(seg)!;
      for (let s = Math.max(STOP.clear, Math.ceil((first - off) / 250) * 250); s + STOP.shoulderLen < seg.len && off + s < STOP.look; s += 250) {
        if (out.length >= 2 || off + s < lastShoulder + 1500 || !this.shoulderClear(seg, s, s + STOP.shoulderLen, v)) continue;
        out.push({ kind: 'shoulder', seg: idx, s0: s, s1: s + STOP.shoulderLen, name: `${seg.road} hard shoulder` });
        lastShoulder = off + s;
      }
      if (!layby) for (const lb of this.world.net.laybys) {
        // (a lay-by is a place for this ship when it has a berth the whole of it fits, #126)
        if (lb.seg !== seg || off + lb.aux.s0 < first || off + lb.aux.s0 > STOP.look || !berth(lb.aux, v.totLen, lb.aux.s0, { prefer: 'near', standing: this.world.traffic.standingIn(seg, lb.aux) })) continue;
        if (seg.blocks.some((k) => k.s1 > lb.aux.s0 - 300 && k.s0 < lb.aux.s1 + 300)) continue;
        layby = { kind: 'layby', seg: idx, s0: lb.aux.s0, s1: lb.aux.s1, name: lb.name };
        break;
      }
    }
    if (layby) out.push(layby);
    return out;
  }

  /** whether `v` can still pull up in `p` from where it is: its start is no nearer than the room it needs */
  private brakeRoomTo(v: Veh, p: StopPlace): boolean {
    const d = this.along(v, this.world.net.segs[p.seg], p.s0);
    return d !== null && d >= this.brakeRoom(v);
  }

  /** whether `p` can still be used by `v`: clear, and not behind it */
  private usable(p: StopPlace, v: Veh): boolean {
    const seg = this.world.net.segs[p.seg];
    if (this.along(v, seg, p.s1) === null) return false;
    if (p.kind === 'layby') {
      const lb = this.world.net.laybys.find((l) => l.seg === seg && l.aux.s0 === p.s0);
      if (!lb || seg.blocks.some((k) => k.s1 > p.s0 - 300 && k.s0 < p.s1 + 300)) return false;
      // its berth there already, or one it still fits from where it is
      return lb.aux.slots!.some((sl) => sl.occ === v) || !!berth(lb.aux, v.totLen, v.seg === seg ? v.s : lb.aux.s0, { prefer: 'near', self: v, inBay: v.seg === seg && offRunning(v), standing: this.world.traffic.standingIn(seg, lb.aux) });
    }
    return this.shoulderClear(seg, p.s0, p.s1, v);
  }

  /** how far ahead of `v` the point `s` of `seg` is along its carriageway; null when it is behind or not on it */
  private along(v: Veh, seg: Seg, s: number): number | null {
    for (let at: Seg | null = v.seg, off = -v.s; at && off < STOP.look + 4000; off += at.len, at = at.next) if (at === seg) return off + s >= 0 ? off + s : null;
    return null;
  }

  /** start the clock for `r`'s place from where the vehicle is */
  private allow(r: StopRecord, v: Veh): void {
    r.chance = false;
    if (r.dir === 'follow') { r.leftMs = STOP.followS * 1000; return; }
    if (!r.place) { r.leftMs = 0; return; }
    const d = this.along(v, this.world.net.segs[r.place.seg], r.place.s0) ?? 0, a = v.trailers.length ? STOP.brakeLoaded : STOP.brake;
    r.paceV = Math.max(60, STOP.pace * v.v);
    r.leftMs = Math.round((STOP.react + d / r.paceV + v.v / a + STOP.margin) * 1000);
  }

  // ---------- every tick ----------

  step(ms: number): void {
    const now = this.nowMs();
    if (this.loose.length && this.loose[0].untilMs <= now) { const l = this.loose.shift()!; this.letGo(l.ship, l.key); }
    if (!this.open.length) return;
    const officers = this.world.officers(), drivers = this.world.drivers();
    for (const r of [...this.open]) {
      const o = officers.find((x) => x.key === r.officer);
      const d = r.target.kind === 'driver' ? drivers.find((x) => x.key === (r.target as { key: string }).key) : null;
      const t = r.target.kind === 'ai' ? this.held.get(r.target.ship) ?? null : d?.veh ?? null;
      // somebody has gone for good: the stop is over, and it is nobody's compliance, refusal or escape
      if (!this.world.holdsSlot(r.officer)) { this.close(r, 'cancelled', 'the officer left'); continue; }
      if (r.target.kind === 'driver' && !this.world.holdsSlot(r.target.key)) { if (!this.world.left(r)) this.close(r, 'cancelled', 'the driver left'); continue; }
      if (r.target.kind === 'driver' && d?.officer) { this.close(r, 'cancelled', 'the driver went on duty'); continue; }
      // an officer who has ended the shift can no longer end the stop: it ends with the shift
      if (!this.world.onDuty(r.officer)) { this.close(r, r.state === 'stopped' ? 'released' : 'cancelled', 'the officer went off duty'); continue; }
      if (!t || t.dead) { this.close(r, 'cancelled', 'the vehicle is gone'); continue; }
      // the dock came first: an order not yet obeyed ends there, as nobody's refusal, and a delivery stands (#68)
      if (d?.docking && r.state !== 'stopped') { this.close(r, 'cancelled', 'the vehicle reached the dock first'); continue; }
      // a stopped driver stays stopped while the officer is away too: nothing under inspection gets to a dock
      if (r.state === 'stopped' && d?.road && this.droveOff(r, t)) continue;
      // somebody is away for now (disconnected within the grace period, or their rig is held): everything waits
      const away = !o || (r.target.kind === 'driver' && !d!.road);
      // an officer who has left the vehicle to itself, or is not on the road, for long enough: the driver is free.
      // This clock runs whatever else waits (a driver away, docked or held), so no stop stays open for ever
      const absent = !o || !o.road || Math.hypot(o.veh.x - t.x, o.veh.y - t.y) > STOP.near;
      r.absentMs = absent && (o || r.target.kind === 'ai') ? r.absentMs + ms : 0;
      if (r.absentMs >= STOP.absentS * 1000) { this.close(r, r.state === 'stopped' ? 'released' : 'cancelled', 'the officer did not come'); continue; }
      if (away && !(r.target.kind === 'ai' && !o)) {
        // (a stopped driver on the road waits for an officer who is away, and that is time held as well)
        if (r.state === 'stopped' && d?.road) r.heldMs += ms;
        this.wait(r, !o ? 'the officer is away' : 'the driver is away'); continue;
      }
      // (a driver under way loses nothing by an order, and a job's clock stands still in a crash)
      if (r.state === 'stopped' && t.state !== 'crashed') r.heldMs += ms;
      if (r.state === 'stopped') { this.go(r); this.hold(r, t); continue; }
      if (r.target.kind === 'ai') this.driveAi(r, t, o?.veh ?? null, now, ms);
      else this.judge(r, t, o?.veh ?? null, ms);
    }
  }

  /** with nobody on the road every stop waits; the clocks do not run */
  quietStep(): void { for (const r of this.open) this.wait(r, 'nobody is on the road'); }

  /** the world has woken with its old traffic gone: a stop of an AI ship is over */
  wake(): void {
    for (const r of [...this.open]) if (r.target.kind === 'ai' && (this.held.get(r.target.ship)?.dead ?? true)) this.close(r, 'cancelled', 'the vehicle is gone');
    this.loose = this.loose.filter((l) => !l.ship.dead);
  }

  private wait(r: StopRecord, why: string): void {
    if (r.waiting && r.why === why) return;
    r.waiting = true; r.why = why; this.v++;
  }
  private go(r: StopRecord): void {
    if (!r.waiting) return;
    r.waiting = false; r.why = ''; this.v++;
  }

  /** a queue, a slip road or a junction the vehicle is already in: it may finish that first */
  private busy(v: Veh, paceV = 0): string | null {
    if (v.state !== 'drive') return 'stopped by a crash or breakdown';
    if (v.seg.kind !== 'motorway') return 'finishing the slip road';
    if (v.v < STOP.queueV && v.leadGap < STOP.queueGap && !offRunning(v)) return 'held up in a queue';
    if (v.v < paceV && v.leadGap < STOP.trafficGap && !offRunning(v)) return SLOWED;
    return null;
  }

  /** give `r` the next safe place ahead of `v`, or none for now */
  private replace(r: StopRecord, v: Veh): void {
    r.place = this.places(v)[0] ?? null;
    this.allow(r, v);
    this.v++;
  }

  /** whether `v` is at rest somewhere safe, off the running lanes */
  private atRest(v: Veh, place: StopPlace | null): boolean {
    if (v.v > STOP.rest || !offRunning(v) || v.seg.kind !== 'motorway') return false;
    // with all of it: a rig whose trailer is still in the running lane has not pulled over (#126)
    if (!this.world.traffic.bodyOff(v)) return false;
    const seg = v.seg, idx = this.segIndex.get(seg);
    if (place && idx === place.seg && v.s > place.s0 - 100 && v.s < place.s1 + 100) return true;
    // somewhere else than asked, but safe: in a lay-by, or on a clear stretch of shoulder
    if (seg.auxAt(v.s, 1)?.type === 'layby') return true;
    return this.shoulderClear(seg, Math.max(STOP.clear, v.s - v.totLen), Math.min(seg.len - STOP.clear, v.s + 60), v);
  }

  private stopped(r: StopRecord, v: Veh): void {
    r.state = 'stopped'; r.stoppedMs = this.nowMs(); r.restS = v.s; r.waiting = false; r.why = ''; r.absentMs = 0;
    this.v++;
  }

  /** a human driver: they keep the controls, and are judged by where and when they stop */
  private judge(r: StopRecord, v: Veh, officer: Veh | null, ms: number): void {
    // an ordered driver may use the shoulder
    v.goShoulder = true;
    if (r.state === 'ordered' && offRunning(v)) { r.state = 'complying'; r.decidedMs = this.nowMs(); this.v++; }
    if (r.dir === 'follow') {
      if (!officer) return;
      const lead = officer.v <= STOP.rest && offRunning(officer);
      if (lead && this.atRest(v, null) && Math.hypot(officer.x - v.x, officer.y - v.y) < STOP.followAhead) return this.stopped(r, v);
      const gap = this.gapBehind(v, officer), busy = this.busy(v);
      // nobody can follow a car that is behind them: the clock only ever runs once the patrol car has been in front
      // and in reach, and then only while the gap is the driver's doing
      const inReach = gap !== null && gap > 0 && gap < STOP.followGap;
      if (inReach) r.led = officer.seg.road;
      if (busy) return this.wait(r, busy);
      this.go(r);
      let fault = false;
      if (r.led !== null && !inReach) {
        if (gap === null) fault = !this.sameWay(v, officer) && officer.seg.road === r.led && v.seg.road !== r.led; // turned off
        else if (gap <= 0) fault = gap < -STOP.followAhead && v.v > officer.v + 20; // drove on past it and away
        else fault = v.v < STOP.followMin && officer.v > v.v + 20; // dropped back while it went on
      }
      if (!fault) { r.leftMs = STOP.followS * 1000; return; }
      r.leftMs -= ms;
      if (r.leftMs <= 0) this.close(r, 'refused', 'did not follow the patrol car');
      return;
    }
    if (this.atRest(v, r.place)) return this.stopped(r, v);
    // at rest off the lanes with the tail still in one (#126): told to pull forward, and given a little time for it
    if (v.v <= STOP.rest && offRunning(v) && !this.world.traffic.bodyOff(v)) {
      const had = this.askew.get(r.id) ?? 0;
      if (had < STOP.askewS * 1000) { this.askew.set(r.id, had + ms); return this.wait(r, ASKEW); }
    }
    if (r.place && !this.usable(r.place, v)) {
      // past it, or it is no longer safe: only a driver who had the chance and drove on has refused
      const seg = this.world.net.segs[r.place.seg], past = this.along(v, seg, r.place.s1) === null;
      // (on the shoulder too, when it was passed at speed: a driver running along the shoulder has not stopped)
      if (past && r.chance && (!offRunning(v) || v.v > STOP.passV)) return this.close(r, 'refused', 'drove past the stopping place');
      this.replace(r, v);
    }
    if (!r.place) { r.place = this.places(v)[0] ?? null; if (r.place) { this.allow(r, v); this.v++; } else return this.wait(r, 'no safe place to stop yet'); }
    const busy = this.busy(v, r.paceV);
    const seg = this.world.net.segs[r.place.seg], d0 = this.along(v, seg, r.place.s0);
    // its start is behind and its end still ahead: the vehicle is alongside the place. Slow traffic stops the clock
    // but not this: the shoulder is beside them all the same
    if ((d0 === null || d0 <= 0) && (!busy || busy === SLOWED)) r.chance = true;
    if (busy) return this.wait(r, busy);
    this.go(r);
    r.leftMs -= ms;
    if (r.leftMs <= 0) this.close(r, 'refused', 'did not stop in time');
  }

  /** how far `v` is behind `lead` along the carriageway (negative: past it); null when they are not on one stretch */
  private gapBehind(v: Veh, lead: Veh): number | null {
    const ahead = this.along(v, lead.seg, lead.s);
    if (ahead !== null) return ahead;
    const behind = this.along(lead, v.seg, v.s);
    return behind === null ? null : -behind;
  }
  private sameWay(a: Veh, b: Veh): boolean { return a.seg.road === b.seg.road && Math.cos(a.h - b.h) > 0.5 && Math.hypot(a.x - b.x, a.y - b.y) < STOP.followGap; }

  /** what an AI driver ordered to stop is up against, from the road around it */
  private risk(v: Veh): Risk {
    const tr = this.world.traffic;
    let police = 0, near = 0, exits = 0;
    for (const o of tr.vs) {
      if (o === v || o.dead) continue;
      const d = Math.hypot(o.x - v.x, o.y - v.y);
      if (d < 2500 && (o.type === 'police' || (o.isPlayer && o.livery === 'patrol'))) police++;
      if (d < 900) near++;
    }
    for (let seg: Seg | null = v.seg, off = -v.s; seg && off < 3000; off += seg.len, seg = seg.next) {
      for (const z of seg.aux) if (z.type === 'exit' && off + z.s0 > 0 && off + z.s0 < 3000) exits++;
    }
    return { police: Math.max(1, police), exits, traffic: Math.min(1, near / 12) };
  }

  /** an AI driver: it decides once, then drives to the place and waits there */
  private driveAi(r: StopRecord, v: Veh, officer: Veh | null, now: number, ms: number): void {
    const crime = this.world.crime, id = crime.identityOf(v);
    // no lay-by visit of its own while it is under an order
    if (v.wantLayby && v.state === 'drive' && r.place?.kind !== 'layby') v.wantLayby = null;
    // (the clock shown for an AI driver counts down; nothing hangs on it)
    if (!r.waiting) r.leftMs = Math.max(0, r.leftMs - ms);
    if (r.state === 'ordered') {
      // the same wait for a guilty driver as for an innocent one of the same temper
      const delay = id ? crime.decide(v, { police: 1, exits: 0, traffic: 0 })!.delayS : STOP.plainDelayS;
      if (now - r.orderedMs < delay * 1000) return;
      r.decidedMs = now;
      if (id && !crime.decide(v, this.risk(v))!.comply) return this.close(r, 'refused', 'ignored the order');
      r.state = 'complying'; this.v++;
    }
    if (v.state === 'stopped' && offRunning(v) && v.v < STOP.rest) { v.stopT = 1e9; return this.stopped(r, v); }
    if (v.state === 'parked') { v.wait = 1e9; return this.stopped(r, v); }
    if (r.dir === 'follow') {
      if (!officer) return;
      const lead = officer.v <= STOP.rest && offRunning(officer), gap = this.gapBehind(v, officer);
      if (lead && gap !== null && gap > 0 && gap < STOP.followGap) {
        // the patrol car has stopped: the place is the shoulder behind it
        const seg = officer.seg, s1 = officer.s - officer.totLen - 20, s0 = Math.max(STOP.clear, s1 - 400);
        const here: StopPlace = { kind: 'shoulder', seg: this.segIndex.get(seg)!, s0, s1, name: `${seg.road} hard shoulder` };
        if (!r.place || r.place.seg !== here.seg || Math.abs(r.place.s1 - here.s1) > 30) { r.place = here; this.v++; }
      } else if (lead && (gap === null || gap <= 0) && this.sameWay(v, officer) && v.state === 'drive') {
        // it could not stop short of the patrol car: the next safe place past it will do
        v.stopAt = null;
        if (!r.place || !this.usable(r.place, v)) { const next = this.places(v)[0] ?? null; if (next || r.place) this.v++; r.place = next; }
      } else {
        r.place = null;
        if (v.state !== 'drive') return;
        // keep behind the patrol car and go where it goes
        v.stopAt = gap !== null && gap > 0 && officer.seg === v.seg ? Math.max(v.s, officer.s - officer.totLen - STOP.behind) : null;
        const due = (this.followT.get(r.id) ?? 0) - ms;
        this.followT.set(r.id, due <= 0 ? 1000 : due);
        if (due <= 0) { v.target = { seg: officer.seg, s: officer.s }; this.world.traffic.reroute(v); }
        return;
      }
    }
    // (the shoulder behind a stopped patrol car is a place for as long as the car stands there)
    if (r.dir !== 'follow' && r.place && !this.usable(r.place, v) && v.state === 'drive') { this.replace(r, v); }
    if (!r.place) {
      if (r.dir !== 'follow') { r.place = this.places(v)[0] ?? null; if (r.place) this.v++; }
      if (!r.place) return this.wait(r, 'no safe place to stop yet');
    }
    this.go(r);
    const seg = this.world.net.segs[r.place.seg];
    if (v.seg !== seg || v.state !== 'drive') { if (v.state === 'stopped') v.giveUp = 0; return; }
    if (r.place.kind === 'layby') {
      const z = seg.aux.find((x): x is Aux => x.type === 'layby' && x.s0 === r.place!.s0);
      if (z && v.s < z.s0 - 100) v.wantLayby = z;
      return;
    }
    // near enough to start pulling over: onto the shoulder, to rest inside the stretch
    if (v.s > r.place.s0 - 700 && v.s < r.place.s1 - 150) {
      v.state = 'stopped'; v.goShoulder = true; v.stopT = 1e9; v.giveUp = 0; v.pend = null; v.target = null;
      v.stopAt = Math.min(r.place.s1 - 40, Math.max(v.s + 250, r.place.s0 + 200));
    }
  }
  /** per stop: how long the clock has waited for a rig standing askew to pull forward */
  private askew = new Map<number, number>();
  /** per stop: until the ship told to follow is next pointed at its patrol car */
  private followT = new Map<number, number>();
  /** when each officer last gave an order */
  private ordered = new Map<string, number>();

  /** a stopped vehicle stays put */
  private hold(r: StopRecord, v: Veh): void {
    if (r.target.kind === 'ai') { v.stopT = 1e9; v.wait = 1e9; } else v.goShoulder = true;
  }
  /** a stopped human who drives off has refused, at whatever speed they creep away */
  private droveOff(r: StopRecord, v: Veh): boolean {
    if (r.restS === null || !(Math.abs(v.s - r.restS) > STOP.driveOff || (!offRunning(v) && v.v > STOP.queueV))) return false;
    this.close(r, 'refused', 'drove off');
    return true;
  }

  private letGo(v: Veh, key: string | null): void {
    if (key) this.world.crime.forget(key);
    if (v.dead) return;
    if (v.durable === 'case') this.world.traffic.unpin(v);
    v.stopAt = null; v.target = null;
    if (v.state === 'stopped') v.stopT = 0;
    if (v.state === 'parked') v.wait = 0;
    if (v.wantLayby && v.state === 'drive') v.wantLayby = null;
  }

  private close(r: StopRecord, state: StopState, why: string): void {
    const now = this.nowMs(), vehicle = this.vehicle(r.id);
    r.state = state; r.why = why; r.endedMs = now; r.waiting = false;
    if (r.target.kind === 'ai') {
      const v = this.held.get(r.target.ship);
      this.held.delete(r.target.ship);
      // a driver who refused stays engaged for a pursuit (#69) to take up; with none, it is let go after a while
      if (v && state === 'refused') { v.stopAt = null; v.target = null; this.loose.push({ key: r.target.key, ship: v, untilMs: now + STOP.absentS * 1000 }); }
      else if (v) this.letGo(v, r.target.key);
      else if (r.target.key) this.world.crime.forget(r.target.key);
    } else {
      const d = this.world.drivers().find((x) => x.key === (r.target as { key: string }).key);
      if (d) d.veh.goShoulder = false;
    }
    this.open = this.open.filter((x) => x !== r);
    this.closed.unshift(r);
    this.followT.delete(r.id);
    this.closed = trimmed(this.closed);
    this.v++;
    this.world.ended(r, vehicle);
  }

  // ---------- for a pursuit (#69) ----------

  /** a refused AI ship is the pursuit's to keep engaged from now: it is no longer let go here after a while */
  claim(ship: Veh): void { this.loose = this.loose.filter((l) => l.ship !== ship); }
  /** let a ship go that `claim` took: its engagement is over */
  release(ship: Veh, key: string | null): void { this.letGo(ship, key); }
  /** why a driver cannot fairly be expected to stop just now, in plain words; null when they can */
  holdUp(v: Veh): string | null { return this.busy(v) ?? (this.places(v).length || this.safeRest(v) ? null : 'no safe place to stop yet'); }
  /** whether `v` is at rest somewhere safe, off the running lanes */
  safeRest(v: Veh): boolean { return this.atRest(v, null); }
  /**
   * A stop that ended as refused is open again, with the same record and whatever was found at it: `stopped` for a
   * vehicle already at rest, `complying` for an AI driver that gives itself up and has still to pull over. It counts as
   * ordered afresh, so it is a stop of its own to end (`stopKey`). False when it cannot be: no such refusal, or
   * `officer` has a stop already.
   */
  reopen(id: number, officer: string, v: Veh, state: 'stopped' | 'complying'): boolean {
    const r = this.closed.find((x) => x.id === id && x.state === 'refused');
    if (!r || this.openFor(officer) || this.recordOf(v)) return false;
    const now = this.nowMs();
    this.closed = this.closed.filter((x) => x !== r);
    Object.assign(r, { officer, state, why: '', orderedMs: now, decidedMs: now, endedMs: null, stoppedMs: null, waiting: false, absentMs: 0, heldMs: 0, restS: null, led: null, chance: false });
    if (r.target.kind === 'ai') {
      this.loose = this.loose.filter((l) => l.ship !== v);
      if (!this.world.traffic.durableOf(v)) this.world.traffic.pin(v, 'case');
      this.held.set(v.id, v); r.target = { ...r.target, ship: v.id };
      r.dir = 'nearest'; r.place = this.places(v)[0] ?? null;
    }
    if (state === 'stopped') { r.place = null; r.stoppedMs = now; r.restS = v.s; } else this.allow(r, v);
    this.open.push(r);
    this.v++;
    return true;
  }

  // ---------- what is shown and kept ----------

  private recordOf(v: Veh): StopRecord | null {
    if (v.isPlayer) { const d = this.world.drivers().find((x) => x.veh === v); return d ? this.open.find((r) => r.target.kind === 'driver' && r.target.key === d.key) ?? null : null; }
    return this.open.find((r) => r.target.kind === 'ai' && r.target.ship === v.id) ?? null;
  }
  /** the open stop `key` is party to, as officer or as driver */
  openFor(key: string): StopRecord | null { return this.open.find((r) => r.officer === key || (r.target.kind === 'driver' && r.target.key === key)) ?? null; }
  /** a record by its id, open or finished. Server only */
  record(id: number): Readonly<StopRecord> | null { return this.open.find((r) => r.id === id) ?? this.closed.find((r) => r.id === id) ?? null; }
  records(): readonly StopRecord[] { return [...this.open, ...this.closed]; }
  /** the vehicle of an open stop, AI ship or human's rig; null once it has ended or while its driver has none on the road (#67) */
  vehicle(id: number): Veh | null {
    const r = this.open.find((x) => x.id === id);
    if (!r) return null;
    if (r.target.kind === 'ai') return this.held.get(r.target.ship) ?? null;
    const key = r.target.key;
    return this.world.drivers().find((x) => x.key === key)?.veh ?? null;
  }
  /** give an open stop to another officer (#67), who must have none; the record is the same one, evidence included */
  transfer(id: number, to: string): boolean {
    const r = this.open.find((x) => x.id === id);
    if (!r || this.openFor(to)) return false;
    r.officer = to; r.absentMs = 0; this.v++;
    return true;
  }
  /** the ship a record's AI target is driving, while the stop is open */
  shipOf(id: number): Veh | null { const r = this.open.find((x) => x.id === id); return r?.target.kind === 'ai' ? this.held.get(r.target.ship) ?? null : null; }

  /**
   * What `key` is shown of their stop: the same guidance for the officer and the driver. A stop that has just ended is
   * shown once more with how it ended (`last`), then no longer.
   */
  viewFor(key: string, last?: StopRecord | null): StopView | null {
    const r = this.openFor(key) ?? last ?? null;
    if (!r) return null;
    const officer = r.officer === key, o = this.world.officers().find((x) => x.key === r.officer);
    const d = r.target.kind === 'driver' ? this.world.drivers().find((x) => x.key === (r.target as { key: string }).key) : null;
    const t = r.target.kind === 'ai' ? this.held.get(r.target.ship) ?? null : d?.veh ?? null;
    let place: StopView['place'] = null;
    if (r.place && isOpen(r) && r.state !== 'stopped') {
      place = this.placeView(r.place, t);
    }
    return {
      id: r.id, role: officer ? 'officer' : 'driver', state: r.state, dir: r.dir, place,
      leftS: r.state === 'ordered' || r.state === 'complying' ? Math.max(0, Math.ceil(r.leftMs / 1000)) : 0,
      wait: r.waiting ? r.why : null, why: isOpen(r) ? null : r.why,
      // the other party's ship, to mark on the road
      ship: officer ? (t?.id ?? null) : (o?.veh.id ?? null),
    };
  }
  /** a place as it is offered and shown, with its distance ahead of `t` */
  placeView(p: StopPlace, t: Veh | null): StopPlaceView {
    const dist = t ? this.along(t, this.world.net.segs[p.seg], p.s0) : null;
    return { kind: p.kind, name: p.name, dist: dist === null ? 0 : Math.max(0, Math.round(dist / 50) * 50) };
  }
  /** the stop of `key` that ended most recently */
  lastFor(key: string): StopRecord | null { return this.closed.find((r) => r.officer === key || (r.target.kind === 'driver' && r.target.key === key)) ?? null; }

  checkpoint(): StopsCheckpoint { return { v: STOPS_VERSION, next: this.next, open: this.open.map((r) => structuredClone(r)), closed: this.closed.map((r) => structuredClone(r)) }; }

  /**
   * After a restart the traffic is new: a stop of an AI ship is over and its driver let go. A stop of a human driver
   * comes back as it was, waiting until both are on the road again.
   */
  restore(data: unknown): void {
    const d = data as Partial<StopsCheckpoint> | undefined;
    this.open = []; this.closed = []; this.held.clear(); this.loose = [];
    if (!d || d.v !== STOPS_VERSION) return;
    this.next = Math.max(1, Number(d.next) || 1);
    this.closed = trimmed((d.closed ?? []).filter(valid));
    const now = this.nowMs();
    for (const r of (d.open ?? []).filter(valid)) {
      if (r.target.kind === 'driver') { r.waiting = true; r.why = 'the server restarted'; this.open.push(r); continue; }
      if (r.target.key) this.world.crime.forget(r.target.key);
      this.closed.unshift({ ...r, state: 'cancelled', why: 'the vehicle is gone', endedMs: now, waiting: false });
    }
    for (const r of this.closed) if (r.state === 'refused' && r.target.kind === 'ai' && r.target.key) this.world.crime.forget(r.target.key);
    this.v++;
  }
}

const valid = (r: StopRecord) => !!r && typeof r.id === 'number' && typeof r.officer === 'string' && !!r.target && typeof r.state === 'string';

const SLOWED = 'slowed by traffic';
const ASKEW = 'pull forward: part of your rig is still in the lane';

/** ended stops, newest first, cut to what is kept: refusals counted apart from the rest */
function trimmed(list: StopRecord[]): StopRecord[] {
  let refused = 0, other = 0;
  return list.filter((r) => (r.state === 'refused' ? ++refused <= STOP.refusedKept : ++other <= STOP.closedKept));
}
