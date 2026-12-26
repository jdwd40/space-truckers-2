// Keeps the persistent world in the database (#49, ADR 0002).
//
// - Outcomes (a contract taken, money paid or charged) commit as they happen,
//   each in one transaction with its seat, exactly once: the settlement's
//   event ID is the game event, so a repeat is a no-op. A police shift started
//   or ended at the HQ desk (#60) commits the same way: the account's role and
//   issued vehicle with the seat that carries the duty, never one without the
//   other; a repeat finds the role already set and changes nothing. So does a
//   promotion (#73), which the books themselves must bear out.
// - A disconnect saves its seat at once, so the grace period it starts
//   survives a crash.
// - A checkpoint saves the world and every seat in one transaction, with the
//   step that led to it. Positions may rewind by one checkpoint interval after a
//   crash; money and contracts never do, because restore takes them from the
//   ledger and the contracts table, not from the checkpoint.
// - World time stops while the server is down. A downtime catch-up, if
//   configured, is applied once per downtime and recorded with its checkpoint.
import { CareerError, type OfficerCareer } from "../careers.ts";
import type { Persistence } from "../index.ts";
import { SettlementError, type LedgerEntryInput, type Transition } from "../settlement.ts";
import { WorldError, type WorldStep } from "../world.ts";
import type { Engine, EngineCheckpoint, EngineOutcome, EngineSeatState, EngineWorldState } from "./engine.ts";
import type { WorldKeeping } from "./host.ts";

/** A world tick is 20 ms; outcome ticks become world milliseconds. */
const TICK_MS = 20;

export interface KeeperOptions {
  /** Real time, for the checkpoint's wall clock and downtime. */
  readonly now?: () => number;
  /** Test-only: runs inside a checkpoint's transaction, before it commits. */
  readonly beforeCheckpointCommit?: (step: WorldStep) => void;
  /** Reports an outcome the books or the careers refused; the world keeps running. */
  readonly onRefused?: (outcome: EngineOutcome, err: Error) => void;
}

export interface KeeperStats {
  committed: number;
  repeated: number;
  refused: number;
  checkpoints: number;
  lastCheckpointMs: number;
  maxCheckpointMs: number;
}

/** What an outcome does to underworld standing (#63), as a ledger entry of the same settlement; none for legal work. */
function standingEntry(accountId: number, o: { readonly standing?: number; readonly contractId: string | null; readonly reason: string }): LedgerEntryInput[] {
  if (!o.standing) return [];
  return [{
    accountId,
    career: "trucker",
    balance: "underworld_reputation",
    amount: o.standing,
    reason: o.reason,
    ...(o.contractId ? { ref: { kind: "contract" as const, id: o.contractId } } : {}),
  }];
}

/** What an arrest charges the trucker (#68), as ledger entries of the settlement that fails the contract. */
function arrestEntries(accountId: number, o: { readonly fine?: number; readonly legit?: number; readonly contractId: string }): LedgerEntryInput[] {
  const entry = (balance: "funds" | "legit_reputation", amount: number): LedgerEntryInput[] =>
    amount ? [{ accountId, career: "trucker", balance, amount, reason: "arrest", ref: { kind: "contract", id: o.contractId } }] : [];
  return [...entry("funds", -(o.fine ?? 0)), ...entry("legit_reputation", o.legit ?? 0)];
}

/** What an outcome does to an officer's own pay and reputation (#68, #72), as ledger entries; `incident` is what they are for. */
function officerEntries(accountId: number, list: readonly { balance: "funds" | "reputation"; amount: number; reason: string }[], incident?: string): LedgerEntryInput[] {
  return list.filter((e) => e.amount).map((e) => ({
    accountId, career: "officer", balance: e.balance === "funds" ? "funds" : "professional_reputation", amount: e.amount, reason: e.reason,
    ...(incident ? { ref: { kind: "incident" as const, id: incident } } : {}),
  }));
}

/** The account a seat key ("a<id>") belongs to. */
export function accountOf(key: string): number {
  const m = /^a(\d+)$/.exec(key);
  if (!m) throw new Error(`not an account seat: ${key}`);
  return Number(m[1]);
}

