/**
 * Pursuit and escape (#69). A driver who refuses a traffic stop (#66) gets a last warning; when that runs out they are
 * wanted, and stay wanted until they leave the search area unseen, give themselves up or come to a stand. Nothing here
 * makes a warrant: a pursuit that ends is over for good, and only a new refusal starts another.
 *
 * Server only. Nothing in a pursuit says what the suspect carries, and nothing about the load is sent to anybody by it.
 * docs/pursuit.md explains the rules.
 */
import type { Network, Seg } from './network';
import type { Traffic, Veh } from './traffic';
import type { Crime, Personality } from './crime';
import type { Stops, StopRecord } from './stops';
import { stopKey } from './stops';
import type { WorldSystem } from './multiplayer/lifecycle';
import type { PursuitEnd, PursuitView, SeenBy } from './sim/pursuit';
import { SPEEDS } from './speeds';
import { overLimit } from './sim/sightings';

export type { PursuitEnd, PursuitState, PursuitView } from './sim/pursuit';

/**
 * Tuning.
 * - `warnS`: the last warning. Its clock stands still while the driver cannot fairly stop (`Stops.holdUp`).
 * - `foundLevel`: a driver who drives off after a check has found something is wanted at once, at this level.
 * - `levelS`: one level for each so many seconds pursued. `maxLevel`: the top.
 * - `overV`, `overS`: this far over the limit for this long is dangerous driving, once.
 * - `shoulderV`, `shoulderS`: the hard shoulder faster than this for this long, once.
 * - `closedV`: inside a closed lane or a cordon faster than this, once.
 * - `sightR`, `sightNear`: a patrol within `sightR` on the same road, or within `sightNear` on any, has seen the suspect.
 * - `areaR0`, `areaGrow`, `areaMax`: the search circle starts this wide round a sighting, grows by this share of the
 *   limit speed of the road it was made on, and stops growing at `areaMax`.
 * - `outS`: outside the circle unseen for this long is an escape.
 * - `standS`: a wanted driver standing this long anywhere with a patrol car within `sightNear` has been stopped.
 * - `rest`, `restS`: slower than `rest` off the running lanes for `restS` is giving oneself up; so is standing anywhere
 *   that long when out of fuel, broken down, crashed or at the door of a dock, which takes no warned or wanted ship.
 * - `aiHaste`: an AI suspect flees at this multiple of the limit.
 * - `aiNear`, `aiYieldS`: an AI suspect gives up once a patrol has been within `aiNear` for so long, by its temper.
 * - `aiAloneS`: a pursuit of an AI suspect ends quietly when no human officer has been on it for this long: within
 *   `onItR` of the suspect, or inside the search circle.
 * - `charge`: what fleeing costs a human suspect for each wanted level, once, when stopped or giving up.
 * - `kept`: pursuits of drivers who are away that are kept; `shownS`: how long an ended pursuit is still shown.
 */
export const PURSUIT = {
  warnS: 20,
  foundLevel: 2,
  levelS: 90, maxLevel: 5,
  overV: 60, overS: 10,
  shoulderV: 100, shoulderS: 3,
  closedV: 60,
  sightR: 500, sightNear: 300,
  areaR0: 1000, areaGrow: 0.5, areaMax: 6000,
  outS: 6,
  standS: 30,
  rest: 3, restS: 3,
  aiHaste: 1.2,
  aiNear: 300, aiYieldS: { nervous: 20, calculating: 45, experienced: 90, reckless: 240 } as Record<Personality, number>, aiPlainS: 20,
  aiAloneS: 180, onItR: 2500,
  charge: 100,
  kept: 500, endedKept: 50, shownS: 6,
} as const;

type Target = StopRecord['target'];

