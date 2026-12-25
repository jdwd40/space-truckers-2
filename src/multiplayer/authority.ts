/**
 * The authority (#48): the one shared world every connected driver drives in. It owns a `Sim`, gives each signed-in
 * account one seat (a driver with a rig whose vehicle id stays the same for as long as the world runs), checks every
 * control a seat sends, applies it at the tick the client's prediction did, and builds what each driver is sent.
 *
 * It never pauses and never waits for a client: a driver with the map or the pause menu open just sends nothing, and
 * the world goes on for everyone. A host (the Node server, or the in-memory link in tests) calls `step()` at the tick
 * rate, hands it what each connection sent with `receive()`, and sends what `outbox()` returns.
 *
 * Privacy: a seat's snapshot carries that driver's own career, contract, fuel, money and route; every other driver
 * appears only as a rig on the road with a public name (`RigRec`).
 */
import { Sim, STEP, newDriverState, type Driver, type SimEvent } from '../sim/sim';
import type { Job } from '../sim/rules';
import { fleetFor, fleetVehicle, lockedReason, rankName, type OfficerStanding } from '../sim/fleet';
import type { Seg } from '../network';
import type { Veh } from '../traffic';
import type { Incident } from '../incidents';
import {
  PROTOCOL, LIMITS, FLAG, NO_PEND, VTYPES, VSTATES, q, netFingerprint, parseClientMessage,
  type Action, type ClientMsg, type EvWire, type IncRec, type MetaTuple, type RefusalCode, type RigRec, type SelfRec,
  type ServerMsg, type Snap, type VehTuple, type Welcome, type HQDesk,
} from './protocol';

export interface AuthorityOptions {
  seed?: number;
  /** roadworks sites to place: as `SimOptions.roadworks` */
  roadworks?: boolean | number;
  /** snapshots per second (ADR 0002 `snapshotHz`) */
  snapshotHz?: number;
  /** fill the roads with traffic before anyone joins (default true) */
  populate?: boolean;
}

/** who a seat is: an account's public name and where its rig first appears */
export interface SeatProfile {
  name: string; money?: number; station?: string;
  /** the officer career's standing, for the HQ desk's fleet (#60) */
  officer?: OfficerStanding;
  /** the department vehicle issued for a shift under way: the driver rejoins on duty, at the HQ desk */
  duty?: string | null;
}

/** a profession change made at the HQ desk, for the server to keep in the careers (#60) */
export interface CareerChange { key: string; tick: number; role: 'trucker' | 'officer'; vehicle: string | null }

interface Queued { seq: number; tick: number; a: Action }

/** one account's place in the world */
export class Seat {
  connected = false;
  /**
   * Whether the connection has spoken since it opened. A page that is still building its world reads nothing, and a
   * browser stops reading a socket its page does not keep up with, so snapshots wait for the client's first message
   * (the welcome carries the world as it was).
   */
  ready = false;
  /** the last input sequence number seen on the current connection, and the last one applied or refused */
  lastSeq = 0; acked = 0;
  queue: Queued[] = [];
  /** messages for this connection that are not snapshots: refusals and pongs */
  replies: ServerMsg[] = [];
  /** the driver's own events since the last snapshot */
  ev: EvWire[] = [];
  /** ships whose fixed details this connection has been sent (those in the last snapshot) */
  known = new Set<number>();
  /** the job board on offer, for checking an accepted job */
  offered: Job[] | null = null;
  /** the officer career's standing, as the server last told it (#60) */
  officer: OfficerStanding = { rank: 0, reputation: 0 };
  /** distance driven, and the count of times the authority moved the rig outright */
  odo = 0; epoch = 0;
  /** the route last sent, as a signature */
  routeSig = ''; routeV = 0;
  /** the tick the last queued control was scheduled for: controls run in the order they were sent */
  lastTick = 0;
  /** input rate limit: tokens refill per tick */
  tokens: number = LIMITS.inputBurst;
  /** refusals in the current minute of world time */
  refusals = 0; refusalWindow = 0;
  constructor(public readonly key: string, public readonly name: string, public readonly driver: Driver) {}
  get vid(): number { return this.driver.veh.id; }
}

