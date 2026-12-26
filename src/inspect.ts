/**
 * Roadside inspections (#67): what an officer checks at a vehicle they have stopped (#66), kept as `inspect`. Rules:
 * docs/inspections.md. One inspection per stop, by the stop's id.
 *
 * What a vehicle really carries is asked for in one place, `finish`, when a check has run its time. Until then nothing
 * said to anybody, and no timing, depends on it; afterwards an officer is told what that check could find, never that
 * there was more.
 */
import type { WorldSystem } from './multiplayer/lifecycle';
import { GROUNDS, type CheckKind, type Declared, type FindingCode, type InspectView, type TakeOver } from './sim/inspection';
import type { Registration } from './sim/sightings';
import type { StopRecord, Stops } from './stops';
import type { Veh } from './traffic';

export const INSPECT = {
  /** how long each check takes, in seconds */
  seconds: { papers: 5, cargo: 10, scan: 12, deep: 12 } as Record<CheckKind, number>,
  /** the patrol car must stand this near the vehicle, end to end */
  near: 60,
  /** an officer standing this near can take the stop over: room behind the first officer's car */
  nearTake: 200,
  /** a backup unit standing this near the vehicle can scan it */
  unitNear: 300,
  /** the share of standard scans that read heavy: over a hidden compartment, and over anything else */
  heavyHidden: 0.6, heavyOther: 0.15,
  /** a stop can be taken over from an officer who has been further than `awayFrom` from it for this long */
  awayS: 10, awayFrom: 300,
  /** earlier stops of the same vehicle that count as repeated */
  repeatMs: 30 * 60_000,
  /** scan readings kept, by driver and load */
  readingsKept: 200,
} as const;

/** what is aboard a stopped vehicle. Server only. `load` tells one load from another, for the one reading each gets */
export interface Aboard {
  declared: Declared;
  /** `short`: more than declared. `other`: goods the papers do not name, in plain sight. `hidden`: the same, in a compartment */
  kind: 'genuine' | 'short' | 'other' | 'hidden';
  /** what a check that sees it reports */
  found: string | null;
  load: object | string;
}
export interface Finding { check: CheckKind; code: FindingCode; text: string; by: string; name: string; vehicle: string; startedMs: number; endedMs: number }
export interface Inspection {
  stop: number;
  /** time spent on checks begun and not finished */
  spent: Partial<Record<CheckKind, { startedMs: number; ms: number }>>;
  running: CheckKind | null;
  done: Finding[];
  registration: Registration | null; declared: Declared | null;
  stopsBefore: number;
  handingOver: boolean;
  /** how long the officer has been away from the vehicle */
  awayMs: number;
  /** everyone who has held the stop, in order */
  officers: string[];
}

export interface InspectOfficer { key: string; veh: Veh; road: boolean }
export interface InspectWorld {
  stops: Stops;
  officers(): InspectOfficer[];
  /** an officer's public name, and the department vehicle they are driving */
  nameOf(key: string): string;
  vehicleOf(key: string): string;
  /** whether the department vehicle `key` is driving can see into compartments (`FleetVehicle.scanner`) */
  deepScanner(key: string): boolean;
  /** AI patrol units on the road */
  units(): Veh[];
  aboard(r: StopRecord, v: Veh): Aboard;
  registration(v: Veh): Registration | null;
}
export interface InspectCheckpoint { v: number; list: Inspection[]; readings: [string, number][] }
export const INSPECT_VERSION = 1;

const secret = () => globalThis.crypto.getRandomValues(new Uint32Array(1))[0];
const gap = (a: Veh, b: Veh) => Math.hypot(a.x - b.x, a.y - b.y) - Math.max(a.totLen, b.totLen);
const beside = (officer: Veh, v: Veh, within: number = INSPECT.near) => gap(officer, v) <= within && officer.v <= 1;

export class Inspect implements WorldSystem {
  readonly name = 'inspect';
  private list = new Map<number, Inspection>();
  /** each load's one scan reading, so that scanning it again cannot average it out */
  private readings = new Map<string, number>();
  private shipReadings = new WeakMap<object, number>();

