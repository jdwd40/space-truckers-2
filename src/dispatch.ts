/**
 * Dispatch (#71): work for a patrol on a quiet, legal road. Each call is a view of something the world already has, an
 * incident (src/incidents.ts) or a queue at a roadworks site (src/roadworks.ts), and never a second scene: one
 * incident, one call, and a finished one is not opened again.
 *
 * Nobody has to answer. Left alone, an incident is attended by the patrol roster or a crew exactly as before, and a
 * queue clears when it clears. An officer who accepts a call takes the scene only when that costs the waiting driver
 * nothing: the world's police are stood down only if the officer can be there about as soon, and they come back the
 * moment the officer hands the call back, is late, does nothing at the scene, leaves it, or disconnects.
 *
 * Tuning (`DISPATCH`):
 * - `near`: how far behind a wreck or stranded ship the patrol car may stand to secure it or arrange recovery;
 * - `secureS`: how long it must stand there, lights on, to secure a collision;
 * - `arrive`: this close to the scene is having arrived;
 * - `slackS`: the world's police are stood down only for an officer who can arrive within this of when they would;
 * - `lateMul`, `lateAddS`: the time to arrive is the route time times `lateMul` plus `lateAddS`;
 * - `idleS`: an officer at the scene who has not acted for this long loses the call;
 * - `awayS`: an officer who has acted and then stays away from the scene this long loses it;
 * - `queueShips`, `queueV`, `queueBack`, `queueS`: a queue is this many ships slower than `queueV` within `queueBack`
 *   behind a closure, for `queueS`;
 * - `clearShips`, `clearS`: it is cleared when fewer than this many are slow for `clearS`;
 * - `manageBack`, `manageV`, `manageS`: managing a queue is standing or crawling (under `manageV`) with lights on
 *   within `manageBack` behind the closure, for at least `manageS` in all;
 * - `warn`: while a queue is managed, approaching ships leave the closed lane from this far back;
 * - `againS`: no new queue call for a closure this soon after its last one ended;
 * - `scanMs`: how often queues are counted;
 * - `servicesKept`: finished services kept (for duty pay, #72).
 */
import type { Incident, Incidents } from './incidents';
import type { WorldSystem } from './multiplayer/lifecycle';
import type { Network, Seg } from './network';
import type { Site } from './roadworks';
import { CALL_PRIORITY, type CallMine, type CallResponder, type CallType, type CallView, type DispatchRec, type ServiceRec } from './sim/dispatch';
import type { Traffic, Veh } from './traffic';

export const DISPATCH = {
  near: 250, secureS: 6, arrive: 600,
  slackS: 60, lateMul: 1.5, lateAddS: 30,
  idleS: 45, awayS: 10,
  queueShips: 4, queueV: 120, queueBack: 1500, queueS: 12,
  clearShips: 2, clearS: 20,
  manageBack: 3500, manageV: 10, manageS: 30,
  warn: 3500,
  againS: 300,
  scanMs: 500,
  servicesKept: 200,
};
/** how much quicker than the posted limit a patrol car answering a call is taken to drive, as the roster's units do */
const HASTE = 1.3;

export interface DispatchOfficer {
  key: string; name: string; veh: Veh; road: boolean; connected: boolean;
  /** how many times faster their vehicle does the timed work at a scene (#73); 1 when absent */
  pace?: number;
}
export interface DispatchWorld {
  net: Network; traffic: Traffic; inc: Incidents; works: { sites: Site[] };
  /** officers on duty who still hold a place in the world; `connected` is false for one away within the grace period */
  officers(): DispatchOfficer[];
  /** the roster unit driving `v`, by its id; null for a crew brought in */
  unitOf(v: Veh): string | null;
  /** the account key of the human driver of `v`; null for an AI ship */
  driverOf(v: Veh): string | null;
  /** a finished call an officer is credited with: told once to each of its officers */
  served(key: string, s: ServiceRec): void;
  /** a line for one officer: why they are no longer on a call */
  tell(key: string, msg: string): void;
}

