// One-time settlement: a state transition and its ledger entries commit
// together, exactly once per event ID (#40, #47).
//
// - The event ID names the game event, not the request: "contract:<id>:delivered",
//   "incident:<id>:inspection". Two officers attending one inspection, a
//   client retrying after a reconnect, or the authority replaying after a
//   restart all produce the same ID, and only the first applies.
// - Each transition is guarded by its expected from-status, so two different
//   events that race to settle the same contract cannot both succeed.
// - Everything runs in one BEGIN IMMEDIATE transaction: a crash, a thrown
//   error or a failed guard leaves no partial entry, balance or status.
import { createHash } from "node:crypto";
import type { Store } from "./storage/sqlite.ts";

export type Career = "trucker" | "officer";
export type BalanceKind = "funds" | "legit_reputation" | "underworld_reputation" | "professional_reputation";
export type RefKind = "contract" | "incident" | "account";

/** Which balances each career has. Kept in step with the CHECK in migration 2. */
export const CAREER_BALANCES: Readonly<Record<Career, readonly BalanceKind[]>> = {
  trucker: ["funds", "legit_reputation", "underworld_reputation"],
  officer: ["funds", "professional_reputation"],
};

const CAREER_TABLE: Readonly<Record<Career, string>> = { trucker: "trucker_careers", officer: "officer_careers" };
const ENTITY_TABLE = { contract: "contracts", incident: "incidents" } as const;
export type Entity = keyof typeof ENTITY_TABLE;

export interface LedgerEntryInput {
  readonly accountId: number;
  readonly career: Career;
  readonly balance: BalanceKind;
  /** Whole units; positive pays or raises, negative deducts or lowers. */
  readonly amount: number;
  readonly reason: string;
  readonly ref?: { readonly kind: RefKind; readonly id: string };
}

export interface Transition {
  readonly entity: Entity;
  readonly id: string;
  readonly from: string;
  readonly to: string;
  /** For contracts: give the contract to this account (or clear it with null). */
  readonly assignTo?: number | null;
}

export interface SettlementRequest {
  readonly eventId: string;
  readonly worldTimeMs: number;
  readonly transitions?: readonly Transition[];
  readonly entries?: readonly LedgerEntryInput[];
}

export interface LedgerEntry extends LedgerEntryInput {
  readonly id: number;
  readonly eventId: string;
  readonly seq: number;
  readonly worldTimeMs: number;
}

export interface SettlementResult {
  /** "applied" the first time; "already-applied" for any repeat of the same event. */
  readonly status: "applied" | "already-applied";
  readonly eventId: string;
  readonly entries: readonly LedgerEntry[];
}

