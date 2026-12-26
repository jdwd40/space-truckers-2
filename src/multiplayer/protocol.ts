/**
 * The multiplayer wire protocol (#48): what a browser may send the authority, what the authority sends back, and the
 * strict parser every client message goes through. Pure data and functions: it runs in the browser, in the authority
 * engine and in tests alike.
 *
 * Messages are JSON text frames. A client only ever sends controls for its own rig; it never names an account, a
 * vehicle or a driver, because the connection already belongs to one signed-in account (the server binds it at the
 * WebSocket upgrade). Snapshots are per viewer: a driver's own career, contract, fuel and money go only to that driver,
 * and other drivers' rigs carry only what anyone on the road can see.
 */

import { CALL_DOS, type CallDo, type CallType, type DispatchRec } from '../sim/dispatch';
import type { DutyRec } from '../sim/duty';
import { STOP_DIRS, type StopDir, type StopPlaceView, type StopView } from '../sim/stop';
import { CHECKS, type CheckKind, type InspectView, type TakeOver } from '../sim/inspection';
import { SUPPORT_DOS, type PursuitView, type SupportDo } from '../sim/pursuit';
import { ROUTE_POLICIES, type RoutePolicy } from '../network';
import { PATROL_MOVES, type PatrolMove } from '../sim/patrol';

export const PROTOCOL = 1;

/** Bounds on what a client may send and what one snapshot may hold. */
export const LIMITS = {
  /** bytes in one client frame */
  maxClientMessageBytes: 1024,
  /** sustained inputs per second, and the burst a client may spend at once */
  inputsPerSecond: 30,
  inputBurst: 45,
  /** an input stamped this many ticks before the authority's tick is stale and refused */
  maxInputLagTicks: 50,
  /** an input stamped this many ticks ahead of the authority is refused: the client's clock is wrong */
  maxInputLeadTicks: 50,
  /** largest sequence number and tick a client may send */
  maxSeq: 2 ** 31 - 1,
  maxTick: 2 ** 40,
  /** other ships in one snapshot, nearest first */
  maxSnapshotVehicles: 220,
  /** how far from a driver's rig other ships are sent */
  aoiRadius: 4400,
  /** refused messages tolerated per connection before the server closes it */
  maxRefusalsPerMinute: 120,
} as const;

