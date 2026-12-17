import { createHash } from "node:crypto";
import { MIGRATIONS, type Migration } from "./migrations.ts";
import type { Store } from "./sqlite.ts";

export class MigrationError extends Error {
  override name = "MigrationError";
}

export interface MigrationReport {
  readonly from: number;
  readonly to: number;
  readonly applied: readonly number[];
}

export function checksum(m: Migration): string {
  return createHash("sha256").update(m.sql).digest("hex");
}

export function latestVersion(migrations: readonly Migration[] = MIGRATIONS): number {
  return migrations.at(-1)?.version ?? 0;
}

/** The version the database is at, or 0 for an empty database. */
export function currentVersion(store: Store): number {
  const table = store.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'");
  if (!table) return 0;
  return store.get<{ v: number | null }>("SELECT MAX(version) AS v FROM schema_migrations")?.v ?? 0;
}

/**
 * Brings the database to `target` (default: the newest version). Refuses a
 * database that is newer than this server, or whose recorded history differs
 * from the migrations shipped here, rather than guess.
 */
export function migrate(
  store: Store,
  opts: { target?: number; migrations?: readonly Migration[]; now?: () => number } = {},
): MigrationReport {
  const migrations = opts.migrations ?? MIGRATIONS;
  const now = opts.now ?? Date.now;
  validateList(migrations);
  const target = opts.target ?? latestVersion(migrations);
  if (target < 0 || target > latestVersion(migrations)) throw new MigrationError(`unknown target version ${target}`);

  store.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    ) STRICT;
  `);

  const applied = store.all<{ version: number; checksum: string }>(
    "SELECT version, checksum FROM schema_migrations ORDER BY version",
  );
  applied.forEach((row, i) => {
    const known = migrations[i];
    if (!known || known.version !== row.version) {
      throw new MigrationError(
        `database has schema version ${row.version}, which this server does not know; use a newer server or restore a backup`,
      );
    }
    if (checksum(known) !== row.checksum) {
      throw new MigrationError(`migration ${row.version} (${known.name}) differs from the one applied to this database`);
    }
  });

  const from = applied.at(-1)?.version ?? 0;
  if (from > target) throw new MigrationError(`database is at version ${from}; downgrading to ${target} is not supported`);

  const done: number[] = [];
  for (const m of migrations) {
    if (m.version <= from || m.version > target) continue;
    try {
      store.transaction(() => {
        store.exec(m.sql);
        store.run(
          "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
          m.version,
          m.name,
          checksum(m),
          now(),
        );
        store.exec(`PRAGMA user_version = ${m.version}`);
      });
    } catch (err) {
      throw new MigrationError(`migration ${m.version} (${m.name}) failed and was rolled back: ${(err as Error).message}`, {
        cause: err,
      });
    }
    done.push(m.version);
  }
  return { from, to: Math.max(from, target), applied: done };
}

function validateList(migrations: readonly Migration[]): void {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) throw new MigrationError(`migrations must be numbered 1, 2, 3… (found ${m.version} at ${i + 1})`);
  });
}
