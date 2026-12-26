/**
 * A scripted driver for load runs over real connections (#74, server/bench/load.ts): the browser's own client, driven
 * by `netBot`, with a WebSocket of the caller's in place of the browser's. Bundled by `npm run server:load`.
 */
import type { Commodity } from '../colonies';
import { newDriverState } from '../sim/sim';
import { Authority } from './authority';
import { NetClient } from './client';
import { HaulAudit } from './haulaudit';
import type { Checkpoint } from './lifecycle';
import { netBot } from './netbot';
import type { ServerMsg, Welcome } from './protocol';

export function loadDriver(welcome: Welcome, send: (msg: object) => void, toward?: string) {
  const c = new NetClient(welcome, { send }, newDriverState()), bot = netBot(toward);
  let last = performance.now();
  c.start();
  return {
    receive: (msg: ServerMsg, bytes: number) => c.receive(msg, bytes),
    /** one frame of real time */
    frame() { const now = performance.now(); c.step(Math.min(0.25, (now - last) / 1000)); last = now; bot(c, c.driver.drain()); },
    get driving() { return c.driver.st.mode === 'drive'; },
    get closed() { return c.closed; },
    get stats() { return { corrections: c.stats.corrections, hard: c.stats.hard, refused: c.stats.refused, snaps: c.stats.snaps }; },
  };
}

/** A kept world looked at off line (#74, server/bench/rehearse.ts): its clock, its stocks and anything in them its contracts do not explain. */
export function auditWorld(seed: number, restore: { checkpoint: Checkpoint; minTick: number; settled?: readonly { id: string; status: string }[] }) {
  const a = new Authority({ seed, populate: false });
  a.restore(restore.checkpoint, restore.minTick, restore.settled ?? []);
  const audit = new HaulAudit(a); audit.check();
  // as restored, which closes a stop the books have settled since the save
  const openStops = ((a.checkpoint().systems?.stops as { open?: unknown[] } | undefined)?.open ?? []).length;
  const stock = (station: string, commodity: Commodity) => { const { available, reserved, incoming, claimed } = a.economy.stock(station, commodity); return { available, reserved, incoming, claimed }; };
  return { errors: audit.errors, worldMs: a.worldMs(), held: Math.round(a.economy.totals().held / 1000), openContracts: a.freight.active().length, openStops, stock };
}