interface Member {
  key: string;
  /** by when they must arrive */
  dueMs: number;
  /**
   * By when one the world's police were stood down for must have acted: `slackS` after those police would have been
   * there, so a driver waits no longer for an officer who dawdles than that. No limit for one who only joined.
   */
  actByMs: number;
  arrivedMs: number | null;
  /** how long they have stood in place (a collision), or managed (a queue), a heavy response vehicle's time counting double (#73) */
  workMs: number;
  /** their action is done: the scene is secured, recovery arranged */
  acted: boolean;
  /** how long, having acted, they have been away from the scene */
  awayMs: number;
}
interface Call {
  id: number; type: CallType; key: string;
  inc: Incident | null; site: Site | null;
  openedMs: number;
  members: Member[];
  /** the officer the world's police are stood down for */
  lead: string | null;
  /** they have been stood down once for this call: a later accept only joins, so handing back and accepting again cannot keep help away */
  stoodDown: boolean;
  /** a queue: how long it has been short enough to count as cleared */
  clearMs: number;
}

export interface DispatchCheckpoint { v: number; next: number; services: ServiceRec[] }
export const DISPATCH_VERSION = 1;

export class Dispatch implements WorldSystem {
  readonly name = 'dispatch';
  private calls: Call[] = [];
  private next = 1;
  /** what has had its call: an incident never gets a second one */
  private seen = new WeakSet<Incident>();
  /** per roadworks site: how long its queue has stood, and when its last call ended */
  /** per site: how long its queue has stood, when its last call ended, and whether somebody other than the works made it */
  private queues = new Map<Site, { ms: number; endedMs: number; caused: boolean }>();
  private scanT = 0;
  services: ServiceRec[] = [];
  /** counts for the report and the tests */
  /** queue calls opened, of `stats.opened` */
  queueCalls = 0;
  stats = { opened: 0, accepted: 0, led: 0, joined: 0, handedBack: 0, lost: 0, served: 0, aiFinished: 0 };

  constructor(private readonly world: DispatchWorld, private readonly nowMs: () => number) {}

  // ---------- what an officer does ----------

  /** officer `key` accepts call `id`: null when they are on it, otherwise why not */
  accept(key: string, id: number): string | null {
    const o = this.officer(key);
    if (!o || !o.road) return 'the patrol car is not on the road';
    if (this.callOf(key)) return 'you already have a call';
    const c = this.calls.find((x) => x.id === id);
    if (!c) return 'that call is finished';
    const inc = c.inc, net = this.world.net;
    if (inc) {
      if (inc.cas.includes(o.veh)) return 'you are part of this incident';
      if (inc.phase !== 'wait') return 'that scene is already being cleared';
      if (inc.policeHere && !c.lead) return 'a unit is already on scene';
    }
    const goal = inc ? net.place(inc.seg, inc.rear - 120) : net.place(c.site!.seg, c.site!.s0 - 600);
    const way = net.route(o.veh.seg, o.veh.s, [goal]);
    if (!way) return 'there is no way to that call from here';
    const eta = way.cost / HASTE, now = this.nowMs();
    const m: Member = { key, dueMs: now + (eta * DISPATCH.lateMul + DISPATCH.lateAddS) * 1000, actByMs: Infinity, arrivedMs: null, workMs: 0, acted: false, awayMs: 0 };
    c.members.push(m);
    this.stats.accepted++;
    // the scene is the officer's only if that keeps nobody waiting: they can have done their part within `slackS` of
    // when the world's police would be there, they are held to that, and it happens once a call
    const police = inc ? this.world.inc.policeEta(inc) : 0;
    if (inc && !c.lead && !c.stoodDown && eta + (c.type === 'collision' ? DISPATCH.secureS / (o.pace ?? 1) : 0) <= police + DISPATCH.slackS) {
      m.actByMs = now + (police + DISPATCH.slackS) * 1000;
      m.dueMs = Math.min(m.dueMs, m.actByMs);
      this.take(c, key);
    } else if (inc) this.stats.joined++;
    return null;
  }

  /** officer `key` gives their call back: null when done, otherwise why not */
  handBack(key: string): string | null {
    const c = this.callOf(key);
    if (!c) return 'you have no call';
    this.stats.handedBack++;
    this.drop(c, key, null);
    return null;
  }

