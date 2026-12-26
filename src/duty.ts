/**
 * Duty pay, the capture bonus and professional conduct (#72), kept as `duty`. Rules: docs/duty-pay.md.
 *
 * Every change to an officer's money or reputation is one outcome with an event id of its own, committed with the
 * officer's seat, and the statement (`DutyBook`) is kept in that seat: neither can be ahead of the other, and an event
 * repeated or met again after a restart is counted once.
 *
 * Conduct is judged on what finished checks have found and on time, never on what a vehicle really carried: a guilty
 * driver whose load was missed counts exactly as an innocent one.
 */
import { ARREST } from './arrest';
import type { ServiceRec } from './sim/dispatch';
import { CALL_NAMES } from './sim/dispatch';
import { newWork, type CareerWork } from './sim/career';
import { PAY_RATE, type DutyLine, type DutyRec, type DutyStatement } from './sim/duty';
import type { OfficerStanding } from './sim/fleet';
import type { ArrestCase, WorldSystem } from './multiplayer/lifecycle';
import { CANCELLED_BY_OFFICER, stopKey, type StopRecord } from './stops';

export const DUTY = {
  /** salary for each whole paid minute, and how many are paid at a time */
  rate: PAY_RATE, everyMin: 5,
  /** time counts while the officer has used a control that did something within this long */
  activeMs: 3 * 60_000,
  /** the share of salary kept back below a reputation, worst first */
  trims: [{ below: -20, share: 0.2 }, { below: 0, share: 0.1 }],
  /** below 0, one point of reputation comes back for so many paid minutes */
  recoverMin: 30,
  bump: { pay: 20, reputation: 1 }, crash: { pay: 100, reputation: 3 }, wrongful: { pay: 150 },
  /** contacts with one ship this close together are one */
  contactMs: 10_000,
  /** a capture pays this in all, shared; each who shares gains the reputation */
  capture: { pay: 300, reputation: 3 },
  service: { reputation: 2 },
  /** a human driver counts for police once in this long: for a capture, a service, an inspection */
  driverMs: 6 * 3_600_000,
  /** stopping the same vehicle again, with nothing found, within this long */
  repeatMs: 30 * 60_000, repeat: 2, harassment: 5,
  /** an order called off and given again this soon is one encounter: calling off is the only way to change an order */
  againMs: 2 * 60_000,
  /** calling off this many orders to one vehicle within `repeatMs` costs a little, each time it comes to that many */
  calledOff: { orders: 4, reputation: 2 },
  /** standing with nothing being checked, beyond these; time waiting for backup that was called is left out, up to a limit */
  heldS: 90, held: 2, heldLongS: 240, heldLong: 5, backupS: 180,
  /** statements of finished shifts kept, those the HQ desk shows, and the lines each lists */
  shiftsKept: 10, shiftsShown: 5, linesKept: 40,
} as const;

/** what the statement and the ledger call each thing. #73 reads achievements from the ledger by these */
export const REASON = {
  salary: 'duty pay', trim: 'conduct adjustment', recovery: 'recovery', bump: 'bump', crash: 'crash', wrongful: 'wrongful arrest',
  capture: 'capture bonus', conduct: 'conduct', service: 'service',
} as const;

export interface DutyEntry { balance: 'funds' | 'reputation'; amount: number; reason: string }

/** a shift as it is kept: its statement, and what is needed to go on with it */
export interface Shift extends Omit<DutyStatement, 'paidMin' | 'dueMin'> {
  id: string;
  /** time on duty that counts, whole minutes of it paid, and salary payments made */
  paidMs: number; settledMin: number; payments: number;
}
/** a stop this officer ordered, for judging the next one of the same vehicle */
interface PastStop {
  driver: string | null; key: string | null; ship: number; session: number; atMs: number; stopped: boolean; heavy: boolean;
  /** orders called off in this encounter that no mark has been given for */
  off: number;
}
/** an officer's own books. Plain JSON, kept in the seat */
export interface DutyBook {
  shift: Shift | null;
  /** finished shifts, newest first */
  past: Shift[];
  /** the last control that did something */
  activeMs: number;
  /** paid minutes towards the next point of recovery */
  recovered: number;
  stops: PastStop[];
}
export const newBook = (): DutyBook => ({ shift: null, past: [], activeMs: 0, recovered: 0, stops: [] });
/** when a human driver last counted for police, by what for. Kept in the driver's own seat */
export type Counted = Partial<Record<'capture' | 'service' | 'inspection', number>>;

