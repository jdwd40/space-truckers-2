// Illegal work in the books (#63): recorded with its legality, paid and
// credited to underworld standing in one settlement, standing kept apart from
// legal reputation, and all of it settled once however often an outcome is
// repeated, a rival outcome arrives late, or the server is lost.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadEngine, type Engine, type EngineFactory, type EngineOutcome } from "../src/net/engine.ts";
import { WorldKeeper } from "../src/net/keeper.ts";
import { auditLedger } from "../src/settlement.ts";
import { newAccount, openTest, tempDir, testConfig } from "./helpers.ts";

const ENGINE = join(import.meta.dirname, "../../dist-sim/engine.mjs");
const SEED = 5;

interface Job { id: string; to: string; pay: number; qty: number; locked?: boolean; illegal?: { source: string; gain: number; lose: number; truth: { label: string } } }
interface Welcome { snap: { me: { st: { job: Job | null }; underworld?: { standing: number; contacts: unknown[] } }; ev: { kind: string; jobs?: Job[]; illegal?: Job[] }[] } }

const board = (w: Welcome) => w.snap.ev.find((e) => e.kind === "board")!;
const act = (e: Engine, key: string, seq: number, a: object) => {
  expect(e.receive(key, JSON.stringify({ t: "in", seq, tick: e.tick, a })).ok).toBe(true);
  e.step();
};

