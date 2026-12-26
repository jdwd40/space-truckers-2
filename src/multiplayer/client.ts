/**
 * A multiplayer client's world (#48), following the choices settled in #36:
 *
 * - **The own rig is predicted.** The client runs its own rig through the same traffic rules as the authority, ahead of
 *   the authority by the uplink delay, and stamps each control with the authority tick it applied it at, so the
 *   authority applies it at the same moment. Each snapshot says where the authority had the rig at a tick; the client
 *   compares that with where it predicted the rig for the same tick and smooths out the difference.
 * - **Lane changes are predicted; the authority overrules.** If the authority has finished deciding and still
 *   disagrees about the lane, the rig slides back. If it is on another road for more than 0.4 s, or the authority
 *   moved it outright (a departure from a dock), it takes the authority's place.
 * - **Other ships are dead-reckoned to the client's own time** from the latest snapshot, eased towards each new
 *   estimate, and are "ghosts" in the client's traffic: the predicted rig queues behind them, but nothing moves them
 *   except snapshots.
 * - **Rules are the authority's.** Docking, contracts, fuel, money, police, incidents and roadworks happen there; the
 *   client mirrors them and shows the events the authority sends this driver. Nothing here pauses the world.
 *
 * Nothing in this module touches Phaser or the browser: the same client runs in Node tests over an in-memory link.
 */
import type { InspectView, TakeOver } from '../sim/inspection';
import type { PursuitView } from '../sim/pursuit';
import { keepsStrip } from '../sim/patrol-rules';
import { Sim, STEP, type Driver, type DriverState, type SimEvent, type RepairQuote } from '../sim/sim';
import type { Job } from '../sim/rules';
import type { Seg, Station } from '../network';
import type { Veh, VType } from '../traffic';
import type { Incident, Block } from '../incidents';
import { lingerSeconds } from './interest';
import type { BoardGate } from '../boardgate';
import type { MarketWire } from '../market';
import type { DispatchRec, IntelRec, StopView, UnderworldRec } from './protocol';
import type { DutyRec } from '../sim/duty';
import { plainRefusal, refusedJob } from '../boardgate';
import {
  NO_PEND, FLAG, VTYPES, VSTATES, netFingerprint,
  type Action, type BackupRec, type ClientMsg, type EvWire, type IncRec, type MetaTuple, type SelfRec, type ServerMsg, type Snap, type Welcome,
} from './protocol';

export interface Transport { send(msg: ClientMsg): void }

export interface ClientOptions {
  /** wall-clock milliseconds, for measuring the round trip (tests pass the simulated clock) */
  now?: () => number;
  /** seconds the client keeps ahead of the authority beyond the round trip, to absorb jitter */
  margin?: number;
}

interface Sample { ta: number; seg: number; s: number; lat: number; v: number; lane: number; pend: number; sig: number; flags: number; state: number; alpha: number; crashAng: number }
interface Ghost { v: Veh; last: Sample }
interface Hist { t: number; seg: Seg; odo: number; v: number; lane: number }
interface Pending { seq: number; a: Action }

/** what the client measured: prediction error, corrections and traffic */
export interface ClientStats {
  snaps: number; bytes: number; maxSnapBytes: number;
  /** |authority − prediction| along the road at each snapshot, road units */
  err: number[];
  corrections: number; overrules: number;
  /** times the rig was put in the authority's place outright, and why */
  hard: number; resets: Record<string, number>;
  refused: number;
  refusedCodes: Record<string, number>;
}

/** the client's world: a `Sim` whose step is the client's prediction step */
export class MirrorSim extends Sim {
  client: NetClient | null = null;
  override step(dt: number) { this.client?.step(dt); }
}

const clamp = (x: number, a: number, b: number) => Math.max(a, Math.min(b, x));

/**
 * What the driver is told when the authority refuses one of these controls. `plain`: the rule that forbade it, or plain
 * words if the message was late, repeated or one too many. `rule`: only the rule, for a control the screen sends by
 * itself and sends again, where a lost one is nothing to tell.
 * One entry a line, so that branches adding controls do not collide.
 */
const REFUSED: Partial<Record<Action['k'], 'plain' | 'rule'>> = {
  // patrol controls (#61) and backup (#62); the lights and siren keep showing the authority's state
  lights: 'plain',
  siren: 'plain',
  move: 'plain',
  backup: 'plain',
  // registration checks and sightings (#65)
  lookup: 'plain',
  pin: 'plain',
  dismiss: 'plain',
  // traffic stops (#66)
  stop: 'plain',
  stopEnd: 'plain',
  stopPlaces: 'rule',
  // inspections (#67)
  check: 'plain',
  handOver: 'plain',
  takeOver: 'plain',
  // arrests (#68)
  arrest: 'plain',
  // dispatch calls (#71)
  call: 'plain',
  // giving oneself up (#69)
  surrender: 'plain',
  // pursuit support (#70)
  support: 'plain',
};

const MERGE_WARN = 2200;