export class WorldKeeper implements WorldKeeping {
  readonly #p: Persistence;
  readonly #opts: KeeperOptions;
  readonly stats: KeeperStats = { committed: 0, repeated: 0, refused: 0, checkpoints: 0, lastCheckpointMs: 0, maxCheckpointMs: 0 };

  constructor(persistence: Persistence, opts: KeeperOptions = {}) {
    this.#p = persistence;
    this.#opts = opts;
  }

  /**
   * The kept world to resume, or null for a new one. Each seat is its newest
   * saved copy, with money from the ledger and its contract as the contracts
   * table has it (a delivery committed after the copy was saved clears it).
   * minTick keeps world time from running back behind any committed outcome.
   */
  restorePoint(): { checkpoint: EngineCheckpoint; minTick: number; settled: { id: string; status: string }[] } | null {
    const row = this.#p.world.worldRow();
    const world = row.snapshot as EngineWorldState | null;
    const players = this.#p.world.players();
    if (!world && !players.length) return null;
    const seats: EngineSeatState[] = [];
    for (const pl of players) {
      const ss = pl.state as EngineSeatState;
      const careers = this.#p.careers.get(pl.accountId);
      if (!careers) continue;
      let job = ss.st.job;
      let contractId = ss.contractId;
      if (contractId) {
        const c = this.#p.world.contract(contractId);
        if (!c || c.status !== "accepted" || c.accountId !== pl.accountId) {
          job = null;
          contractId = null;
        }
      }
      // a shift is as the careers record it (#60); the seat committed with the role change agrees unless edited by hand
      let st: EngineSeatState["st"] = { ...ss.st, money: careers.trucker.funds, job };
      let duty = ss.duty ?? null;
      if (careers.role === "trucker" && duty) {
        st = { ...st, fuel: duty.truckFuel };
        duty = null;
      } else if (careers.role === "officer" && careers.officer.issuedVehicle && duty?.vehicle !== careers.officer.issuedVehicle) {
        duty = { vehicle: careers.officer.issuedVehicle, truckFuel: duty?.truckFuel ?? (typeof st["fuel"] === "number" ? st["fuel"] : 1) };
      }
      // standing, like money, is as the ledger has it (#63), and so are the officer's pay and reputation (#72)
      const officer = this.#officer(pl.accountId, careers.officer);
      seats.push({ ...ss, contractId, st, duty, underworld: careers.trucker.underworldReputation, officer });
    }
    const base: EngineWorldState = world ?? { v: 1, tick: 0, clk: 0, quietCarryMs: 0, signals: [], pax: [], systems: {} };
    // seats saved before any checkpoint (a crash in the first interval) come back in a world of the configured seed
    const minTick = Math.ceil(Math.max(row.worldMs, this.#p.world.lastSettledWorldMs()) / TICK_MS);
    // what became of contracts since the checkpoint: the engine's freight books stop at the checkpoint, the ledger does not
    const settled = this.#p.world.contractsSettledSince(row.checkpointWorldMs ?? 0);
    return { checkpoint: { ...base, seats }, minTick, settled };
  }

  /**
   * Commits outcomes (one tick's, from the host) in one transaction, with the
   * seats they carry: the seat as it stood when they happened, never a later
   * one. An outcome the books refuse is rolled back on its own and reported;
   * any other failure rolls back the lot and throws, for the host to retry.
   */
  commit(engine: Engine, outcomes: readonly EngineOutcome[]): void {
    const counts = { committed: 0, repeated: 0, refused: 0 };
    const refusals: [EngineOutcome, Error][] = [];
    this.#p.store.transaction(() => {
      const seats = new Map<string, { state: EngineSeatState | null; worldMs: number }>();
      for (const o of outcomes) {
        try {
          const status = this.#p.store.savepoint(() => this.#apply(o));
          counts[status === "already-applied" ? "repeated" : "committed"]++;
        } catch (err) {
          // the books refusing an outcome (a contract id they already hold with other terms included) never stops the
          // queue: only a failure to write does
          if (!(err instanceof SettlementError || err instanceof CareerError || err instanceof WorldError)) throw err;
          counts.refused++;
          refusals.push([o, err]);
        }
        seats.set(o.key, { state: o.seat ?? engine.seatState(o.key), worldMs: o.tick * TICK_MS });
      }
      for (const [key, s] of seats) if (s.state) this.#p.world.savePlayer(accountOf(key), s.state.rev, s.state, s.worldMs);
    });
    this.stats.committed += counts.committed;
    this.stats.repeated += counts.repeated;
    this.stats.refused += counts.refused;
    for (const [o, err] of refusals) {
      if (o.t === "rank") this.#restand(engine, o.key);
      this.#opts.onRefused?.(o, err);
    }
  }