describe("illegal work in the books", () => {
  let factory: EngineFactory | null = null;
  const engine = async (opts: Parameters<EngineFactory>[0]) => (factory ??= await loadEngine(ENGINE))(opts);

  /** an account at a black market with an illegal contract committed */
  async function hired(standing = 0) {
    const p = await openTest(testConfig(tempDir()));
    await newAccount(p, "ada");
    const id = p.store.get<{ id: number }>("SELECT id FROM accounts WHERE name = ?", "ada")!.id, key = `a${id}`;
    if (standing) p.settlement.settle({ eventId: "test:standing", worldTimeMs: 0, entries: [{ accountId: id, career: "trucker", balance: "underworld_reputation", amount: standing, reason: "test" }] });
    const keeper = new WorldKeeper(p), e = await engine({ seed: SEED });
    const w = e.connect(key, { name: "ada", station: "harbor", money: 250, underworld: p.careers.get(id)!.trucker.underworldReputation }) as Welcome;
    const job = board(w).illegal!.find((j) => !j.locked && j.illegal!.source === "market")!;
    act(e, key, 1, { k: "accept", job: job.id, illegal: true });
    const outcomes = e.drainOutcomes();
    keeper.commit(e, outcomes);
    return { p, id, key, keeper, e, job, trucker: () => p.careers.get(id)!.trucker };
  }
  /** the delivery as the engine reports it, with the seat it leaves (server/test/freight.test.ts does the same) */
  const delivered = (e: Engine, key: string, job: Job, standing: number): EngineOutcome => {
    const s = e.seatState(key)!;
    return {
      t: "money", key, eventId: `contract:${job.id}:delivered`, tick: e.tick + 500, amount: job.pay, reason: "delivery", contractId: job.id, standing: job.illegal!.gain,
      seat: { ...s, rev: s.rev + 1, contractId: null, underworld: standing + job.illegal!.gain, st: { ...s.st, job: null, money: s.st.money + job.pay } },
    };
  };

  it("records the contract as underworld work, and pays and credits it in one settlement, once", async () => {
    const { p, key, keeper, e, job, trucker } = await hired();
    expect(p.world.contract(job.id)).toMatchObject({ status: "accepted", legality: "underworld", cargo: job.illegal!.truth.label, quantity: job.qty, quotedPay: job.pay });
    const before = trucker(), out = delivered(e, key, job, 0);
    keeper.commit(e, [out]); keeper.commit(e, [out]);
    expect(trucker()).toMatchObject({ funds: before.funds + job.pay, underworldReputation: job.illegal!.gain, legitReputation: before.legitReputation });
    expect(p.settlement.entriesFor(out.eventId).map((x) => [x.balance, x.amount])).toEqual([["funds", job.pay], ["underworld_reputation", job.illegal!.gain]]);
    // a confiscation that lost the race: refused whole, with nothing taken
    const late: EngineOutcome = { t: "contract", key, eventId: `contract:${job.id}:failed`, tick: e.tick + 501, contractId: job.id, to: "failed", reason: "confiscated", standing: -5, seat: out.seat };
    keeper.commit(e, [late]);
    expect(keeper.stats).toMatchObject({ repeated: 1, refused: 1 });
    expect(p.world.contract(job.id)).toMatchObject({ status: "delivered" });
    expect(trucker().underworldReputation).toBe(job.illegal!.gain);
    expect(auditLedger(p.store)).toEqual([]);
  }, 60_000);

  it("takes standing, and no money, when a load is confiscated or given up, once", async () => {
    const { p, key, keeper, e, job, trucker } = await hired(20);
    const funds = trucker().funds;
    act(e, key, 2, { k: "cancel" });
    const outcomes = e.drainOutcomes();
    expect(outcomes).toEqual([expect.objectContaining({ t: "contract", to: "failed", standing: -job.illegal!.lose })]);
    keeper.commit(e, outcomes); keeper.commit(e, outcomes);
    expect(trucker()).toMatchObject({ funds, underworldReputation: 20 - job.illegal!.lose });
    expect(p.settlement.entriesFor(`contract:${job.id}:failed`)).toEqual([expect.objectContaining({ balance: "underworld_reputation", amount: -job.illegal!.lose, reason: "lost" })]);
    expect(auditLedger(p.store)).toEqual([]);
  }, 60_000);

  it("resumes the load and the standing after the server is lost in transit, and settles nothing twice after a delivery", async () => {
    const { p, key, keeper, e, job } = await hired(12);
    keeper.checkpoint(e, { kind: "active", fromMs: 0, toMs: e.worldMs() });
    const r = await engine({ seed: SEED, restore: keeper.restorePoint()! });
    const w = r.connect(key, { name: "ada", underworld: 0 }) as Welcome;
    expect(w.snap.me.st.job).toMatchObject({ id: job.id, illegal: job.illegal });
    expect(w.snap.me.underworld).toMatchObject({ standing: 12 });

    // delivered and committed, and the server lost again before the next checkpoint
    keeper.commit(e, [delivered(e, key, job, 12)]);
    const again = await engine({ seed: SEED, restore: keeper.restorePoint()! });
    expect(again.seatState(key)).toMatchObject({ contractId: null, underworld: 12 + job.illegal!.gain, st: { job: null } });
    expect((again.worldState() as unknown as { systems: { freight: { contracts: unknown[] } } }).systems.freight.contracts).toEqual([]);
    again.quietStep(60_000);
    expect(again.drainOutcomes()).toEqual([]);
    expect(auditLedger(p.store)).toEqual([]);
  }, 60_000);

  it("leaves an account that takes no illegal work with none on its record", async () => {
    const p = await openTest(testConfig(tempDir()));
    await newAccount(p, "bob");
    const id = p.store.get<{ id: number }>("SELECT id FROM accounts WHERE name = ?", "bob")!.id, key = `a${id}`;
    const keeper = new WorldKeeper(p), e = await engine({ seed: SEED });
    const job = board(e.connect(key, { name: "bob", station: "harbor", money: 250, underworld: 0 }) as Welcome).jobs!.find((j) => !j.locked)!;
    act(e, key, 1, { k: "accept", job: job.id }); act(e, key, 2, { k: "cancel" });
    keeper.commit(e, e.drainOutcomes());
    expect(p.world.contract(job.id)).toMatchObject({ status: "failed", legality: "legit" });
    expect(p.careers.get(id)!.trucker.underworldReputation).toBe(0);
    expect(p.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM ledger_entries WHERE balance = 'underworld_reputation'")!.n).toBe(0);
  }, 60_000);
});