/** what `receive` concluded about one client frame */
export type ReceiveResult = { ok: true } | { ok: false; code: RefusalCode; close: boolean };

export class Authority {
  readonly sim: Sim;
  /** completed steps */
  tick = 0;
  readonly snapshotHz: number;
  private seats = new Map<string, Seat>();
  private segIndex = new Map<Seg, number>();
  private careerChanges: CareerChange[] = [];
  private lastSnapTick = -1;

  readonly seed: number;

  constructor(opts: AuthorityOptions = {}) {
    this.seed = opts.seed ?? 1;
    this.sim = new Sim({ seed: this.seed, roadworks: opts.roadworks ?? true });
    this.sim.net.segs.forEach((s, i) => this.segIndex.set(s, i));
    this.snapshotHz = opts.snapshotHz ?? 20;
    if (opts.populate !== false) this.sim.populate();
  }

  seat(key: string): Seat | undefined { return this.seats.get(key); }
  /** every seat, connected or not */
  allSeats(): Seat[] { return [...this.seats.values()]; }
  connectedCount(): number { let n = 0; for (const s of this.seats.values()) if (s.connected) n++; return n; }

  /**
   * A connection for `key` has opened. The first time, the account gets a driver docked at its station with the job
   * board open; afterwards it takes back the same rig wherever it now is. A newer connection for the same key simply
   * replaces the older one (the host closes the old socket). Returns the welcome to send.
   */
  connect(key: string, profile: SeatProfile): Welcome {
    let seat = this.seats.get(key);
    if (!seat) {
      const st = newDriverState();
      st.fuel = 1;
      if (profile.money !== undefined && Number.isFinite(profile.money)) st.money = Math.max(0, profile.money);
      const at = this.sim.net.byId[profile.station ?? 'harbor'] ?? this.sim.net.byId.harbor;
      const driver = this.sim.addDriver(key, st, at);
      driver.hqDesk = true;
      seat = new Seat(key, profile.name, driver);
      if (profile.officer) seat.officer = { rank: Math.max(0, Math.floor(profile.officer.rank)), reputation: Math.floor(profile.officer.reputation) };
      this.seats.set(key, seat);
      const hq = this.sim.net.policeHQs[0];
      if (profile.duty && fleetVehicle(profile.duty) && hq) {
        // on a shift the career still records: back in the patrol car at the HQ desk, the truck parked there
        driver.duty = { vehicle: profile.duty, truckFuel: st.fuel };
        this.sim.issueVehicle(driver, 'patrol');
        this.sim.parkAtHQ(driver, hq);
      } else {
        this.clearOfRigs(driver.veh, at.dep);
        st.mode = 'board';
        driver.openFirstBoard();
      }
      this.collect(seat);
    }
    if (profile.officer) seat.officer = { rank: Math.max(0, Math.floor(profile.officer.rank)), reputation: Math.floor(profile.officer.reputation) };
    seat.connected = true; seat.ready = false;
    seat.lastSeq = 0; seat.acked = 0; seat.queue = []; seat.lastTick = 0; seat.replies = []; seat.known.clear(); seat.routeSig = '';
    seat.tokens = LIMITS.inputBurst; seat.refusals = 0;
    // a board still open is shown again to the new connection; so is the HQ desk the rig is standing at
    if (seat.driver.st.mode === 'board' && seat.driver.station && !seat.ev.some((e) => e.kind === 'board')) {
      seat.driver.openFirstBoard(); this.collect(seat);
    }
    if (seat.driver.pstate === 'hq' && !seat.ev.some((e) => e.kind === 'hqDesk')) seat.ev.push({ kind: 'hqDesk', desk: this.desk(seat) });
    return this.welcome(seat);
  }

