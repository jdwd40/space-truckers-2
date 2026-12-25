// Police HQ career switching on the server (#60): the careers keep each
// profession change once and refuse contradictions; the host keeps changes in
// order and tries a failed one again; over real sockets an officer whose shift
// the careers record rejoins on duty at the HQ desk and ends it there, and a
// shift cannot start away from HQ.
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { CareerError } from "../src/careers.ts";
import type { Persistence } from "../src/index.ts";
import type { NetConfig } from "../src/net/config.ts";
import { loadEngine, type CareerChange, type Engine } from "../src/net/engine.ts";
import { createGameServer } from "../src/net/gateway.ts";
import { AuthorityHost } from "../src/net/host.ts";
import { INVITE, PASSWORD, openTest, testConfig } from "./helpers.ts";

const ENGINE = join(import.meta.dirname, "../../dist-sim/engine.mjs");
const ORIGIN = "http://127.0.0.1:5173";

describe("the careers at the HQ desk", () => {
  it("keep a shift's start and end once each, with the truck parked meanwhile, and touch no money or standing", async () => {
    const p = await openTest(testConfig());
    const { accountId: id } = await p.accounts.register({ invite: INVITE, name: "ada", password: PASSWORD });
    const before = p.careers.get(id)!;
    const rig = before.trucker.vehicles[0]!.id;
    expect(p.careers.changeRole(id, { role: "officer", vehicle: "patrol" })).toBe("applied");
    expect(p.careers.changeRole(id, { role: "officer", vehicle: "patrol" })).toBe("repeated");
    const on = p.careers.get(id)!;
    expect(on.role).toBe("officer");
    expect(on.officer.issuedVehicle).toBe("patrol");
    expect(on.trucker.parkedRig).toBe(rig);
    expect({ ...on.trucker, parkedRig: null }).toEqual(before.trucker);
    expect({ ...on.officer, issuedVehicle: null }).toEqual(before.officer);
    // a shift in another vehicle, or a shift with none, contradicts what is kept
    expect(() => p.careers.changeRole(id, { role: "officer", vehicle: "interceptor" })).toThrow(CareerError);
    expect(p.careers.changeRole(id, { role: "trucker", vehicle: null })).toBe("applied");
    expect(p.careers.changeRole(id, { role: "trucker", vehicle: null })).toBe("repeated");
    expect(p.careers.get(id)).toEqual(before);
    expect(() => p.careers.changeRole(id, { role: "officer", vehicle: null })).toThrow(CareerError);
    expect(() => p.careers.changeRole(9999, { role: "officer", vehicle: "patrol" })).toThrow(CareerError);
    p.close();
  });
});

describe("the host", () => {
  it("keeps profession changes in order, trying a failed one again on the next tick", () => {
    const queued: CareerChange[] = [
      { key: "a1", tick: 1, role: "officer", vehicle: "patrol" },
      { key: "a2", tick: 1, role: "officer", vehicle: "patrol" },
    ];
    const engine = {
      protocol: 1, tick: 0, snapshotHz: 20,
      connect: () => ({}), disconnect: () => {}, receive: () => ({ ok: true }), step: () => {}, snapshotDue: () => false,
      outbox: () => [], connectedCount: () => 0, hasSeat: () => false, isConnected: () => false,
      drainCareerChanges: () => queued.splice(0),
    } satisfies Engine;
    const kept: string[] = [];
    let fail = true;
    const host = new AuthorityHost(engine, {
      tickHz: 50, capacity: 8, timeoutMs: 5000,
      onCareerChange: (c) => {
        if (fail) { fail = false; throw new Error("database is locked"); }
        kept.push(c.key);
      },
    });
    host.tickOnce();
    expect(kept).toEqual([]);
    expect(host.stats.careerFailures).toBe(1);
    host.tickOnce();
    expect(kept).toEqual(["a1", "a2"]);
    expect(host.stats.careerChanges).toBe(2);
  });
});

interface Rig { base: string; ws: string; host: AuthorityHost; server: Server; persistence: Persistence; engine: Engine }
const running: Rig[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  for (const r of running.splice(0)) {
    r.host.stop();
    await new Promise<void>((resolve) => r.server.close(() => resolve()));
    r.server.closeAllConnections();
    r.persistence.close();
  }
});