export class NetClient {
  readonly sim: MirrorSim;
  readonly driver: Driver;
  readonly you: { id: number; name: string };
  /** the client's clock, in authority seconds (tick × STEP); it runs ahead of the authority */
  ct: number;
  /** the latest authority tick heard of */
  serverTick: number;
  /** the round trip, seconds: the shortest of the recent samples */
  rtt = 0.1;
  /** the average of the recent round-trip samples, seconds */
  rttMean = 0.1;
  private rttSamples: number[] = [];
  closed: string | null = null;
  /** the backup this officer has asked for (#62), as the authority last reported it; null with no call open */
  backup: BackupRec | null = null;
  readonly stats: ClientStats = { snaps: 0, bytes: 0, maxSnapBytes: 0, err: [], corrections: 0, overrules: 0, hard: 0, resets: {}, refused: 0, refusedCodes: {} };
  /** other drivers' rigs and ships, by the authority's vehicle id */
  readonly ghosts = new Map<number, Ghost>();
  /** other drivers' public names, by vehicle id */
  readonly names = new Map<number, string>();
  private meta = new Map<number, MetaTuple>();
  private incs = new Map<number, Incident>();
  /** what has arrived, with when (`now()`, ms) */
  private inbox: { msg: ServerMsg; bytes: number; at: number }[] = [];
  private pending: Pending[] = [];
  private seq = 0;
  private hist: Hist[] = [];
  private odo = 0; private epoch = -1;
  private err = 0; private errV = 0; private segMis = 0; private laneMis = 0; private lastSnapTa = 0;
  /** how far the client's clock is behind where it should be, seconds; worked off by running a little fast */
  private drift = 0;
  private margin: number;
  private now: () => number;
  private pingT = 0;
  private sigBase: number[]; private sigT0: number;
  private segs: Seg[];
  /** seconds a ship left out of the snapshots is kept: a fixed number of snapshots at the authority's announced rate */
  readonly linger: number;
  private authorityMode: DriverState['mode'] = 'board';
  /** the mode in the snapshot whose events are being read */
  private snapMode: DriverState['mode'] = 'board';
  /** the player has taken a job or left for Police HQ and the authority has not answered yet */
  private choosing(): boolean { return this.pending.some((x) => x.a.k === 'accept' || x.a.k === 'toHQ'); }
  /** the colony market as the authority last sent it (#58), or null before the first */
  market: MarketWire | null = null;
  /** this driver's own standing with the underworld (#63), or null before the first snapshot */
  underworld: UnderworldRec | null = null;
  /** the sightings an on-duty officer is shown (#65); null off duty */
  intel: IntelRec | null = null;
  /** the traffic stop this driver is party to (#66), as the authority last reported it; null with none */
  stop: StopView | null = null;
  /** the roadside inspection at that stop (#67); null with none */
  inspect: InspectView | null = null;
  /** a stopped vehicle this officer may take over (#67); null with none */
  takeOver: TakeOver | null = null;
  /** the dispatch calls this officer is shown, and their own (#71), as the authority last reported them; null off duty */
  dispatch: DispatchRec | null = null;
  /** this officer's duty statement (#72): of the shift under way or, with `endedMs`, the one just finished; null before any */
  statement: DutyRec | null = null;
  /** police roadblocks standing now (#70): lane closures on this client's road, as the authority last reported them */
  roadblocks: { kind: 'roadblock'; seg: Seg; s0: number; s1: number; lanes: number[]; open: number[]; dir: -1 | 1; sign: string }[] = [];
  /** pursuits (#69) as the authority last reported them: the driver's own as its suspect, an officer's every one that is on */
  pursuit: PursuitView[] = [];
  private stopShoulder = false;
  /** what decides whether a job board that waited its turn still opens */
  boardGate(): BoardGate { return { mode: this.driver.st.mode, authorityMode: this.authorityMode, choosing: this.choosing() }; }
  /** the latest job board the authority showed this driver */
  lastBoard: Extract<SimEvent, { kind: 'board' }> | null = null;
  /** the Police HQ desk last offered, to show again when the authority turns an answer down (#60) */
  lastDesk: Extract<SimEvent, { kind: 'hqDesk' }> | null = null;

  constructor(welcome: Welcome, private transport: Transport, st: DriverState, opts: ClientOptions = {}) {
    this.now = opts.now ?? (() => performance.now());
    this.margin = opts.margin ?? 0.04;
    this.sim = new MirrorSim({ seed: welcome.seed, roadworks: false });
    const net = this.sim.net;
    if (netFingerprint(net) !== welcome.net) throw new Error(`this build's roads differ from the server's (${netFingerprint(net)} ≠ ${welcome.net})`);
    this.segs = net.segs;
    this.linger = lingerSeconds(welcome.snapshotHz);
    // nothing is spawned or simulated here beyond the own rig: every other ship comes from the authority
    const tr = this.sim.traffic;
    tr.spawnT.fill(Infinity); tr.localT = Infinity; tr.onCollide = () => {};
    this.sim.inc.spawnT = this.sim.inc.stopT = Infinity;
    for (const [si, s0, s1, lanes] of welcome.works) this.sim.works.add(net.segs[si], s0, s1, lanes);
    this.sigBase = welcome.signals.slice(); this.sigT0 = welcome.tick * STEP;
    this.you = welcome.you;
    const me = welcome.snap.me;
    this.driver = this.sim.addDriver('me', st, (me.station && net.byId[me.station]) || net.stations[0]);
    this.driver.veh.id = me.id;
    // the own rig stops at the Police HQ desk as the authority's does (#60)
    this.driver.hqDesk = true;
    this.serverTick = welcome.tick;
    this.ct = this.simT = welcome.tick * STEP + this.rtt + this.margin;
    this.sim.clk = this.ct;
    this.sim.client = this;
    this.syncSignals();
    this.absorb(welcome.snap, 0);
  }

  get net() { return this.sim.net; }