  /**
   * The connection for `key` has closed. The rig keeps its place and identity and brakes to a stop where it is; what
   * happens to it after a grace period belongs to #49.
   */
  disconnect(key: string) {
    const seat = this.seats.get(key);
    if (!seat || !seat.connected) return;
    seat.connected = false; seat.queue = []; seat.replies = [];
    const st = seat.driver.st;
    if (st.mode === 'drive') { st.braking = true; st.speedSet = 0; }
  }

  /**
   * One frame from `key`'s connection. Malformed frames, controls naming an identity, repeats, frames out of order,
   * stale or far-future ticks and floods are refused (and counted); a good control is queued for its tick. `close`
   * says the connection has misbehaved enough to be dropped.
   */
  receive(key: string, raw: string): ReceiveResult {
    const seat = this.seats.get(key);
    if (!seat || !seat.connected) return { ok: false, code: 'bad-request', close: true };
    seat.ready = true;
    const p = parseClientMessage(raw);
    if (!p.ok) return this.refuse(seat, p.seq, p.code, p.why);
    return this.accept(seat, p.msg);
  }

  /** the same as `receive`, for a message already parsed (the in-memory link) */
  accept(seat: Seat, msg: ClientMsg): ReceiveResult {
    seat.ready = true;
    if (msg.t === 'ping') { seat.replies.push({ t: 'pong', c: msg.c, tick: this.tick }); return { ok: true }; }
    if (msg.seq === seat.lastSeq) return this.refuse(seat, msg.seq, 'duplicate', 'that input was already received');
    if (msg.seq < seat.lastSeq) return this.refuse(seat, msg.seq, 'stale', 'inputs must arrive in order');
    seat.lastSeq = msg.seq;
    if (msg.tick < this.tick - LIMITS.maxInputLagTicks) return this.refuse(seat, msg.seq, 'stale', 'that input is too old');
    if (msg.tick > this.tick + LIMITS.maxInputLeadTicks) return this.refuse(seat, msg.seq, 'early', 'that input is too far ahead of the world');
    if (seat.tokens < 1) return this.refuse(seat, msg.seq, 'rate', 'too many inputs');
    seat.tokens -= 1;
    // never before a control sent earlier (a client whose clock was corrected backwards stamps earlier ticks): the
    // queue stays in sending order, so the cumulative acknowledgement never passes a control still waiting
    const tick = Math.max(msg.tick, this.tick, seat.lastTick);
    seat.lastTick = tick;
    seat.queue.push({ seq: msg.seq, tick, a: msg.a });
    return { ok: true };
  }

  private refuse(seat: Seat, seq: number | null, code: RefusalCode, why: string): ReceiveResult {
    seat.replies.push({ t: 'refused', seq, code, why });
    // acknowledged here only when nothing earlier is still waiting for its tick; otherwise the refusal itself tells the client
    if (seq !== null && !seat.queue.length && seq > seat.acked && seq <= seat.lastSeq) seat.acked = seq;
    seat.refusals++;
    return { ok: false, code, close: seat.refusals > LIMITS.maxRefusalsPerMinute };
  }

  /** advance the world one tick: due controls first, then the simulation */
  step() {
    const prev = new Map<Seat, { seg: Seg; s: number }>();
    for (const seat of this.seats.values()) {
      seat.tokens = Math.min(LIMITS.inputBurst, seat.tokens + LIMITS.inputsPerSecond * STEP);
      seat.refusalWindow += STEP;
      if (seat.refusalWindow >= 60) { seat.refusalWindow = 0; seat.refusals = 0; }
      prev.set(seat, { seg: seat.driver.veh.seg, s: seat.driver.veh.s });
      if (!seat.queue.length) continue;
      const due = seat.queue.filter((x) => x.tick <= this.tick);
      if (!due.length) continue;
      seat.queue = seat.queue.filter((x) => x.tick > this.tick);
      for (const x of due) this.apply(seat, x);
    }
    this.sim.step(STEP);
    this.tick++;
    this.sim.events.length = 0;
    for (const seat of this.seats.values()) {
      this.collect(seat);
      this.track(seat, prev.get(seat)!);
    }
  }