  /** when this server's traffic began: ship numbers from before it mean other ships */
  private sinceMs = 0;

  constructor(private readonly world: InspectWorld, private readonly nowMs: () => number, private readonly entropy: () => number = secret) {}

  // ---------- what an officer asks ----------

  /** start or go on with a check; why not, or null */
  start(key: string, check: CheckKind): string | null {
    const at = this.mine(key);
    if (typeof at === 'string') return at;
    const { i, r, v } = at;
    if (i.running) return 'finish the check under way first';
    if (i.done.some((d) => d.check === check)) return 'that check is done';
    if (check === 'cargo' && !i.done.some((d) => d.check === 'papers')) return 'check the papers first';
    if (check === 'deep' && !this.deep(key, v)) return 'that needs an inspection unit: call for backup';
    if (check === 'scan' && i.done.some((d) => d.check === 'deep')) return 'that check is done';
    const why = this.apart(r, v);
    if (why) return why;
    i.running = check;
    i.spent[check] ??= { startedMs: this.nowMs(), ms: 0 };
    return null;
  }
  /** offer the stop to any officer who comes, or withdraw the offer */
  handOver(key: string, on: boolean): string | null {
    const at = this.mine(key);
    if (typeof at === 'string') return at;
    at.i.handingOver = on;
    return null;
  }
  /** take over the stop of ship `shipId`: finished checks and time already spent go with it. Returns who had it, or why not */
  takeOver(key: string, shipId: number): { from: string } | string {
    const o = this.world.officers().find((x) => x.key === key);
    if (!o?.road) return 'the patrol car is not on the road';
    const { stops } = this.world;
    const r = stops.records().find((x) => x.state === 'stopped' && stops.vehicle(x.id)?.id === shipId), v = r && stops.vehicle(r.id);
    if (!r || !v) return 'that vehicle is not stopped';
    if (r.officer === key) return 'you have this stop already';
    if (!beside(o.veh, v, INSPECT.nearTake)) return 'park beside the vehicle first';
    const i = this.of(r);
    if (!this.free(i)) return 'another officer has this stop';
    const from = r.officer;
    if (!stops.transfer(r.id, key)) return 'you already have a vehicle stopped';
    i.handingOver = false; i.awayMs = 0;
    if (!i.officers.includes(key)) i.officers.push(key);
    return { from };
  }

  /** the stop `key` may end with an arrest (#68), standing at the vehicle; or why not. It says nothing about the evidence */
  arrestable(key: string): StopRecord | string {
    const at = this.mine(key);
    return typeof at === 'string' ? at : this.apart(at.r, at.v) ?? (at.v.state === 'crashed' ? 'wait until the crash has been cleared' : at.r);
  }
  /** everyone who finished a check at a stop, in the order of their first */
  attended(stop: number): string[] { return [...new Set(this.list.get(stop)?.done.map((d) => d.by) ?? [])]; }

  /** whether a check is running at a stop, and not standing still (#72) */
  working(stop: number): boolean {
    const i = this.list.get(stop), r = this.world.stops.record(stop), v = this.world.stops.vehicle(stop);
    return !!i?.running && !!r && !!v && !this.pause(i, r, v);
  }

  private free(i: Inspection): boolean { return i.handingOver || i.awayMs >= INSPECT.awayS * 1000; }
  /** a stop `key` is parked beside and may take over now */
  offeredTo(key: string): TakeOver | null {
    const o = this.world.officers().find((x) => x.key === key), { stops } = this.world;
    if (!o?.road) return null;
    for (const r of stops.records()) {
      if (r.state !== 'stopped' || r.officer === key) continue;
      const i = this.list.get(r.id), v = i && this.free(i) ? stops.vehicle(r.id) : null;
      if (v && beside(o.veh, v, INSPECT.nearTake)) return { ship: v.id, by: this.world.nameOf(r.officer) };
    }
    return null;
  }

