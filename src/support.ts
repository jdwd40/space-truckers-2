/**
 * Pursuit support (#70): the help a pursuit (#69, src/pursuit.ts) gets as its wanted level rises, and what officers
 * may ask for on top of it. Kept as `support`.
 *
 * - AI units. A pursuit is given units from the patrol roster by its level (`SUPPORT.units`). Each is taken once, from
 *   the roster's free units only, sent to the last sighting, and sent on to each newer one. They see the suspect as any
 *   patrol car does, and that is all they do to a human: they never order, stop or arrest one.
 * - A roadblock, asked for by an officer. It closes every running lane but one, some way ahead of the suspect, for a
 *   stated time. The open lane is for everybody else and for responders. Passing it is a sighting; driving through a
 *   closed lane is a further offence.
 * - The engine immobiliser, asked for by an officer in a vehicle that carries one. The ship's top speed falls over a few
 *   seconds to a crawl, and to nothing once it is off the running lanes: never a dead halt in a lane.
 *
 * Everything here belongs to one pursuit and ends with it, however it ends. Nothing is kept in a save: after a restart
 * there is no unit on a pursuit, no roadblock and no immobiliser, and the roads are as they were.
 */
import type { WorldSystem } from './multiplayer/lifecycle';
import type { Network, Seg } from './network';
import { PARKING } from './parking';
import type { Patrols } from './patrols';
import { PURSUIT, type Pursuit, type Pursuits } from './pursuit';
import { openLanes } from './roadworks';
import type { SupportDo, SupportView } from './sim/pursuit';
import { MERGE_ZONE, type Veh } from './traffic';

/**
 * Tuning.
 * - `units`: AI units on a pursuit, by wanted level (index 0 is unused);
 * - `retargetS`: a unit is sent on to a newer sighting no more often than this; `tryS`: how often a missing unit is looked for;
 * - `reached`: a unit this close to where it was sent drives on along the road until the next sighting;
 * - `leadS`: units are sent to where the suspect will be this long after a sighting, at the speed they were doing: a unit
 *   behind a ship going flat out never catches it up, one ahead of it can meet it;
 * - `waitAhead`, `waitPace`: a unit this far or less ahead of the suspect on their carriageway waits for them, driving
 *   on at this share of the limit, and goes after them once they are past;
 * - `blockLevel`: the wanted level from which any officer may ask for a roadblock (the Heavy response vehicle may at any);
 * - `blockAhead`, `blockSpareS`, `blockStep`, `blockTries`: it goes up this far ahead of the suspect, and no nearer than they get at their
 *   speed in the time it takes to go up and `blockSpareS` more; or further by steps where the road does not allow it;
 * - `blockLen`: how long the closed stretch is; `blockInS`: how long it takes to go up; `blockS`: how long it stands;
 * - `blockAgainS`: the time between two roadblocks, for all officers and pursuits together;
 * - `immobLevel`: the wanted level the immobiliser needs; `immobR`: how near the officer must be, on the same road;
 * - `immobInS`: the notice both get; `immobRate`: how fast the top speed falls, a second; `crawl`: what it falls to in a
 *   running lane; `immobS`: how long it lasts from taking hold;
 * - `immobStopS`: a human at a crawl with a patrol car within `PURSUIT.sightNear` this long is caught: the hold then
 *   stays, whatever its time, until they are at rest, and only then are they stopped; `immobLoseS`: with no patrol car
 *   that near for this long a caught ship is let go again; `restV`: at rest; `immobForceS`: a caught ship still moving
 *   after this long is brought in: steered to the nearside edge at the crawl and stopped there, whatever its driver does;
 * - `immobAgainS`: the time between two uses, for all officers and pursuits together.
 */
export const SUPPORT = {
  units: [0, 0, 1, 2, 3, 3],
  retargetS: 3, tryS: 5, reached: 300, leadS: 10, waitAhead: 9000, waitPace: 0.55,
  blockLevel: 4, blockAhead: 3000, blockSpareS: 4, blockStep: 500, blockTries: 6, blockLen: 200, blockInS: 15, blockS: 90, blockAgainS: 120,
  immobLevel: 3, immobR: 400, immobInS: 3, immobRate: 60, crawl: 40, immobS: 20, immobStopS: 12, immobLoseS: 5, restV: 3, immobForceS: 30, immobAgainS: 180,
} as const;