  /** whether this tick sends snapshots */
  snapshotDue(): boolean {
    const k = Math.floor((this.tick * STEP) * this.snapshotHz + 1e-9);
    if (k === this.lastSnapTick) return false;
    this.lastSnapTick = k;
    return true;
  }

  /** what to send `key` now: its refusals and pongs, and a snapshot when one is due (`withSnapshot`) */
  outbox(key: string, withSnapshot: boolean): ServerMsg[] {
    const seat = this.seats.get(key);
    if (!seat || !seat.connected) return [];
    const out = seat.replies.splice(0);
    if (withSnapshot && seat.ready) out.push(this.snapshot(seat));
    return out;
  }

  // ------------------------------------------------------------------ controls

  /** a control from the seat's own driver: legal now, or refused and not applied */
  private apply(seat: Seat, x: Queued) {
    const d = seat.driver, st = d.st, p = d.veh, a = x.a;
    const driving = st.mode === 'drive' && p.state !== 'crashed';
    let why: string | null = null;
    switch (a.k) {
      case 'speed': if (!driving) why = 'not driving'; else d.setSpeed(a.n); break;
      case 'brake': if (!driving) why = 'not driving'; else d.toggleBrake(); break;
      case 'lane':
        if (!driving || d.pstate === 'pulled' || d.pstate === 'fuel' || d.pstate === 'docked' || d.pstate === 'repair') why = 'cannot change lane now';
        else d.laneChange(a.d);
        break;
      case 'accept': {
        const job = st.mode === 'board' && d.station ? seat.offered?.find((j) => j.id === a.job && !j.locked) : undefined;
        if (!job) why = 'that job is not on offer here';
        else { seat.offered = null; d.acceptJob(job); }
        break;
      }
      case 'quote': if (d.pstate !== 'repair') why = 'no quote to answer'; else d.answerQuote(a.ok); break;
      case 'waypoint': if (st.mode !== 'drive' || !d.setWaypoint(a.x, a.y)) why = 'no road there'; break;
      case 'unwaypoint': if (!d.waypoint) why = 'no waypoint set'; else d.clearWaypoint(); break;
      case 'duty': {
        why = a.on ? this.startBlockers(seat, a.fleet)[0] ?? null : this.endBlockers(seat)[0] ?? null;
        if (why) break;
        if (a.on) d.startDuty(a.fleet); else d.endDuty();
        this.careerChanges.push({ key: seat.key, tick: this.tick, role: a.on ? 'officer' : 'trucker', vehicle: a.on ? a.fleet : null });
        break;
      }
      case 'leaveHQ': if (d.pstate !== 'hq') why = 'not at the Police HQ desk'; else d.leaveHQ(); break;
      case 'toHQ': {
        const hq = this.sim.net.policeHQs[0];
        if (!hq || !d.hqDesk) why = 'there is no Police HQ desk here';
        else if (st.mode !== 'board' || !d.station || d.pstate !== 'docked') why = 'leave for Police HQ from a job board';
        else if (st.job) why = 'you have a contract';
        else { seat.offered = null; d.departForHQ(hq); }
        break;
      }
    }
    if (why) { seat.replies.push({ t: 'refused', seq: x.seq, code: 'illegal', why }); seat.refusals++; }
    seat.acked = Math.max(seat.acked, x.seq);
    this.collect(seat);
  }

  // ------------------------------------------------------------------ bookkeeping

  /** move the driver's events onto the seat, with world references turned into ids */
  private collect(seat: Seat) {
    for (const e of seat.driver.drain()) {
      const w = this.wire(seat, e);
      if (w) seat.ev.push(w);
    }
    // a connection that never reads cannot make the authority hold on to its events forever
    if (seat.ev.length > 200) seat.ev.splice(0, seat.ev.length - 200);
  }