  /**
   * Seconds of wall-clock time since the last call, at most three: a page's frame time. The engine's own frame delta is
   * smoothed and capped for animation, which would let a slow page's clock fall behind the world's.
   */
  frameDt(): number {
    const t = this.now(), dt = this.lastFrame === null ? 0 : (t - this.lastFrame) / 1000;
    this.lastFrame = t;
    return clamp(dt, 0, 3);
  }
  private lastFrame: number | null = null;
  /** recent snapshots' authority time less their arrival time (seconds) */
  private offsets: { at: number; off: number }[] = [];
  /** the route version on the rig, and the newest route received and not yet put on it */
  private routeV = 0;
  private routeHeld: { routeV: number; route: number[]; goal: [number, number] | null } | null = null;
  /** the moment the simulated world (the rig, the ghosts) has reached; `ct` runs ahead of it within a step */
  private simT = 0;
  /** a snapshot to compare once the prediction reaches its moment */
  private waiting: { me: SelfRec; ta: number; dT: number } | null = null;
  /** unacknowledged controls */
  get unacked(): number { return this.pending.length; }

  /** a message from the authority; applied at the start of the next step */
  receive(msg: ServerMsg, bytes = 0) {
    // a round trip is timed when the answer arrives, not when the next frame gets to it
    if (msg.t === 'pong') { this.timePong(msg.c); return; }
    this.inbox.push({ msg, bytes, at: this.now() });
    // a page in the background stops stepping but keeps receiving: fold old snapshots in as they arrive, keeping
    // their events, so what waits is bounded
    if (this.inbox.length > 40) {
      const i = this.inbox.findIndex((m) => m.msg.t === 'snap');
      // in the order they came: a refusal ahead of the snapshot says what the snapshot's board is for, and read after
      // it, the refused job was no longer waiting and the driver was left at the dock with no board (#58)
      if (i >= 0 && i < this.inbox.length - 1) for (const m of this.inbox.splice(0, i + 1)) this.take(m.msg, m.bytes, false, m.at);
    }
  }

  /**
   * A control from this driver: predicted at once where it moves the rig (speed, brake, lane), and sent to the
   * authority stamped with the tick it applies at.
   */
  control(a: Action) {
    if (this.closed) return;
    const d = this.driver, mark = d.events.length;
    if (a.k === 'speed') d.setSpeed(a.n);
    else if (a.k === 'brake') d.toggleBrake();
    else if (a.k === 'lane') d.laneChange(a.d);
    // keep the immediate click; what the driver is told comes from the authority
    this.keepSounds(mark);
    const seq = ++this.seq, tick = Math.max(this.serverTick, Math.ceil(this.ct / STEP - 1e-9));
    this.pending.push({ seq, a });
    this.transport.send({ t: 'in', seq, tick, a });
  }

  // ------------------------------------------------------------------ the step

  /** a frame of `dt` seconds: the clock, then what has arrived, then the world in fixed steps up to the clock */
  step(dt: number) {
    if (dt <= 0) return;
    // the clock first, so what arrived is judged against the time now; then the world catches up to it
    const rate = 1 + clamp(this.drift * 0.8, -0.12, 0.12);
    this.drift -= dt * rate - dt;
    this.ct += dt * rate;
    this.absorbInbox();
    const d = this.driver, p = d.veh, mark = d.events.length;
    this.placeGhosts(Math.max(0, this.ct - this.simT));
    while (this.simT < this.ct - 1e-9) {
      const h = Math.min(STEP, this.ct - this.simT);
      const before = { seg: p.seg, s: p.s };
      this.autoMerge();
      this.sim.traffic.update(h);
      this.simT += h;
      // distance driven, measured as the authority measures it
      let ds = 0;
      if (p.seg === before.seg) ds = p.s - before.s;
      else if (p.prevSeg === before.seg && p.prevSeg !== p.seg) ds = (p.prevS - before.s) + (p.s - p.enterS);
      this.odo += Math.max(0, ds);
      this.correct(h);
      this.hist.push({ t: this.simT, seg: p.seg, odo: this.odo, v: p.v, lane: p.lane });
      // a snapshot for a moment the prediction had not reached yet is compared once it has
      const w = this.waiting;
      if (w && w.ta <= this.simT + 1e-9) { this.waiting = null; this.reconcile(w.me, w.ta, w.dT); }
    }
    this.simT = this.ct;
    this.keepSounds(mark);
    this.sim.clk = this.ct;
    this.syncSignals();
    while (this.hist.length > 2 && this.hist[1].t < this.ct - 3) this.hist.shift();
    this.pingT -= dt;
    if (this.pingT <= 0 && !this.closed) { this.pingT = 1; this.transport.send({ t: 'ping', c: this.now() }); }
  }

  /** every signal shows its phase at the client's own time; they all run on the authority's clock */
  private syncSignals() {
    const sigs = this.sim.net.signals;
    for (let i = 0; i < sigs.length; i++) sigs[i].t = (this.sigBase[i] ?? 0) + (this.ct - this.sigT0);
  }

  /** the client's own rule for the one thing a driver's logic does to the rig every few seconds: merging back from a slip or lay-by lane */
  private autoMerge() {
    const d = this.driver, p = d.veh, seg = p.seg;
    if (seg.kind !== 'motorway' || p.pend !== null || (p.lane < seg.lanes && p.lane >= 0) || Math.abs(p.lat - p.targetLat()) >= 2) return;
    if (d.pstate !== 'drive' && d.pstate !== 'docking') return;
    if (keepsStrip(p)) return; // a patrol car holding a reserved strip (#61)
    const side = p.lane < 0 ? -1 : 1, z = seg.auxAt(p.s, side);
    if (z && (z.type === 'exit' || z.type === 'layby')) return;
    this.sim.traffic.ask(p, side > 0 ? seg.lanes - 1 : 0, true);
  }