/** a control the driver of a rig asks for */
export type Action =
  | { k: 'speed'; n: number }
  | { k: 'brake' }
  | { k: 'lane'; d: -1 | 1 }
  /** take a job on offer; `illegal` must be said for illegal work (#63), so that no client takes it unawares */
  | { k: 'accept'; job: string; illegal?: true }
  /** give the current contract up (#57): before loading the goods are released, after it the load is written off. `loaded` is which of
   * the two the driver was told (#104): if the load has gone aboard since, the request is refused and they are asked again
   */
  | { k: 'cancel'; loaded?: boolean }
  | { k: 'quote'; ok: boolean }
  | { k: 'waypoint'; x: number; y: number }
  | { k: 'unwaypoint' }
  /**
   * at the Police HQ desk (#60): start a shift in department vehicle `fleet` (an id from src/sim/fleet.ts; not
   * `vehicle`, which names an identity), or end it (`on: false`)
   */
  | { k: 'duty'; on: true; fleet: string }
  | { k: 'duty'; on: false }
  /** at the Police HQ desk: drive on without changing anything */
  | { k: 'leaveHQ' }
  /** from a job board with no contract: leave empty for the Police HQ desk, to change career there (#60) */
  | { k: 'toHQ' }
  /** follow a route policy from the sector map (#55), by its stable public id, never by a row or option index */
  | { k: 'policy'; p: RoutePolicy }
  /** back to the sat-nav's default routing */
  | { k: 'unpolicy' }
  /**
   * officer-only (#61, src/sim/patrol.ts): the patrol car's emergency lights and siren, switched on or off. The siren
   * needs the lights; lights off silences it. Refused to anyone not on duty in a department vehicle, and when it would
   * change nothing
   */
  | { k: 'lights'; on: boolean }
  | { k: 'siren'; on: boolean }
  /** officer-only (#61): a patrol manoeuvre, by its stable public id; the authority validates and makes it, or refuses */
  | { k: 'move'; m: PatrolMove }
  /**
   * officer-only (#62, src/sim/backup.ts): ask for an AI patrol unit to come (`on: true`), or cancel the call and let
   * the unit go (`on: false`). Refused when it would change nothing
   */
  | { k: 'backup'; on: boolean }
  /**
   * officer-only (#65, src/sim/sightings.ts): the registration of a ship nearby on the officer's carriageway, by its id on
   * the road. The answer is the officer's own `lookup` event, whose `reg` is null for any ship that cannot be looked up
   */
  | { k: 'lookup'; ship: number }
  /** officer-only (#65): keep a sighting at the top of the list, or let it go; take one off the officer's own list */
  | { k: 'pin'; id: number; on: boolean }
  | { k: 'dismiss'; id: number }
  /**
   * officer-only (#66, src/sim/stop.ts): order ship `ship` (its id on the road), which must be close ahead on the
   * officer's carriageway with the lights on, to stop: at the `nearest` safe place, at the safe `place` numbered
   * `place` in the answer to `stopPlaces`, or to `follow` the patrol car. Refused with the reason when it cannot be
   */
  | { k: 'stop'; ship: number; dir: StopDir; place?: number }
  /** officer-only (#66): the safe places ahead of `ship` to choose from; answered by the officer's own `stopPlaces` event */
  | { k: 'stopPlaces'; ship: number }
  /** officer-only (#66): end the officer's stop: cancel an order not yet obeyed, release a stopped vehicle */
  | { k: 'stopEnd' }
  /**
   * officer-only (#67, src/sim/inspection.ts), at the officer's own stopped vehicle and parked beside it: run a check.
   * One at a time; it stands still while the officer is away and goes on when they are back
   */
  | { k: 'check'; check: CheckKind }
  /** officer-only (#67): offer the officer's stop to whichever officer comes for it, or withdraw the offer */
  | { k: 'handOver'; on: boolean }
  /** officer-only (#67): take over the stop of ship `ship`, offered or left by the officer who had it */
  | { k: 'takeOver'; ship: number }
  /** officer-only (#68): arrest the driver of the officer's own stopped vehicle, on what the inspection has found. Without that it is a wrongful arrest */
  | { k: 'arrest' }
  /** a wanted driver gives themselves up where they stand (#69, src/sim/pursuit.ts): only at rest */
  | { k: 'surrender' }
  /** officer-only (#70, src/support.ts): ask for a roadblock or the engine immobiliser on pursuit `id` */
  | { k: 'support'; do: SupportDo; id: number }
  /**
   * officer-only (#71, src/sim/dispatch.ts): `accept` dispatch call `id`, `handback` the officer's own call, or `assist`
   * the stranded ship of their call (arrange its recovery). `id` is the call for `accept`; the others act on the
   * officer's own call and take none
   */
  | { k: 'call'; do: CallDo; id?: number };

/**
 * `in`: one control. `seq` numbers a connection's inputs from 1 upwards; `tick` is the authority tick the client's
 * prediction applied it at. `ping` measures the round trip.
 */
export type ClientMsg =
  | { t: 'in'; seq: number; tick: number; a: Action }
  | { t: 'ping'; c: number };

export type RefusalCode = 'bad-request' | 'forbidden-field' | 'duplicate' | 'stale' | 'early' | 'illegal' | 'rate';