/** an officer's account as the world has it: `book`, `standing` and `counted` are the seat's own, and changed in place */
export interface DutyAccount { key: string; book: DutyBook; standing: OfficerStanding; counted: Counted; onDuty: boolean; connected: boolean }

export interface DutyEvent {
  key: string; eventId: string; entries: DutyEntry[];
  /** a share of a capture's bonus: the incident it is for, and whether this one marks it paid */
  capture?: { id: string; first: boolean };
  /** a complete inspection, to keep a record of */
  inspection?: true;
}
export interface DutyWorld {
  accounts(): Iterable<DutyAccount>;
  account(key: string): DutyAccount | null;
  /** commit an event, once by its id; the seat goes with it */
  commit(e: DutyEvent): void;
  /** the seat has changed without an event */
  touched(key: string): void;
  tell(key: string, msg: string, good: boolean): void;
  stops(): readonly StopRecord[];
  /** the officer's part in the stop: a check is running, and what finished checks have shown */
  working(stop: number): boolean;
  found(stop: number): { grounds: boolean; heavy: boolean; deep: boolean; complete: boolean };
  /** whether the stopped vehicle's driver is there and not in a crash */
  present(stop: number): boolean;
  /** backup `key` called that has not come yet */
  backupComing(key: string): boolean;
}

interface Timer {
  /** who ordered the stop: a repeat is theirs, whoever ends it */
  by: string;
  /** when the vehicle was last seen by a camera or a witness, as of the order */
  seenMs: number | null;
  backupMs: number;
  /** each officer's time holding the vehicle with nothing being checked */
  idleMs: Record<string, number>;
}
export interface DutyCheckpoint { v: number; timers: [string, Timer][] }
export const DUTY_VERSION = 1;

/** the work an officer is credited with (#73), kept in step with the ledger entries it is read back from */
const workOf = (a: DutyAccount): CareerWork => (a.standing.work ??= newWork());
const minutes = (ms: number) => Math.floor(ms / 60_000);
export const trimOf = (reputation: number) => DUTY.trims.find((t) => reputation < t.below)?.share ?? 0;

export class Duty implements WorldSystem {
  readonly name = 'duty';
  private timers = new Map<string, Timer>();
  /** each officer's last contact with each ship, not kept: a restart leaves nobody touching */
  private contacts = new Map<string, Map<number, { atMs: number; crash: boolean }>>();
  /** the last service looked at, told once for each of its officers */
  private service: { id: string; fresh: boolean } | null = null;
  /** when this server's traffic began: ship numbers from before it mean other ships */
  private sinceMs = 0;

  constructor(private readonly world: DutyWorld, private readonly nowMs: () => number) {}

  // ---------- time and salary ----------

  step(ms: number): void {
    const now = this.nowMs();
    for (const a of this.world.accounts()) {
      const b = a.book;
      if (a.onDuty && !b.shift) {
        b.shift = { id: `${a.key}:${now}`, startedMs: now, endedMs: null, paidMs: 0, settledMin: 0, payments: 0, base: 0, adjustment: 0, total: 0, reputation: 0, lines: [], earlier: 0 };
        b.activeMs = now;
        this.world.touched(a.key);
      } else if (!a.onDuty && b.shift) this.close(a, now);
      else if (b.shift && this.idle(a, now) === null) {
        b.shift.paidMs += ms;
        if (minutes(b.shift.paidMs) - b.shift.settledMin >= DUTY.everyMin) this.pay(a);
      }
    }
    const open = this.world.stops().filter((r) => r.state === 'stopped');
    for (const r of open) this.hold(r, ms);
    if (this.timers.size > 60) { const known = new Set(this.world.stops().map(stopKey)); for (const k of this.timers.keys()) if (!known.has(k)) this.timers.delete(k); }
  }

