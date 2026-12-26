import type Phaser from 'phaser';
import { Network, Seg, LW } from './network';
import { Traffic, Veh, MERGE_ZONE } from './traffic';
import { clamp } from './geom';
import type { GlowLayer } from './glow';
import { SPEEDS, bumperCrashAtOf, bumperFeeOf, bumperRepairOf } from './sim/rules';
import type { RandomSource } from './sim/rng';
import type { Site } from './roadworks';

/** one lane of a cordon on one section, in that section's coordinates: a cordon over a join has a block on each side of it */
export interface Block { lane: number; s0: number; s1: number; inc: Incident; seg: Seg }
/** how far ahead of the wreck's nose the last crew vehicle (the repair truck) parks */
const CREW_AHEAD = 24 + 28 + 24 + 34;
/** how far ahead a crew on its way looks for a lane that is shut for good, and how near the scene and for how long (s) it stands with no way past before it sets to work from there (#105) */
const CREW_LOOK = 2000, CREW_REACH = 1500, CREW_WAIT = 4;

export interface Incident {
  id: number; kind: 'breakdown' | 'accident'; seg: Seg;
  cas: Veh[]; lanes: number[]; shoulder: boolean;
  phase: 'stopping' | 'wait' | 'repair' | 'clear';
  t: number; stopT: number;
  /** extent of the casualties, measured along the carriageway from the start of `seg`: either can lie past an end of `seg`, so resolve them with Network.place */
  front: number; rear: number;
  policeAt: number; towAt: number; police: Veh | null; tow: Veh | null; policeHere: boolean; towHere: boolean;
  repairT: number; repairDur: number; clearT: number; withPlayer: boolean; blocks: Block[]; done: boolean; waited: number;
  /** another incident the crews deal with first; no police or rescue truck is dispatched for this one until it is released */
  waitFor: Incident | null;
  /**
   * The human officer who has taken this scene from dispatch (#71), by their key: while set no police ship is sent and
   * the scene does not give up waiting. `hold`, `secure` and `resume` set and clear it.
   */
  officer: string | null;
}
/** what happens to a driver's rig: called once per player rig involved, with that rig */
export interface IncHooks {
  playerCrashed(rig: Veh, inc: Incident, atFault: boolean, other: Veh | null, fee: number): void;
  playerReleased(rig: Veh, inc: Incident, waited: number): void;
  bump(rig: Veh, fee: number, atFault: boolean, other: Veh, saved: boolean): void;
}

/**
 * Who attends a scene when the world keeps a roster of patrol units (#62, src/patrols.ts). Without one (solo play) a
 * police ship is brought in out of sight for every scene, as before.
 */
export interface Responders {
  /**
   * A scene has settled and wants police by `inc.policeAt`: the unit sent to it, already driving there from where it
   * was, or null when none can be there about as soon as a crew brought in would be.
   */
  alert(inc: Incident): Veh | null;
  /** no unit was sent, or the one sent could not get there: `v` is the crew brought in instead, the scene's one police assignment */
  crew(inc: Incident, v: Veh): void;
  /** the scene is finished with police ship `v`: true if it is a roster unit, which goes back to its own work */
  released(inc: Incident, v: Veh): boolean;
}

/** Incident tuning: seconds between breakdown/accident attempts, cap on simultaneous AI incidents, seconds between police stops. */
export const INC_CFG = {
  interval: [18, 34] as [number, number],
  maxActive: 5,
  stopInterval: [8, 16] as [number, number],
};

/** drawing randomness: unseeded on purpose, so the rendered world draws from the same seeded sequence as a headless one */
const drawRand = (a: number, b: number) => a + (b - a) * Math.random();

export class Incidents {
  list: Incident[] = [];
  nextId = 1;
  spawnT = 14;
  stopT = 12;
  /** whose road the next breakdown or crash is put on: the drivers take turns */
  private turn = 0;
  /** the patrol roster that attends scenes (#62); null where there is none */
  responders: Responders | null = null;
  /** seconds each crew has stood behind its scene with no way past (#105) */
  private held = new WeakMap<Veh, number>();
  constructor(public net: Network, public tr: Traffic, public hooks: IncHooks) {
    tr.onCollide = (a, b, rv) => this.collision(a, b, rv);
  }
  /** the traffic's random source, so incidents and traffic draw from one seeded sequence */
  get rng(): RandomSource { return this.tr.rng; }
  /** the bumper upgrade level a rig's hits are judged by */
  private bumperOf(v: Veh | null | undefined): number { return (v?.ctl ?? this.tr.ctl)?.bumper?.() ?? 0; }
  /** the driver whose turn it is to meet an incident */
  private nextDriver(): Veh | null {
    const ps = this.tr.players;
    return ps.length ? ps[this.turn++ % ps.length] : null;
  }

  // ------------------------------------------------------------ main loop
  update(dt: number, active: boolean) {
    if (active) {
      this.spawnT -= dt;
      if (this.spawnT <= 0) { this.spawnT = this.rng.rand(INC_CFG.interval[0], INC_CFG.interval[1]); this.trySpawn(); }
      this.stopT -= dt;
      if (this.stopT <= 0) { this.stopT = this.rng.rand(INC_CFG.stopInterval[0], INC_CFG.stopInterval[1]); this.tryTrafficStop(); }
    }
    for (const inc of this.list) this.step(inc, dt);
    this.list = this.list.filter((i) => !i.done);
  }

