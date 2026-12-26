// Load runs (#74): the real server in its own process with a throwaway
// database, and scripted drivers over real compressed WebSockets from this
// one. For each scenario it reports the server's CPU, memory and tick times,
// what each client is sent, how evenly snapshots arrive, and with --quiet the
// cost of an empty world and the time to wake it.
//
//   npm run -s server:load -- [--runs 2c,2s,8c,8s] [--warm 60] [--seconds 180] [--quiet 120] [--age 0] [--out file.json]
//
// 8c is eight drivers clustered (one station, one destination), 8s eight
// spread over the map. --age <minutes> lets the world run quiet that long
// first: a new one has hardly any AI freight on the road. Run it on a quiet machine: it reports how much of the
// machine other programs used meanwhile, and the drivers use some themselves.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { loadConfig } from "../src/config.ts";
import { LOGIN_COOKIE, openPersistence } from "../src/index.ts";
import { loadEngine } from "../src/net/engine.ts";
import type { HostHealth } from "../src/net/host.ts";
import { WorldKeeper } from "../src/net/keeper.ts";

interface Driver { receive(msg: object, bytes: number): void; frame(): void; readonly driving: boolean; readonly closed: unknown; readonly stats: Record<string, number> }
type LoadDriver = (welcome: object, send: (msg: object) => void, toward?: string) => Driver;
type Health = HostHealth & { rssBytes: number; cpuMs: number };

const ROOT = join(import.meta.dirname, "../..");
const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : fallback;
};
const RUNS = arg("runs", "2c,2s,8c,8s").split(","), WARM_S = Number(arg("warm", "60")), SECONDS = Number(arg("seconds", "180")), QUIET_S = Number(arg("quiet", "0")), AGE_MIN = Number(arg("age", "0")), OUT = arg("out", ""), PORT = Number(arg("port", "18787"));
// the server gives tick times by the minute: a shorter run would have none to report
if (!(SECONDS >= 60) || SECONDS % 60) throw new Error("--seconds must be whole minutes, at least 60");
const SPREAD = ["terra", "glacier", "harbor", "vesta", "kestrel", "aurum", "jove", "ember"];
const SEED = 11, INVITE = "load-run-invite-code-0000", ORIGIN = `http://127.0.0.1:${PORT}`;
const { loadDriver } = (await import(join(ROOT, "dist-sim/loaddriver.mjs"))) as { loadDriver: LoadDriver };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const r1 = (x: number) => Math.round(x * 10) / 10;
const at = (xs: number[], q: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? r1(s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]!) : 0; };

/** busy CPU milliseconds: of the whole machine, and of one process */
const TICK = 10; // ms per clock tick (100 Hz)
const machineMs = () => { const f = readFileSync("/proc/stat", "utf8").split("\n")[0]!.trim().split(/\s+/).slice(1).map(Number); return (f[0]! + f[1]! + f[2]! + f[5]! + f[6]!) * TICK; };
const processMs = (pid: number) => { const f = readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /, "").split(" "); return (Number(f[11]) + Number(f[12])) * TICK; };

/** the AI hauliers on the road with a load, in the world as it was last kept */
async function aiLoads(db: string) {
  const p = await openPersistence(loadConfig({ ST_DB_PATH: db, ST_INVITE_CODE: INVITE }));
  try {
    const kept = new WorldKeeper(p).restorePoint()?.checkpoint as unknown as { systems?: { hauliers?: { fleet: { phase: string; contractId: string | null }[] } } } | undefined;
    return kept?.systems?.hauliers?.fleet.filter((h) => h.phase === "road" && h.contractId).length ?? 0;
  } finally { p.close(); }
}