  /** drop the driver's own events since `mark` except sounds: on a client the authority says what happened */
  private keepSounds(mark: number) {
    const ev = this.driver.events;
    if (ev.length <= mark) return;
    const local = ev.splice(mark);
    for (const e of local) if (e.kind === 'sfx' || e.kind === 'hintHide') ev.push(e);
  }

  // ------------------------------------------------------------------ what arrives

  private absorbInbox() {
    if (!this.inbox.length) return;
    const msgs = this.inbox.splice(0);
    // after a stall several snapshots arrive at once: every one's events count, but only the newest world does
    let lastSnap = -1;
    msgs.forEach((m, i) => { if (m.msg.t === 'snap') lastSnap = i; });
    for (const [i, { msg, bytes, at }] of msgs.entries()) this.take(msg, bytes, i === lastSnap, at);
  }

  /** one message from the authority; `newest` is a snapshot no later one has overtaken */
  private take(msg: ServerMsg, bytes: number, newest: boolean, at: number) {
    switch (msg.t) {
      case 'snap': this.absorb(msg, bytes, newest, at); break;
      case 'pong': this.timePong(msg.c); break;
      case 'refused':
        this.stats.refused++; this.stats.refusedCodes[msg.code] = (this.stats.refusedCodes[msg.code] ?? 0) + 1;
        if (msg.seq !== null) {
          const was = this.pending.find((x) => x.seq === msg.seq);
          this.pending = this.pending.filter((x) => x.seq !== msg.seq);
          // a job that was not to be had, or no leaving for HQ (#60): back to the board (the page closed it when the player chose)
          // a job, whatever the refusal: say so in plain words, legal or not (#63)
          if (was?.a.k === 'accept' && this.authorityMode === 'board') this.driver.events.push({ kind: 'toast', msg: refusedJob(msg.code, msg.why), color: '#ffb4a0', dur: 4500 });
          if (was?.a.k === 'toHQ') this.driver.events.push({ kind: 'toast', msg: plainRefusal(msg), color: '#ffb4a0', dur: 4000 });
          // only while the authority still has the rig at a board: a choice refused because an earlier one went through
          // (a late board clicked while already driving) must never bring the board back over the road (#57)
          if ((was?.a.k === 'accept' || was?.a.k === 'toHQ') && this.lastBoard && this.authorityMode === 'board' && !this.choosing()) { this.driver.st.mode = 'board'; this.driver.events.push(this.lastBoard); }
          // giving a job up (#104)
          if (was?.a.k === 'cancel') this.driver.events.push({ kind: 'toast', msg: plainRefusal(msg), color: '#ffb4a0', dur: 3500 });
          // an officer's control the authority refused: say why
          const told = was && REFUSED[was.a.k];
          if (told && (told === 'plain' || msg.code === 'illegal')) this.driver.events.push({ kind: 'toast', msg: plainRefusal(msg), color: '#ffb4a0', dur: 3500 });
          // a shift the desk would not start or end: say why, and show the desk again (#60)
          if (was?.a.k === 'duty' || was?.a.k === 'leaveHQ') {
            this.driver.events.push({ kind: 'toast', msg: plainRefusal(msg), color: '#ffb4a0', dur: 4000 });
            if (this.lastDesk && this.driver.pstate === 'hq') this.driver.events.push(this.lastDesk);
          }
        }
        break;
      case 'bye': this.closed = msg.why; break;
      case 'welcome': break;
    }
  }

  /**
   * One round-trip sample. Delays only ever add to a sample (a busy page, a queued frame), so the estimate is the
   * shortest of the recent samples; `rttMean` keeps the average for reports.
   */
  private timePong(c: number) {
    const sample = (this.now() - c) / 1000;
    if (!(sample >= 0 && sample < 5)) return;
    this.rttSamples.push(sample);
    if (this.rttSamples.length > 10) this.rttSamples.shift();
    this.rtt = Math.min(...this.rttSamples);
    this.rttMean = this.rttSamples.reduce((a, b) => a + b, 0) / this.rttSamples.length;
  }

