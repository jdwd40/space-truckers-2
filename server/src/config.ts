// Server configuration, not constants (ADR 0002). Values come from the
// environment so the operator can change them without a rebuild.

export interface Argon2Params {
  /** KiB. OWASP minimum for Argon2id is 19 MiB with t=2, p=1. */
  readonly memoryKiB: number;
  readonly passes: number;
  readonly parallelism: number;
  readonly tagLength: number;
}

export interface ServerConfig {
  readonly databasePath: string;
  /** The secret part of the world's invite link. Replacing it stops new registrations with the old link. */
  readonly inviteCode: string;
  readonly loginSessionTtlSeconds: number;
  readonly argon2: Argon2Params;
  readonly signInMaxFailures: number;
  readonly signInLockoutSeconds: number;
  /** Matches the solo game's starting money. */
  readonly startingTruckerFunds: number;
  /** Where a new account first spawns: docked at Harbor Prime. */
  readonly startStation: string;
  /** Copy the database aside before applying migrations to it. */
  readonly backupBeforeMigrate: boolean;
}

export const OWASP_ARGON2ID: Argon2Params = { memoryKiB: 19_456, passes: 2, parallelism: 1, tagLength: 32 };

export const DEFAULTS = {
  loginSessionTtlSeconds: 30 * 24 * 3600,
  argon2: OWASP_ARGON2ID,
  signInMaxFailures: 5,
  signInLockoutSeconds: 15 * 60,
  startingTruckerFunds: 250,
  startStation: "harbor",
  backupBeforeMigrate: true,
} as const;

export const MIN_INVITE_CODE_LENGTH = 16;

export class ConfigError extends Error {
  override name = "ConfigError";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const databasePath = env.ST_DB_PATH;
  if (!databasePath) throw new ConfigError("ST_DB_PATH is required (path of the SQLite database file)");
  const inviteCode = env.ST_INVITE_CODE ?? "";
  if (inviteCode.length < MIN_INVITE_CODE_LENGTH) {
    throw new ConfigError(`ST_INVITE_CODE must be at least ${MIN_INVITE_CODE_LENGTH} characters`);
  }
  const argon2: Argon2Params = {
    memoryKiB: int(env, "ST_ARGON2_MEMORY_KIB", DEFAULTS.argon2.memoryKiB, OWASP_ARGON2ID.memoryKiB),
    passes: int(env, "ST_ARGON2_PASSES", DEFAULTS.argon2.passes, OWASP_ARGON2ID.passes),
    parallelism: int(env, "ST_ARGON2_PARALLELISM", DEFAULTS.argon2.parallelism, 1),
    tagLength: DEFAULTS.argon2.tagLength,
  };
  return {
    databasePath,
    inviteCode,
    loginSessionTtlSeconds: int(env, "ST_LOGIN_TTL_SECONDS", DEFAULTS.loginSessionTtlSeconds, 60),
    argon2,
    signInMaxFailures: int(env, "ST_SIGNIN_MAX_FAILURES", DEFAULTS.signInMaxFailures, 1),
    signInLockoutSeconds: int(env, "ST_SIGNIN_LOCKOUT_SECONDS", DEFAULTS.signInLockoutSeconds, 1),
    startingTruckerFunds: int(env, "ST_STARTING_TRUCKER_FUNDS", DEFAULTS.startingTruckerFunds, 0),
    startStation: env.ST_START_STATION || DEFAULTS.startStation,
    backupBeforeMigrate: env.ST_BACKUP_BEFORE_MIGRATE !== "0",
  };
}

function int(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min) throw new ConfigError(`${key} must be an integer of at least ${min}`);
  return n;
}
