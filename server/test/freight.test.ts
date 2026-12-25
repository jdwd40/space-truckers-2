// Freight contracts in the books (#57): the keeper records a contract's
// commodity and quantity, moves its status on when it is cancelled or fails
// (once), and hands a restarted engine what was settled since the checkpoint,
// so stock, demand and ledger agree after the process is lost between a
// committed delivery and the next checkpoint, and a repeat applies nothing.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadEngine, type Engine, type EngineFactory, type EngineOutcome } from "../src/net/engine.ts";
import { WorldKeeper } from "../src/net/keeper.ts";
import { auditLedger } from "../src/settlement.ts";
import { newAccount, openTest, tempDir, testConfig } from "./helpers.ts";

const ENGINE = join(import.meta.dirname, "../../dist-sim/engine.mjs");
const SEED = 5;

interface Job { id: string; from: string; to: string; cls: number; pay: number; locked?: boolean; commodity?: string; qty?: number; target: number }
interface Stocks { slots: { station: string; commodity: string; available: number; reserved: number; incoming: number; claimed?: number }[] }
interface FreightBooks { contracts: { id: string; status: string }[]; closed: { id: string; status: string; reason: string | null }[] }

const accountIdOf = (store: { get<T>(sql: string, ...args: unknown[]): T | undefined }, name: string) =>
  store.get<{ id: number }>("SELECT id FROM accounts WHERE name = ?", name)!.id;
const stocks = (e: Engine) => ((e.worldState() as unknown as { systems: Record<string, unknown> }).systems.colonies as Stocks).slots;
const slot = (e: Engine, station: string, commodity: string) => stocks(e).find((s) => s.station === station && s.commodity === commodity)!;
const offers = (e: Engine) => ((e.worldState() as unknown as { systems: Record<string, unknown> }).systems.freight as { offers: { id: string }[] }).offers;
const books = (e: Engine) => (e.worldState() as unknown as { systems: Record<string, unknown> }).systems.freight as FreightBooks;
const step = (e: Engine, n: number) => { for (let i = 0; i < n; i++) e.step(); };

/** the engine's driver takes the first open load on the board the welcome carried */
function hire(e: Engine, key: string, station: string, money = 250): Job {
  const welcome = e.connect(key, { name: key, station, money }) as { snap: { ev: { kind: string; jobs?: Job[] }[] } };
  const board = welcome.snap.ev.find((ev) => ev.kind === "board")!;
  const job = board.jobs!.find((j) => !j.locked)!;
  expect(e.receive(key, JSON.stringify({ t: "in", seq: 1, tick: e.tick, a: { k: "accept", job: job.id } })).ok).toBe(true);
  e.step();
  return job;
}

