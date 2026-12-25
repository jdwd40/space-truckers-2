import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { auditLedger } from "../src/settlement.ts";
import { currentVersion, latestVersion, migrate, MigrationError } from "../src/storage/migrate.ts";
import { MIGRATIONS, type Migration } from "../src/storage/migrations.ts";
import { Store } from "../src/storage/sqlite.ts";
import { openTest, tempDir, testConfig } from "./helpers.ts";

function freshStore(): Store {
  return new Store(join(tempDir(), "m.db"));
}

describe("versioned migrations", () => {
  it("brings an empty database to the newest version", () => {
    const s = freshStore();
    const r = migrate(s);
    expect(r).toEqual({ from: 0, to: latestVersion(), applied: MIGRATIONS.map((m) => m.version) });
    expect(currentVersion(s)).toBe(latestVersion());
    expect(s.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(latestVersion());
    for (const t of ["accounts", "trucker_careers", "officer_careers", "contracts", "incidents", "settlements", "ledger_entries", "world", "command_receipts"]) {
      expect(s.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", t), t).toBeDefined();
    }
    expect(migrate(s).applied).toEqual([]);
    s.close();
  });

  it("migrates version 1 data forward and backfills careers", () => {
    const s = freshStore();
    migrate(s, { target: 1 });
    s.run("INSERT INTO accounts (name, name_key, password_hash, created_at) VALUES ('Old', 'old', 'x', 1)");
    const r = migrate(s);
    expect(r.from).toBe(1);
    expect(r.applied).toEqual(MIGRATIONS.slice(1).map((m) => m.version));
    expect(s.get("SELECT role FROM accounts WHERE name_key = 'old'")).toEqual({ role: "trucker" });
    expect(s.get("SELECT funds, station FROM trucker_careers")).toEqual({ funds: 0, station: "harbor" });
    expect(s.get("SELECT funds, professional_reputation, rank FROM officer_careers")).toEqual({ funds: 0, professional_reputation: 0, rank: 0 });
    expect(s.get("SELECT world_time_ms FROM world")).toEqual({ world_time_ms: 0 });
    expect(auditLedger(s)).toEqual([]);
    s.close();
  });

  it("rolls back a migration that fails part-way and keeps the previous version", () => {
    const s = freshStore();
    const broken: Migration[] = [
      MIGRATIONS[0]!,
      { version: 2, name: "broken", sql: "CREATE TABLE half_done (x INTEGER); INSERT INTO no_such_table VALUES (1);" },
    ];
    expect(() => migrate(s, { migrations: broken })).toThrow(MigrationError);
    expect(currentVersion(s)).toBe(1);
    expect(s.get("SELECT 1 FROM sqlite_master WHERE name = 'half_done'")).toBeUndefined();
    // The real migrations still apply afterwards.
    expect(migrate(s).applied).toEqual(MIGRATIONS.slice(1).map((m) => m.version));
    s.close();
  });

  it("refuses a database from a newer server", () => {
    const s = freshStore();
    migrate(s);
    s.run("INSERT INTO schema_migrations VALUES (99, 'future', 'x', 0)");
    expect(() => migrate(s)).toThrow(/does not know/);
    s.close();
  });

  it("refuses a database whose applied migration differs from the shipped one", () => {
    const s = freshStore();
    migrate(s);
    const edited = MIGRATIONS.map((m) => (m.version === 2 ? { ...m, sql: m.sql + "\n-- edited" } : m));
    expect(() => migrate(s, { migrations: edited })).toThrow(/differs/);
    s.close();
  });

  it("copies an existing database aside before upgrading it", async () => {
    const config = testConfig();
    const s = new Store(config.databasePath);
    migrate(s, { target: 1 });
    s.close();
    const p = await openTest(config);
    expect(p.migration.from).toBe(1);
    expect(p.preMigrationBackup).not.toBeNull();
    expect(existsSync(p.preMigrationBackup!)).toBe(true);
    const copy = new Store(p.preMigrationBackup!);
    expect(currentVersion(copy)).toBe(1);
    copy.close();
  });

  it("takes no backup for a new database or one already current", async () => {
    const config = testConfig();
    const p = await openTest(config);
    expect(p.preMigrationBackup).toBeNull();
    p.close();
    const again = await openTest(config);
    expect(again.preMigrationBackup).toBeNull();
    expect(again.migration.applied).toEqual([]);
  });
});