  /** officer `key` arranges recovery for the stranded ship of their call: null when done, otherwise why not */
  assist(key: string): string | null {
    const c = this.callOf(key), o = this.officer(key);
    if (!c || !o) return 'you have no call';
    if (c.type !== 'stranded' || !c.inc) return c.type === 'collision' ? 'stand behind the wreck with your lights on to secure it' : 'stand behind the queue with your lights on';
    const m = c.members.find((x) => x.key === key)!, inc = c.inc;
    if (m.acted) return 'recovery is already arranged';
    const bad = this.placed(inc, o);
    if (bad) return bad;
    if (inc.phase !== 'wait' || (inc.policeHere && c.lead !== key)) return 'a unit is already dealing with it';
    if (c.lead !== key) this.take(c, key);
    this.world.inc.secure(inc);
    m.acted = true;
    return null;
  }

  // ---------- every tick ----------

  step(ms: number): void {
    const now = this.nowMs(), inc = this.world.inc;
    for (const i of inc.list) {
      if (i.done || i.phase === 'stopping' || i.phase === 'clear' || this.seen.has(i)) continue;
      this.seen.add(i);
      this.open(i.kind === 'accident' ? 'collision' : 'stranded', `inc:${i.id}`, i, null);
    }
    this.scanT -= ms;
    if (this.scanT <= 0) { this.scan(DISPATCH.scanMs - this.scanT); this.scanT = DISPATCH.scanMs; }
    const officers = this.world.officers();
    for (const c of [...this.calls]) {
      if (c.inc) {
        const i = c.inc;
        if (i.done || i.phase === 'clear' || !inc.list.includes(i)) { this.finish(c, i.done || i.phase === 'clear'); continue; }
        // the world's police reached it before any officer acted: it is theirs
        if (i.policeHere && !c.lead) for (const m of [...c.members]) if (!m.acted) this.drop(c, m.key, 'A patrol unit got to your call first');
      }
      let managed = false;
      for (const m of [...c.members]) {
        const o = officers.find((x) => x.key === m.key);
        // gone off duty, or disconnected: the call does not wait for them
        if (!o || !o.connected) { this.drop(c, m.key, null); continue; }
        if (c.inc) this.attend(c, c.inc, m, o, now, ms); else if (this.manage(c, m, o, now, ms)) managed = true;
      }
      if (c.site) this.wave(c.site, managed);
    }
  }

  /** with nobody on the road there are no incidents and no officers: every call is over */
  quietStep(): void { this.wake(); }
  wake(): void {
    for (const c of [...this.calls]) if (!c.inc || !this.world.inc.list.includes(c.inc)) this.finish(c, false);
    for (const q of this.queues.values()) q.ms = 0;
  }

  /** an officer at, or on the way to, a collision or a stranded ship */
  private attend(c: Call, inc: Incident, m: Member, o: DispatchOfficer, now: number, ms: number): void {
    const at = this.scenePoint(inc), here = o.road && Math.hypot(o.veh.x - at.x, o.veh.y - at.y) < DISPATCH.arrive;
    if (here && m.arrivedMs === null) m.arrivedMs = now;
    if (m.acted) {
      // done their part: they see it through, or it goes back. While they hold it the scene has its police, whatever
      // becomes of a backup unit that was there too
      if (here && c.lead === m.key && inc.phase === 'wait' && !inc.policeHere) this.world.inc.secure(inc);
      m.awayMs = here ? 0 : m.awayMs + ms;
      if (m.awayMs > DISPATCH.awayS * 1000) this.drop(c, m.key, 'You left the scene: the call has gone to the patrol units');
      return;
    }
    if (m.arrivedMs === null) { if (now > m.dueMs) this.drop(c, m.key, 'You did not reach your call in time: it has gone to the patrol units'); return; }
    if (now - m.arrivedMs > DISPATCH.idleS * 1000 || now > m.actByMs) { this.drop(c, m.key, 'Nothing was done at the scene: the call has gone to the patrol units'); return; }
    if (c.type !== 'collision') return; // a stranded ship waits for `assist`
    m.workMs = this.placed(inc, o) ? 0 : m.workMs + ms * (o.pace ?? 1);
    if (m.workMs < DISPATCH.secureS * 1000 || inc.phase !== 'wait') return;
    if (c.lead !== m.key) {
      if (inc.policeHere) return; // (dropped next tick: a unit got there first)
      this.take(c, m.key);
    }
    this.world.inc.secure(inc);
    m.acted = true;
  }