  private step(inc: Incident, dt: number) {
    inc.t += dt;
    if (inc.withPlayer) inc.waited += dt;
    if (inc.phase === 'stopping') {
      inc.stopT += dt;
      if (inc.cas.every((v) => v.dead || v.v < 1.5) || inc.stopT > 9) this.settle(inc);
    } else if (inc.phase === 'wait') {
      if (inc.waitFor) {
        const w = inc.waitFor;
        if (w.done || w.phase === 'clear') {
          // the crews have finished next door and are already in the area, so they get here quicker than a cold call
          inc.waitFor = null; inc.t = 0; inc.policeAt = this.rng.rand(4, 7); inc.towAt = inc.policeAt + this.rng.rand(6, 9);
          if (!inc.police) inc.police = this.responders?.alert(inc) ?? null;
        } else { inc.t = 0; return; }
      }
      if (!inc.police && !inc.officer && inc.t >= inc.policeAt) this.dispatch(inc, 'police');
      if (!inc.tow && inc.t >= inc.towAt) this.dispatch(inc, 'tow');
      for (const r of [inc.police, inc.tow]) if (r) this.held.set(r, this.drive(inc, r) ? (this.held.get(r) ?? 0) + dt : 0);
      const here = (r: Veh | null) => !!r && !r.dead && ((r.v < 3 && r.stopAt !== null && r.stopAt - r.s < 40) || this.held.get(r)! > CREW_WAIT);
      if (here(inc.police)) inc.policeHere = true;
      if (here(inc.tow)) inc.towHere = true;
      const policeOk = inc.policeHere || (!!inc.police && inc.police.dead);
      const towOk = inc.towHere || (!!inc.tow && inc.tow.dead);
      if (policeOk && towOk) { inc.phase = 'repair'; inc.repairT = inc.repairDur; }
      else if (inc.t > 90 && !inc.officer) { inc.phase = 'repair'; inc.repairT = 1; }
    } else if (inc.phase === 'repair') {
      this.drive(inc, inc.police); this.drive(inc, inc.tow);
      inc.repairT -= dt;
      if (inc.repairT <= 0) this.release(inc);
    } else {
      inc.clearT -= dt;
      if (inc.clearT <= 0) this.finish(inc);
    }
  }

  /**
   * The lanes a crew keeps to: a responder makes no lane changes of its own (`Traffic.decide`). Past the casualties it
   * moves across to park in front of them. Before that it stays in the lane it is in unless something stands there for
   * good: another scene's wreck or crew, a driver who has stopped, its own wreck. Then it moves over, a lane at a time,
   * towards the lane that is clear for longest. True while it stands near the scene with every lane shut (#105).
   */
  private drive(inc: Incident, r: Veh | null): boolean {
    if (!r || r.dead || !r.emergency || r.resp !== inc) return false;
    const off = this.net.offset(inc.seg, r.seg);
    if (off === null) return false;
    const at = off + r.s, settled = r.pend === null && Math.abs(r.lat - r.seg.laneLat(r.lane)) < 3;
    if (at - r.totLen > inc.front + 6) {
      const lane = Math.min(inc.lanes[0], r.seg.lanes - 1);
      if (r.lane !== lane && settled) this.tr.ask(r, r.lane + Math.sign(lane - r.lane), true);
      return false;
    }
    // a patrol unit can be called in while it is still on a slip road's merge lane: into the road, before that lane ends
    if (r.lane < 0 || r.lane >= r.seg.lanes) { if (settled) this.tr.ask(r, r.lane < 0 ? 0 : r.seg.lanes - 1, true); return false; }
    // as in dispatch(), a lane only has to last until the crew is past the casualties
    const to = Math.min(at + CREW_LOOK, r.stopAt === null ? inc.front : off + r.stopAt), parts = this.net.span(inc.seg, at, to);
    const n = Math.min(...this.net.span(inc.seg, at, Math.max(at + 1, Math.min(to, inc.front))).map((x) => x.seg.lanes));
    const shut: number[] = Array(Math.max(n, r.lane + 1)).fill(Infinity);
    for (const { seg, off: o0 } of parts) for (const o of seg.veh) {
      const tail = o0 + o.s - o.totLen;
      if (o === r || o.dead || o0 + o.s < at || tail > to || !(o.lane in shut) || !this.standsForGood(o)) continue;
      shut[o.lane] = Math.min(shut[o.lane], tail);
    }
    if (shut[r.lane] === Infinity) return false;
    let best = r.lane;
    for (let l = 0; l < n; l++) if (shut[l] > shut[best] || (shut[l] === shut[best] && Math.abs(l - r.lane) < Math.abs(best - r.lane))) best = l;
    if (best !== r.lane && shut[best] > shut[r.lane] + 60) { if (settled) this.tr.ask(r, r.lane + Math.sign(best - r.lane), true); return false; }
    return r.v < 1 && inc.rear - at < CREW_REACH && shut.slice(0, n).every((x) => x < Infinity);
  }