  /** a control that did something */
  used(key: string): void { const a = this.world.account(key); if (a?.onDuty) a.book.activeMs = this.nowMs(); }

  /** why time does not count for pay now; null while it does */
  private idle(a: DutyAccount, now: number): string | null {
    if (!a.book.shift) return 'the shift has ended';
    if (!a.connected) return 'you are not connected';
    return now - a.book.activeMs > DUTY.activeMs ? `no control used for ${DUTY.activeMs / 60_000} minutes` : null;
  }

  /** the whole minutes not yet paid, less what a poor reputation takes off; and what those minutes mend of it */
  private pay(a: DutyAccount): void {
    const s = a.book.shift;
    const due = s ? minutes(s.paidMs) - s.settledMin : 0;
    if (!s || !due) return;
    const base = due * DUTY.rate, trim = Math.round(base * trimOf(a.standing.reputation));
    s.settledMin += due; s.payments++; s.base += base; s.adjustment -= trim; s.total += base - trim;
    this.fund(a, base - trim); workOf(a).salary += base;
    const entries: DutyEntry[] = [{ balance: 'funds', amount: base, reason: REASON.salary }];
    if (trim) entries.push({ balance: 'funds', amount: -trim, reason: REASON.trim });
    if (a.standing.reputation >= 0) a.book.recovered = 0;
    else {
      a.book.recovered += due;
      if (a.book.recovered >= DUTY.recoverMin) {
        a.book.recovered -= DUTY.recoverMin;
        entries.push({ balance: 'reputation', amount: 1, reason: REASON.recovery });
        this.write(a, `${DUTY.recoverMin} minutes on duty`, 0, 1);
      }
    }
    this.world.commit({ key: a.key, eventId: `duty:${s.id}:${s.payments}`, entries });
  }

  /** pays the whole minutes so far: an officer's career is about to be looked at (#73) */
  settle(key: string): void { const a = this.world.account(key); if (a) this.pay(a); }

  private close(a: DutyAccount, now: number): void {
    this.pay(a);
    const s = a.book.shift!;
    s.endedMs = now; s.paidMs = s.settledMin * 60_000;
    a.book.past = [s, ...a.book.past].slice(0, DUTY.shiftsKept);
    a.book.shift = null;
    this.world.touched(a.key);
  }

  // ---------- the statement ----------

  private fund(a: DutyAccount, amount: number): void { a.standing.funds = (a.standing.funds ?? 0) + amount; }

  /** a line on the shift under way, or on the last one when it is over, with what it does to the wallet and reputation */
  private write(a: DutyAccount, text: string, pay: number, reputation: number): void {
    const s = a.book.shift ?? a.book.past[0];
    a.standing.reputation += reputation;
    this.fund(a, pay);
    if (s) {
      const line: DutyLine = { atMs: this.nowMs(), text, pay, reputation };
      s.lines.push(line); s.total += pay; s.reputation += reputation;
      while (s.lines.length > DUTY.linesKept) { s.lines.shift(); s.earlier++; }
    }
    this.world.touched(a.key);
  }

  /** what `amount` can take: never more than the officer has, counting the whole minutes not yet paid */
  private take(a: DutyAccount, amount: number): number {
    if ((a.standing.funds ?? 0) < amount) this.pay(a);
    return Math.min(amount, Math.max(0, a.standing.funds ?? 0));
  }

  private charge(a: DutyAccount, eventId: string, text: string, reason: string, pay: number, reputation: number): number {
    const taken = this.take(a, pay);
    this.write(a, short(text, pay, taken), -taken, -reputation);
    const entries: DutyEntry[] = [];
    if (taken) entries.push({ balance: 'funds', amount: -taken, reason });
    if (reputation) entries.push({ balance: 'reputation', amount: -reputation, reason });
    if (entries.length) this.world.commit({ key: a.key, eventId, entries });
    return taken;
  }