/** a roadblock, as the road sees it: shaped like a roadworks site so traffic and guidance treat it as a lane closure */
export interface Roadblock {
  kind: 'roadblock'; seg: Seg; s0: number; s1: number; lanes: number[]; open: number[]; dir: -1 | 1; sign: string;
  pursuit: number; upMs: number; downMs: number; up: boolean; passed: boolean;
}
interface Immob {
  by: string; holdMs: number; endMs: number; v0: number; nearMs: number;
  /** crawling beside a patrol car for long enough: it holds until the ship is at rest; and how long no patrol car has been near since */
  caught: boolean; farMs: number;
  /** how long it has been caught and still moving; and, once that is too long, when it was last steered towards the edge */
  crawlMs: number; steerMs: number;
}
interface Help {
  units: string[]; tryMs: number; sentMs: number;
  /** the units ahead of the suspect that are waiting to be caught up */
  waiting: Set<string>;
  /** where the units were last sent: ahead of the latest sighting */
  goal: { seg: Seg; s: number } | null;
  block: Roadblock | null;
  immob: Immob | null; immobUsed: boolean;
  was: { seg: Seg; s: number } | null;
}

export interface SupportOfficer { key: string; veh: Veh; road: boolean; roadblock: boolean; immobiliser: boolean }
export interface SupportWorld {
  net: Network; pursuits: Pursuits; patrols: Patrols;
  /** the ships of every accident and breakdown that is not yet cleared, from the moment it happens */
  casualties(): Veh[];
  /** human officers on duty, and what their vehicle carries */
  officers(): SupportOfficer[];
  /** every patrol car on the road: officers' and the roster's */
  cars(): Veh[];
  /** tell a human suspect or an officer something, once */
  tell(key: string, msg: string): void;
  /** move a human suspect's ship one lane towards the nearside edge, as their own lane change would */
  steerIn(key: string): void;
  /** cut a human suspect's engine: the brake on and no speed set, so that driving on again is something they choose */
  standStill(key: string): void;
}

const offRunning = (v: Veh) => v.lane < 0 || v.lane >= v.seg.lanes;
/**
 * Off the running lanes and across with its whole body, standing straight: in the strip, not on the way to it, no
 * trailer left in the lane, and the tail has followed the nose (a brake put on before that rolls the ship on, #126).
 */
const pulledOver = (v: Veh) => offRunning(v) && Math.abs(v.lat - v.seg.laneLat(v.lane)) < 3 && bodyOff(v) && !v.swing.length;
/** all of the ship, trailers included, stands in the strip: the same test as `Traffic.bodyOff` (#126) */
const bodyOff = (v: Veh) => { const [a, b] = v.bodyLat(); return a > v.seg.laneLat(v.seg.lanes) - PARKING.clear || b < v.seg.laneLat(-1) + PARKING.clear; };
/** whether there is somewhere beside the running lanes here to pull over to */
const canPullOver = (v: Veh) => v.seg.kind === 'motorway' && (v.seg.admits(v.seg.lanes, 'stop') || v.seg.auxAt(v.s, 1)?.type === 'layby');

export class Support implements WorldSystem {
  readonly name = 'support';
  /** goes up whenever the roadblocks on the road change */
  blocksV = 1;
  private help = new Map<number, Help>();
  /** world time from which a roadblock, and the immobiliser, may be asked for again */
  private blockReadyMs = 0;
  private immobReadyMs = 0;
  /** for evidence */
  readonly stats = { unitsTaken: 0, roadblocks: 0, immobilised: 0, refused: 0, blocksCleared: 0 };

  constructor(private readonly world: SupportWorld, private readonly nowMs: () => number) {}

  private of(id: number): Help {
    let h = this.help.get(id);
    if (!h) this.help.set(id, (h = { units: [], tryMs: 0, sentMs: 0, waiting: new Set(), goal: null, block: null, immob: null, immobUsed: false, was: null }));
    return h;
  }

  // ---------- every tick ----------

  step(ms: number): void {
    const now = this.nowMs(), on = new Map<number, Readonly<Pursuit>>();
    for (const p of this.world.pursuits.active()) if (p.state === 'wanted') on.set(p.id, p);
    // whatever belonged to a pursuit that is over goes with it, however it ended
    for (const id of [...this.help.keys()]) if (!on.has(id)) this.clear(id);
    // a unit on a pursuit that no pursuit here has (after a restart, which keeps none of this): back to its beat
    const claimed = new Set<string>();
    for (const h of this.help.values()) for (const u of h.units) claimed.add(u);
    for (const u of this.world.patrols.onPursuit()) if (!claimed.has(u)) this.world.patrols.giveBack(u);
    for (const p of on.values()) {
      const h = this.of(p.id), v = this.world.pursuits.vehicleOf(p.id);
      this.units(p, h, v, now);
      this.block(p, h, v, now);
      this.immob(p, h, v, now, ms);
      h.was = v ? { seg: v.seg, s: v.s } : null;
    }
  }