  /** a ship that will not move out of a crew's way: a casualty, a crew at work, a ship pulled over, a driver standing still */
  private standsForGood(o: Veh): boolean {
    return o.v < 1 && (o.isPlayer || o.state === 'broken' || o.state === 'crashed' || o.state === 'stopped' || (o.emergency && o.stopAt !== null));
  }

  private settle(inc: Incident) {
    const seg = inc.seg;
    let front = -Infinity, rear = Infinity;
    const lanes = new Set<number>();
    for (const v of inc.cas) {
      // a casualty may have coasted over a join: its s counts from the start of its own section
      const off = this.net.offset(seg, v.seg);
      if (v.dead || off === null) continue;
      front = Math.max(front, off + v.s); rear = Math.min(rear, off + v.s - v.totLen);
      lanes.add(clamp(v.lane, 0, v.seg.lanes - 1));
    }
    if (front === -Infinity) { inc.done = true; return; }
    inc.front = front; inc.rear = rear;
    inc.lanes = [...lanes].sort((a, b) => a - b);
    // the closure runs on past the wreck: police and the repair truck park in front of it, where the player can see them
    const s0 = Math.max(this.net.chainStart(seg) + 40, rear - 430), s1 = front + CREW_AHEAD + 60;
    for (const { seg: at, off } of this.net.span(seg, s0, s1)) {
      for (const l of inc.lanes) {
        if (l >= at.lanes) continue;
        const b: Block = { lane: l, s0: Math.max(0, s0 - off), s1: Math.min(at.len, s1 - off), inc, seg: at };
        at.blocks.push(b); inc.blocks.push(b);
      }
    }
    inc.phase = 'wait'; inc.t = 0;
    inc.policeAt = inc.withPlayer ? this.rng.rand(8, 11) : this.rng.rand(9, 14);
    inc.towAt = inc.policeAt + (inc.withPlayer ? this.rng.rand(9, 13) : this.rng.rand(10, 16));
    // a roster unit near enough sets off now from where it is (#62); otherwise a crew is brought in at `policeAt`
    if (!inc.waitFor) inc.police = this.responders?.alert(inc) ?? null;
  }

  /** where the police ship parks: in front of the casualties, measured as `front` is */
  policeStop(inc: Incident): number { return inc.front + 24 + 28; }

  /**
   * A roster unit that has reached the scene's carriageway behind it makes the rest of the way as a crew brought in
   * does: lights and siren, past the cones, to its parking place in front of the casualties.
   */
  approach(inc: Incident, v: Veh) {
    v.emergency = true; v.ignoreBlock = true; v.siren = true; v.vDes = 400; v.resp = inc;
    v.stopAt = this.policeStop(inc) - this.net.offset(inc.seg, v.seg)!;
  }

  private dispatch(inc: Incident, type: 'police' | 'tow') {
    const seg = inc.seg, net = this.net;
    // park nose-to-tail in front of the casualties: police first, repair truck beyond it
    const stopAt = type === 'police' ? this.policeStop(inc) : inc.front + CREW_AHEAD;
    const at0 = net.place(seg, inc.front), q0 = at0.seg.path.at(at0.s), vw = this.tr.nearestView(q0.x, q0.y), head = net.chainStart(seg);
    // the crew starts out of sight behind the scene, which can be on an earlier section; all of this is measured as front/rear are
    const onRoad = (at: number) => net.place(seg, at);
    let s = Math.max(head + 120, inc.rear - 3300);
    for (let i = 0; i < 7; i++) {
      const at = onRoad(s), p = at.seg.path.at(at.s);
      if (s <= head + 130 || Math.hypot(p.x - vw.x, p.y - vw.y) > vw.r + 120) break;
      s = Math.max(head + 120, s - 450);
    }
    if (s > stopAt - 160) s = Math.max(head + 60, stopAt - 160);
    // the lane only has to last until the crew is past the casualties: step() then moves it across to park, so one that ends beyond them will do
    const lane = this.openLane(inc, Math.min(...net.span(seg, s - 8 * 70, inc.front).map((x) => x.seg.lanes)));
    for (let i = 0; i < 8; i++) {
      const at = onRoad(s);
      if (this.tr.laneFree(at.seg, at.s, lane, 32)) break;
      s = Math.max(head + 40, s - 70);
    }
    const start = onRoad(s);
    const v = this.tr.add(type, start.seg, start.s, lane, 300);
    v.incidentResponder = true;
    v.emergency = true; v.ignoreBlock = true; v.siren = true; v.vDes = 400; v.local = false; v.resp = inc;
    v.stopAt = stopAt - net.offset(seg, start.seg)!;
    if (type === 'police') { inc.police = v; this.responders?.crew(inc, v); } else inc.tow = v;
  }

  // ------------------------------------------------------------ a human officer at a scene (#71, src/dispatch.ts)

