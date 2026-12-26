// The authority engine: the shared driving simulation and the protocol that
// checks every client message (#48). It is the game's own code, bundled by
// `npm run server:engine` into one ES module, so the server imports nothing
// from the browser game's sources: it loads the bundle by path and uses it
// only through this interface.
import { pathToFileURL } from "node:url";
import type { CareerWork, Promotion } from "../careers.ts";

export interface SeatProfile {
  readonly name: string;
  readonly money?: number;
  readonly station?: string;
  /** The trucker career's underworld standing (#63), read when the seat is made. */
  readonly underworld?: number;
  /** The officer career's standing: which department vehicles the HQ desk offers (#60). */
  readonly officer?: { readonly rank: number; readonly reputation: number; readonly funds?: number; readonly work?: CareerWork };
  /** The department vehicle issued for a shift under way: the driver rejoins on duty at HQ. */
  readonly duty?: string | null;
}

export interface ReceiveResult {
  readonly ok: boolean;
  readonly code?: string;
  /** The connection has misbehaved enough to be dropped. */
  readonly close?: boolean;
}

/**
 * A seat as the engine keeps it (#49). The server reads only what it must
 * reconcile with the database (money, the contract); the rest is stored as
 * JSON and handed back on restore.
 */
export interface EngineSeatState {
  readonly key: string;
  readonly rev: number;
  readonly connected: boolean;
  readonly graceUntil: number | null;
  readonly contractId: string | null;
  readonly st: { money: number; job: unknown; [k: string]: unknown };
  /** On a police shift (#60): the department vehicle and the parked truck's tank. */
  readonly duty?: { readonly vehicle: string; readonly truckFuel: number } | null;
  readonly [k: string]: unknown;
}

export interface EngineWorldState {
  readonly v: number;
  readonly tick: number;
  readonly [k: string]: unknown;
}

export interface EngineCheckpoint extends EngineWorldState {
  readonly seats: readonly EngineSeatState[];
}

/** A game event the server commits once, by its event ID. */
export type EngineOutcome = (
  | {
      readonly t: "accept";
      readonly key: string;
      readonly eventId: string;
      readonly tick: number;
      readonly contract: {
        readonly id: string; readonly from: string; readonly to: string; readonly cargo: string; readonly pay: number; readonly targetSeconds: number;
        /** a freight contract (#57): its commodity and whole units; absent means one lot of `cargo` */
        readonly commodity?: string; readonly quantity?: number;
        /** illegal work (#63): recorded with legality 'underworld' */
        readonly illegal?: true;
      };
    }
  | {
      readonly t: "money";
      readonly key: string;
      readonly eventId: string;
      readonly tick: number;
      readonly amount: number;
      readonly reason: string;
      readonly contractId: string | null;
      /** underworld standing gained with the pay (#63) */
      readonly standing?: number;
    }
  | {
      /** a contract ended without delivery (#57): a status change, with nothing paid or charged */
      readonly t: "contract";
      readonly key: string;
      readonly eventId: string;
      readonly tick: number;
      readonly contractId: string;
      readonly to: "cancelled" | "failed";
      readonly reason: string;
      /** underworld standing lost with it (#63), negative */
      readonly standing?: number;
      /** ended by an arrest (#68): the fine charged, and legitimate reputation lost (negative) */
      readonly fine?: number;
      readonly legit?: number;
    }
  | {
      /** an officer's arrest (#68), once per stop; `key` is the officer, `subject` the seat arrested (null for an AI driver) */
      readonly t: "arrest";
      readonly key: string;
      readonly eventId: string;
      readonly tick: number;
      readonly arrest: {
        readonly id: string; readonly kind: "capture" | "wrongful"; readonly atMs: number; readonly by: string;
        /** everyone who finished a check at the stop, for the shared reward (#72) */
        readonly attended: readonly string[];
        readonly contractId: string | null;
      };
      readonly subject: string | null;
      /** professional reputation and officer pay lost by a wrongful arrest, negative */
      readonly reputation?: number;
      readonly pay?: number;
    }
  | {
      /** what a shift did to an officer's own pay and reputation (#72): salary, a deduction, a bonus share or a mark for conduct */
      readonly t: "duty";
      readonly key: string;
      readonly eventId: string;
      readonly tick: number;
      readonly entries: readonly { readonly balance: "funds" | "reputation"; readonly amount: number; readonly reason: string }[];
      /** the recorded capture a bonus share is for; the first share marks it paid */
      readonly capture?: { readonly id: string; readonly first: boolean };
      /** a complete inspection, kept as an incident of the officer's */
      readonly inspection?: true;
    }
  | ({
      /** a promotion at the Police HQ desk (#73), one rank up, with what the books must show for it */
      readonly t: "rank";
      readonly key: string;
      readonly eventId: string;
      readonly tick: number;
    } & Promotion)
  | {
      /** a career change at the Police HQ desk (#60): a shift started in department vehicle `vehicle`, or ended */
      readonly t: "role";
      readonly key: string;
      readonly eventId: string;
      readonly tick: number;
      readonly role: "trucker" | "officer";
      readonly vehicle: string | null;
    }) & {
    /** the seat at the end of the tick the outcome happened in, to commit with it */
    readonly seat?: EngineSeatState;
  };

