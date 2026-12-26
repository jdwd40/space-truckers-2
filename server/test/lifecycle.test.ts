// The persistent world over real sockets and the database (#49, ADR 0002):
// full rate → last disconnect → grace → quiet steps → one wake for concurrent
// joins → full rate; clean restart and an interrupted checkpoint; admission
// capacity with grace periods, also across a restart; outcomes committed once;
// the downtime policy applied once. Clocks are manual: the host's (real time)
// and the keeper's wall clock.
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { NetConfig } from "../src/net/config.ts";
import { loadEngine, type Engine, type EngineCheckpoint, type EngineOutcome, type EngineSeatState } from "../src/net/engine.ts";
import { createGameServer } from "../src/net/gateway.ts";
import { AuthorityHost, CLOSE_CODES } from "../src/net/host.ts";
import { WorldKeeper } from "../src/net/keeper.ts";
import type { Persistence } from "../src/index.ts";
import type { ServerConfig } from "../src/config.ts";
import { auditLedger } from "../src/settlement.ts";
import { INVITE, PASSWORD, TestClock, openTest, tempDir, testConfig } from "./helpers.ts";

const ENGINE = join(import.meta.dirname, "../../dist-sim/engine.mjs");
const ORIGIN = "http://127.0.0.1:5173";
const SEED = 5;

interface World {
  config: ServerConfig;
  persistence: Persistence;
  keeper: WorldKeeper;
  engine: Engine;
  host: AuthorityHost;
  server: Server;
  base: string;
  ws: string;
  clock: { t: number };
  wall: TestClock;
  /** set to make the next checkpoint fail before it commits */
  failNextCheckpoint: boolean;
  /** set to make outcome commits fail (the database refusing writes) */
  failCommits: boolean;
  /** outcomes handed to the host with the engine's next ones */
  inject: EngineOutcome[];
  /** the engine's seat as the host sees it, changed (to stand in for an outcome the test injected) */
  seatAs: Map<string, (s: EngineSeatState) => EngineSeatState>;
}

interface Opts {
  capacity?: number;
  graceSeconds?: number;
  quietMs?: number;
  checkpointMs?: number;
  catchUpSeconds?: number;
}

const running: World[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  for (const w of running.splice(0)) await shut(w);
});

