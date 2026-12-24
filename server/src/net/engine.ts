// The authority engine: the shared driving simulation and the protocol that
// checks every client message (#48). It is the game's own code, bundled by
// `npm run server:engine` into one ES module, so the server imports nothing
// from the browser game's sources: it loads the bundle by path and uses it
// only through this interface.
import { pathToFileURL } from "node:url";

export interface SeatProfile {
  readonly name: string;
  readonly money?: number;
  readonly station?: string;
}

export interface ReceiveResult {
  readonly ok: boolean;
  readonly code?: string;
  /** The connection has misbehaved enough to be dropped. */
  readonly close?: boolean;
}

export interface Engine {
  readonly protocol: number;
  readonly tick: number;
  readonly snapshotHz: number;
  /** Seats the account (the first time) or takes its rig back; returns the welcome message. */
  connect(key: string, profile: SeatProfile): object;
  disconnect(key: string): void;
  /** One text frame from `key`'s connection. Never throws for client mistakes. */
  receive(key: string, raw: string): ReceiveResult;
  step(): void;
  snapshotDue(): boolean;
  /** Messages for `key` now: refusals, pongs and, when `withSnapshot`, its snapshot. */
  outbox(key: string, withSnapshot: boolean): object[];
  connectedCount(): number;
  hasSeat(key: string): boolean;
  isConnected(key: string): boolean;
}

export interface EngineOptions {
  readonly seed: number;
  readonly snapshotHz?: number;
  readonly roadworks?: boolean | number;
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