/** a pursuit as the server keeps it */
export interface Pursuit {
  id: number;
  /** its name for good: the refusal it came from. A restart cannot bring an ended one back under it */
  key: string;
  /** the refused stop's record: what was found at it stays there */
  stop: number;
  /** who gave the order */
  officer: string;
  target: Target;
  state: 'warning' | 'wanted';
  why: string;
  /** the level it began at */
  base: number;
  level: number;
  /** what last raised the level */
  raised: string | null;
  startedMs: number;
  warnLeftMs: number; waiting: boolean; note: string;
  /** time pursued, on the road */
  wantedMs: number;
  /** dangerous driving counted, once each */
  did: { speed: boolean; shoulder: boolean; closed: boolean };
  overMs: number; shoulderMs: number;
  /** collisions at fault, red lights and camera fines since wanted */
  collisions: number; offences: number;
  /** the last confirmed sighting: where, how long ago (time on the road), by what, and the limit speed there */
  seen: { x: number; y: number; ageMs: number; by: SeenBy; v: number } | null;
  /** time outside the search area unseen, at rest, with a patrol near (AI), and with no human officer on it (AI) */
  outMs: number; restMs: number; nearMs: number; aloneMs: number;
  /** standing still, wanted, with a patrol car beside */
  standMs?: number;
  /** the suspect is not on the road: only the search circle goes on growing */
  away: boolean;
  /** the suspect has lost their place in the world: officers are shown nothing of it until they are back */
  lost?: boolean;
}

interface Ended { p: Pursuit; how: PursuitEnd; charge: number; atMs: number }

export interface PursuitOfficer { key: string; veh: Veh; road: boolean }
/**
 * `stuck`: out of fuel, or standing at the door of a dock that will not take them: they go no further. `wrecked`:
 * crashed or broken down, which the incident crews clear
 */
export interface PursuitDriver { key: string; veh: Veh; road: boolean; officer: boolean; stuck: boolean; wrecked: boolean }
export interface PursuitWorld {
  net: Network; traffic: Traffic; crime: Crime; stops: Stops;
  /** human officers on duty */
  officers(): PursuitOfficer[];
  /** the roster's patrol cars on the road */
  units(): Veh[];
  drivers(): PursuitDriver[];
  /** whether `key` still has a place in the world: connected, or away within the grace period */
  holdsSlot(key: string): boolean;
  /** whether a check at stop `stop` has found something an arrest could be made on */
  found(stop: number): boolean;
  /** whether the pursuit named `key` is known to have ended: what the suspect's seat remembers of it */
  over(key: string, target: Target): boolean;
  /**
   * a pursuit has ended. `charge`: what fleeing costs the suspect, to take once. `v`: its vehicle, while there is one.
   * `stopped`: it has gone back into its stop record, which is open again
   */
  ended(p: Readonly<Pursuit>, how: PursuitEnd, charge: number, v: Veh | null, stopped: boolean): void;
}

export interface PursuitsCheckpoint { v: number; next: number; list: Pursuit[]; past?: [number, number][] }
export const PURSUITS_VERSION = 1;

const offRunning = (v: Veh) => v.lane >= v.seg.lanes;
/** the name a pursuit is known by for good */
export const pursuitKey = (r: Pick<StopRecord, 'id' | 'orderedMs'>) => `flee:${stopKey(r)}`;

export class Pursuits implements WorldSystem {
  readonly name = 'pursuits';
  /** goes up whenever any pursuit begins, ends or changes state or level */
  v = 1;
  private list: Pursuit[] = [];
  private done: Ended[] = [];
  private next = 1;
  /** AI suspects' ships, and the haste each had before it fled */
  private ships = new Map<number, { v: Veh; haste: number }>();
  /**
   * stop records a pursuit has gone back into, and the level it had: there is one warning for a stop, so driving off
   * from it again is wanted at once, one level above that
   */
  private past = new Map<number, number>();
  /** where each suspect was at the last step, to see what it has passed */
  private prev = new Map<number, { seg: Seg; s: number }>();

  constructor(private readonly world: PursuitWorld, private readonly nowMs: () => number) {}

  // ---------- beginning ----------