  private absorb(snap: Snap, bytes: number, newest = true, at = this.now()) {
    this.stats.snaps++; this.stats.bytes += bytes; this.stats.maxSnapBytes = Math.max(this.stats.maxSnapBytes, bytes);
    this.snapMode = snap.me.st.mode;
    // sent only when it changes, like the route: kept even from a snapshot skipped over
    if (snap.market) this.market = snap.market;
    if (snap.blocks) this.setRoadblocks(snap.blocks);
    if (snap.me.underworld) this.underworld = snap.me.underworld;
    if (snap.me.intel) this.intel = snap.me.intel;
    if (!snap.me.duty) this.intel = null;
    if (snap.me.inspect !== undefined) this.inspect = snap.me.inspect;
    if (snap.me.dispatch !== undefined) this.dispatch = snap.me.dispatch;
    if (snap.me.statement) this.statement = snap.me.statement;
    if (snap.me.pursuit) this.pursuit = snap.me.pursuit;
    for (const e of snap.ev) { const s = this.event(e); if (s) this.driver.events.push(s); }
    // what a ship looks like is sent once, when it first comes into view: keep it even from a snapshot skipped over
    for (const m of snap.meta) this.meta.set(m[0], m);
    // the route is sent only when it changes: keep the newest one, even from a snapshot skipped over
    if (snap.me.route && snap.me.routeV > (this.routeHeld?.routeV ?? this.routeV)) this.routeHeld = { routeV: snap.me.routeV, route: snap.me.route, goal: snap.me.goal ?? null };
    if (snap.tick < this.serverTick) return; // overtaken
    this.pending = this.pending.filter((x) => x.seq > snap.ack);
    // where the authority's clock stands against this page's: the snapshot that took least time to be read says it best
    // (delays only ever add: the network, a busy page, a stalled tab)
    this.offsets.push({ at, off: snap.tick * STEP - at / 1000 });
    while (this.offsets.length > 1 && (this.offsets[0].at < at - 3000 || this.offsets.length > 80)) this.offsets.shift();
    if (!newest) return;
    const ta = snap.tick * STEP;
    const dT = ta - this.lastSnapTa; this.lastSnapTa = ta;
    this.serverTick = snap.tick;
    // keep ahead of the authority by the round trip and a margin
    let off = -Infinity;
    for (const o of this.offsets) off = Math.max(off, o.off);
    this.drift = this.now() / 1000 + off + this.rtt + this.margin - this.ct;
    // far off (the tab was in the background, or the link stalled): jump, and take the rig from this snapshot
    if (Math.abs(this.drift) > 0.5) { this.ct += this.drift; this.simT = this.ct; this.drift = 0; this.hist = []; this.syncSignals(); }
    this.applyGhosts(snap, ta);
    this.applyIncidents(snap);
    this.applyPax(snap.pax);
    this.applySelf(snap.me, ta, dT);
  }

  private event(e: EvWire): SimEvent | null {
    const net = this.sim.net;
    switch (e.kind) {
      case 'board': {
        const st = net.byId[e.station];
        if (!st) return null;
        this.lastBoard = { kind: 'board', station: st, jobs: e.jobs as Job[], ...(e.illegal && { illegal: e.illegal as Job[] }), result: e.result as never };
        // a board that crossed with the player's own choice (an accept or leaving for HQ still on its way), or that
        // comes with a rig the authority already has off the board, is kept but not shown: shown, it would cover the
        // road, and every click on it would be refused (#57)
        if (this.choosing() || this.snapMode !== 'board') return null;
        return this.lastBoard;
      }
      case 'docked': { const st = net.byId[e.station]; return st ? { kind: 'docked', station: st } : null; }
      case 'trans': { const t = net.trans[e.trans]; return t ? { kind: 'trans', trans: t } : null; }
      case 'depart': { const seg = this.segs[e.seg]; return seg ? { kind: 'depart', seg } : null; }
      case 'repairQuote': return { kind: 'repairQuote', quote: e.quote as RepairQuote };
      case 'hqDesk': {
        const hq = net.policeHQs.find((h) => h.name === e.desk.hq) ?? net.policeHQs[0];
        if (!hq) return null;
        this.lastDesk = { kind: 'hqDesk', hq, desk: e.desk };
        return this.lastDesk;
      }
      case 'sfx': return { kind: 'sfx', name: e.name as Extract<SimEvent, { kind: 'sfx' }>['name'] };
      default: return e as SimEvent;
    }
  }

  // ------------------------------------------------------------------ the own rig

  /** put the roadblocks on this client's road as lane closures, in place of the ones it had */
  private setRoadblocks(list: [number, number, number, number[]][]): void {
    for (const b of this.roadblocks) b.seg.blocks = b.seg.blocks.filter((k) => k.inc !== b);
    this.roadblocks = [];
    for (const [si, s0, s1, lanes] of list) {
      const seg = this.sim.net.segs[si];
      if (!seg) continue;
      const open = Array.from({ length: seg.lanes }, (_, i) => i).filter((l) => !lanes.includes(l)), dir = (open[0] ?? 0) < (lanes[0] ?? 0) ? -1 : 1;
      const b = { kind: 'roadblock' as const, seg, s0, s1, lanes: [...lanes], open, dir: dir as -1 | 1, sign: `Police roadblock · keep ${dir < 0 ? 'left' : 'right'}` };
      for (const lane of lanes) seg.blocks.push({ lane, s0, s1, inc: b, warn: MERGE_WARN });
      this.roadblocks.push(b);
    }
  }