  /** an officer at, or on the way to, a queue: true while they are managing it */
  private manage(c: Call, m: Member, o: DispatchOfficer, now: number, ms: number): boolean {
    const site = c.site!, v = o.veh;
    const off = this.world.net.offset(site.seg, v.seg), s = off === null ? null : off + v.s;
    const here = o.road && s !== null && s > site.s0 - DISPATCH.manageBack && s < site.s0 && v.beacons && v.v < DISPATCH.manageV;
    if (here) { m.arrivedMs ??= now; m.workMs += ms * (o.pace ?? 1); m.acted = true; m.awayMs = 0; }
    else if (m.arrivedMs === null) { if (now > m.dueMs) this.drop(c, m.key, 'You did not reach your call in time'); }
    else {
      // like the other calls, a queue is seen through: one who drives off before it clears is off the call
      m.awayMs += ms;
      if (m.awayMs > DISPATCH.awayS * 1000) this.drop(c, m.key, 'You left the queue: the call is open again');
    }
    return here;
  }
  /** while a queue is managed, ships leave its closed lanes earlier and one stopped at the cones is let across at once */
  private wave(site: Site, on: boolean): void {
    for (const b of site.seg.blocks) if (b.inc === site) { b.wave = on; b.warn = on ? DISPATCH.warn : this.plainWarn(site); }
  }
  /** the approach warning a site's closures were given when it was laid out */
  private plainWarns = new Map<Site, number | undefined>();
  private plainWarn(site: Site): number | undefined { return this.plainWarns.get(site); }

  /** count the queue at every roadworks site: open a call for a standing one, and time the clearing of an open one */
  private scan(ms: number): void {
    const now = this.nowMs();
    for (const site of this.world.works.sites) {
      if (!this.plainWarns.has(site)) this.plainWarns.set(site, site.seg.blocks.find((b) => b.inc === site)?.warn);
      const q = this.queues.get(site) ?? { ms: 0, endedMs: -Infinity, caused: false };
      this.queues.set(site, q);
      const slow = this.slowAt(site), c = this.calls.find((x) => x.site === site);
      if (c) {
        c.clearMs = slow < DISPATCH.clearShips ? c.clearMs + ms : 0;
        if (c.clearMs >= DISPATCH.clearS * 1000) this.finish(c, true);
        continue;
      }
      // a queue somebody made is no call: a patrol car slow in a running lane, or a scene with its own call. It stays
      // theirs after they have moved off, until it has cleared: nobody makes a queue, pulls over and is called to it
      if (this.caused(site)) q.caused = true;
      else if (slow < DISPATCH.clearShips) q.caused = false;
      q.ms = slow >= DISPATCH.queueShips && !q.caused ? q.ms + ms : 0;
      if (q.ms >= DISPATCH.queueS * 1000 && now - q.endedMs >= DISPATCH.againS * 1000) { q.ms = 0; this.queueCalls++; this.open('traffic', `site:${this.world.works.sites.indexOf(site)}`, null, site); }
    }
  }
  /** whether what holds traffic up at `site` is not the works: an officer's car as slow as a queue in a running lane there, or an incident's cordon */
  caused(site: Site): boolean {
    const net = this.world.net, a = site.s0 - DISPATCH.queueBack - 500, b = site.s1;
    for (const o of this.world.officers()) {
      const v = o.veh, off = net.offset(site.seg, v.seg), s = off === null ? null : off + v.s;
      if (o.road && s !== null && s > a && s < b && v.lane >= 0 && v.lane < v.seg.lanes && v.v < DISPATCH.queueV) return true;
    }
    for (const { seg, off } of net.span(site.seg, a, b)) if (seg.blocks.some((k) => k.inc !== site && off + k.s1 > a && off + k.s0 < b)) return true;
    return false;
  }
  /** ships crawling in the running lanes behind a closure */
  private slowAt(site: Site): number {
    let n = 0;
    for (const { seg, off } of this.world.net.span(site.seg, site.s0 - DISPATCH.queueBack, site.s0)) {
      for (const v of seg.veh) {
        const s = off + v.s;
        if (!v.dead && !v.isPlayer && v.lane >= 0 && v.lane < seg.lanes && v.v < DISPATCH.queueV && s > site.s0 - DISPATCH.queueBack && s < site.s0 && v.state === 'drive') n++;
      }
    }
    return n;
  }

  // ---------- opening, taking, giving back, finishing ----------