/** Field names that would let a message pick whose rig it controls. A connection only ever controls its own. */
export const IDENTITY_FIELDS = ['account', 'accountId', 'user', 'userId', 'driver', 'driverId', 'vehicle', 'vid', 'veh', 'rig', 'seat', 'name'];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= lo && v <= hi;
const isNum = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
import type { HQDesk } from '../sim/fleet';
import type { BackupRec } from '../sim/backup';
export type { BackupRec, BackupState } from '../sim/backup';
import type { CameraFine, IntelRec, Registration } from '../sim/sightings';
export type { CameraFine, IntelRec, Registration, Sighting } from '../sim/sightings';
import type { MarketWire } from '../market';
export type { HQDesk } from '../sim/fleet';

/** a department vehicle's id (src/sim/fleet.ts) */
export const VEHICLE_ID = /^[a-z]{2,16}$/;
/** a job on a board is a freight contract id (`c_` and a UUID, #57) or a solo board's `<from>-<to>` by station id */
export const JOB_ID = /^(c_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z]{2,16}-[a-z]{2,16})$/;

export type Parsed = { ok: true; msg: ClientMsg } | { ok: false; code: RefusalCode; why: string; seq: number | null };

function onlyKeys(o: Record<string, unknown>, allowed: string[]): { code: RefusalCode; key: string } | null {
  for (const key of Object.keys(o)) {
    if (allowed.includes(key)) continue;
    return { code: IDENTITY_FIELDS.includes(key) ? 'forbidden-field' : 'bad-request', key };
  }
  return null;
}