  /** the inspection `key` holds, with its stop and vehicle; or why there is none */
  private mine(key: string): { i: Inspection; r: StopRecord; v: Veh } | string {
    const r = this.world.stops.openFor(key), v = r && this.world.stops.vehicle(r.id);
    if (!r || r.officer !== key) return 'you have no vehicle stopped';
    if (r.state !== 'stopped' || !v) return 'the vehicle has not stopped yet';
    return { i: this.of(r), r, v };
  }
  private of(r: StopRecord): Inspection {
    let i = this.list.get(r.id);
    if (!i) {
      this.list.set(r.id, (i = {
        stop: r.id, spent: {}, running: null, done: [], registration: null, declared: null,
        stopsBefore: this.world.stops.records().filter((x) => x.id !== r.id && x.stoppedMs !== null && r.orderedMs - x.orderedMs < INSPECT.repeatMs && same(x, r) && (r.target.kind === 'driver' || r.target.key !== null || x.orderedMs >= this.sinceMs)).length,
        handingOver: false, awayMs: 0, officers: [r.officer],
      }));
    }
    return i;
  }

  /** why the officer cannot work on the vehicle from where they are; null when they can */
  private apart(r: Readonly<StopRecord>, v: Veh): string | null {
    const o = this.world.officers().find((x) => x.key === r.officer);
    if (!o || !o.road) return 'the officer is away';
    if (gap(o.veh, v) > INSPECT.near) return 'park nearer the vehicle';
    return beside(o.veh, v) ? null : 'stop the patrol car first';
  }
  /** whether a scanner that sees into compartments is at the vehicle: the officer's own, or a backup unit's */
  private deep(key: string, v: Veh): boolean {
    return this.world.deepScanner(key) || this.world.units().some((u) => !u.dead && u.v < 3 && Math.hypot(u.x - v.x, u.y - v.y) < INSPECT.unitNear + v.totLen);
  }

  // ---------- time ----------

  step(ms: number): void {
    const { stops } = this.world, officers = this.world.officers();
    for (const r of stops.records()) {
      if (r.state !== 'stopped') continue;
      const v = stops.vehicle(r.id);
      if (!v) continue;
      const i = this.of(r), o = officers.find((x) => x.key === r.officer);
      i.awayMs = !o || !o.road || Math.hypot(o.veh.x - v.x, o.veh.y - v.y) > INSPECT.awayFrom ? i.awayMs + ms : 0;
      if (!i.running || this.pause(i, r, v)) continue;
      const t = i.spent[i.running]!;
      t.ms += ms;
      if (t.ms >= INSPECT.seconds[i.running] * 1000) this.finish(i, r, v);
    }
    // an inspection is kept as long as its stop is
    if (this.list.size > 60) for (const id of this.list.keys()) if (!stops.record(id)) this.list.delete(id);
  }

  /** why the check under way is standing still; null while it runs */
  private pause(i: Inspection, r: Readonly<StopRecord>, v: Veh): string | null {
    return (r.waiting ? r.why : null) ?? this.apart(r, v) ?? (i.running === 'deep' && !this.deep(r.officer, v) ? 'the inspection unit has gone' : null);
  }

  private finish(i: Inspection, r: StopRecord, v: Veh): void {
    const check = i.running!, a = this.world.aboard(r, v);
    let code: FindingCode, text: string;
    if (check === 'papers') {
      i.declared = { ...a.declared }; i.registration = this.world.registration(v);
      code = 'in-order'; text = 'Papers in order';
    } else if (check === 'cargo') {
      if (a.kind === 'short') { code = 'more'; text = `More aboard than declared: ${a.found}`; }
      else if (a.kind === 'other') { code = 'other'; text = `Not on the papers: ${a.found}`; }
      else { code = 'matches'; text = 'Cargo matches the papers'; }
    } else if (check === 'deep') {
      if (a.kind === 'hidden') { code = 'compartment'; text = `Hidden compartment: ${a.found}`; } else { code = 'clear'; text = 'No hidden compartment'; }
    } else if (this.reading(a.load) < (a.kind === 'hidden' ? INSPECT.heavyHidden : INSPECT.heavyOther)) { code = 'heavy'; text = 'Reads heavy: inconclusive. An inspection unit could tell'; }
    else { code = 'clear'; text = 'Nothing unusual'; }
    i.done.push({ check, code, text, by: r.officer, name: this.world.nameOf(r.officer), vehicle: this.world.vehicleOf(r.officer), startedMs: i.spent[check]!.startedMs, endedMs: this.nowMs() });
    delete i.spent[check]; i.running = null;
  }

