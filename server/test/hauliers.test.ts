// AI hauliers in the kept world (#59): a trip under way is part of the
// checkpoint, so a server lost in transit, or after the load has landed,
// resumes the same trip with the same books. A haulier has no account: nothing
// it does reaches the contracts table, the ledger or anybody's funds.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadEngine, type Engine } from "../src/net/engine.ts";
import { WorldKeeper } from "../src/net/keeper.ts";
import { auditLedger } from "../src/settlement.ts";
import { newAccount, openTest, tempDir, testConfig } from "./helpers.ts";

const ENGINE = join(import.meta.dirname, "../../dist-sim/engine.mjs");
const SEED = 5;
const HOUR = 3_600_000;

interface Fleet { fleet: { id: string; phase: string; to: string | null; contractId: string | null; trips: number; units: number }[] }
interface Books { contracts: { id: string; holder: string; status: string; to: string; commodity: string; qty: number }[] }
const systems = (e: Engine) => (e.worldState() as unknown as { systems: Record<string, unknown> }).systems;
const fleet = (e: Engine) => (systems(e).hauliers as Fleet).fleet;
/**
 * all that is kept but where a ship is: a resumed engine has put each trip back on the road at the point it had reached,
 * and each AI patrol unit (#62) likewise
 */
const kept = (e: Engine) => {
  const s = systems(e), patrols = s.patrols as { units: { place: unknown }[] };
  return { ...s, hauliers: fleet(e).map((h) => ({ ...h, place: null })), patrols: { ...patrols, units: patrols.units.map((u) => ({ ...u, place: null })) } };
};
const books = (e: Engine) => (systems(e).freight as Books).contracts;

describe("AI hauliers in the kept world", () => {
  it("resumes a named trip after the server is lost in transit and again after it arrives, landing its load once and paying nobody", async () => {
    const factory = await loadEngine(ENGINE);
    const p = await openTest(testConfig(tempDir()));
    await newAccount(p, "ada");
    const id = p.store.get<{ id: number }>("SELECT id FROM accounts WHERE name = ?", "ada")!.id;
    const funds = p.careers.get(id)!.trucker.funds;
    const keeper = new WorldKeeper(p);
    const e = factory({ seed: SEED });
    // hours with nobody on, a minute at a time as the host steps them, until a load is on the road
    const save = (w: Engine) => keeper.checkpoint(w, { kind: "quiet", fromMs: w.worldMs(), toMs: w.worldMs() });
    const until = (w: Engine, done: () => boolean) => { for (let i = 0; i < 24 * 60 && !done(); i++) w.quietStep(60_000); expect(done()).toBe(true); };
    until(e, () => books(e).some((c) => c.status === "loaded"));
    const c = books(e).find((x) => x.status === "loaded")!, h = fleet(e).find((x) => x.contractId === c.id)!;
    expect(c.holder).toBe(h.id);
    save(e);

    const r = factory({ seed: SEED, restore: keeper.restorePoint()! });
    expect(kept(r)).toEqual(kept(e));
    // both worlds, the lost one and the resumed one, go on to the same end
    r.quietStep(2 * HOUR);
    e.quietStep(2 * HOUR);
    expect(books(r).some((x) => x.id === c.id)).toBe(false);
    expect(systems(r).colonies).toEqual(systems(e).colonies);
    const trips = (w: Engine) => fleet(w).map((x) => [x.id, x.phase, x.trips, x.units]);
    expect(trips(r)).toEqual(trips(e));
    expect(fleet(r).find((x) => x.id === h.id)!.trips).toBeGreaterThan(h.trips);

    // lost again after it arrived: nothing lands a second time
    save(r);
    const again = factory({ seed: SEED, restore: keeper.restorePoint()! });
    expect(kept(again)).toEqual(kept(r));

    expect(again.drainOutcomes()).toEqual([]);
    expect(p.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM contracts")!.n).toBe(0);
    expect(p.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM settlements WHERE event_id LIKE 'contract:%'")!.n).toBe(0);
    expect(p.careers.get(id)!.trucker.funds).toBe(funds);
    expect(auditLedger(p.store)).toEqual([]);
  }, 60_000);
});