  /** when police sent by the world would reach `inc`, in seconds from now: the ship on its way, or a crew not yet brought in */
  policeEta(inc: Incident): number {
    const r = inc.police;
    if (inc.policeHere) return 0;
    if (r && !r.dead) {
      const off = this.net.offset(inc.seg, r.seg);
      if (off !== null) return Math.max(0, this.policeStop(inc) - (off + r.s)) / 400;
      const way = this.net.route(r.seg, r.s, [this.net.place(inc.seg, inc.rear - 120)]);
      return way ? way.cost / 1.3 : 60;
    }
    return Math.max(0, inc.policeAt - inc.t) + 10 + (inc.waitFor ? 20 : 0);
  }
  /** officer `key` takes the scene: police on their way are stood down and none is sent while it is held */
  hold(inc: Incident, key: string) {
    inc.officer = key;
    inc.waitFor = null; // it no longer waits for the crews next door
    const r = inc.police;
    if (!r || inc.policeHere) return;
    inc.police = null;
    this.held.delete(r);
    if (r.dead) return;
    r.stopAt = null; r.emergency = false; r.siren = false; r.resp = null; r.ignoreBlock = false; r.state = 'drive'; r.decideT = 0.5;
    if (this.responders?.released(inc, r)) return;
    r.dest = this.rng.pick(this.net.stations).id;
    this.tr.reroute(r);
  }
  /** the officer holding the scene stands at it: police are on scene, and the rescue truck is called at once */
  secure(inc: Incident) { if (inc.phase === 'wait') { inc.policeHere = true; this.callTow(inc); } }
  /** have the rescue truck sent now rather than when it was due; false when one is already on its way or the scene is past that */
  callTow(inc: Incident): boolean {
    if (inc.phase !== 'wait' || inc.tow) return false;
    inc.towAt = Math.min(inc.towAt, inc.t);
    return true;
  }
  /** the officer has given the scene back, or lost it: the world's police come as they would have, with no further wait */
  resume(inc: Incident) {
    if (!inc.officer) return;
    inc.officer = null;
    if (inc.phase !== 'wait') return;
    // an officer who had secured it has gone: it needs police again
    if (!inc.police) {
      inc.policeHere = false;
      inc.policeAt = Math.min(inc.policeAt, inc.t);
      if (!inc.waitFor) inc.police = this.responders?.alert(inc) ?? null;
    }
  }

  private release(inc: Incident) {
    for (const v of inc.cas) {
      if (v.dead) continue;
      v.hazard = false; v.smoke = false; v.crashAng = 0; v.goShoulder = false;
      if (v.isPlayer) { v.state = 'drive'; this.hooks.playerReleased(v, inc, inc.waited); }
      else { v.state = 'leave'; v.decideT = 0; v.vDes = Math.max(v.vDes, 230); }
    }
    for (const r of [inc.police, inc.tow]) {
      if (!r || r.dead) continue;
      r.stopAt = null; r.emergency = false; r.siren = false; r.resp = null;
      r.state = 'drive'; r.decideT = 0.5;
      // a roster unit goes back to its beat (#62); a crew brought in drives off to a station
      if (r === inc.police && this.responders?.released(inc, r)) continue;
      r.dest = this.rng.pick(this.net.stations).id;
      this.tr.reroute(r);
    }
    inc.phase = 'clear'; inc.clearT = 7;
  }

  private finish(inc: Incident) {
    for (const b of inc.blocks) { const i = b.seg.blocks.indexOf(b); if (i >= 0) b.seg.blocks.splice(i, 1); }
    for (const r of [inc.police, inc.tow]) if (r) r.ignoreBlock = false;
    inc.done = true;
  }

  // ------------------------------------------------------------ creating incidents
  private create(kind: 'breakdown' | 'accident', seg: Seg, cas: Veh[], withPlayer: boolean): Incident {
    const inc: Incident = {
      id: this.nextId++, kind, seg, cas, lanes: [], shoulder: false, phase: 'stopping', t: 0, stopT: 0, front: 0, rear: 0,
      policeAt: 0, towAt: 0, police: null, tow: null, policeHere: false, towHere: false,
      repairT: 0, repairDur: (kind === 'accident' ? this.rng.rand(12, 17) : this.rng.rand(9, 13)) * (withPlayer ? bumperRepairOf(this.bumperOf(cas.find((v) => v.isPlayer))) : 1), clearT: 0, withPlayer, blocks: [], done: false, waited: 0,
      waitFor: null, officer: null,
    };
    this.list.push(inc);
    return inc;
  }
  private crash(v: Veh) {
    v.state = 'crashed'; v.hazard = true; v.smoke = true; v.pend = null; v.sig = 0; v.goShoulder = false; v.latT = null;
    v.crashAng = (this.rng.next() < 0.5 ? -1 : 1) * this.rng.rand(0.12, 0.34);
    v.wantLayby = null;
  }

  /**
   * A pile-up staged across `lanes` of `seg` at `s` (#53): one wreck in each lane, as one accident, for tests and set
   * pieces. Null if the stretch is not clear of slip roads, signals and works, or a lane has a ship where the wreck
   * would go. The wrecks are explicit additions outside the traffic budget, like the crews.
   */
  pileUp(seg: Seg, s: number, lanes: number[]): Incident | null {
    if (seg.kind !== 'motorway' || !this.clearStretch(seg, s - 500, s + 500)) return null;
    const types = ['van', 'rig', 'taxi', 'mite', 'tanker', 'bus'] as const;
    if (lanes.some((l) => l < 0 || l >= seg.lanes)) return null;
    // the row of wrecks goes where every lane of it is clear, shifting a little either way from `s` if need be
    const shifts = Array.from({ length: 21 }, (_, i) => (i % 2 ? 1 : -1) * Math.ceil(i / 2) * 60);
    const at = shifts.map((d) => s + d).find((x) => x > 400 && x < seg.len - 400 && lanes.every((l) => this.tr.laneFree(seg, x, l, 90, 70, 70)));
    if (at === undefined) return null;
    const cas: Veh[] = [];
    for (const [i, lane] of lanes.entries()) {
      const v = this.tr.add(types[i % types.length], seg, at + (i % 2) * 30, lane, 0);
      v.age = 8; v.alpha = 1;
      cas.push(v);
    }
    const inc = this.create('accident', seg, cas, false);
    for (const c of cas) this.crash(c);
    return inc;
  }