function parseAction(a: unknown): Action | string {
  if (!isRecord(a) || typeof a.k !== 'string') return 'a control needs k';
  const extra = (keys: string[]) => { const bad = onlyKeys(a, ['k', ...keys]); return bad ? `unexpected field ${bad.key}` : null; };
  switch (a.k) {
    case 'speed': return extra(['n']) ?? (isInt(a.n, 1, 5) ? { k: 'speed', n: a.n } : 'speed n must be 1–5');
    case 'brake': return extra([]) ?? { k: 'brake' };
    case 'lane': return extra(['d']) ?? (a.d === -1 || a.d === 1 ? { k: 'lane', d: a.d } : 'lane d must be -1 or 1');
    case 'accept':
      if (a.illegal !== undefined && a.illegal !== true) return 'accept illegal can only be true';
      return extra(['job', 'illegal']) ?? (typeof a.job === 'string' && JOB_ID.test(a.job) ? { k: 'accept', job: a.job, ...(a.illegal && { illegal: true as const }) } : 'accept needs a job id');
    case 'cancel':
      if (a.loaded !== undefined && typeof a.loaded !== 'boolean') return 'cancel loaded must be true or false';
      return extra(['loaded']) ?? { k: 'cancel', ...(a.loaded !== undefined && { loaded: a.loaded }) };
    case 'quote': return extra(['ok']) ?? (typeof a.ok === 'boolean' ? { k: 'quote', ok: a.ok } : 'quote ok must be true or false');
    case 'waypoint': return extra(['x', 'y']) ?? (isNum(a.x, -1e6, 1e6) && isNum(a.y, -1e6, 1e6) ? { k: 'waypoint', x: a.x, y: a.y } : 'waypoint needs x and y');
    case 'unwaypoint': return extra([]) ?? { k: 'unwaypoint' };
    case 'duty':
      if (a.on === false) return extra(['on']) ?? { k: 'duty', on: false };
      if (a.on !== true) return 'duty on must be true or false';
      return extra(['on', 'fleet']) ?? (typeof a.fleet === 'string' && VEHICLE_ID.test(a.fleet) ? { k: 'duty', on: true, fleet: a.fleet } : 'duty needs a fleet vehicle id');
    case 'leaveHQ': return extra([]) ?? { k: 'leaveHQ' };
    case 'toHQ': return extra([]) ?? { k: 'toHQ' };
    case 'policy': return extra(['p']) ?? (typeof a.p === 'string' && (ROUTE_POLICIES as readonly string[]).includes(a.p) ? { k: 'policy', p: a.p as RoutePolicy } : `policy p must be one of ${ROUTE_POLICIES.join(', ')}`);
    case 'unpolicy': return extra([]) ?? { k: 'unpolicy' };
    case 'lights': return extra(['on']) ?? (typeof a.on === 'boolean' ? { k: 'lights', on: a.on } : 'lights on must be true or false');
    case 'siren': return extra(['on']) ?? (typeof a.on === 'boolean' ? { k: 'siren', on: a.on } : 'siren on must be true or false');
    case 'move': return extra(['m']) ?? (typeof a.m === 'string' && (PATROL_MOVES as readonly string[]).includes(a.m) ? { k: 'move', m: a.m as PatrolMove } : `move m must be one of ${PATROL_MOVES.join(', ')}`);
    case 'backup': return extra(['on']) ?? (typeof a.on === 'boolean' ? { k: 'backup', on: a.on } : 'backup on must be true or false');
    case 'lookup': return extra(['ship']) ?? (isInt(a.ship, 1, LIMITS.maxSeq) ? { k: 'lookup', ship: a.ship } : 'lookup needs a ship id');
    case 'pin': return extra(['id', 'on']) ?? (isInt(a.id, 1, LIMITS.maxSeq) && typeof a.on === 'boolean' ? { k: 'pin', id: a.id, on: a.on } : 'pin needs a sighting id and on');
    case 'dismiss': return extra(['id']) ?? (isInt(a.id, 1, LIMITS.maxSeq) ? { k: 'dismiss', id: a.id } : 'dismiss needs a sighting id');
    case 'stop': {
      const bad = extra(['ship', 'dir', 'place']);
      if (bad) return bad;
      if (!isInt(a.ship, 1, LIMITS.maxSeq)) return 'stop needs a ship id';
      if (typeof a.dir !== 'string' || !(STOP_DIRS as readonly string[]).includes(a.dir)) return `stop dir must be one of ${STOP_DIRS.join(', ')}`;
      if (a.dir === 'place') return isInt(a.place, 0, 2) ? { k: 'stop', ship: a.ship, dir: 'place', place: a.place } : 'stop at a place needs its number, 0 to 2';
      return a.place === undefined ? { k: 'stop', ship: a.ship, dir: a.dir as StopDir } : 'only a stop at a place names one';
    }
    case 'stopPlaces': return extra(['ship']) ?? (isInt(a.ship, 1, LIMITS.maxSeq) ? { k: 'stopPlaces', ship: a.ship } : 'stopPlaces needs a ship id');
    case 'stopEnd': return extra([]) ?? { k: 'stopEnd' };
    case 'check': return extra(['check']) ?? (typeof a.check === 'string' && (CHECKS as readonly string[]).includes(a.check) ? { k: 'check', check: a.check as CheckKind } : `check must be one of ${CHECKS.join(', ')}`);
    case 'handOver': return extra(['on']) ?? (typeof a.on === 'boolean' ? { k: 'handOver', on: a.on } : 'handOver on must be true or false');
    case 'takeOver': return extra(['ship']) ?? (isInt(a.ship, 1, LIMITS.maxSeq) ? { k: 'takeOver', ship: a.ship } : 'takeOver needs a ship id');
    case 'arrest': return extra([]) ?? { k: 'arrest' };
    case 'call': {
      const bad = extra(['do', 'id']);
      if (bad) return bad;
      if (typeof a.do !== 'string' || !(CALL_DOS as readonly string[]).includes(a.do)) return `call do must be one of ${CALL_DOS.join(', ')}`;
      if (a.do === 'accept') return isInt(a.id, 1, LIMITS.maxSeq) ? { k: 'call', do: 'accept', id: a.id } : 'accepting a call needs its id';
      return a.id === undefined ? { k: 'call', do: a.do as CallDo } : 'only accepting a call names one';
    }
    case 'surrender': return extra([]) ?? { k: 'surrender' };
    case 'support': {
      const bad = extra(['do', 'id']);
      if (bad) return bad;
      if (typeof a.do !== 'string' || !(SUPPORT_DOS as readonly string[]).includes(a.do)) return `support do must be one of ${SUPPORT_DOS.join(', ')}`;
      return isInt(a.id, 1, LIMITS.maxSeq) ? { k: 'support', do: a.do as SupportDo, id: a.id } : 'support needs the id of a pursuit';
    }
    default: return `unknown control ${String(a.k).slice(0, 20)}`;
  }
}

