// Runs the authority engine in real time and keeps its WebSocket connections
// (#48): one connection per account, the newest winning; admission capacity;
// a heartbeat that drops a silent connection after the timeout; and a slow
// reader shed of snapshots instead of growing the server's memory. The
// engine never waits for anyone: a client with its map or pause menu open
// just sends nothing, and every other client keeps receiving the world.
import type { WebSocket } from "ws";
import type { CareerChange, Engine, SeatProfile } from "./engine.ts";

interface Conn {
  readonly ws: WebSocket;
  readonly key: string;
  readonly token: string;
  lastHeard: number;
  checkedAt: number;
}

export interface HostOptions {
  readonly tickHz: number;
  readonly capacity: number;
  readonly timeoutMs: number;
  /** Local trials only: one-way delay added to every message. */
  readonly trialDelayMs?: number;
  readonly now?: () => number;
  /** Whether a connection's login is still valid for its account; checked every few seconds. */
  readonly stillSignedIn?: (token: string, key: string) => boolean;
  /** Snapshots are skipped for a connection with more than this many bytes still unsent. */
  readonly maxBufferedBytes?: number;
  /**
   * Keeps a profession change made at the Police HQ desk (#60) in the
   * careers. A change it throws on is kept and tried again, in order, on the
   * next tick (keeping one is idempotent).
   */
  readonly onCareerChange?: (change: CareerChange) => void;
  /** A change `onCareerChange` threw on. */
  readonly onCareerError?: (change: CareerChange, err: unknown) => void;
}

export interface HostStats {
  ticks: number;
  /** times the loop fell so far behind that it skipped ticks rather than burst */
  lateTicks: number;
  maxTickMs: number;
  sentBytes: number;
  droppedSnapshots: number;
  /** profession changes kept, and attempts that failed (#60) */
  careerChanges: number;
  careerFailures: number;
}

export type ByeReason = "replaced" | "timeout" | "full" | "protocol" | "signed-out" | "shutdown";

/** WebSocket close codes the browser can tell apart. */
export const CLOSE_CODES: Readonly<Record<ByeReason, number>> = {
  replaced: 4001,
  timeout: 4002,
  full: 4003,
  protocol: 4004,
  "signed-out": 4005,
  shutdown: 1001,
};

export class AuthorityHost {
  readonly #engine: Engine;
  readonly #opts: Required<HostOptions>;
  readonly #conns = new Map<string, Conn>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #last = 0;
  #beatAt = 0;
  #careerQueue: CareerChange[] = [];
  readonly stats: HostStats = { ticks: 0, lateTicks: 0, maxTickMs: 0, sentBytes: 0, droppedSnapshots: 0, careerChanges: 0, careerFailures: 0 };

