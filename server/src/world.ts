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
   * Saves one account's seat (#49). A copy older than the one stored (by rev)
   * is ignored, so a late write can never put back an earlier state.
   */
  savePlayer(accountId: number, rev: number, state: unknown, worldMs: number): void {
    this.#store.run(
      `INSERT INTO world_players (account_id, rev, state, world_ms) VALUES (?, ?, ?, ?)
       ON CONFLICT (account_id) DO UPDATE SET rev = excluded.rev, state = excluded.state, world_ms = excluded.world_ms
       WHERE excluded.rev >= world_players.rev`,
      accountId,
      rev,
      JSON.stringify(state),
      worldMs,
    );
  }

  players(): { accountId: number; rev: number; state: unknown; worldMs: number }[] {
    return this.#store
      .all<{ account_id: number; rev: number; state: string; world_ms: number }>("SELECT * FROM world_players ORDER BY account_id")
      .map((r) => ({ accountId: r.account_id, rev: r.rev, state: JSON.parse(r.state) as unknown, worldMs: r.world_ms }));
  }

  /**
   * Saves the world's checkpoint with the step it records. World time only
   * moves forward, and never back behind a committed outcome.
   */
  saveWorld(w: { snapshot: unknown; worldMs: number; wallAt: number; step: WorldStep; catchupAfterMs?: number }): void {
    const r = this.#store.run(
      `UPDATE world SET checkpoint = ?, checkpoint_world_ms = ?, world_time_ms = ?, checkpoint_wall_at = ?,
              last_step = ?, last_step_from_ms = ?, last_step_to_ms = ?, catchup_after_ms = COALESCE(?, catchup_after_ms)
       WHERE id = 1 AND world_time_ms <= ?`,
      JSON.stringify(w.snapshot),
      w.worldMs,
      w.worldMs,
      w.wallAt,
      w.step.kind,
      w.step.fromMs,
      w.step.toMs,
      w.catchupAfterMs ?? null,
      w.worldMs,
    );
    if (r.changes !== 1) throw new WorldError(`world time cannot go back to ${w.worldMs}`);
  }

  /** The world row as kept: checkpoint, clocks and the last step. */
  worldRow(): WorldRow {
    const r = this.#store.get<{
      checkpoint: string | null;
      checkpoint_world_ms: number | null;
      world_time_ms: number;
      checkpoint_wall_at: number | null;
      last_step: string | null;
      last_step_from_ms: number | null;
      last_step_to_ms: number | null;
      catchup_after_ms: number | null;
    }>("SELECT * FROM world WHERE id = 1")!;
    return {
      snapshot: r.checkpoint == null ? null : (JSON.parse(r.checkpoint) as unknown),
      checkpointWorldMs: r.checkpoint_world_ms,
      worldMs: r.world_time_ms,
      wallAt: r.checkpoint_wall_at,
      lastStep: r.last_step == null ? null : { kind: r.last_step as WorldStep["kind"], fromMs: r.last_step_from_ms ?? 0, toMs: r.last_step_to_ms ?? 0 },
      catchupAfterMs: r.catchup_after_ms,
    };
  }

  /** World time of the latest committed one-time event, or 0. */
  lastSettledWorldMs(): number {
    return this.#store.get<{ t: number | null }>("SELECT MAX(world_time_ms) AS t FROM settlements")!.t ?? 0;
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

  /**
   * Contracts whose status the books changed at or after `worldMs` (#57): what a restored engine must reconcile its
   * freight books with, since those are kept only with checkpoints.
   */
  contractsSettledSince(worldMs: number): { id: string; status: string }[] {
    return this.#store
      .all<{ id: string; status: string }>(
        `SELECT DISTINCT c.id, c.status FROM contracts c
         JOIN settlements s ON substr(s.event_id, 1, length(c.id) + 10) = 'contract:' || c.id || ':'
         WHERE s.world_time_ms >= ? ORDER BY c.id`,
        worldMs,
      );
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

/** A step the world took, recorded with the checkpoint it produced. */
export interface WorldStep {
  readonly kind: "active" | "quiet" | "catch-up" | "restore";
  readonly fromMs: number;
  readonly toMs: number;
}

export interface WorldRow {
  readonly snapshot: unknown;
  readonly checkpointWorldMs: number | null;
  readonly worldMs: number;
  readonly wallAt: number | null;
  readonly lastStep: WorldStep | null;
  readonly catchupAfterMs: number | null;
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