  view(a: DutyAccount): DutyRec | null {
    const s = a.book.shift ?? a.book.past[0];
    if (!s) return null;
    const why = this.idle(a, this.nowMs());
    return { ...statementOf(s), counting: why === null, why, wallet: a.standing.funds ?? 0, standing: a.standing.reputation };
  }
  /** the last finished shifts, for the HQ desk */
  past(a: DutyAccount): DutyStatement[] { return a.book.past.slice(0, DUTY.shiftsShown).map(statementOf); }

  // ---------- bumps and crashes ----------

  /**
   * The patrol car has touched ship `ship`. One scrape is many contacts, and a bump may be the start of a crash: contacts
   * with one ship no more than `contactMs` apart are one, and a crash takes the place of the bump just before it.
   */
  contact(key: string, what: 'bump' | 'crash', atFault: boolean, ship: number): void {
    const a = this.world.account(key), now = this.nowMs();
    if (!a?.onDuty || !atFault) return;
    const near = this.contacts.get(key) ?? new Map<number, { atMs: number; crash: boolean }>();
    this.contacts.set(key, near);
    for (const [k, c] of near) if (now - c.atMs > DUTY.contactMs) near.delete(k);
    const last = near.get(ship);
    if (last && (last.crash || what === 'bump')) { last.atMs = now; return; }
    // the latest bump, with this ship or another, became this crash; it is made good once
    const was = what === 'crash' ? [...near.values()].filter((c) => !c.crash).sort((x, y) => y.atMs - x.atMs)[0] : undefined, { pay, reputation } = DUTY[what];
    if (was) was.crash = true;
    const taken = this.charge(a, `${what}:${key}:${now}:${ship}`, what === 'bump' ? 'Bump, your fault' : was ? 'The bump became a crash, your fault' : 'Crash, your fault',
      REASON[what], was ? pay - DUTY.bump.pay : pay, was ? reputation - DUTY.bump.reputation : reputation);
    near.set(ship, { atMs: now, crash: what === 'crash' });
    this.world.tell(key, `${what === 'bump' ? 'Bump' : 'Crash'}, your fault: ${taken} from your duty pay`, false);
  }

  // ---------- arrests ----------

  /** a wrongful arrest: the pay it costs, for the arrest's own outcome to carry with the loss of reputation */
  wrongful(key: string): number {
    const a = this.world.account(key);
    if (!a) return 0;
    const taken = this.take(a, DUTY.wrongful.pay);
    this.write(a, short('Wrongful arrest', DUTY.wrongful.pay, taken), -taken, -ARREST.wrongful);
    return taken;
  }

  /** a capture: one bonus, shared equally by the arresting officer and everyone who finished a check at the stop */
  capture(c: ArrestCase, subject: string | null): void {
    const shares = [...new Set([c.by, ...c.attended])].map((k) => this.world.account(k)).filter((a): a is DutyAccount => !!a);
    if (!this.fresh('capture', subject ? [subject] : [])) {
      for (const a of shares) this.write(a, 'Capture: no bonus, a driver counts once in 6 hours', 0, 0);
      return;
    }
    const each = Math.floor(DUTY.capture.pay / shares.length), rest = DUTY.capture.pay - each * shares.length;
    for (const a of shares) {
      const first = a.key === c.by, pay = each + (first ? rest : 0);
      this.write(a, shares.length > 1 ? `Capture, shared by ${shares.length}` : 'Capture', pay, DUTY.capture.reputation); workOf(a).captures++;
      this.world.commit({
        key: a.key, eventId: `bonus:${c.id}:${a.key}`, capture: { id: c.id, first },
        entries: [{ balance: 'funds', amount: pay, reason: REASON.capture }, { balance: 'reputation', amount: DUTY.capture.reputation, reason: REASON.capture }],
      });
      this.world.tell(a.key, `Capture bonus: ${pay}`, true);
    }
  }

  /** whether none of these human drivers has counted for this lately; they have now */
  private fresh(what: keyof Counted, drivers: readonly string[]): boolean {
    const now = this.nowMs(), who = drivers.map((k) => this.world.account(k)).filter((a): a is DutyAccount => !!a);
    if (who.some((a) => now - (a.counted[what] ?? -Infinity) < DUTY.driverMs)) return false;
    for (const a of who) { a.counted[what] = now; this.world.touched(a.key); }
    return true;
  }