  /** with nobody on the road there is no pursuit under way: nothing to do */
  quietStep(): void { /* nothing here runs on kept time */ }

  private units(p: Readonly<Pursuit>, h: Help, v: Veh | null, now: number): void {
    const patrols = this.world.patrols;
    for (const id of [...h.units]) if (!patrols.holds(id)) { patrols.giveBack(id); h.units = h.units.filter((x) => x !== id); h.waiting.delete(id); }
    // the driver is away, for now or for good: nobody to look for, so the units go back, and are taken again by the
    // level when the driver is back
    if (!v) { for (const id of h.units) patrols.giveBack(id); h.units = []; h.waiting.clear(); h.goal = null; return; }
    const net = this.world.net, lead = () => net.place(v.seg, v.s + v.v * SUPPORT.leadS);
    const want = SUPPORT.units[Math.min(p.level, SUPPORT.units.length - 1)];
    // (never fewer once sent: the level only rises)
    if (h.units.length < want && now >= h.tryMs) {
      h.tryMs = now + SUPPORT.tryS * 1000;
      h.goal ??= lead();
      const id = patrols.take(h.goal, h.units);
      if (id) { h.units.push(id); this.stats.unitsTaken++; }
    }
    // a newer sighting: every unit is sent on to it
    const fresh = !!p.seen && p.seen.ageMs < 1000;
    if (fresh && now - h.sentMs >= SUPPORT.retargetS * 1000) {
      h.sentMs = now; h.goal = lead();
      for (const id of h.units) if (!h.waiting.has(id)) patrols.retarget(id, h.goal);
    }
    for (const id of h.units) {
      const u = patrols.vehOf(id), t = u?.target;
      if (!u) continue;
      // ahead of the suspect on their carriageway: it waits to be caught up, and goes after them once they are past
      const off = net.offset(v.seg, u.seg), d = off === null ? null : off + u.s - v.s;
      if (d !== null && d > 0 && d < SUPPORT.waitAhead) {
        if (!h.waiting.has(id)) { h.waiting.add(id); patrols.retarget(id, null, SUPPORT.waitPace); }
        continue;
      }
      if (h.waiting.delete(id)) { if (h.goal) patrols.retarget(id, h.goal); continue; }
      // where it was sent and nothing newer: on along the road rather than standing in it
      if (u && t && u.seg === t.seg && Math.abs(u.s - t.s) < SUPPORT.reached) patrols.retarget(id, null);
      // back on the road out of a station it had to pass through: after the suspect again, by the last sighting
      else if (u && !u.siren && h.goal) patrols.retarget(id, h.goal);
    }
  }

  private block(p: Readonly<Pursuit>, h: Help, v: Veh | null, now: number): void {
    const b = h.block;
    if (!b) return;
    if (!b.up && now >= b.upMs) {
      b.up = true;
      for (const lane of b.lanes) b.seg.blocks.push({ lane, s0: b.s0, s1: b.s1, inc: b, warn: MERGE_ZONE });
      this.blocksV++;
    }
    if (now >= b.downMs) { this.lift(h); return; }
    // an accident, a breakdown or works beside it: the road needs every lane it has left and a way through for those
    // coming to help, so it does not go up, and one that stands comes down at once
    if (this.clash(b)) {
      this.lift(h);
      this.stats.blocksCleared++;
      const msg = `The police roadblock on ${b.seg.road} is ${b.up ? 'taken down' : 'called off'}: the road is needed for an incident`;
      if (p.target.kind === 'driver') this.world.tell(p.target.key, msg);
      for (const o of this.world.officers()) this.world.tell(o.key, msg);
      return;
    }
    // the suspect comes through it: seen there, and through a closed lane is a further offence
    const was = h.was;
    if (b.up && !b.passed && v && was && v.seg === b.seg && was.seg === b.seg && was.s < b.s0 && v.s >= b.s0) {
      b.passed = true;
      const at = b.seg.path.at(b.s0);
      this.world.pursuits.sighted(p.id, 'roadblock', at);
      if (b.lanes.includes(v.lane) && v.v > PURSUIT.closedV) this.world.pursuits.offence(p.id, 'driving through a roadblock');
    }
  }

