// The operator's commands (#74, docs/operations.md): back up the running
// server's database, check a copy, restore one. They read the same settings
// as the server.
//
//   node server/src/ops.ts backup <folder> [--recent 24] [--daily 14]
//   node server/src/ops.ts check <file>
//   node server/src/ops.ts restore <file>      (with the server stopped)
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, type ServerConfig } from "./config.ts";
import { checkIntegrity, restoreAndOpen } from "./index.ts";
import { currentVersion } from "./storage/migrate.ts";
import { backupFile, Store } from "./storage/sqlite.ts";
import { WorldStore } from "./world.ts";

export interface CopySummary {
  readonly schema: number;
  readonly worldMs: number;
  readonly accounts: number;
  readonly openContracts: number;
  readonly settlements: number;
}

function summary(store: Store): CopySummary {
  const n = (sql: string) => store.get<{ n: number }>(sql)!.n;
  return {
    schema: currentVersion(store),
    worldMs: new WorldStore(store).worldTimeMs(),
    accounts: n("SELECT COUNT(*) AS n FROM accounts"),
    openContracts: n("SELECT COUNT(*) AS n FROM contracts WHERE status = 'accepted'"),
    settlements: n("SELECT COUNT(*) AS n FROM settlements"),
  };
}

/** Checks a copy as an open would (file, references, ledger) without changing it. */
export function checkCopy(path: string): CopySummary {
  if (!existsSync(path)) throw new Error(`not found: ${path}`);
  const store = new Store(path, { readOnly: true });
  try {
    if (currentVersion(store) === 0) throw new Error("not a Space Truckers server database");
    checkIntegrity(store);
    return summary(store);
  } finally {
    store.close();
  }
}

const NAME = /^world-(\d{8})T\d{6}Z\.db$/;

/** The copies to keep: the newest `recent`, and the newest of each of the last `daily` days that have one. */
export function kept(files: readonly string[], recent: number, daily: number): string[] {
  const newest = files.filter((f) => NAME.test(f)).sort().reverse();
  const days = new Map<string, string>();
  for (const f of newest) {
    const day = NAME.exec(f)![1]!;
    if (!days.has(day)) days.set(day, f);
  }
  const keep = new Set([...newest.slice(0, recent), ...[...days.values()].slice(0, daily)]);
  return newest.filter((f) => keep.has(f));
}

/**
 * Copies the database while the server runs, checks the copy and only then
 * gives it its name; then removes the copies that are no longer due. A copy
 * that fails its check is removed and nothing older is.
 */
export async function backup(config: Pick<ServerConfig, "databasePath">, dir: string, opts: { recent?: number; daily?: number; now?: Date } = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `world-${(opts.now ?? new Date()).toISOString().replace(/[-:]|\.\d+/g, "")}.db`;
  const partial = join(dir, `${name}.partial`);
  let copy: CopySummary;
  try {
    rmSync(partial, { force: true });
    await backupFile(config.databasePath, partial);
    chmodSync(partial, 0o600); // it holds password hashes
    copy = checkCopy(partial);
    renameSync(partial, join(dir, name));
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }
  const all = readdirSync(dir).filter((f) => NAME.test(f)), keep = kept(all, Math.max(1, opts.recent ?? 24), opts.daily ?? 14);
  const removed = all.filter((f) => !keep.includes(f));
  for (const f of removed) rmSync(join(dir, f));
  return { file: join(dir, name), ...copy, kept: keep.length, removed: removed.length };
}

/** Puts a copy in place of the database, whose own copy is kept beside it. Refused while a server has it open. */
export async function restore(config: ServerConfig, file: string) {
  const p = await restoreAndOpen(file, config);
  try {
    return { restored: file, replacedDatabaseCopy: p.replacedDatabaseCopy, ...summary(p.store) };
  } finally {
    p.close();
  }
}

async function main(args: readonly string[]): Promise<object> {
  const [command, path] = args;
  const count = (name: string, fallback: number) => {
    const i = args.indexOf(`--${name}`);
    if (i < 0) return fallback;
    const n = Number(args[i + 1]);
    if (!Number.isSafeInteger(n) || n < 0) throw new Error(`--${name} needs a whole number`);
    return n;
  };
  if (path && !path.startsWith("--")) {
    if (command === "backup") return backup(loadConfig(), path, { recent: count("recent", 24), daily: count("daily", 14) });
    if (command === "check") return checkCopy(path);
    if (command === "restore") return restore(loadConfig(), path);
  }
  throw new Error("usage: ops.ts backup <folder> [--recent 24] [--daily 14] | check <file> | restore <file>");
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (r) => console.log(JSON.stringify(r)),
    (err: unknown) => {
      console.error((err as Error).message);
      process.exitCode = 1;
    },
  );
}
