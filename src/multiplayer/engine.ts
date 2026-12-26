/**
 * The authority engine as the Node server loads it (#48). `npm run server:engine` bundles this module, with the
 * simulation it needs, into `dist-sim/engine.mjs`; the server imports that file by path and knows it only through the
 * structural `Engine` interface in `server/src/net/engine.ts`. So the server stays free of browser code, and the
 * world it runs is exactly the one the browser predicts.
 */
import { Authority, type SeatProfile } from './authority';
import type { Checkpoint } from './lifecycle';
import { PROTOCOL } from './protocol';

export interface EngineOptions {
  seed: number;
  snapshotHz?: number;
  roadworks?: boolean | number;
  /** world seconds a disconnected driver keeps their admission slot (#49) */
  graceSeconds?: number;
  /** a kept world to resume (#49), the tick of the last committed outcome, and what the books say became of contracts since the checkpoint (#57) */
  restore?: { checkpoint: Checkpoint; minTick: number; settled?: readonly { id: string; status: string }[] };
}

export function createEngine(opts: EngineOptions) {
  const a = new Authority({
    seed: opts.seed, snapshotHz: opts.snapshotHz, roadworks: opts.roadworks ?? true, graceSeconds: opts.graceSeconds,
    populate: !opts.restore,
  });
  if (opts.restore) { a.restore(opts.restore.checkpoint, opts.restore.minTick, opts.restore.settled ?? []); a.wake(); }
  return {
    protocol: PROTOCOL,
    get tick() { return a.tick; },
    get snapshotHz() { return a.snapshotHz; },
    connect: (key: string, profile: SeatProfile) => a.connect(key, profile),
    disconnect: (key: string, leaving?: boolean) => a.disconnect(key, leaving),
    receive: (key: string, raw: string) => a.receive(key, raw),
    step: () => a.step(),
    snapshotDue: () => a.snapshotDue(),
    outbox: (key: string, withSnapshot: boolean) => a.outbox(key, withSnapshot),
    connectedCount: () => a.connectedCount(),
    hasSeat: (key: string) => !!a.seat(key),
    isConnected: (key: string) => !!a.seat(key)?.connected,
    // #49: admission slots, the quiet world, outcomes and what is kept
    holdsSlot: (key: string) => a.holdsSlot(key),
    slotCount: () => a.slotCount(),
    isQuiet: () => a.isQuiet(),
    quietStep: (ms: number) => a.quietStep(ms),
    wake: () => a.wake(),
    worldMs: () => a.worldMs(),
    drainOutcomes: () => a.drainOutcomes(),
    correctOfficer: (key: string, officer: NonNullable<SeatProfile['officer']>) => a.correctOfficer(key, officer),
    seatState: (key: string) => a.seatState(key),
    worldState: () => a.worldState(),
    checkpoint: () => a.checkpoint(),
    seatKeys: () => a.allSeats().map((s) => s.key),
  };
}