  /**
   * A stop has ended as refused: its driver is warned, or wanted at once if they drove off after a check had found
   * something. `v` is the vehicle. Nothing happens for a refusal whose pursuit is already running or known to be over.
   */
  refused(r: Readonly<StopRecord>, v: Veh | null): void {
    const key = pursuitKey(r);
    if (r.state !== 'refused' || this.list.some((p) => p.key === key) || this.world.over(key, r.target)) return;
    if (r.target.kind === 'ai' && (!v || v.dead)) return;
    // one pursuit a suspect: a second refusal while one runs changes nothing
    if (this.of(r.target)) return;
    const found = r.why === 'drove off' && this.world.found(r.id), now = this.nowMs(), again = this.past.get(r.id);
    const p: Pursuit = {
      id: this.next++, key, stop: r.id, officer: r.officer, target: { ...r.target }, state: 'warning', why: found ? 'drove off from an inspection' : r.why,
      // (driving off again from the stop they had gone back into: one level up on what they had, each time)
      base: Math.min(PURSUIT.maxLevel, Math.max(found ? PURSUIT.foundLevel : 1, again === undefined ? 0 : again + 1)), level: 0, raised: null, startedMs: now, warnLeftMs: PURSUIT.warnS * 1000, waiting: false, note: '',
      wantedMs: 0, did: { speed: false, shoulder: false, closed: false }, overMs: 0, shoulderMs: 0, collisions: 0, offences: 0,
      seen: null, outMs: 0, restMs: 0, nearMs: 0, aloneMs: 0, away: false,
    };
    if (r.target.kind === 'ai') { this.world.stops.claim(v!); this.ships.set(p.id, { v: v!, haste: v!.haste }); }
    this.list.push(p);
    // (warned once for this stop already: no second warning)
    if ((found || again !== undefined) && v) this.want(p, v);
    this.v++;
  }

  /** the warning is over, or there was none: the pursuit is on, from where the suspect is now */
  private want(p: Pursuit, v: Veh): void {
    p.state = 'wanted'; p.level = p.base; p.warnLeftMs = 0; p.waiting = false; p.note = '';
    this.sight(p, v, 'patrol');
    if (!v.isPlayer) { v.haste = Math.max(v.haste, PURSUIT.aiHaste); v.vDes = Math.max(v.vDes, SPEEDS[SPEEDS.length - 1] * v.haste); }
    this.v++;
  }

  // ---------- what the parties may do ----------

  /** the officer who gave the order calls the pursuit off: during the warning only */
  cancel(officerKey: string): string | null {
    const p = this.list.find((x) => x.officer === officerKey && x.state === 'warning');
    if (!p) return this.list.some((x) => x.officer === officerKey) ? 'the driver is wanted now: it cannot be called off' : 'you have no vehicle stopped';
    this.finish(p, 'cancelled');
    return null;
  }

  /** the suspect gives themselves up where they stand */
  surrender(key: string): string | null {
    const p = this.list.find((x) => x.target.kind === 'driver' && x.target.key === key);
    if (!p) return 'you are not wanted';
    const d = this.world.drivers().find((x) => x.key === key);
    if (!d || !d.road) return 'you are not on the road';
    if (d.veh.v > PURSUIT.rest) return 'come to a stop first';
    this.finish(p, p.state === 'warning' ? 'complied' : 'surrendered');
    return null;
  }

  /** the suspect was in a collision that was their fault */
  collided(key: string): void {
    const p = this.list.find((x) => x.target.kind === 'driver' && x.target.key === key);
    if (p?.state === 'wanted') { p.collisions++; this.rate(p, 'a collision'); }
  }

  // ---------- every tick ----------

  step(ms: number): void {
    if (!this.list.length) return;
    const officers = this.world.officers(), drivers = this.world.drivers();
    for (const p of [...this.list]) {
      let v: Veh | null;
      if (p.target.kind === 'driver') {
        const key = p.target.key, d = drivers.find((x) => x.key === key);
        // away, for now or for long: the pursuit waits for them, and is there when they come back. Never an escape
        const lost = !d || !this.world.holdsSlot(key);
        if (lost || !d.road || d.officer) {
          if (!p.away || !!p.lost !== lost) { p.away = true; p.lost = lost; this.prev.delete(p.id); this.v++; }
          // where they were last seen stays; the circle round it goes on growing, so going away shakes nobody off
          if (p.state === 'wanted' && p.seen && this.radius(p) < PURSUIT.areaMax) { const r = this.radius(p); p.seen.ageMs += ms; if (Math.round(r / 50) !== Math.round(this.radius(p) / 50)) this.v++; }
          continue;
        }
        if (p.away) { p.away = false; p.lost = false; this.v++; }
        v = d.veh;
        // warned or wanted, a driver may use the hard shoulder: it is where they stop to end it
        v.goShoulder = true;
        if (this.stand(p, v, d, ms)) continue;
      } else {
        v = this.ships.get(p.id)?.v ?? null;
        // the ship is gone, or a crash or breakdown has it: that is the incident crews' to deal with
        if (!v || v.dead || v.state === 'crashed' || v.state === 'broken') { this.finish(p, 'gone'); continue; }
      }
      if (p.state === 'warning') this.warn(p, v, officers, ms, p.target.kind === 'driver' && !!drivers.find((x) => x.key === (p.target as { key: string }).key)?.wrecked);
      else this.chase(p, v, officers, ms);
    }
  }