  /**
   * An accident or breakdown, or another closure, within a merge's length of roadblock `b`, on its section or the ones
   * beside it. A crash counts from the moment it happens: its cordon goes up later, and by then every lane was shut
   */
  private clash(b: Roadblock): boolean {
    const lo = b.s0 - MERGE_ZONE, hi = b.s1 + MERGE_ZONE, prev = b.seg.prev;
    const off = (seg: Seg): number | null => seg === b.seg ? 0 : seg === b.seg.next ? b.seg.len : seg === prev ? -prev.len : null;
    for (const seg of [b.seg, b.seg.next, prev]) {
      if (seg && seg.blocks.some((k) => k.inc !== b && k.s1 + off(seg)! > lo && k.s0 + off(seg)! < hi)) return true;
    }
    return this.world.casualties().some((c) => { const o = off(c.seg); return !c.dead && o !== null && c.s + o > lo && c.s - c.totLen + o < hi; });
  }

  private lift(h: Help): void {
    const b = h.block;
    if (!b) return;
    h.block = null;
    if (!b.up) return;
    b.seg.blocks = b.seg.blocks.filter((k) => k.inc !== b);
    this.blocksV++;
  }

  private immob(p: Readonly<Pursuit>, h: Help, v: Veh | null, now: number, ms: number): void {
    const i = h.immob;
    if (!i) return;
    // (the driver is away: its clock stands still, so going away waits nothing out)
    if (!v) { i.holdMs += ms; i.endMs += ms; return; }
    if (!i.caught && now >= i.endMs) { h.immob = null; return; }
    if (now < i.holdMs) return;
    if (!v.isPlayer) {
      // an AI ship gives in: it pulls over into the stop it refused
      h.immob = null;
      this.world.pursuits.halt(p.id);
      return;
    }
    const near = this.world.cars().some((c) => Math.hypot(c.x - v.x, c.y - v.y) < PURSUIT.sightNear);
    if (!i.caught) {
      i.nearMs = near && v.v <= SUPPORT.crawl + 10 ? i.nearMs + ms : 0;
      if (i.nearMs < SUPPORT.immobStopS * 1000) return;
      i.caught = true; i.farMs = 0; i.crawlMs = 0; i.steerMs = 0;
      if (p.target.kind === 'driver') this.world.tell(p.target.key, canPullOver(v) ? 'Engine immobiliser: pull over and stop' : 'Engine immobiliser: stop');
    }
    // caught: the hold stays for as long as a patrol car is beside them, and the stop opens once the ship is at rest,
    // out of the running lanes wherever there is somewhere to pull over to. A stop opened on a ship still crawling in
    // a lane was over in a tick: that is driving off
    i.farMs = near ? 0 : i.farMs + ms;
    if (i.farMs >= SUPPORT.immobLoseS * 1000) { h.immob = null; return; }
    if (v.v <= SUPPORT.restV && (pulledOver(v) || !canPullOver(v))) {
      // (a ship that was brought in has its engine cut, or with a speed still set it would roll out of the stop at once)
      if (i.steerMs && p.target.kind === 'driver') this.world.standStill(p.target.key);
      h.immob = null; this.world.pursuits.halt(p.id); return;
    }
    // a driver who just drives on does not crawl in the lane for ever: after a while the ship is brought in, a lane a
    // second towards the nearside edge and on to the shoulder or lay-by where there is one, and it stops there
    i.crawlMs += ms;
    if (i.crawlMs < SUPPORT.immobForceS * 1000 || p.target.kind !== 'driver') return;
    if (!i.steerMs) this.world.tell(p.target.key, 'Engine immobiliser: your ship is being brought to rest');
    if (i.steerMs && now - i.steerMs < 1000) return;
    i.steerMs = now;
    const n = v.seg.lanes;
    if (v.pend === null && v.seg.kind === 'motorway' && v.lane >= 0 && (v.lane < n - 1 || (v.lane === n - 1 && canPullOver(v)))) this.world.steerIn(p.target.key);
  }

