/**
 * An in-memory network for tests and measurements (#48): one `Authority` and any number of `NetClient`s, joined by
 * links with a fixed round trip and optional jitter. Every message is serialised to JSON and parsed again on the far
 * side, exactly as over a WebSocket, so nothing but what the protocol carries reaches a client. Time is simulated:
 * the authority steps at its tick rate, the clients at their frame rate, and messages arrive when their delay is up.
 */
import { STEP, newDriverState, type DriverState } from '../sim/sim';
import type { Authority } from './authority';
import { NetClient, type ClientOptions } from './client';
import type { ServerMsg, Welcome } from './protocol';

export interface LinkOptions {
  /** round trip, milliseconds, split evenly between the two directions */
  rttMs: number;
  /** extra random one-way delay up to this many milliseconds (messages stay in order, as on TCP) */
  jitterMs?: number;
  /** the client's career state; a fresh one by default */
  st?: DriverState;
  /** where the account's rig first appears */
  station?: string;
  client?: ClientOptions;
  /** stay on the title screen instead of starting the drive at once, as a player who has not pressed Start */
  title?: boolean;
}

interface InFlight { at: number; raw: string }

export class Link {
  up: InFlight[] = []; down: InFlight[] = [];
  /** bytes sent to the client, and when the link was opened */
  bytesDown = 0; since: number;
  /** whether the client is reading and stepping (false: it has frozen, as a closed laptop lid) */
  live = true;
  open = true;
  private lastUp = 0; private lastDown = 0;
  constructor(public readonly key: string, public readonly client: NetClient, private oneWay: number, private jitter: number, private rnd: () => number, now: number) { this.since = now; }
  delayUp(t: number) { this.lastUp = Math.max(this.lastUp, t + this.oneWay + this.rnd() * this.jitter); return this.lastUp; }
  delayDown(t: number) { this.lastDown = Math.max(this.lastDown, t + this.oneWay + this.rnd() * this.jitter); return this.lastDown; }
}

/** a deterministic pseudo-random source for jitter */
function lcg(seed: number) { let a = seed >>> 0; return () => ((a = (Math.imul(a, 1664525) + 1013904223) >>> 0) / 4294967296); }

export class LocalNet {
  /** shared time, seconds */
  t: number;
  readonly links = new Map<string, Link>();
  /** sees every message sent to a client, as text (for measuring) */
  tap: ((key: string, raw: string) => void) | null = null;
  private rnd = lcg(7);

  constructor(readonly authority: Authority) { this.t = authority.tick * STEP; }

  /** open a connection for account `key`; the welcome arrives at once (the connection's own setup is not timed) */
  connect(key: string, name: string, opts: LinkOptions): NetClient {
    const welcome = JSON.parse(JSON.stringify(this.authority.connect(key, { name, station: opts.station }))) as Welcome;
    let link!: Link;
    const transport = { send: (msg: object) => { if (link.open) link.up.push({ at: link.delayUp(this.t), raw: JSON.stringify(msg) }); } };
    const client = new NetClient(welcome, transport, opts.st ?? newDriverState(), { now: () => this.t * 1000, ...opts.client });
    link = new Link(key, client, opts.rttMs / 2000, (opts.jitterMs ?? 0) / 1000, this.rnd, this.t);
    if (!opts.title) client.start();
    const old = this.links.get(key);
    if (old) old.open = false;
    this.links.set(key, link);
    return client;
  }

  /** close `key`'s connection */
  disconnect(key: string) {
    const link = this.links.get(key);
    if (!link) return;
    link.open = false;
    this.links.delete(key);
    this.authority.disconnect(key);
  }

  /**
   * Advance shared time by `seconds`: the authority tick by tick, each live client a frame at a time. `onFrame` runs
   * after every frame; returning true stops early.
   */
  run(seconds: number, frame = 1 / 60, onFrame?: (t: number) => boolean | void) {
    const end = this.t + seconds;
    while (this.t < end - 1e-9) {
      const t1 = Math.min(end, this.t + frame);
      for (let k = this.authority.tick + 1; k * STEP <= t1 + 1e-9; k = this.authority.tick + 1) {
        const tk = k * STEP;
        this.deliverUp(tk);
        this.authority.step();
        const due = this.authority.snapshotDue();
        for (const link of this.links.values()) {
          for (const msg of this.authority.outbox(link.key, due)) {
            const raw = JSON.stringify(msg);
            link.bytesDown += raw.length;
            this.tap?.(link.key, raw);
            link.down.push({ at: link.delayDown(tk), raw });
          }
        }
      }
      this.deliverUp(t1);
      const dt = t1 - this.t;
      this.t = t1;
      for (const link of this.links.values()) {
        if (!link.live) continue;
        while (link.down.length && link.down[0].at <= this.t + 1e-9) {
          const m = link.down.shift()!;
          link.client.receive(JSON.parse(m.raw) as ServerMsg, m.raw.length);
        }
        link.client.step(dt);
      }
      if (onFrame?.(this.t) === true) return;
    }
  }

  private deliverUp(until: number) {
    for (const link of this.links.values()) {
      while (link.up.length && link.up[0].at <= until + 1e-9) {
        const m = link.up.shift()!;
        const r = this.authority.receive(link.key, m.raw);
        if (!r.ok && r.close) this.disconnect(link.key);
      }
    }
  }
}