async function run(name: string) {
  const drivers = Number.parseInt(name, 10), clustered = name.endsWith("c");
  const dir = mkdtempSync(join(tmpdir(), "st2-load-")), db = join(dir, "world.db");
  const p = await openPersistence(loadConfig({ ST_DB_PATH: db, ST_INVITE_CODE: INVITE }));
  const tokens: string[] = [];
  for (let i = 0; i < drivers; i++) {
    const s = await p.accounts.register({ invite: INVITE, name: `driver${i}`, password: "load run password" });
    p.store.run("UPDATE trucker_careers SET station = ? WHERE account_id = ?", clustered ? "terra" : SPREAD[i % 8]!, s.accountId);
    tokens.push(s.token);
  }
  if (AGE_MIN > 0) {
    const e = (await loadEngine(join(ROOT, "dist-sim/engine.mjs")))({ seed: SEED });
    for (let m = 0; m < AGE_MIN; m++) e.quietStep(60_000);
    new WorldKeeper(p).checkpoint(e, { kind: "quiet", fromMs: 0, toMs: e.worldMs() });
  }
  p.close();
  const aiBefore = await aiLoads(db);
  const server = spawn(process.execPath, [join(ROOT, "server/src/net/main.ts")], {
    env: {
      PATH: process.env.PATH, ST_DB_PATH: db, ST_INVITE_CODE: INVITE, ST_ORIGINS: ORIGIN, ST_PORT: String(PORT), ST_WORLD_SEED: String(SEED), ST_ENGINE: join(ROOT, "dist-sim/engine.mjs"),
      ST_ADMISSION_CAPACITY: String(Math.max(8, drivers)), ST_GRACE_PERIOD_SECONDS: "2", ST_STATUS_INTERVAL_SECONDS: "0",
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const health = async () => (await (await fetch(`${ORIGIN}/healthz`)).json()) as Health;
  for (let i = 0; ; i++) {
    try { await health(); break; } catch (err) { if (i > 300) throw err; await sleep(100); }
  }

  interface Conn { ws: WebSocket; driver: Driver | null; gaps: number[]; lastSnap: number; rtt: number[]; vehs: number[]; wire: () => number; raw: number }
  const join1 = (token: string, drive = true) => new Promise<{ conn: Conn; ms: number }>((resolve, reject) => {
    const t0 = performance.now();
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { Origin: ORIGIN, Cookie: `${LOGIN_COOKIE}=${token}` } });
    const conn: Conn = { ws, driver: null, gaps: [], lastSnap: 0, rtt: [], vehs: [], raw: 0, wire: () => (ws as unknown as { _socket: { bytesRead: number } })._socket.bytesRead };
    ws.on("error", reject);
    ws.on("message", (data) => {
      const text = String(data), msg = JSON.parse(text) as { t: string; c?: number; vehs?: unknown[] };
      conn.raw += text.length;
      const now = performance.now();
      if (msg.t === "welcome") {
        if (drive) conn.driver = loadDriver(msg, (m) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m)); }, clustered ? "vesta" : undefined);
        resolve({ conn, ms: performance.now() - t0 });
      } else {
        if (msg.t === "snap") {
          if (conn.lastSnap) conn.gaps.push(now - conn.lastSnap);
          conn.lastSnap = now; conn.vehs.push(msg.vehs!.length);
        }
        conn.driver?.receive(msg, text.length);
      }
    });
  });
  const conns: Conn[] = [];
  for (const t of tokens) conns.push((await join1(t)).conn);
  const frames = setInterval(() => { for (const c of conns) c.driver?.frame(); }, 16);
  // the network's own round trip under load: WebSocket pings, answered by the server's socket between its ticks
  const pings = setInterval(() => { for (const c of conns) { const t0 = performance.now(); c.ws.once("pong", () => c.rtt.push(performance.now() - t0)); c.ws.ping(); } }, 1000);
  await sleep(WARM_S * 1000);

  for (const c of conns) { c.gaps = []; c.rtt = []; c.vehs = []; }
  const h0 = await health(), t0 = performance.now(), pid = server.pid!, m0 = machineMs(), s0 = processMs(pid), l0 = processMs(process.pid), wire0 = conns.map((c) => c.wire()), raw0 = conns.map((c) => c.raw);
  const minutes: Health["tick"][] = [], rss: number[] = [];
  let onRoad = 0;
  for (let s = 5; s <= SECONDS; s += 5) {
    await sleep(Math.max(0, t0 + s * 1000 - performance.now()));
    const h = await health();
    rss.push(h.rssBytes / 1048576); onRoad += conns.filter((c) => c.driver!.driving).length;
    if (s % 60 === 0) minutes.push(h.tick);
  }
  const h1 = await health(), wall = performance.now() - t0, serverMs = processMs(pid) - s0, loaderMs = processMs(process.pid) - l0;
  const wire = conns.map((c, i) => (c.wire() - wire0[i]!) / wall), raw = conns.map((c, i) => (c.raw - raw0[i]!) / wall); // bytes per ms: kB/s
  const mean = (xs: number[]) => r1(xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length));
  const gaps = conns.flatMap((c) => c.gaps), rtt = conns.flatMap((c) => c.rtt);
  const result: Record<string, unknown> = {
    run: name, drivers, onRoadMean: r1(onRoad / (SECONDS / 5)), seconds: Math.round(wall / 1000),
    cpuPct: r1((serverMs / wall) * 100), rssMb: r1(Math.max(...rss)),
    ticksPerS: r1((h1.ticks - h0.ticks) / (wall / 1000)), tickP50: Math.max(...minutes.map((m) => m.p50)), tickP95: Math.max(...minutes.map((m) => m.p95)), tickP99: Math.max(...minutes.map((m) => m.p99)),
    tickMax: Math.max(...minutes.map((m) => m.max)), overrunsPerMin: mean(minutes.map((m) => m.overruns)), lateTicks: h1.lateTicks - h0.lateTicks, dropped: h1.droppedSnapshots - h0.droppedSnapshots,
    wireKBps: mean(wire), wireMaxKBps: r1(Math.max(...wire)), rawKBps: mean(raw), ships: mean(conns.flatMap((c) => c.vehs)),
    gapP50: at(gaps, 0.5), gapP95: at(gaps, 0.95), gapP99: at(gaps, 0.99), gapMax: at(gaps, 1), rttP50: at(rtt, 0.5), rttP99: at(rtt, 0.99),
    hardCorrections: conns.reduce((n, c) => n + c.driver!.stats.hard!, 0), refused: conns.reduce((n, c) => n + c.driver!.stats.refused!, 0), closed: conns.filter((c) => c.ws.readyState !== c.ws.OPEN).length,
    loaderCpuPct: r1((loaderMs / wall) * 100), otherCpuPct: r1(((machineMs() - m0 - serverMs - loaderMs) / wall) * 100), loadavg: loadavg().map(r1),
  };
  clearInterval(frames); clearInterval(pings);

  if (QUIET_S > 0) {
    const quiet = async () => { const q0 = performance.now(); while ((await health()).mode !== "quiet") { if (performance.now() - q0 > 300_000) throw new Error("the world did not go quiet"); await sleep(200); } return performance.now() - q0; };
    for (const c of conns) c.ws.close();
    result.toQuietS = r1((await quiet()) / 1000);
    const q0 = processMs(pid), q = performance.now(), o0 = machineMs();
    await sleep(QUIET_S * 1000);
    const spent = performance.now() - q, own = processMs(pid) - q0;
    Object.assign(result, { quietCpuPct: Math.round((own / spent) * 10000) / 100, quietRssMb: r1((await health()).rssBytes / 1048576), quietOtherCpuPct: r1(((machineMs() - o0 - own) / spent) * 100) });
    const wakes: number[] = [], server1: number[] = [];
    for (let i = 0; i < 5; i++) {
      const { conn, ms } = await join1(tokens[i % tokens.length]!, false);
      wakes.push(r1(ms)); server1.push((await health()).lastWakeMs);
      conn.ws.close();
      await quiet(); await sleep(3000);
    }
    Object.assign(result, { wakeMs: wakes, wakeServerMs: server1 });
  }
  for (const c of conns) c.ws.terminate();
  await new Promise<void>((resolve) => { server.once("exit", () => resolve()); server.kill("SIGTERM"); });
  Object.assign(result, { agedMin: AGE_MIN, aiLoadsBefore: aiBefore, aiLoadsAfter: await aiLoads(db) });
  rmSync(dir, { recursive: true, force: true });
  return result;
}

const machine = { cpu: cpus()[0]!.model.trim(), cores: cpus().length, memoryGb: r1(totalmem() / 2 ** 30), node: process.version, date: new Date().toISOString() };
console.log(`${machine.cores} × ${machine.cpu}, ${machine.memoryGb} GB, Node ${machine.node}; warm-up ${WARM_S} s, measured ${SECONDS} s`);
const results = [];
for (const name of RUNS) {
  const r = await run(name);
  results.push(r);
  console.log(JSON.stringify(r));
  if (OUT) writeFileSync(OUT, `${JSON.stringify({ machine, warmSeconds: WARM_S, seconds: SECONDS, quietSeconds: QUIET_S, results }, null, 2)}\n`);
}