  // ---------- dispatch ----------

  /** `key` is credited with a finished call (#71) */
  served(key: string, s: ServiceRec): void {
    const a = this.world.account(key), id = `service:${s.id}:${s.atMs}`;
    if (!a) return;
    if (this.service?.id !== id) this.service = { id, fresh: this.fresh('service', s.drivers) };
    const name = `${CALL_NAMES[s.type]} call finished`;
    if (!this.service.fresh) { this.write(a, `${name}: no reputation, a driver counts once in 6 hours`, 0, 0); return; }
    this.write(a, name, 0, DUTY.service.reputation);
    if (s.type === 'stranded') workOf(a).motorists++; else if (s.type === 'collision') workOf(a).collisions++;
    this.world.commit({ key, eventId: `${id}:${key}`, entries: [{ balance: 'reputation', amount: DUTY.service.reputation, reason: `${REASON.service}: ${s.type}` }] });
  }

  // ---------- conduct at stops ----------

  /** an order has been given; `seenMs`: when a camera or a witness last saw that vehicle */
  ordered(r: StopRecord, seenMs: number | null): void { this.timers.set(stopKey(r), { by: r.officer, seenMs, backupMs: 0, idleMs: {} }); }
  private timerOf(r: StopRecord): Timer {
    let t = this.timers.get(stopKey(r));
    if (!t) this.timers.set(stopKey(r), (t = { by: r.officer, seenMs: null, backupMs: 0, idleMs: {} }));
    return t;
  }

  /** time a stopped driver is kept with nothing being checked. A lost connection is nobody's misconduct */
  private hold(r: StopRecord, ms: number): void {
    const t = this.timerOf(r);
    if (!this.world.account(r.officer)?.connected || !this.world.present(r.id) || this.world.working(r.id)) return;
    if (t.backupMs < DUTY.backupS * 1000 && this.world.backupComing(r.officer)) { t.backupMs += ms; return; }
    t.idleMs[r.officer] = (t.idleMs[r.officer] ?? 0) + ms;
  }

  /**
   * A stop is over; `arrest` when an arrest ended it, which has been counted for what it was. Each officer answers for
   * the time they held the vehicle, and the one who ordered the stop for ordering it; at most one deduction each, the worse.
   */
  ended(r: StopRecord, arrest: boolean): void {
    const id = stopKey(r), t = this.timerOf(r), f = this.world.found(r.id), now = this.nowMs();
    this.timers.delete(id);
    const clean = !f.grounds && !arrest && r.state !== 'refused', marks = new Map<string, { text: string; cost: number }>();
    const mark = (key: string, text: string, cost: number) => { if (cost > (marks.get(key)?.cost ?? 0)) marks.set(key, { text, cost }); };
    const again = this.repeated(r, t, f, now);
    if (clean) {
      if (again === 'harassment') mark(t.by, 'Harassment: the same vehicle ordered to stop again and again with nothing found', DUTY.harassment);
      else if (again === 'calledOff') mark(t.by, `${DUTY.calledOff.orders} orders to the same vehicle called off within 30 minutes`, DUTY.calledOff.reputation);
      else if (again === 'repeat') mark(t.by, 'The same vehicle stopped twice in 30 minutes with nothing found', DUTY.repeat);
      for (const [key, ms] of Object.entries(t.idleMs)) {
        if (ms > DUTY.heldLongS * 1000) mark(key, 'Held a vehicle far longer than needed', DUTY.heldLong);
        else if (ms > DUTY.heldS * 1000) mark(key, 'Held a vehicle longer than needed', DUTY.held);
      }
    }
    for (const [key, m] of marks) {
      const a = this.world.account(key);
      if (!a) continue;
      this.charge(a, `conduct:${id}:${key}`, m.text, REASON.conduct, 0, m.cost);
      this.world.tell(key, `${m.text}: ${m.cost} off your reputation`, false);
    }
    // a complete inspection of a vehicle let go earns nothing: a record of it is kept for a career's achievements (#73)
    const a = this.world.account(r.officer);
    if (!a || !clean || marks.size || again || !f.complete || r.state !== 'released' || !this.fresh('inspection', r.target.kind === 'driver' ? [r.target.key] : [])) return;
    this.write(a, 'Inspection complete', 0, 0); workOf(a).inspections++;
    this.world.commit({ key: a.key, eventId: `inspection:${id}:${a.key}`, entries: [], inspection: true });
  }