/** Starts the authority on the database in `dir`, resuming whatever it kept. */
async function boot(dir: string, o: Opts = {}, wall = new TestClock()): Promise<World> {
  const config = testConfig(dir);
  const persistence = await openTest(config);
  const w = { failNextCheckpoint: false, failCommits: false, inject: [], seatAs: new Map() } as unknown as World;
  const keeper = new WorldKeeper(persistence, {
    now: wall.now,
    beforeCheckpointCommit: () => {
      if (w.failNextCheckpoint) {
        w.failNextCheckpoint = false;
        throw new Error("disk full");
      }
    },
  });
  const restore = keeper.restorePoint();
  const createEngine = await loadEngine(ENGINE);
  const real = createEngine({ seed: SEED, graceSeconds: o.graceSeconds ?? 120, ...(restore ? { restore } : {}) });
  if (restore) keeper.catchUp(real, o.catchUpSeconds ?? 0);
  const engine: Engine = {
    ...real,
    drainOutcomes: () => [...real.drainOutcomes(), ...w.inject.splice(0)],
    seatState: (key) => {
      const ss = real.seatState(key);
      const f = w.seatAs.get(key);
      return ss && f ? f(ss) : ss;
    },
  };
  Object.defineProperty(engine, "tick", { get: () => real.tick });
  const keeping = {
    commit: (e: Engine, os: readonly EngineOutcome[]) => {
      if (w.failCommits) throw new Error("database is locked");
      keeper.commit(e, os);
    },
    saveSeat: (e: Engine, key: string) => keeper.saveSeat(e, key),
    checkpoint: (e: Engine, step: Parameters<WorldKeeper["checkpoint"]>[1]) => keeper.checkpoint(e, step),
  };
  const clock = { t: 0 };
  const host = new AuthorityHost(engine, {
    tickHz: 50,
    capacity: o.capacity ?? 8,
    timeoutMs: 600_000,
    now: () => clock.t,
    keeper: keeping,
    onKeepError: () => {},
    checkpointIntervalMs: o.checkpointMs ?? 10_000,
    quietIntervalMs: o.quietMs ?? 60_000,
  });
  const net: NetConfig = {
    host: "127.0.0.1", port: 0, origins: [ORIGIN], enginePath: ENGINE, staticDir: null, worldSeed: SEED,
    admissionCapacity: o.capacity ?? 8, tickHz: 50, snapshotHz: 20, connectionTimeoutSeconds: 600, trialDelayMs: 0,
    gracePeriodSeconds: o.graceSeconds ?? 120, quietIntervalSeconds: 60, checkpointIntervalSeconds: 10, wakeTargetSeconds: 5,
    downtimeCatchUpSeconds: o.catchUpSeconds ?? 0, statusIntervalSeconds: 0,
  };
  const server = createGameServer({ persistence, host, net, config });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  Object.assign(w, { config, persistence, keeper, engine, host, server, base: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/ws`, clock, wall });
  running.push(w);
  return w;
}

/** A clean stop: the host checkpoints, then everything closes. */
async function shut(w: World, clean = true): Promise<void> {
  if (!running.includes(w) && !clean) return;
  running.splice(running.indexOf(w), 1);
  if (clean) w.host.stop("shutdown");
  for (const ws of sockets.splice(0)) ws.terminate();
  await new Promise<void>((resolve) => w.server.close(() => resolve()));
  w.server.closeAllConnections();
  w.persistence.close();
}

/** Advances the host's clock by `ms`, pumping as its timer would. */
function advance(w: World, ms: number, every = 20): void {
  for (let t = 0; t < ms; t += every) {
    w.clock.t += every;
    w.host.pump();
  }
}

async function post(w: World, path: string, body: unknown) {
  return fetch(w.base + path, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify(body) });
}

async function register(w: World, name: string): Promise<string> {
  const res = await post(w, "/api/register", { invite: INVITE, name, password: PASSWORD });
  expect(res.status).toBe(201);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

async function signIn(w: World, name: string): Promise<string> {
  const res = await post(w, "/api/signin", { name, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

interface Conn {
  ws: WebSocket;
  msgs: Record<string, unknown>[];
  closed: Promise<{ code: number }>;
}

function connect(w: World, cookie: string): Promise<Conn> {
  const ws = new WebSocket(w.ws, { headers: { Origin: ORIGIN, Cookie: cookie } });
  sockets.push(ws);
  const msgs: Record<string, unknown>[] = [];
  ws.on("message", (d) => msgs.push(JSON.parse(String(d)) as Record<string, unknown>));
  const closed = new Promise<{ code: number }>((resolve) => ws.on("close", (code) => resolve({ code })));
  return new Promise((resolve, reject) => {
    ws.on("open", () => resolve({ ws, msgs, closed }));
    ws.on("error", reject);
  });
}

async function until<T>(f: () => T | undefined | null | false, ms = 5000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const ofType = (c: Conn, t: string) => c.msgs.filter((m) => m.t === t);

interface WelcomeMsg {
  you: { id: number };
  tick: number;
  snap: { tick: number; me: { st: { money: number; job: { id: string } | null; mode: string } }; ev: { kind: string; jobs?: { id: string; locked?: boolean }[] }[] };
}

/** Joins and takes the first open job on the board; returns the connection once the contract is committed. */
async function joinAndHire(w: World, cookie: string, accountId: number): Promise<Conn> {
  const c = await connect(w, cookie);
  const welcome = (await until(() => ofType(c, "welcome")[0])) as unknown as WelcomeMsg;
  const board = welcome.snap.ev.find((e) => e.kind === "board")!;
  const job = board.jobs!.find((j) => !j.locked)!;
  c.ws.send(JSON.stringify({ t: "in", seq: 1, tick: w.engine.tick, a: { k: "accept", job: job.id } }));
  await until(() => {
    advance(w, 20);
    return w.persistence.world.contractsFor(accountId).some((k) => k.status === "accepted");
  });
  return c;
}

const accountIdOf = (w: World, name: string) =>
  w.persistence.store.get<{ id: number }>("SELECT id FROM accounts WHERE name = ?", name)!.id;

const seatOf = (w: World, name: string) => w.engine.seatState(`a${accountIdOf(w, name)}`)!;

const settledCount = (w: World, like: string) =>
  w.persistence.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM settlements WHERE event_id LIKE ?", like)!.n;

describe("the world through an empty period", () => {
  it("runs at full rate, goes quiet after the last grace period, steps quietly, and wakes once for two drivers joining together", async () => {
    const w = await boot(tempDir(), { graceSeconds: 2, quietMs: 5000, checkpointMs: 1000 });
    const ada = await register(w, "ada"), bob = await register(w, "bob");
    const adaId = accountIdOf(w, "ada");
    const a = await joinAndHire(w, ada, adaId);
    const b = await connect(w, bob);
    await until(() => ofType(b, "welcome")[0]);
    for (const c of [a, b]) c.ws.send(JSON.stringify({ t: "ping", c: 1 }));
    await until(() => {
      advance(w, 100);
      return ofType(a, "snap").length > 10 && ofType(b, "snap").length > 10;
    });
    expect(w.host.stats.mode).toBe("active");
    const before = seatOf(w, "ada");
    const ticks0 = w.host.stats.ticks;

    // the last driver leaves: grace periods run at full rate, then the world goes quiet
    a.ws.close();
    b.ws.close();
    await until(() => w.host.connections === 0);
    advance(w, 1000);
    expect(w.host.stats.mode).toBe("active");
    expect(w.persistence.world.players().every((p) => (p.state as { connected: boolean }).connected === false)).toBe(true);
    advance(w, 1500);
    expect(w.host.stats.mode).toBe("quiet");
    const quietTicks = w.host.stats.ticks;

    // three quiet intervals: three quiet steps, no ticks, each checkpointed
    const ms0 = w.engine.worldMs();
    advance(w, 15_000, 1000);
    expect(w.host.stats.ticks).toBe(quietTicks);
    expect(w.host.stats.quietSteps).toBe(3);
    expect(w.engine.worldMs() - ms0).toBe(15_000);
    const row = w.persistence.world.worldRow();
    expect(row.lastStep).toEqual({ kind: "quiet", fromMs: ms0 + 10_000, toMs: ms0 + 15_000 });
    expect(row.worldMs).toBe(ms0 + 15_000);

    // two drivers join at once: the world wakes once
    advance(w, 2500, 500);
    const [a2, b2] = await Promise.all([connect(w, ada), connect(w, bob)]);
    const [wa] = (await Promise.all([until(() => ofType(a2, "welcome")[0]), until(() => ofType(b2, "welcome")[0])])) as unknown as [WelcomeMsg, WelcomeMsg];
    expect(w.host.stats.wakes).toBe(1);
    expect(w.host.stats.mode).toBe("active");
    // only the time since the last quiet step (2.5 s here, plus what the pump loop ran on past going quiet)
    const woke = w.engine.worldMs() - (ms0 + 15_000);
    expect(woke).toBeGreaterThanOrEqual(2500);
    expect(woke).toBeLessThan(5000);
    expect(w.persistence.world.worldRow().lastStep).toEqual({ kind: "quiet", fromMs: ms0 + 15_000, toMs: w.engine.worldMs() });
    expect(w.host.stats.lastWakeMs).toBeGreaterThan(0);
    // the same contract and money; the contract's clock ran through the empty period
    expect(wa.snap.me.st.job?.id).toBe((before.st.job as { id: string }).id);
    expect(wa.snap.me.st.money).toBe(before.st.money);
    expect(wa.snap.me.st.mode).toBe("drive");

    // and full rate again
    for (const c of [a2, b2]) c.ws.send(JSON.stringify({ t: "ping", c: 1 }));
    await until(() => {
      advance(w, 100);
      return ofType(a2, "snap").length > 5 && ofType(b2, "snap").length > 5;
    });
    expect(w.host.stats.ticks - quietTicks).toBeGreaterThanOrEqual(25);
    expect(w.host.stats.ticks).toBeGreaterThan(ticks0);
    expect(auditLedger(w.persistence.store)).toEqual([]);
  }, 60_000);
});

describe("restarts", () => {
  it("restore a consistent world after an interrupted checkpoint and after a clean stop, and pay nothing twice", async () => {
    const dir = tempDir();
    const w1 = await boot(dir, { checkpointMs: 1000 });
    const ada = await register(w1, "ada");
    const adaId = accountIdOf(w1, "ada");
    const a = await joinAndHire(w1, ada, adaId);
    a.ws.send(JSON.stringify({ t: "ping", c: 1 }));
    a.ws.send(JSON.stringify({ t: "in", seq: 2, tick: w1.engine.tick, a: { k: "speed", n: 3 } }));
    advance(w1, 3000);
    const kept = w1.persistence.world.worldRow();
    const keptSeat = (w1.persistence.world.players()[0]!.state as EngineCheckpoint["seats"][number]);
    // the next checkpoint fails part-way: the one before it stands
    w1.failNextCheckpoint = true;
    advance(w1, 1000);
    expect(w1.host.stats.keepFailures).toBe(1);
    const after = w1.persistence.world.worldRow();
    expect(after.checkpointWorldMs).toBe(kept.checkpointWorldMs);
    const funds = w1.persistence.careers.get(adaId)!.trucker.funds;
    const contract = w1.persistence.world.contractsFor(adaId)[0]!;

    // the process dies without a final checkpoint
    await shut(w1, false);
    const w2 = await boot(dir, { checkpointMs: 1000 });
    const s2 = seatOf(w2, "ada");
    // interrupted while connected: held, with a fresh grace period; the place may rewind by one interval at most
    expect(w2.engine.holdsSlot(`a${adaId}`)).toBe(true);
    expect(s2.connected).toBe(false);
    expect(s2.graceUntil).toBe(w2.engine.tick + 120 * 50);
    expect(w2.engine.tick).toBeGreaterThanOrEqual(kept.checkpointWorldMs! / 20);
    expect((s2.place as { seg: number }).seg).toBe((keptSeat.place as { seg: number }).seg);
    expect(s2.contractId).toBe(contract.id);
    expect((s2.st.job as { id: string } | null)?.id).toBe((keptSeat.st.job as { id: string }).id);
    expect(s2.st.money).toBe(funds);

    // rejoin, then a clean stop with the driver connected, and start again
    const a2 = await connect(w2, ada);
    const wel = (await until(() => ofType(a2, "welcome")[0])) as unknown as WelcomeMsg;
    expect(wel.snap.me.st.job?.id).toBe((keptSeat.st.job as { id: string }).id);
    advance(w2, 500);
    await shut(w2);
    const w3 = await boot(dir);
    const s3 = seatOf(w3, "ada");
    expect(s3.graceUntil).toBe(w3.engine.tick + 120 * 50);
    expect(s3.contractId).toBe(contract.id);
    expect(w3.persistence.world.worldRow().lastStep?.kind).toBe("active");

    // the contract was accepted once and nothing was paid twice
    expect(settledCount(w3, `contract:${contract.id}:%`)).toBe(1);
    expect(w3.persistence.world.contract(contract.id)).toMatchObject({ status: "accepted", accountId: adaId });
    expect(w3.persistence.careers.get(adaId)!.trucker.funds).toBe(funds);
    expect(auditLedger(w3.persistence.store)).toEqual([]);
  }, 60_000);

  it("applies the downtime catch-up once per downtime", async () => {
    const dir = tempDir();
    const wall = new TestClock();
    const w1 = await boot(dir, {}, wall);
    const ada = await register(w1, "ada");
    const a = await connect(w1, ada);
    await until(() => ofType(a, "welcome")[0]);
    advance(w1, 500);
    await shut(w1);
    wall.advance(3_600_000);
    const w2 = await boot(dir, { catchUpSeconds: 30 }, wall);
    const r2 = w2.persistence.world.worldRow();
    expect(r2.lastStep?.kind).toBe("catch-up");
    expect(r2.lastStep!.toMs - r2.lastStep!.fromMs).toBe(30_000);
    // the same downtime is not applied again by a second catch-up
    expect(w2.keeper.catchUp(w2.engine, 30)).toBe(0);
    await shut(w2, false);
    const w3 = await boot(dir, { catchUpSeconds: 30 }, wall); // no time has passed since the catch-up's checkpoint
    expect(w3.persistence.world.worldRow().lastStep?.toMs).toBe(r2.lastStep!.toMs);
  }, 60_000);
});

describe("an outcome the database will not take yet", () => {
  /** ada's contract is committed; then her delivery happens in the engine while the database refuses writes */
  async function deliveryUncommitted(dir: string) {
    const w = await boot(dir, { checkpointMs: 1000 });
    const ada = await register(w, "ada");
    const adaId = accountIdOf(w, "ada"), key = `a${adaId}`;
    const a = await joinAndHire(w, ada, adaId);
    a.ws.send(JSON.stringify({ t: "ping", c: 1 }));
    advance(w, 1500);
    const contract = w.persistence.world.contractsFor(adaId)[0]!;
    const funds = w.persistence.careers.get(adaId)!.trucker.funds;
    const before = w.engine.seatState(key)!;
    expect(before.contractId).toBe(contract.id);
    // what the engine holds after the delivery: no job, no contract, paid
    const paid = (ss: EngineSeatState): EngineSeatState => ({ ...ss, rev: ss.rev + 1, contractId: null, st: { ...ss.st, job: null, money: funds + 900 } });
    w.failCommits = true;
    w.seatAs.set(key, paid);
    w.inject.push({ t: "money", key, eventId: `contract:${contract.id}:delivered`, tick: w.engine.tick, amount: 900, reason: "delivery", contractId: contract.id, seat: paid(before) });
    const snaps = ofType(a, "snap").length;
    advance(w, 1000);
    // the driver is not told of it, and nothing is saved past it
    expect(w.host.stats.heldSnapshots).toBeGreaterThan(0);
    expect(ofType(a, "snap").length).toBe(snaps);
    return { w, a, adaId, key, contract, funds };
  }

  it("keeps the obligation when the driver disconnects and the process dies before it is committed", async () => {
    const dir = tempDir();
    const { w, a, adaId, contract, funds } = await deliveryUncommitted(dir);
    a.ws.close();
    await until(() => w.host.connections === 0);
    advance(w, 200);
    const kept = w.persistence.world.players().find((p) => p.accountId === adaId)!.state as EngineSeatState;
    expect(kept.contractId).toBe(contract.id);
    expect(kept.st.job).not.toBeNull();
    await shut(w, false);
    const r = await boot(dir);
    const s = seatOf(r, "ada");
    expect(s.contractId).toBe(contract.id);
    expect((s.st.job as { id: string } | null)?.id).toBe((kept.st.job as { id: string }).id);
    expect(s.st.money).toBe(funds);
    expect(r.persistence.world.contract(contract.id)).toMatchObject({ status: "accepted", accountId: adaId });
    expect(r.persistence.careers.get(adaId)!.trucker.funds).toBe(funds);
    expect(auditLedger(r.persistence.store)).toEqual([]);
  }, 60_000);

  it("commits it once the database takes writes again, then saves the seat, and pays once across a restart", async () => {
    const dir = tempDir();
    const { w, a, adaId, contract, funds } = await deliveryUncommitted(dir);
    a.ws.close();
    await until(() => w.host.connections === 0);
    advance(w, 200);
    w.failCommits = false;
    advance(w, 200);
    expect(w.persistence.world.contract(contract.id)).toMatchObject({ status: "delivered" });
    const kept = w.persistence.world.players().find((p) => p.accountId === adaId)!.state as EngineSeatState;
    expect(kept).toMatchObject({ contractId: null, connected: false, st: { job: null } });
    await shut(w, false);
    const r = await boot(dir);
    expect(seatOf(r, "ada")).toMatchObject({ contractId: null, st: { job: null, money: funds + 900 } });
    expect(r.persistence.careers.get(adaId)!.trucker.funds).toBe(funds + 900);
    expect(settledCount(r, `contract:${contract.id}:delivered`)).toBe(1);
    expect(auditLedger(r.persistence.store)).toEqual([]);
  }, 60_000);
});

describe("reconnecting while an outcome waits for the database", () => {
  /** ada takes a job while the database refuses writes, disconnects, and comes back before it is committed */
  async function backBeforeCommit(dir: string) {
    const w = await boot(dir);
    const ada = await register(w, "ada");
    const adaId = accountIdOf(w, "ada");
    const a = await connect(w, ada);
    const welcome = (await until(() => ofType(a, "welcome")[0])) as unknown as WelcomeMsg;
    const job = welcome.snap.ev.find((e) => e.kind === "board")!.jobs!.find((j) => !j.locked)!;
    w.failCommits = true;
    a.ws.send(JSON.stringify({ t: "ping", c: 1 }));
    a.ws.send(JSON.stringify({ t: "in", seq: 1, tick: w.engine.tick, a: { k: "accept", job: job.id } }));
    await until(() => {
      advance(w, 20);
      return w.host.stats.heldSnapshots > 0;
    });
    expect(w.persistence.world.contractsFor(adaId)).toHaveLength(0);
    a.ws.close();
    await until(() => w.host.connections === 0);
    const back = await connect(w, ada);
    await new Promise((r) => setTimeout(r, 100));
    advance(w, 500);
    await new Promise((r) => setTimeout(r, 100));
    // no welcome, so nothing of the uncommitted job reaches the driver
    expect(ofType(back, "welcome")).toHaveLength(0);
    expect(ofType(back, "snap")).toHaveLength(0);
    expect(w.host.stats.heldJoins).toBe(1);
    return { w, ada, adaId, back, job };
  }

  it("welcomes the driver once the outcome is committed, and not before", async () => {
    const { w, adaId, back, job } = await backBeforeCommit(tempDir());
    w.failCommits = false;
    advance(w, 40);
    const wel = (await until(() => ofType(back, "welcome")[0])) as unknown as WelcomeMsg;
    expect(wel.snap.me.st.job?.id).toBe(job.id);
    expect(w.persistence.world.contractsFor(adaId).map((c) => c.status)).toEqual(["accepted"]);
    back.ws.send(JSON.stringify({ t: "ping", c: 1 }));
    await until(() => {
      advance(w, 50);
      return ofType(back, "snap").length > 2;
    });
  }, 60_000);

  it("leaves no trace of it if the process dies first", async () => {
    const dir = tempDir();
    const { w, ada, adaId } = await backBeforeCommit(dir);
    await shut(w, false);
    const r = await boot(dir);
    expect(r.persistence.world.contractsFor(adaId)).toHaveLength(0);
    expect(seatOf(r, "ada")).toMatchObject({ contractId: null, st: { job: null } });
    const c = await connect(r, ada);
    const wel = (await until(() => ofType(c, "welcome")[0])) as unknown as WelcomeMsg;
    expect(wel.snap.me.st.job).toBeNull();
  }, 60_000);
});

describe("admission capacity with grace periods", () => {
  it("keeps a slot for a valid reconnect and a replacing connection, frees it when the grace period ends, and after a restart", async () => {
    const dir = tempDir();
    const w = await boot(dir, { capacity: 1, graceSeconds: 3 });
    const ada = await register(w, "ada"), bob = await register(w, "bob");
    const ada2 = await signIn(w, "ada");
    const a = await connect(w, ada);
    await until(() => ofType(a, "welcome")[0]);
    const refused = await connect(w, bob);
    expect((await refused.closed).code).toBe(CLOSE_CODES.full);
    // a newer connection for the same account is never refused for capacity
    const a2 = await connect(w, ada2);
    await until(() => ofType(a2, "welcome")[0]);
    expect((await a.closed).code).toBe(CLOSE_CODES.replaced);
    // disconnected within the grace period: still ada's slot, and hers to take back
    a2.ws.close();
    await until(() => w.host.connections === 0);
    advance(w, 1000);
    const stillFull = await connect(w, bob);
    expect((await stillFull.closed).code).toBe(CLOSE_CODES.full);
    const a3 = await connect(w, ada);
    await until(() => ofType(a3, "welcome")[0]);
    a3.ws.close();
    await until(() => w.host.connections === 0);
    // the grace period ends: the slot is free
    advance(w, 3100);
    expect(w.engine.slotCount()).toBe(0);
    const b = await connect(w, bob);
    await until(() => ofType(b, "welcome")[0]);
    expect(w.host.connections).toBe(1);

    // a restart interrupts bob: his slot carries over with a fresh grace period, so ada is refused and bob is not
    advance(w, 200);
    await shut(w, false);
    const r = await boot(dir, { capacity: 1, graceSeconds: 3 });
    expect(r.engine.holdsSlot(`a${accountIdOf(r, "bob")}`)).toBe(true);
    expect(r.engine.holdsSlot(`a${accountIdOf(r, "ada")}`)).toBe(false);
    const adaAgain = await connect(r, ada);
    expect((await adaAgain.closed).code).toBe(CLOSE_CODES.full);
    const bobAgain = await connect(r, bob);
    await until(() => ofType(bobAgain, "welcome")[0]);
    expect(r.host.connections).toBe(1);
  }, 60_000);
});

describe("disconnecting", () => {
  it("clears no job, pays nothing, changes no role and moves no rig", async () => {
    const w = await boot(tempDir(), { graceSeconds: 1, quietMs: 1000 });
    const ada = await register(w, "ada");
    const adaId = accountIdOf(w, "ada");
    const a = await joinAndHire(w, ada, adaId);
    a.ws.send(JSON.stringify({ t: "ping", c: 1 }));
    a.ws.send(JSON.stringify({ t: "in", seq: 2, tick: w.engine.tick, a: { k: "speed", n: 4 } }));
    advance(w, 4000);
    const ledger0 = w.persistence.settlement.entriesForAccount(adaId).length;
    a.ws.close();
    await until(() => w.host.connections === 0);
    advance(w, 50);
    const held = seatOf(w, "ada");
    advance(w, 30_000, 250); // grace, quiet, several quiet steps
    expect(w.host.stats.quietSteps).toBeGreaterThan(5);
    const later = seatOf(w, "ada");
    expect(later.place).toEqual(held.place);
    expect(later.contractId).toBe(held.contractId);
    expect((later.st.job as { id: string }).id).toBe((held.st.job as { id: string }).id);
    expect(later.st.money).toBe(held.st.money);
    expect(w.persistence.settlement.entriesForAccount(adaId)).toHaveLength(ledger0);
    expect(w.persistence.careers.get(adaId)!.role).toBe("trucker");
    expect(w.persistence.world.contractsFor(adaId).map((c) => c.status)).toEqual(["accepted"]);
  }, 60_000);
});

describe("the keeper", () => {
  it("commits each outcome once, takes money from the ledger and clears a delivered contract on restore", async () => {
    const config = testConfig();
    const p = await openTest(config);
    const reg = await p.accounts.register({ invite: INVITE, name: "ada", password: PASSWORD });
    const id = reg.accountId;
    const key = `a${id}`;
    const createEngine = await loadEngine(ENGINE);
    const engine = createEngine({ seed: SEED });
    engine.connect(key, { name: "ada", station: "terra", money: 250 });
    const keeper = new WorldKeeper(p);
    const accept = { t: "accept" as const, key, eventId: "contract:c_t1:accepted", tick: 10, contract: { id: "c_t1", from: "terra", to: "vesta", cargo: "Ore", pay: 900, targetSeconds: 300 } };
    const pay = { t: "money" as const, key, eventId: "contract:c_t1:delivered", tick: 900, amount: 1080, reason: "delivery", contractId: "c_t1" };
    keeper.commit(engine, [accept, pay]);
    keeper.commit(engine, [accept, pay]);
    expect(keeper.stats).toMatchObject({ committed: 2, repeated: 2, refused: 0 });
    expect(p.careers.get(id)!.trucker.funds).toBe(250 + 1080);
    expect(p.world.contract("c_t1")).toMatchObject({ status: "delivered", accountId: id, quotedPay: 900 });
    // a seat saved with the contract still on it comes back without it, and with the ledger's money
    p.world.savePlayer(id, 999, { ...engine.seatState(key)!, contractId: "c_t1", st: { ...engine.seatState(key)!.st, money: 1, job: { id: "terra-vesta" } } }, 0);
    const rp = keeper.restorePoint()!;
    expect(rp.checkpoint.seats[0]).toMatchObject({ contractId: null, st: { money: 1330, job: null } });
    expect(rp.minTick).toBe(Math.ceil((900 * 20) / 20));
    // a money outcome the books refuse (no such contract) is reported, not thrown
    keeper.commit(engine, [{ ...pay, eventId: "contract:c_none:delivered", contractId: "c_none" }]);
    expect(keeper.stats.refused).toBe(1);
    expect(auditLedger(p.store)).toEqual([]);
  });
});
