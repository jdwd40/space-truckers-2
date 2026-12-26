// Starts the multiplayer authority (#48): opens the account store, loads the
// bundled engine, runs the world at its tick rate and serves sign-in and the
// game's WebSocket. Opt-in and local by default: it binds to 127.0.0.1 and
// accepts only the origins in ST_ORIGINS. Nothing deploys it.
//
//   npm run server:engine && ST_DB_PATH=… ST_INVITE_CODE=… ST_ORIGINS=… node server/src/net/main.ts
import { loadConfig } from "../config.ts";
import { openPersistence } from "../index.ts";
import { loadNetConfig } from "./config.ts";
import { loadEngine } from "./engine.ts";
import { seatKey, createGameServer } from "./gateway.ts";
import { AuthorityHost } from "./host.ts";
import { WorldKeeper } from "./keeper.ts";

export async function startServer(env: NodeJS.ProcessEnv = process.env) {
  const config = loadConfig(env);
  const net = loadNetConfig(env);
  const createEngine = await loadEngine(net.enginePath);
  const persistence = await openPersistence(config);
  // the persistent world (#49): resume what was kept, with its own seed, then apply the downtime policy once
  const keeper = new WorldKeeper(persistence, { onRefused: (o, err) => console.error(`outcome ${o.eventId} refused: ${err.message}`) });
  const restore = keeper.restorePoint();
  const seed = typeof restore?.checkpoint.seed === "number" ? restore.checkpoint.seed : net.worldSeed;
  const engine = createEngine({
    seed,
    snapshotHz: net.snapshotHz,
    graceSeconds: net.gracePeriodSeconds,
    ...(restore ? { restore } : {}),
  });
  if (restore) keeper.catchUp(engine, net.downtimeCatchUpSeconds);
  const host = new AuthorityHost(engine, {
    keeper,
    checkpointIntervalMs: net.checkpointIntervalSeconds * 1000,
    quietIntervalMs: net.quietIntervalSeconds * 1000,
    onKeepError: (what, err) => console.error(`${what} failed: ${(err as Error).message}`),
    tickHz: net.tickHz,
    capacity: net.admissionCapacity,
    timeoutMs: net.connectionTimeoutSeconds * 1000,
    trialDelayMs: net.trialDelayMs,
    stillSignedIn: (token, key) => {
      const id = persistence.accounts.accountForToken(token);
      return id !== null && seatKey(id) === key;
    },
  });
  const server = createGameServer({ persistence, host, net, config });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(net.port, net.host, () => resolve());
  });
  host.start();
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : net.port;
  // a line in the log now and then (#74): none while the world stays quiet
  let said = "";
  const status = net.statusIntervalSeconds > 0 ? setInterval(() => {
    const h = host.health();
    if (h.mode === "quiet" && said === "quiet") return;
    said = h.mode;
    console.log(`status ${JSON.stringify({ ...h, rssMb: Math.round(process.memoryUsage().rss / 1048576) })}`);
  }, net.statusIntervalSeconds * 1000) : null;
  const close = async () => {
    if (status) clearInterval(status);
    host.stop("shutdown");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    persistence.close();
  };
  return { server, host, persistence, keeper, port, close, net };
}

if (import.meta.main) {
  const s = await startServer().catch((err: unknown) => {
    console.error((err as Error).message);
    process.exit(1);
  });
  console.log(`authority listening on http://${s.net.host}:${s.port} (protocol ${s.host.engine.protocol}, ${s.net.tickHz} Hz, snapshots ${s.net.snapshotHz} Hz)`);
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => void s.close().then(() => process.exit(0)));
}
