// The recovery rehearsal (#74): the real server in a throwaway folder, the
// operator's own backup and restore commands, and the process killed outright
// around a delivery and around an open stop. After every step the clock, the
// careers, the ledger and the colonies' stocks are checked against each
// other. Prints what it did and found; exits with 1 if anything is wrong.
//
//   npm run -s server:rehearse -- [--out log.md]
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { loadConfig } from "../src/config.ts";
import { LOGIN_COOKIE, openPersistence, type Persistence } from "../src/index.ts";
import { loadEngine, type EngineCheckpoint } from "../src/net/engine.ts";
import { WorldKeeper } from "../src/net/keeper.ts";
import type { HostHealth } from "../src/net/host.ts";
import { Store } from "../src/storage/sqlite.ts";

const ROOT = join(import.meta.dirname, "../.."), PORT = 18788, ORIGIN = `http://127.0.0.1:${PORT}`, INVITE = "rehearsal-invite-code-0000", SEED = 5;
const i = process.argv.indexOf("--out"), OUT = i > 0 ? process.argv[i + 1]! : "";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
interface Driver { receive(msg: object, bytes: number): void; frame(): void }
interface WorldAudit { errors: string[]; worldMs: number; held: number; openContracts: number; openStops: number }
const { loadDriver, auditWorld } = (await import(join(ROOT, "dist-sim/loaddriver.mjs"))) as {
  loadDriver(welcome: object, send: (msg: object) => void): Driver;
  auditWorld(seed: number, restore: object): WorldAudit;
};

const root = mkdtempSync(join(tmpdir(), "st2-rehearse-"));
const log: string[] = [];
let wrong = 0;
const say = (line: string) => { log.push(line); console.log(line); };
const check = (what: string, ok: boolean, found: unknown) => { if (!ok) wrong++; say(`- ${ok ? "ok" : "**WRONG**"}: ${what} (${(typeof found === "string" ? found : JSON.stringify(found)).replaceAll(`${root}/`, "")})`); };

const envFor = (db: string) => ({
  PATH: process.env.PATH, ST_DB_PATH: db, ST_INVITE_CODE: INVITE, ST_ORIGINS: ORIGIN, ST_PORT: String(PORT), ST_WORLD_SEED: String(SEED), ST_START_STATION: "jove", ST_ENGINE: join(ROOT, "dist-sim/engine.mjs"), ST_STATUS_INTERVAL_SECONDS: "0",
});

let server: ChildProcess | null = null;
const health = async () => (await (await fetch(`${ORIGIN}/healthz`)).json()) as HostHealth;
async function start(db: string): Promise<HostHealth> {
  server = spawn(process.execPath, [join(ROOT, "server/src/net/main.ts")], { env: envFor(db), stdio: ["ignore", "ignore", "inherit"] });
  for (let n = 0; ; n++) {
    try { return await health(); } catch (err) { if (n > 300) throw err; await sleep(100); }
  }
}
async function stop(signal: "SIGTERM" | "SIGKILL"): Promise<void> {
  const s = server!;
  server = null;
  await new Promise<void>((resolve) => { s.once("exit", () => resolve()); s.kill(signal); });
}
/** the operator's command, as they would run it */
function ops(db: string, ...args: string[]): { ok: boolean; out: Record<string, unknown>; err: string } {
  const r = spawnSync(process.execPath, [join(ROOT, "server/src/ops.ts"), ...args], { env: envFor(db), encoding: "utf8" });
  return { ok: r.status === 0, out: r.status === 0 ? (JSON.parse(r.stdout) as Record<string, unknown>) : {}, err: r.stderr.trim() };
}

/** a driver's connection: `play` drives, otherwise it only watches and sends what it is told to */
async function join1(token: string, play: boolean) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { Origin: ORIGIN, Cookie: `${LOGIN_COOKIE}=${token}` } });
  let driver: Driver | null = null, seq = 0, tick = 0;
  const me = await new Promise<{ station: string | null; st: { money: number } }>((resolve, reject) => {
    ws.on("error", reject);
    ws.on("message", (data) => {
      const text = String(data), msg = JSON.parse(text) as { t: string; tick?: number; snap?: { me: { station: string | null; st: { money: number } } } };
      if (msg.tick) tick = msg.tick;
      if (msg.t !== "welcome") { driver?.receive(msg, text.length); return; }
      const send = (m: object) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m)); };
      if (play) driver = loadDriver(msg, send); else send({ t: "ping", c: 0 });
      resolve(msg.snap!.me);
    });
  });
  const frames = setInterval(() => driver?.frame(), 16);
  ws.on("close", () => clearInterval(frames));
  return { me, act: (a: object) => ws.send(JSON.stringify({ t: "in", seq: ++seq, tick, a })) };
}