describe("freight contracts in the books", () => {
  let factory: EngineFactory | null = null;
  const engine = async (opts: Parameters<EngineFactory>[0]) => (factory ??= await loadEngine(ENGINE))(opts);

  it("records a contract's commodity and quantity, and a cancellation or failure as a status change without a ledger entry, once", async () => {
    const p = await openTest(testConfig(tempDir()));
    await newAccount(p, "ada"); await newAccount(p, "bob");
    const ada = accountIdOf(p.store, "ada"), bo = accountIdOf(p.store, "bob");
    const keeper = new WorldKeeper(p);
    const e = await engine({ seed: SEED });
    const jobA = hire(e, `a${ada}`, "terra");
    const jobB = hire(e, `a${bo}`, "terra");
    expect(jobA.id).not.toBe(jobB.id);
    let outcomes = e.drainOutcomes();
    expect(outcomes.map((o) => o.t)).toEqual(["accept", "accept"]);
    keeper.commit(e, outcomes);
    for (const [id, job] of [[ada, jobA], [bo, jobB]] as const) {
      const c = p.world.contract(job.id)!;
      expect(c).toMatchObject({ status: "accepted", accountId: id, depotStation: "terra", destinationStation: job.to, cargo: job.commodity, quantity: job.qty, quotedPay: job.pay });
      expect(c.deadlineWorldMs! - c.offeredWorldMs).toBe(Math.round(job.target * 1000));
    }
    // bo gives the contract up; the load was aboard (taken at its depot), so it is lost and the contract fails
    expect(e.receive(`a${bo}`, JSON.stringify({ t: "in", seq: 2, tick: e.tick, a: { k: "cancel" } })).ok).toBe(true);
    e.step();
    outcomes = e.drainOutcomes();
    expect(outcomes).toEqual([expect.objectContaining({ t: "contract", eventId: `contract:${jobB.id}:failed`, to: "failed", reason: "lost" })]);
    keeper.commit(e, outcomes);
    expect(p.world.contract(jobB.id)).toMatchObject({ status: "failed" });
    expect(p.settlement.entriesFor(`contract:${jobB.id}:failed`)).toEqual([]);
    expect(p.careers.get(bo)!.trucker.funds).toBe(250);
    // the same outcome again (a retry) changes nothing
    keeper.commit(e, outcomes);
    expect(keeper.stats).toMatchObject({ committed: 3, repeated: 1, refused: 0 });
    expect(p.world.contractsSettledSince(0).sort((a, b) => a.id.localeCompare(b.id))).toEqual([{ id: jobA.id, status: "accepted" }, { id: jobB.id, status: "failed" }].sort((a, b) => a.id.localeCompare(b.id)));
    expect(auditLedger(p.store)).toEqual([]);
  }, 60_000);

  it("after the process is lost between a committed delivery and the next checkpoint, restores stock, demand and ledger in agreement, and a repeat applies nothing", async () => {
    const dir = tempDir();
    const config = testConfig(dir);
    const p = await openTest(config);
    await newAccount(p, "ada");
    const ada = accountIdOf(p.store, "ada"), key = `a${ada}`;
    const keeper = new WorldKeeper(p);
    const e = await engine({ seed: SEED });
    const job = hire(e, key, "terra");
    const q = job.qty!, to = job.to;
    keeper.commit(e, e.drainOutcomes());
    step(e, 50);
    keeper.checkpoint(e, { kind: "active", fromMs: 0, toMs: e.worldMs() });
    // kept: the load on the road, the room it claimed turned into incoming
    const kept = { src: slot(e, "terra", "food"), dst: slot(e, to, "food") };
    expect(kept.dst.incoming).toBe(q * 1000);
    expect(books(e).contracts).toEqual([expect.objectContaining({ id: job.id, status: "loaded" })]);
    const cpMs = p.world.worldRow().checkpointWorldMs!;

    // the delivery is committed with the seat as it then stood (as the host does), and the process dies before another checkpoint
    const funds = p.careers.get(ada)!.trucker.funds;
    const paid = { ...e.seatState(key)!, rev: e.seatState(key)!.rev + 1, contractId: null, st: { ...e.seatState(key)!.st, job: null, money: funds + job.pay } };
    const tick = e.tick + 500;
    const delivery: EngineOutcome = { t: "money", key, eventId: `contract:${job.id}:delivered`, tick, amount: job.pay, reason: "delivery", contractId: job.id, seat: paid };
    keeper.commit(e, [delivery]);
    expect(p.world.contract(job.id)).toMatchObject({ status: "delivered" });
    expect(p.careers.get(ada)!.trucker.funds).toBe(funds + job.pay);
    expect(p.world.contractsSettledSince(cpMs)).toEqual([{ id: job.id, status: "delivered" }]);

    // restart: the engine resumes from the checkpoint, the seat and the ledger from later; the freight books are reconciled
    const restore = keeper.restorePoint()!;
    expect(restore.settled).toEqual([{ id: job.id, status: "delivered" }]);
    expect(restore.minTick).toBeGreaterThanOrEqual(tick);
    const r = await engine({ seed: SEED, restore });
    expect(r.seatState(key)).toMatchObject({ contractId: null, st: { job: null, money: funds + job.pay } });
    expect(books(r).contracts).toEqual([]);
    expect(books(r).closed).toEqual([expect.objectContaining({ id: job.id, status: "delivered" })]);
    const landed = slot(r, to, "food");
    expect(landed.incoming).toBe(0);
    expect(landed.claimed ?? 0).toBe(0);
    expect(landed.available).toBe(kept.dst.available + q * 1000); // demand met: the crates are on the destination's shelf
    expect(slot(r, "terra", "food").reserved).toBe(0);
    expect(slot(r, "terra", "food").available).toBe(kept.src.available);
    expect(p.settlement.entriesFor(`contract:${job.id}:delivered`)).toHaveLength(1);

    // a checkpoint of the restored world and another restart: the same books, nothing landed or paid twice
    keeper.checkpoint(r, { kind: "active", fromMs: r.worldMs(), toMs: r.worldMs() });
    const again = keeper.restorePoint()!;
    const r2 = await engine({ seed: SEED, restore: again });
    expect(slot(r2, to, "food").available).toBe(kept.dst.available + q * 1000);
    expect(books(r2).contracts).toEqual([]);
    expect(p.careers.get(ada)!.trucker.funds).toBe(funds + job.pay);
    expect(p.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM settlements WHERE event_id LIKE ?", `contract:${job.id}:%`)!.n).toBe(2);
    expect(auditLedger(p.store)).toEqual([]);
  }, 60_000);
  it("withdraws an offer taken and cancelled after the checkpoint when the process is lost, so nobody hauls a contract the books have closed", async () => {
    const p = await openTest(testConfig(tempDir()));
    await newAccount(p, "ada"); await newAccount(p, "bob");
    const ada = `a${accountIdOf(p.store, "ada")}`, bob = `a${accountIdOf(p.store, "bob")}`;
    const refused: string[] = [];
    const keeper = new WorldKeeper(p, { onRefused: (_o, err) => refused.push(err.message) });
    const e = await engine({ seed: SEED });
    const welcome = e.connect(ada, { name: "ada", station: "terra", money: 250 }) as { snap: { ev: { kind: string; jobs?: Job[] }[] } };
    const x = welcome.snap.ev.find((ev) => ev.kind === "board")!.jobs!.find((j) => !j.locked)!;
    keeper.commit(e, e.drainOutcomes());
    keeper.checkpoint(e, { kind: "active", fromMs: 0, toMs: e.worldMs() }); // the offer is open in the kept market
    expect(offers(e).some((o) => o.id === x.id)).toBe(true);
    const kept = { src: slot(e, "terra", "food"), dst: slot(e, x.to, "food") };
    for (const [seq, a] of [[1, { k: "accept", job: x.id }], [2, { k: "cancel" }]] as const) {
      expect(e.receive(ada, JSON.stringify({ t: "in", seq, tick: e.tick, a })).ok).toBe(true);
      e.step();
      keeper.commit(e, e.drainOutcomes());
    }
    expect(p.world.contract(x.id)).toMatchObject({ status: "failed" });

    // the process is lost before another checkpoint
    const restore = keeper.restorePoint()!;
    expect(restore.settled).toContainEqual({ id: x.id, status: "failed" });
    const r = await engine({ seed: SEED, restore });
    expect(offers(r).some((o) => o.id === x.id)).toBe(false);
    const board = (r.connect(bob, { name: "bob", station: "terra", money: 250 }) as { snap: { ev: { kind: string; jobs?: Job[] }[] } }).snap.ev.find((ev) => ev.kind === "board")!.jobs!;
    expect(board.some((j) => j.id === x.id)).toBe(false);
    // asking for it by id anyway is refused by the engine: no contract, nothing for the books to refuse
    expect(r.receive(bob, JSON.stringify({ t: "in", seq: 1, tick: r.tick, a: { k: "accept", job: x.id } })).ok).toBe(true);
    r.step();
    expect(r.seatState(bob)).toMatchObject({ contractId: null });
    keeper.commit(r, r.drainOutcomes());
    expect(refused).toEqual([]);
    // the load went aboard and was lost after the checkpoint; the kept stock is as the checkpoint had it: nothing made up
    expect(slot(r, "terra", "food").reserved).toBe(0);
    expect(slot(r, x.to, "food").incoming).toBe(0);
    expect(slot(r, "terra", "food").available).toBe(kept.src.available);
    // a load bob can take is on his board, and taking it commits
    const next = board.find((j) => !j.locked)!;
    expect(r.receive(bob, JSON.stringify({ t: "in", seq: 2, tick: r.tick, a: { k: "accept", job: next.id } })).ok).toBe(true);
    r.step();
    keeper.commit(r, r.drainOutcomes());
    expect(p.world.contract(next.id)).toMatchObject({ status: "accepted" });
    expect(refused).toEqual([]);
    expect(auditLedger(p.store)).toEqual([]);
  }, 60_000);

  it("reports an accept the books refuse (an id they hold with other terms) without stopping the outcomes behind it", async () => {
    const p = await openTest(testConfig(tempDir()));
    await newAccount(p, "ada"); await newAccount(p, "bob");
    const ada = `a${accountIdOf(p.store, "ada")}`, bob = `a${accountIdOf(p.store, "bob")}`;
    const refused: string[] = [];
    const keeper = new WorldKeeper(p, { onRefused: (o, err) => refused.push(`${o.eventId}: ${err.message}`) });
    const e = await engine({ seed: SEED });
    const job = hire(e, ada, "terra");
    const [accept] = e.drainOutcomes();
    keeper.commit(e, [accept!]);
    const real = hire(e, bob, "terra");
    const [bobAccept] = e.drainOutcomes();
    // the same contract id again with another pay (a retake quoted as a remote pickup), then bob's real accept
    const retake = { ...accept!, key: bob, tick: accept!.tick + 50, contract: { ...(accept as { contract: { pay: number } }).contract, pay: job.pay + 60 } } as EngineOutcome;
    expect(() => keeper.commit(e, [retake, bobAccept!])).not.toThrow();
    expect(refused).toEqual([expect.stringContaining("already exists with different terms")]);
    expect(keeper.stats).toMatchObject({ committed: 2, refused: 1 });
    expect(p.world.contract(job.id)).toMatchObject({ status: "accepted", accountId: accountIdOf(p.store, "ada"), quotedPay: job.pay });
    expect(p.world.contract(real.id)).toMatchObject({ status: "accepted", accountId: accountIdOf(p.store, "bob") });
  }, 60_000);

  it("commits a contract that timed out during the startup catch-up before the world that closed it is kept", async () => {
    const p = await openTest(testConfig(tempDir()));
    await newAccount(p, "ada");
    const ada = `a${accountIdOf(p.store, "ada")}`;
    let wall = 1_000_000;
    const keeper = new WorldKeeper(p, { now: () => wall });
    const e = await engine({ seed: SEED });
    const job = hire(e, ada, "terra");
    keeper.commit(e, e.drainOutcomes());
    e.disconnect(ada);
    step(e, 5);
    keeper.checkpoint(e, { kind: "active", fromMs: 0, toMs: e.worldMs() });
    // down for an hour, with an hour of catch-up allowed: the contract's clock runs out in it
    wall += 3_600_000;
    const r = await engine({ seed: SEED, restore: keeper.restorePoint()! });
    const applied = keeper.catchUp(r, 3600);
    expect(applied).toBeGreaterThan(job.target * 2 * 1000);
    expect(r.seatState(ada)).toMatchObject({ contractId: null });
    expect(p.world.contract(job.id)).toMatchObject({ status: "failed" });
    expect(r.drainOutcomes()).toEqual([]);
    // and the kept world agrees with the books after another restart
    const again = keeper.restorePoint()!;
    const r2 = await engine({ seed: SEED, restore: again });
    expect(books(r2).contracts).toEqual([]);
    expect(books(r2).closed).toContainEqual(expect.objectContaining({ id: job.id, status: "failed" }));
    expect(again.checkpoint.seats.find((x) => x.key === ada)).toMatchObject({ contractId: null });
  }, 60_000);
});
