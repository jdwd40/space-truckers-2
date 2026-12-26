// An account's careers. Balances change only through SettlementService; the
// profession changes only at the Police HQ desk (#60, `changeRole`).
import type { Store } from "./storage/sqlite.ts";

export type Role = "trucker" | "officer";

export interface TruckerCareer {
  readonly funds: number;
  readonly legitReputation: number;
  readonly underworldReputation: number;
  /** Docked station, or null while on the road. */
  readonly station: string | null;
  readonly vehicles: readonly { readonly id: string; readonly model: string }[];
  /** The truck parked at Police HQ while its driver is on a police shift (#60). */
  readonly parkedRig: string | null;
}

export interface OfficerCareer {
  /** Spendable officer pay, separate from trucker money. */
  readonly funds: number;
  readonly professionalReputation: number;
  readonly rank: number;
  /** Department vehicle issued for the current shift; officers own none. */
  readonly issuedVehicle: string | null;
}

/** A profession change made at the HQ desk, as the authority reports it. */
export interface RoleChange {
  readonly role: Role;
  /** The department vehicle issued, starting a shift; null ending one. */
  readonly vehicle: string | null;
}

/** The police work an officer has been credited with, over the whole career (#73). */
export interface CareerWork {
  /** All salary ever paid, before any adjustment: time on duty at a fixed rate. */
  readonly salary: number;
  readonly inspections: number;
  readonly motorists: number;
  readonly collisions: number;
  readonly captures: number;
}

/** A promotion made at the HQ desk, with what its rank asks for (#73). */
export interface Promotion {
  readonly rank: number;
  readonly needs: CareerWork & { readonly reputation: number };
}

export class CareerError extends Error {
  override name = "CareerError";
}

export interface Careers {
  readonly accountId: number;
  readonly name: string;
  readonly role: Role;
  readonly trucker: TruckerCareer;
  readonly officer: OfficerCareer;
}

export class CareerStore {
  readonly #store: Store;

  constructor(store: Store) {
    this.#store = store;
  }