  /** with nobody on the road nothing runs */
  quietStep(): void { /* every clock here counts time on the road */ }

  /** the world has woken with its old traffic gone: a pursuit of an AI ship is over */
  wake(): void {
    for (const p of [...this.list]) if (p.target.kind === 'ai' && (this.ships.get(p.id)?.v.dead ?? true)) this.finish(p, 'gone');
  }

  /** a human suspect at rest: true when that has ended the pursuit */
  private stand(p: Pursuit, v: Veh, d: PursuitDriver, ms: number): boolean {
    const fixed = d.stuck || d.wrecked, still = v.v <= PURSUIT.rest && (fixed || offRunning(v));
    p.restMs = still ? p.restMs + ms : 0;
    if (p.state === 'warning') {
      // stopping off the running lanes inside the warning is what was asked. A crash or a breakdown is not that: the
      // clock waits until the ship can move again
      if (still && !d.wrecked) { this.finish(p, 'complied'); return true; }
      return false;
    }
    if (p.restMs < PURSUIT.restS * 1000) return false;
    this.finish(p, fixed ? 'stopped' : 'surrendered');
    return true;
  }

  private warn(p: Pursuit, v: Veh, officers: PursuitOfficer[], ms: number, wrecked = false): void {
    const o = officers.find((x) => x.key === p.officer);
    // the officer has gone for good or ended the shift: the warning goes with them, as the order would have
    if (!o) return this.finish(p, 'cancelled');
    // (away for now: everything waits, as it does for the order)
    const why = !o.road ? 'the officer is away' : wrecked ? 'your ship cannot move' : this.world.stops.holdUp(v);
    if (why) { if (!p.waiting || p.note !== why) { p.waiting = true; p.note = why; this.v++; } return; }
    if (p.waiting) { p.waiting = false; p.note = ''; this.v++; }
    p.warnLeftMs -= ms;
    if (p.warnLeftMs <= 0) this.want(p, v);
  }

