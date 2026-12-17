// World time, the periodic checkpoint, and the stable identifiers of
// contracts and incidents. Status changes on contracts and incidents go
// through SettlementService so they commit with their ledger entries.
import { randomUUID } from "node:crypto";
import type { Store } from "./storage/sqlite.ts";

export class WorldError extends Error {
  override name = "WorldError";
}

/** A new stable identifier for a contract ("c_…") or incident ("i_…"). */
export function stableId(kind: "contract" | "incident"): string {
  return `${kind === "contract" ? "c" : "i"}_${randomUUID()}`;
}

export interface ContractOffer {
  readonly id: string;
  /** The station where the cargo is loaded (recorded departure depot). */
  readonly depotStation: string;
  readonly destinationStation: string;
  readonly cargo: string;
  readonly quantity: number;
  readonly quotedPay: number;
  readonly legality?: "legit" | "underworld";
  readonly offeredWorldMs: number;
  readonly deadlineWorldMs?: number | null;
}

export interface Contract extends Required<ContractOffer> {
  readonly accountId: number | null;
  readonly status: string;
  readonly version: number;
}

export interface IncidentOpen {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly subjectAccountId?: number | null;
  readonly contractId?: string | null;
  readonly openedWorldMs: number;
}

export interface Incident extends Required<IncidentOpen> {
  readonly version: number;
}

export class WorldStore {
  readonly #store: Store;

  constructor(store: Store) {
    this.#store = store;
  }

  worldTimeMs(): number {
    return this.#store.get<{ t: number }>("SELECT world_time_ms AS t FROM world WHERE id = 1")!.t;
  }

  /** World time only moves forward; it stops during downtime (ADR 0002). */
  advanceTo(worldTimeMs: number): void {
    if (!Number.isSafeInteger(worldTimeMs) || worldTimeMs < 0) throw new WorldError("world time must be a non-negative integer");
    const r = this.#store.run(
      "UPDATE world SET world_time_ms = ? WHERE id = 1 AND world_time_ms <= ?",
      worldTimeMs,
      worldTimeMs,
    );
    if (r.changes !== 1) throw new WorldError(`world time cannot go back to ${worldTimeMs}`);
  }

  /** Saves positions and traffic. These may rewind by one interval after a crash. */
  saveCheckpoint(snapshot: unknown, worldTimeMs: number): void {
    this.#store.run(
      "UPDATE world SET checkpoint = ?, checkpoint_world_ms = ? WHERE id = 1",
      JSON.stringify(snapshot),
      worldTimeMs,
    );
  }

  loadCheckpoint(): { snapshot: unknown; worldTimeMs: number } | null {
    const row = this.#store.get<{ checkpoint: string | null; at: number | null }>(
      "SELECT checkpoint, checkpoint_world_ms AS at FROM world WHERE id = 1",
    );
    return row?.checkpoint == null ? null : { snapshot: JSON.parse(row.checkpoint), worldTimeMs: row.at ?? 0 };
  }

  /**
   * Records an offered contract. Offering the same ID again with the same
   * terms is a no-op, so a restarted authority can repeat it safely.
   */
  offerContract(o: ContractOffer): Contract {
    if (!Number.isSafeInteger(o.quantity) || o.quantity <= 0) throw new WorldError("quantity must be a positive integer");
    if (!Number.isSafeInteger(o.quotedPay) || o.quotedPay < 0) throw new WorldError("quotedPay must be a non-negative integer");
    const existing = this.contract(o.id);
    if (existing) {
      const same =
        existing.depotStation === o.depotStation &&
        existing.destinationStation === o.destinationStation &&
        existing.cargo === o.cargo &&
        existing.quantity === o.quantity &&
        existing.quotedPay === o.quotedPay &&
        existing.legality === (o.legality ?? "legit");
      if (!same) throw new WorldError(`contract ${o.id} already exists with different terms`);
      return existing;
    }
    this.#store.run(
      `INSERT INTO contracts (id, status, depot_station, destination_station, cargo, quantity, quoted_pay,
                              legality, offered_world_ms, deadline_world_ms)
       VALUES (?, 'offered', ?, ?, ?, ?, ?, ?, ?, ?)`,
      o.id,
      o.depotStation,
      o.destinationStation,
      o.cargo,
      o.quantity,
      o.quotedPay,
      o.legality ?? "legit",
      o.offeredWorldMs,
      o.deadlineWorldMs ?? null,
    );
    return this.contract(o.id)!;
  }

  contract(id: string): Contract | null {
    const r = this.#store.get<ContractRow>("SELECT * FROM contracts WHERE id = ?", id);
    return r ? contractFromRow(r) : null;
  }

  contractsFor(accountId: number): Contract[] {
    return this.#store.all<ContractRow>("SELECT * FROM contracts WHERE account_id = ? ORDER BY offered_world_ms, id", accountId).map(contractFromRow);
  }

  openIncident(i: IncidentOpen): Incident {
    const existing = this.incident(i.id);
    if (existing) {
      if (existing.kind !== i.kind || existing.subjectAccountId !== (i.subjectAccountId ?? null)) {
        throw new WorldError(`incident ${i.id} already exists with different details`);
      }
      return existing;
    }
    this.#store.run(
      "INSERT INTO incidents (id, kind, status, subject_account_id, contract_id, opened_world_ms) VALUES (?, ?, ?, ?, ?, ?)",
      i.id,
      i.kind,
      i.status,
      i.subjectAccountId ?? null,
      i.contractId ?? null,
      i.openedWorldMs,
    );
    return this.incident(i.id)!;
  }

  incident(id: string): Incident | null {
    const r = this.#store.get<IncidentRow>("SELECT * FROM incidents WHERE id = ?", id);
    return r
      ? {
          id: r.id,
          kind: r.kind,
          status: r.status,
          subjectAccountId: r.subject_account_id,
          contractId: r.contract_id,
          openedWorldMs: r.opened_world_ms,
          version: r.version,
        }
      : null;
  }
}

interface ContractRow {
  id: string;
  account_id: number | null;
  status: string;
  depot_station: string;
  destination_station: string;
  cargo: string;
  quantity: number;
  quoted_pay: number;
  legality: "legit" | "underworld";
  offered_world_ms: number;
  deadline_world_ms: number | null;
  version: number;
}

interface IncidentRow {
  id: string;
  kind: string;
  status: string;
  subject_account_id: number | null;
  contract_id: string | null;
  opened_world_ms: number;
  version: number;
}

function contractFromRow(r: ContractRow): Contract {
  return {
    id: r.id,
    accountId: r.account_id,
    status: r.status,
    depotStation: r.depot_station,
    destinationStation: r.destination_station,
    cargo: r.cargo,
    quantity: r.quantity,
    quotedPay: r.quoted_pay,
    legality: r.legality,
    offeredWorldMs: r.offered_world_ms,
    deadlineWorldMs: r.deadline_world_ms,
    version: r.version,
  };
}
