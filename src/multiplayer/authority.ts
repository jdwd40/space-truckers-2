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
import { Sim, STEP, DEADLINE, CORRIDOR_DEADLINE, newDriverState, type Driver, type DriverState, type SimEvent } from '../sim/sim';
import { CHECKPOINT_VERSION, type ArrestCase, type Checkpoint, type EndedStop, type Outcome, type SeatState, type WorldState, type WorldSystem } from './lifecycle';
import { ColonyEconomy, type Economy } from '../economy';
import { Freight, FREIGHT, type Contract } from '../freight';
import { COLONIES } from '../colonies';
import { marketWire, type Landed, type MarketWire } from '../market';
import { HAUL, Hauliers } from '../hauliers';
import { Patrols, type Officer } from '../patrols';
import { money, rankOf, type Job } from '../sim/rules';
import { ARREST } from '../arrest';
import { Crime } from '../crime';
import { Intel } from '../intel';
import { STOP, stopKey, Stops, type StopRecord } from '../stops';
import { Inspect, type Aboard } from '../inspect';
import { Dispatch } from '../dispatch';
import { Duty, newBook, type Counted, type DutyAccount, type DutyBook } from '../duty';
import { Pursuits, type Pursuit, type PursuitEnd } from '../pursuit';
import { Support } from '../support';
import { CAMERA } from '../sim/sightings';
import { SPEEDS } from '../speeds';
import { declarationOf, contactsFor, Underworld, type Load, type ShadyViewer } from '../underworld';
import { careerOf, newWork, promotion } from '../sim/career';
import { FLEET, fleetFor, fleetVehicle, lockedReason, rankName, type OfficerStanding } from '../sim/fleet';
import { needsLights } from '../sim/patrol';
import type { Seg } from '../network';
import { isAcross, type Veh } from '../traffic';
import type { Incident } from '../incidents';
import { INTEREST, selectInterest } from './interest';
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
  /** AI hauliers in the world (default `HAUL.fleet`); 0 for a world only drivers supply */
  hauliers?: number;
  /** illegal work on offer (#63, default true) */
  underworld?: boolean;
  /** tests only: the random numbers illegal offers are drawn from, in place of secure ones (`Underworld`) */
  underworldEntropy?: () => number;
  /** tests only: the random numbers AI drivers' identities are drawn from, in place of secure ones (`Crime`, #64) */
  crimeEntropy?: () => number;
  /** tests only: the random numbers plates and reports are drawn from, in place of secure ones (`Intel`, #65) */
  intelEntropy?: () => number;
  /** where scanner readings get their random numbers (#67); only tests pass one */
  inspectEntropy?: () => number;
  /** the share of AI cargo ships that speed (#65, default `INTEL.speeders`) */
  speeders?: number;
  /** AI patrol units in the world (#62, default `PATROL_AI.fleet`); 0 for the random police ships of solo play */
  patrols?: number;
  /** fill the roads with traffic before anyone joins (default true) */
  populate?: boolean;
  /** world seconds a disconnected driver keeps their admission slot (ADR 0002 `gracePeriodSeconds`) */
  graceSeconds?: number;
}

/** who a seat is: an account's public name and where its rig first appears */
export interface SeatProfile {
  name: string; money?: number; station?: string;
  /** the trucker career's underworld standing (#63); like money, it is read once, when the seat is made */
  underworld?: number;
  /** the officer career's standing, for the HQ desk's fleet (#60) */
  officer?: OfficerStanding;
  /** the department vehicle issued for a shift under way: the driver rejoins on duty, at the HQ desk */
  duty?: string | null;
}

interface Queued { seq: number; tick: number; a: Action }

/** controls that change nothing in the world, so do not show anybody at work (#72) */
const IDLE: ReadonlySet<string> = new Set(['stopPlaces', 'pin', 'dismiss', 'handOver']);
/** controls that may be taken and still leave everything as it was (#72) */
const BY_EFFECT: ReadonlySet<string> = new Set(['speed', 'brake', 'lane', 'waypoint', 'policy']);
/** an officer's standing from outside */
const standingFrom = (o: OfficerStanding): OfficerStanding => ({ rank: Math.max(0, Math.floor(o.rank)), reputation: Math.floor(o.reputation), funds: Math.floor(o.funds ?? 0), work: { ...newWork(), ...o.work } });

/** a standing from outside, as a whole number from 0 up */
const standingOf = (n: number | undefined) => (typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0);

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
  /** ships whose fixed details this connection has been sent, by the snapshot number they were last in (#53) */
  known = new Map<number, number>();
  /** the job board on offer, for checking an accepted job */
  offered: Job[] | null = null;
  /** the illegal work this driver has been shown at the board they stand at (#63) */
  shady: Job[] = [];
  /** underworld standing: never below 0. Null for a seat kept before #63, until its driver joins */
  standing: number | null = null;
  /** the standing last sent on this connection */
  standingSent: number | null = null;
  /** the delivery summary the open board came with, kept through its refreshes (#57) */
  boardResult: unknown = null;
  /** the version of the public market this connection was last sent (#58) */
  marketV = 0;
  /** the sightings this connection was last sent (#65), and the version of the list they were made from */
  intelV = 0; intelSig = '';
  /** the inspection as last sent (#67) */
  inspectSig = '';
  /** the pursuits as last sent (#69); null before the first */
  pursuitSig: string | null = null;
  /** the version of the roadblocks this connection was last sent (#70) */
  blocksV = 0;
  /** the traffic stop this connection was last shown (#66), and the tick until which it is still shown once ended */
  stopId = 0; stopUntil = 0;
  /** the dispatch calls this connection was last sent (#71), as text: sent again only when it differs */
  dispatchSig = '';
  /** the duty statement this connection was last sent (#72), as text; empty when none was, or its shift is long over */
  statementSig = '';
  /** the last speed camera fine (see `SeatState.camera`), and those of this tick not yet settled */
  camera: { id: string; odo: number } | null = null;
  cameraFines: { id: string; speed: number; limit: number }[] = [];
  /** see `SeatState.ended` (#68) */
  ended: EndedStop[] = [];
  /** see `SeatState.book` and `SeatState.counted` (#72) */
  book: DutyBook = newBook(); counted: Counted = {};
  /** the officer career's standing, as the server last told it (#60) */
  officer: OfficerStanding = { rank: 0, reputation: 0, funds: 0, work: newWork() };
  /** ranks gained on arriving at the HQ desk this time (#73) */
  promoted: string[] = [];
  /** `officer` came from the books, and has been kept in step since: a later connection does not replace its pay and reputation (#72) */
  officerKnown = false;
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
  /** the world tick this seat's grace period ends at, while disconnected; null when it has none left (#49) */
  graceUntil: number | null = null;
  /** the stored contract the driver's job is */
  contractId: string | null = null;
  /** money as last committed: a change since is an outcome to commit */
  moneySeen = 0;
  /** counts saved changes (see `SeatState.rev`) */
  rev = 0;
  constructor(public readonly key: string, public readonly name: string, public readonly driver: Driver) {}
  get vid(): number { return this.driver.veh.id; }
}

/** how often a job board left open is checked against the market and sent again if its rows changed: 5 s of world time (#57) */
export const BOARD_REFRESH_TICKS = Math.round(5 / STEP);

/** what `receive` concluded about one client frame */
export type ReceiveResult = { ok: true } | { ok: false; code: RefusalCode; close: boolean };

export class Authority {
  readonly sim: Sim;
  /** completed steps */
  tick = 0;
  readonly snapshotHz: number;
  private seats = new Map<string, Seat>();
  private segIndex = new Map<Seg, number>();
  private lastSnapTick = -1;
  /** one-time outcomes for the host to commit (#49) */
  private outcomes: Outcome[] = [];
  /** world milliseconds of quiet time not yet a whole tick */
  private quietCarryMs = 0;
  /** traffic stood still through quiet steps and is drawn afresh on waking */
  private trafficStale = false;
  /** the public market (#58) as last built, with a version that goes up when it changes */
  private market: { wire: MarketWire; sig: string; v: number } | null = null;
  private systems: WorldSystem[] = [];
  readonly graceTicks: number;
  /** colony stocks (#56): advanced every tick and in quiet steps, kept in checkpoints under the name `colonies` */
  readonly economy: Economy;
  /** the freight market (#57): every online job board, contract, reservation and settlement; kept as `freight` */
  readonly freight: Freight;
  /** AI hauliers (#59): they supply the colonies through the same market; kept as `hauliers` */
  readonly hauliers: Hauliers;
  /** illegal work (#63): its offers, kept as `underworld`; its contracts are the freight market's. Null where it is switched off */
  readonly underworld: Underworld | null;
  /** what each AI cargo ship carries and what kind of driver it has (#64): server only, kept as `crime` */
  readonly crime: Crime;
  /** AI patrol units and backup calls (#62): kept as `patrols` */
  readonly patrols: Patrols;
  /** sightings, registrations and speed cameras (#65): kept as `intel` */
  readonly intel: Intel;
  /** traffic stops (#66): kept as `stops` */
  readonly stops: Stops;
  /** roadside inspections (#67): kept as `inspect` */
  readonly inspect: Inspect;
  /** dispatch calls (#71): kept as `dispatch` */
  readonly dispatch: Dispatch;
  /** duty pay and conduct (#72): kept as `duty`, each officer's books in their seat */
  readonly duty: Duty;
  /** pursuit and escape (#69): kept as `pursuits` */
  readonly pursuits: Pursuits;
  /** pursuit support (#70): AI units, roadblocks and the immobiliser; kept as `support`, with nothing in it saved */
  readonly support: Support;

  readonly seed: number;

