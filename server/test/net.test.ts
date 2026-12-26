// The multiplayer authority over real HTTP and WebSockets (#48): sign-in,
// origin and cookie checks, one connection per account, capacity, timeouts,
// bounded frames and what each driver is sent.
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { Duplex } from "node:stream";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { ConfigError } from "../src/config.ts";
import { loadNetConfig, type NetConfig } from "../src/net/config.ts";
import { EngineError, loadEngine, type Engine } from "../src/net/engine.ts";
import { createGameServer } from "../src/net/gateway.ts";
import { AuthorityHost, CLOSE_CODES } from "../src/net/host.ts";
import { INVITE, PASSWORD, openTest, testConfig } from "./helpers.ts";

const ENGINE = join(import.meta.dirname, "../../dist-sim/engine.mjs");
const ORIGIN = "http://127.0.0.1:5173";

interface Rig {
  base: string;
  ws: string;
  host: AuthorityHost;
  engine: Engine;
  server: Server;
  clock: { t: number };
}

const running: Rig[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  for (const r of running.splice(0)) {
    r.host.stop();
    await new Promise<void>((resolve) => r.server.close(() => resolve()));
    r.server.closeAllConnections();
  }
});

async function start(over: { capacity?: number; timeoutMs?: number; manual?: boolean; staticDir?: string } = {}): Promise<Rig> {
  const config = testConfig();
  const persistence = await openTest(config);
  const createEngine = await loadEngine(ENGINE);
  const engine = createEngine({ seed: 5 });
  const clock = { t: 0 };
  const host = new AuthorityHost(engine, {
    tickHz: 50,
    capacity: over.capacity ?? 8,
    timeoutMs: over.timeoutMs ?? 5000,
    ...(over.manual ? { now: () => clock.t } : {}),
  });
  const net: NetConfig = {
    host: "127.0.0.1", port: 0, origins: [ORIGIN], enginePath: ENGINE, staticDir: over.staticDir ?? null, worldSeed: 5,
    admissionCapacity: over.capacity ?? 8, tickHz: 50, snapshotHz: 20, connectionTimeoutSeconds: 5, trialDelayMs: 0,
    gracePeriodSeconds: 120, quietIntervalSeconds: 60, checkpointIntervalSeconds: 10, wakeTargetSeconds: 5, downtimeCatchUpSeconds: 0, statusIntervalSeconds: 0,
  };
  const server = createGameServer({ persistence, host, net, config });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  if (!over.manual) host.start();
  const port = (server.address() as AddressInfo).port;
  const rig = { base: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/ws`, host, engine, server, clock };
  running.push(rig);
  return rig;
}

async function post(r: Rig, path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(r.base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** registers an account and returns its login cookie */
async function register(r: Rig, name: string): Promise<string> {
  const res = await post(r, "/api/register", { invite: INVITE, name, password: PASSWORD });
  expect(res.status).toBe(201);
  const set = res.headers.get("set-cookie")!;
  expect(set).toMatch(/HttpOnly/);
  return set.split(";")[0]!;
}

interface Conn {
  ws: WebSocket;
  msgs: Record<string, unknown>[];
  closed: Promise<{ code: number; reason: string }>;
}

function connect(r: Rig, cookie: string | null, origin = ORIGIN): Promise<Conn> {
  const headers: Record<string, string> = { Origin: origin };
  if (cookie) headers.Cookie = cookie;
  const ws = new WebSocket(r.ws, { headers });
  sockets.push(ws);
  const msgs: Record<string, unknown>[] = [];
  ws.on("message", (d) => msgs.push(JSON.parse(String(d)) as Record<string, unknown>));
  const closed = new Promise<{ code: number; reason: string }>((resolve) => ws.on("close", (code, reason) => resolve({ code, reason: String(reason) })));
  return new Promise((resolve, reject) => {
    ws.on("open", () => resolve({ ws, msgs, closed }));
    ws.on("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.on("error", reject);
  });
}

async function until<T>(f: () => T | undefined | null | false, ms = 5000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const ofType = (c: Conn, t: string) => c.msgs.filter((m) => m.t === t);

describe("the bundled engine", () => {
  it("loads from the bundle and speaks protocol 1", async () => {
    const createEngine = await loadEngine(ENGINE);
    const e = createEngine({ seed: 1 });
    expect(e.protocol).toBe(1);
    expect(e.tick).toBe(0);
    e.step();
    expect(e.tick).toBe(1);
  });

  it("explains how to build a missing engine", async () => {
    await expect(loadEngine("/nonexistent/engine.mjs")).rejects.toBeInstanceOf(EngineError);
  });
});

describe("network settings", () => {
  const base = { ST_ORIGINS: "http://127.0.0.1:8787" };
  it("binds to loopback and needs explicit origins", () => {
    expect(loadNetConfig(base)).toMatchObject({ host: "127.0.0.1", port: 8787, admissionCapacity: 6, tickHz: 50, snapshotHz: 20, connectionTimeoutSeconds: 5 });
    expect(() => loadNetConfig({})).toThrow(ConfigError);
    expect(() => loadNetConfig({ ST_ORIGINS: "http://x.example/path" })).toThrow(ConfigError);
    expect(() => loadNetConfig({ ST_ORIGINS: "not a url" })).toThrow(ConfigError);
  });
  it("allows the trial delay only on loopback", () => {
    expect(loadNetConfig({ ...base, ST_TRIAL_DELAY_MS: "50" }).trialDelayMs).toBe(50);
    expect(() => loadNetConfig({ ...base, ST_HOST: "0.0.0.0", ST_TRIAL_DELAY_MS: "50" })).toThrow(ConfigError);
    expect(() => loadNetConfig({ ...base, ST_SNAPSHOT_HZ: "500" })).toThrow(ConfigError);
  });
});

describe("signing in", () => {
  it("sets the login cookie and tells a driver only about their own account", async () => {
    const r = await start();
    const cookie = await register(r, "ada");
    const me = await fetch(r.base + "/api/me", { headers: { Cookie: cookie } });
    expect(await me.json()).toEqual({ name: "ada", role: "trucker", funds: 250 });
    expect((await fetch(r.base + "/api/me")).status).toBe(401);
    const res = await post(r, "/api/signin", { name: "ada", password: PASSWORD });
    expect(res.status).toBe(200);
    expect((await post(r, "/api/signin", { name: "ada", password: "wrong password!" })).status).toBe(401);
  });

  it("refuses other origins, other content types and oversized bodies", async () => {
    const r = await start();
    expect((await post(r, "/api/register", { invite: INVITE, name: "eve", password: PASSWORD }, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await post(r, "/api/register", "x", { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await post(r, "/api/register", JSON.stringify({ pad: "x".repeat(10_000) }))).status).toBe(400);
    expect((await post(r, "/api/register", "{not json")).status).toBe(400);
    expect((await post(r, "/api/register", { invite: "wrong-invite-code-000000", name: "eve", password: PASSWORD })).status).toBe(400);
  });
});

describe("the game connection", () => {
  it("admits only a signed-in account from an allowed origin", async () => {
    const r = await start();
    const cookie = await register(r, "ada");
    await expect(connect(r, null)).rejects.toThrow("HTTP 401");
    await expect(connect(r, cookie, "https://evil.example")).rejects.toThrow("HTTP 403");
    await expect(connect(r, "__Host-st_login=forged-token-000000000000000")).rejects.toThrow("HTTP 401");
    const c = await connect(r, cookie);
    const welcome = await until(() => ofType(c, "welcome")[0]);
    expect(welcome).toMatchObject({ v: 1, you: { name: "ada" } });
  });

  it("shares one world between two drivers, each seeing the other's rig and only their own record", async () => {
    const r = await start();
    const a = await connect(r, await register(r, "ada"));
    const b = await connect(r, await register(r, "bob"));
    const wa = await until(() => ofType(a, "welcome")[0]) as { you: { id: number } };
    const wb = await until(() => ofType(b, "welcome")[0]) as { you: { id: number } };
    expect(wa.you.id).not.toBe(wb.you.id);
    // snapshots start once a client has spoken
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(ofType(a, "snap")).toEqual([]);
    a.ws.send(JSON.stringify({ t: "ping", c: 1 }));
    await until(() => ofType(a, "pong")[0]);
    const snap = await until(() => ofType(a, "snap").at(-1)) as { me: { id: number }; rigs: { id: number; name: string }[] };
    expect(snap.me.id).toBe(wa.you.id);
    const peer = snap.rigs.find((x) => x.id === wb.you.id)!;
    expect(peer.name).toBe("bob");
    expect(Object.keys(peer)).not.toContain("st");
    // b's account number and money never reach a
    expect(JSON.stringify(ofType(a, "snap"))).not.toMatch(/"accountId"|"a2"/);
    // a control from a is acknowledged on a's own seat
    a.ws.send(JSON.stringify({ t: "in", seq: 1, tick: r.engine.tick, a: { k: "brake" } }));
    const refused = await until(() => ofType(a, "refused")[0]) as { code: string; seq: number };
    expect(refused).toMatchObject({ seq: 1, code: "illegal" }); // docked at the board: no brake to pull
    a.ws.send(JSON.stringify({ t: "in", seq: 2, tick: r.engine.tick, a: { k: "brake", vehicle: wb.you.id } }));
    await until(() => ofType(a, "refused").find((m) => m.seq === 2 && m.code === "forbidden-field"));
  });

  it("keeps one connection per account: a newer one replaces the older, on the same rig", async () => {
    const r = await start();
    const cookie = await register(r, "ada");
    const first = await connect(r, cookie);
    const w1 = await until(() => ofType(first, "welcome")[0]) as { you: { id: number } };
    const second = await connect(r, cookie);
    const w2 = await until(() => ofType(second, "welcome")[0]) as { you: { id: number } };
    expect((await first.closed).code).toBe(CLOSE_CODES.replaced);
    expect(ofType(first, "bye")).toEqual([{ t: "bye", why: "replaced" }]);
    expect(w2.you.id).toBe(w1.you.id);
    expect(r.host.connections).toBe(1);
  });

  it("tells the machine's monitor how it is doing, and nothing about anybody", async () => {
    const r = await start();
    await connect(r, await register(r, "ada"));
    await until(() => r.host.stats.ticks > 5);
    const res = await fetch(`${r.base}/healthz`), h = (await res.json()) as Record<string, unknown>;
    expect(res.status).toBe(200);
    expect(h).toMatchObject({ ok: true, mode: "active", connections: 1, slots: 1, capacity: 8, failingMs: 0 });
    expect(h.rssBytes).toBeGreaterThan(1e6); expect(h.cpuMs).toBeGreaterThan(0);
    expect(JSON.stringify(h)).not.toMatch(/ada/);
    r.host.stop();
    expect((await fetch(`${r.base}/healthz`)).status).toBe(503);
  });

  it("turns away a new account when the world is full", async () => {
    const r = await start({ capacity: 1 });
    await connect(r, await register(r, "ada"));
    const late = await connect(r, await register(r, "bob"));
    expect((await late.closed).code).toBe(CLOSE_CODES.full);
    expect(ofType(late, "bye")).toEqual([{ t: "bye", why: "full" }]);
  });

  it("drops a connection that goes silent, and keeps the world running for the rest", async () => {
    const r = await start({ manual: true, timeoutMs: 5000 });
    const a = await connect(r, await register(r, "ada"));
    await until(() => ofType(a, "welcome")[0]);
    const t0 = r.engine.tick;
    r.clock.t += 6000; // nothing heard for longer than the timeout
    r.host.pump();
    expect((await a.closed).code).toBe(CLOSE_CODES.timeout);
    expect(r.engine.tick).toBeGreaterThan(t0);
    expect(r.engine.isConnected("a1")).toBe(false);
    expect(r.engine.hasSeat("a1")).toBe(true); // the rig stays in the world (#49 decides for how long)
  });

  it("closes a connection that sends binary or oversized frames", async () => {
    const r = await start();
    const cookie = await register(r, "ada");
    const a = await connect(r, cookie);
    a.ws.send(Buffer.from([1, 2, 3]));
    expect((await a.closed).code).toBe(CLOSE_CODES.protocol);
    const b = await connect(r, cookie);
    b.ws.send("x".repeat(10_000));
    expect((await b.closed).code).toBe(1009);
  });

  it("says why it closed on an oversized frame, even with a snapshot still being compressed", async () => {
    const r = await start(), cookie = await register(r, "ada"), codes: number[] = [];
    // every tick sends something slow to compress, so the close always has to wait its turn
    const pad = Array.from({ length: 6000 }, (_, i) => Math.sin(i)), outbox = r.engine.outbox.bind(r.engine);
    Object.assign(r.engine, { outbox: (key: string, snap: boolean) => [...outbox(key, snap), { t: "pad", pad }] });
    for (let i = 0; i < 8; i++) {
      const c = await connect(r, cookie);
      await until(() => ofType(c, "pad").length > 1);
      c.ws.send("x".repeat(10_000));
      codes.push((await c.closed).code);
    }
    expect(codes).toEqual(codes.map(() => 1009));
  });

  it("cuts a client that ignores the close within moments, and lets go of the driver at once", async () => {
    const r = await start(), cookie = await register(r, "ada");
    let socket: Duplex | null = null;
    r.server.on("upgrade", (_req, s: Duplex) => { socket = s; });
    const c = await connect(r, cookie);
    await until(() => ofType(c, "welcome")[0]);
    c.ws.send("x".repeat(10_000));
    c.ws.pause(); // reads nothing more, so it never answers the close
    await until(() => !r.engine.isConnected("a1"), 500);
    expect(socket!.destroyed).toBe(false);
    await until(() => socket!.destroyed, 3000);
    expect(r.engine.hasSeat("a1")).toBe(true); // the rig keeps its grace period, as for any lost connection
  });

  it("ends the game connection when the driver signs out", async () => {
    const r = await start();
    const cookie = await register(r, "ada");
    const a = await connect(r, cookie);
    await until(() => ofType(a, "welcome")[0]);
    const res = await post(r, "/api/signout", {}, { Cookie: cookie });
    expect(res.status).toBe(200);
    expect((await a.closed).code).toBe(CLOSE_CODES["signed-out"]);
    await expect(connect(r, cookie)).rejects.toThrow("HTTP 401");
  });

  it("signing out one login leaves another browser's newer connection alone", async () => {
    const r = await start();
    const older = await register(r, "ada");
    const res = await post(r, "/api/signin", { name: "ada", password: PASSWORD });
    expect(res.status).toBe(200);
    const newer = res.headers.get("set-cookie")!.split(";")[0]!;
    const a = await connect(r, older);
    await until(() => ofType(a, "welcome")[0]);
    const b = await connect(r, newer); // replaces a on the same rig
    await until(() => ofType(b, "welcome")[0]);
    expect((await a.closed).code).toBe(CLOSE_CODES.replaced);
    expect((await post(r, "/api/signout", {}, { Cookie: older })).status).toBe(200);
    // b still talks to the world
    b.ws.send(JSON.stringify({ t: "ping", c: 1 }));
    await until(() => ofType(b, "pong")[0]);
    expect(b.ws.readyState).toBe(WebSocket.OPEN);
    expect(r.host.connections).toBe(1);
    // and its own sign-out ends it
    expect((await post(r, "/api/signout", {}, { Cookie: newer })).status).toBe(200);
    expect((await b.closed).code).toBe(CLOSE_CODES["signed-out"]);
  });
});

describe("a reader too slow for its snapshots", () => {
  it("skips snapshots without losing what they would have carried", async () => {
    const r = await start({ manual: true });
    const handlers: Record<string, (...a: unknown[]) => void> = {};
    const sent: Record<string, unknown>[] = [];
    const ws = {
      OPEN: 1, readyState: 1, bufferedAmount: 0,
      on(ev: string, fn: (...a: unknown[]) => void) { handlers[ev] = fn; return ws; },
      send(raw: string) { sent.push(JSON.parse(raw) as Record<string, unknown>); },
      close() { ws.readyState = 3; }, terminate() { ws.readyState = 3; }, ping() {},
    };
    r.host.admit(ws as unknown as WebSocket, "a1", "token-1", { name: "ada", station: "terra" });
    handlers.message!(Buffer.from(JSON.stringify({ t: "ping", c: 1 })), false);
    const looks = new Set<number>();
    const seen: { last?: { vehs?: [number][] } } = {};
    const take = () => {
      for (const m of sent.splice(0)) {
        const snap = (m.t === "welcome" ? m.snap : m) as { t?: string; meta?: [number][]; vehs?: [number][] } | undefined;
        if (snap?.meta) for (const x of snap.meta) looks.add(x[0]);
        if (m.t === "snap") seen.last = snap;
      }
    };
    for (let i = 0; i < 20; i++) r.host.tickOnce();
    take();
    expect(seen.last).toBeDefined();
    // the socket backs up for a while; ships come and go meanwhile
    ws.bufferedAmount = 4 << 20;
    for (let i = 0; i < 400; i++) r.host.tickOnce();
    expect(sent.filter((m) => m.t === "snap")).toEqual([]);
    expect(r.host.stats.droppedSnapshots).toBeGreaterThan(30);
    ws.bufferedAmount = 0;
    seen.last = undefined;
    for (let i = 0; i < 3; i++) r.host.tickOnce();
    take();
    const last = seen.last as { vehs?: [number][] } | undefined;
    expect(last?.vehs?.length).toBeGreaterThan(0);
    // every ship in the first snapshot after the backlog has its looks with this client
    expect(last!.vehs!.filter((v) => !looks.has(v[0]))).toEqual([]);
  });
});

describe("static files for local trials", () => {
  it("serves only files inside the build folder", async () => {
    const r = await start({ staticDir: join(import.meta.dirname, "fixtures") });
    expect((await fetch(r.base + "/../package.json")).status).toBe(404);
    expect((await fetch(r.base + "/%2e%2e/%2e%2e/package.json")).status).toBe(404);
    expect((await fetch(r.base + "/.hidden")).status).toBe(404);
    expect((await fetch(r.base + "/nope.html")).status).toBe(404);
  });
});
