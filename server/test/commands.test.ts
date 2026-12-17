import { describe, expect, it } from "vitest";
import { BUILT_IN_COMMANDS, CommandRefused, type CommandHandler } from "../src/commands.ts";
import { newAccount, offerWater, openTest, restart, testConfig } from "./helpers.ts";

describe("account-bound commands", () => {
  it("refuses commands without a valid login", async () => {
    const p = await openTest(testConfig());
    const a = await newAccount(p, "Ada");
    const cmd = { requestId: "r1", type: "career.get" };
    expect(p.commands.handle(null, cmd)).toMatchObject({ ok: false, error: { code: "unauthenticated" } });
    expect(p.commands.handle("forged-token-value-123", cmd)).toMatchObject({ ok: false, error: { code: "unauthenticated" } });
    p.accounts.signOut(a.token);
    expect(p.commands.handle(a.token, cmd)).toMatchObject({ ok: false, error: { code: "unauthenticated" } });
  });

  it("always acts for the signed-in account; a payload cannot name another", async () => {
    const p = await openTest(testConfig());
    const a = await newAccount(p, "Ada");
    const b = await newAccount(p, "Bob");
    const mine = p.commands.handle(a.token, { requestId: "r1", type: "career.get" });
    expect(mine).toMatchObject({ ok: true, result: { accountId: a.accountId, name: "Ada" } });
    for (const field of ["accountId", "account", "accountName", "userId"]) {
      expect(p.commands.handle(a.token, { requestId: "r2", type: "career.get", payload: { [field]: b.accountId } })).toMatchObject({
        ok: false,
        error: { code: "forbidden-field" },
      });
    }
  });

  it("accepts a contract for the signed-in trucker and answers a repeated request without acting twice", async () => {
    const config = testConfig();
    let p = await openTest(config);
    const a = await newAccount(p, "Ada");
    const b = await newAccount(p, "Bob");
    offerWater(p);
    const accept = { requestId: "accept-1", type: "contract.accept", payload: { contractId: "c_water_1" } };

    const first = p.commands.handle(a.token, accept);
    expect(first).toMatchObject({ ok: true, result: { id: "c_water_1", status: "accepted", accountId: a.accountId } });
    expect(p.commands.handle(a.token, accept)).toEqual(first);

    // Same answer after a restart, from the stored receipt.
    p = await restart(p, config);
    expect(p.commands.handle(a.token, accept)).toEqual(first);
    expect(p.store.get("SELECT COUNT(*) AS n FROM command_receipts")).toEqual({ n: 1 });
    expect(p.world.contract("c_water_1")?.version).toBe(1);

    // Another account cannot take it, even reusing the same request ID.
    expect(p.commands.handle(b.token, accept)).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(p.world.contract("c_water_1")?.accountId).toBe(a.accountId);
    // A refusal stores no receipt.
    expect(p.store.get("SELECT COUNT(*) AS n FROM command_receipts WHERE account_id = ?", b.accountId)).toEqual({ n: 0 });
  });

  it("refuses a request ID reused for a different command", async () => {
    const p = await openTest(testConfig());
    const a = await newAccount(p, "Ada");
    offerWater(p, "c_1");
    offerWater(p, "c_2");
    expect(p.commands.handle(a.token, { requestId: "x", type: "contract.accept", payload: { contractId: "c_1" } }).ok).toBe(true);
    expect(p.commands.handle(a.token, { requestId: "x", type: "contract.accept", payload: { contractId: "c_2" } })).toMatchObject({
      ok: false,
      error: { code: "request-id-reused" },
    });
    expect(p.world.contract("c_2")?.status).toBe("offered");
  });

  it("rolls back everything a refused command did", async () => {
    const handlers: Record<string, CommandHandler> = {
      ...BUILT_IN_COMMANDS,
      "test.payThenRefuse": {
        mutating: true,
        run: (ctx) => {
          ctx.settlement.settleInTransaction({
            eventId: `test:${ctx.accountId}:pay`,
            worldTimeMs: 0,
            entries: [{ accountId: ctx.accountId, career: "trucker", balance: "funds", amount: 5, reason: "x" }],
          });
          throw new CommandRefused("changed my mind");
        },
      },
    };
    const p = await openTest(testConfig(), { handlers });
    const a = await newAccount(p, "Ada");
    expect(p.commands.handle(a.token, { requestId: "r", type: "test.payThenRefuse" })).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(p.careers.get(a.accountId)?.trucker.funds).toBe(250);
    expect(p.settlement.isSettled(`test:${a.accountId}:pay`)).toBe(false);
  });

  it("refuses malformed contract IDs with a response instead of throwing", async () => {
    const p = await openTest(testConfig());
    const a = await newAccount(p, "Ada");
    offerWater(p);
    for (const contractId of ["", "has space", "c:colon", "-leading", "x".repeat(101), "x".repeat(250), 42, null, ["c_water_1"]]) {
      const r = p.commands.handle(a.token, { requestId: "bad-id", type: "contract.accept", payload: { contractId } });
      expect(r, JSON.stringify(contractId)).toMatchObject({ ok: false, requestId: "bad-id", error: { code: "refused" } });
    }
    expect(p.store.get("SELECT COUNT(*) AS n FROM command_receipts")).toEqual({ n: 0 });
    expect(p.world.contract("c_water_1")?.status).toBe("offered");
    // The same request ID still works once the ID is valid.
    expect(p.commands.handle(a.token, { requestId: "bad-id", type: "contract.accept", payload: { contractId: "c_water_1" } }).ok).toBe(true);
  });

  it("turns a settlement validation error from any handler into a refusal", async () => {
    const handlers: Record<string, CommandHandler> = {
      ...BUILT_IN_COMMANDS,
      "test.badEvent": {
        mutating: true,
        run: (ctx) => ctx.settlement.settleInTransaction({ eventId: "bad event id", worldTimeMs: 0, entries: [] }),
      },
    };
    const p = await openTest(testConfig(), { handlers });
    const a = await newAccount(p, "Ada");
    expect(p.commands.handle(a.token, { requestId: "r", type: "test.badEvent" })).toMatchObject({ ok: false, error: { code: "refused" } });
  });

  it("only truckers accept contracts", async () => {
    const p = await openTest(testConfig());
    const a = await newAccount(p, "Ada");
    offerWater(p);
    p.store.run("UPDATE accounts SET role = 'officer' WHERE id = ?", a.accountId);
    expect(p.commands.handle(a.token, { requestId: "r", type: "contract.accept", payload: { contractId: "c_water_1" } })).toMatchObject({
      ok: false,
      error: { code: "refused" },
    });
  });

  it("rejects malformed envelopes and unknown commands", async () => {
    const p = await openTest(testConfig());
    const a = await newAccount(p, "Ada");
    for (const bad of [null, 42, [], {}, { type: "career.get" }, { requestId: "has space", type: "career.get" }, { requestId: "r", type: "career.get", payload: [] }]) {
      expect(p.commands.handle(a.token, bad)).toMatchObject({ ok: false, error: { code: "bad-request" } });
    }
    expect(p.commands.handle(a.token, { requestId: "r", type: "toString" })).toMatchObject({ ok: false, error: { code: "unknown-command" } });
    expect(p.commands.handle(a.token, { requestId: "r", type: "ledger.recent", payload: { limit: 1000 } })).toMatchObject({
      ok: false,
      error: { code: "refused" },
    });
    expect(p.commands.handle(a.token, { requestId: "r", type: "ledger.recent" })).toMatchObject({ ok: true, result: [{ amount: 250 }] });
  });
});