  constructor(opts: AuthorityOptions = {}) {
    this.seed = opts.seed ?? 1;
    this.sim = new Sim({ seed: this.seed, roadworks: opts.roadworks ?? true });
    this.sim.net.segs.forEach((s, i) => this.segIndex.set(s, i));
    this.snapshotHz = opts.snapshotHz ?? 20;
    this.graceTicks = Math.round((opts.graceSeconds ?? 120) / STEP);
    const colonies = new ColonyEconomy();
    this.economy = colonies.economy;
    this.addSystem(colonies);
    const net = this.sim.net;
    this.freight = new Freight(this.economy, {
      legal: this.sim.legalRoutes, corridor: (a, b) => !!net.corridor(a, b), deadline: DEADLINE, corridorDeadline: CORRIDOR_DEADLINE,
    }, { seed: this.seed });
    this.addSystem(this.freight);
    this.hauliers = new Hauliers(this.freight, this.sim, () => this.worldMs(), opts.hauliers);
    this.addSystem(this.hauliers);
    this.underworld = opts.underworld === false ? null : new Underworld(this.freight, opts.underworldEntropy);
    if (this.underworld) this.addSystem(this.underworld);
    // before the roads are filled: with a roster, no police ship is drawn at random
    this.patrols = new Patrols({ net, traffic: this.sim.traffic, inc: this.sim.inc, legal: this.sim.legalRoutes, officers: () => this.officers() }, () => this.worldMs(), opts.patrols);
    this.addSystem(this.patrols);
    // before the roads are filled, so that the first ships have identities too
    this.crime = new Crime({ net, traffic: this.sim.traffic, hauliers: this.hauliers, patrols: this.patrols, officers: () => this.officers().filter((o) => o.road).map((o) => o.veh) }, () => this.worldMs(), opts.crimeEntropy);
    this.addSystem(this.crime);
    this.sim.cameraStops = false;
    this.intel = new Intel({
      net, traffic: this.sim.traffic, hauliers: this.hauliers, crime: this.crime, officers: () => this.officers(),
      drivers: () => [...this.seats.values()].map((s) => {
        const d = s.driver, job = d.st.job;
        return { key: s.key, name: s.name, veh: d.veh, road: !d.held && d.st.mode === 'drive', officer: !!d.duty, dest: job?.to ?? null };
      }),
      crossed: (key, cam, speed, limit) => this.crossed(key, cam.id, speed, limit),
    }, () => this.worldMs(), this.seed, opts.intelEntropy, opts.speeders);
    this.addSystem(this.intel);
    // in multiplayer only an officer's order stops a driver (#66)
    this.sim.policeStops = false;
    this.stops = new Stops({
      net, traffic: this.sim.traffic, crime: this.crime, officers: () => this.officers(),
      drivers: () => [...this.seats.values()].map((s) => ({ key: s.key, veh: s.driver.veh, road: !s.driver.held && s.driver.st.mode === 'drive' && s.driver.pstate !== 'docked', officer: !!s.driver.duty, docking: s.driver.pstate === 'docking' || s.driver.pstate === 'docked' })),
      dockS: this.sim.dockS, ended: (r, v) => this.stopEnded(r, v), left: (r) => this.driverLeft(r),
      holdsSlot: (key) => this.holdsSlot(key),
      onDuty: (key) => !!this.seats.get(key)?.driver.duty,
      evidence: (key, ship) => ({
        lookups: this.intel.lookupsOf(key).filter((l) => l.ship === ship).map((l) => ({ atMs: l.atMs, plate: l.plate })),
        sightings: this.intel.sightingsFor(key).filter((s) => s.pinned).map((s) => ({ ...s, desc: { ...s.desc } })),
      }),
    }, () => this.worldMs());
    this.addSystem(this.stops);
    this.inspect = new Inspect({
      stops: this.stops, officers: () => this.officers(), nameOf: (key) => this.seats.get(key)?.name ?? '', vehicleOf: (key) => this.seats.get(key)?.driver.duty?.vehicle ?? '',
      deepScanner: (key) => !!fleetVehicle(this.seats.get(key)?.driver.duty?.vehicle ?? '')?.deepScan,
      units: () => this.patrols.states().map((u) => this.patrols.vehOf(u.id)).filter((v): v is Veh => !!v),
      aboard: (r, v) => this.aboard(r, v), registration: (v) => this.intel.registrationOf(v),
    }, () => this.worldMs(), opts.inspectEntropy);
    this.addSystem(this.inspect);
    this.dispatch = new Dispatch({
      net, traffic: this.sim.traffic, inc: this.sim.inc, works: this.sim.works,
      officers: () => this.officers().map((o) => { const s = this.seats.get(o.key)!; return { ...o, name: s.name, connected: s.connected, pace: fleetVehicle(s.driver.duty?.vehicle ?? '')?.sceneWork ?? 1 }; }),
      unitOf: (v) => this.patrols.unitOf(v)?.id ?? null,
      driverOf: (v) => [...this.seats.values()].find((s) => s.driver.veh === v)?.key ?? null,
      served: (key, s) => { this.seats.get(key)?.ev.push({ kind: 'service', call: s.id, type: s.type, tookS: s.tookS }); this.duty.served(key, s); },
      tell: (key, msg) => this.seats.get(key)?.ev.push({ kind: 'toast', msg, color: '#ffd27a', dur: 4500 }),
    }, () => this.worldMs());
    this.addSystem(this.dispatch);
    this.duty = new Duty({
      accounts: () => [...this.seats.values()].map((s) => this.account(s)),
      account: (key) => { const s = this.seats.get(key); return s ? this.account(s) : null; },
      commit: (e) => { this.seats.get(e.key)!.rev++; this.outcomes.push({ t: 'duty', tick: this.tick, ...e }); },
      touched: (key) => { const s = this.seats.get(key); if (s) s.rev++; },
      tell: (key, msg, good) => this.seats.get(key)?.ev.push({ kind: 'toast', msg, color: good ? '#7ff0c0' : '#ffb4b4', dur: 5000 }),
      stops: () => this.stops.records(), working: (id) => this.inspect.working(id),
      found: (id) => {
        const done = this.inspect.recordOf(id)?.done ?? [], did = (c: string) => done.some((d) => d.check === c);
        return { grounds: this.inspect.groundsOf(id).length > 0, heavy: done.some((d) => d.code === 'heavy'), deep: did('deep'), complete: did('papers') && did('cargo') && (did('scan') || did('deep')) };
      },
      present: (id) => {
        const r = this.stops.record(id), v = this.stops.vehicle(id), who = r?.target.kind === 'driver' ? this.seats.get(r.target.key) : null;
        return !!v && v.state !== 'crashed' && (who ? who.connected && !who.driver.held : true);
      },
      backupComing: (key) => { const s = this.patrols.statusFor(key)?.state; return s === 'pending' || s === 'assigned'; },
    }, () => this.worldMs());
    this.addSystem(this.duty);
    this.sim.onContact = (d, what, atFault, ship) => { const s = [...this.seats.values()].find((x) => x.driver === d); if (s) this.duty.contact(s.key, what, atFault, ship); };
    this.pursuits = new Pursuits({
      net, traffic: this.sim.traffic, crime: this.crime, stops: this.stops, officers: () => this.officers(),
      units: () => this.patrols.states().map((u) => this.patrols.vehOf(u.id)).filter((v): v is Veh => !!v && !v.dead),
      // (a driver who is not connected is away: a rig braking to a stand because its driver dropped out is nobody giving up)
      drivers: () => [...this.seats.values()].map((s) => {
        const d = s.driver, v = d.veh;
        return { key: s.key, veh: v, road: s.connected && !d.held && d.st.mode === 'drive' && d.pstate !== 'docked', officer: !!d.duty, stuck: d.st.fuel <= 0 || d.atClosedDock(), wrecked: v.state === 'crashed' || v.state === 'broken' };
      }),
      holdsSlot: (key) => this.holdsSlot(key),
      found: (stop) => this.inspect.groundsOf(stop).length > 0,
      over: (key, target) => target.kind === 'driver' && !!this.seats.get(target.key)?.ended.some((e) => e.id === key),
      ended: (p, how, charge, v, stopped) => this.pursuitEnded(p, how, charge, v, stopped),
    }, () => this.worldMs());
    this.addSystem(this.pursuits);
    this.support = new Support({
      net, pursuits: this.pursuits, patrols: this.patrols,
      casualties: () => this.sim.inc.list.filter((i) => !i.done).flatMap((i) => i.cas),
      officers: () => this.officers().map((o) => { const f = fleetVehicle(this.seats.get(o.key)?.driver.duty?.vehicle ?? ''); return { ...o, roadblock: !!f?.roadblock, immobiliser: !!f?.immobiliser }; }),
      cars: () => [...this.officers().filter((o) => o.road).map((o) => o.veh), ...this.patrols.states().map((u) => this.patrols.vehOf(u.id)).filter((v): v is Veh => !!v && !v.dead)],
      tell: (key, msg) => this.seats.get(key)?.ev.push({ kind: 'toast', msg, color: '#ffd27a', dur: 6000 }),
      steerIn: (key) => this.seats.get(key)?.driver.laneChange(1),
      standStill: (key) => { const st = this.seats.get(key)?.driver.st; if (st && st.mode === 'drive') { st.braking = true; st.speedSet = 0; } },
    }, () => this.worldMs());
    this.addSystem(this.support);
    this.sim.onCollision = (d, atFault) => { if (atFault) { const s = [...this.seats.values()].find((x) => x.driver === d); if (s) this.pursuits.collided(s.key); } };
    if (opts.populate !== false) this.sim.populate();
    // every job board a driver sees here is the market's: real spare stock to real room, quoted at the stocks of the day
    this.sim.jobs = (d, st) => this.freight.board(st.id, {
      rank: rankOf(d.st.earned), first: d.st.deliveries === 0, nowMs: this.worldMs(),
      key: [...this.seats.values()].find((s) => s.driver === d)?.key,
    });
  }