  clearStretch(seg: Seg, a: number, b: number): boolean {
    // keep clear of slip roads; merging traffic needs the edge lane open for a while after a merge lane ends
    for (const z of seg.aux) if ((z.type === 'merge' ? z.s1 + 1200 : z.s1) > a && z.s0 < b) return false;
    for (const st of seg.stops) if (st.s > a && st.s < b) return false;
    // an incident at roadworks could shut the only lane left open
    for (const k of seg.blocksAhead(a, b - a + MERGE_ZONE)) if (k.warn && k.s1 + 300 > a && k.s0 - k.warn < b) return false;
    return true;
  }

  /** put a breakdown or crash on a driver's own road, a few km ahead, so it is actually met */
  private spawnAhead(p: Veh): boolean {
    const tr = this.tr, seg = p.seg;
    if (seg.kind !== 'motorway' || p.lane < 0 || p.lane >= seg.lanes || p.state === 'crashed') return false;
    if (this.list.some((i) => i.seg === seg && i.front > p.s - 600 && i.front < p.s + 6500)) return false;
    for (let tries = 0; tries < 8; tries++) {
      const s = p.s + this.rng.rand(2500, 5000);
      if (s > seg.len - 2500) return false;
      if (!this.clearStretch(seg, s - 500, s + 500)) continue;
      const lane = Math.floor(this.rng.rand(0, seg.lanes - (seg.drop && s > seg.len - 2600 ? seg.drop : 0)));
      const v = tr.spawnNPC(seg, s, false, lane, this.rng.pick(['mite', 'taxi', 'pod', 'van', 'rig', 'tanker', 'long', 'bus'] as const));
      if (!v) continue;
      v.age = 8;
      if (this.rng.next() < 0.45) {
        const o = tr.spawnNPC(seg, s + v.totLen + 22, false, lane, 'van');
        if (o) {
          o.age = 8;
          const inc = this.create('accident', seg, [v, o], false);
          for (const c of inc.cas) this.crash(c);
          return true;
        }
      }
      const inc = this.create('breakdown', seg, [v], false);
      v.state = 'broken'; v.hazard = true; v.stopT = 7;
      v.goShoulder = this.rng.next() < 0.6 && this.clearStretch(seg, s - 450, s + 1800);
      inc.shoulder = v.goShoulder;
      return true;
    }
    return false;
  }

  private trySpawn() {
    const tr = this.tr, p = this.nextDriver();
    if (!p) return;
    if (this.list.filter((i) => !i.withPlayer && !i.done).length >= INC_CFG.maxActive) return;
    if (this.rng.next() < 0.7 && this.spawnAhead(p)) return;
    const cands: Veh[] = [];
    for (const v of tr.vs) {
      if (v.isPlayer || v.dead || v.state !== 'drive' || v.emergency || v.type === 'police' || v.type === 'tow') continue;
      const seg = v.seg;
      if (seg.kind !== 'motorway' || v.lane < 0 || v.lane >= seg.lanes || v.age < 6) continue;
      if (v.s < 2500 || v.s > seg.len - 2500) continue;
      const d = Math.hypot(v.x - p.x, v.y - p.y);
      if (d < 1700 || d > 7500) continue;
      if (this.list.some((i) => i.seg === seg && Math.abs(i.front - v.s) < 2500)) continue;
      if (!this.clearStretch(seg, v.s - 450, v.s + 300)) continue;
      cands.push(v);
    }
    if (!cands.length) return;
    const ahead = cands.filter((v) => v.seg === p.seg && v.s > p.s + 1700 && v.s < p.s + 7000);
    const v = this.rng.pick(ahead.length && this.rng.next() < 0.75 ? ahead : cands);
    const seg = v.seg;
    // an accident needs a neighbour to crash into
    let partner: Veh | null = null;
    for (const o of seg.veh) {
      if (o === v || o.dead || o.state !== 'drive' || o.emergency || o.isPlayer) continue;
      const rearEnd = o.lane === v.lane && o.s > v.s && o.s - o.totLen - v.s < 170;
      const side = Math.abs(o.lane - v.lane) === 1 && Math.abs(o.s - v.s) < 30;
      if (rearEnd || side) { partner = o; break; }
    }
    if (partner && this.rng.next() < 0.5) {
      const inc = this.create('accident', seg, [v, partner], false);
      for (const c of inc.cas) this.crash(c);
    } else {
      const inc = this.create('breakdown', seg, [v], false);
      v.state = 'broken'; v.hazard = true; v.stopT = 7;
      v.goShoulder = this.rng.next() < 0.6 && this.clearStretch(seg, v.s - 450, v.s + 1800);
      inc.shoulder = v.goShoulder;
    }
  }