export class SettlementError extends Error {
  override name = "SettlementError";
  readonly code: "invalid" | "conflict" | "stale-transition" | "unknown-account";
  constructor(code: SettlementError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export interface SettlementHooks {
  /** Test-only fault injection: runs after every write and before COMMIT. */
  beforeCommit?: (req: SettlementRequest) => void;
}

const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/;

export class SettlementService {
  readonly #store: Store;
  readonly #hooks: SettlementHooks;
  readonly #now: () => number;

  constructor(store: Store, opts: { hooks?: SettlementHooks; now?: () => number } = {}) {
    this.#store = store;
    this.#hooks = opts.hooks ?? {};
    this.#now = opts.now ?? Date.now;
  }

  /** Applies the request in its own transaction. */
  settle(req: SettlementRequest): SettlementResult {
    return this.#store.transaction(() => this.settleInTransaction(req));
  }

  /** Applies the request inside the caller's transaction, so it can commit with other writes. */
  settleInTransaction(req: SettlementRequest): SettlementResult {
    if (!this.#store.inTransaction) throw new SettlementError("invalid", "settleInTransaction needs an open transaction");
    validate(req);
    return this.#store.savepoint(() => this.#apply(req, digestOf(req)));
  }

  #apply(req: SettlementRequest, digest: string): SettlementResult {
    const prior = this.#store.get<{ digest: string }>("SELECT digest FROM settlements WHERE event_id = ?", req.eventId);
    if (prior) {
      if (prior.digest !== digest) {
        throw new SettlementError("conflict", `event ${req.eventId} was already settled with different contents`);
      }
      return { status: "already-applied", eventId: req.eventId, entries: this.entriesFor(req.eventId) };
    }

    this.#store.run(
      "INSERT INTO settlements (event_id, digest, world_time_ms, applied_at) VALUES (?, ?, ?, ?)",
      req.eventId,
      digest,
      req.worldTimeMs,
      this.#now(),
    );

    for (const t of req.transitions ?? []) this.#transition(t);

    (req.entries ?? []).forEach((e, seq) => {
      const table = CAREER_TABLE[e.career];
      // Column and table names come from the fixed maps above, never from input.
      const updated = this.#store.run(
        `UPDATE ${table} SET ${e.balance} = ${e.balance} + ? WHERE account_id = ?`,
        e.amount,
        e.accountId,
      );
      if (updated.changes !== 1) throw new SettlementError("unknown-account", `account ${e.accountId} has no ${e.career} career`);
      this.#store.run(
        `INSERT INTO ledger_entries
           (event_id, seq, account_id, career, balance, amount, reason, ref_kind, ref_id, world_time_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        req.eventId,
        seq,
        e.accountId,
        e.career,
        e.balance,
        e.amount,
        e.reason,
        e.ref?.kind ?? null,
        e.ref?.id ?? null,
        req.worldTimeMs,
      );
    });

    this.#hooks.beforeCommit?.(req);
    return { status: "applied", eventId: req.eventId, entries: this.entriesFor(req.eventId) };
  }

  isSettled(eventId: string): boolean {
    return this.#store.get("SELECT 1 FROM settlements WHERE event_id = ?", eventId) !== undefined;
  }

  entriesFor(eventId: string): LedgerEntry[] {
    return this.#store
      .all<LedgerRow>("SELECT * FROM ledger_entries WHERE event_id = ? ORDER BY seq", eventId)
      .map(fromRow);
  }

  entriesForAccount(accountId: number, limit = 50): LedgerEntry[] {
    return this.#store
      .all<LedgerRow>("SELECT * FROM ledger_entries WHERE account_id = ? ORDER BY id DESC LIMIT ?", accountId, limit)
      .map(fromRow);
  }

  #transition(t: Transition): void {
    const table = ENTITY_TABLE[t.entity];
    const assign = t.entity === "contract" && t.assignTo !== undefined;
    const sql = assign
      ? `UPDATE ${table} SET status = ?, account_id = ?, version = version + 1 WHERE id = ? AND status = ?`
      : `UPDATE ${table} SET status = ?, version = version + 1 WHERE id = ? AND status = ?`;
    const r = assign
      ? this.#store.run(sql, t.to, t.assignTo ?? null, t.id, t.from)
      : this.#store.run(sql, t.to, t.id, t.from);
    if (r.changes !== 1) {
      const row = this.#store.get<{ status: string }>(`SELECT status FROM ${table} WHERE id = ?`, t.id);
      throw new SettlementError(
        "stale-transition",
        row ? `${t.entity} ${t.id} is ${row.status}, not ${t.from}` : `${t.entity} ${t.id} does not exist`,
      );
    }
  }
}

/**
 * Checks that every career balance equals the sum of its ledger entries.
 * Returns the mismatches; an empty list means the books balance.
 */
export function auditLedger(store: Store): string[] {
  const problems: string[] = [];
  for (const career of ["trucker", "officer"] as const) {
    for (const balance of CAREER_BALANCES[career]) {
      const rows = store.all<{ account_id: number; stored: number; summed: number }>(
        `SELECT c.account_id, c.${balance} AS stored,
                COALESCE((SELECT SUM(amount) FROM ledger_entries l
                          WHERE l.account_id = c.account_id AND l.career = ? AND l.balance = ?), 0) AS summed
         FROM ${CAREER_TABLE[career]} c`,
        career,
        balance,
      );
      for (const r of rows) {
        if (r.stored !== r.summed) {
          problems.push(`account ${r.account_id} ${career} ${balance}: stored ${r.stored}, ledger ${r.summed}`);
        }
      }
    }
  }
  return problems;
}

function validate(req: SettlementRequest): void {
  const bad = (msg: string) => new SettlementError("invalid", msg);
  if (!EVENT_ID.test(req.eventId)) throw bad(`invalid event id ${JSON.stringify(req.eventId)}`);
  if (!Number.isSafeInteger(req.worldTimeMs) || req.worldTimeMs < 0) throw bad("worldTimeMs must be a non-negative integer");
  if (!req.transitions?.length && !req.entries?.length) throw bad("a settlement needs a transition or a ledger entry");
  for (const t of req.transitions ?? []) {
    if (!(t.entity in ENTITY_TABLE)) throw bad(`unknown entity ${String(t.entity)}`);
    if (!t.id || !t.from || !t.to) throw bad("a transition needs id, from and to");
    if (t.assignTo !== undefined && t.entity !== "contract") throw bad("only contracts can be assigned");
  }
  for (const e of req.entries ?? []) {
    if (!Number.isSafeInteger(e.accountId)) throw bad("accountId must be an integer");
    if (!(e.career in CAREER_BALANCES)) throw bad(`unknown career ${String(e.career)}`);
    if (!CAREER_BALANCES[e.career].includes(e.balance)) throw bad(`a ${e.career} career has no ${e.balance}`);
    if (!Number.isSafeInteger(e.amount) || e.amount === 0) throw bad("amount must be a non-zero integer");
    if (!e.reason) throw bad("an entry needs a reason");
  }
}

/** Digest of what the event does. World time is left out: a retry may arrive later. */
function digestOf(req: SettlementRequest): string {
  const body = {
    transitions: (req.transitions ?? []).map((t) => [t.entity, t.id, t.from, t.to, t.assignTo === undefined ? "-" : t.assignTo]),
    entries: (req.entries ?? []).map((e) => [e.accountId, e.career, e.balance, e.amount, e.reason, e.ref?.kind ?? null, e.ref?.id ?? null]),
  };
  return createHash("sha256").update(JSON.stringify(body)).digest("hex");
}

interface LedgerRow {
  id: number;
  event_id: string;
  seq: number;
  account_id: number;
  career: Career;
  balance: BalanceKind;
  amount: number;
  reason: string;
  ref_kind: RefKind | null;
  ref_id: string | null;
  world_time_ms: number;
}

function fromRow(r: LedgerRow): LedgerEntry {
  return {
    id: r.id,
    eventId: r.event_id,
    seq: r.seq,
    accountId: r.account_id,
    career: r.career,
    balance: r.balance,
    amount: r.amount,
    reason: r.reason,
    ...(r.ref_kind && r.ref_id ? { ref: { kind: r.ref_kind, id: r.ref_id } } : {}),
    worldTimeMs: r.world_time_ms,
  };
}