  private chase(p: Pursuit, v: Veh, officers: PursuitOfficer[], ms: number): void {
    const seg = v.seg, was = this.prev.get(p.id);
    this.prev.set(p.id, { seg, s: v.s });
    p.wantedMs += ms;
    if (p.seen) p.seen.ageMs += ms;

    // ----- what raises the level -----
    const limit = seg.limitAt(v.s);
    p.overMs = v.v > SPEEDS[limit] + PURSUIT.overV ? p.overMs + ms : 0;
    if (!p.did.speed && p.overMs >= PURSUIT.overS * 1000) { p.did.speed = true; this.rate(p, 'dangerous speed'); }
    p.shoulderMs = offRunning(v) && seg.kind === 'motorway' && !seg.auxAt(v.s, 1) && v.v > PURSUIT.shoulderV ? p.shoulderMs + ms : 0;
    if (!p.did.shoulder && p.shoulderMs >= PURSUIT.shoulderS * 1000) { p.did.shoulder = true; this.rate(p, 'driving on the hard shoulder'); }
    if (!p.did.closed && v.v > PURSUIT.closedV && seg.blocks.some((b) => (b.inc as { kind?: string } | null)?.kind !== 'roadblock' && b.lane === v.lane && v.s > b.s0 && v.s < b.s1)) { p.did.closed = true; this.rate(p, 'driving through a closed lane'); }
    // (whatever was passed since the last step; just come onto this section, or back on the road: this step's travel)
    const from = was && was.seg === seg ? was.s : v.s - v.v * ms / 1000 - 1;
    if (v.isPlayer) for (const st of seg.stops) if (from < st.s && v.s >= st.s && st.sig.state(st.group) === 'R') { p.offences++; this.rate(p, 'a red light'); }

    // ----- sightings -----
    for (const cam of this.world.net.cameras) {
      if (cam.seg !== seg || !(from < cam.s && v.s >= cam.s)) continue;
      this.sight(p, v, 'camera', cam);
      if (overLimit(v.v, limit)) { p.offences++; this.rate(p, 'a speed camera'); }
    }
    const patrols = [...officers.filter((o) => o.road).map((o) => o.veh), ...this.world.units()];
    let near = false, beside = false;
    for (const o of patrols) {
      const d = Math.hypot(o.x - v.x, o.y - v.y);
      if (d < PURSUIT.aiNear) near = true;
      if (d < PURSUIT.sightNear) beside = true;
      if (d < PURSUIT.sightNear || (d < PURSUIT.sightR && o.seg.road === seg.road)) this.sight(p, v, 'patrol');
    }
    this.rate(p, null);
    // standing still with a patrol car beside, in a running lane too: stopped, so nobody sits there wanted for good
    // (not while a queue ahead holds them: that is no choice of theirs)
    p.standMs = v.isPlayer && beside && v.v <= PURSUIT.rest && !this.world.stops.holdUp(v) ? (p.standMs ?? 0) + ms : 0;
    if (p.standMs >= PURSUIT.standS * 1000) return this.finish(p, 'stopped');

    // ----- the search area -----
    const out = !!p.seen && Math.hypot(v.x - p.seen.x, v.y - p.seen.y) > this.radius(p);
    const outWas = p.outMs;
    p.outMs = out ? p.outMs + ms : 0;
    if (Math.floor(outWas / 1000) !== Math.floor(p.outMs / 1000)) this.v++;
    if (p.outMs >= PURSUIT.outS * 1000) return this.finish(p, 'escaped');

    if (v.isPlayer) return;
    // ----- an AI suspect -----
    v.haste = Math.max(v.haste, PURSUIT.aiHaste);
    // (no lay-by visit of its own while it flees)
    if (v.wantLayby && v.state === 'drive') v.wantLayby = null;
    const id = this.world.crime.identityOf(v), yieldS = id ? PURSUIT.aiYieldS[id.personality] : PURSUIT.aiPlainS;
    p.nearMs = near ? p.nearMs + ms : Math.max(0, p.nearMs - ms);
    if (p.nearMs >= yieldS * 1000) return this.finish(p, 'surrendered');
    const r = this.radius(p);
    const onIt = officers.some((o) => o.road && (Math.hypot(o.veh.x - v.x, o.veh.y - v.y) < PURSUIT.onItR || (!!p.seen && Math.hypot(o.veh.x - p.seen.x, o.veh.y - p.seen.y) < r)));
    p.aloneMs = onIt ? 0 : p.aloneMs + ms;
    if (p.aloneMs >= PURSUIT.aiAloneS * 1000) this.finish(p, 'gone');
  }

  /** a confirmed sighting: the search starts again from here */
  private sight(p: Pursuit, v: Veh, by: SeenBy, at: { x: number; y: number } = v): void {
    const fresh = !p.seen || p.seen.ageMs >= 1000 || p.seen.by !== by;
    p.seen = { x: Math.round(at.x), y: Math.round(at.y), ageMs: 0, by, v: SPEEDS[v.seg.limitAt(v.s)] };
    p.outMs = 0;
    if (fresh) this.v++;
  }

  /** the search circle's radius now */
  radius(p: Pick<Pursuit, 'seen'>): number {
    return p.seen ? Math.min(PURSUIT.areaMax, PURSUIT.areaR0 + PURSUIT.areaGrow * p.seen.v * p.seen.ageMs / 1000) : 0;
  }

  /** work the level out afresh; `why` names what has just been counted */
  private rate(p: Pursuit, why: string | null): void {
    const timed = Math.floor(p.wantedMs / (PURSUIT.levelS * 1000));
    const level = Math.min(PURSUIT.maxLevel, p.base + timed + Number(p.did.speed) + Number(p.did.shoulder) + Number(p.did.closed) + p.collisions + p.offences);
    if (level === p.level) return;
    p.level = level; p.raised = why ?? 'refusing for so long'; this.v++;
  }

  // ---------- ending ----------

