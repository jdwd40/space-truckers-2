/**
 * The authority engine as the Node server loads it (#48). `npm run server:engine` bundles this module, with the
 * simulation it needs, into `dist-sim/engine.mjs`; the server imports that file by path and knows it only through the
 * structural `Engine` interface in `server/src/net/engine.ts`. So the server stays free of browser code, and the
 * world it runs is exactly the one the browser predicts.
 */
import { Authority, type SeatProfile } from './authority';
import { PROTOCOL } from './protocol';

export interface EngineOptions { seed: number; snapshotHz?: number; roadworks?: boolean | number }

export function createEngine(opts: EngineOptions) {
  const a = new Authority({ seed: opts.seed, snapshotHz: opts.snapshotHz, roadworks: opts.roadworks ?? true });
  return {
    protocol: PROTOCOL,
    get tick() { return a.tick; },
    get snapshotHz() { return a.snapshotHz; },
    connect: (key: string, profile: SeatProfile) => a.connect(key, profile),
    disconnect: (key: string) => a.disconnect(key),
    receive: (key: string, raw: string) => a.receive(key, raw),
    step: () => a.step(),
    snapshotDue: () => a.snapshotDue(),
    outbox: (key: string, withSnapshot: boolean) => a.outbox(key, withSnapshot),
    connectedCount: () => a.connectedCount(),
    hasSeat: (key: string) => !!a.seat(key),
    isConnected: (key: string) => !!a.seat(key)?.connected,
    drainCareerChanges: () => a.drainCareerChanges(),
  };
}