  /** a patrol car picks on a speeding ship near the player and pulls it over onto the hard shoulder */
  private tryTrafficStop() {
    const tr = this.tr;
    const cops = tr.vs.filter((v) => v.type === 'police' && !v.emergency && !v.resp && v.state === 'drive' && !v.isPlayer && v.seg.kind === 'motorway' && v.lane >= 0 && v.lane < v.seg.lanes && v.age > 6);
    for (let i = cops.length - 1; i > 0; i--) { const j = Math.floor(this.rng.next() * (i + 1)); [cops[i], cops[j]] = [cops[j], cops[i]]; }
    for (const cop of cops) {
      const vw = tr.nearestView(cop.x, cop.y);
      if (Math.hypot(cop.x - vw.x, cop.y - vw.y) > vw.r + 4200) continue;
      const seg = cop.seg;
      if (cop.s < 1500 || cop.s > seg.len - 2800) continue;
      const lim = SPEEDS[seg.limitAt(cop.s)];
      let off: Veh | null = null;
      for (const o of seg.veh) {
        // (not a ship an officer is stopping or has engaged, #66)
        if (o.isPlayer || o.dead || o.state !== 'drive' || o.emergency || o.type === 'police' || o.type === 'tow' || o.durable === 'case') continue;
        if (o.s > cop.s + 40 && o.s - cop.s < 1100 && o.lane >= 0 && o.lane < seg.lanes && o.v > lim * 1.02) { off = o; break; }
      }
      if (!off) continue;
      if (!this.clearStretch(seg, cop.s - 150, off.s + 1600)) continue;
      off.state = 'stopped'; off.goShoulder = true; off.stopT = this.rng.rand(9, 14); off.pend = null; off.giveUp = 0; off.partner = cop; cop.partner = off;
      cop.state = 'stopped'; cop.goShoulder = true; cop.stopT = off.stopT + 2; cop.siren = true; cop.pend = null; cop.giveUp = 0;
      return;
    }
  }

  // ------------------------------------------------------------ collisions with the player
  collision(a: Veh, b: Veh, rv: number) {
    const p = a.isPlayer ? a : b, o = a.isPlayer ? b : a;
    const seg = p.seg;
    const still = o.state === 'broken' || o.state === 'crashed' || o.state === 'stopped' || (o.stopAt !== null && o.v < 3);
    // a sustained scrape against something while a crew is already on its way must not spawn a second incident
    if (this.playerIncident(p)) return;
    const bumper = this.bumperOf(p), lim = bumperCrashAtOf(bumper);
    // the casualty of a breakdown or accident that is still being dealt with: any impact with it is a crash
    const orig = this.list.find((i) => !i.done && i.phase !== 'clear' && i.cas.includes(o)) ?? null;
    const wreck = !!orig && (o.state === 'broken' || o.state === 'crashed');
    const major = wreck || rv >= lim || (still && rv >= lim - 22);
    const wouldMajor = rv >= 62 || (still && rv >= 40);
    const atFault = this.tr.clock - p.lastLC < 2.4 || (p.s <= o.s + 4 && p.v > o.v + 5 && Math.abs(p.lat - o.lat) < LW * 0.9) || still;
    const canInc = seg.kind === 'motorway' && p.lane >= 0 && p.lane < seg.lanes && o.lane >= 0 && o.lane < seg.lanes;
    if (major && canInc) {
      const free = o.state === 'drive' || o.state === 'leave';
      const cas = free ? [p, o] : [p];
      const inc = this.create('accident', seg, cas, true);
      for (const c of cas) this.crash(c);
      if (wreck && orig) {
        // police priority: a crew already attending the original scene finishes there first; otherwise the player comes first
        if (orig.police) inc.waitFor = orig;
        else orig.waitFor = inc;
      }
      p.bumpCool = 8;
      const fee = atFault ? Math.round((140 + this.rng.next() * 80) * bumperFeeOf(bumper) / 5) * 5 : 0;
      this.hooks.playerCrashed(p, inc, atFault, o, fee);
      // the other ship is another driver's rig: it is a casualty of the same scene, at fault when this one was not
      if (o.isPlayer && cas.includes(o)) {
        o.bumpCool = 8;
        const oFee = atFault ? 0 : Math.round((140 + this.rng.next() * 80) * bumperFeeOf(this.bumperOf(o)) / 5) * 5;
        this.hooks.playerCrashed(o, inc, !atFault, p, oFee);
      }
      return;
    }
    // minor bump: nudge apart, keep driving
    const same = Math.abs(p.lat - o.lat) < LW * 0.6;
    if (same) { const rearV = p.s < o.s ? p : o, frontV = rearV === p ? o : p; rearV.s = frontV.s - frontV.totLen - 1.5; rearV.v = Math.min(rearV.v, frontV.v); }
    else p.lat += Math.sign(p.lat - o.lat || 1) * 5;
    p.v *= 0.8;
    const fee = atFault ? Math.round((25 + this.rng.next() * 40) * bumperFeeOf(bumper) / 5) * 5 : 0;
    p.bumpCool = 5;
    this.hooks.bump(p, fee, atFault, o, wouldMajor);
  }