  /**
   * Whether the officer who ordered `r` had stopped that vehicle lately with nothing found and nothing new to go on, or
   * keeps calling off orders to it; and remember this one.
   */
  private repeated(r: StopRecord, t: Timer, f: ReturnType<DutyWorld['found']>, now: number): 'repeat' | 'harassment' | 'calledOff' | null {
    const a = this.world.account(t.by), stopped = r.stoppedMs !== null;
    // an order that came to nothing through nobody's choice, or the driver's, is not counted
    if (!a || (!stopped && r.state !== 'refused' && r.why !== CANCELLED_BY_OFFICER)) return null;
    const same = (p: PastStop) => r.target.kind === 'driver' ? p.driver === r.target.key
      : p.driver === null && ((p.key !== null && p.key === r.target.key) || (p.session === this.sinceMs && p.ship === r.target.ship));
    const book = a.book, recent = book.stops.filter((p) => same(p) && r.orderedMs - p.atMs < DUTY.repeatMs);
    // called off and given again: the order before this one was the beginning of the same encounter
    const start = recent[0] && !recent[0].stopped && r.orderedMs - recent[0].atMs < DUTY.againMs ? recent[0] : null;
    if (start) book.stops.splice(book.stops.indexOf(start), 1);
    const before = start ? recent.slice(1) : recent, last = before[0];
    const excused = !!last && ((t.seenMs !== null && t.seenMs > last.atMs) || (last.heavy && f.deep));
    // something found, a driver who ran, or a new reason: the count starts afresh
    const afresh = f.grounds || r.state === 'refused' || excused;
    book.stops = book.stops.filter((p) => now - p.atMs < DUTY.repeatMs && !(afresh && same(p)));
    this.world.touched(a.key);
    if (f.grounds || r.state === 'refused') return null;
    const target = r.target;
    book.stops.unshift({ driver: target.kind === 'driver' ? target.key : null, key: target.kind === 'ai' ? target.key : null, ship: target.kind === 'ai' ? target.ship : 0, session: this.sinceMs, atMs: now, stopped, heavy: f.heavy, off: (start && !afresh ? start.off : 0) + (stopped ? 0 : 1) });
    if (!stopped) {
      const all = book.stops.filter(same);
      if (all.reduce((n, p) => n + p.off, 0) < DUTY.calledOff.orders) return null;
      for (const p of all) p.off = 0;
      return 'calledOff';
    }
    if (afresh || !before.some((p) => p.stopped)) return null;
    return before.length >= 2 ? 'harassment' : 'repeat';
  }

  // ---------- keeping ----------

  checkpoint(): DutyCheckpoint { return { v: DUTY_VERSION, timers: [...this.timers].map(([k, t]) => [k, structuredClone(t)]) }; }
  restore(data: unknown): void {
    const d = data as Partial<DutyCheckpoint> | undefined;
    this.timers.clear(); this.contacts.clear(); this.service = null;
    if (d?.v === DUTY_VERSION) for (const [k, t] of d.timers ?? []) this.timers.set(k, structuredClone(t));
  }
  /** the world has come back from a save, with other ships on its roads */
  restarted(): void { this.sinceMs = this.nowMs(); }
}

const short = (text: string, asked: number, taken: number) => (taken < asked ? `${text} (${asked - taken} written off)` : text);
const statementOf = (s: Shift): DutyStatement => ({
  startedMs: s.startedMs, endedMs: s.endedMs, paidMin: minutes(s.paidMs), dueMin: minutes(s.paidMs) - s.settledMin,
  base: s.base, adjustment: s.adjustment, total: s.total, reputation: s.reputation, lines: s.lines.map((l) => ({ ...l })), earlier: s.earlier,
});