  private finish(p: Pursuit, how: PursuitEnd): void {
    const world = this.world, ship = this.ships.get(p.id);
    const v = p.target.kind === 'ai' ? ship?.v ?? null : world.drivers().find((d) => d.key === (p.target as { key: string }).key)?.veh ?? null;
    this.list = this.list.filter((x) => x !== p);
    this.ships.delete(p.id); this.prev.delete(p.id);
    if (ship && !ship.v.dead) ship.v.haste = ship.haste;
    // fleeing costs a human suspect a fixed sum for each level, once, and nobody earns from it
    const charge = p.target.kind === 'driver' && (how === 'surrendered' || how === 'stopped') ? PURSUIT.charge * p.level : 0;
    // stopped, in time or at last: back into the stop it came from, with whatever was found there
    let stopped = false;
    if (v && !v.dead && (how === 'complied' || how === 'surrendered' || how === 'stopped')) {
      const to = this.officerFor(p, v);
      stopped = !!to && world.stops.reopen(p.stop, to, v, v.isPlayer ? 'stopped' : 'complying');
      if (stopped && v.isPlayer) {
        this.past.delete(p.stop); this.past.set(p.stop, p.level);
        if (this.past.size > PURSUIT.kept) this.past.delete(this.past.keys().next().value!);
      }
    }
    if (ship && !ship.v.dead && !stopped) world.stops.release(ship.v, p.target.key);
    if (v?.isPlayer && !stopped) v.goShoulder = false;
    this.done.unshift({ p, how, charge, atMs: this.nowMs() });
    if (this.done.length > PURSUIT.endedKept) this.done.length = PURSUIT.endedKept;
    this.v++;
    world.ended(p, how, charge, v, stopped);
  }

  /** who takes the stop: the officer who gave the order if they are still on duty and free, else the nearest who is */
  private officerFor(p: Pursuit, v: Veh): string | null {
    const free = this.world.officers().filter((o) => !this.world.stops.openFor(o.key));
    const own = free.find((o) => o.key === p.officer);
    if (own) return own.key;
    return free.filter((o) => o.road).sort((a, b) => Math.hypot(a.veh.x - v.x, a.veh.y - v.y) - Math.hypot(b.veh.x - v.x, b.veh.y - v.y))[0]?.key ?? null;
  }

  // ---------- what is shown and kept ----------

  private of(t: Target): Pursuit | null {
    return this.list.find((p) => (t.kind === 'driver' ? p.target.kind === 'driver' && p.target.key === t.key : p.target.kind === 'ai' && p.target.ship === t.ship)) ?? null;
  }
  /** the pursuit `key` is the suspect of */
  suspect(key: string): Readonly<Pursuit> | null { return this.list.find((p) => p.target.kind === 'driver' && p.target.key === key) ?? null; }
  /** the pursuit of the ship with id `ship`, human's or AI's */
  ofShip(ship: number): Readonly<Pursuit> | null {
    const d = this.world.drivers().find((x) => x.veh.id === ship);
    return d ? this.suspect(d.key) : this.list.find((p) => p.target.kind === 'ai' && this.ships.get(p.id)?.v.id === ship) ?? null;
  }
  // ---------- for pursuit support (#70, src/support.ts) ----------

  /** the suspect's vehicle while it is on the road */
  vehicleOf(id: number): Veh | null { const p = this.list.find((x) => x.id === id); return p && !p.away ? this.vehicle(p) : null; }
  /** a roadblock or the like has seen the suspect at `at` */
  sighted(id: number, by: SeenBy, at: { x: number; y: number }): void {
    const p = this.list.find((x) => x.id === id), v = p && this.vehicleOf(id);
    if (p?.state === 'wanted' && v) this.sight(p, v, by, at);
  }
  /** a further offence while wanted, counted as a level; `why` in plain words */
  offence(id: number, why: string): void {
    const p = this.list.find((x) => x.id === id);
    if (p?.state === 'wanted') { p.offences++; this.rate(p, why); }
  }
  /** the suspect has been brought to a stop by something other than their own choice */
  halt(id: number): void {
    const p = this.list.find((x) => x.id === id);
    if (p?.state === 'wanted') this.finish(p, 'stopped');
  }

