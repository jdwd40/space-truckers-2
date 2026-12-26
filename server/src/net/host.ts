// Runs the authority engine in real time and keeps its WebSocket connections
// (#48): one connection per account, the newest winning; admission capacity;
// a heartbeat that drops a silent connection after the timeout; and a slow
// reader shed of snapshots instead of growing the server's memory. The
// engine never waits for anyone: a client with its map or pause menu open
// just sends nothing, and every other client keeps receiving the world.
//
// The world outlives its connections (#49, ADR 0002). With somebody connected,
// in a grace period or still being recovered, it runs at full rate, commits
// every outcome as it happens and checkpoints every checkpoint interval of
// world time. Once it is quiet it stops ticking and advances one quiet step per
// quiet interval instead; the first join wakes it once, applying only the time
// since the last step.
import type { WebSocket } from "ws";
import type { Engine, EngineOutcome, SeatProfile } from "./engine.ts";
import type { WorldStep } from "../world.ts";

/** Where the host keeps the world: the database in the server, a fake in tests. */
export interface WorldKeeping {
  /** Commits one tick's outcomes, with the seats they carry, exactly once, all or none. */
  commit(engine: Engine, outcomes: readonly EngineOutcome[]): void;
  /** Saves one seat as it is now (a join, or a disconnect: its grace period starts). */
  saveSeat(engine: Engine, key: string): void;
  /** Saves the world and every seat, recording the step that led here. */
  checkpoint(engine: Engine, step: WorldStep): void;
}

interface Conn {
  readonly ws: WebSocket;
  readonly key: string;
  readonly token: string;
  lastHeard: number;
  checkedAt: number;
  /** set while the join waits for this driver's uncommitted outcomes (no welcome yet): see admit */
  joining: SeatProfile | null;
}

/** how long a connection that broke the framing rules may take to be told so before its socket is cut */
const ERROR_CLOSE_MS = 1000;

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
  /** Where outcomes, seats and checkpoints go (#49). Without one nothing is kept. */
  readonly keeper?: WorldKeeping | null;
  /** World milliseconds between checkpoints while active (ADR 0002 `checkpointIntervalSeconds`). */
  readonly checkpointIntervalMs?: number;
  /** Real milliseconds between quiet steps (ADR 0002 `quietIntervalSeconds`). */
  readonly quietIntervalMs?: number;
  /** A checkpoint or commit that failed (the disk, say): the world runs on and the next interval tries again. */
  readonly onKeepError?: (what: "checkpoint" | "commit" | "seat", err: unknown) => void;
}

export interface HostStats {
  ticks: number;
  /** times the loop fell so far behind that it skipped ticks rather than burst */
  lateTicks: number;
  maxTickMs: number;
  sentBytes: number;
  droppedSnapshots: number;
  /** snapshots held back from a driver while an outcome of theirs waits to be committed */
  heldSnapshots: number;
  /** joins that waited for the driver's uncommitted outcomes before their welcome */
  heldJoins: number;
  /** #49 lifecycle */
  mode: "active" | "quiet";
  quietSteps: number;
  wakes: number;
  checkpoints: number;
  outcomes: number;
  keepFailures: number;
  /** real milliseconds from a waking join to its welcome being sent: the last and the largest */
  lastWakeMs: number;
  maxWakeMs: number;
}

/** What an operator or a monitor needs to know (#74, docs/operations.md). Counters are since the start. */
export interface HostHealth {
  /** false while the world cannot be saved */
  readonly ok: boolean;
  readonly mode: "active" | "quiet";
  readonly worldMs: number;
  readonly connections: number;
  /** drivers holding a place: connected, or in their grace period */
  readonly slots: number;
  readonly capacity: number;
  /** the last minute of ticks, in milliseconds; `overruns` took longer than a tick may */
  readonly tick: { readonly n: number; readonly p50: number; readonly p95: number; readonly p99: number; readonly max: number; readonly overruns: number };
  readonly ticks: number;
  readonly lateTicks: number;
  readonly sentBytes: number;
  readonly droppedSnapshots: number;
  readonly checkpoints: number;
  readonly keepFailures: number;
  /** outcomes waiting for the database, and how long it has been failing (0: it is not) */
  readonly pending: number;
  readonly failingMs: number;
  readonly wakes: number;
  readonly lastWakeMs: number;
}