/** reads the database beside the running server */
function read<T>(db: string, f: (s: Store) => T): T {
  const s = new Store(db, { readOnly: true });
  try { return f(s); } finally { s.close(); }
}
const one = <T>(db: string, sql: string, ...p: (string | number)[]) => read(db, (s) => s.get<T>(sql, ...p));
async function until<T>(what: string, f: () => T | undefined | false | null, seconds: number): Promise<T> {
  for (const t0 = performance.now(); ;) {
    const v = f();
    if (v) return v;
    if (performance.now() - t0 > seconds * 1000) throw new Error(`timed out waiting for ${what}`);
    await sleep(15);
  }
}

/** the whole of a database that no server has open: file, references and ledger, then the world it would resume against its books */
async function audit(db: string): Promise<WorldAudit> {
  const copy = join(root, "audit.db");
  for (const x of ["", "-wal", "-shm"]) rmSync(copy + x, { force: true });
  for (const x of ["", "-wal"]) try { copyFileSync(db + x, copy + x); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
  const p = await openPersistence(loadConfig(envFor(copy))); // checks the file, the references and the ledger, or throws
  try {
    const restore = new WorldKeeper(p).restorePoint()!;
    const w = auditWorld(SEED, restore);
    check("file, references and ledger pass, and the stocks are what the contracts explain", w.errors.length === 0, w.errors.length ? w.errors.join("; ") : `clock ${(w.worldMs / 1000).toFixed(1)} s, ${w.held} units held, ${w.openContracts} open contracts, ${w.openStops} open stops`);
    return w;
  } finally {
    p.close();
  }
}
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const account = async (p: Persistence, name: string) => { const s = await p.accounts.register({ invite: INVITE, name, password: "rehearsal password" }); return { id: s.accountId, token: s.token }; };
const funds = (db: string, id: number) => one<{ funds: number }>(db, "SELECT funds FROM trucker_careers WHERE account_id = ?", id)!.funds;
const paidFor = (db: string, contract: string) => one<{ n: number; sum: number }>(db, "SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS sum FROM ledger_entries WHERE event_id = ?", `contract:${contract}:delivered`)!;

async function delivery() {
  say("\n## A delivery\n");
  const db = join(root, "delivery.db"), p = await openPersistence(loadConfig(envFor(db))), bob = await account(p, "bob");
  p.close();
  await start(db);
  await join1(bob.token, true);
  /** the contract's end: a queue on the road can hold a load past its deadline, which is no fault of the server's */
  const end = (id: string) => until("the end of the trip", () => { const s = one<{ status: string }>(db, "SELECT status FROM contracts WHERE id = ?", id)!.status; return s !== "accepted" && s; }, 1200);
  const next = () => until("a contract", () => one<{ id: string; pay: number; destination: string }>(db, "SELECT id, quoted_pay AS pay, destination_station AS destination FROM contracts WHERE account_id = ? AND status = 'accepted'", bob.id), 600);
  let c = await next(), before = funds(db, bob.id);
  await sleep(15_000);
  let b = ops(db, "backup", join(root, "backups"));
  check("a backup of the running server, with the load on the road", b.ok && b.out.openContracts === 1, b.ok ? b.out : b.err);
  const beside = ops(db, "restore", String(b.out.file));
  check("a restore beside the running server is refused", !beside.ok && /still in use/.test(beside.err), beside.err);

  while ((await end(c.id)) !== "delivered") {
    say(`- the load to ${c.destination} was held up past its deadline and written off (pay: ${JSON.stringify(paidFor(db, c.id))}); going on with the next one`);
    c = await next(); before = funds(db, bob.id);
    await sleep(15_000);
    b = ops(db, "backup", join(root, "backups"));
    check("a new backup with that load on the road", b.ok && b.out.openContracts === 1, b.ok ? b.out : b.err);
  }
  const at = await health();
  await stop("SIGKILL");
  say(`- killed the server the moment the delivery to ${c.destination} was committed, clock ${seconds(at.worldMs)}`);
  const w1 = await audit(db);
  check("the clock went back by no more than one checkpoint", at.worldMs - w1.worldMs <= 10_500, seconds(at.worldMs - w1.worldMs));
  check("paid once", paidFor(db, c.id).n === 1 && funds(db, bob.id) === before + paidFor(db, c.id).sum, { entry: paidFor(db, c.id), before, after: funds(db, bob.id) });
  await start(db);
  const back = await join1(bob.token, false);
  check("the driver reconnects docked at the destination with the pay", back.me.station === c.destination && back.me.st.money === funds(db, bob.id), { station: back.me.station, money: back.me.st.money });
  await sleep(12_000);
  await stop("SIGTERM");
  await audit(db);
  check("still paid once after a restart and a clean stop", paidFor(db, c.id).n === 1, paidFor(db, c.id));

  const r = ops(db, "restore", String(b.out.file));
  check("the backup is restored with the server stopped, and the replaced database kept", r.ok && r.out.worldMs === b.out.worldMs && r.out.openContracts === 1 && !!r.out.replacedDatabaseCopy, r.ok ? r.out : r.err);
  await audit(db);
  check("the delivery and its pay are gone with it", paidFor(db, c.id).n === 0 && funds(db, bob.id) === before, { after: funds(db, bob.id) });
  const h = await start(db);
  check("the clock resumes from the backup", Math.abs(h.worldMs - Number(b.out.worldMs)) < 10_500, seconds(h.worldMs));
  await join1(bob.token, true);
  const again = await end(c.id);
  await stop("SIGTERM");
  await audit(db);
  if (again === "delivered") check("the driver carried on with the same load and was paid for it once", paidFor(db, c.id).n === 1 && funds(db, bob.id) === before + paidFor(db, c.id).sum, { entry: paidFor(db, c.id), after: funds(db, bob.id) });
  else check("the driver carried on with the same load, was held up past its deadline this time, and was paid nothing", paidFor(db, c.id).n === 0, { status: again, entry: paidFor(db, c.id) });
}

/** a kept world with officer ada parked behind bob, stopped with an illegal load that a check has found */
async function stageStop(db: string) {
  const p = await openPersistence(loadConfig(envFor(db))), ada = await account(p, "ada"), bob = await account(p, "bob"), a = `a${ada.id}`, b = `a${bob.id}`;
  p.settlement.settle({ eventId: "rehearsal:start", worldTimeMs: 0, entries: [
    { accountId: bob.id, career: "trucker", balance: "underworld_reputation", amount: 20, reason: "rehearsal" },
    { accountId: bob.id, career: "trucker", balance: "funds", amount: 5000, reason: "rehearsal" },
  ] });
  p.careers.changeRole(ada.id, { role: "officer", vehicle: "patrol" });
  const keeper = new WorldKeeper(p), create = await loadEngine(join(ROOT, "dist-sim/engine.mjs")), e = create({ seed: SEED });
  const w = e.connect(b, { name: "bob", station: "harbor", money: p.careers.get(bob.id)!.trucker.funds, underworld: 20 }) as { snap: { ev: { kind: string; illegal?: { id: string; locked?: boolean; illegal: { source: string } }[] }[] } };
  e.connect(a, { name: "ada", duty: "patrol", officer: { rank: 0, reputation: 0 } });
  const job = w.snap.ev.find((x) => x.kind === "board")!.illegal!.find((j) => !j.locked && j.illegal.source === "market")!;
  e.receive(b, JSON.stringify({ t: "in", seq: 1, tick: e.tick, a: { k: "accept", job: job.id, illegal: true } }));
  e.step();
  keeper.commit(e, e.drainOutcomes());
  const cp = JSON.parse(JSON.stringify(e.checkpoint())) as EngineCheckpoint, seats = cp.seats as unknown as { key: string; place: { s: number; lane: number } }[];
  const bs = seats.find((s) => s.key === b)!, as = seats.find((s) => s.key === a)!, at = cp.tick * 20;
  bs.place = { ...bs.place, s: 1500 };
  Object.assign(as, { pstate: "drive", station: null, place: { ...bs.place, s: 1450, lane: bs.place.lane + 1 } });
  const done = (what: string, code: string) => ({ check: what, code, text: code, by: a, name: "ada", vehicle: "patrol", startedMs: at, endedMs: at });
  Object.assign((cp as unknown as { systems: Record<string, unknown> }).systems, {
    stops: { v: 1, next: 2, closed: [], open: [{
      id: 1, officer: a, target: { kind: "driver", key: b }, dir: "nearest", place: null, state: "stopped", why: "", orderedMs: at, decidedMs: at, stoppedMs: at, endedMs: null,
      leftMs: 0, waiting: false, heldMs: 30_000, absentMs: 0, chance: false, paceV: 60, led: null, restS: 1500, plate: null, evidence: { lookups: [], sightings: [] },
    }] },
    inspect: { v: 1, readings: [], list: [{ stop: 1, spent: {}, running: null, done: [done("papers", "in-order"), done("cargo", "other")], registration: null, declared: null, stopsBefore: 0, handingOver: false, awayMs: 0, officers: [a] }] },
  });
  const r = create({ seed: SEED, restore: { checkpoint: cp, minTick: 0 } });
  r.connect(a, { name: "ada" }); r.connect(b, { name: "bob" });
  keeper.checkpoint(r, { kind: "active", fromMs: 0, toMs: r.worldMs() });
  p.close();
  return { ada, bob, contract: job.id };
}

async function openStop() {
  say("\n## An open stop\n");
  const db = join(root, "stop.db"), { ada, bob, contract } = await stageStop(db);
  const captures = () => one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM incidents WHERE kind = 'capture'")!.n;
  const status = () => one<{ status: string }>(db, "SELECT status FROM contracts WHERE id = ?", contract)!.status;
  const officer = () => one<{ funds: number; reputation: number }>(db, "SELECT funds, professional_reputation AS reputation FROM officer_careers WHERE account_id = ?", ada.id)!;
  const both = async () => { await join1(bob.token, false); return join1(ada.token, false); };
  const before = { bob: funds(db, bob.id), ada: officer() };
  await start(db);
  await both();
  await sleep(12_000);
  const b = ops(db, "backup", join(root, "stop-backups"));
  check("a backup with the stop open", b.ok, b.ok ? b.out : b.err);
  await stop("SIGKILL");
  say("- killed the server with the stop open and the illegal load found");
  const w1 = await audit(db);
  check("the stop is still open, nobody is fined and the load is still under contract", w1.openStops === 1 && funds(db, bob.id) === before.bob && status() === "accepted" && captures() === 0, { status: status(), captures: captures() });

  const arrested = async (when: string) => {
    (await both()).act({ k: "arrest" });
    await until("the arrest", () => captures() === 1, 20);
    const fine = before.bob - funds(db, bob.id), now = officer();
    check(`${when}: the officer arrests, and the contract, fine and bonus settle together`, status() === "failed" && fine > 0 && now.reputation === before.ada.reputation + 3 && now.funds >= before.ada.funds + 300, { status: status(), fine, officer: now, captures: captures() });
    return { fine, officer: now };
  };
  await start(db);
  const first = await arrested("after the restart both reconnect");
  await stop("SIGKILL");
  say("- killed the server straight after the arrest");
  const w2 = await audit(db);
  check("the stop does not come back", w2.openStops === 0, `${w2.openStops} open stops`);
  await start(db);
  (await both()).act({ k: "arrest" });
  await sleep(12_000);
  check("arresting again after the restart changes nothing", captures() === 1 && before.bob - funds(db, bob.id) === first.fine && officer().reputation === first.officer.reputation, { captures: captures(), officer: officer() });
  await stop("SIGTERM");
  await audit(db);

  const r = ops(db, "restore", String(b.out.file));
  check("the backup is restored", r.ok && r.out.worldMs === b.out.worldMs, r.ok ? r.out : r.err);
  const w3 = await audit(db);
  check("the stop is open again and the arrest is gone from every book", w3.openStops === 1 && captures() === 0 && funds(db, bob.id) === before.bob && officer().reputation === before.ada.reputation, { captures: captures(), officer: officer() });
  await start(db);
  const second = await arrested("after the restore both reconnect");
  check("the same fine as the first time", second.fine === first.fine, second.fine);
  await stop("SIGTERM");
  await audit(db);
}

const from = Date.now();
say(`Recovery rehearsal, ${new Date().toISOString().slice(0, 10)}, Node ${process.version}, world seed ${SEED}, in a throwaway folder.`);
for (const part of process.argv.includes("--stop-only") ? [openStop] : [delivery, openStop]) {
  try {
    await part();
  } catch (err) {
    wrong++;
    say(`- **STOPPED**: ${(err as Error).message}`);
    if (server) await stop("SIGKILL");
  }
}
rmSync(root, { recursive: true, force: true });
say(`\n${wrong ? `**${wrong} checks failed**` : "Every check passed"}, in ${Math.round((Date.now() - from) / 1000)} s.`);
if (OUT) writeFileSync(OUT, `${log.join("\n")}\n`);
process.exit(wrong ? 1 : 0);