  private open(type: CallType, key: string, inc: Incident | null, site: Site | null): void {
    this.calls.push({ id: this.next++, type, key, inc, site, openedMs: this.nowMs(), members: [], lead: null, stoodDown: false, clearMs: 0 });
    this.stats.opened++;
  }

  /** the scene is officer `key`'s: the world's police are stood down */
  private take(c: Call, key: string): void {
    c.lead = key; c.stoodDown = true;
    this.world.inc.hold(c.inc!, key);
    this.stats.led++;
  }

  /** take officer `key` off `c`; if the scene was theirs the world's police come at once */
  private drop(c: Call, key: string, why: string | null): void {
    c.members = c.members.filter((m) => m.key !== key);
    if (why) { this.world.tell(key, why); this.stats.lost++; }
    if (c.lead !== key) return;
    // another officer who has acted and is still on the call keeps the scene; otherwise it goes back
    const heir = c.members.find((m) => m.acted);
    if (heir && c.inc) { c.lead = heir.key; c.inc.officer = heir.key; return; }
    c.lead = null;
    if (c.inc) this.world.inc.resume(c.inc);
  }

  /** `c` is over. `resolved`: the incident was cleared or the queue went, rather than the world going quiet */
  private finish(c: Call, resolved: boolean): void {
    this.calls = this.calls.filter((x) => x !== c);
    if (c.inc?.officer) c.inc.officer = null;
    if (c.site) { this.wave(c.site, false); const q = this.queues.get(c.site); if (q) { q.ms = 0; q.endedMs = this.nowMs(); } }
    if (!resolved) return;
    const officers = this.world.officers();
    // credit: those whose action counted and who saw it through; never one who was part of the incident (#71)
    const by = c.members.filter((m) => {
      const o = officers.find((x) => x.key === m.key);
      if (!o || !m.acted || c.inc?.cas.includes(o.veh)) return false;
      return c.inc ? true : m.workMs >= DISPATCH.manageS * 1000;
    }).map((m) => m.key);
    if (!by.length) { this.stats.aiFinished++; return; }
    const now = this.nowMs();
    const drivers = (c.inc?.cas ?? []).map((v) => (v.isPlayer ? this.world.driverOf(v) : null)).filter((k): k is string => !!k);
    const s: ServiceRec = { id: c.id, type: c.type, officers: by, drivers, atMs: now, tookS: Math.round((now - c.openedMs) / 1000) };
    this.services = [s, ...this.services].slice(0, DISPATCH.servicesKept);
    this.stats.served++;
    for (const k of by) this.world.served(k, s);
  }

  // ---------- where things are ----------

  private officer(key: string): DispatchOfficer | null { return this.world.officers().find((o) => o.key === key && o.connected) ?? null; }
  private callOf(key: string): Call | null { return this.calls.find((c) => c.members.some((m) => m.key === key)) ?? null; }

  /** the point a call is shown at: the tail of the casualties, or the start of the closure */
  private scenePoint(inc: Incident): { x: number; y: number; seg: Seg } {
    const at = this.world.net.place(inc.seg, inc.rear), p = at.seg.path.at(at.s);
    return { x: p.x, y: p.y, seg: at.seg };
  }

  /**
   * Why the patrol car is not placed to secure `inc`, or null when it is: standing with its lights on, up to `near`
   * behind the casualties, in a lane the scene has closed or on the shoulder. A scene can lie across a join of two
   * sections, so everything is measured along the carriageway from the start of the incident's own section.
   */
  private placed(inc: Incident, o: DispatchOfficer): string | null {
    const v = o.veh, off = this.world.net.offset(inc.seg, v.seg);
    if (!o.road || off === null) return 'get to the scene first';
    const behind = inc.rear - (off + v.s);
    if (behind < -40 || behind > DISPATCH.near) return 'stop just behind the casualties';
    if (!(inc.lanes.includes(v.lane) || v.lane >= v.seg.lanes)) return 'stand in the closed lane or on the shoulder';
    if (!v.beacons) return 'put your lights on';
    if (v.v > 3) return 'stop the patrol car';
    return null;
  }

  // ---------- what officers are shown ----------