  private wire(seat: Seat, e: SimEvent): EvWire | null {
    switch (e.kind) {
      case 'board': seat.offered = e.jobs; return { kind: 'board', station: e.station.id, jobs: e.jobs, result: e.result };
      case 'docked': return { kind: 'docked', station: e.station.id };
      case 'trans': return { kind: 'trans', trans: e.trans.id };
      case 'depart': return { kind: 'depart', seg: this.segIndex.get(e.seg)! };
      // the solo save, telemetry and the shared lay-bys are not a driver's events here
      case 'save': case 'track': case 'paxChanged': return null;
      case 'repairQuote': return { kind: 'repairQuote', quote: e.quote };
      case 'hqDesk': return { kind: 'hqDesk', desk: this.desk(seat) };
      default: return e;
    }
  }

  // ------------------------------------------------------------------ Police HQ (#60)

  /** profession changes made at the HQ desk since the last call, for the server to keep */
  drainCareerChanges(): CareerChange[] { return this.careerChanges.splice(0); }

  /**
   * A driver's open police cases (inspections, arrests: #61 onwards). A shift cannot end with one open; there are none
   * until those issues add them.
   */
  openCases: (key: string) => string[] = () => [];

  /** why a shift cannot start here now in vehicle `vehicle` (or any vehicle, when it is not given): empty when it can */
  private startBlockers(seat: Seat, vehicle?: string): string[] {
    const d = seat.driver, st = d.st, why: string[] = [];
    if (d.duty) return ['already on duty'];
    if (!d.atHQDesk()) return ['start a shift at the Police HQ desk, with the rig parked'];
    if (this.sim.inc.playerIncident(d.veh)) why.push('not while your rig is part of an incident');
    // ADR 0002: trucker to officer is refused while a contract is accepted or cargo is aboard
    if (st.job) why.push(st.job.stage === 'deliver' ? `deliver your ${st.job.cargo} first: a shift never starts with cargo aboard` : `finish or hand back your ${st.job.cargo} contract first`);
    if (st.pax > 0) why.push('drop your passengers at a station first');
    if (vehicle !== undefined) {
      const v = fleetVehicle(vehicle);
      if (!v) why.push('the department has no such vehicle');
      else { const locked = lockedReason(v, seat.officer); if (locked) why.push(`${v.name} is locked: ${locked}`); }
    }
    return why;
  }
  /** why the shift under way cannot end here now: empty when it can */
  private endBlockers(seat: Seat): string[] {
    const d = seat.driver;
    if (!d.duty) return ['not on duty'];
    if (!d.atHQDesk()) return ['end your shift at the Police HQ desk, with the patrol car parked'];
    const why: string[] = [];
    if (this.sim.inc.playerIncident(d.veh)) why.push('not while your patrol car is part of an incident');
    for (const c of this.openCases(seat.key)) why.push(`close your open case first: ${c}`);
    return why;
  }
  /** the HQ desk as offered to this driver now */
  private desk(seat: Seat): HQDesk {
    const d = seat.driver;
    return {
      hq: d.veh.seg.hq?.name ?? 'Police HQ',
      role: d.duty ? 'officer' : 'trucker',
      duty: d.duty?.vehicle ?? null,
      rank: rankName(seat.officer.rank), reputation: seat.officer.reputation,
      fleet: fleetFor(seat.officer),
      blockers: d.duty ? this.endBlockers(seat) : this.startBlockers(seat),
    };
  }

  /** the odometer, and the epoch whenever the rig was moved outright rather than driven */
  private track(seat: Seat, before: { seg: Seg; s: number }) {
    const p = seat.driver.veh;
    let ds: number;
    if (p.seg === before.seg) ds = p.s - before.s;
    else if (p.prevSeg === before.seg && p.prevSeg !== p.seg) ds = (p.prevS - before.s) + (p.s - p.enterS);
    else ds = NaN;
    if (!Number.isFinite(ds) || ds < -1 || ds > Math.max(60, p.v * STEP * 3 + 40)) {
      seat.epoch++; ds = 0;
      // put outright onto a departure gate: never on top of another driver's rig waiting there
      const st = p.seg.depStation;
      if (st) this.clearOfRigs(p, [p.seg, ...st.dep.filter((x) => x !== p.seg)]);
    }
    seat.odo += Math.max(0, ds);
  }