export interface Engine {
  readonly protocol: number;
  readonly tick: number;
  readonly snapshotHz: number;
  /** Seats the account (the first time) or takes its rig back; returns the welcome message. */
  connect(key: string, profile: SeatProfile): object;
  /** The connection closed; `leaving` gives up the grace period. */
  disconnect(key: string, leaving?: boolean): void;
  /** One text frame from `key`'s connection. Never throws for client mistakes. */
  receive(key: string, raw: string): ReceiveResult;
  step(): void;
  snapshotDue(): boolean;
  /** Messages for `key` now: refusals, pongs and, when `withSnapshot`, its snapshot. */
  outbox(key: string, withSnapshot: boolean): object[];
  connectedCount(): number;
  hasSeat(key: string): boolean;
  isConnected(key: string): boolean;
  /** Connected, or disconnected within the grace period (ADR 0002 admission). */
  holdsSlot(key: string): boolean;
  slotCount(): number;
  /** Nobody connected, no grace period running, every rig held. */
  isQuiet(): boolean;
  /** Advances the quiet world by `ms` world milliseconds in one step. */
  quietStep(ms: number): void;
  /** The first join after quiet steps: redraws the traffic. */
  wake(): void;
  worldMs(): number;
  drainOutcomes(): EngineOutcome[];
  /** The books refused this officer's promotion (#73): the seat takes its standing from them again. */
  correctOfficer(key: string, officer: NonNullable<SeatProfile["officer"]>): void;
  seatState(key: string): EngineSeatState | null;
  worldState(): EngineWorldState;
  checkpoint(): EngineCheckpoint;
  seatKeys(): string[];
}

export interface EngineOptions {
  readonly seed: number;
  readonly snapshotHz?: number;
  readonly roadworks?: boolean | number;
  readonly graceSeconds?: number;
  readonly restore?: {
    readonly checkpoint: EngineCheckpoint;
    readonly minTick: number;
    /** contracts the books settled since the checkpoint was kept, with their status (#57) */
    readonly settled?: readonly { readonly id: string; readonly status: string }[];
  };
}

export type EngineFactory = (opts: EngineOptions) => Engine;

export class EngineError extends Error {
  override name = "EngineError";
}

/** Loads the bundled engine. Refuses a file that does not export `createEngine`. */
export async function loadEngine(path: string): Promise<EngineFactory> {
  let mod: unknown;
  try {
    mod = await import(pathToFileURL(path).href);
  } catch (err) {
    throw new EngineError(`cannot load the authority engine from ${path}: run \`npm run server:engine\` first (${(err as Error).message})`);
  }
  const factory = (mod as { createEngine?: unknown }).createEngine;
  if (typeof factory !== "function") throw new EngineError(`${path} does not export createEngine`);
  return factory as EngineFactory;
}