  seat(key: string): Seat | undefined { return this.seats.get(key); }
  /**
   * The officer career as the server read it when the connection was opened. What has been paid, lost or earned since
   * then is in the seat already, so once the seat has its own only a higher rank is taken from it: rank is never lost,
   * and the figures may have been read just before a promotion was saved (#73).
   */
  private standing(seat: Seat, from: OfficerStanding): void {
    const o = standingFrom(from);
    seat.officer = seat.officerKnown ? { ...seat.officer, rank: Math.max(seat.officer.rank, o.rank) } : o; seat.officerKnown = true;
  }
  /** the books refused this officer's promotion: the seat goes back to what they hold, and so does the desk it is at (#73) */
  correctOfficer(key: string, from: OfficerStanding): void {
    const seat = this.seats.get(key);
    if (!seat) return;
    seat.officer = standingFrom(from); seat.promoted = []; seat.rev++;
    if (seat.driver.pstate === 'hq') seat.ev.push({ kind: 'hqDesk', desk: this.desk(seat) });
  }
  /** a seat as the duty books see it (#72) */
  private account(s: Seat): DutyAccount { return { key: s.key, book: s.book, standing: s.officer, counted: s.counted, onDuty: !!s.driver.duty, connected: s.connected }; }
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
      seat.moneySeen = st.money;
      seat.standing = standingOf(profile.underworld);
      // the standing first: the desk a rejoining officer is parked at is offered with it
      if (profile.officer) this.standing(seat, profile.officer);
      this.seats.set(key, seat);
      const hq = this.sim.net.policeHQs[0];
      if (profile.duty && fleetVehicle(profile.duty) && hq) {
        // a shift the career records but no kept seat carries (a world started afresh): back in the patrol car at the
        // HQ desk, the truck parked there. Its tank was never kept apart from the seat, so it is the new seat's (full);
        // a seat kept by #49 comes back through `restore`, with the tank it was parked with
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
    if (seat.driver.held) this.release(seat);
    if (profile.officer) this.standing(seat, profile.officer);
    seat.standing ??= standingOf(profile.underworld);
    seat.standingSent = null;
    seat.connected = true; seat.ready = false; seat.graceUntil = null; seat.rev++;
    seat.lastSeq = 0; seat.acked = 0; seat.queue = []; seat.lastTick = 0; seat.replies = []; seat.known.clear(); seat.routeSig = ''; seat.marketV = 0; seat.blocksV = 0; seat.intelV = 0; seat.intelSig = ''; seat.inspectSig = ''; seat.dispatchSig = ''; seat.statementSig = ''; seat.pursuitSig = null;
    seat.tokens = LIMITS.inputBurst; seat.refusals = 0;
    // a board still open is shown again to the new connection; so is the HQ desk the rig is standing at
    if (seat.driver.st.mode === 'board' && seat.driver.station && !seat.ev.some((e) => e.kind === 'board')) {
      seat.driver.openFirstBoard(); this.collect(seat);
    }
    if (seat.driver.pstate === 'hq' && !seat.ev.some((e) => e.kind === 'hqDesk')) seat.ev.push({ kind: 'hqDesk', desk: this.atDesk(seat) });
    return this.welcome(seat);
  }

  /**
   * The connection for `key` has closed (#49, ADR 0002). The seat keeps its admission slot for the grace period
   * (`leaving` gives it up), and the rig comes off the road where it is, keeping its cargo, fuel and contract: at once,
   * or as soon as a crash or breakdown it is part of has been cleared. Nothing is paid, charged or cancelled.
   */
  disconnect(key: string, leaving = false) {
    const seat = this.seats.get(key);
    if (!seat || !seat.connected) return;
    seat.connected = false; seat.queue = []; seat.replies = []; seat.ev = [];
    seat.graceUntil = leaving ? null : this.tick + this.graceTicks;
    seat.rev++;
    const st = seat.driver.st;
    if (st.mode === 'drive') { st.braking = true; st.speedSet = 0; }
    this.holdIfFree(seat);
  }

  /** whether `key` holds an admission slot: connected, or disconnected within its grace period */
  holdsSlot(key: string): boolean {
    const seat = this.seats.get(key);
    return !!seat && (seat.connected || (seat.graceUntil !== null && this.tick < seat.graceUntil));
  }
  /**
   * Officers on duty who still hold a place in the world (#62): the patrol roster drops the call of anyone not listed.
   * `road` is false while the car is off the road or standing at a desk.
   */
  officers(): Officer[] {
    const out: Officer[] = [];
    for (const seat of this.seats.values()) {
      const d = seat.driver;
      if (!d.duty || d.veh.livery !== 'patrol' || !this.holdsSlot(seat.key)) continue;
      out.push({ key: seat.key, veh: d.veh, road: !d.held && d.pstate === 'drive' && d.st.mode === 'drive' });
    }
    return out;
  }
  /** admission slots in use */
  slotCount(): number { let n = 0; for (const k of this.seats.keys()) if (this.holdsSlot(k)) n++; return n; }

  /**
   * Whether the world can go quiet (ADR 0002): nobody connected, every grace period over, and every rig held (a crash or
   * breakdown with a driver in it is still being cleared at full rate).
   */
  isQuiet(): boolean {
    for (const seat of this.seats.values()) {
      if (seat.connected || !seat.driver.held || this.holdsSlot(seat.key)) return false;
    }
    return true;
  }

  /** a later system to advance in quiet steps and keep in checkpoints */
  addSystem(sys: WorldSystem) { this.systems.push(sys); }

  /**
   * Advance the quiet world by `ms` world milliseconds in one go (#49): the clock, contract clocks of held rigs,
   * signal phases, lay-by passengers and the later systems. No driving frame is replayed. Traffic and incidents without
   * a driver stand still here and are drawn afresh on waking (their positions may differ; nothing owed depends on
   * them). One long step and many short ones give the same clock, contracts and outcomes.
   */
  quietStep(ms: number) {
    if (!(ms > 0)) return;
    const stepMs = Math.round(STEP * 1000);
    const total = this.quietCarryMs + Math.round(ms);
    const ticks = Math.floor(total / stepMs);
    this.quietCarryMs = total - ticks * stepMs;
    if (!ticks) return;
    // taken a beat of the AI hauliers at a time (#59), so stock is used, delivered and claimed in the order it happens
    // however long the step is
    const beat = HAUL.beatMs / stepMs;
    for (let left = ticks; left > 0;) {
      const n = Math.min(left, beat - (this.tick % beat));
      this.quietTicks(n, stepMs);
      left -= n;
    }
    this.trafficStale = true;
  }

  private quietTicks(ticks: number, stepMs: number) {
    const dt = ticks * STEP;
    this.tick += ticks;
    this.sim.clk += dt;
    for (const d of this.sim.drivers) if (d.st.job && d.held) d.st.job.elapsed += dt;
    for (const seat of this.seats.values()) this.checkContractClock(seat);
    for (const sig of this.sim.net.signals) sig.t += dt;
    for (const lb of this.sim.net.laybys) if (lb.refillT > 0) { lb.refillT -= dt; if (lb.refillT <= 0) lb.waiting = 1 + this.sim.rng.int(3); }
    for (const sys of this.systems) sys.quietStep?.(ticks * stepMs);
    for (const seat of this.seats.values()) if (seat.graceUntil !== null && this.tick >= seat.graceUntil) { seat.graceUntil = null; seat.rev++; }
  }

  /** the first join after a quiet period: the traffic, which stood still, is drawn afresh around the rigs */
  wake() {
    if (!this.trafficStale) return;
    this.trafficStale = false;
    const tr = this.sim.traffic, inc = this.sim.inc;
    // incidents without a driver go, with their lane closures (as when they clear); roadworks stay
    const kept = inc.list.filter((i) => i.withPlayer);
    for (const i of inc.list) {
      if (i.withPlayer) continue;
      for (const b of i.blocks) { const k = b.seg.blocks.indexOf(b); if (k >= 0) b.seg.blocks.splice(k, 1); }
      i.blocks.length = 0;
      i.done = true;
    }
    inc.list = kept;
    // the traffic goes, and with it whatever it held: places on the road and dock departure turns
    const keep = new Set(tr.vs.filter((v) => v.isPlayer));
    for (const i of kept) for (const v of [...i.cas, i.police, i.tow]) if (v) keep.add(v);
    for (const v of tr.vs) if (!keep.has(v)) v.dead = true;
    tr.vs = tr.vs.filter((v) => keep.has(v));
    for (const [sv, v] of tr.leaving) if (v && !keep.has(v)) tr.leaving.set(sv, null);
    tr.burst = tr.burst.map(() => 0);
    for (const seg of this.sim.net.segs) seg.veh = seg.veh.filter((v) => keep.has(v));
    // named freight trips (#59) go back on the road where they have got to, and the rest is drawn around them
    // identities of the ships that went: engaged ones are kept, the rest dropped (#64)
    this.crime.wake();
    this.hauliers.wake();
    this.patrols.wake();
    this.stops.wake();
    this.dispatch.wake();
    this.pursuits.wake();
    this.support.wake();
    this.sim.populate();
  }

  /** outcomes since the last call, for the host to commit in order */
  drainOutcomes(): Outcome[] { return this.outcomes.splice(0); }

  /** world time in milliseconds */
  worldMs(): number { return Math.round(this.tick * STEP * 1000); }

  /** take a disconnected seat's rig off the road unless a crash or breakdown still involves it */
  private holdIfFree(seat: Seat) {
    const d = seat.driver;
    if (d.held || seat.connected || d.veh.state === 'crashed' || this.sim.inc.playerIncident(d.veh)) return;
    this.sim.holdDriver(d);
    seat.rev++;
  }

  /** the room a rig put back against the traffic keeps from any ship on its strip */
  static readonly ROOM = 20;