/**
 * Parse one client frame. Never throws: anything malformed, oversized, carrying an unknown field or naming an
 * identity comes back as a refusal with its code. Validation against the world (sequence, tick window, whether the
 * driver may do that now) is the authority's.
 */
export function parseClientMessage(raw: string): Parsed {
  const refuse = (code: RefusalCode, why: string, seq: number | null = null): Parsed => ({ ok: false, code, why, seq });
  if (typeof raw !== 'string') return refuse('bad-request', 'text frames only');
  if (raw.length > LIMITS.maxClientMessageBytes) return refuse('bad-request', 'message too large');
  let m: unknown;
  try { m = JSON.parse(raw); } catch { return refuse('bad-request', 'not JSON'); }
  if (!isRecord(m)) return refuse('bad-request', 'a message is an object');
  const seq = isInt(m.seq, 1, LIMITS.maxSeq) ? m.seq : null;
  if (m.t === 'ping') {
    const bad = onlyKeys(m, ['t', 'c']);
    if (bad) return refuse(bad.code, `unexpected field ${bad.key}`);
    return isNum(m.c, 0, 1e15) ? { ok: true, msg: { t: 'ping', c: m.c } } : refuse('bad-request', 'ping needs c');
  }
  if (m.t !== 'in') return refuse('bad-request', 'unknown message type');
  const bad = onlyKeys(m, ['t', 'seq', 'tick', 'a']);
  if (bad) return refuse(bad.code, `unexpected field ${bad.key}`, seq);
  if (seq === null) return refuse('bad-request', 'seq must be a positive integer');
  if (!isInt(m.tick, 0, LIMITS.maxTick)) return refuse('bad-request', 'tick must be a non-negative integer', seq);
  const a = parseAction(m.a);
  if (typeof a === 'string') return refuse(isRecord(m.a) && Object.keys(m.a).some((k) => IDENTITY_FIELDS.includes(k)) ? 'forbidden-field' : 'bad-request', a, seq);
  return { ok: true, msg: { t: 'in', seq, tick: m.tick, a } };
}

// ------------------------------------------------------------------ server to client

/** vehicle kinds by index on the wire */
export const VTYPES = ['mite', 'van', 'rig', 'long', 'train', 'police', 'player', 'pod', 'sport', 'taxi', 'bus', 'tanker', 'tow', 'shuttle'] as const;
export const VSTATES = ['drive', 'park', 'parked', 'leave', 'fuel', 'held', 'broken', 'crashed', 'stopped'] as const;
/** a ship's visible signals; `beacons` is a patrol car's emergency lights (#61), `siren` also an AI responder's */
export const FLAG = { braking: 1, hazard: 2, siren: 4, smoke: 8, emergency: 16, beacons: 32 } as const;
/** `pend` on the wire when there is no pending lane change */
export const NO_PEND = -99;

/**
 * One ship's motion: [id, seg, s, lat, v, lane, pend, sig, flags, state, alpha, crashAng]. Positions are in the
 * coordinates of section `seg` (an index into `Network.segs`).
 */
export type VehTuple = [number, number, number, number, number, number, number, number, number, number, number, number];
/** what does not change about a ship, sent the first time a viewer sees it: [id, type, variant, trailer lengths] */
export type MetaTuple = [number, number, number, number[]];