  /** whether the immobiliser has caught the suspect of pursuit `id`: it holds until their ship is at rest */
  caught(id: number): boolean { return !!this.help.get(id)?.immob?.caught; }
  /** the top speed the immobiliser leaves the suspect of pursuit `id` now; null when it has no hold */
  capOf(id: number): number | null {
    const i = this.help.get(id)?.immob, now = this.nowMs();
    if (!i || now < i.holdMs || (!i.caught && now >= i.endMs)) return null;
    const v = this.world.pursuits.vehicleOf(id);
    // (nothing once it is across in the strip: on the way over it still crawls, or it would stop astride the lane)
    if (v && pulledOver(v)) return 0;
    return Math.max(SUPPORT.crawl, Math.round(i.v0 - SUPPORT.immobRate * (now - i.holdMs) / 1000));
  }

  /** everything pursuit `id` had: units back to their beats, the roadblock down, the immobiliser off */
  private clear(id: number): void {
    const h = this.help.get(id);
    if (!h) return;
    for (const u of h.units) this.world.patrols.giveBack(u);
    this.lift(h);
    this.help.delete(id);
  }

  // ---------- what an officer may ask for ----------

  /** why `o` cannot ask for `what` on pursuit `p` now, or null when they can */
  private why(what: SupportDo, o: SupportOfficer | null, p: Readonly<Pursuit> | null): string | null {
    const now = this.nowMs();
    if (!o || !o.road) return 'the patrol car is not on the road';
    if (!p || p.state !== 'wanted') return 'there is no such pursuit';
    if (p.away) return 'the driver is away';
    const h = this.help.get(p.id), v = this.world.pursuits.vehicleOf(p.id);
    if (!v) return 'the suspect is not on the road';
    if (what === 'roadblock') {
      if (!o.roadblock && p.level < SUPPORT.blockLevel) return `needs the Heavy response vehicle, or wanted level ${SUPPORT.blockLevel}`;
      if (h?.block) return h.block.up ? 'a roadblock is up for this pursuit' : 'a roadblock is on its way for this pursuit';
      if (now < this.blockReadyMs) return `no roadblock crew is free for ${Math.ceil((this.blockReadyMs - now) / 1000)} s`;
      return this.place(v) ? null : 'the road ahead of the suspect has no room for a roadblock';
    }
    if (!o.immobiliser) return 'needs the Interceptor';
    if (p.level < SUPPORT.immobLevel) return `needs wanted level ${SUPPORT.immobLevel}`;
    if (h?.immob) return 'the immobiliser is in use on this ship';
    if (h?.immobUsed) return 'the immobiliser has been used on this pursuit';
    if (now < this.immobReadyMs) return `the immobiliser is ready again in ${Math.ceil((this.immobReadyMs - now) / 1000)} s`;
    if (o.veh.seg.road !== v.seg.road || Math.hypot(o.veh.x - v.x, o.veh.y - v.y) > SUPPORT.immobR) return 'get closer to the suspect';
    return null;
  }

  /** how far ahead of `v` a roadblock goes: where it stands before they get there, at the speed they are doing now */
  ahead(v: Veh): number { return Math.max(SUPPORT.blockAhead, v.v * (SUPPORT.blockInS + SUPPORT.blockSpareS)); }

  /** where a roadblock ahead of `v` can go: the first place the road allows, with one lane left open */
  private place(v: Veh): { seg: Seg; s0: number; s1: number; lanes: number[]; open: number[] } | null {
    const net = this.world.net, ahead = this.ahead(v);
    for (let k = 0; k < SUPPORT.blockTries; k++) {
      const at = net.place(v.seg, v.s + ahead + k * SUPPORT.blockStep), seg = at.seg, n = seg.lanes;
      if (at.s > seg.len || n < 2) continue;
      const s0 = at.s, s1 = s0 + SUPPORT.blockLen;
      // every lane but one, against one edge: the nearside lanes first, so the open lane is the one furthest from the shoulder
      for (const lanes of [Array.from({ length: n - 1 }, (_, i) => i + 1), Array.from({ length: n - 1 }, (_, i) => i)]) {
        const open = openLanes(net, seg, s0, s1, lanes);
        if (open) return { seg, s0, s1, lanes, open };
      }
    }
    return null;
  }