  /**
   * The solo rules put a rig leaving a dock at a fixed spot on the departure gate; with two drivers at one station that
   * spot can be taken. Move `p` to the first spot on `segs` (lanes from the outside in, then further back) that no
   * other driver's rig overlaps.
   */
  private clearOfRigs(p: Veh, segs: Seg[]) {
    const others = this.sim.traffic.players.filter((o) => o !== p && !o.dead);
    const taken = (seg: Seg, s: number, lane: number) => others.some((o) => o.seg === seg && o.lane === lane && s > o.s - o.totLen - 12 && s - p.totLen < o.s + 12);
    if (!taken(p.seg, p.s, p.lane)) return;
    for (let back = 0; back < 3; back++) for (const seg of segs) for (let lane = seg.lanes - 1; lane >= 0; lane--) {
      const s = Math.max(p.totLen + 10, Math.min(p.s, seg.len) - back * 90);
      if (taken(seg, s, lane)) continue;
      p.seg = seg; p.s = s; p.lane = lane; p.lat = seg.laneLat(lane); p.pend = null;
      p.prevSeg = seg; p.prevS = s; p.enterS = s; p.resetTrail();
      return;
    }
  }

  // ------------------------------------------------------------------ what is sent

  private segOf(v: Veh): number { return this.segIndex.get(v.seg)!; }
  private flags(v: Veh): number {
    return (v.braking ? FLAG.braking : 0) | (v.hazard ? FLAG.hazard : 0) | (v.siren ? FLAG.siren : 0) | (v.smoke ? FLAG.smoke : 0) | (v.emergency ? FLAG.emergency : 0);
  }

  welcome(seat: Seat): Welcome {
    return {
      t: 'welcome', v: PROTOCOL, tick: this.tick, step: STEP, tickHz: Math.round(1 / STEP), snapshotHz: this.snapshotHz,
      you: { id: seat.vid, name: seat.name },
      net: netFingerprint(this.sim.net),
      seed: this.seed,
      works: this.sim.works.sites.map((w) => [this.segIndex.get(w.seg)!, w.s0, w.s1, [...w.lanes]]),
      signals: this.sim.net.signals.map((sg) => sg.t),
      snap: this.snapshot(seat),
    };
  }

  /** the world as `seat`'s driver may see it now */
  snapshot(seat: Seat): Snap {
    const me = seat.driver.veh, sim = this.sim;
    const rigs: RigRec[] = [];
    const players = new Set<Veh>();
    for (const other of this.seats.values()) {
      players.add(other.driver.veh);
      if (other === seat) continue;
      const v = other.driver.veh;
      rigs.push({
        id: v.id, name: other.name, seg: this.segOf(v), s: q(v.s), lat: q(v.lat), v: q(v.v), lane: v.lane,
        pend: v.pend ?? NO_PEND, sig: v.sig, flags: this.flags(v), state: VSTATES.indexOf(v.state), trailers: [...v.trailers], patrol: v.livery === 'patrol',
      });
    }
    // other ships near this rig, nearest first, up to the cap
    const R = LIMITS.aoiRadius;
    const near: { v: Veh; d: number }[] = [];
    for (const v of sim.traffic.vs) {
      if (v.dead || players.has(v)) continue;
      const dx = v.x - me.x, dy = v.y - me.y;
      if (Math.abs(dx) > R || Math.abs(dy) > R) continue;
      const d = dx * dx + dy * dy;
      if (d <= R * R) near.push({ v, d });
    }
    near.sort((a, b) => a.d - b.d);
    if (near.length > LIMITS.maxSnapshotVehicles) near.length = LIMITS.maxSnapshotVehicles;
    // incident crews and casualties are always sent, so a scene in view is never missing a vehicle
    const sent = new Set(near.map((n) => n.v));
    for (const inc of sim.inc.list) for (const v of [...inc.cas, inc.police, inc.tow]) {
      if (v && !v.dead && !players.has(v) && !sent.has(v)) { const dx = v.x - me.x, dy = v.y - me.y; if (dx * dx + dy * dy <= R * R * 4) { near.push({ v, d: 0 }); sent.add(v); } }
    }
    const vehs: VehTuple[] = [], meta: MetaTuple[] = [];
    const known = new Set<number>();
    for (const { v } of near) {
      vehs.push([v.id, this.segOf(v), q(v.s), q(v.lat), q(v.v), v.lane, v.pend ?? NO_PEND, v.sig, this.flags(v), VSTATES.indexOf(v.state), q(v.alpha, 100), q(v.crashAng, 100)]);
      if (!seat.known.has(v.id)) meta.push([v.id, VTYPES.indexOf(v.type as typeof VTYPES[number]), v.variant, [...v.trailers]]);
      known.add(v.id);
    }
    seat.known = known;
    return {
      t: 'snap', tick: this.tick, ack: seat.acked,
      me: this.selfRec(seat),
      rigs, vehs, meta,
      incs: sim.inc.list.filter((i) => !i.done).map((i) => this.incRec(i)),
      pax: sim.net.laybys.map((lb) => lb.waiting),
      ev: seat.ev.splice(0),
    };
  }

