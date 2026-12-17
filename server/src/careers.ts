// Read side of an account's careers. Balances change only through
// SettlementService; role changes belong to the HQ rules (#60).
import type { Store } from "./storage/sqlite.ts";

export type Role = "trucker" | "officer";

export interface TruckerCareer {
  readonly funds: number;
  readonly legitReputation: number;
  readonly underworldReputation: number;
  /** Docked station, or null while on the road. */
  readonly station: string | null;
  readonly vehicles: readonly { readonly id: string; readonly model: string }[];
}

export interface OfficerCareer {
  /** Spendable officer pay, separate from trucker money. */
  readonly funds: number;
  readonly professionalReputation: number;
  readonly rank: number;
  /** Department vehicle issued for the current shift; officers own none. */
  readonly issuedVehicle: string | null;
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
      o_funds: number;
      professional_reputation: number;
      rank: number;
      issued_vehicle: string | null;
    }>(
      `SELECT a.name, a.role,
              t.funds AS t_funds, t.legit_reputation, t.underworld_reputation, t.station,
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
      },
      officer: {
        funds: row.o_funds,
        professionalReputation: row.professional_reputation,
        rank: row.rank,
        issuedVehicle: row.issued_vehicle,
      },
    };
  }
}