  /** an officer asks for `what` on pursuit `id`: null when it is granted, else why not */
  ask(key: string, what: SupportDo, id: number): string | null {
    const o = this.world.officers().find((x) => x.key === key) ?? null, p = this.world.pursuits.active().find((x) => x.id === id) ?? null;
    const no = this.why(what, o, p);
    if (no) { this.stats.refused++; return no; }
    const now = this.nowMs(), h = this.of(p!.id), v = this.world.pursuits.vehicleOf(p!.id)!;
    const suspect = p!.target.kind === 'driver' ? p!.target.key : null;
    if (what === 'roadblock') {
      const at = this.place(v)!, dir = at.open[0] < at.lanes[0] ? -1 : 1;
      const upMs = now + SUPPORT.blockInS * 1000;
      h.block = { kind: 'roadblock', ...at, dir, sign: `Police roadblock · keep ${dir < 0 ? 'left' : 'right'}`, pursuit: p!.id, upMs, downMs: upMs + SUPPORT.blockS * 1000, up: false, passed: false };
      this.blockReadyMs = now + SUPPORT.blockAgainS * 1000;
      this.stats.roadblocks++;
      if (suspect) this.world.tell(suspect, `Police roadblock ahead on ${at.seg.road} in ${SUPPORT.blockInS} s: one lane stays open`);
      return null;
    }
    h.immob = { by: key, holdMs: now + SUPPORT.immobInS * 1000, endMs: now + (SUPPORT.immobInS + SUPPORT.immobS) * 1000, v0: Math.max(SUPPORT.crawl, v.v), nearMs: 0, caught: false, farMs: 0, crawlMs: 0, steerMs: 0 };
    h.immobUsed = true;
    this.immobReadyMs = now + SUPPORT.immobAgainS * 1000;
    this.stats.immobilised++;
    if (suspect) this.world.tell(suspect, `Engine immobiliser in ${SUPPORT.immobInS} s: your ship will slow to a crawl for ${SUPPORT.immobS} s. Pull over`);
    return null;
  }

  // ---------- what is shown ----------

  /** the help on pursuit `id` as `key` is shown it; `officer` adds what they may ask for. Null when the pursuit is not on */
  viewFor(id: number, key: string, officer: boolean): SupportView | null {
    const p = this.world.pursuits.active().find((x) => x.id === id);
    if (!p || p.state !== 'wanted') return null;
    const h = this.help.get(id), now = this.nowMs(), left = (ms: number) => Math.max(0, Math.ceil((ms - now) / 1000));
    const b = h?.block, i = h?.immob, at = b ? b.seg.path.at(b.s0) : null;
    const out: SupportView = {
      units: h?.units.length ?? 0, unitsWanted: SUPPORT.units[Math.min(p.level, SUPPORT.units.length - 1)],
      roadblock: b && at ? { road: b.seg.road, x: Math.round(at.x), y: Math.round(at.y), inS: left(b.upMs), leftS: Math.min(SUPPORT.blockS, left(b.downMs)) } : null,
      immobiliser: i ? { inS: left(i.holdMs), leftS: Math.min(SUPPORT.immobS, left(i.endMs)), ...(i.caught ? { caught: true as const } : {}) } : null,
    };
    if (officer) {
      const o = this.world.officers().find((x) => x.key === key) ?? null;
      out.can = { roadblock: this.why('roadblock', o, p), immobilise: this.why('immobilise', o, p) };
    } else {
      const cap = this.capOf(id);
      if (cap !== null) out.cap = Math.round(cap / 10) * 10;
    }
    return out;
  }

  /** the roadblocks standing now, for every client's road: [section, from, to, closed lanes] */
  blocks(segIndex: (seg: Seg) => number): [number, number, number, number[]][] {
    const out: [number, number, number, number[]][] = [];
    for (const h of this.help.values()) if (h.block?.up) out.push([segIndex(h.block.seg), Math.round(h.block.s0), Math.round(h.block.s1), [...h.block.lanes]]);
    return out;
  }
  /** the roadblock of pursuit `id`, standing or on its way */
  roadblockOf(id: number): Readonly<Roadblock> | null { return this.help.get(id)?.block ?? null; }
  unitsOf(id: number): readonly string[] { return this.help.get(id)?.units ?? []; }

  // ---------- restarts ----------

  /** nothing is kept: a restart ends every effect */
  checkpoint(): { v: 1 } { return { v: 1 }; }
  restore(): void {
    for (const id of [...this.help.keys()]) this.clear(id);
    this.blockReadyMs = 0; this.immobReadyMs = 0;
    this.blocksV++;
  }
  /** the world has woken with its old traffic gone: every unit goes back, and is taken again by the level */
  wake(): void { for (const h of this.help.values()) { for (const id of h.units) this.world.patrols.giveBack(id); h.units = []; h.waiting.clear(); h.goal = null; } }
}