/** ticks kept for the figures above: a minute at 50 Hz */
const TICK_WINDOW = 3000;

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
  /** world time of the last checkpoint, and the real time of the last quiet step */
  #checkpointMs = 0;
  #quietAt = 0;
  #stopping = false;
  /** outcomes not yet committed (a failed commit is retried, in order, every tick) */
  #pending: EngineOutcome[] = [];
  /** seats whose save waits for their driver's outcomes to be committed */
  #unsaved = new Set<string>();
  /** how long each of the last ticks took, as a ring */
  readonly #took = new Float64Array(TICK_WINDOW);
  /** when saving last began to fail; null while it works */
  #failingAt: number | null = null;
  readonly stats: HostStats = {
    ticks: 0, lateTicks: 0, maxTickMs: 0, sentBytes: 0, droppedSnapshots: 0, heldSnapshots: 0, heldJoins: 0,
    mode: "active", quietSteps: 0, wakes: 0, checkpoints: 0, outcomes: 0, keepFailures: 0, lastWakeMs: 0, maxWakeMs: 0,
  };

  constructor(engine: Engine, opts: HostOptions) {
    this.#engine = engine;
    this.#opts = {
      trialDelayMs: 0,
      now: () => performance.now(),
      stillSignedIn: () => true,
      maxBufferedBytes: 1 << 20,
      keeper: null,
      onKeepError: () => {},
      checkpointIntervalMs: 10_000,
      quietIntervalMs: 60_000,
      ...opts,
    };
    this.#checkpointMs = engine.worldMs();
  }

  get engine(): Engine {
    return this.#engine;
  }

  get connections(): number {
    return this.#conns.size;
  }

  health(): HostHealth {
    const s = this.stats, n = Math.min(s.ticks, TICK_WINDOW), took = this.#took.slice(0, n).sort();
    const at = (q: number) => (n ? Math.round(took[Math.min(n - 1, Math.ceil(q * n) - 1)]! * 100) / 100 : 0);
    const limit = 1000 / this.#opts.tickHz;
    return {
      ok: this.#failingAt === null && !this.#stopping,
      mode: s.mode, worldMs: this.#engine.worldMs(), connections: this.#conns.size, slots: this.#engine.slotCount(), capacity: this.#opts.capacity,
      tick: { n, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1), overruns: took.reduce((k, ms) => k + (ms > limit ? 1 : 0), 0) },
      ticks: s.ticks, lateTicks: s.lateTicks, sentBytes: s.sentBytes, droppedSnapshots: s.droppedSnapshots,
      checkpoints: s.checkpoints, keepFailures: s.keepFailures, pending: this.#pending.length,
      failingMs: this.#failingAt === null ? 0 : Math.round(this.#opts.now() - this.#failingAt),
      wakes: s.wakes, lastWakeMs: Math.round(s.lastWakeMs * 10) / 10,
    };
  }

  start(): void {
    if (this.#timer) return;
    this.#last = this.#beatAt = this.#quietAt = this.#opts.now();
    this.#schedule();
  }

  /** The timer: every few milliseconds while active, once a second while quiet. */
  #schedule(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = setInterval(() => this.pump(), this.stats.mode === "active" ? 4 : Math.min(1000, this.#opts.quietIntervalMs));
  }

  /**
   * Stops the clock and says goodbye to every connection. The world is
   * checkpointed first, with those drivers still connected, so a restart gives
   * each of them a fresh grace period (ADR 0002).
   */
  stop(why: ByeReason = "shutdown"): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    if (!this.#stopping) this.#checkpoint(this.stats.mode === "quiet" ? "quiet" : "active");
    this.#stopping = true;
    for (const conn of [...this.#conns.values()]) this.#close(conn, why);
  }

  /** Runs what is due: ticks while active, a quiet step while quiet. Called by the timer; tests call it directly. */
  pump(): void {
    const now = this.#opts.now();
    if (this.stats.mode === "quiet") {
      this.#quietTick(now);
      return;
    }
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
    if (!this.#conns.size && this.#engine.isQuiet()) this.#enterQuiet(now);
  }

  /** Nobody left and nothing in progress: checkpoint, then stop ticking. */
  #enterQuiet(now: number): void {
    this.#checkpoint("active");
    this.stats.mode = "quiet";
    this.#quietAt = now;
    if (this.#timer) this.#schedule();
  }

  /** One quiet step for every whole quiet interval since the last one. */
  #quietTick(now: number): void {
    const every = this.#opts.quietIntervalMs;
    const n = Math.floor((now - this.#quietAt) / every);
    if (n < 1) return;
    const from = this.#engine.worldMs();
    this.#engine.quietStep(n * every);
    this.#quietAt += n * every;
    this.stats.quietSteps++;
    this.#save("quiet", from);
  }

  /** The first join after a quiet period: the time since the last step, once, then full rate. */
  #wake(now: number): void {
    const from = this.#engine.worldMs();
    const since = Math.max(0, now - this.#quietAt);
    if (since > 0) this.#engine.quietStep(since);
    this.#engine.wake();
    this.stats.mode = "active";
    this.stats.wakes++;
    this.#last = this.#beatAt = now;
    this.#save("quiet", from);
    if (this.#timer) this.#schedule();
  }

  /**
   * Commits outcomes a tick at a time, in order; a tick that fails stays, with
   * those after it, for the next try. Nothing ahead of an uncommitted outcome
   * reaches the database or its driver: seat saves wait (#saveSeat), so do
   * checkpoints (#save) and that driver's snapshots (tickOnce).
   */
  #commitPending(): void {
    const fresh = this.#engine.drainOutcomes();
    this.stats.outcomes += fresh.length;
    this.#pending.push(...fresh);
    const keeper = this.#opts.keeper;
    if (!keeper) {
      this.#pending = [];
      return;
    }
    while (this.#pending.length) {
      const tick = this.#pending[0]!.tick;
      let n = 1;
      while (n < this.#pending.length && this.#pending[n]!.tick === tick) n++;
      const batch = this.#pending.slice(0, n);
      if (!this.#keep("commit", () => keeper.commit(this.#engine, batch))) return;
      this.#pending.splice(0, n);
    }
    for (const key of [...this.#unsaved]) this.#saveSeat(key);
  }

  /** A seat as it is now, unless an outcome of its driver is still uncommitted: then once that is through. */
  #saveSeat(key: string): void {
    const keeper = this.#opts.keeper;
    if (!keeper || this.#stopping) return;
    if (this.#pending.some((o) => o.key === key)) {
      this.#unsaved.add(key);
      return;
    }
    this.#unsaved.delete(key);
    if (!this.#keep("seat", () => keeper.saveSeat(this.#engine, key))) this.#unsaved.add(key);
  }

  #checkpoint(kind: WorldStep["kind"]): void {
    this.#save(kind, this.#checkpointMs);
  }

  #save(kind: WorldStep["kind"], fromMs: number): void {
    const keeper = this.#opts.keeper;
    const toMs = this.#engine.worldMs();
    if (keeper) this.#commitPending();
    // a seat is never saved ahead of an outcome that has not been committed: try again next interval
    if (keeper && this.#pending.length) return;
    this.#checkpointMs = toMs;
    if (!keeper) return;
    if (this.#keep("checkpoint", () => keeper.checkpoint(this.#engine, { kind, fromMs, toMs }))) this.stats.checkpoints++;
  }

  #keep(what: "checkpoint" | "commit" | "seat", fn: () => void): boolean {
    try {
      fn();
      this.#failingAt = null;
      return true;
    } catch (err) {
      this.stats.keepFailures++;
      this.#failingAt ??= this.#opts.now();
      this.#opts.onKeepError(what, err);
      return false;
    }
  }

  tickOnce(): void {
    const t0 = performance.now();
    this.#engine.step();
    // what happened this tick is committed before anyone is told of it
    this.#commitPending();
    const due = this.#engine.snapshotDue();
    for (const conn of this.#conns.values()) {
      if (conn.joining) {
        if (!this.#pending.some((o) => o.key === conn.key)) this.#join(conn);
        continue;
      }
      // decided before the snapshot is made: making one hands over this connection's events, routes and ship looks,
      // so a reader too slow for it keeps them for the next one; so does a driver with an outcome not yet committed
      const held = due && this.#pending.some((o) => o.key === conn.key);
      const snap = due && !held && conn.ws.bufferedAmount <= this.#opts.maxBufferedBytes;
      if (held) this.stats.heldSnapshots++;
      else if (due && !snap) this.stats.droppedSnapshots++;
      for (const msg of this.#engine.outbox(conn.key, snap)) this.#send(conn, msg);
    }
    if (this.#engine.worldMs() - this.#checkpointMs >= this.#opts.checkpointIntervalMs) this.#checkpoint("active");
    const took = performance.now() - t0;
    this.#took[this.stats.ticks % TICK_WINDOW] = took;
    this.stats.ticks++;
    this.stats.maxTickMs = Math.max(this.stats.maxTickMs, took);
  }

  /**
   * A signed-in account's WebSocket. Refused with "full" at capacity unless the
   * account already holds a place; a second connection for the same account
   * replaces the first.
   */
  admit(ws: WebSocket, key: string, token: string, profile: SeatProfile): void {
    const now = this.#opts.now();
    const existing = this.#conns.get(key);
    // a slot in use by this account (connected, or in its grace period) is always its own to take back
    if (!existing && !this.#engine.holdsSlot(key) && this.#engine.slotCount() >= this.#opts.capacity) {
      this.#bye(ws, "full");
      return;
    }
    const t0 = performance.now();
    const waking = this.stats.mode === "quiet";
    if (waking) this.#wake(now);
    if (existing) {
      this.#conns.delete(key);
      this.#bye(existing.ws, "replaced");
    }
    const conn: Conn = { ws, key, token, lastHeard: now, checkedAt: now, joining: profile };
    this.#conns.set(key, conn);
    // the welcome carries the seat as it is: never ahead of what is committed. A driver back while an outcome of
    // theirs waits for the database joins once it is through (each tick tries again); until then their seat stays
    // away (a connection it replaces lets it go) and they are sent nothing
    if (this.#pending.some((o) => o.key === key)) this.#commitPending();
    if (this.#pending.some((o) => o.key === key)) {
      if (existing && !existing.joining) this.#disconnect(key);
      this.stats.heldJoins++;
    } else this.#join(conn);
    if (waking && !conn.joining) {
      this.stats.lastWakeMs = performance.now() - t0;
      this.stats.maxWakeMs = Math.max(this.stats.maxWakeMs, this.stats.lastWakeMs);
    }
    ws.on("message", (data, isBinary) => {
      if (this.#conns.get(key) !== conn) return;
      conn.lastHeard = this.#opts.now();
      if (conn.joining) return; // nothing to act on before the welcome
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
    const gone = () => {
      if (this.#conns.get(key) !== conn) return;
      this.#conns.delete(key);
      if (!conn.joining) this.#disconnect(key);
    };
    // A frame the library refuses (too large, malformed) ends the connection here at once. The library has queued
    // its close code behind any snapshot still being compressed, so the socket gets a moment to send it, and no more.
    ws.on("error", () => {
      const kill = setTimeout(() => ws.terminate(), ERROR_CLOSE_MS);
      ws.once("close", () => clearTimeout(kill));
      gone();
    });
    ws.on("close", gone);
  }

  /** The seat joins: the engine takes the driver back and the welcome goes out. */
  #join(conn: Conn): void {
    const profile = conn.joining!;
    conn.joining = null;
    const welcome = this.#engine.connect(conn.key, profile);
    // kept as it joins, so a restart before the next checkpoint still knows the driver was here (a fresh grace period)
    this.#saveSeat(conn.key);
    this.#send(conn, welcome);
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
      // a connection still waiting to join holds nothing to let go, unless signing out gives up the grace period
      if (!conn.joining || why === "signed-out") this.#disconnect(conn.key, why === "signed-out");
    }
    this.#bye(conn.ws, why);
  }

  /** The engine lets the seat go; its grace period is saved as it starts (not while shutting down: see stop). */
  #disconnect(key: string, leaving = false): void {
    this.#engine.disconnect(key, leaving);
    this.#saveSeat(key);
  }
}
