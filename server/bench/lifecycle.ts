// Measures the persistent world's cost (#49, ADR 0002 measures): CPU and
// memory with drivers on the road and with the world quiet, the time to wake
// for a first join, a quiet step and a checkpoint. Real time, the real host
// and engine bundle, a temporary database; WebSockets are stood in for so the
// numbers are the world's, not the network's.
//
//   npm run -s server:engine && node server/bench/lifecycle.ts [--active 20] [--quiet 20] [--drivers 2,8] [--out file.json]
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { openPersistence } from "../src/index.ts";
import { loadEngine, type Engine } from "../src/net/engine.ts";
import { AuthorityHost } from "../src/net/host.ts";
import { WorldKeeper } from "../src/net/keeper.ts";

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : fallback;
};
const ACTIVE_S = Number(arg("active", "20"));
const QUIET_S = Number(arg("quiet", "20"));
const DRIVERS = arg("drivers", "2,8").split(",").map(Number);
const OUT = arg("out", "");

const ENGINE = join(import.meta.dirname, "../../dist-sim/engine.mjs");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mb = (n: number) => Math.round((n / 1048576) * 10) / 10;

/** a stand-in socket: counts what it is sent and never backs up */
function fakeSocket() {
  const handlers: Record<string, (...a: unknown[]) => void> = {};
  const ws = {
    OPEN: 1, readyState: 1, bufferedAmount: 0, sent: 0, bytes: 0, welcome: "",
    on(ev: string, fn: (...a: unknown[]) => void) { handlers[ev] = fn; return ws; },
    send(raw: string) { ws.sent++; ws.bytes += raw.length; if (!ws.welcome) ws.welcome = raw; },
    close() { ws.readyState = 3; handlers.close?.(); },
    terminate() { ws.close(); },
    ping() { handlers.pong?.(); },
    say(msg: object) { handlers.message?.(Buffer.from(JSON.stringify(msg)), false); },
  };
  return ws;
}

/** CPU (share of one core) and memory over `ms` of real time while the host's own timer runs */
async function measure(ms: number) {
  global.gc?.();
  const c0 = process.cpuUsage(), t0 = performance.now();
  await sleep(ms);
  const c = process.cpuUsage(c0), wall = performance.now() - t0;
  const m = process.memoryUsage();
  return { cpuPct: Math.round(((c.user + c.system) / 1000 / wall) * 1000) / 10, rssMb: mb(m.rss), heapMb: mb(m.heapUsed) };
}