  /** put a held rig back on the road for its returning driver, standing, clear of any ship at its place */
  private release(seat: Seat) {
    const d = seat.driver, p = d.veh;
    this.sim.releaseDriver(d);
    if (d.pstate === 'docked' && d.station) { this.clearOfRigs(p, d.station.dep); return; }
    // standing at the HQ desk: it stays at the desk (#60)
    if (d.pstate === 'hq') return;
    // against the traffic (#61) the car is on the opposite carriageway's ground: look at the space it really takes up
    // there, and if a ship now stands in it, put the car back along its strip, the way it came, to the first clear place
    if (isAcross(p)) {
      const tr = this.sim.traffic, B = p.seg;
      const free = (s: number) => {
        const at = B.path.at(s, p.lat), q = tr.acrossAt(B, at.x, at.y);
        if (!q) return false;
        // the car covers q.s .. q.s + its length of that carriageway, with room to spare at either end
        return !q.seg.veh.some((o) => {
          if (o === p || o.dead) return false;
          const [b0, b1] = tr.spanOf(o, true);
          return q.lat - p.w / 2 < b1 && q.lat + p.w / 2 > b0 && o.s > q.s - Authority.ROOM && o.s - o.totLen < q.s + p.totLen + Authority.ROOM;
        });
      };
      if (free(p.s)) return;
      for (let back = 4; back <= 400 && p.s - back > p.totLen; back += 4) {
        if (!free(p.s - back)) continue;
        p.s -= back; p.prevSeg = B; p.prevS = p.s; p.enterS = p.s; p.resetTrail();
        seat.epoch++;
        return;
      }
      return;
    }
    const clear = (seg: Seg, s: number, lane: number, room = 40) => !seg.veh.some((o) => o !== p && !o.dead && o.lane === lane && s > o.s - o.totLen - room && s - p.totLen < o.s + room);
    // (the two parties to a traffic stop stand close: each comes back to the very place, not out into the running lanes)
    if (clear(p.seg, p.s, p.lane, this.stops.openFor(seat.key) ? 1 : 40)) return;
    for (let ahead = 0; ahead <= 6; ahead++) for (let lane = p.seg.lanes - 1; lane >= 0; lane--) {
      const s = Math.min(p.seg.len - 5, p.s + ahead * 60);
      if (!clear(p.seg, s, lane)) continue;
      p.s = s; p.lane = lane; p.lat = p.seg.laneLat(lane); p.pend = null;
      p.prevSeg = p.seg; p.prevS = s; p.enterS = s; p.resetTrail();
      seat.epoch++;
      this.stops.moved(seat.key);
      return;
    }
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
    const before = new Map<Seat, { deliveries: number; fines: number }>();
    for (const seat of this.seats.values()) {
      before.set(seat, { deliveries: seat.driver.st.deliveries, fines: seat.driver.st.fines });
      // warned or wanted (#69): no dock takes the ship, so it keeps its load and nothing is both delivered and taken.
      // The road ends at the dock, so it comes to a stand at the closed door, and that ends the pursuit as any stand does
      // So it is for a driver the police are holding: one stopped at a dock's door does not slip in while they wait
      const p = this.pursuits.suspect(seat.key), stop = p ? null : this.stops.openFor(seat.key);
      seat.driver.noDock = p ? (p.state === 'warning' ? 'The dock will not take you: the police have ordered you to stop' : 'The dock will not take you: you are wanted by the police')
        : stop && stop.officer !== seat.key && stop.state === 'stopped' ? 'The dock will not take you: the police are holding you' : null;
      // the immobiliser's hold (#70): gone the moment the pursuit is
      seat.driver.capV = p?.state === 'wanted' ? this.support.capOf(p.id) : null;
    }
    this.sim.step(STEP);
    this.tick++;
    for (const sys of this.systems) sys.step?.(STEP * 1000);
    this.sim.events.length = 0;
    for (const seat of this.seats.values()) {
      this.collect(seat);
      if (!seat.driver.held) this.track(seat, prev.get(seat)!);
      this.freightTick(seat);
      this.settle(seat, before.get(seat)!);
      this.settleCameras(seat);
      if (seat.promoted.length && seat.driver.pstate !== 'hq') seat.promoted = [];
      if (!seat.connected) this.holdIfFree(seat);
      if (seat.graceUntil !== null && this.tick >= seat.graceUntil) { seat.graceUntil = null; seat.rev++; }
    }
    if (this.tick % BOARD_REFRESH_TICKS === 0) { this.refreshMarket(); this.refreshBoards(); }
    // each outcome goes with its seat as it stands at the end of this tick
    for (let i = this.outcomes.length - 1; i >= 0 && !this.outcomes[i].seat; i--) this.outcomes[i].seat = this.seatState(this.outcomes[i].key)!;
  }

  /**
   * A job board left open is the market of a moment ago: every few seconds each driver standing at one is sent it again
   * if its rows have changed (a load taken by someone else, withdrawn, or newly on offer), an empty board included.
   */
  private refreshBoards() {
    for (const seat of this.seats.values()) {
      const d = seat.driver, st = d.st;
      if (!seat.connected || d.held || st.mode !== 'board' || !d.station || d.pstate !== 'docked' || st.job || !seat.offered || !this.sim.jobs) continue;
      const rows = this.sim.jobs(d, d.station);
      const sig = (jobs: Job[]) => jobs.map((j) => `${j.id}:${j.pay}:${j.locked ? 1 : 0}`).join('|');
      if (sig(rows) === sig(seat.offered) && sig(this.shadyRows(seat)) === sig(seat.shady)) continue;
      // the delivery summary the board opened with stays on it
      d.emit({ kind: 'board', station: d.station, jobs: rows, result: seat.boardResult as never });
      this.collect(seat);
    }
  }

  /**
   * The public market (#58), built from the books while anyone is connected. Every depot's offers are topped up and
   * withdrawn by the board's own rule first, so the map lists what a board could show; no stock is held by it.
   */
  private refreshMarket() {
    if (![...this.seats.values()].some((s) => s.connected)) return;
    for (const c of COLONIES) this.freight.refresh(c.station, this.worldMs());
    const wire = marketWire(this.economy, this.freight), sig = JSON.stringify(wire);
    if (sig !== this.market?.sig) this.market = { wire, sig, v: (this.market?.v ?? 0) + 1 };
  }

  /** money the driver's rules paid or charged this tick, as an outcome to commit once */
  private settle(seat: Seat, before: { deliveries: number; fines: number }) {
    const st = seat.driver.st;
    const delivered = st.deliveries > before.deliveries;
    const amount = Math.round(st.money - seat.moneySeen);
    if (!amount && !(delivered && seat.contractId)) return;
    seat.moneySeen += amount;
    const contractId = delivered ? seat.contractId : null;
    // the load lands at the destination dock as the pay is settled: stock, demand and wallet move in the same tick, once
    if (contractId) this.land(seat, contractId);
    const standing = contractId ? this.stand(seat, contractId, 'delivered') : {};
    if (delivered) seat.contractId = null;
    const reason = delivered ? 'delivery' : st.fines > before.fines ? 'fine' : amount > 0 ? 'fare' : 'services';
    const eventId = contractId ? `contract:${contractId}:delivered` : `drive:${seat.key}:${this.tick}`;
    this.outcomes.push({ t: 'money', key: seat.key, eventId, tick: this.tick, amount, reason, contractId, ...standing });
    seat.rev++;
  }

  /**
   * A driver's truck passed a speed camera too fast (#65). False for the crossing they were last fined for, met again: a
   * rig put back where it was a moment ago is still on that crossing.
   */
  private crossed(key: string, id: string, speed: number, limit: number): boolean {
    const seat = this.seats.get(key);
    if (!seat || seat.cameraFines.some((c) => c.id === id) || (seat.camera?.id === id && Math.abs(seat.odo - seat.camera.odo) < 1000)) return false;
    seat.cameraFines.push({ id, speed, limit });
    return true;
  }
  /** charge this tick's camera fines, each an outcome of its own, with the crossing kept in the seat it is committed with */
  private settleCameras(seat: Seat) {
    if (!seat.cameraFines.length) return;
    const d = seat.driver, st = d.st;
    for (const c of seat.cameraFines.splice(0)) {
      seat.camera = { id: c.id, odo: seat.odo }; seat.rev++;
      // an AI patrol already has them for this burst of speed: recorded, and not paid for twice
      if (d.pstate === 'pulled') continue;
      const fine = Math.min(CAMERA.fine, Math.max(0, Math.floor(st.money)));
      // the same burst of speed is not an AI patrol's to stop them for as well
      d.overT = -10;
      st.money -= fine; st.fines += fine; seat.moneySeen -= fine;
      if (fine) this.outcomes.push({ t: 'money', key: seat.key, eventId: `camera:${seat.key}:${c.id}:${this.tick}`, tick: this.tick, amount: -fine, reason: 'fine', contractId: null });
      seat.ev.push({ kind: 'camera', fine, speed: Math.round(c.speed), limit: SPEEDS[c.limit] });
    }
  }

  /** land a delivered load, and tell the board it opened what that did to the colony's stock (#58) */
  private land(seat: Seat, id: string) {
    const c = this.freight.contract(id);
    // an illegal load lands in no colony's stores, and says nothing about them
    if (c?.illicit) { this.freight.deliver(id, this.worldMs()); return; }
    const before = c && this.economy.stock(c.to, c.commodity).available;
    const qty = this.freight.deliver(id, this.worldMs());
    if (!c || before === null || !qty || !seat.boardResult) return;
    const now = this.economy.stock(c.to, c.commodity);
    const landed: Landed = { station: c.to, commodity: c.commodity, qty, before, after: now.available, target: now.target };
    Object.assign(seat.boardResult, { landed });
  }

  /** a remote pickup's load goes aboard when the job turns to its delivery leg; a contract past twice its deadline fails */
  private freightTick(seat: Seat) {
    const job = seat.driver.st.job, id = seat.contractId;
    if (!job || !id) return;
    const c = this.freight.contract(id);
    if (c && c.status === 'accepted' && job.stage === 'deliver') this.freight.load(id, this.worldMs());
    this.checkContractClock(seat);
  }

  /** the contract clock has run far past its deadline: the contract fails, and whatever it held is released or lost */
  private checkContractClock(seat: Seat) {
    const d = seat.driver, job = d.st.job, id = seat.contractId;
    // (a load does not run out from under an inspection: the contract is judged when the driver is let go)
    if (!job || !id || job.elapsed <= job.target * FREIGHT.timeoutFactor || this.underStop(seat.key)) return;
    const r = this.freight.fail(id, 'timeout', this.worldMs());
    this.endContract(seat, id, 'failed', 'timeout');
    d.dropJob(r === 'lost' ? `Contract failed — far past its deadline. The load aboard is written off.` : `Contract failed — far past its deadline. The goods stay at the depot.`, '#ffb4b4');
    this.collect(seat);
  }

  /** a contract ended without delivery: an outcome for the host to commit, by the contract id, once */
  private endContract(seat: Seat, contractId: string, to: 'cancelled' | 'failed', reason: string, arrest: { fine?: number; legit?: number } = {}) {
    seat.contractId = null; seat.rev++;
    const standing = this.stand(seat, contractId, to);
    this.outcomes.push({ t: 'contract', key: seat.key, eventId: `contract:${contractId}:${to}`, tick: this.tick, contractId, to, reason, ...standing, ...arrest });
  }

  // ------------------------------------------------------------------ illegal work (#63)

  private shadyViewer(seat: Seat): ShadyViewer {
    return { rank: rankOf(seat.driver.st.earned), standing: seat.standing ?? 0, nowMs: this.worldMs() };
  }
  /** the illegal work `seat` may be shown where it stands: nothing on a police shift */
  private shadyRows(seat: Seat): Job[] {
    const d = seat.driver;
    return this.underworld && d.station && !d.duty ? this.underworld.board(d.station.id, this.shadyViewer(seat)) : [];
  }

  /** what the end of an illegal contract does to its driver's standing: part of the outcome that ends it, or nothing */
  private stand(seat: Seat, contractId: string, how: 'delivered' | 'cancelled' | 'failed'): { standing?: number } {
    const x = this.freight.contract(contractId)?.illicit;
    if (!x) return {};
    const was = seat.standing ?? 0, now = Math.max(0, was + (how === 'delivered' ? x.gain : how === 'cancelled' ? -x.cancel : -x.lose));
    seat.standing = now;
    return now === was ? {} : { standing: now - was };
  }

