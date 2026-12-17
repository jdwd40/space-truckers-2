import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ServerConfig } from "../src/config.ts";
import { IntegrityError, restoreAndOpen } from "../src/index.ts";
import { currentVersion, latestVersion, migrate, MigrationError } from "../src/storage/migrate.ts";
import { Store } from "../src/storage/sqlite.ts";
import { auditLedger, type SettlementRequest } from "../src/settlement.ts";
import { newAccount, offerWater, openTest, restart, tempDir, testConfig } from "./helpers.ts";

/** Runs one settlement in a child process that SIGKILLs itself. */
function crashChild(mode: "before-commit" | "after-commit", config: ServerConfig, req: SettlementRequest) {
  const child = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "fixtures/crash-mid-settle.ts"), mode, JSON.stringify(config), JSON.stringify(req)],
    { encoding: "utf8", timeout: 20_000 },
  );
  expect(child.signal, child.stderr).toBe("SIGKILL");
  return child;
}

const pay = (accountId: number, eventId: string, amount: number): SettlementRequest => ({
  eventId,
  worldTimeMs: 1000,
  entries: [{ accountId, career: "trucker", balance: "funds", amount, reason: "test pay" }],
});

describe("restart, interrupted transactions, rollback and restore", () => {
  it("a committed settlement survives a restart and is not applied again", async () => {
    const config = testConfig();
    let p = await openTest(config);
    const a = await newAccount(p, "Ada");
    offerWater(p);
    p.settlement.settle({
      eventId: "contract:c_water_1:accepted",
      worldTimeMs: 0,
      transitions: [{ entity: "contract", id: "c_water_1", from: "offered", to: "accepted", assignTo: a.accountId }],
    });
    p.settlement.settle(pay(a.accountId, "contract:c_water_1:delivered", 400));
    p.world.advanceTo(90_000);

    p = await restart(p, config);
    expect(p.settlement.settle(pay(a.accountId, "contract:c_water_1:delivered", 400)).status).toBe("already-applied");
    expect(p.careers.get(a.accountId)?.trucker.funds).toBe(650);
    expect(p.world.contract("c_water_1")?.status).toBe("accepted");
    expect(p.world.worldTimeMs()).toBe(90_000);
    expect(() => p.world.advanceTo(80_000)).toThrow(/cannot go back/);
    expect(auditLedger(p.store)).toEqual([]);
  });

  it("a process killed in the middle of a settlement commits none of it", async () => {
    const config = testConfig();
    let p = await openTest(config);
    const a = await newAccount(p, "Ada");
    offerWater(p);
    p.close();

    const req: SettlementRequest = {
      eventId: "contract:c_water_1:accepted-and-advanced",
      worldTimeMs: 500,
      transitions: [{ entity: "contract", id: "c_water_1", from: "offered", to: "accepted", assignTo: a.accountId }],
      entries: [{ accountId: a.accountId, career: "trucker", balance: "funds", amount: 100, reason: "advance" }],
    };
    const child = crashChild("before-commit", config, req);
    expect(child.stdout).toContain("writes done");
    expect(child.stdout).not.toContain("unreachable");

    p = await openTest(config);
    expect(p.store.integrityCheck()).toBe("ok");
    expect(p.settlement.isSettled(req.eventId)).toBe(false);
    expect(p.world.contract("c_water_1")).toMatchObject({ status: "offered", accountId: null, version: 0 });
    expect(p.careers.get(a.accountId)?.trucker.funds).toBe(250);
    expect(auditLedger(p.store)).toEqual([]);

    // Retrying after the crash applies it exactly once.
    expect(p.settlement.settle(req).status).toBe("applied");
    expect(p.settlement.settle(req).status).toBe("already-applied");
    expect(p.careers.get(a.accountId)?.trucker.funds).toBe(350);
  });

  it("restoring a backup loses later events, and replaying them applies each once", async () => {
    const dir = tempDir();
    const config = testConfig(dir);
    let p = await openTest(config);
    const a = await newAccount(p, "Ada");
    p.settlement.settle(pay(a.accountId, "event:A", 100));
    const backup = join(dir, "world.backup.db");
    await p.backupTo(backup);
    p.settlement.settle(pay(a.accountId, "event:B", 40));
    expect(p.careers.get(a.accountId)?.trucker.funds).toBe(390);
    p.close();

    p = await restoreAndOpen(backup, config);
    try {
      expect(p.careers.get(a.accountId)?.trucker.funds).toBe(350);
      expect(p.settlement.isSettled("event:B")).toBe(false);
      // The authority replays what it still holds; A is a no-op, B applies once.
      expect(p.settlement.settle(pay(a.accountId, "event:A", 100)).status).toBe("already-applied");
      expect(p.settlement.settle(pay(a.accountId, "event:B", 40)).status).toBe("applied");
      expect(p.settlement.settle(pay(a.accountId, "event:B", 40)).status).toBe("already-applied");
      expect(p.careers.get(a.accountId)?.trucker.funds).toBe(390);
      expect(auditLedger(p.store)).toEqual([]);
    } finally {
      p.close();
    }
  });

  it("logins made after the backup do not survive a restore", async () => {
    const dir = tempDir();
    const config = testConfig(dir);
    let p = await openTest(config);
    const before = await newAccount(p, "Ada");
    const backup = join(dir, "b.db");
    await p.backupTo(backup);
    const after = await p.accounts.signIn({ name: "Ada", password: "correct horse battery" });
    p.close();
    p = await restoreAndOpen(backup, config);
    try {
      expect(p.accounts.resume(before.token)?.accountId).toBe(before.accountId);
      expect(p.accounts.resume(after.token)).toBeNull();
    } finally {
      p.close();
    }
  });

  describe("a rejected restore leaves the live database as it was", () => {
    /**
     * A live database whose newest settlement is only in the WAL (the
     * process was killed after COMMIT), plus a backup taken before it.
     */
    async function liveWithWalAndBackup() {
      const dir = tempDir();
      const config = testConfig(dir);
      const p = await openTest(config);
      const a = await newAccount(p, "Ada");
      const backup = join(dir, "good.backup.db");
      await p.backupTo(backup);
      p.close();
      const child = crashChild("after-commit", config, pay(a.accountId, "event:in-wal", 70));
      expect(child.stdout).toContain("committed");
      expect(existsSync(`${config.databasePath}-wal`)).toBe(true);
      return { dir, config, a, backup };
    }

    async function expectLiveIntact(config: ServerConfig, accountId: number) {
      expect(existsSync(`${config.databasePath}.restoring`)).toBe(false);
      const p = await openTest(config);
      expect(p.store.integrityCheck()).toBe("ok");
      expect(p.settlement.isSettled("event:in-wal")).toBe(true);
      expect(p.careers.get(accountId)?.trucker.funds).toBe(320);
      expect(auditLedger(p.store)).toEqual([]);
    }

    /** A copy of the good backup, altered through SQL so it stays structurally valid. */
    function alteredBackup(dir: string, good: string, name: string, sql: string): string {
      const path = join(dir, name);
      copyFileSync(good, path);
      const s = new Store(path);
      s.exec(sql);
      s.close();
      return path;
    }

    it("from a newer server", async () => {
      const { dir, config, a, backup } = await liveWithWalAndBackup();
      const newer = alteredBackup(dir, backup, "newer.db", "INSERT INTO schema_migrations VALUES (99, 'future', 'x', 0)");
      await expect(restoreAndOpen(newer, config)).rejects.toThrow(MigrationError);
      await expectLiveIntact(config, a.accountId);
    });

    it("with an edited migration history", async () => {
      const { dir, config, a, backup } = await liveWithWalAndBackup();
      const edited = alteredBackup(dir, backup, "edited.db", "UPDATE schema_migrations SET checksum = 'tampered' WHERE version = 2");
      await expect(restoreAndOpen(edited, config)).rejects.toThrow(/differs/);
      await expectLiveIntact(config, a.accountId);
    });

    it("whose balances disagree with its ledger", async () => {
      const { dir, config, a, backup } = await liveWithWalAndBackup();
      const unbalanced = alteredBackup(dir, backup, "unbalanced.db", "UPDATE trucker_careers SET funds = funds + 1000");
      await expect(restoreAndOpen(unbalanced, config)).rejects.toThrow(IntegrityError);
      await expectLiveIntact(config, a.accountId);
    });

    it("with broken references", async () => {
      const { dir, config, a, backup } = await liveWithWalAndBackup();
      const broken = alteredBackup(dir, backup, "broken.db", "PRAGMA foreign_keys = OFF; DELETE FROM accounts;");
      await expect(restoreAndOpen(broken, config)).rejects.toThrow(IntegrityError);
      await expectLiveIntact(config, a.accountId);
    });

    it("that is not a database, or is missing", async () => {
      const { dir, config, a } = await liveWithWalAndBackup();
      const junk = join(dir, "junk.db");
      writeFileSync(junk, "this is not sqlite");
      await expect(restoreAndOpen(junk, config)).rejects.toThrow();
      await expect(restoreAndOpen(join(dir, "missing.db"), config)).rejects.toThrow(/not found/);
      await expectLiveIntact(config, a.accountId);
    });

    it("and an accepted restore keeps a copy of what it replaced, WAL included", async () => {
      const { config, a, backup } = await liveWithWalAndBackup();
      const p = await restoreAndOpen(backup, config);
      try {
        expect(p.settlement.isSettled("event:in-wal")).toBe(false);
        expect(p.careers.get(a.accountId)?.trucker.funds).toBe(250);
        expect(p.replacedDatabaseCopy).not.toBeNull();
      } finally {
        p.close();
      }
      const old = new Store(p.replacedDatabaseCopy!);
      expect(old.get("SELECT funds FROM trucker_careers WHERE account_id = ?", a.accountId)).toEqual({ funds: 320 });
      old.close();
    });
  });

  it("migrates an older backup forward while restoring it", async () => {
    const dir = tempDir();
    const config = testConfig(dir);
    const old = join(dir, "v1.db");
    const s = new Store(old);
    migrate(s, { target: 1 });
    s.run("INSERT INTO accounts (name, name_key, password_hash, created_at) VALUES ('Old', 'old', 'x', 1)");
    s.close();
    const p = await restoreAndOpen(old, config);
    try {
      expect(currentVersion(p.store)).toBe(latestVersion());
      expect(p.careers.get(1)?.trucker.station).toBe("harbor");
      expect(p.replacedDatabaseCopy).toBeNull();
    } finally {
      p.close();
    }
  });

  it("refuses to open a database whose balances disagree with its ledger", async () => {
    const config = testConfig();
    const p = await openTest(config);
    const a = await newAccount(p, "Ada");
    p.store.run("UPDATE trucker_careers SET funds = funds + 1 WHERE account_id = ?", a.accountId);
    p.close();
    await expect(openTest(config)).rejects.toThrow(IntegrityError);
  });

  it("checkpoints positions separately from committed outcomes", async () => {
    const config = testConfig();
    let p = await openTest(config);
    expect(p.world.loadCheckpoint()).toBeNull();
    p.world.saveCheckpoint({ vehicles: [{ id: "rig_1_1", x: 10, y: 20 }] }, 4000);
    p = await restart(p, config);
    expect(p.world.loadCheckpoint()).toEqual({ snapshot: { vehicles: [{ id: "rig_1_1", x: 10, y: 20 }] }, worldTimeMs: 4000 });
  });
});