  private responders(c: Call): CallResponder[] {
    const out: CallResponder[] = [], officers = this.world.officers();
    for (const m of c.members) { const o = officers.find((x) => x.key === m.key); if (o) out.push({ kind: 'officer', name: o.name }); }
    const p = c.inc?.police;
    if (p && !p.dead) { const unit = this.world.unitOf(p); out.push(unit ? { kind: 'unit', name: unit } : { kind: 'crew', name: 'Police crew' }); }
    if (c.inc?.tow && !c.inc.tow.dead) out.push({ kind: 'crew', name: 'Rescue truck' });
    return out;
  }

  private view(c: Call): CallView {
    const net = this.world.net;
    let x: number, y: number, seg: Seg;
    if (c.inc) ({ x, y, seg } = this.scenePoint(c.inc));
    else { seg = c.site!.seg; const p = seg.path.at(c.site!.s0); x = p.x; y = p.y; }
    const where = net.describeCarriageway(seg), who = this.responders(c);
    return {
      id: c.id, type: c.type, priority: CALL_PRIORITY[c.type], x: Math.round(x), y: Math.round(y), road: where.carriageway, towards: where.towards,
      state: who.length ? 'attended' : 'open', responders: who,
    };
  }

  private mine(c: Call, m: Member, o: DispatchOfficer | null): CallMine {
    const now = this.nowMs(), lead = c.lead === m.key || !c.inc;
    const left = (untilMs: number) => Math.max(0, Math.ceil((untilMs - now) / 1000));
    if (m.arrivedMs === null) return { id: c.id, stage: 'travel', lead, step: c.type === 'traffic' ? 'Drive to the back of the queue' : 'Drive to the scene', progress: 0, leftS: left(m.dueMs) };
    const actBy = Math.min(m.arrivedMs + DISPATCH.idleS * 1000, m.actByMs);
    if (c.type === 'traffic') {
      return { id: c.id, stage: 'hold', lead, step: 'Hold behind the queue with your lights on until it clears', progress: Math.min(1, m.workMs / (DISPATCH.manageS * 1000)), leftS: 0 };
    }
    if (m.acted) return { id: c.id, stage: 'hold', lead, step: c.type === 'collision' ? 'Scene secured. Stay until the lanes reopen' : 'Recovery is on its way. Stay until the ship is moved', progress: 1, leftS: 0 };
    const bad = o && c.inc ? this.placed(c.inc, o) : null, idle = left(actBy);
    if (c.type === 'collision') {
      return { id: c.id, stage: 'act', lead, step: bad ? `Secure the scene: ${bad}` : 'Securing the scene: hold here', progress: Math.min(1, m.workMs / (DISPATCH.secureS * 1000)), leftS: idle };
    }
    return { id: c.id, stage: 'act', lead, step: bad ? `Arrange recovery: ${bad}` : 'Arrange recovery now', progress: 0, leftS: idle };
  }

  /** what officer `key` is shown: every open call, most urgent first, and their own */
  viewFor(key: string): DispatchRec {
    const calls = this.calls.map((c) => this.view(c)).sort((a, b) => a.priority - b.priority || a.id - b.id);
    const c = this.callOf(key);
    return { calls, mine: c ? this.mine(c, c.members.find((m) => m.key === key)!, this.world.officers().find((o) => o.key === key) ?? null) : null };
  }

  /** open calls, for the report and the tests */
  openCalls(): { id: number; type: CallType; key: string; officers: string[]; lead: string | null }[] {
    return this.calls.map((c) => ({ id: c.id, type: c.type, key: c.key, officers: c.members.map((m) => m.key), lead: c.lead }));
  }

  // ---------- saving ----------

  /** incidents are not kept, so nor are their calls: only what was served, and the next call number */
  checkpoint(): DispatchCheckpoint { return { v: DISPATCH_VERSION, next: this.next, services: this.services.map((s) => ({ ...s, officers: [...s.officers], drivers: [...s.drivers] })) }; }
  restore(data: unknown): void {
    const d = data as Partial<DispatchCheckpoint> | null;
    if (!d || d.v !== DISPATCH_VERSION) return;
    this.calls = [];
    this.next = Math.max(1, Math.floor(Number(d.next) || 1));
    this.services = (d.services ?? []).filter((s) => s && typeof s.id === 'number' && Array.isArray(s.officers)).slice(0, DISPATCH.servicesKept)
      .map((s) => ({ ...s, drivers: Array.isArray(s.drivers) ? s.drivers : [] }));
  }
}
