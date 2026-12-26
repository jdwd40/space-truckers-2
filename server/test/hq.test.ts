// Police HQ career switching on the server (#60, with #49's persistent world).
// The careers keep each profession change once and refuse contradictions. A
// change is an outcome committed with the seat that carries the duty:
// - while its write fails, the driver gets no snapshot of the change, and a
//   reconnect gets no welcome;
// - once the write lands, both arrive with the database agreeing;
// - if the process dies first, nothing of it remains.
// A restart brings the shift back as kept: the patrol car, and the truck's tank
// as it was parked. Over real sockets an officer whose shift the careers record
// rejoins on duty at the HQ desk and ends it there, and a shift cannot start
// away from HQ. Clocks are manual, as in lifecycle.test.ts.
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { CareerError } from "../src/careers.ts";
import type { Persistence } from "../src/index.ts";
import type { NetConfig } from "../src/net/config.ts";
import { loadEngine, type Engine, type EngineSeatState } from "../src/net/engine.ts";
import { createGameServer } from "../src/net/gateway.ts";
import { AuthorityHost } from "../src/net/host.ts";
import { WorldKeeper } from "../src/net/keeper.ts";
import { INVITE, PASSWORD, openTest, tempDir, testConfig } from "./helpers.ts";

const ENGINE = join(import.meta.dirname, "../../dist-sim/engine.mjs");
const ORIGIN = "http://127.0.0.1:5173";
const SEED = 5;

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
    // the keeper's form runs only inside its transaction, so the change commits with the seat (#49)
    expect(() => p.careers.changeRoleInTransaction(id, { role: "officer", vehicle: "patrol" })).toThrow(CareerError);
    p.close();
  });
});

interface World {
  persistence: Persistence;
  keeper: WorldKeeper;
  engine: Engine;
  host: AuthorityHost;
  server: Server;
  base: string;
  ws: string;
  clock: { t: number };
  /** set to make the careers refuse role writes (the database locked) */
  failRoles: boolean;
}

const running: World[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  for (const w of running.splice(0)) await shut(w);
});