/** another driver's rig: what anyone on the road can see, and the driver's public name */
export interface RigRec {
  id: number; name: string;
  seg: number; s: number; lat: number; v: number; lane: number; pend: number; sig: number; flags: number; state: number;
  trailers: number[];
  /** on a police shift: the patrol car they are driving instead of their truck (#60) */
  patrol: boolean;
}

/** what a driver's own presentation needs about their rig and career; sent only to that driver */
export interface SelfRec {
  id: number;
  seg: number; s: number; lat: number; v: number; lane: number; pend: number; sig: number; flags: number; state: number;
  /** distance driven, for reconciling across section joins; `epoch` changes whenever the authority moves the rig outright */
  odo: number; epoch: number;
  trailers: number[]; aMax: number; bComf: number; maxBrake: number;
  /** the planned route, as transition ids, sent when `routeV` changes */
  routeV: number; route?: number[]; goal?: [number, number] | null;
  pstate: string; station: string | null;
  st: {
    money: number; earned: number; deliveries: number; fuel: number; speedSet: number; braking: boolean;
    job: unknown; mode: 'title' | 'board' | 'drive'; fines: number; warned: boolean; pax: number; paxFrom: string;
    up: { tank: number; bumper: number; cab: number };
  };
  nav: unknown; hazardMsg: string; limit: number; remain: number; redAhead: boolean; autoHold: boolean;
  routeDiverted: boolean; waypoint: [number, number] | null; quote: unknown; armed: boolean;
  /** the route policy the authority follows for this driver (#55), null for its default routing */
  policy: RoutePolicy | null;
  /** the repair bay has quoted and the rig is leaving it; the lay-by slot the rig is pulling into */
  bayDone: boolean; slotS: number | null;
  /** on a police shift: the department vehicle issued (#60); the truck is parked at HQ meanwhile */
  duty: string | null;
  /** the HQ desk has been seen on this visit and the rig is leaving it */
  hqDone: boolean;
  /** the driver's own underworld standing (#63): on joining, then only in the snapshot after it changed */
  underworld?: UnderworldRec;
  /** the backup this officer has asked for (#62): absent or null with no call open */
  backup?: BackupRec | null;
  /** the sightings this on-duty officer is shown (#65): on joining or starting a shift, then only in the snapshot after they changed */
  intel?: IntelRec;
  /**
   * the traffic stop this driver is party to (#66), as the officer who ordered it or the driver ordered to stop: in
   * every snapshot while it is open and for a few seconds after it ends, absent otherwise
   */
  stop?: StopView;
  /** the roadside inspection at that stop (#67): once the vehicle has stopped, then only in the snapshot after it changed; null when it is over */
  inspect?: InspectView | null;
  /** a stopped vehicle beside this on-duty officer that they may take over now (#67): in every snapshot while it can be, absent otherwise */
  takeOver?: TakeOver;
  /** the dispatch calls this on-duty officer is shown, and their own (#71): on joining or starting a shift, then only in a snapshot after it changed; null once when the shift ends */
  dispatch?: DispatchRec | null;
  /**
   * the duty statement (#72): on joining or starting a shift, then only in a snapshot after it changed. The last one of a
   * shift has `endedMs`; it is sent again if a bonus comes in late
   */
  statement?: DutyRec;
  /**
   * pursuits (#69): the driver's own as its suspect, and for an on-duty officer every one that is on. On joining, then
   * only in a snapshot after it changed; an empty list when there is none any more
   */
  pursuit?: PursuitView[];
}

/** a driver's standing with the underworld, and the contacts who deal with them: told to nobody else */
export interface UnderworldRec { standing: number; contacts: { id: string; name: string; station: string }[] }


/** an incident on the road, as every driver sees it */
export interface IncRec {
  id: number; kind: 'breakdown' | 'accident'; seg: number; lanes: number[]; shoulder: boolean; phase: string;
  front: number; rear: number; cas: number[]; police: number; tow: number; policeHere: boolean; towHere: boolean;
  repairT: number; withPlayer: boolean; blocks: [number, number, number, number][];
}