  // ------------------------------------------------------------ the player runs dry
  /** a driver's own active incident (crash or breakdown), if any; any driver's when no rig is given */
  playerIncident(rig?: Veh): Incident | null {
    return this.list.find((i) => i.withPlayer && !i.done && (!rig || i.cas.includes(rig))) ?? null;
  }
  /**
   * Strand the player with an empty tank: a breakdown incident that reuses the crash flow (stop, police, rescue truck,
   * release). Returns null without creating anything when the player is already in an incident or is not on a
   * motorway running lane, so a fuel-depletion event can never dispatch a second crew.
   */
  playerBreakdown(p: Veh = this.tr.player): Incident | null {
    const seg = p.seg;
    if (p.state === 'crashed' || this.playerIncident(p)) return null;
    if (seg.kind !== 'motorway' || p.lane < 0 || p.lane >= seg.lanes) return null;
    const inc = this.create('breakdown', seg, [p], true);
    // the crashed state is what locks the controls and brings the rig to a halt; no smoke or crash angle for a dry tank
    p.state = 'crashed'; p.hazard = true; p.smoke = false; p.crashAng = 0; p.pend = null; p.sig = 0; p.goShoulder = false; p.latT = null; p.wantLayby = null;
    p.bumpCool = 8;
    return inc;
  }

  // ------------------------------------------------------------ queries for the player's guidance
  hazardAhead(seg: Seg, s: number): { d: number; lanes: number[]; inc: Incident | Site } | null {
    let best: { d: number; lanes: number[]; inc: Incident | Site } | null = null;
    for (const b of seg.blocksAhead(s, 2400)) {
      if (b.s1 < s - 20) continue;
      const d = Math.max(0, b.s0 - s);
      if (d > 2400) continue;
      if (!best || d < best.d) best = { d, lanes: (b.inc as Incident | Site).lanes, inc: b.inc as Incident | Site };
    }
    return best;
  }
  laneBlockedAhead(seg: Seg, lane: number, s: number, range: number): { d: number; inc: Incident | Site } | null {
    for (const b of seg.blocksAhead(s, range)) if (b.lane === lane && b.s1 > s - 20 && b.s0 - s < range) return { d: Math.max(0, b.s0 - s), inc: b.inc as Incident | Site };
    return null;
  }
  inSlowZone(seg: Seg, s: number): boolean {
    for (const b of seg.blocksAhead(s, 160)) if (s > b.s0 - 160 && s < b.s1 + 80) return true;
    return false;
  }
  status(inc: Incident): string {
    const dry = inc.kind === 'breakdown';
    if (inc.phase === 'stopping') return dry ? 'Out of fuel! Coasting to a stop…' : 'Crash! Everything has stopped…';
    if (inc.phase === 'wait') {
      if (inc.waitFor) return inc.waitFor.kind === 'accident' ? 'Police are finishing at the crash ahead — you are next' : 'Police are finishing with the breakdown ahead — you are next';
      if (!inc.policeHere) return `Waiting for police — they are on their way`;
      return dry ? 'Police are on the scene — rescue truck on its way' : 'Police are on the scene — repair truck on its way';
    }
    if (inc.phase === 'repair') return dry ? `Rescue truck refuelling you — about ${Math.max(1, Math.ceil(inc.repairT))}s to go` : `Repair crew at work — about ${Math.max(1, Math.ceil(inc.repairT))}s to go`;
    return 'All clear — pulling out…';
  }

  // ------------------------------------------------------------ drawing the scene
  /** the lane below n nearest the closed ones that is itself open */
  openLane(inc: Incident, n = inc.seg.lanes): number {
    const l0 = inc.lanes[0];
    let best = -1, bd = 99;
    for (let l = 0; l < n; l++) if (!inc.lanes.includes(l) && Math.abs(l - l0) < bd) { bd = Math.abs(l - l0); best = l; }
    return best < 0 ? l0 : best;
  }