  /** An officer's standing as the books have it. */
  #officer(accountId: number, o: OfficerCareer) {
    return { rank: o.rank, reputation: o.professionalReputation, funds: o.funds, work: this.#p.careers.work(accountId) };
  }

  /** The running world gave a rank the books do not bear out (#73): its seat goes back to theirs, or it would keep the vehicles. */
  #restand(engine: Engine, key: string): void {
    const careers = this.#p.careers.get(accountOf(key));
    if (careers) engine.correctOfficer(key, this.#officer(careers.accountId, careers.officer));
  }

  saveSeat(engine: Engine, key: string): void {
    this.#p.store.transaction(() => this.#saveSeatIn(engine, key));
  }

  checkpoint(engine: Engine, step: WorldStep, catchupAfterMs?: number): void {
    const t0 = performance.now();
    this.#p.store.transaction(() => {
      for (const key of engine.seatKeys()) this.#saveSeatIn(engine, key);
      this.#p.world.saveWorld({
        snapshot: engine.worldState(),
        worldMs: engine.worldMs(),
        wallAt: (this.#opts.now ?? Date.now)(),
        step,
        catchupAfterMs,
      });
      this.#opts.beforeCheckpointCommit?.(step);
    });
    const ms = performance.now() - t0;
    this.stats.checkpoints++;
    this.stats.lastCheckpointMs = ms;
    this.stats.maxCheckpointMs = Math.max(this.stats.maxCheckpointMs, ms);
  }

  /**
   * Applies the downtime policy after a restart (ADR 0002
   * `downtimeCatchUpSeconds`): up to that much world time for the time the
   * server was down, once per downtime. Returns the world milliseconds applied.
   */
  catchUp(engine: Engine, maxSeconds: number): number {
    const row = this.#p.world.worldRow();
    if (maxSeconds <= 0 || row.wallAt === null || row.checkpointWorldMs === null) return 0;
    if (row.catchupAfterMs === row.checkpointWorldMs) return 0;
    const down = Math.max(0, (this.#opts.now ?? Date.now)() - row.wallAt);
    const ms = Math.min(maxSeconds * 1000, down);
    const from = engine.worldMs();
    if (ms > 0) engine.quietStep(ms);
    // a contract clock that ran out during the catch-up is committed before the world that has closed it is kept.
    // The commit and the checkpoint are two transactions: a crash between them repeats the catch-up on the next start
    // (the outcomes are already applied, so nothing settles twice; world time gains up to one more catch-up).
    const outcomes = engine.drainOutcomes();
    if (outcomes.length) this.commit(engine, outcomes);
    this.checkpoint(engine, { kind: "catch-up", fromMs: from, toMs: engine.worldMs() }, row.checkpointWorldMs);
    return engine.worldMs() - from;
  }

  #saveSeatIn(engine: Engine, key: string): void {
    const ss = engine.seatState(key);
    if (!ss) return;
    this.#p.world.savePlayer(accountOf(key), ss.rev, ss, engine.worldMs());
  }

  #apply(o: EngineOutcome): "applied" | "already-applied" {
    const accountId = accountOf(o.key);
    const worldTimeMs = o.tick * TICK_MS;
    if (o.t === "contract") {
      return this.#p.settlement.settleInTransaction({
        eventId: o.eventId,
        worldTimeMs,
        transitions: [{ entity: "contract", id: o.contractId, from: "accepted", to: o.to }],
        entries: [...arrestEntries(accountId, o), ...standingEntry(accountId, o)],
      }).status;
    }
    if (o.t === "arrest") {
      const { kind, contractId } = o.arrest;
      // a capture stands on the contract it ended, settled just before it: if the books hold that as delivered, there was none
      if (contractId && this.#p.world.contract(contractId)?.status !== "failed") {
        throw new SettlementError("stale-transition", `contract ${contractId} did not fail: no capture for ${o.eventId}`);
      }
      this.#p.world.openIncident({
        id: o.eventId, kind: kind === "capture" ? "capture" : "wrongful-arrest", status: "open",
        subjectAccountId: o.subject ? accountOf(o.subject) : null, contractId, openedWorldMs: worldTimeMs,
      });
      return this.#p.settlement.settleInTransaction({
        eventId: o.eventId,
        worldTimeMs,
        transitions: [{ entity: "incident", id: o.eventId, from: "open", to: "recorded" }],
        entries: officerEntries(accountId, [
          { balance: "reputation", amount: o.reputation ?? 0, reason: "wrongful arrest" }, { balance: "funds", amount: o.pay ?? 0, reason: "wrongful arrest" },
        ], o.eventId),
      }).status;
    }
    if (o.t === "duty") {
      const transitions: Transition[] = [];
      if (o.capture) {
        // a bonus stands on its capture: if the books refused that, there is none
        const c = this.#p.world.incident(o.capture.id);
        if (c?.kind !== "capture" || (c.status !== "recorded" && c.status !== "paid")) throw new SettlementError("stale-transition", `no capture ${o.capture.id} for ${o.eventId}`);
        if (o.capture.first) transitions.push({ entity: "incident", id: o.capture.id, from: "recorded", to: "paid" });
      }
      if (o.inspection) {
        // the officer's own record, for their career (#73)
        this.#p.world.openIncident({ id: o.eventId, kind: "inspection", status: "open", subjectAccountId: accountId, contractId: null, openedWorldMs: worldTimeMs });
        transitions.push({ entity: "incident", id: o.eventId, from: "open", to: "recorded" });
      }
      return this.#p.settlement.settleInTransaction({ eventId: o.eventId, worldTimeMs, transitions, entries: officerEntries(accountId, o.entries, o.capture?.id) }).status;
    }
    if (o.t === "rank") {
      if (this.#p.settlement.isSettled(o.eventId)) return "already-applied";
      this.#p.careers.promoteInTransaction(accountId, o);
      this.#p.world.openIncident({ id: o.eventId, kind: "promotion", status: "open", subjectAccountId: accountId, contractId: null, openedWorldMs: worldTimeMs });
      return this.#p.settlement.settleInTransaction({
        eventId: o.eventId, worldTimeMs, transitions: [{ entity: "incident", id: o.eventId, from: "open", to: "recorded" }],
      }).status;
    }
    if (o.t === "role") {
      const status = this.#p.careers.changeRoleInTransaction(accountId, { role: o.role, vehicle: o.vehicle });
      return status === "repeated" ? "already-applied" : "applied";
    }
    if (o.t === "accept") {
      const c = o.contract;
      this.#p.world.offerContract({
        id: c.id,
        depotStation: c.from,
        destinationStation: c.to,
        cargo: c.commodity ?? c.cargo,
        quantity: c.quantity ?? 1,
        quotedPay: Math.max(0, Math.round(c.pay)),
        ...(c.illegal ? { legality: "underworld" as const } : {}),
        offeredWorldMs: worldTimeMs,
        deadlineWorldMs: worldTimeMs + Math.round(c.targetSeconds * 1000),
      });
      return this.#p.settlement.settleInTransaction({
        eventId: o.eventId,
        worldTimeMs,
        transitions: [{ entity: "contract", id: c.id, from: "offered", to: "accepted", assignTo: accountId }],
      }).status;
    }
    const transitions: Transition[] = o.contractId ? [{ entity: "contract", id: o.contractId, from: "accepted", to: "delivered" }] : [];
    const entries: LedgerEntryInput[] = o.amount
      ? [{
          accountId,
          career: "trucker",
          balance: "funds",
          amount: o.amount,
          reason: o.reason,
          ...(o.contractId ? { ref: { kind: "contract" as const, id: o.contractId } } : {}),
        }]
      : [];
    entries.push(...standingEntry(accountId, o));
    if (!transitions.length && !entries.length) return "already-applied";
    return this.#p.settlement.settleInTransaction({ eventId: o.eventId, worldTimeMs, transitions, entries }).status;
  }
}
