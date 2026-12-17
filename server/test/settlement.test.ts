import { describe, expect, it } from "vitest";
import type { Persistence } from "../src/index.ts";
import { auditLedger, SettlementError, type SettlementRequest } from "../src/settlement.ts";
import { newAccount, offerWater, openTest, TestClock, testConfig } from "./helpers.ts";

function settleCode(p: Persistence, req: SettlementRequest): string {
  try {
    return p.settlement.settle(req).status;
  } catch (err) {
    if (err instanceof SettlementError) return err.code;
    throw err;
  }
}

/** Everything a duplicate must not change. */
function snapshot(p: Persistence) {
  return {
    careers: p.store.all("SELECT * FROM trucker_careers ORDER BY account_id"),
    officers: p.store.all("SELECT * FROM officer_careers ORDER BY account_id"),
    ledger: p.store.all("SELECT * FROM ledger_entries ORDER BY id"),
    settlements: p.store.all("SELECT event_id FROM settlements ORDER BY event_id"),
    contracts: p.store.all("SELECT * FROM contracts ORDER BY id"),
    incidents: p.store.all("SELECT * FROM incidents ORDER BY id"),
  };
}

async function deliveryWorld() {
  const p = await openTest(testConfig(), { now: new TestClock().now });
  const a = await newAccount(p, "Ada");
  offerWater(p);
  p.settlement.settle({
    eventId: "contract:c_water_1:accepted",
    worldTimeMs: 1000,
    transitions: [{ entity: "contract", id: "c_water_1", from: "offered", to: "accepted", assignTo: a.accountId }],
  });
  const delivered = (accountId = a.accountId): SettlementRequest => ({
    eventId: "contract:c_water_1:delivered",
    worldTimeMs: 5000,
    transitions: [{ entity: "contract", id: "c_water_1", from: "accepted", to: "delivered" }],
    entries: [
      { accountId, career: "trucker", balance: "funds", amount: 400, reason: "delivery", ref: { kind: "contract", id: "c_water_1" } },
      { accountId, career: "trucker", balance: "legit_reputation", amount: 3, reason: "on-time delivery", ref: { kind: "contract", id: "c_water_1" } },
    ],
  });
  return { p, a, delivered };
}