  /** the ship an AI suspect drives */
  shipOf(id: number): Veh | null { return this.ships.get(id)?.v ?? null; }
  active(): readonly Pursuit[] { return this.list; }
  /** pursuits that have ended, newest first */
  ended(): readonly Readonly<Ended>[] { return this.done; }

  /**
   * What `key` is shown: their own pursuit as its suspect, and as an officer on duty every pursuit that is on, with the
   * warnings they gave themselves. One that has just ended is shown once more with how.
   */
  viewFor(key: string, onDuty: boolean): PursuitView[] {
    const now = this.nowMs(), out: PursuitView[] = [];
    const me = onDuty ? this.world.officers().find((o) => o.key === key) : undefined;
    const view = (p: Pursuit, role: 'suspect' | 'officer', e?: Ended): PursuitView => {
      const v = role === 'officer' && me?.road && !e ? this.vehicle(p) : null;
      return {
        id: p.id, role, state: e ? 'ended' : p.state, level: p.level, why: p.why, raised: p.raised,
        leftS: !e && p.state === 'warning' ? Math.max(0, Math.ceil(p.warnLeftMs / 1000)) : 0,
        wait: e ? null : p.away ? 'the driver is away' : p.state === 'warning' && p.waiting ? p.note : null,
        ...(p.away && !e ? { away: true } : {}),
        area: p.seen && !e ? { x: p.seen.x, y: p.seen.y, r: Math.round(this.radius(p) / 50) * 50 } : null,
        seen: p.seen && !e ? { ageS: Math.floor(p.seen.ageMs / 1000), by: p.seen.by } : null,
        outS: e ? 0 : Math.floor(p.outMs / 1000), needS: PURSUIT.outS,
        end: e?.how ?? null, charge: role === 'suspect' ? e?.charge ?? 0 : 0,
        ship: v && Math.hypot(v.x - me!.veh.x, v.y - me!.veh.y) < PURSUIT.sightR ? v.id : null,
      };
    };
    const mine = (p: Pursuit) => p.target.kind === 'driver' && p.target.key === key;
    for (const p of this.list) {
      if (mine(p)) out.push(view(p, 'suspect'));
      // (a suspect who has lost their place in the world is nobody's to look for until they are back)
      else if (onDuty && !p.lost && (p.state === 'wanted' || p.officer === key)) out.push(view(p, 'officer'));
    }
    for (const e of this.done) {
      if (now - e.atMs >= PURSUIT.shownS * 1000) break;
      if (mine(e.p)) out.push(view(e.p, 'suspect', e));
      else if (onDuty && (e.p.state === 'wanted' || e.p.officer === key)) out.push(view(e.p, 'officer', e));
    }
    return out;
  }

  private vehicle(p: Pursuit): Veh | null {
    if (p.target.kind === 'ai') return this.ships.get(p.id)?.v ?? null;
    const key = p.target.key, d = this.world.drivers().find((x) => x.key === key);
    return d?.road ? d.veh : null;
  }

  /** after a restart: pursuits the seats know to have ended since the world was saved stay ended */
  reconcile(): void {
    const n = this.list.length;
    this.list = this.list.filter((p) => !this.world.over(p.key, p.target));
    if (this.list.length !== n) this.v++;
  }

  /** only a human suspect's pursuit is kept: an AI ship is gone with the traffic */
  checkpoint(): PursuitsCheckpoint {
    return { v: PURSUITS_VERSION, next: this.next, list: this.list.filter((p) => p.target.kind === 'driver').map((p) => structuredClone(p)), past: [...this.past] };
  }

  restore(data: unknown): void {
    const d = data as Partial<PursuitsCheckpoint> | undefined;
    this.list = []; this.done = []; this.ships.clear(); this.prev.clear(); this.past.clear();
    if (!d || d.v !== PURSUITS_VERSION) return;
    this.next = Math.max(1, Number(d.next) || 1);
    this.list = (d.list ?? []).filter((p) => !!p && typeof p.id === 'number' && typeof p.key === 'string' && p.target?.kind === 'driver' && (p.state === 'warning' || p.state === 'wanted'))
      .slice(-PURSUIT.kept).map((p) => ({ ...p, away: true, lost: true }));
    for (const e of d.past ?? []) if (Array.isArray(e) && typeof e[0] === 'number' && typeof e[1] === 'number') this.past.set(e[0], e[1]);
    this.v++;
  }
}