  /**
   * decks holds the plain incident layer of each road deck and glows its pooled images for the lamps, halos, sparks and
   * smoke; a scene is drawn on the deck of its own road, so it shows on a flyover and stays hidden under one
   */
  draw(decks: Phaser.GameObjects.Graphics[], glows: GlowLayer[], time: number, cx: number, cy: number, r: number) {
    for (const g of decks) g.clear();
    const rect = (g: Phaser.GameObjects.Graphics, x: number, y: number, h: number, len: number, wid: number, col: number, a = 1) => {
      const c = Math.cos(h), s = Math.sin(h), nx = -s, ny = c;
      g.fillStyle(col, a);
      g.fillPoints([
        { x: x - c * len / 2 - nx * wid / 2, y: y - s * len / 2 - ny * wid / 2 },
        { x: x + c * len / 2 - nx * wid / 2, y: y + s * len / 2 - ny * wid / 2 },
        { x: x + c * len / 2 + nx * wid / 2, y: y + s * len / 2 + ny * wid / 2 },
        { x: x - c * len / 2 + nx * wid / 2, y: y - s * len / 2 + ny * wid / 2 },
      ], true);
    };
    // a scene can run over a join, where the section (and so the offset of a lane) changes
    const onRoad = (seg: Seg, s: number, lane: number, lat = 0) => {
      const q = this.net.place(seg, s);
      return q.seg.path.at(q.s, q.seg.laneLat(Math.min(lane, q.seg.lanes - 1)) + lat);
    };
    for (const inc of this.list) {
      const seg = inc.seg, g = decks[seg.level], fx = glows[seg.level];
      if (inc.phase === 'stopping') {
        for (const v of inc.cas) if (v.smoke) this.smoke(fx, v, time);
        continue;
      }
      const mid = onRoad(seg, (inc.rear + inc.front) / 2, inc.lanes[0]);
      if (Math.hypot(mid.x - cx, mid.y - cy) > r + 700) continue;
      const open = this.openLane(inc);
      const l0 = inc.lanes[0];
      const dir = Math.sign(seg.laneLat(open) - seg.laneLat(l0)) || 1;
      // cones along the closed lane(s)
      for (const b of inc.blocks) {
        const end = Math.min(b.s1, inc.rear - this.net.offset(seg, b.seg)! - 70);
        for (let s = b.s0 + 24; s < end; s += 50) {
          const q = b.seg.path.at(s, b.seg.laneLat(b.lane));
          g.fillStyle(0x000000, 0.3); g.fillCircle(q.x + 2, q.y + 3, 6);
          g.fillStyle(0xff7a1a, 1); g.fillCircle(q.x, q.y, 6);
          g.fillStyle(0xffffff, 1); g.fillCircle(q.x, q.y, 3.6);
          g.fillStyle(0xff7a1a, 1); g.fillCircle(q.x, q.y, 1.8);
        }
      }
      // flashing arrow board at the start of the closure
      const first = inc.blocks[0];
      const bp = onRoad(first.seg, first.s0 - 14, l0);
      rect(g, bp.x + 2, bp.y + 3, bp.h, 16, 46, 0x000000, 0.3);
      rect(g, bp.x, bp.y, bp.h, 16, 46, 0x22262f, 1);
      const act = Math.floor(time * 4) % 4;
      for (let i = 0; i < 3; i++) {
        const q = onRoad(first.seg, first.s0 - 14, l0, dir * (i - 1) * 13);
        const on = i === act || (i === 0 && act === 3);
        g.fillStyle(on ? 0xffc02a : 0x5a4a1a, 1); g.fillCircle(q.x, q.y, 4.6);
        if (on) fx.soft(q.x, q.y, 14, 0xffb020, 0.5);
      }
      // officer waving traffic past
      if (inc.policeHere && inc.phase !== 'clear') {
        const o = onRoad(seg, inc.front + 12, l0, dir * 9);
        const lat = { x: -Math.sin(o.h) * dir, y: Math.cos(o.h) * dir };
        const al = { x: Math.cos(o.h), y: Math.sin(o.h) };
        const sw = Math.sin(time * 5);
        const tx = o.x + lat.x * 17 + al.x * sw * 10, ty = o.y + lat.y * 17 + al.y * sw * 10;
        g.fillStyle(0x000000, 0.3); g.fillCircle(o.x + 2, o.y + 3, 8);
        g.fillStyle(0xffd23c, 1); g.fillCircle(o.x, o.y, 8);
        g.fillStyle(0x1c2a52, 1); g.fillCircle(o.x - al.x * 2, o.y - al.y * 2, 3.6);
        g.fillStyle(0xf2c9a0, 1); g.fillCircle(o.x, o.y, 3.6);
        g.lineStyle(3.5, 0xffd23c, 1); g.lineBetween(o.x, o.y, tx, ty);
        g.fillStyle(0xff3b30, 1); g.fillCircle(tx, ty, 3.6);
        fx.soft(tx, ty, 12, 0xff3b30, 0.6);
      }
      // repair crew welding next to the casualty
      if (inc.phase === 'repair' && inc.towHere) {
        const v = inc.cas.find((c) => !c.dead);
        if (v) {
          const q = onRoad(v.seg, v.s + 4, l0, -dir * 14);
          g.fillStyle(0xffb020, 1); g.fillCircle(q.x, q.y, 4.5); g.fillStyle(0xf2c9a0, 1); g.fillCircle(q.x, q.y, 2.3);
          for (let k = 0; k < 4; k++) fx.dot(q.x + drawRand(-9, 9), q.y + drawRand(-9, 9), drawRand(0.8, 2.2), 0xbff4ff, 0.8);
          fx.soft(q.x, q.y, 9, 0x7fdcff, 0.35 + 0.2 * Math.sin(time * 30));
        }
      }
      for (const v of inc.cas) if (v.smoke) this.smoke(fx, v, time);
    }
  }
  private smoke(fx: GlowLayer, v: Veh, time: number) {
    for (let k = 0; k < 4; k++) {
      const ph = (time * 0.7 + k / 4 + v.id * 0.37) % 1;
      fx.soft(v.x + Math.sin(v.id + k * 2) * 6 + ph * 10, v.y + Math.cos(v.id * 1.3 + k) * 5 - ph * 12, 4 + ph * 10, 0xdde6f5, (1 - ph) * 0.16);
    }
    if (Math.random() < 0.15) fx.dot(v.x + drawRand(-6, 6), v.y + drawRand(-6, 6), drawRand(1, 2.2), 0xffd27a, 0.7);
  }
}
