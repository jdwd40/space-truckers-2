// Account-bound commands. A command is always performed as the account of
// the login that sent it: the gateway resolves the account from the login
// token, and a payload can never name a different one. Commands that change
// state carry a client request ID; repeating it returns the first response
// instead of acting again (a client resending after a reconnect).
import { createHash } from "node:crypto";
import type { AccountService } from "./auth/accounts.ts";
import type { CareerStore } from "./careers.ts";
import { SettlementError, type SettlementService } from "./settlement.ts";
import type { Store } from "./storage/sqlite.ts";
import type { WorldStore } from "./world.ts";

export interface CommandEnvelope {
  readonly requestId: string;
  readonly type: string;
  readonly payload?: Record<string, unknown>;
}

export type CommandErrorCode =
  | "unauthenticated"
  | "bad-request"
  | "unknown-command"
  | "forbidden-field"
  | "request-id-reused"
  | "refused";

export type CommandResponse =
  | { readonly ok: true; readonly requestId: string; readonly result: unknown }
  | { readonly ok: false; readonly requestId: string | null; readonly error: { readonly code: CommandErrorCode; readonly message: string } };

/** A handler's refusal: nothing it did is kept, and the same request can be tried again. */
export class CommandRefused extends Error {
  override name = "CommandRefused";
}

export interface CommandContext {
  /** The signed-in account. The only account a handler may act for. */
  readonly accountId: number;
  readonly store: Store;
  readonly careers: CareerStore;
  readonly settlement: SettlementService;
  readonly world: WorldStore;
}

export interface CommandHandler {
  /** Mutating handlers run in a transaction with their receipt. */
  readonly mutating: boolean;
  run(ctx: CommandContext, payload: Record<string, unknown>): unknown;
}

const REQUEST_ID = /^[A-Za-z0-9_.:-]{1,100}$/;
/** Stable contract and incident IDs: what stableId issues, and what fits inside an event ID. */
const ENTITY_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
/** Fields that would let a payload pick whose career it acts on. */
const IDENTITY_FIELDS = ["accountId", "account", "accountName", "userId"];

export const BUILT_IN_COMMANDS: Readonly<Record<string, CommandHandler>> = {
  "career.get": {
    mutating: false,
    run: (ctx) => ctx.careers.get(ctx.accountId),
  },
  "ledger.recent": {
    mutating: false,
    run: (ctx, p) => {
      const limit = p.limit === undefined ? 20 : p.limit;
      if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 100) throw new CommandRefused("limit must be 1–100");
      return ctx.settlement.entriesForAccount(ctx.accountId, limit as number);
    },
  },
  "contract.accept": {
    mutating: true,
    run: (ctx, p) => {
      const contractId = p.contractId;
      if (typeof contractId !== "string" || !ENTITY_ID.test(contractId)) throw new CommandRefused("contractId is not a valid contract ID");
      const careers = ctx.careers.get(ctx.accountId);
      if (careers?.role !== "trucker") throw new CommandRefused("only truckers accept contracts");
      try {
        ctx.settlement.settleInTransaction({
          eventId: `contract:${contractId}:accepted`,
          worldTimeMs: ctx.world.worldTimeMs(),
          transitions: [{ entity: "contract", id: contractId, from: "offered", to: "accepted", assignTo: ctx.accountId }],
        });
      } catch (err) {
        if (err instanceof SettlementError && (err.code === "stale-transition" || err.code === "conflict" || err.code === "invalid")) {
          throw new CommandRefused("that contract is no longer available");
        }
        throw err;
      }
      return ctx.world.contract(contractId);
    },
  },
};

export class CommandGateway {
  readonly #accounts: AccountService;
  readonly #ctx: Omit<CommandContext, "accountId">;
  readonly #handlers: Readonly<Record<string, CommandHandler>>;
  readonly #now: () => number;

  constructor(deps: {
    accounts: AccountService;
    store: Store;
    careers: CareerStore;
    settlement: SettlementService;
    world: WorldStore;
    handlers?: Readonly<Record<string, CommandHandler>>;
    now?: () => number;
  }) {
    this.#accounts = deps.accounts;
    this.#ctx = { store: deps.store, careers: deps.careers, settlement: deps.settlement, world: deps.world };
    this.#handlers = deps.handlers ?? BUILT_IN_COMMANDS;
    this.#now = deps.now ?? Date.now;
  }

  /** Runs one command for the account that owns `loginToken`. Never throws for client mistakes. */
  handle(loginToken: string | null | undefined, envelope: unknown): CommandResponse {
    const requestId = isRecord(envelope) && typeof envelope.requestId === "string" ? envelope.requestId : null;
    const fail = (code: CommandErrorCode, message: string): CommandResponse => ({ ok: false, requestId, error: { code, message } });

    const accountId = this.#accounts.accountForToken(loginToken);
    if (accountId === null) return fail("unauthenticated", "sign in first");

    if (!isRecord(envelope) || requestId === null || !REQUEST_ID.test(requestId) || typeof envelope.type !== "string") {
      return fail("bad-request", "a command needs requestId and type");
    }
    const payload = envelope.payload ?? {};
    if (!isRecord(payload)) return fail("bad-request", "payload must be an object");
    const forbidden = IDENTITY_FIELDS.find((f) => f in payload);
    if (forbidden) return fail("forbidden-field", `commands act for the signed-in account; remove ${forbidden}`);
    const handler = Object.hasOwn(this.#handlers, envelope.type) ? this.#handlers[envelope.type] : undefined;
    if (!handler) return fail("unknown-command", `unknown command ${envelope.type}`);

    const ctx: CommandContext = { ...this.#ctx, accountId };
    const type = envelope.type;
    try {
      if (!handler.mutating) return { ok: true, requestId, result: handler.run(ctx, payload) };

      const digest = createHash("sha256").update(JSON.stringify([type, payload])).digest("hex");
      return ctx.store.transaction(() => {
        const prior = ctx.store.get<{ digest: string; response: string }>(
          "SELECT digest, response FROM command_receipts WHERE account_id = ? AND request_id = ?",
          accountId,
          requestId,
        );
        if (prior) {
          if (prior.digest !== digest) return fail("request-id-reused", "this request ID was used for a different command");
          return JSON.parse(prior.response) as CommandResponse;
        }
        const response: CommandResponse = { ok: true, requestId, result: handler.run(ctx, payload) ?? null };
        ctx.store.run(
          "INSERT INTO command_receipts (account_id, request_id, command, digest, response, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          accountId,
          requestId,
          type,
          digest,
          JSON.stringify(response),
          this.#now(),
        );
        return response;
      });
    } catch (err) {
      if (err instanceof CommandRefused) return fail("refused", err.message);
      // A malformed value that reached settlement is still the client's mistake; nothing was kept.
      if (err instanceof SettlementError && err.code === "invalid") return fail("refused", err.message);
      throw err;
    }
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
