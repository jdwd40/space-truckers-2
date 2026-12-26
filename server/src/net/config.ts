// Network settings for the authority (#48), read from the environment like
// the rest of the server configuration (ADR 0002). Multiplayer is opt-in: the
// server binds to loopback unless told otherwise, and only the origins listed
// in ST_ORIGINS may open a WebSocket or post to the sign-in endpoints.
import { randomInt } from "node:crypto";
import { ConfigError } from "../config.ts";

export interface NetConfig {
  readonly host: string;
  readonly port: number;
  /** Exact origins (scheme://host[:port]) allowed to sign in and connect. */
  readonly origins: readonly string[];
  /** The bundled authority engine (`npm run server:engine`). */
  readonly enginePath: string;
  /** Serve the built game from here (local trials); null to leave static files to the web server. */
  readonly staticDir: string | null;
  readonly worldSeed: number;
  readonly admissionCapacity: number;
  readonly tickHz: number;
  readonly snapshotHz: number;
  readonly connectionTimeoutSeconds: number;
  /**
   * Local trials only: extra one-way delay added to every message in both
   * directions, to measure the game at a given round trip. Refused unless
   * the server binds to loopback.
   */
  readonly trialDelayMs: number;
  /** #49 lifecycle (ADR 0002 configuration) */
  readonly gracePeriodSeconds: number;
  readonly quietIntervalSeconds: number;
  readonly checkpointIntervalSeconds: number;
  readonly wakeTargetSeconds: number;
  readonly downtimeCatchUpSeconds: number;
  /** Real seconds between status lines in the log; 0 writes none. */
  readonly statusIntervalSeconds: number;
}

export const NET_DEFAULTS = {
  host: "127.0.0.1",
  port: 8787,
  enginePath: "dist-sim/engine.mjs",
  admissionCapacity: 8,
  tickHz: 50,
  snapshotHz: 20,
  connectionTimeoutSeconds: 5,
  gracePeriodSeconds: 120,
  quietIntervalSeconds: 60,
  checkpointIntervalSeconds: 10,
  wakeTargetSeconds: 5,
  downtimeCatchUpSeconds: 0,
  statusIntervalSeconds: 300,
} as const;

export function loadNetConfig(env: NodeJS.ProcessEnv = process.env): NetConfig {
  const origins = (env.ST_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const o of origins) {
    let u: URL;
    try {
      u = new URL(o);
    } catch {
      throw new ConfigError(`ST_ORIGINS has an invalid origin: ${o}`);
    }
    if (u.origin !== o) throw new ConfigError(`ST_ORIGINS entries must be bare origins like https://example.com, not ${o}`);
  }
  if (!origins.length) throw new ConfigError("ST_ORIGINS is required: the exact origins allowed to connect, comma-separated");
  const host = env.ST_HOST || NET_DEFAULTS.host;
  const trialDelayMs = int(env, "ST_TRIAL_DELAY_MS", 0, 0, 1000);
  if (trialDelayMs > 0 && !isLoopback(host)) throw new ConfigError("ST_TRIAL_DELAY_MS is for local trials: the server must bind to loopback");
  const tickHz = int(env, "ST_TICK_HZ", NET_DEFAULTS.tickHz, 50, 50);
  return {
    host,
    port: int(env, "ST_PORT", NET_DEFAULTS.port, 0, 65535),
    origins,
    enginePath: env.ST_ENGINE || NET_DEFAULTS.enginePath,
    staticDir: env.ST_STATIC_DIR || null,
    worldSeed: env.ST_WORLD_SEED ? int(env, "ST_WORLD_SEED", 1, 0, 2 ** 32 - 1) : randomInt(1, 2 ** 31),
    admissionCapacity: int(env, "ST_ADMISSION_CAPACITY", NET_DEFAULTS.admissionCapacity, 1, 64),
    tickHz,
    snapshotHz: int(env, "ST_SNAPSHOT_HZ", NET_DEFAULTS.snapshotHz, 1, tickHz),
    connectionTimeoutSeconds: int(env, "ST_CONNECTION_TIMEOUT_SECONDS", NET_DEFAULTS.connectionTimeoutSeconds, 1, 600),
    trialDelayMs,
    gracePeriodSeconds: int(env, "ST_GRACE_PERIOD_SECONDS", NET_DEFAULTS.gracePeriodSeconds, 0, 86_400),
    quietIntervalSeconds: int(env, "ST_QUIET_INTERVAL_SECONDS", NET_DEFAULTS.quietIntervalSeconds, 1, 3600),
    checkpointIntervalSeconds: int(env, "ST_CHECKPOINT_INTERVAL_SECONDS", NET_DEFAULTS.checkpointIntervalSeconds, 1, 3600),
    wakeTargetSeconds: int(env, "ST_WAKE_TARGET_SECONDS", NET_DEFAULTS.wakeTargetSeconds, 1, 600),
    downtimeCatchUpSeconds: int(env, "ST_DOWNTIME_CATCH_UP_SECONDS", NET_DEFAULTS.downtimeCatchUpSeconds, 0, 86_400),
    statusIntervalSeconds: int(env, "ST_STATUS_INTERVAL_SECONDS", NET_DEFAULTS.statusIntervalSeconds, 0, 86_400),
  };
}

export function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function int(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new ConfigError(`${key} must be an integer from ${min} to ${max}`);
  return n;
}