/** the server as main.ts wires it: profession changes go to the careers */
async function start(): Promise<Rig> {
  const config = testConfig();
  const persistence = await openTest(config);
  const engine = (await loadEngine(ENGINE))({ seed: 5 });
  const host = new AuthorityHost(engine, {
    tickHz: 50, capacity: 8, timeoutMs: 5000,
    onCareerChange: (c) => { persistence.careers.changeRole(Number(c.key.slice(1)), { role: c.role, vehicle: c.vehicle }); },
  });
  const net: NetConfig = {
    host: "127.0.0.1", port: 0, origins: [ORIGIN], enginePath: ENGINE, staticDir: null, worldSeed: 5,
    admissionCapacity: 8, tickHz: 50, snapshotHz: 20, connectionTimeoutSeconds: 5, trialDelayMs: 0,
  };
  const server = createGameServer({ persistence, host, net, config });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  host.start();
  const port = (server.address() as AddressInfo).port;
  const rig = { base: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/ws`, host, server, persistence, engine };
  running.push(rig);
  return rig;
}

async function register(r: Rig, name: string): Promise<{ cookie: string; id: number }> {
  const res = await fetch(r.base + "/api/register", { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ invite: INVITE, name, password: PASSWORD }) });
  expect(res.status).toBe(201);
  const id = r.persistence.store.get<{ id: number }>("SELECT id FROM accounts WHERE name = ?", name)!.id;
  return { cookie: res.headers.get("set-cookie")!.split(";")[0]!, id };
}

interface Conn { ws: WebSocket; msgs: Record<string, any>[] }
function connect(r: Rig, cookie: string): Promise<Conn> {
  const ws = new WebSocket(r.ws, { headers: { Origin: ORIGIN, Cookie: cookie } });
  sockets.push(ws);
  const msgs: Record<string, any>[] = [];
  ws.on("message", (d) => msgs.push(JSON.parse(String(d)) as Record<string, any>));
  return new Promise((resolve, reject) => { ws.on("open", () => resolve({ ws, msgs })); ws.on("error", reject); });
}

async function until<T>(f: () => T | undefined | null | false, ms = 8000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const desksIn = (m: Record<string, any>) => (m.snap ?? m).ev.filter((e: { kind: string }) => e.kind === "hqDesk").map((e: { desk: unknown }) => e.desk);

describe("over real sockets", () => {
  it("rejoins an officer whose shift the careers record in the patrol car at the HQ desk, and ends the shift there", async () => {
    const r = await start();
    const { cookie, id } = await register(r, "ada");
    // a shift kept before a restart, by an officer of some standing
    r.persistence.careers.changeRole(id, { role: "officer", vehicle: "patrol" });
    r.persistence.store.run("UPDATE officer_careers SET rank = 3, professional_reputation = 120 WHERE account_id = ?", id);
    const c = await connect(r, cookie);
    const welcome = await until(() => c.msgs.find((m) => m.t === "welcome"));
    expect(welcome.snap.me.duty).toBe("patrol");
    expect(welcome.snap.me.pstate).toBe("hq");
    const desk = desksIn(welcome).at(-1);
    expect(desk).toMatchObject({ role: "officer", duty: "patrol", rank: "Sergeant", reputation: 120, blockers: [] });
    expect(desk.fleet.map((f: { locked: string | null }) => f.locked === null)).toEqual([true, true, true, false]);
    c.ws.send(JSON.stringify({ t: "ping", c: 1 }));
    c.ws.send(JSON.stringify({ t: "in", seq: 1, tick: r.engine.tick, a: { k: "duty", on: false } }));
    await until(() => r.persistence.careers.get(id)!.role === "trucker");
    expect(r.persistence.careers.get(id)!.officer.issuedVehicle).toBeNull();
    expect(r.persistence.careers.get(id)!.trucker.parkedRig).toBeNull();
    const snap = await until(() => c.msgs.findLast((m) => m.t === "snap" && m.me.duty === null));
    expect(snap.me.duty).toBeNull();
    expect(c.msgs.some((m) => m.t === "refused")).toBe(false);
  }, 30_000);

  it("refuses a shift away from the HQ desk and keeps nothing", async () => {
    const r = await start();
    const { cookie, id } = await register(r, "bob");
    const c = await connect(r, cookie);
    await until(() => c.msgs.find((m) => m.t === "welcome"));
    c.ws.send(JSON.stringify({ t: "ping", c: 1 }));
    c.ws.send(JSON.stringify({ t: "in", seq: 1, tick: r.engine.tick, a: { k: "duty", on: true, fleet: "patrol" } }));
    const refused = await until(() => c.msgs.find((m) => m.t === "refused"));
    expect(refused).toMatchObject({ seq: 1, code: "illegal" });
    expect(refused.why).toMatch(/Police HQ desk/);
    expect(r.persistence.careers.get(id)!.role).toBe("trucker");
    expect(r.host.stats.careerChanges).toBe(0);
  }, 30_000);
});