  private applySelf(me: SelfRec, ta: number, dT: number) {
    const d = this.driver, st = d.st, p = d.veh, net = this.sim.net;
    // the controls are the client's until the authority has seen every one it was sent
    if (!this.pending.length) {
      st.speedSet = me.st.speedSet; st.braking = me.st.braking;
      // the title screen is the player's own; the world's mode takes over once they start (see `start`)
      if (st.mode !== 'title') st.mode = me.st.mode;
    }
    this.authorityMode = me.st.mode;
    st.money = me.st.money; st.earned = me.st.earned; st.deliveries = me.st.deliveries; st.fuel = me.st.fuel;
    st.job = me.st.job as Job | null; st.fines = me.st.fines; st.warned = me.st.warned; st.pax = me.st.pax; st.paxFrom = me.st.paxFrom;
    Object.assign(st.up, me.st.up);
    d.pstate = me.pstate as Driver['pstate'];
    d.station = me.station ? net.byId[me.station] ?? null : null;
    d.nav = me.nav as Driver['nav']; d.hazardMsg = me.hazardMsg; d.limit = me.limit; d.remain = me.remain;
    d.redAhead = me.redAhead; d.autoHold = me.autoHold; d.routeDiverted = me.routeDiverted; d.quote = me.quote as RepairQuote | null;
    d.bayDone = me.bayDone; d.hqDone = me.hqDone;
    this.backup = me.backup ?? null;
    // a driver ordered to stop may use the hard shoulder (#66); nobody else's ship is touched
    // so may one who is warned or wanted (#69): it is where they stop to end it
    const stop = me.stop ?? null;
    const ordered = (!!stop && stop.role === 'driver' && (stop.state === 'ordered' || stop.state === 'complying' || stop.state === 'stopped'))
      || this.pursuit.some((p) => p.role === 'suspect' && p.state !== 'ended');
    if (ordered || this.stopShoulder) d.veh.goShoulder = ordered;
    // the immobiliser's hold on this driver's own ship (#70)
    d.capV = this.pursuit.find((p) => p.role === 'suspect' && p.state === 'wanted')?.support?.cap ?? null;
    this.stopShoulder = ordered;
    this.stop = stop;
    this.takeOver = me.takeOver ?? null;
    // a shift started or ended at HQ: the same ship, now the patrol car or the truck again (#60)
    if ((me.duty ?? null) !== (d.duty?.vehicle ?? null)) {
      d.duty = me.duty ? { vehicle: me.duty, truckFuel: 0 } : null;
      this.sim.issueVehicle(d, me.duty ? 'patrol' : 'truck');
    }
    d.laybySlot = me.slotS === null ? null : { s: me.slotS, occ: null };
    d.waypoint = me.waypoint ? { x: me.waypoint[0], y: me.waypoint[1], via: [] } : null;
    d.routePolicy = me.policy;
    if (p.trailers.length !== me.trailers.length || p.trailers.some((x, i) => x !== me.trailers[i])) { p.setTrailers(me.trailers); d.emit({ kind: 'rigChanged' }); }
    p.aMax = me.aMax; p.bComf = me.bComf; p.maxBrake = me.maxBrake;
    const state = VSTATES[me.state] ?? 'drive';
    p.state = state; p.hazard = !!(me.flags & FLAG.hazard); p.smoke = !!(me.flags & FLAG.smoke);
    // a patrol car's lights and siren are the authority's to switch (#61): shown as it says
    p.beacons = !!(me.flags & FLAG.beacons); p.siren = !!(me.flags & FLAG.siren);
    // on a reserved strip or against the traffic by the authority's leave: the mirror must not merge it back
    if (this.driver.duty || p.emergency) p.emergency = !!(me.flags & FLAG.emergency);
    if (state === 'crashed') { p.pend = null; }
    const held = this.routeHeld && this.routeHeld.routeV <= me.routeV ? this.routeHeld : null;
    if (held) {
      this.routeHeld = null; this.routeV = held.routeV;
      let route = held.route.map((id) => net.trans[id]).filter(Boolean);
      // the rig may already be past the first transitions the authority still has ahead
      const at = route.findIndex((t) => t.to === p.seg);
      if (route[0]?.from !== p.seg && at >= 0) route = route.slice(at + 1);
      p.route = route; p.goal = held.goal ? { seg: this.segs[held.goal[0]], s: held.goal[1] } : null;
      d.emit({ kind: 'routeChanged' });
    }
    this.reconcile(me, ta, dT);
  }

  /** compare where the authority had the rig at `ta` with where it was predicted for that time */
  private reconcile(me: SelfRec, ta: number, dT: number) {
    const p = this.driver.veh, seg = this.segs[me.seg];
    if (me.epoch !== this.epoch) { this.hardSnap(me, ta, this.epoch >= 0 ? 'moved' : null); return; }
    if (!this.hist.length) { this.hardSnap(me, ta, 'resync'); return; }
    const h = this.histAt(ta);
    if (!h && ta > this.hist[this.hist.length - 1].t && ta <= this.ct + 1e-9) { this.waiting = { me, ta, dT }; return; }
    if (!h) {
      // the page fell behind the authority (frames too slow to keep up): catch the clock up, then take the rig over
      if (ta > this.hist[this.hist.length - 1].t) { this.ct = this.simT = Math.max(this.ct, ta + this.rtt + this.margin); this.drift = 0; this.syncSignals(); this.hardSnap(me, ta, 'behind'); }
      return;
    }
    if (seg !== h.seg) {
      // a patrol car the authority has turned round where it stood (#61) is on the carriageway opposite, at the same
      // place on the ground: taken at once, and not a correction
      if (this.sim.traffic.opposite(h.seg).includes(seg)) { this.hardSnap(me, ta, null); return; }
      this.segMis += dT;
      if (this.segMis > 0.4) this.hardSnap(me, ta, 'road');
      return;
    }
    this.segMis = 0;
    const err = me.odo - h.odo;
    this.stats.err.push(Math.abs(err));
    if (Math.abs(err) > 2) this.stats.corrections++;
    if (Math.abs(err) > 250) { this.hardSnap(me, ta, 'far'); return; }
    this.err = err; this.errV = me.v - h.v;
    // the lane: once the authority has finished deciding and still disagrees, it wins
    const laneAsked = this.pending.some((x) => x.a.k === 'lane');
    if (!laneAsked && p.seg === seg && me.lane !== h.lane) {
      this.laneMis += dT;
      if (this.laneMis > 0.25 && me.pend === NO_PEND) {
        p.lane = me.lane; p.pend = null;
        for (const x of this.hist) x.lane = me.lane;
        this.laneMis = 0; this.stats.overrules++;
      }
    } else this.laneMis = 0;
  }

