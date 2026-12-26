// An arrest in the books (#68): the contract, the fine, both reputations and
// the one capture settle together and once, against a real database and the
// real engine, however often an outcome is repeated and wherever the server is
// lost. The rules themselves are in src/multiplayer/arrest.test.ts.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadEngine, type Engine, type EngineCheckpoint, type EngineFactory, type EngineOutcome } from "../src/net/engine.ts";
import { WorldKeeper } from "../src/net/keeper.ts";
import { auditLedger } from "../src/settlement.ts";
import { newAccount, openTest, tempDir, testConfig } from "./helpers.ts";

const ENGINE = join(import.meta.dirname, "../../dist-sim/engine.mjs");
const SEED = 5;

interface Job { id: string; from: string; pay: number; locked?: boolean; illegal?: { source: string; lose: number } }
interface Welcome { snap: { ev: { kind: string; illegal?: Job[] }[] } }
type Seat = { key: string; place: { seg: number; s: number; lane: number; lat: number }; pstate: string; station: string | null };

const act = (e: Engine, key: string, seq: number, a: object) => {
  expect(e.receive(key, JSON.stringify({ t: "in", seq, tick: e.tick, a })).ok).toBe(true);
  e.step();
};

describe("an arrest in the books", () => {
  let factory: EngineFactory | null = null;
  const engine = async (opts: Parameters<EngineFactory>[0]) => (factory ??= await loadEngine(ENGINE))(opts);

  /**
   * officer ada parked behind bob, who is stopped with a black market load; `found` says whether a check has found it.
   * With `two`, officer cyn (their seat not connected) checked the papers, and each has nearly five minutes of duty to be paid
   */
  async function stopped(found = true, two = false) {
    const p = await openTest(testConfig(tempDir()));
    const id = (name: string) => p.store.get<{ id: number }>("SELECT id FROM accounts WHERE name = ?", name)!.id;
    await newAccount(p, "ada"); await newAccount(p, "bob");
    const ada = id("ada"), bob = id("bob"), a = `a${ada}`, b = `a${bob}`;
    p.settlement.settle({ eventId: "test:start", worldTimeMs: 0, entries: [
      { accountId: bob, career: "trucker", balance: "underworld_reputation", amount: 20, reason: "test" },
      { accountId: bob, career: "trucker", balance: "funds", amount: 5000, reason: "test" },
    ] });
    p.careers.changeRole(ada, { role: "officer", vehicle: "patrol" });
    const keeper = new WorldKeeper(p), e = await engine({ seed: SEED });
    const w = e.connect(b, { name: "bob", station: "harbor", money: p.careers.get(bob)!.trucker.funds, underworld: 20 }) as Welcome;
    e.connect(a, { name: "ada", duty: "patrol", officer: { rank: 0, reputation: 0 } });
    const job = w.snap.ev.find((x) => x.kind === "board")!.illegal!.find((j) => !j.locked && j.illegal!.source === "market")!;
    act(e, b, 1, { k: "accept", job: job.id, illegal: true });
    keeper.commit(e, e.drainOutcomes());
    // the world as it would be saved during the stop: both at the roadside, the stop open, the checks done
    if (two) {
      await newAccount(p, "cyn"); p.careers.changeRole(id("cyn"), { role: "officer", vehicle: "patrol" });
      e.connect(`a${id("cyn")}`, { name: "cyn", duty: "patrol", officer: { rank: 0, reputation: 0 } }); e.step();
    }
    const cp = JSON.parse(JSON.stringify(e.checkpoint())) as EngineCheckpoint;
    if (two) for (const x of cp.seats as unknown as { book: { shift: { paidMs: number } | null } }[]) if (x.book.shift) x.book.shift.paidMs = 299_000;
    const seats = cp.seats as unknown as Seat[], bs = seats.find((s) => s.key === b)!, as = seats.find((s) => s.key === a)!;
    bs.place = { ...bs.place, s: 1500 };
    // (beside it on the hard shoulder, so that the length of bob's rig, which goes with the job, does not matter)
    Object.assign(as, { pstate: "drive", station: null, place: { ...bs.place, s: 1450, lane: bs.place.lane + 1 } });
    const at = cp.tick * 20, sys = cp["systems"] as Record<string, unknown>;
    sys["stops"] = { v: 1, next: 2, closed: [], open: [{
      id: 1, officer: a, target: { kind: "driver", key: b }, dir: "nearest", place: null, state: "stopped", why: "", orderedMs: at, decidedMs: at, stoppedMs: at, endedMs: null,
      leftMs: 0, waiting: false, heldMs: 30_000, absentMs: 0, chance: false, paceV: 60, led: null, restS: 1500, plate: null, evidence: { lookups: [], sightings: [] },
    }] };
    const done = (check: string, code: string) => ({ check, code, text: code, by: a, name: "ada", vehicle: "patrol", startedMs: at, endedMs: at });
    sys["inspect"] = { v: 1, readings: [], list: [{
      stop: 1, spent: {}, running: null, done: found ? [{ ...done("papers", "in-order"), ...(two && { by: `a${id("cyn")}` }) }, done("cargo", "other")] : [done("papers", "in-order")],
      registration: null, declared: null, stopsBefore: 0, handingOver: false, awayMs: 0, officers: [a],
    }] };
    const r = await engine({ seed: SEED, restore: { checkpoint: cp, minTick: 0 } });
    r.connect(a, { name: "ada" }); r.connect(b, { name: "bob" });
    keeper.checkpoint(r, { kind: "active", fromMs: 0, toMs: r.worldMs() });
    const arrest = () => { act(r, a, 1, { k: "arrest" }); return r.drainOutcomes(); };
    return { p, ada, bob, a, b, keeper, r, job, arrest, cy: two ? id("cyn") : 0, caseId: `stop:1:${at}`, trucker: () => p.careers.get(bob)!.trucker, officer: () => p.careers.get(ada)!.officer };
  }

  it("settles the contract, fine and reputation together, records one capture, and repeats change nothing", async () => {
    const s = await stopped(), { p, keeper, r, job } = s, before = s.trucker(), fine = Math.floor(job.pay / 2);
    const out = s.arrest();
    expect(out.map((o) => o.t)).toEqual(["contract", "arrest", "duty"]);
    keeper.commit(r, out); keeper.commit(r, out);
    expect(keeper.stats).toMatchObject({ refused: 0, repeated: 3 });
    expect(s.trucker()).toMatchObject({ funds: before.funds - fine, legitReputation: -10, underworldReputation: 20 - job.illegal!.lose });
    expect(p.world.contract(job.id)).toMatchObject({ status: "failed" });
    expect(p.settlement.entriesFor(`contract:${job.id}:failed`).map((x) => [x.balance, x.amount, x.reason])).toEqual([
      ["funds", -fine, "arrest"], ["legit_reputation", -10, "arrest"], ["underworld_reputation", -job.illegal!.lose, "confiscated"],
    ]);
    expect(p.world.incident(s.caseId)).toMatchObject({ kind: "capture", status: "paid", subjectAccountId: s.bob, contractId: job.id });
    expect(p.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM incidents")!.n).toBe(1);
    // the bonus (#72), once
    expect(s.officer()).toMatchObject({ funds: 300, professionalReputation: 3 });
    expect(auditLedger(p.store)).toEqual([]);
  }, 60_000);

  it("a server lost right after the arrest comes back from the older save with it done, and nothing settles again", async () => {
    const s = await stopped(), { p, keeper, r, job } = s;
    keeper.commit(r, s.arrest());
    const funds = s.trucker().funds, again = await engine({ seed: SEED, restore: keeper.restorePoint()! });
    expect(again.seatState(s.b)).toMatchObject({ contractId: null, station: job.from, pstate: "docked", st: { job: null, money: funds } });
    expect(again.seatState(s.a)).toMatchObject({ officer: { funds: 300, reputation: 3 }, book: { shift: { total: 300, lines: [{ text: "Capture" }] } } });
    again.connect(s.a, { name: "ada" }); again.connect(s.b, { name: "bob" });
    act(again, s.a, 1, { k: "arrest" });
    for (let i = 0; i < 50; i++) again.step();
    const later = again.drainOutcomes();
    expect(later.filter((o) => o.t === "arrest" || o.t === "contract")).toEqual([]);
    expect(p.careers.get(s.bob)!.trucker.funds).toBe(funds);
    expect(auditLedger(p.store)).toEqual([]);
  }, 60_000);

  it("a server lost before the arrest was committed has nothing of it, and it can be made again, once", async () => {
    const s = await stopped(), { p, keeper } = s, before = s.trucker();
    const lost = s.arrest();
    const again = await engine({ seed: SEED, restore: keeper.restorePoint()! });
    expect(s.trucker()).toEqual(before);
    again.connect(s.a, { name: "ada" }); again.connect(s.b, { name: "bob" });
    act(again, s.a, 1, { k: "arrest" });
    const out = again.drainOutcomes();
    expect(out.map((o) => o.eventId)).toEqual(lost.map((o) => o.eventId));
    keeper.commit(again, out);
    keeper.commit(again, lost); // the lost server's, turning up late
    expect(keeper.stats).toMatchObject({ refused: 0 });
    expect(p.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM incidents")!.n).toBe(1);
    expect(s.trucker().legitReputation).toBe(-10);
    expect(auditLedger(p.store)).toEqual([]);
  }, 60_000);

  it("a delivery already in the books leaves no confiscation, fine or capture", async () => {
    const s = await stopped(), { p, keeper, r, job } = s;
    const paid: EngineOutcome = { t: "money", key: s.b, eventId: `contract:${job.id}:delivered`, tick: r.tick, amount: job.pay, reason: "delivery", contractId: job.id };
    keeper.commit(r, [paid]);
    const before = s.trucker();
    keeper.commit(r, s.arrest());
    expect(keeper.stats).toMatchObject({ refused: 3 }); // (the bonus with it)
    expect(s.trucker()).toEqual(before);
    expect(p.world.contract(job.id)).toMatchObject({ status: "delivered" });
    expect(p.world.incident(s.caseId)).toBeNull();
    expect(auditLedger(p.store)).toEqual([]);
  }, 60_000);

  it("a wrongful arrest is on the officer's record and costs the driver nothing", async () => {
    const s = await stopped(false), { p, keeper, r, job } = s, before = s.trucker();
    const out = s.arrest();
    expect(out.map((o) => o.t)).toEqual(["arrest"]);
    keeper.commit(r, out); keeper.commit(r, out);
    expect(s.trucker()).toEqual(before);
    expect(p.world.contract(job.id)).toMatchObject({ status: "accepted" });
    expect(s.officer()).toMatchObject({ professionalReputation: -5 });
    expect(p.world.incident(s.caseId)).toMatchObject({ kind: "wrongful-arrest", status: "recorded", subjectAccountId: s.bob, contractId: null });
    // (an officer with nothing to take pays nothing: the statement shows it written off)
    expect(p.settlement.entriesFor(s.caseId)).toEqual([expect.objectContaining({ career: "officer", balance: "professional_reputation", amount: -5, reason: "wrongful arrest" })]);
    expect(auditLedger(p.store)).toEqual([]);
  }, 60_000);

  it("a duty statement (#72) adds up to the ledger and the stored balance, through a repeated arrest, a restart and the end of the shift", async () => {
    const s = await stopped(true, true), { p, keeper } = s, c = `a${s.cy}`;
    type Statement = { id: string; base: number; adjustment: number; total: number; reputation: number; endedMs: number | null };
    const book = (e: Engine, key: string) => (e.seatState(key) as unknown as { book: { shift: Statement | null; past: Statement[] } }).book;
    /** the statement against the books: every entry of the account, its stored balance, and the seat's own copy of it */
    const agree = (e: Engine, key: string, account: number) => {
      const b = book(e, key), st = b.shift ?? b.past[0]!, mine = p.settlement.entriesForAccount(account).filter((x) => x.career === "officer");
      const sum = (balance: string) => mine.filter((x) => x.balance === balance).reduce((n, x) => n + x.amount, 0), stored = p.careers.get(account)!.officer;
      expect({ funds: sum("funds"), reputation: sum("professional_reputation") }).toEqual({ funds: st.total, reputation: st.reputation });
      expect(stored).toMatchObject({ funds: st.total, professionalReputation: st.reputation });
      expect((e.seatState(key) as unknown as { officer: object }).officer).toMatchObject({ funds: st.total, reputation: st.reputation });
      return st;
    };
    const out = s.arrest();
    keeper.commit(s.r, out); keeper.commit(s.r, out);
    act(s.r, s.a, 2, { k: "arrest" }); keeper.commit(s.r, s.r.drainOutcomes());
    expect(agree(s.r, s.a, s.ada)).toMatchObject({ total: 150, reputation: 3 }); expect(agree(s.r, c, s.cy)).toMatchObject({ total: 150, reputation: 3 });
    expect(p.world.incident(s.caseId)).toMatchObject({ status: "paid" });
    // the server is lost: everything the older save would do again is in the books already
    const again = await engine({ seed: SEED, restore: keeper.restorePoint()! });
    again.connect(s.a, { name: "ada" });
    act(again, s.a, 1, { k: "arrest" }); act(again, s.a, 2, { k: "speed", n: 2 });
    for (let i = 0; i < 75; i++) again.step();
    const due = again.drainOutcomes();
    expect(due.map((o) => o.eventId)).toEqual([`duty:${book(again, s.a).shift!.id}:1`]);
    keeper.commit(again, due); keeper.commit(again, due); keeper.commit(again, out);
    expect(agree(again, s.a, s.ada)).toMatchObject({ base: 500, adjustment: 0, total: 650, reputation: 3 });
    // cyn never came back: no pay for that
    expect(agree(again, c, s.cy)).toMatchObject({ base: 0, total: 150 });
    // back at the desk, and off duty: the statement is closed, and stays as it is through another restart
    const cp = JSON.parse(JSON.stringify(again.checkpoint())) as EngineCheckpoint, a = (cp.seats as unknown as Seat[]).find((x) => x.key === s.a)!;
    a.pstate = "hq";
    const desk = await engine({ seed: SEED, restore: { checkpoint: cp, minTick: cp.tick } });
    desk.connect(s.a, { name: "ada" }); act(desk, s.a, 1, { k: "duty", on: false });
    keeper.commit(desk, desk.drainOutcomes());
    expect(p.careers.get(s.ada)!).toMatchObject({ role: "trucker", officer: { funds: 650 } });
    expect(agree(desk, s.a, s.ada).endedMs).not.toBeNull();
    const last = await engine({ seed: SEED, restore: keeper.restorePoint()! });
    expect(agree(last, s.a, s.ada)).toMatchObject({ total: 650 });
    expect(keeper.stats.refused).toBe(0); expect(auditLedger(p.store)).toEqual([]);
  }, 60_000);

  it("a complete inspection is on record for the officer, with nothing paid", async () => {
    const s = await stopped(false), { p, keeper, r } = s;
    const o: EngineOutcome = { t: "duty", key: s.a, eventId: `inspection:${s.caseId}:${s.a}`, tick: r.tick, entries: [], inspection: true };
    keeper.commit(r, [o]); keeper.commit(r, [o]);
    expect(p.world.incident(o.eventId)).toMatchObject({ kind: "inspection", status: "recorded", subjectAccountId: s.ada });
    expect(s.officer()).toMatchObject({ funds: 0, professionalReputation: 0 });
  }, 60_000);
});