  /**
   * Take an illegal load off `key`'s rig (#63): the contract fails unpaid, standing is lost and the driver carries on
   * empty. With an arrest (#68) the fine and the loss of legitimate reputation are part of the same outcome. The load
   * taken, or null, changing nothing, if there is no illegal load aboard: it was legal, not yet loaded, delivered
   * first, or already confiscated.
   */
  confiscate(key: string, arrest = false): { contractId: string; load: Load; fine: number } | null {
    const seat = this.seats.get(key), id = seat?.contractId, c = id ? this.freight.contract(id) : null;
    if (!seat || !id || !c?.illicit || c.status !== 'loaded') return null;
    this.freight.fail(id, 'confiscated', this.worldMs());
    const st = seat.driver.st, fine = arrest ? Math.min(Math.floor(c.pay * ARREST.fineShare), Math.max(0, Math.floor(st.money))) : 0;
    st.money -= fine; st.fines += fine; seat.moneySeen -= fine;
    this.endContract(seat, id, 'failed', 'confiscated', arrest ? { ...(fine && { fine }), legit: -ARREST.legit } : {});
    seat.driver.dropJob('The load has been confiscated. The contract has failed and pays nothing.', '#ffb4b4');
    this.collect(seat);
    return { contractId: id, load: { ...c.illicit.truth }, fine };
  }

  // ------------------------------------------------------------------ how a stop ends (#68)

  /**
   * The officer of `r` arrests its driver, and the stop is over. It is judged on what finished checks have found and on
   * nothing else: with no such finding it is a wrongful arrest and the driver goes free, guilty or not, and neither
   * party is told anything that would differ between the two.
   */
  private arrest(r: StopRecord): void {
    const officer = this.seats.get(r.officer)!, key = r.target.kind === 'driver' ? r.target.key : null, id = stopKey(r);
    const base = { id, atMs: this.worldMs(), by: r.officer, attended: this.inspect.attended(r.id) };
    if (!this.inspect.groundsOf(r.id).length) {
      this.arresting = true;
      this.stops.finish(r.id, 'released', 'wrongful arrest: no evidence was found');
      this.arresting = false;
      const pay = this.duty.wrongful(officer.key);
      this.keepCase(officer, { ...base, kind: 'wrongful', contractId: null }, key, { reputation: -ARREST.wrongful, ...(pay && { pay: -pay }) });
      officer.driver.toast('Wrongful arrest: there was no evidence. The driver is free, and it goes on your record', '#ffb4b4', 6000);
      if (key) this.seats.get(key)?.driver.toast('Wrongful arrest: there was no evidence. You are free to go', '#9fe9ff', 6000);
      return;
    }
    const ship = this.stops.shipOf(r.id), driver = key ? this.seats.get(key)! : null, from = driver?.driver.st.job?.from;
    this.arresting = true;
    this.stops.finish(r.id, 'arrested', 'the load has been confiscated');
    this.arresting = false;
    let contractId: string | null = null;
    if (driver) {
      const taken = this.confiscate(driver.key, true);
      // (the load is held to its driver while they are stopped, so it is always there)
      if (!taken) return;
      contractId = taken.contractId;
      const d = driver.driver, depot = this.sim.net.byId[from!];
      d.putAtDock(depot);
      if (!d.held) this.clearOfRigs(d.veh, depot.dep);
      driver.epoch++; driver.rev++;
      d.toast(`Arrested: fined ${money(taken.fine)} and returned to ${depot.name}. You are free to take new work`, '#ffb4b4', 7000);
      this.collect(driver);
    } else if (ship) this.crime.confiscate(ship);
    this.keepCase(officer, { ...base, kind: 'capture', contractId }, key);
    officer.driver.toast('Arrest made: the load has been confiscated', '#7ff0c0', 5000);
    this.duty.capture({ ...base, kind: 'capture', contractId }, key);
  }
  /** an arrest is what is ending the stop: it is counted for itself, not as conduct at a stop (#72) */
  private arresting = false;
  /** one case per stop: an outcome committed with the officer's seat */
  private keepCase(officer: Seat, arrest: ArrestCase, subject: string | null, cost: { reputation?: number; pay?: number } = {}): void {
    officer.rev++;
    this.outcomes.push({ t: 'arrest', key: officer.key, eventId: arrest.id, tick: this.tick, arrest, subject, ...cost });
  }

  /**
   * A stopped driver has left for good, or their grace period has run out. That is no way out of an arrest: with
   * evidence already found it is made in their absence. True when dealt with, or while a crash has first to be cleared.
   */
  private driverLeft(r: StopRecord): boolean {
    if (r.state !== 'stopped' || !this.inspect.groundsOf(r.id).length) return false;
    if (this.stops.vehicle(r.id)?.state !== 'crashed') this.arrest(r);
    return true;
  }

  /**
   * A stop is over. Both seats keep that it is, so a restart from an older save cannot end it twice; and whoever was let
   * go has the time they were kept standing added to their delivery clock, whatever they carry.
   */
  private stopEnded(r: StopRecord, v: Veh | null): void {
    // a refusal is warned, and may become a pursuit (#69)
    if (r.state === 'refused') this.pursuits.refused(r, v);
    const id = stopKey(r), free = r.state === 'released' || r.state === 'cancelled', held = Math.round(r.heldMs / 1000);
    const first = (key: string): Seat | null => {
      const seat = this.seats.get(key);
      if (!seat || seat.ended.some((e) => e.id === id)) return null;
      seat.ended = [{ id, state: r.state, why: r.why }, ...seat.ended].slice(0, ARREST.endedKept); seat.rev++;
      return seat;
    };
    if (first(r.officer)) this.duty.ended(r, this.arresting);
    if (r.target.kind === 'driver') {
      const seat = first(r.target.key), job = seat?.driver.st.job;
      if (!seat || !job || !free || !held) return;
      job.target += held;
      seat.driver.toast(`${held} s held by the police: added to your delivery time`, '#9fe9ff', 4500);
    } else if (free && held && v) {
      const h = this.hauliers.states().find((s) => this.hauliers.vehOf(s.id) === v);
      if (h?.contractId) this.freight.extend(h.contractId, held);
    }
  }
  /**
   * A pursuit is over (#69). The suspect's seat keeps that it is, so a restart from an older save cannot bring it back;
   * fleeing is charged once; and a clean escape clears what the police held about the ship. Nobody is told anything
   * about a load, and no officer earns anything.
   */
  private pursuitEnded(p: Readonly<Pursuit>, how: PursuitEnd, charge: number, v: Veh | null, stopped: boolean): void {
    if (how === 'escaped' && v) this.intel.clear(v);
    // whoever has the stop now is told where the vehicle stands: they may be a long way off
    const taker = stopped && v ? this.stops.records().find((r) => r.id === p.stop)?.officer : undefined;
    if (taker && v) this.seats.get(taker)?.driver.toast(`The ${p.state === 'wanted' ? 'suspect' : 'driver'} has stopped on ${v.seg.road}: the stop is yours`, '#7ff0c0', 6000);
    const seat = p.target.kind === 'driver' ? this.seats.get(p.target.key) : null;
    if (!seat) return;
    if (!seat.ended.some((e) => e.id === p.key)) { seat.ended = [{ id: p.key, state: 'cancelled' as const, why: how }, ...seat.ended].slice(0, ARREST.endedKept); seat.rev++; }
    const d = seat.driver, st = d.st, fine = Math.min(charge, Math.max(0, Math.floor(st.money)));
    if (charge) {
      st.money -= fine; st.fines += fine; seat.moneySeen -= fine;
      if (fine) this.outcomes.push({ t: 'money', key: seat.key, eventId: `${p.key}:charge`, tick: this.tick, amount: -fine, reason: 'fine', contractId: null });
      d.toast(`Fleeing the police: ${money(fine)} charged (wanted level ${p.level})`, '#ffb4b4', 6000);
    }
    if (how === 'escaped') d.toast('You got away: you are no longer wanted', '#7ff0c0', 6000);
    else if (how === 'cancelled') d.toast('The officer called it off: you are free to go', '#9fe9ff', 5000);
    else if (how !== 'gone' && !stopped) d.toast('No officer could come to you: you are free to go', '#9fe9ff', 6000);
    this.collect(seat);
  }