  /** the prediction for time t: odometer and speed interpolated, road and lane from the nearer sample */
  private histAt(t: number): Hist | null {
    const H = this.hist;
    if (!H.length || t < H[0].t - 1e-6 || t > H[H.length - 1].t + 1e-6) return null;
    let i = H.length - 1;
    while (i > 0 && H[i - 1].t > t) i--;
    const b = H[i], a = i > 0 ? H[i - 1] : b;
    if (a === b || b.t - a.t < 1e-9) return b;
    const f = clamp((t - a.t) / (b.t - a.t), 0, 1);
    const near = f < 0.5 ? a : b;
    return { t, seg: near.seg, lane: near.lane, odo: a.odo + (b.odo - a.odo) * f, v: a.v + (b.v - a.v) * f };
  }

  /** take the authority's place outright, then run on to the client's own time at the authority's speed */
  private hardSnap(me: SelfRec, ta: number, why: 'moved' | 'resync' | 'behind' | 'road' | 'far' | null) {
    const p = this.driver.veh, seg = this.segs[me.seg];
    p.seg = seg; p.s = me.s; p.lat = me.lat; p.lane = me.lane; p.pend = me.pend === NO_PEND ? null : me.pend; p.v = me.v; p.sig = me.sig;
    p.prevSeg = seg; p.prevS = me.s; p.enterS = me.s;
    p.resetTrail();
    const ahead = Math.max(0, this.simT - ta) * me.v;
    if (ahead > 0) this.nudge(ahead);
    this.odo = me.odo + ahead; this.epoch = me.epoch; this.hist = [];
    this.err = this.errV = 0; this.segMis = this.laneMis = 0; this.waiting = null;
    // the authority moving the rig outright (leaving a dock) is not a correction
    if (why && why !== 'moved') { this.stats.hard++; this.stats.resets[why] = (this.stats.resets[why] ?? 0) + 1; }
  }

  /** move the rig d units along its road (over joins), keeping its lane */
  private nudge(d: number) {
    const p = this.driver.veh, net = this.sim.net, old = p.seg;
    const q = net.place(p.seg, p.s + d);
    if (q.seg !== old) { p.prevSeg = old; p.prevS = d > 0 ? old.len : 0; p.enterS = d > 0 ? 0 : q.seg.len; }
    p.seg = q.seg; p.s = clamp(q.s, 0, q.seg.len);
    if (p.lane >= p.seg.lanes + 1) p.lane = p.seg.lanes - 1;
    const pose = p.seg.path.at(p.s, p.lat); p.x = pose.x; p.y = pose.y;
  }

  /** work off the measured error a little each step, so corrections never jump */
  private correct(dt: number) {
    let c = Math.abs(this.err) < 0.05 ? 0 : this.err;
    const lim = Math.max(30 * dt, Math.abs(c) * 6 * dt);
    c = clamp(c, -lim, lim);
    if (c) { this.nudge(c); this.odo += c; this.err -= c; for (const h of this.hist) h.odo += c; }
    const cv = this.errV * Math.min(1, 8 * dt);
    if (cv) { const p = this.driver.veh; p.v = Math.max(0, p.v + cv); this.errV -= cv; for (const h of this.hist) h.v += cv; }
  }

  // ------------------------------------------------------------------ everything else on the road

  private applyGhosts(snap: Snap, ta: number) {
    const seen = new Set<number>();
    for (const t of snap.vehs) {
      seen.add(t[0]);
      this.upsert(t[0], { ta, seg: t[1], s: t[2], lat: t[3], v: t[4], lane: t[5], pend: t[6], sig: t[7], flags: t[8], state: t[9], alpha: t[10], crashAng: t[11] });
    }
    for (const r of snap.rigs) {
      seen.add(r.id);
      this.names.set(r.id, r.name);
      this.meta.set(r.id, [r.id, VTYPES.indexOf('player'), 0, r.trailers]);
      const g = this.upsert(r.id, { ta, seg: r.seg, s: r.s, lat: r.lat, v: r.v, lane: r.lane, pend: r.pend, sig: r.sig, flags: r.flags, state: r.state, alpha: 1, crashAng: 0 });
      if (g && (g.v.trailers.length !== r.trailers.length || g.v.trailers.some((x, i) => x !== r.trailers[i]))) g.v.setTrailers(r.trailers);
      // another driver on a police shift: their one ship is the patrol car
      if (g && (g.v.livery === 'patrol') !== !!r.patrol) this.sim.dress(g.v, r.patrol ? 'patrol' : 'truck');
    }
    // a ship left out of a snapshot is kept, dead-reckoned, for a few snapshots' worth of time at the authority's
    // snapshot rate: the authority thins the ones further out (#53); one gone for longer than that has left the rig's
    // surroundings or the world, and the authority has forgotten telling us about it, so its details come again
    for (const [id, g] of this.ghosts) if (!seen.has(id) && ta - g.last.ta > this.linger) { g.v.dead = true; this.ghosts.delete(id); this.meta.delete(id); this.names.delete(id); }
  }

  private upsert(id: number, smp: Sample): Ghost | null {
    let g = this.ghosts.get(id);
    if (!g) {
      const m = this.meta.get(id), seg = this.segs[smp.seg];
      if (!m || !seg) return null;
      const type = (VTYPES[m[1]] ?? 'van') as VType;
      const v = this.sim.traffic.add(type, seg, Math.min(smp.s, seg.len), smp.lane, smp.v);
      v.ghost = true; v.id = id; v.variant = m[2]; v.setTrailers(m[3]); v.lat = smp.lat; v.alpha = smp.alpha; v.pumpDone = true;
      v.resetTrail();
      g = { v, last: smp };
      this.ghosts.set(id, g);
    }
    g.last = smp;
    return g;
  }

