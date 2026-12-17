import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import type { ServerConfig } from "../src/config.ts";
import { openPersistence, type OpenOptions, type Persistence } from "../src/index.ts";

export const INVITE = "test-invite-code-0123456789";
export const PASSWORD = "correct horse battery";

/** Disposable data only: every test gets its own directory, removed afterwards. */
const dirs: string[] = [];
const open: Persistence[] = [];
afterEach(() => {
  for (const p of open.splice(0)) p.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

export function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "st2-server-"));
  dirs.push(d);
  return d;
}

/** Cheap Argon2 settings keep the suite fast; one test covers the OWASP defaults. */
export function testConfig(dir = tempDir(), over: Partial<ServerConfig> = {}): ServerConfig {
  return {
    databasePath: join(dir, "world.db"),
    inviteCode: INVITE,
    loginSessionTtlSeconds: 3600,
    argon2: { memoryKiB: 64, passes: 1, parallelism: 1, tagLength: 32 },
    signInMaxFailures: 5,
    signInLockoutSeconds: 900,
    startingTruckerFunds: 250,
    startStation: "harbor",
    backupBeforeMigrate: true,
    ...over,
  };
}

export class TestClock {
  t = Date.UTC(2026, 11, 17, 12, 0, 0);
  now = (): number => this.t;
  advance(ms: number): void {
    this.t += ms;
  }
}

export async function openTest(config: ServerConfig, opts: OpenOptions = {}): Promise<Persistence> {
  const p = await openPersistence(config, opts);
  open.push(p);
  return p;
}

/** Closes and reopens, as a server restart does. */
export async function restart(p: Persistence, config: ServerConfig, opts: OpenOptions = {}): Promise<Persistence> {
  p.close();
  return openTest(config, opts);
}

export async function newAccount(p: Persistence, name: string) {
  return p.accounts.register({ invite: INVITE, name, password: PASSWORD });
}

export function offerWater(p: Persistence, id = "c_water_1", quotedPay = 400) {
  return p.world.offerContract({
    id,
    depotStation: "glacier",
    destinationStation: "terra",
    cargo: "Water",
    quantity: 20,
    quotedPay,
    offeredWorldMs: p.world.worldTimeMs(),
    deadlineWorldMs: p.world.worldTimeMs() + 600_000,
  });
}