async function run(drivers: number) {
  const dir = mkdtempSync(join(tmpdir(), "st2-bench-"));
  const config = loadConfig({ ST_DB_PATH: join(dir, "world.db"), ST_INVITE_CODE: "bench-invite-code-0000" });
  const p = await openPersistence(config);
  for (let i = 1; i <= drivers; i++) {
    p.store.run("INSERT INTO accounts (id, name, name_key, password_hash, created_at) VALUES (?, ?, ?, 'x', 0)", i, `d${i}`, `d${i}`);
    p.store.run("INSERT INTO trucker_careers (account_id, station) VALUES (?, 'terra')", i);
    p.store.run("INSERT INTO officer_careers (account_id) VALUES (?)", i);
  }
  const keeper = new WorldKeeper(p);
  const engine: Engine = (await loadEngine(ENGINE))({ seed: 11, graceSeconds: 0 });
  const quietIntervalMs = 60_000;
  const host = new AuthorityHost(engine, { tickHz: 50, capacity: 64, timeoutMs: 600_000, keeper, quietIntervalMs, checkpointIntervalMs: 10_000 });
  host.start();

  // drivers on the road: each takes a job and drives at the limit through its own controls
  const socks = [];
  for (let i = 1; i <= drivers; i++) {
    const ws = fakeSocket();
    host.admit(ws as never, `a${i}`, `t${i}`, { name: `d${i}`, station: ["terra", "harbor", "glacier", "vesta"][i % 4] });
    socks.push(ws);
  }
  // each accepts the first open job on the board its welcome carried, then drives at speed 4
  for (const ws of socks) {
    const w = JSON.parse(ws.welcome) as { snap: { ev: { kind: string; jobs?: { id: string; locked?: boolean }[] }[] } };
    const job = w.snap.ev.find((e) => e.kind === "board")!.jobs!.find((j) => !j.locked)!;
    ws.say({ t: "ping", c: 0 });
    ws.say({ t: "in", seq: 1, tick: engine.tick, a: { k: "accept", job: job.id } });
  }
  await sleep(500);
  for (const ws of socks) ws.say({ t: "in", seq: 2, tick: engine.tick, a: { k: "speed", n: 4 } });
  await sleep(2000);
  const onRoad = socks.filter((_, i) => engine.seatState(`a${i + 1}`)!.st["mode"] === "drive").length;
  const ticks0 = host.stats.ticks;
  const active = await measure(ACTIVE_S * 1000);
  const ticksPerS = Math.round(((host.stats.ticks - ticks0) / ACTIVE_S) * 10) / 10;

  // everybody leaves for good (no grace): the world goes quiet and the host's timer drops to once a second
  // (a rig in a crash or breakdown is cleared at full rate first)
  for (const ws of socks) ws.close();
  const left = performance.now();
  while (host.stats.mode !== "quiet" && performance.now() - left < 300_000) await sleep(100);
  const toQuietS = Math.round((performance.now() - left) / 100) / 10;
  const quiet = await measure(QUIET_S * 1000);

  // a quiet step and its checkpoint, timed on their own
  const qs: number[] = [], cps: number[] = [];
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    engine.quietStep(quietIntervalMs);
    qs.push(performance.now() - t0);
    const t1 = performance.now();
    keeper.checkpoint(engine, { kind: "quiet", fromMs: engine.worldMs() - quietIntervalMs, toMs: engine.worldMs() });
    cps.push(performance.now() - t1);
  }

  // the first join after the quiet period: from admission to the welcome being sent, and the traffic redraw within it
  const ws = fakeSocket();
  host.admit(ws as never, "a1", "t1", { name: "d1" });
  const wakeMs = host.stats.lastWakeMs;
  host.stop();
  const redraw: number[] = [];
  for (let i = 0; i < 3; i++) {
    engine.disconnect("a1", true);
    engine.quietStep(quietIntervalMs);
    const t0 = performance.now();
    engine.wake();
    redraw.push(performance.now() - t0);
    engine.connect("a1", { name: "d1" });
  }
  p.close();
  rmSync(dir, { recursive: true, force: true });
  const avg = (xs: number[]) => Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100;
  return {
    drivers,
    onRoad,
    active: { ...active, ticksPerS, checkpoints: host.stats.checkpoints },
    quiet,
    quietStepMs: avg(qs),
    checkpointMs: avg(cps),
    maxCheckpointMs: Math.round(Math.max(...cps) * 100) / 100,
    wakeMs: Math.round(wakeMs * 10) / 10,
    trafficRedrawMs: avg(redraw),
    toQuietS,
    mode: host.stats.mode,
  };
}

const results = [];
for (const n of DRIVERS) results.push(await run(n));
console.log(`persistent world (#49): ${ACTIVE_S} s active, ${QUIET_S} s quiet per row; Node ${process.version}`);
console.log(`load average ${(await import("node:os")).loadavg().map((x) => x.toFixed(1)).join(" ")}`);
console.log("drivers  on road  active CPU %  active RSS MB  ticks/s  to quiet s  quiet CPU %  quiet RSS MB  quiet step ms  checkpoint ms  wake ms  redraw ms");
for (const r of results) {
  console.log(
    [r.drivers, r.onRoad, r.active.cpuPct, r.active.rssMb, r.active.ticksPerS, r.toQuietS, r.quiet.cpuPct, r.quiet.rssMb, r.quietStepMs, r.checkpointMs, r.wakeMs, r.trafficRedrawMs]
      .map((v, i) => String(v).padStart(i ? 13 : 7))
      .join(""),
  );
}
if (OUT) writeFileSync(OUT, JSON.stringify({ activeSeconds: ACTIVE_S, quietSeconds: QUIET_S, node: process.version, results }, null, 2));