  /** every ship guessed forward to the client's own time, eased towards each new estimate */
  private placeGhosts(dt: number) {
    const net = this.sim.net;
    for (const g of this.ghosts.values()) {
      const L = g.last, v = g.v;
      let seg = this.segs[L.seg], s = L.s + L.v * clamp(this.ct - L.ta, 0, 1), lat = L.lat;
      if (s > seg.len) { const q = net.place(seg, s); seg = q.seg; s = Math.min(q.s, q.seg.len); }
      const same = v.seg === seg;
      if (same && Math.abs(s - v.s) < 80) {
        const fwd = v.s + L.v * dt;
        s = fwd + (s - fwd) * Math.min(1, 6 * dt);
        lat = v.lat + (lat - v.lat) * Math.min(1, 10 * dt);
      }
      const jump = !same || Math.abs(s - v.s) > 200;
      v.latVel = same && dt > 0 ? (lat - v.lat) / dt : 0;
      v.seg = seg; v.s = s; v.lat = lat; v.v = L.v; v.lane = L.lane; v.pend = L.pend === NO_PEND ? null : L.pend; v.sig = L.sig;
      v.braking = !!(L.flags & FLAG.braking); v.hazard = !!(L.flags & FLAG.hazard); v.siren = !!(L.flags & FLAG.siren);
      v.smoke = !!(L.flags & FLAG.smoke); v.emergency = !!(L.flags & FLAG.emergency); v.beacons = !!(L.flags & FLAG.beacons);
      v.state = VSTATES[L.state] ?? 'drive'; v.alpha = L.alpha; v.crashAng = L.crashAng;
      v.dead = false;
      const pose = seg.path.at(s, lat);
      v.x = pose.x; v.y = pose.y; v.h = pose.h + Math.atan2(v.latVel, Math.max(v.v, 60));
      if (jump) v.resetTrail(); else v.pushTrail();
    }
  }

  /** the vehicle with authority id `id` in this world: the own rig or a ghost */
  vehicle(id: number): Veh | null {
    if (id === this.driver.veh.id) return this.driver.veh;
    return this.ghosts.get(id)?.v ?? null;
  }

  private applyIncidents(snap: Snap) {
    const list = this.sim.inc.list, live = new Set<number>();
    for (const r of snap.incs) {
      live.add(r.id);
      let inc = this.incs.get(r.id);
      if (!inc) {
        inc = {
          id: r.id, kind: r.kind, seg: this.segs[r.seg], cas: [], lanes: [], shoulder: false, phase: 'stopping', t: 0, stopT: 0,
          front: 0, rear: 0, policeAt: 0, towAt: 0, police: null, tow: null, policeHere: false, towHere: false,
          repairT: 0, repairDur: 0, clearT: 0, withPlayer: false, blocks: [], done: false, waited: 0, waitFor: null, officer: null,
        };
        this.incs.set(r.id, inc); list.push(inc);
      }
      this.fill(inc, r);
    }
    for (const [id, inc] of this.incs) if (!live.has(id)) { this.unblock(inc); inc.done = true; this.incs.delete(id); }
    this.sim.inc.list = list.filter((i) => !i.done);
  }

  private fill(inc: Incident, r: IncRec) {
    inc.seg = this.segs[r.seg]; inc.kind = r.kind; inc.lanes = r.lanes; inc.shoulder = r.shoulder; inc.phase = r.phase as Incident['phase'];
    inc.front = r.front; inc.rear = r.rear; inc.policeHere = r.policeHere; inc.towHere = r.towHere; inc.repairT = r.repairT; inc.withPlayer = r.withPlayer;
    inc.cas = r.cas.map((id) => this.vehicle(id)).filter((v): v is Veh => !!v);
    inc.police = r.police ? this.vehicle(r.police) : null; inc.tow = r.tow ? this.vehicle(r.tow) : null;
    this.unblock(inc);
    inc.blocks = r.blocks.map(([si, lane, s0, s1]): Block => ({ seg: this.segs[si], lane, s0, s1, inc }));
    for (const b of inc.blocks) b.seg.blocks.push(b);
  }

  private unblock(inc: Incident) {
    for (const b of inc.blocks) { const i = b.seg.blocks.indexOf(b); if (i >= 0) b.seg.blocks.splice(i, 1); }
    inc.blocks = [];
  }

  private applyPax(pax: number[]) {
    const lbs = this.sim.net.laybys;
    for (let i = 0; i < lbs.length && i < pax.length; i++) {
      if (lbs[i].waiting !== pax[i]) { lbs[i].waiting = pax[i]; this.sim.events.push({ kind: 'paxChanged', layby: lbs[i] }); }
    }
  }

  /**
   * The player has left the title screen: take up the world's mode, and return the job board to show if the rig is
   * docked with the board open (the authority opened it when the driver first joined).
   */
  start(): Extract<SimEvent, { kind: 'board' }> | null {
    this.driver.st.mode = this.authorityMode;
    return this.authorityMode === 'board' ? this.lastBoard : null;
  }
  /** the Police HQ desk to show once the player has left the title screen, if the rig stands at it (#60) */
  heldDesk(): Extract<SimEvent, { kind: 'hqDesk' }> | null { return this.driver.pstate === 'hq' ? this.lastDesk : null; }

  /** the station a driver's rig is docked at, as the authority last said */
  station(): Station | null { return this.driver.station; }
}