  /** after a restart: what the seats know of stops that ended since the world was saved */
  private reconcileStops(): void {
    this.stops.reconcile((r) => {
      const id = stopKey(r);
      for (const seat of this.seats.values()) {
        const e = seat.ended.find((x) => x.id === id);
        if (!e) continue;
        // an AI driver's load that was taken stays taken
        if (e.state === 'arrested' && r.target.kind === 'ai' && r.target.key) this.crime.confiscate(r.target.key);
        return e;
      }
      return null;
    });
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
    const before = d.duty ? this.settings(d) : '';
    let why: string | null = null, idle = IDLE.has(a.k);
    switch (a.k) {
      case 'speed': if (!driving) why = 'not driving'; else d.setSpeed(a.n); break;
      case 'brake': if (!driving) why = 'not driving'; else d.toggleBrake(); break;
      case 'lane':
        if (!driving || d.pstate === 'pulled' || d.pstate === 'fuel' || d.pstate === 'docked' || d.pstate === 'repair') why = 'cannot change lane now';
        else d.laneChange(a.d);
        break;
      case 'accept': {
        // illegal work is on a list of its own, and only what this driver was shown is on it (#63): anything else, a contact
        // they have not met included, gets the answer an unknown id gets
        const job = st.mode === 'board' && d.station ? (a.illegal ? seat.shady : seat.offered)?.find((j) => j.id === a.job && !j.locked) : undefined;
        if (!job) { why = 'that job is not on offer here'; break; }
        // the offer is taken on the market first: goods reserved at the depot and room claimed at the destination as one
        // action, or (another driver was first, or the offer expired) not at all, and the board is shown again
        const c = a.illegal
          ? this.underworld?.accept(job.id, seat.key, d.station!.id, this.shadyViewer(seat)) ?? null
          : this.freight.accept(job.id, seat.key, d.station!.id, this.worldMs(), rankOf(st.earned));
        if (!c) { why = 'that job has just gone; here is the board again'; seat.offered = null; d.openFirstBoard(); break; }
        seat.offered = null; seat.shady = [];
        // the driver's job is the contract as quoted for them: its pay and clock are fixed now
        const mine: Job = { ...job, pay: c.pay, target: c.target, qty: c.qty, ...(!c.illicit && { commodity: c.commodity }) };
        d.acceptJob(mine);
        seat.contractId = c.id; seat.rev++;
        // a load taken at its own depot goes aboard at once; a remote pickup loads when the rig docks there
        if (mine.stage === 'deliver') this.freight.load(c.id, this.worldMs());
        // the job becomes a stored contract, committed with the driver's seat before anything else happens to it
        this.outcomes.push({
          t: 'accept', key: seat.key, eventId: `contract:${c.id}:accepted`, tick: this.tick,
          contract: { id: c.id, from: c.from, to: c.to, cargo: c.illicit?.truth.label ?? mine.cargo, pay: c.pay, targetSeconds: c.target, quantity: c.qty, ...(c.illicit ? { illegal: true as const } : { commodity: c.commodity }) },
        });
        break;
      }
      case 'cancel': {
        const id = seat.contractId;
        if (st.mode !== 'drive' || !st.job || !id) { why = 'no contract to cancel'; break; }
        if (this.underStop(seat.key)) { why = 'an officer has ordered you to stop: you cannot give the job up now'; break; }
        if (a.loaded !== undefined && a.loaded !== (this.freight.contract(id)?.status === 'loaded')) { why = 'your load has changed since you were asked: check the cost again'; break; }
        const r = this.freight.cancel(id, this.worldMs());
        this.endContract(seat, id, r === 'lost' ? 'failed' : 'cancelled', r === 'lost' ? 'lost' : 'cancelled');
        d.dropJob(r === 'lost' ? 'Contract cancelled — the load aboard is written off. Dock anywhere for the job board.' : 'Contract cancelled — the goods stay at the depot. Dock anywhere for the job board.');
        break;
      }
      case 'quote': if (d.pstate !== 'repair') why = 'no quote to answer'; else d.answerQuote(a.ok); break;
      case 'waypoint': if (st.mode !== 'drive' || !d.setWaypoint(a.x, a.y)) why = 'no road there'; break;
      case 'unwaypoint': if (!d.waypoint) why = 'no waypoint set'; else d.clearWaypoint(); break;
      case 'duty': {
        why = a.on ? this.startBlockers(seat, a.fleet)[0] ?? null : this.endBlockers(seat)[0] ?? null;
        if (why) break;
        if (a.on) d.startDuty(a.fleet); else d.endDuty();
        // the career change is an outcome, committed with the seat as it stands at the end of this tick (#49): until then
        // the host sends this driver no snapshot and no welcome, so nobody sees a shift the database might not keep
        seat.rev++;
        this.outcomes.push({
          t: 'role', key: seat.key, eventId: `role:${seat.key}:${this.tick}:${seat.rev}`, tick: this.tick,
          role: a.on ? 'officer' : 'trucker', vehicle: a.on ? a.fleet : null,
        });
        break;
      }
      case 'leaveHQ': if (d.pstate !== 'hq') why = 'not at the Police HQ desk'; else d.leaveHQ(); break;
      case 'toHQ': {
        const hq = this.sim.net.policeHQs[0];
        if (!hq || !d.hqDesk) why = 'there is no Police HQ desk here';
        else if (st.mode !== 'board' || !d.station || d.pstate !== 'docked') why = 'leave for Police HQ from a job board';
        else if (st.job) why = 'you have a contract';
        else { seat.offered = null; seat.shady = []; d.departForHQ(hq); }
        break;
      }
      case 'policy': if (st.mode !== 'drive' || !st.job) why = 'no contract to route'; else if (!d.setRoutePolicy(a.p)) why = 'unknown route policy'; break;
      case 'unpolicy': if (d.routePolicy === null) why = 'no route policy chosen'; else d.setRoutePolicy(null); break;
      // officer-only controls (#61): who may is checked here, what the road allows by the gameplay layer's rules
      case 'lights':
        why = this.patrolBlocker(seat) ?? (a.on === p.beacons ? `the lights are already ${a.on ? 'on' : 'off'}` : null);
        if (!why) { p.beacons = a.on; if (!a.on) p.siren = false; }
        break;
      case 'siren':
        why = this.patrolBlocker(seat) ?? (a.on && !p.beacons ? 'turn the lights on first' : a.on === p.siren ? `the siren is already ${a.on ? 'on' : 'off'}` : null);
        if (!why) p.siren = a.on;
        break;
      case 'backup':
        why = this.patrolBlocker(seat) ?? (a.on && (st.mode !== 'drive' || d.pstate !== 'drive') ? 'not driving' : null)
          ?? (a.on ? this.patrols.request(seat.key) : this.patrols.cancel(seat.key));
        break;
      case 'lookup': {
        why = this.patrolBlocker(seat) ?? (this.intel.lookupWait(seat.key) > 0 ? 'wait a moment before checking another ship' : null);
        if (why) break;
        const reg = this.intel.lookup(seat.key, p, a.ship);
        idle = !reg;
        seat.ev.push({ kind: 'lookup', ship: a.ship, reg });
        break;
      }
      case 'call': why = this.patrolBlocker(seat) ?? (a.do === 'accept' ? this.dispatch.accept(seat.key, a.id!) : a.do === 'handback' ? this.dispatch.handBack(seat.key) : this.dispatch.assist(seat.key)); break;
      case 'stop': {
        why = this.patrolBlocker(seat) ?? (this.pursuits.ofShip(a.ship) ? 'that driver has refused already: they have to stop, or get away' : this.stops.order(seat.key, a.ship, a.dir, a.place));
        const r = why ? null : this.stops.openFor(seat.key), v = r && this.stops.vehicle(r.id);
        if (r) this.duty.ordered(r, v ? this.intel.lastSeen(v) : null);
        break;
      }
      case 'stopEnd': {
        why = this.patrolBlocker(seat);
        // with no stop open, it calls off the warning this officer's refused order became (#69)
        if (!why) why = this.stops.openFor(seat.key) ? this.stops.end(seat.key) : this.pursuits.cancel(seat.key);
        break;
      }
      case 'surrender': why = this.pursuits.surrender(seat.key); break;
      case 'support': why = this.patrolBlocker(seat) ?? this.support.ask(seat.key, a.do, a.id); break;
      case 'check': why = this.patrolBlocker(seat) ?? this.inspect.start(seat.key, a.check); break;
      case 'handOver': why = this.patrolBlocker(seat) ?? this.inspect.handOver(seat.key, a.on); break;
      case 'arrest': {
        const r = this.patrolBlocker(seat) ?? this.inspect.arrestable(seat.key);
        if (typeof r === 'string') why = r; else this.arrest(r);
        break;
      }
      case 'takeOver': {
        const r = this.patrolBlocker(seat) ?? this.inspect.takeOver(seat.key, a.ship);
        if (typeof r === 'string') { why = r; break; }
        // it is no longer the first officer's: they are told so, and are shown nothing more of it
        const was = this.seats.get(r.from);
        if (was) { was.stopId = 0; was.stopUntil = 0; was.ev.push({ kind: 'toast', msg: `${seat.name} has taken over your traffic stop`, color: '#ffd27a', dur: 5000 }); }
        break;
      }
      case 'stopPlaces': {
        why = this.patrolBlocker(seat);
        if (!why) {
          const t = this.sim.traffic.vs.find((v) => v.id === a.ship && !v.dead);
          seat.ev.push({ kind: 'stopPlaces', ship: a.ship, places: this.stops.options(seat.key, a.ship).map((pl) => this.stops.placeView(pl, t ?? null)) });
        }
        break;
      }
      case 'pin': why = this.patrolBlocker(seat) ?? (this.intel.pin(seat.key, a.id, a.on) ? null : 'that sighting is gone'); break;
      case 'dismiss': why = this.patrolBlocker(seat) ?? (this.intel.dismiss(seat.key, a.id) ? null : 'that sighting is gone'); break;
      case 'move': {
        why = this.patrolBlocker(seat);
        if (why) break;
        const rules = this.sim.patrolMoves;
        if (st.mode !== 'drive' || d.pstate !== 'drive') why = 'not driving';
        else if (p.state === 'crashed') why = 'not while crashed';
        else if (needsLights(a.m) && !p.beacons) why = 'turn the lights on first';
        else if (!rules) why = 'patrol manoeuvres are not available yet';
        else why = rules.check(d, a.m) || null;
        if (!why) rules!.apply(d, a.m);
        break;
      }
    }
    if (why) { seat.replies.push({ t: 'refused', seq: x.seq, code: 'illegal', why }); seat.refusals++; }
    else if (d.duty && !idle && !(BY_EFFECT.has(a.k) && this.settings(d) === before)) this.duty.used(seat.key);
    seat.acked = Math.max(seat.acked, x.seq);
    this.collect(seat);
  }