  private selfRec(seat: Seat): SelfRec {
    const d = seat.driver, p = d.veh, st = d.st;
    const goalSeg = p.goal ? this.segIndex.get(p.goal.seg)! : -1;
    const routeSig = `${p.route.map((t) => t.id).join(',')}|${goalSeg}:${p.goal ? q(p.goal.s) : ''}`;
    const rec: SelfRec = {
      id: p.id, seg: this.segOf(p), s: p.s, lat: p.lat, v: p.v, lane: p.lane, pend: p.pend ?? NO_PEND, sig: p.sig,
      flags: this.flags(p), state: VSTATES.indexOf(p.state), odo: seat.odo, epoch: seat.epoch,
      trailers: [...p.trailers], aMax: p.aMax, bComf: p.bComf, maxBrake: p.maxBrake,
      routeV: seat.routeV, pstate: d.pstate, station: d.station?.id ?? null,
      st: {
        money: st.money, earned: st.earned, deliveries: st.deliveries, fuel: st.fuel, speedSet: st.speedSet, braking: st.braking,
        job: st.job ? { ...st.job } : null, mode: st.mode, fines: st.fines, warned: st.warned, pax: st.pax, paxFrom: st.paxFrom,
        up: { ...st.up },
      },
      nav: d.nav, hazardMsg: d.hazardMsg, limit: d.limit, remain: d.remain, redAhead: d.redAhead, autoHold: d.autoHold,
      routeDiverted: d.routeDiverted, waypoint: d.waypoint ? [d.waypoint.x, d.waypoint.y] : null, quote: d.quote, armed: !!d.armed,
      bayDone: d.bayDone, slotS: d.laybySlot ? d.laybySlot.s : null,
      duty: d.duty?.vehicle ?? null, hqDone: d.hqDone,
    };
    if (routeSig !== seat.routeSig) {
      seat.routeSig = routeSig; seat.routeV++;
      rec.routeV = seat.routeV; rec.route = p.route.map((t) => t.id); rec.goal = p.goal ? [goalSeg, p.goal.s] : null;
    }
    return rec;
  }

  private incRec(i: Incident): IncRec {
    return {
      id: i.id, kind: i.kind, seg: this.segIndex.get(i.seg)!, lanes: [...i.lanes], shoulder: i.shoulder, phase: i.phase,
      front: q(i.front), rear: q(i.rear), cas: i.cas.filter((v) => !v.dead).map((v) => v.id),
      police: i.police && !i.police.dead ? i.police.id : 0, tow: i.tow && !i.tow.dead ? i.tow.id : 0,
      policeHere: i.policeHere, towHere: i.towHere, repairT: q(i.repairT), withPlayer: i.withPlayer,
      blocks: i.blocks.map((b) => [this.segIndex.get(b.seg)!, b.lane, q(b.s0), q(b.s1)]),
    };
  }
}