  private reading(load: object | string): number {
    const was = typeof load === 'string' ? this.readings.get(load) : this.shipReadings.get(load);
    if (was !== undefined) return was;
    const n = (this.entropy() >>> 0) / 4294967296;
    if (typeof load === 'string') {
      this.readings.set(load, n);
      if (this.readings.size > INSPECT.readingsKept) this.readings.delete(this.readings.keys().next().value!);
    } else this.shipReadings.set(load, n);
    return n;
  }

  // ---------- what is shown and kept ----------

  /** what `key` is shown of the inspection at stop `r`; null before the vehicle has stopped */
  viewFor(key: string, r: StopRecord): InspectView | null {
    const v = this.world.stops.vehicle(r.id), i = this.list.get(r.id);
    if (r.state !== 'stopped' || !v || !i) return null;
    const running = i.running && { check: i.running, leftS: Math.max(0, Math.ceil(INSPECT.seconds[i.running] - i.spent[i.running]!.ms / 1000)), paused: this.pause(i, r, v) };
    if (r.officer !== key) return { stop: r.id, role: 'driver', running, done: i.done.map((d) => ({ check: d.check, clear: d.code !== 'heavy' && !GROUNDS.includes(d.code) })) };
    const did = (c: CheckKind) => i.done.some((d) => d.check === c), can: CheckKind[] = [];
    const blocked = this.apart(r, v);
    if (!i.running && !blocked) {
      if (!did('papers')) can.push('papers'); else if (!did('cargo')) can.push('cargo');
      if (!did('deep')) { if (this.deep(key, v)) can.push('deep'); else if (!did('scan')) can.push('scan'); }
    }
    const against = i.done.filter((d) => GROUNDS.includes(d.code));
    return {
      stop: r.id, role: 'officer', running, done: i.done.map(({ check, code, text, name }) => ({ check, code, text, by: name })),
      registration: i.registration, declared: i.declared, discrepancies: against.map((d) => d.text), grounds: against.length > 0,
      can, blocked, stopsBefore: i.stopsBefore, handingOver: i.handingOver,
    };
  }
  /** the record of the inspection at a stop: the evidence an arrest is judged on (#68). Server only */
  recordOf(stop: number): Readonly<Inspection> | null { return this.list.get(stop) ?? null; }
  /** the findings at a stop that support an arrest (#68). Server only */
  groundsOf(stop: number): readonly Finding[] { return this.list.get(stop)?.done.filter((d) => GROUNDS.includes(d.code)) ?? []; }

  checkpoint(): InspectCheckpoint {
    return { v: INSPECT_VERSION, list: [...this.list.values()].filter((i) => this.world.stops.record(i.stop)).map((i) => structuredClone(i)), readings: [...this.readings] };
  }
  restore(data: unknown): void {
    const d = data as Partial<InspectCheckpoint> | undefined;
    this.list.clear(); this.readings.clear(); this.sinceMs = this.nowMs();
    if (!d || d.v !== INSPECT_VERSION) return;
    for (const i of d.list ?? []) this.list.set(i.stop, structuredClone(i));
    for (const [k, n] of d.readings ?? []) this.readings.set(k, n);
  }
}

const same = (a: StopRecord, b: StopRecord): boolean =>
  a.target.kind === 'driver' ? b.target.kind === 'driver' && a.target.key === b.target.key
    : b.target.kind === 'ai' && (a.target.key !== null ? a.target.key === b.target.key : a.target.ship === b.target.ship);