/** the server as main.ts wires it, on the database in `dir`, resuming whatever it kept */
async function boot(dir: string): Promise<World> {
  const config = testConfig(dir);
  const persistence = await openTest(config);
  const w = { failRoles: false } as World;
  const careers = persistence.careers;
  const write = careers.changeRoleInTransaction.bind(careers);
  careers.changeRoleInTransaction = (id, change) => {
    if (w.failRoles) throw new Error("database is locked");
    return write(id, change);
  };
  const keeper = new WorldKeeper(persistence);
  const restore = keeper.restorePoint();
  const engine = (await loadEngine(ENGINE))({ seed: SEED, ...(restore ? { restore } : {}) });
  const clock = { t: 0 };
  const host = new AuthorityHost(engine, { tickHz: 50, capacity: 8, timeoutMs: 600_000, now: () => clock.t, keeper, onKeepError: () => {} });
  const net: NetConfig = {
    host: "127.0.0.1", port: 0, origins: [ORIGIN], enginePath: ENGINE, staticDir: null, worldSeed: SEED,
    admissionCapacity: 8, tickHz: 50, snapshotHz: 20, connectionTimeoutSeconds: 600, trialDelayMs: 0,
    gracePeriodSeconds: 120, quietIntervalSeconds: 60, checkpointIntervalSeconds: 10, wakeTargetSeconds: 5, downtimeCatchUpSeconds: 0, statusIntervalSeconds: 0,
  };
  const server = createGameServer({ persistence, host, net, config });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  Object.assign(w, { persistence, keeper, engine, host, server, base: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/ws`, clock });
  running.push(w);
  return w;
}

/** a clean stop checkpoints first; an unclean one is the process dying */
async function shut(w: World, clean = true): Promise<void> {
  if (!running.includes(w)) return;
  running.splice(running.indexOf(w), 1);
  if (clean) w.host.stop("shutdown");
  for (const ws of sockets.splice(0)) ws.terminate();
  await new Promise<void>((resolve) => w.server.close(() => resolve()));
  w.server.closeAllConnections();
  w.persistence.close();
}

function advance(w: World, ms: number, every = 20): void {
  for (let t = 0; t < ms; t += every) {
    w.clock.t += every;
    w.host.pump();
  }
}

async function post(w: World, path: string, body: unknown) {
  return fetch(w.base + path, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify(body) });
}

async function register(w: World, name: string): Promise<{ cookie: string; id: number }> {
  const res = await post(w, "/api/register", { invite: INVITE, name, password: PASSWORD });
  expect(res.status).toBe(201);
  const id = w.persistence.store.get<{ id: number }>("SELECT id FROM accounts WHERE name = ?", name)!.id;
  return { cookie: res.headers.get("set-cookie")!.split(";")[0]!, id };
}

async function signIn(w: World, name: string): Promise<string> {
  const res = await post(w, "/api/signin", { name, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

interface Conn { ws: WebSocket; msgs: Record<string, any>[] }
function connect(w: World, cookie: string): Promise<Conn> {
  const ws = new WebSocket(w.ws, { headers: { Origin: ORIGIN, Cookie: cookie } });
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
    await new Promise((r) => setTimeout(r, 5));
  }
}

const settle = () => new Promise((r) => setTimeout(r, 100));
const ofType = (c: Conn, t: string) => c.msgs.filter((m) => m.t === t);
const desksIn = (m: Record<string, any>) => (m.snap ?? m).ev.filter((e: { kind: string }) => e.kind === "hqDesk").map((e: { desk: unknown }) => e.desk);
const keptSeat = (p: Persistence, id: number) => p.world.players().find((x) => x.accountId === id)!.state as EngineSeatState;

/** ada, whose shift the careers record, joins in the patrol car at the HQ desk */
async function onDutyAtDesk(w: World): Promise<{ id: number; cookie: string; c: Conn }> {
  const { cookie, id } = await register(w, "ada");
  w.persistence.careers.changeRole(id, { role: "officer", vehicle: "patrol" });
  const c = await connect(w, cookie);
  const welcome = await until(() => ofType(c, "welcome")[0]);
  expect(welcome.snap.me.duty).toBe("patrol");
  expect(welcome.snap.me.pstate).toBe("hq");
  c.ws.send(JSON.stringify({ t: "ping", c: 1 }));
  return { id, cookie, c };
}

describe("a shift change whose role write fails", () => {
  /** ada ends her shift while the careers refuse writes, disconnects, and comes back before it is kept */
  async function backBeforeKept(dir: string) {
    const w = await boot(dir);
    const { id, cookie, c } = await onDutyAtDesk(w);
    await until(() => {
      advance(w, 20);
      return ofType(c, "snap").length > 0;
    });
    w.failRoles = true;
    c.ws.send(JSON.stringify({ t: "in", seq: 1, tick: w.engine.tick, a: { k: "duty", on: false } }));
    await until(() => {
      advance(w, 20);
      return w.host.stats.heldSnapshots > 3;
    });
    await settle();
    // nothing the database has not kept reaches the driver: no snapshot shows the shift over
    expect(ofType(c, "snap").length).toBeGreaterThan(0);
    expect(ofType(c, "snap").every((m) => m.me.duty === "patrol")).toBe(true);
    expect(w.persistence.careers.get(id)!.role).toBe("officer");
    expect(w.host.stats.keepFailures).toBeGreaterThan(0);
    c.ws.close();
    await until(() => w.host.connections === 0);
    const back = await connect(w, cookie);
    await settle();
    advance(w, 500);
    await settle();
    expect(ofType(back, "welcome")).toHaveLength(0);
    expect(ofType(back, "snap")).toHaveLength(0);
    expect(w.host.stats.heldJoins).toBe(1);
    // nor does the seat kept in the database run ahead of the careers
    expect(keptSeat(w.persistence, id).duty).toMatchObject({ vehicle: "patrol" });
    return { w, id, back };
  }

  it("welcomes the driver back once the change is kept, and not before, with the seat and the careers agreeing", async () => {
    const { w, id, back } = await backBeforeKept(tempDir());
    w.failRoles = false;
    advance(w, 40);
    const wel = await until(() => ofType(back, "welcome")[0]);
    expect(wel.snap.me.duty).toBeNull();
    const careers = w.persistence.careers.get(id)!;
    expect(careers.role).toBe("trucker");
    expect(careers.officer.issuedVehicle).toBeNull();
    expect(careers.trucker.parkedRig).toBeNull();
    expect(keptSeat(w.persistence, id).duty).toBeNull();
    expect(back.msgs.some((m) => m.t === "refused")).toBe(false);
  }, 60_000);

  it("leaves the shift as the careers kept it if the process dies first", async () => {
    const dir = tempDir();
    const { w, id } = await backBeforeKept(dir);
    await shut(w, false);
    const r = await boot(dir);
    expect(r.persistence.careers.get(id)!.role).toBe("officer");
    const c = await connect(r, await signIn(r, "ada"));
    const wel = await until(() => ofType(c, "welcome")[0]);
    expect(wel.snap.me.duty).toBe("patrol");
    expect(wel.snap.me.pstate).toBe("hq");
    expect(desksIn(wel).at(-1)).toMatchObject({ role: "officer", duty: "patrol", blockers: [] });
  }, 60_000);
});

describe("restarting mid-shift", () => {
  /** ada on duty at the desk, stopped cleanly; the kept seat's parked tank set part full, as a shift started at the desk keeps it */
  async function keptOnDuty(dir: string, truckFuel: number): Promise<number> {
    const w = await boot(dir);
    const { id } = await onDutyAtDesk(w);
    await shut(w);
    const p = await openTest(testConfig(dir));
    const ss = keptSeat(p, id);
    expect(ss.duty).toEqual({ vehicle: "patrol", truckFuel: 1 }); // the careers alone know no tank: the new seat's
    const rev = ss.rev + 1;
    p.world.savePlayer(id, rev, { ...ss, rev, duty: { vehicle: "patrol", truckFuel } }, 0);
    p.close();
    return id;
  }

  it("brings the shift back with the truck's tank as it was parked, part full, and ends it with that tank", async () => {
    const dir = tempDir();
    const id = await keptOnDuty(dir, 0.43);
    const r = await boot(dir);
    expect(r.engine.seatState(`a${id}`)!.duty).toEqual({ vehicle: "patrol", truckFuel: 0.43 });
    const c = await connect(r, await signIn(r, "ada"));
    const wel = await until(() => ofType(c, "welcome")[0]);
    expect(wel.snap.me).toMatchObject({ duty: "patrol", pstate: "hq" });
    c.ws.send(JSON.stringify({ t: "ping", c: 1 }));
    c.ws.send(JSON.stringify({ t: "in", seq: 1, tick: r.engine.tick, a: { k: "duty", on: false } }));
    const off = await until(() => {
      advance(r, 20);
      return ofType(c, "snap").find((m) => m.me.duty === null);
    });
    expect(off.me.st.fuel).toBeCloseTo(0.43, 3);
    expect(r.persistence.careers.get(id)!.role).toBe("trucker");
  }, 60_000);

  it("takes the shift from the careers when a kept seat disagrees with them", async () => {
    const dir = tempDir();
    const id = await keptOnDuty(dir, 0.43);
    // the careers say the shift is over (edited by hand, say): the truck comes back with its parked tank
    const p = await openTest(testConfig(dir));
    p.careers.changeRole(id, { role: "trucker", vehicle: null });
    const seat = new WorldKeeper(p).restorePoint()!.checkpoint.seats.find((s) => s.key === `a${id}`)!;
    expect(seat.duty).toBeNull();
    expect(seat.st["fuel"]).toBe(0.43);
    p.close();
  }, 60_000);
});

describe("over real sockets", () => {
  it("rejoins an officer of some standing whose shift the careers record at the HQ desk, and ends the shift there", async () => {
    const w = await boot(tempDir());
    const { cookie, id } = await register(w, "ada");
    w.persistence.careers.changeRole(id, { role: "officer", vehicle: "patrol" });
    w.persistence.store.run("UPDATE officer_careers SET rank = 3, professional_reputation = 120 WHERE account_id = ?", id);
    const c = await connect(w, cookie);
    const welcome = await until(() => ofType(c, "welcome")[0]);
    const desk = desksIn(welcome).at(-1);
    expect(desk).toMatchObject({ role: "officer", duty: "patrol", rank: "Sergeant", reputation: 120, blockers: [] });
    expect(desk.fleet.map((f: { locked: string | null }) => f.locked === null)).toEqual([true, true, true, false]);
    c.ws.send(JSON.stringify({ t: "ping", c: 1 }));
    c.ws.send(JSON.stringify({ t: "in", seq: 1, tick: w.engine.tick, a: { k: "duty", on: false } }));
    await until(() => {
      advance(w, 20);
      return w.persistence.careers.get(id)!.role === "trucker";
    });
    expect(w.persistence.careers.get(id)!.officer.issuedVehicle).toBeNull();
    const snap = await until(() => {
      advance(w, 20);
      return ofType(c, "snap").findLast((m) => m.me.duty === null);
    });
    expect(snap.me.duty).toBeNull();
    expect(c.msgs.some((m) => m.t === "refused")).toBe(false);
  }, 30_000);

  it("refuses a shift away from the HQ desk and keeps nothing", async () => {
    const w = await boot(tempDir());
    const { cookie, id } = await register(w, "bob");
    const c = await connect(w, cookie);
    await until(() => ofType(c, "welcome")[0]);
    c.ws.send(JSON.stringify({ t: "ping", c: 1 }));
    c.ws.send(JSON.stringify({ t: "in", seq: 1, tick: w.engine.tick, a: { k: "duty", on: true, fleet: "patrol" } }));
    const refused = await until(() => {
      advance(w, 20);
      return ofType(c, "refused")[0];
    });
    expect(refused).toMatchObject({ seq: 1, code: "illegal" });
    expect(refused.why).toMatch(/Police HQ desk/);
    expect(w.persistence.careers.get(id)!.role).toBe("trucker");
    expect(keptSeat(w.persistence, id).duty ?? null).toBeNull();
  }, 30_000);
});