/** a driver's own event, with world references replaced by ids */
export type EvWire =
  | { kind: 'toast'; msg: string; color?: string; dur?: number }
  | { kind: 'hint'; key: string; msg: string }
  | { kind: 'hintHide' }
  | { kind: 'sfx'; name: string }
  | { kind: 'shake'; dur: number; amount: number }
  /** `illegal`: the illegal work this driver may take here (#63), marked as such and apart from `jobs`; absent if none */
  | { kind: 'board'; station: string; jobs: unknown[]; illegal?: unknown[]; result: unknown }
  | { kind: 'police'; reason: string; fine: number }
  /** this driver's own speed camera fine (#65) */
  | ({ kind: 'camera' } & CameraFine)
  /** the answer to this officer's lookup of `ship` (#65); null when it cannot be looked up, whatever the reason */
  | { kind: 'lookup'; ship: number; reg: Registration | null }
  /** the safe places ahead of `ship` this officer may order it to (#66), in the order `stop` numbers them; empty when there is none or it cannot be stopped */
  | { kind: 'stopPlaces'; ship: number; places: StopPlaceView[] }
  /** a dispatch call this officer saw through (#71): once per call, to each officer credited with it */
  | { kind: 'service'; call: number; type: CallType; tookS: number }
  | { kind: 'repairQuote'; quote: unknown }
  | { kind: 'hqDesk'; desk: HQDesk }
  | { kind: 'docked'; station: string }
  | { kind: 'trans'; trans: number }
  | { kind: 'depart'; seg: number }
  | { kind: 'rigChanged' }
  | { kind: 'routeChanged' };

export interface Snap {
  t: 'snap'; tick: number;
  /** the last input sequence number the authority has applied or refused for this connection */
  ack: number;
  me: SelfRec;
  rigs: RigRec[];
  vehs: VehTuple[];
  meta: MetaTuple[];
  incs: IncRec[];
  /** passengers waiting at each lay-by, by index into `Network.laybys` */
  pax: number[];
  ev: EvWire[];
  /** the public colony market (#58): on joining, then only in the snapshot after it changed */
  market?: MarketWire;
  /** police roadblocks standing now (#70): [section, from, to, closed lanes]. On joining, then only in the snapshot after they changed */
  blocks?: [number, number, number, number[]][];
}

export interface Welcome {
  t: 'welcome'; v: typeof PROTOCOL;
  tick: number; step: number; tickHz: number; snapshotHz: number;
  you: { id: number; name: string };
  /** a fingerprint of the road network: the client refuses to play a world built differently */
  net: string;
  seed: number;
  /** roadworks: [seg, s0, s1, closed lanes] */
  works: [number, number, number, number[]][];
  /** each signal's phase clock at `tick` */
  signals: number[];
  snap: Snap;
}

export type ServerMsg =
  | Welcome
  | Snap
  | { t: 'refused'; seq: number | null; code: RefusalCode; why: string }
  | { t: 'pong'; c: number; tick: number }
  | { t: 'bye'; why: 'replaced' | 'timeout' | 'full' | 'protocol' | 'signed-out' | 'shutdown' };

/** round to a step so a snapshot carries no more precision than the client can use */
export const q = (x: number, k = 10) => Math.round(x * k) / k;

/** a fingerprint of a network's shape: section count, transition count and total length */
export function netFingerprint(net: { segs: { len: number; lanes: number }[]; trans: unknown[] }): string {
  let len = 0, lanes = 0;
  for (const s of net.segs) { len += s.len; lanes += s.lanes; }
  return `${net.segs.length}:${net.trans.length}:${lanes}:${Math.round(len)}`;
}

export type { StopDir, StopPlaceView, StopState, StopView } from '../sim/stop';
export type { CallDo, CallMine, CallResponder, CallState, CallType, CallView, DispatchRec, ServiceRec } from '../sim/dispatch';