  /** what a driver's own controls set: a control that leaves it as it was has done nothing (#72) */
  private settings(d: Driver): string {
    const p = d.veh, st = d.st;
    return JSON.stringify([st.speedSet, st.braking, d.pstate, p.pend, p.lane, p.squeeze, d.armed?.s0, d.repairTarget?.name, d.routePolicy, d.waypoint?.x, d.waypoint?.y, p.route.map((t) => t.id)]);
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
      case 'board':
        seat.offered = e.jobs; seat.boardResult = e.result; seat.shady = this.shadyRows(seat);
        return { kind: 'board', station: e.station.id, jobs: e.jobs, ...(seat.shady.length && { illegal: seat.shady }), result: e.result };
      case 'docked': return { kind: 'docked', station: e.station.id };
      case 'trans': return { kind: 'trans', trans: e.trans.id };
      case 'depart': return { kind: 'depart', seg: this.segIndex.get(e.seg)! };
      // the solo save, telemetry and the shared lay-bys are not a driver's events here
      case 'save': case 'track': case 'paxChanged': return null;
      case 'repairQuote': return { kind: 'repairQuote', quote: e.quote };
      case 'hqDesk': return { kind: 'hqDesk', desk: this.atDesk(seat) };
      default: return e;
    }
  }

  // ------------------------------------------------------------------ Police HQ (#60)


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
    if (this.pursuits.suspect(seat.key)) why.push('not while you are wanted by the police');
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
  /** whether an officer's order to stop, or the stop itself, is open on this driver (#66): their load stays as it is until it ends */
  // (a wanted driver who has lost their place in the world holds nothing up: their contract times out as anybody's would)
  private underStop(key: string): boolean { const r = this.stops.openFor(key); return (!!r && r.officer !== key) || (!!this.pursuits.suspect(key) && this.holdsSlot(key)); }

  /**
   * What a stopped vehicle's papers say and what it really carries (#67). Asked for only by `Inspect` when a check has
   * run its time; nothing of it goes any further than what that check could find.
   */
  private aboard(r: StopRecord, v: Veh): Aboard {
    const none = { cargo: 'No cargo', to: null };
    if (r.target.kind === 'driver') {
      const c = this.freight.contractOf(r.target.key);
      if (!c || c.status !== 'loaded') return { declared: none, kind: 'genuine', found: null, load: `none:${r.id}` };
      const { cargo, to } = declarationOf(c), x = c.illicit, declared = { cargo, to };
      if (!x) return { declared, kind: 'genuine', found: null, load: c.id };
      const kind = x.compartment ? 'hidden' : x.manifest === 'short' ? 'short' : 'other', n = kind === 'short' ? x.truth.qty - x.declared.qty : x.truth.qty;
      return { declared, kind, found: `${x.truth.label} ×${n}`, load: c.id };
    }
    const id = this.crime.identityOf(v), h = this.hauliers.states().find((s) => this.hauliers.vehOf(s.id) === v);
    if (!id) return { declared: none, kind: 'genuine', found: null, load: v };
    const c = h?.contractId ? this.freight.contract(h.contractId) : null;
    const declared = id.manifest.qty ? { cargo: id.manifest.label, to: c?.to ?? null } : none;
    // more of the declared goods, or something else: in a compartment if its driver plans ahead
    const kind = !id.hidden ? 'genuine' : id.short ? 'short' : id.personality === 'calculating' || id.personality === 'experienced' ? 'hidden' : 'other';
    return { declared, kind, found: id.hidden?.label ?? null, load: c?.id ?? id };
  }

  /**
   * Why `seat` may not use an officer-only control (#61): only an officer on duty, in the department vehicle issued at
   * HQ, on the road. Null when they may.
   */
  private patrolBlocker(seat: Seat): string | null {
    const d = seat.driver;
    if (!d.duty) return 'only an officer on duty can use police controls';
    if (!fleetVehicle(d.duty.vehicle) || d.veh.livery !== 'patrol') return 'not in a department vehicle';
    if (d.held) return 'the patrol car is not on the road';
    return null;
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
  /**
   * A driver is at the HQ desk, on or off duty: the minutes so far are paid, and every rank whose goals are all met is
   * given at once, one at a time (#73). Nothing here takes a rank away. The desk offered shows the result.
   */
  private atDesk(seat: Seat): HQDesk {
    this.duty.settle(seat.key);
    const gained: string[] = [];
    for (let p = promotion(seat.officer); p; p = promotion(seat.officer)) {
      const was = seat.officer.rank;
      seat.officer.rank = p.rank; seat.rev++;
      this.outcomes.push({ t: 'rank', key: seat.key, eventId: `rank:${seat.key}:${p.rank}`, tick: this.tick, ...p });
      const open = FLEET.filter((v) => v.minRank > was && !lockedReason(v, seat.officer)).map((v) => v.name);
      seat.ev.push({ kind: 'toast', msg: `Promoted to ${rankName(p.rank)}${open.length ? `. Now open to you: ${open.join(', ')}` : ''}`, color: '#7ff0c0', dur: 7000 });
      gained.push(rankName(p.rank));
    }
    // (kept until the rig drives off: a driver who reconnects at the desk is told again)
    seat.promoted.push(...gained);
    return this.desk(seat);
  }
  /** the HQ desk as offered to this driver now */
  private desk(seat: Seat): HQDesk {
    const d = seat.driver;
    return {
      hq: d.veh.seg.hq?.name ?? 'Police HQ',
      role: d.duty ? 'officer' : 'trucker',
      duty: d.duty?.vehicle ?? null,
      rank: rankName(seat.officer.rank), reputation: seat.officer.reputation,
      career: { ...careerOf(seat.officer), ...(seat.promoted.length && { promoted: [...seat.promoted] }) },
      fleet: fleetFor(seat.officer),
      blockers: d.duty ? this.endBlockers(seat) : this.startBlockers(seat),
      statements: this.duty.past(this.account(seat)),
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

  // ------------------------------------------------------------------ keeping the world (#49)

  /** a seat's lasting state, to save with an outcome, a disconnect or a checkpoint */
  seatState(key: string): SeatState | null {
    const seat = this.seats.get(key);
    if (!seat) return null;
    const d = seat.driver, p = d.veh;
    return {
      key, name: seat.name, rev: seat.rev, connected: seat.connected, graceUntil: seat.graceUntil, contractId: seat.contractId,
      pstate: d.pstate, station: d.station?.id ?? null,
      place: this.placeOf(p),
      st: JSON.parse(JSON.stringify(d.st)) as DriverState,
      waypoint: d.waypoint ? [d.waypoint.x, d.waypoint.y] : null,
      odo: seat.odo, epoch: seat.epoch, underworld: seat.standing,
      duty: d.duty ? { ...d.duty } : null, hqDone: d.hqDone, camera: seat.camera && { ...seat.camera },
      ended: seat.ended.map((e) => ({ ...e })), officer: structuredClone(seat.officer), book: structuredClone(seat.book), counted: { ...seat.counted },
    };
  }

  /**
   * Where a rig is, to keep. A patrol car against the traffic (#61) is kept as standing on its own carriageway, on
   * the ground it takes up (turned within its length), in the strip it is on: a restart puts it back there facing the
   * traffic, never on the carriageway it was only indexed on.
   */
  private placeOf(p: Veh): SeatState['place'] {
    if (isAcross(p)) {
      const at = p.seg.path.at(p.s - p.totLen, p.lat), q = this.sim.traffic.acrossAt(p.seg, at.x, at.y);
      if (q) {
        const lane = Math.max(-1, Math.min(q.seg.lanes, Math.round(q.lat / q.seg.laneW + (q.seg.lanes - 1) / 2)));
        return { seg: this.sim.net.segs.indexOf(q.seg), s: q.s, lane, lat: q.seg.laneLat(lane) };
      }
    }
    return { seg: this.segOf(p), s: p.s, lane: p.lane, lat: p.lat };
  }

  /** the world apart from its seats */
  worldState(): WorldState {
    const systems: Record<string, unknown> = {};
    for (const sys of this.systems) if (sys.checkpoint) systems[sys.name] = sys.checkpoint();
    return {
      v: CHECKPOINT_VERSION, seed: this.seed, tick: this.tick, clk: this.sim.clk, quietCarryMs: this.quietCarryMs,
      signals: this.sim.net.signals.map((g) => g.t), pax: this.sim.net.laybys.map((lb) => lb.waiting), systems,
    };
  }

  /** everything kept: the world and every seat */
  checkpoint(): Checkpoint {
    return { ...this.worldState(), seats: [...this.seats.keys()].map((k) => this.seatState(k)!) };
  }

  /**
   * Put a kept world back (after a restart), before anyone connects. World time resumes where it was kept, but never
   * before `minTick` (the tick of the last committed outcome), so no event id is used twice. Every seat comes back
   * disconnected with its rig held:
   * - a driver connected when it was kept has a fresh grace period (the restart interrupted them);
   * - one already disconnected keeps only the grace period they had left (world time stopped meanwhile);
   * - one whose grace period had ended holds no admission slot.
   * A rig in a facility, an encounter or a crash comes back standing on the road at the same place; what was owed for it
   * was committed when it happened. Traffic is drawn afresh.
   */
  restore(cp: Checkpoint, minTick = 0, settled: readonly { id: string; status: string }[] = []) {
    if (cp.v !== CHECKPOINT_VERSION) throw new Error(`checkpoint version ${cp.v} is not ${CHECKPOINT_VERSION}`);
    if (cp.seed !== undefined && cp.seed !== this.seed) throw new Error(`checkpoint is of world ${cp.seed}, not ${this.seed}`);
    if (this.seats.size) throw new Error('restore needs an empty world');
    const net = this.sim.net;
    this.tick = Math.max(cp.tick, minTick);
    this.sim.clk = cp.clk + (this.tick - cp.tick) * STEP;
    this.quietCarryMs = cp.quietCarryMs;
    cp.signals.forEach((t, i) => { if (net.signals[i]) net.signals[i].t = t; });
    cp.pax.forEach((n, i) => { if (net.laybys[i]) net.laybys[i].waiting = n; });
    for (const ss of cp.seats) {
      const station = ss.station ? net.byId[ss.station] ?? null : null;
      const kept = JSON.parse(JSON.stringify(ss.st)) as DriverState;
      const st: DriverState = { ...newDriverState(), ...kept, up: { ...newDriverState().up, ...kept.up } };
      const d = this.sim.addDriver(ss.key, st, station ?? net.byId.harbor);
      const seat = new Seat(ss.key, ss.name, d);
      seat.rev = ss.rev + 1; seat.contractId = st.job ? ss.contractId : null; seat.moneySeen = st.money;
      seat.camera = ss.camera ? { id: String(ss.camera.id), odo: Number(ss.camera.odo) } : null;
      seat.odo = ss.odo; seat.epoch = ss.epoch + 1;
      seat.ended = Array.isArray(ss.ended) ? ss.ended.map((e) => ({ ...e })) : [];
      if (ss.officer) { seat.officer = standingFrom(ss.officer); seat.officerKnown = true; }
      seat.book = ss.book ? { ...newBook(), ...structuredClone(ss.book) } : newBook(); seat.counted = { ...ss.counted };
      seat.standing = typeof ss.underworld === 'number' ? standingOf(ss.underworld) : null;
      seat.graceUntil = ss.connected ? this.tick + this.graceTicks : ss.graceUntil !== null && ss.graceUntil > this.tick ? ss.graceUntil : null;
      d.hqDesk = true;
      // on a shift (#60): back in the patrol car, with the truck's tank as it was parked
      if (ss.duty && fleetVehicle(ss.duty.vehicle)) {
        d.duty = { vehicle: ss.duty.vehicle, truckFuel: Math.max(0, Math.min(1, ss.duty.truckFuel)) };
        this.sim.issueVehicle(d, 'patrol');
      }
      const hq = net.policeHQs[0];
      if (ss.pstate === 'docked' && station) {
        d.pstate = 'docked'; d.station = station;
        this.clearOfRigs(d.veh, station.dep);
      } else if (ss.pstate === 'hq' && hq) {
        // standing at the HQ desk: back at the desk, which is offered again on joining
        this.sim.parkAtHQ(d, hq);
      } else {
        const seg = net.segs[ss.place.seg];
        if (seg) {
          const p = d.veh;
          p.seg = seg; p.s = Math.max(0, Math.min(seg.len, ss.place.s)); p.lane = Math.max(0, Math.min(seg.lanes - 1, ss.place.lane));
          // a patrol car kept on a reserved strip (#61) comes back on it; with its lights off it then rejoins by itself
          const strip = Math.round(ss.place.lane), kind = seg.stripAt(strip);
          // (a slip lane or lay-by at that position is not a strip: there the car comes back in the running lane, as any rig)
          if (d.duty && (kind === 'shoulder' || kind === 'emergency') && !seg.auxAt(p.s, strip < 0 ? -1 : 1)) { p.lane = strip; p.emergency = true; }
          p.lat = seg.laneLat(p.lane); p.pend = null; p.prevSeg = seg; p.prevS = p.s; p.enterS = p.s; p.resetTrail();
        }
        d.pstate = 'drive'; d.station = null;
        st.mode = 'drive'; st.braking = true; st.speedSet = 0;
        d.hqDone = !!ss.hqDone;
      }
      d.refreshRig();
      if (ss.waypoint && st.mode === 'drive') d.setWaypoint(ss.waypoint[0], ss.waypoint[1]);
      if (st.job && st.mode === 'drive') d.computeRoute(false);
      d.drain();
      this.sim.holdDriver(d);
      this.seats.set(ss.key, seat);
    }
    for (const sys of this.systems) if (sys.restore && cp.systems[sys.name] !== undefined) sys.restore(cp.systems[sys.name]);
    this.duty.restarted();
    this.reconcileFreight(settled);
    this.reconcileStops();
    this.pursuits.reconcile();
    this.trafficStale = true;
  }

  /**
   * Seats are saved with every outcome, the market only with checkpoints (#49), so after a restart the two can
   * disagree by up to a checkpoint interval. A contract a seat carries that the market does not know is adopted, with
   * its units reserved (or in transit) now; one the market holds that the books say was settled since is landed,
   * released or written off, once; one whose holder no longer carries it is closed conservatively (nothing is made).
   */
  private reconcileFreight(settled: readonly { id: string; status: string }[]) {
    const now = this.worldMs(), adopted: Contract[] = [];
    for (const seat of this.seats.values()) {
      const job = seat.driver.st.job;
      if (!job || !seat.contractId || !job.qty || !(job.commodity || job.illegal)) continue;
      // the private part comes back from the driver's own job; the goods a forged manifest names are the depot's export
      const commodity = job.commodity ?? COLONIES.find((c) => c.station === job.from)?.exports;
      if (!commodity) continue;
      const known = this.freight.contract(seat.contractId);
      const c = this.freight.adopt({
        id: seat.contractId, holder: seat.key, from: job.from, to: job.to, commodity, qty: job.qty, cls: job.cls, ...(job.illegal && { illicit: job.illegal }),
        pay: job.pay, target: job.target, remote: !!job.remote, acceptedMs: Math.max(0, now - Math.round(job.elapsed * 1000)), loadedMs: null,
        loaded: job.stage === 'deliver',
      });
      if (!known) adopted.push(c);
    }
    this.underworld?.reconcile(this.freight.active().map((c) => c.id), settled, adopted);
    this.freight.reconcile(settled, now);
    for (const c of this.freight.active()) {
      if (this.hauliers.holds(c.holder, c.id)) continue;
      const seat = this.seats.get(c.holder);
      if (!seat || seat.contractId !== c.id || !seat.driver.st.job) this.freight.fail(c.id, 'orphaned', now);
    }
  }

  // ------------------------------------------------------------------ what is sent

  private segOf(v: Veh): number { return this.segIndex.get(v.seg)!; }
  private flags(v: Veh): number {
    return (v.braking ? FLAG.braking : 0) | (v.hazard ? FLAG.hazard : 0) | (v.siren ? FLAG.siren : 0) | (v.smoke ? FLAG.smoke : 0) | (v.emergency ? FLAG.emergency : 0) | (v.beacons ? FLAG.beacons : 0);
  }

  welcome(seat: Seat): Welcome {
    this.refreshMarket();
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
      if (other === seat || other.driver.held) continue; // a held rig is off the road (#49)
      const v = other.driver.veh;
      rigs.push({
        id: v.id, name: other.name, seg: this.segOf(v), s: q(v.s), lat: q(v.lat), v: q(v.v), lane: v.lane,
        pend: v.pend ?? NO_PEND, sig: v.sig, flags: this.flags(v), state: VSTATES.indexOf(v.state), trailers: [...v.trailers], patrol: v.livery === 'patrol',
      });
    }
    // other ships around this rig (#53): everything near in every snapshot, the ring beyond thinned, within the cap
    const k = this.lastSnapTick;
    const near = selectInterest(sim.traffic.vs, { x: me.x, y: me.y, k, skip: (v) => players.has(v), always: (v) => sim.traffic.durableOf(v) !== null });
    // incident crews and casualties are always sent, so a scene in view is never missing a vehicle
    const sent = new Set(near.map((n) => n.v));
    const R = INTEREST.outer;
    for (const inc of sim.inc.list) for (const v of [...inc.cas, inc.police, inc.tow]) {
      if (v && !v.dead && !players.has(v) && !sent.has(v)) { const dx = v.x - me.x, dy = v.y - me.y; if (dx * dx + dy * dy <= R * R * 4) { near.push({ v, d2: 0, tier: 0 }); sent.add(v); } }
    }
    const vehs: VehTuple[] = [], meta: MetaTuple[] = [];
    for (const { v } of near) {
      vehs.push([v.id, this.segOf(v), q(v.s), q(v.lat), q(v.v), v.lane, v.pend ?? NO_PEND, v.sig, this.flags(v), VSTATES.indexOf(v.state), q(v.alpha, 100), q(v.crashAng, 100)]);
      if (!seat.known.has(v.id)) meta.push([v.id, VTYPES.indexOf(v.type as typeof VTYPES[number]), v.variant, [...v.trailers]]);
      seat.known.set(v.id, k);
    }
    // a ship not sent for a few snapshots is forgotten, so its details go again when it comes back into interest
    for (const [id, at] of seat.known) if (k - at > INTEREST.forgetAfter) seat.known.delete(id);
    const market = this.market && seat.marketV !== this.market.v ? this.market.wire : undefined;
    if (market) seat.marketV = this.market!.v;
    const blocks = seat.blocksV !== this.support.blocksV ? this.support.blocks((seg) => this.segIndex.get(seg)!) : undefined;
    if (blocks) seat.blocksV = this.support.blocksV;
    return {
      t: 'snap', tick: this.tick, ack: seat.acked,
      me: this.selfRec(seat),
      rigs, vehs, meta,
      incs: sim.inc.list.filter((i) => !i.done).map((i) => this.incRec(i)),
      pax: sim.net.laybys.map((lb) => lb.waiting),
      ev: seat.ev.splice(0), ...(market && { market }), ...(blocks && { blocks }),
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
      policy: d.routePolicy, bayDone: d.bayDone, slotS: d.laybySlot ? d.laybySlot.s : null,
      duty: d.duty?.vehicle ?? null, hqDone: d.hqDone,
    };
    if (seat.standing !== null && seat.standingSent !== seat.standing) {
      seat.standingSent = seat.standing;
      rec.underworld = { standing: seat.standing, contacts: contactsFor(seat.standing).map(({ id, name, station }) => ({ id, name, station })) };
    }
    const backup = d.duty ? this.patrols.statusFor(seat.key) : null;
    if (backup) rec.backup = backup;
    // the stop this driver is in, as officer or as the one stopped; once it ends it is shown a few seconds more
    const stop = this.stops.openFor(seat.key);
    if (stop) { seat.stopId = stop.id; seat.stopUntil = 0; rec.stop = this.stops.viewFor(seat.key)!; }
    else if (seat.stopId) {
      const last = this.stops.record(seat.stopId);
      if (!seat.stopUntil) seat.stopUntil = this.tick + Math.round(STOP.shownS / STEP);
      if (last && this.tick < seat.stopUntil) rec.stop = this.stops.viewFor(seat.key, last)!;
      else { seat.stopId = 0; seat.stopUntil = 0; }
    }
    // the inspection at that stop, when it has changed (#67)
    const seen = stop ? this.inspect.viewFor(seat.key, stop) : null, seenSig = seen ? JSON.stringify(seen) : '';
    if (seenSig !== seat.inspectSig) { seat.inspectSig = seenSig; rec.inspect = seen; }
    const free = d.duty && !stop ? this.inspect.offeredTo(seat.key) : null;
    if (free) rec.takeOver = free;
    if (d.duty) {
      const view = this.dispatch.viewFor(seat.key), sig = JSON.stringify(view);
      if (sig !== seat.dispatchSig) { seat.dispatchSig = sig; rec.dispatch = view; }
    } else if (seat.dispatchSig) { seat.dispatchSig = ''; rec.dispatch = null; }
    // the duty statement (#72): while on duty, and once it is over until the connection ends
    if (d.duty || seat.statementSig) {
      const view = this.duty.view(this.account(seat)), sig = view ? JSON.stringify(view) : '';
      if (view && sig !== seat.statementSig) { seat.statementSig = sig; rec.statement = view; }
    }
    // pursuits (#69), when what this driver is shown of them has changed
    const chases = this.pursuits.viewFor(seat.key, !!d.duty);
    for (const c of chases) { const help = c.state === 'wanted' ? this.support.viewFor(c.id, seat.key, c.role === 'officer') : null; if (help) c.support = help; }
    const chaseSig = JSON.stringify(chases);
    if (chaseSig !== seat.pursuitSig) { seat.pursuitSig = chaseSig; rec.pursuit = chases; }
    if (!d.duty) { seat.intelV = 0; seat.intelSig = ''; }
    else if (seat.intelV !== this.intel.v) {
      seat.intelV = this.intel.v;
      const sightings = this.intel.sightingsFor(seat.key), sig = JSON.stringify(sightings);
      if (sig !== seat.intelSig) { seat.intelSig = sig; rec.intel = { sightings }; }
    }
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
