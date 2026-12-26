// An officer's career in the books (#73): work is counted from the ledger, and
// a promotion is kept once, only when the books bear it out, whatever is
// repeated and wherever the server is lost. The rules are in
// src/sim/career.test.ts, the desk in src/multiplayer/career.test.ts.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadEngine, type Engine, type EngineCheckpoint, type EngineFactory, type EngineOutcome } from "../src/net/engine.ts";
import { WorldKeeper } from "../src/net/keeper.ts";
import { auditLedger } from "../src/settlement.ts";
import { newAccount, openTest, tempDir, testConfig } from "./helpers.ts";

const ENGINE = join(import.meta.dirname, "../../dist-sim/engine.mjs");
const SEED = 5;
type Officer = { rank: number; reputation: number; funds: number; work: object };
interface Welcome { snap: { ev: { kind: string; desk?: { rank: string; career: { next: string | null; promoted?: string[]; goals: { id: string; have: number; need: number }[] } } }[] } }

describe("a career in the books", () => {
  let factory: EngineFactory | null = null;
  const engine = async (opts: Parameters<EngineFactory>[0]) => (factory ??= await loadEngine(ENGINE))(opts);

  /** ada, off duty, with the work and reputation Patrol Officer asks for in the ledger; `less`: one motorist short */
  async function career(less = false) {
    const p = await openTest(testConfig(tempDir()));
    await newAccount(p, "ada");
    const ada = p.store.get<{ id: number }>("SELECT id FROM accounts WHERE name = 'ada'")!.id, key = `a${ada}`, keeper = new WorldKeeper(p);
    const duty = (eventId: string, entries: { balance: "funds" | "reputation"; amount: number; reason: string }[], extra: object = {}) =>
      ({ t: "duty", key, eventId, tick: 1, entries, ...extra }) as EngineOutcome;
    const e = await engine({ seed: SEED });
    e.connect(key, { name: "ada", station: "kestrel" });
    const done: EngineOutcome[] = [
      ...[1, 2, 3, 4, 5, 6].map((n) => duty(`duty:${key}:0:${n}`, [{ balance: "funds", amount: 500, reason: "duty pay" }, { balance: "funds", amount: -50, reason: "conduct adjustment" }])),
      duty(`service:1:1:${key}`, [{ balance: "reputation", amount: 2, reason: "service: collision" }]),
      duty(`service:2:2:${key}`, [{ balance: "reputation", amount: 2, reason: less ? "service: traffic" : "service: stranded" }]),
      duty(`inspection:stop:1:1:${key}`, [], { inspection: true }), duty(`inspection:stop:2:2:${key}`, [], { inspection: true }),
      duty(`bump:${key}:5:7`, [{ balance: "funds", amount: -20, reason: "bump" }]),
    ];
    keeper.commit(e, done); keeper.commit(e, done);
    const profile = () => { const o = p.careers.get(ada)!.officer; return { name: "ada", officer: { rank: o.rank, reputation: o.professionalReputation, funds: o.funds, work: p.careers.work(ada) } }; };
    /** the world with ada standing at the HQ desk, as it would be saved */
    const atDesk = async (work: object = {}) => {
      const cp = JSON.parse(JSON.stringify(e.checkpoint())) as EngineCheckpoint, s = cp.seats[0] as unknown as { pstate: string; station: null; officer: Officer };
      Object.assign(s, { pstate: "hq", station: null, officer: { ...profile().officer, work: { ...profile().officer.work, ...work } } });
      const r = await engine({ seed: SEED, restore: { checkpoint: cp, minTick: cp.tick } });
      keeper.checkpoint(r, { kind: "active", fromMs: 0, toMs: r.worldMs() });
      return r;
    };
    const join = (r: Engine) => (r.connect(key, profile()) as Welcome).snap.ev.filter((x) => x.kind === "hqDesk").pop()!.desk!;
    return { p, ada, key, keeper, atDesk, join, profile, rank: () => p.careers.get(ada)!.officer.rank, out: (r: Engine) => { r.step(); return r.drainOutcomes(); } };
  }

  it("counts each piece of work once from the ledger, and the world resumes with the same count", async () => {
    const s = await career();
    const work = { salary: 3000, inspections: 2, motorists: 1, collisions: 1, captures: 0 };
    expect(s.p.careers.work(s.ada)).toEqual(work);
    await s.atDesk();
    expect((s.keeper.restorePoint()!.checkpoint.seats[0] as unknown as { officer: Officer }).officer).toEqual({ rank: 0, reputation: 4, funds: 2680, work });
  }, 60_000);

  it("keeps a promotion once with a record of it, however often it is reported, and it survives a restart", async () => {
    const s = await career(), r = await s.atDesk();
    expect(s.join(r)).toMatchObject({ rank: "Patrol Officer", career: { next: "Senior Patrol Officer", promoted: ["Patrol Officer"] } });
    const out = s.out(r);
    expect(out.map((o) => o.eventId)).toEqual([`rank:${s.key}:1`]);
    s.keeper.commit(r, out); s.keeper.commit(r, out);
    expect(s.keeper.stats.refused).toBe(0); expect(s.rank()).toBe(1);
    expect(s.p.world.incident(`rank:${s.key}:1`)).toMatchObject({ kind: "promotion", status: "recorded", subjectAccountId: s.ada });
    const again = await engine({ seed: SEED, restore: s.keeper.restorePoint()! });
    expect(s.join(again)).toMatchObject({ rank: "Patrol Officer" }); expect(s.out(again)).toEqual([]);
    expect(auditLedger(s.p.store)).toEqual([]);
  }, 60_000);

  it("a server lost before it was committed gives it again on returning to the desk, and the lost report changes nothing", async () => {
    const s = await career(), r = await s.atDesk(); s.join(r); const lost = s.out(r);
    const again = await engine({ seed: SEED, restore: s.keeper.restorePoint()! });
    expect(s.rank()).toBe(0);
    expect(s.join(again).career.promoted).toEqual(["Patrol Officer"]);
    s.keeper.commit(again, s.out(again)); s.keeper.commit(again, lost);
    expect(s.rank()).toBe(1); expect(s.keeper.stats.refused).toBe(0);
  }, 60_000);

  it("refuses one the books do not bear out, or that skips a rank, and leaves the rank alone", async () => {
    const s = await career(true), r = await s.atDesk(), needs = { salary: 3000, reputation: 4, inspections: 2, motorists: 1, collisions: 1, captures: 0 };
    expect(s.join(r).career.goals).toContainEqual({ id: "motorists", have: 0, need: 1 }); expect(s.out(r)).toEqual([]);
    const refused: string[] = [], keeper = new WorldKeeper(s.p, { onRefused: (_o, err) => refused.push(err.message) });
    const claim = (rank: number, n: object = needs) => ({ t: "rank", key: s.key, eventId: `rank:${s.key}:${rank}`, tick: r.tick, rank, needs: n }) as EngineOutcome;
    keeper.commit(r, [claim(1)]); keeper.commit(r, [claim(2, { ...needs, motorists: 0 })]); keeper.commit(r, [claim(1, { ...needs, motorists: undefined })]);
    expect(refused[0]).toMatch(/has not earned rank 1: motorists 0 of 1/); expect(refused[1]).toMatch(/has rank 0: no promotion to 2/); expect(refused).toHaveLength(3);
    expect(s.rank()).toBe(0); expect(s.p.world.incident(`rank:${s.key}:1`)).toBeNull();
  }, 60_000);

  it("a world that counted more than the books hold gives the refused rank back, at the desk too", async () => {
    const s = await career(true), r = await s.atDesk({ motorists: 1 });
    expect(s.join(r).rank).toBe("Patrol Officer");
    const out = s.out(r); expect(out.map((o) => o.t)).toEqual(["rank"]);
    r.receive(s.key, JSON.stringify({ t: "ping", c: 1 }));
    s.keeper.commit(r, out);
    expect(s.keeper.stats.refused).toBe(1);
    expect((r.seatState(s.key) as unknown as { officer: Officer }).officer).toEqual(s.profile().officer);
    const told = (r.outbox(s.key, true) as { ev?: Welcome["snap"]["ev"] }[]).flatMap((m) => m.ev ?? []).filter((e) => e.kind === "hqDesk").pop()!.desk!;
    expect(told).toMatchObject({ rank: "Probationary Officer" }); expect(told.career).not.toHaveProperty("promoted");
    expect(s.out(r)).toEqual([]);
  }, 60_000);
});