describe("atomic one-time settlement", () => {
  it("commits a delivery's status change and its ledger entries together", async () => {
    const { p, a, delivered } = await deliveryWorld();
    const r = p.settlement.settle(delivered());
    expect(r.status).toBe("applied");
    expect(r.entries.map((e) => [e.seq, e.balance, e.amount])).toEqual([
      [0, "funds", 400],
      [1, "legit_reputation", 3],
    ]);
    expect(p.world.contract("c_water_1")).toMatchObject({ status: "delivered", accountId: a.accountId, depotStation: "glacier", version: 2 });
    expect(p.careers.get(a.accountId)?.trucker).toMatchObject({ funds: 650, legitReputation: 3, underworldReputation: 0 });
    expect(auditLedger(p.store)).toEqual([]);
  });

  it("pays once when the same event arrives again", async () => {
    const { p, delivered } = await deliveryWorld();
    p.settlement.settle(delivered());
    const before = snapshot(p);
    const again = p.settlement.settle({ ...delivered(), worldTimeMs: 9999 });
    expect(again.status).toBe("already-applied");
    expect(again.entries).toHaveLength(2);
    expect(snapshot(p)).toEqual(before);
  });

  it("refuses the same event ID with different contents and changes nothing", async () => {
    const { p, a, delivered } = await deliveryWorld();
    p.settlement.settle(delivered());
    const before = snapshot(p);
    const inflated = delivered();
    expect(
      settleCode(p, { ...inflated, entries: [{ ...inflated.entries![0]!, amount: 4000 }] }),
    ).toBe("conflict");
    expect(snapshot(p)).toEqual(before);
    expect(p.careers.get(a.accountId)?.trucker.funds).toBe(650);
  });

  it("two officers attending one inspection settle it once", async () => {
    const p = await openTest(testConfig());
    const trucker = await newAccount(p, "Trucker");
    const o1 = await newAccount(p, "OfficerOne");
    const o2 = await newAccount(p, "OfficerTwo");
    p.world.openIncident({ id: "i_stop_1", kind: "inspection", status: "under-way", subjectAccountId: trucker.accountId, openedWorldMs: 0 });

    // The event is the inspection, not the officer: whoever reports it sends
    // the same ID and the same outcome.
    const inspection: SettlementRequest = {
      eventId: "incident:i_stop_1:inspection",
      worldTimeMs: 2000,
      transitions: [{ entity: "incident", id: "i_stop_1", from: "under-way", to: "released" }],
      entries: [
        { accountId: o1.accountId, career: "officer", balance: "funds", amount: 50, reason: "duty pay", ref: { kind: "incident", id: "i_stop_1" } },
        { accountId: o2.accountId, career: "officer", balance: "funds", amount: 50, reason: "duty pay", ref: { kind: "incident", id: "i_stop_1" } },
      ],
    };
    const [first, second] = [p.settlement.settle(inspection), p.settlement.settle(inspection)];
    expect([first.status, second.status]).toEqual(["applied", "already-applied"]);
    expect(p.careers.get(o1.accountId)?.officer.funds).toBe(50);
    expect(p.careers.get(o2.accountId)?.officer.funds).toBe(50);

    // A second, differently named event for the same inspection is stopped by the status guard.
    const before = snapshot(p);
    expect(
      settleCode(p, {
        eventId: `incident:i_stop_1:inspection-by-${o2.accountId}`,
        worldTimeMs: 2100,
        transitions: [{ entity: "incident", id: "i_stop_1", from: "under-way", to: "released" }],
        entries: [{ accountId: o2.accountId, career: "officer", balance: "funds", amount: 50, reason: "duty pay" }],
      }),
    ).toBe("stale-transition");
    expect(snapshot(p)).toEqual(before);
    expect(auditLedger(p.store)).toEqual([]);
  });

  it("a failed transition guard rolls back the whole settlement", async () => {
    const { p, a } = await deliveryWorld();
    const before = snapshot(p);
    expect(
      settleCode(p, {
        eventId: "contract:c_water_1:failed",
        worldTimeMs: 3000,
        transitions: [{ entity: "contract", id: "c_water_1", from: "loaded", to: "failed" }],
        entries: [{ accountId: a.accountId, career: "trucker", balance: "funds", amount: -100, reason: "late penalty" }],
      }),
    ).toBe("stale-transition");
    expect(snapshot(p)).toEqual(before);
    expect(p.settlement.isSettled("contract:c_water_1:failed")).toBe(false);
  });

  it("an entry for a missing account rolls back the transition before it", async () => {
    const { p, delivered } = await deliveryWorld();
    const before = snapshot(p);
    const req = delivered();
    expect(settleCode(p, { ...req, entries: [...req.entries!, { ...req.entries![0]!, accountId: 999 }] })).toBe("unknown-account");
    expect(snapshot(p)).toEqual(before);
    // The real event still applies afterwards, once.
    expect(p.settlement.settle(delivered()).status).toBe("applied");
  });

  it("an error just before commit leaves nothing behind", async () => {
    let fail = true;
    const config = testConfig();
    const p = await openTest(config, {
      settlementHooks: {
        beforeCommit: () => {
          if (fail) throw new Error("simulated failure before COMMIT");
        },
      },
    });
    const a = await newAccount(p, "Ada").catch((e) => e);
    expect(a).toBeInstanceOf(Error);
    // Registration's opening funds failed, so the whole account was rolled back.
    expect(p.store.get("SELECT COUNT(*) AS n FROM accounts")).toEqual({ n: 0 });
    fail = false;
    const b = await newAccount(p, "Ada");
    expect(p.careers.get(b.accountId)?.trucker.funds).toBe(250);
  });

  it("keeps trucker money, officer pay and each reputation separate", async () => {
    const p = await openTest(testConfig());
    const a = await newAccount(p, "Ada");
    p.settlement.settle({
      eventId: "test:mixed",
      worldTimeMs: 0,
      entries: [
        { accountId: a.accountId, career: "trucker", balance: "underworld_reputation", amount: 5, reason: "smuggling" },
        { accountId: a.accountId, career: "trucker", balance: "legit_reputation", amount: -2, reason: "late" },
        { accountId: a.accountId, career: "officer", balance: "funds", amount: 75, reason: "duty pay" },
        { accountId: a.accountId, career: "officer", balance: "professional_reputation", amount: 4, reason: "clean stop" },
      ],
    });
    expect(p.careers.get(a.accountId)).toMatchObject({
      trucker: { funds: 250, legitReputation: -2, underworldReputation: 5 },
      officer: { funds: 75, professionalReputation: 4, rank: 0, issuedVehicle: null },
    });
  });

  it("rejects malformed settlements before writing", async () => {
    const p = await openTest(testConfig());
    const a = await newAccount(p, "Ada");
    const entry = { accountId: a.accountId, career: "trucker" as const, balance: "funds" as const, amount: 1, reason: "r" };
    const before = snapshot(p);
    for (const req of [
      { eventId: "", worldTimeMs: 0, entries: [entry] },
      { eventId: "has space", worldTimeMs: 0, entries: [entry] },
      { eventId: "e", worldTimeMs: -1, entries: [entry] },
      { eventId: "e", worldTimeMs: 0 },
      { eventId: "e", worldTimeMs: 0, entries: [{ ...entry, amount: 0 }] },
      { eventId: "e", worldTimeMs: 0, entries: [{ ...entry, amount: 1.5 }] },
      { eventId: "e", worldTimeMs: 0, entries: [{ ...entry, career: "officer" as const, balance: "underworld_reputation" as const }] },
      { eventId: "e", worldTimeMs: 0, transitions: [{ entity: "incident" as const, id: "i", from: "a", to: "b", assignTo: 1 }] },
    ] satisfies SettlementRequest[]) {
      expect(settleCode(p, req), JSON.stringify(req)).toBe("invalid");
    }
    expect(snapshot(p)).toEqual(before);
  });

  it("a failed settlement inside a larger transaction undoes only itself", async () => {
    const { p, a } = await deliveryWorld();
    p.store.transaction(() => {
      p.world.offerContract({ id: "c_other", depotStation: "harbor", destinationStation: "vesta", cargo: "Parts", quantity: 1, quotedPay: 10, offeredWorldMs: 0 });
      expect(() =>
        p.settlement.settleInTransaction({
          eventId: "contract:c_water_1:failed",
          worldTimeMs: 0,
          transitions: [{ entity: "contract", id: "c_water_1", from: "loaded", to: "failed" }],
          entries: [{ accountId: a.accountId, career: "trucker", balance: "funds", amount: -1, reason: "x" }],
        }),
      ).toThrow(SettlementError);
    });
    expect(p.world.contract("c_other")?.status).toBe("offered");
    expect(p.settlement.isSettled("contract:c_water_1:failed")).toBe(false);
    expect(auditLedger(p.store)).toEqual([]);
  });

  it("stable contract IDs can be offered again after a restart without duplicating", async () => {
    const { p } = await deliveryWorld();
    expect(offerWater(p).status).toBe("accepted");
    expect(() => offerWater(p, "c_water_1", 9999)).toThrow(/different terms/);
    expect(p.store.get("SELECT COUNT(*) AS n FROM contracts")).toEqual({ n: 1 });
  });
});