  /** Creates both careers for a new account. Call inside the account's creation transaction. */
  createFor(accountId: number, startStation: string, starterRig: { id: string; model: string }, worldTimeMs: number): void {
    this.#store.run("INSERT INTO trucker_careers (account_id, station) VALUES (?, ?)", accountId, startStation);
    this.#store.run("INSERT INTO officer_careers (account_id) VALUES (?)", accountId);
    this.#store.run(
      "INSERT INTO trucker_vehicles (id, account_id, model, acquired_world_ms) VALUES (?, ?, ?, ?)",
      starterRig.id,
      accountId,
      starterRig.model,
      worldTimeMs,
    );
  }

  get(accountId: number): Careers | null {
    const row = this.#store.get<{
      name: string;
      role: Role;
      t_funds: number;
      legit_reputation: number;
      underworld_reputation: number;
      station: string | null;
      parked_rig: string | null;
      o_funds: number;
      professional_reputation: number;
      rank: number;
      issued_vehicle: string | null;
    }>(
      `SELECT a.name, a.role,
              t.funds AS t_funds, t.legit_reputation, t.underworld_reputation, t.station, t.parked_rig,
              o.funds AS o_funds, o.professional_reputation, o.rank, o.issued_vehicle
       FROM accounts a
       JOIN trucker_careers t ON t.account_id = a.id
       JOIN officer_careers o ON o.account_id = a.id
       WHERE a.id = ?`,
      accountId,
    );
    if (!row) return null;
    const vehicles = this.#store.all<{ id: string; model: string }>(
      "SELECT id, model FROM trucker_vehicles WHERE account_id = ? ORDER BY acquired_world_ms, id",
      accountId,
    );
    return {
      accountId,
      name: row.name,
      role: row.role,
      trucker: {
        funds: row.t_funds,
        legitReputation: row.legit_reputation,
        underworldReputation: row.underworld_reputation,
        station: row.station,
        vehicles,
        parkedRig: row.parked_rig,
      },
      officer: {
        funds: row.o_funds,
        professionalReputation: row.professional_reputation,
        rank: row.rank,
        issuedVehicle: row.issued_vehicle,
      },
    };
  }

  /**
   * The police work the books credit this officer with (#73): from the
   * ledger's entries by reason, as src/duty.ts names them, and the officer's
   * own inspection records. Each is there once however often it was reported.
   */
  work(accountId: number): CareerWork {
    const w = this.#store.get<{ salary: number; motorists: number; collisions: number; captures: number }>(
      `SELECT COALESCE(SUM(CASE WHEN balance = 'funds' AND reason = 'duty pay' THEN amount END), 0) AS salary,
              COUNT(CASE WHEN balance = 'professional_reputation' AND reason = 'service: stranded' THEN 1 END) AS motorists,
              COUNT(CASE WHEN balance = 'professional_reputation' AND reason = 'service: collision' THEN 1 END) AS collisions,
              COUNT(CASE WHEN balance = 'professional_reputation' AND reason = 'capture bonus' THEN 1 END) AS captures
       FROM ledger_entries WHERE account_id = ? AND career = 'officer'`,
      accountId,
    )!;
    const i = this.#store.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM incidents WHERE subject_account_id = ? AND status = 'recorded' AND kind = 'inspection'",
      accountId,
    )!;
    return { salary: w.salary, inspections: i.n, motorists: w.motorists, collisions: w.collisions, captures: w.captures };
  }

  /**
   * Keeps a promotion (#73), inside the caller's transaction. It is one rank
   * up from the stored one, and the books themselves must show everything the
   * rank asks for; anything else is refused. Rank never goes down.
   */
  promoteInTransaction(accountId: number, p: Promotion): void {
    if (!this.#store.inTransaction) throw new CareerError("promoteInTransaction needs an open transaction");
    const now = this.#store.get<{ rank: number; reputation: number }>(
      "SELECT rank, professional_reputation AS reputation FROM officer_careers WHERE account_id = ?",
      accountId,
    );
    if (!now) throw new CareerError(`account ${accountId} has no officer career`);
    if (p.rank !== now.rank + 1) throw new CareerError(`account ${accountId} has rank ${now.rank}: no promotion to ${p.rank}`);
    const has = { ...this.work(accountId), reputation: now.reputation };
    const short = (Object.keys(has) as (keyof typeof has)[]).filter((k) => !(has[k] >= p.needs[k]));
    if (short.length) {
      throw new CareerError(`account ${accountId} has not earned rank ${p.rank}: ${short.map((k) => `${k} ${has[k]} of ${p.needs[k]}`).join(", ")}`);
    }
    this.#store.run("UPDATE officer_careers SET rank = ? WHERE account_id = ?", p.rank, accountId);
  }

  /**
   * Keeps a profession change made at the HQ desk (#60). Starting a shift
   * makes the account an officer with `vehicle` issued and parks the
   * trucker's rig; ending it gives the vehicle back and the rig with it. Only
   * the role changes: both careers' money, reputation and rank stay as they
   * are. Guarded by the role it changes from, so a change reported twice is
   * kept once ("repeated"). A change that contradicts the stored role in any
   * other way is refused.
   */
  changeRole(accountId: number, change: RoleChange): "applied" | "repeated" {
    return this.#store.transaction(() => this.changeRoleInTransaction(accountId, change));
  }

  /** `changeRole` inside the caller's transaction, so it commits with the seat it changed (#49 outcomes). */
  changeRoleInTransaction(accountId: number, change: RoleChange): "applied" | "repeated" {
    if (!this.#store.inTransaction) throw new CareerError("changeRoleInTransaction needs an open transaction");
    return this.#store.savepoint(() => {
      const from: Role = change.role === "officer" ? "trucker" : "officer";
      const now = this.#store.get<{ role: Role; issued_vehicle: string | null }>(
        "SELECT a.role, o.issued_vehicle FROM accounts a JOIN officer_careers o ON o.account_id = a.id WHERE a.id = ?",
        accountId,
      );
      if (!now) throw new CareerError(`no account ${accountId}`);
      if (now.role === change.role) {
        if (now.issued_vehicle === change.vehicle) return "repeated";
        throw new CareerError(`account ${accountId} is already ${change.role} with ${now.issued_vehicle ?? "no vehicle"}`);
      }
      if (change.role === "officer" && !change.vehicle) throw new CareerError("a shift needs an issued vehicle");
      this.#store.run("UPDATE accounts SET role = ? WHERE id = ? AND role = ?", change.role, accountId, from);
      this.#store.run("UPDATE officer_careers SET issued_vehicle = ? WHERE account_id = ?", change.vehicle, accountId);
      const rig = change.role === "officer"
        ? (this.#store.get<{ id: string }>("SELECT id FROM trucker_vehicles WHERE account_id = ? ORDER BY acquired_world_ms, id LIMIT 1", accountId)?.id ?? null)
        : null;
      this.#store.run("UPDATE trucker_careers SET parked_rig = ? WHERE account_id = ?", rig, accountId);
      return "applied";
    });
  }
}
