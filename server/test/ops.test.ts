// The operator's side of the server (#74, docs/operations.md): backups of a
// database in use, which ones are kept, checking a copy, a restore refused
// beside a running server, and the health signal.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Engine } from "../src/net/engine.ts";
import { AuthorityHost } from "../src/net/host.ts";
import { backup, checkCopy, kept, restore } from "../src/ops.ts";
import { newAccount, offerWater, openTest, tempDir, testConfig } from "./helpers.ts";

const at = (day: number, hour = 12) => new Date(Date.UTC(2026, 11, day, hour));

describe("backups", () => {
  it("copies a database in use into one checked, private file, and changes nothing in the original", async () => {
    const config = testConfig(), dir = join(tempDir(), "backups"), p = await openTest(config);
    await newAccount(p, "Ada"); offerWater(p); p.world.advanceTo(90_000);
    const r = await backup(config, dir, { now: at(20) });
    expect(r).toMatchObject({ file: join(dir, "world-20261220T120000Z.db"), worldMs: 90_000, accounts: 1, openContracts: 0, settlements: 1, kept: 1, removed: 0 });
    expect(readdirSync(dir)).toEqual(["world-20261220T120000Z.db"]);
    expect(statSync(r.file).mode & 0o077).toBe(0); expect(statSync(dir).mode & 0o077).toBe(0);
    // the server carries on, and the copy stays as it was
    await newAccount(p, "Bob");
    expect(checkCopy(r.file).accounts).toBe(1);
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it("keeps the newest few and the last of each recent day, and leaves other files alone", async () => {
    const names = [18, 19, 20].flatMap((d) => [6, 12, 18].map((h) => `world-202612${d}T${String(h).padStart(2, "0")}0000Z.db`));
    expect(kept([...names, "notes.txt"], 2, 3)).toEqual(["world-20261220T180000Z.db", "world-20261220T120000Z.db", "world-20261219T180000Z.db", "world-20261218T180000Z.db"]);
    const config = testConfig(), dir = tempDir(); await openTest(config);
    writeFileSync(join(dir, "notes.txt"), "mine");
    for (const h of [1, 2, 3, 4]) await backup(config, dir, { recent: 2, daily: 1, now: at(20, h) });
    expect(readdirSync(dir).sort()).toEqual(["notes.txt", "world-20261220T030000Z.db", "world-20261220T040000Z.db"]);
  });

  it("a copy that fails its check is not kept, and nothing older is removed for it", async () => {
    const config = testConfig(), dir = tempDir(), p = await openTest(config);
    await newAccount(p, "Ada");
    await backup(config, dir, { recent: 1, daily: 1, now: at(20, 1) });
    p.store.run("UPDATE trucker_careers SET funds = funds + 1"); // the books no longer agree
    await expect(backup(config, dir, { recent: 1, daily: 1, now: at(20, 2) })).rejects.toThrow(/do not match the ledger/);
    expect(readdirSync(dir)).toEqual(["world-20261220T010000Z.db"]);
    await expect(backup({ databasePath: join(dir, "none.db") }, dir)).rejects.toThrow(/not found/);
    expect(existsSync(join(dir, "none.db"))).toBe(false);
  });
});

describe("restoring", () => {
  it("is refused while a server has the database open, idle or not, and works once it has stopped", async () => {
    const config = testConfig(), dir = tempDir(), p = await openTest(config);
    await newAccount(p, "Ada");
    const { file } = await backup(config, dir, { now: at(20) });
    await newAccount(p, "Bob");
    await expect(restore(config, file)).rejects.toThrow(/still in use; stop the server/);
    expect(p.store.get("SELECT COUNT(*) AS n FROM accounts")).toEqual({ n: 2 });
    expect(existsSync(`${config.databasePath}.restoring`)).toBe(false);
    p.close();
    const r = await restore(config, file);
    expect(r).toMatchObject({ accounts: 1 });
    expect(checkCopy(r.replacedDatabaseCopy!).accounts).toBe(2);
    expect((await openTest(config)).store.get("PRAGMA journal_mode")).toEqual({ journal_mode: "wal" });
  });

  it("a file that is not a backup is refused", async () => {
    const file = join(tempDir(), "x.db");
    writeFileSync(file, "not a database, but long enough to be looked at".repeat(40));
    expect(() => checkCopy(file)).toThrow();
    expect(readFileSync(file, "utf8")).toMatch(/^not a database/);
  });
});

describe("the health signal", () => {
  it("counts the last minute of ticks and turns bad while the world cannot be saved", () => {
    let tick = 0, broken = false;
    const clock = { t: 0 };
    const engine = {
      step: () => { tick++; }, drainOutcomes: () => [], snapshotDue: () => false, outbox: () => [], worldMs: () => tick * 20, slotCount: () => 1, isQuiet: () => false,
    } as unknown as Engine;
    const keep = () => { if (broken) throw new Error("disk full"); };
    const host = new AuthorityHost(engine, { tickHz: 50, capacity: 8, timeoutMs: 5000, now: () => clock.t, checkpointIntervalMs: 1000, keeper: { commit: keep, saveSeat: keep, checkpoint: keep } });
    const run = (seconds: number) => { for (let i = 0; i < seconds * 50; i++) { clock.t += 20; host.tickOnce(); } };
    expect(host.health()).toMatchObject({ ok: true, tick: { n: 0, p99: 0 } });
    run(70);
    const h = host.health();
    expect(h).toMatchObject({ ok: true, mode: "active", ticks: 3500, slots: 1, capacity: 8, keepFailures: 0, tick: { n: 3000 } });
    expect(h.tick.p50).toBeLessThanOrEqual(h.tick.p95); expect(h.tick.p95).toBeLessThanOrEqual(h.tick.p99); expect(h.tick.p99).toBeLessThanOrEqual(h.tick.max);
    broken = true; run(3);
    expect(host.health()).toMatchObject({ ok: false, keepFailures: 3 }); expect(host.health().failingMs).toBeGreaterThan(1000);
    broken = false; run(2);
    expect(host.health()).toMatchObject({ ok: true, failingMs: 0 });
  });
});