  constructor(engine: Engine, opts: HostOptions) {
    this.#engine = engine;
    this.#opts = {
      trialDelayMs: 0,
      now: () => performance.now(),
      stillSignedIn: () => true,
      maxBufferedBytes: 1 << 20,
      onCareerChange: () => {},
      onCareerError: () => {},
      ...opts,
    };
  }

  get engine(): Engine {
    return this.#engine;
  }

  get connections(): number {
    return this.#conns.size;
  }

  start(): void {
    if (this.#timer) return;
    this.#last = this.#beatAt = this.#opts.now();
    this.#timer = setInterval(() => this.pump(), 4);
  }

  /** Says goodbye to every connection and stops the clock. */
  stop(why: ByeReason = "shutdown"): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    for (const conn of [...this.#conns.values()]) this.#close(conn, why);
  }

  /** Runs the ticks that are due. Called by the timer; tests call it directly. */
  pump(): void {
    const now = this.#opts.now();
    const tickMs = 1000 / this.#opts.tickHz;
    let n = 0;
    while (now - this.#last >= tickMs && n < 5) {
      this.tickOnce();
      this.#last += tickMs;
      n++;
    }
    // far behind (a stall): skip the missed ticks rather than run them in a burst
    if (now - this.#last > 5 * tickMs) {
      this.#last = now;
      this.stats.lateTicks++;
    }
    if (now - this.#beatAt >= 1000) {
      this.#beatAt = now;
      this.#heartbeat(now);
    }
  }

  tickOnce(): void {
    const t0 = performance.now();
    this.#engine.step();
    this.#keepCareers();
    const due = this.#engine.snapshotDue();
    for (const conn of this.#conns.values()) {
      // decided before the snapshot is made: making one hands over this connection's events, routes and ship looks,
      // so a reader too slow for it keeps them for the next one
      const snap = due && conn.ws.bufferedAmount <= this.#opts.maxBufferedBytes;
      if (due && !snap) this.stats.droppedSnapshots++;
      for (const msg of this.#engine.outbox(conn.key, snap)) this.#send(conn, msg);
    }
    this.stats.ticks++;
    this.stats.maxTickMs = Math.max(this.stats.maxTickMs, performance.now() - t0);
  }

  /** Profession changes from the HQ desk, kept in order; one that fails waits, with those after it, for the next tick. */
  #keepCareers(): void {
    this.#careerQueue.push(...this.#engine.drainCareerChanges());
    const keep = this.#opts.onCareerChange;
    while (this.#careerQueue.length) {
      const c = this.#careerQueue[0]!;
      try {
        keep(c);
      } catch (err) {
        this.stats.careerFailures++;
        this.#opts.onCareerError(c, err);
        return;
      }
      this.#careerQueue.shift();
      this.stats.careerChanges++;
    }
  }

  /**
   * A signed-in account's WebSocket. Refused with "full" at capacity unless the
   * account already holds a place; a second connection for the same account
   * replaces the first.
   */
  admit(ws: WebSocket, key: string, token: string, profile: SeatProfile): void {
    const now = this.#opts.now();
    const existing = this.#conns.get(key);
    if (!existing && !this.#engine.isConnected(key) && this.#engine.connectedCount() >= this.#opts.capacity) {
      this.#bye(ws, "full");
      return;
    }
    if (existing) {
      this.#conns.delete(key);
      this.#bye(existing.ws, "replaced");
    }
    const conn: Conn = { ws, key, token, lastHeard: now, checkedAt: now };
    this.#conns.set(key, conn);
    const welcome = this.#engine.connect(key, profile);
    this.#send(conn, welcome);
    ws.on("message", (data, isBinary) => {
      if (this.#conns.get(key) !== conn) return;
      conn.lastHeard = this.#opts.now();
      if (isBinary) {
        this.#close(conn, "protocol");
        return;
      }
      const raw = Array.isArray(data) ? Buffer.concat(data).toString("utf8") : Buffer.from(data as ArrayBuffer).toString("utf8");
      this.#later(() => {
        if (this.#conns.get(key) !== conn) return;
        const r = this.#engine.receive(key, raw);
        if (!r.ok && r.close) this.#close(conn, "protocol");
      });
    });
    ws.on("pong", () => {
      conn.lastHeard = this.#opts.now();
    });
    ws.on("close", () => {
      if (this.#conns.get(key) !== conn) return;
      this.#conns.delete(key);
      this.#engine.disconnect(key);
    });
    ws.on("error", () => ws.terminate());
  }

  /** Ends `key`'s connection if it was opened with the login `token` (signing out that login, not another one). */
  kick(key: string, why: ByeReason, token: string): void {
    const conn = this.#conns.get(key);
    if (conn && conn.token === token) this.#close(conn, why);
  }

  #heartbeat(now: number): void {
    for (const conn of [...this.#conns.values()]) {
      if (now - conn.lastHeard > this.#opts.timeoutMs) {
        this.#close(conn, "timeout");
        continue;
      }
      if (now - conn.checkedAt >= 10_000) {
        conn.checkedAt = now;
        if (!this.#opts.stillSignedIn(conn.token, conn.key)) {
          this.#close(conn, "signed-out");
          continue;
        }
      }
      try {
        conn.ws.ping();
      } catch {
        /* closing anyway */
      }
    }
  }

  #send(conn: Conn, msg: object): void {
    const ws = conn.ws;
    if (ws.readyState !== ws.OPEN) return;
    const raw = JSON.stringify(msg);
    this.stats.sentBytes += raw.length;
    this.#later(() => {
      if (ws.readyState === ws.OPEN) ws.send(raw);
    });
  }

  #later(fn: () => void): void {
    if (this.#opts.trialDelayMs > 0) setTimeout(fn, this.#opts.trialDelayMs);
    else fn();
  }

  #bye(ws: WebSocket, why: ByeReason): void {
    try {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: "bye", why }));
      ws.close(CLOSE_CODES[why], why);
    } catch {
      ws.terminate();
    }
  }

  #close(conn: Conn, why: ByeReason): void {
    if (this.#conns.get(conn.key) === conn) {
      this.#conns.delete(conn.key);
      this.#engine.disconnect(conn.key);
    }
    this.#bye(conn.ws, why);
  }
}
