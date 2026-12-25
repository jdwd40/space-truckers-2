import { describe, expect, it } from "vitest";
import { AccountError } from "../src/auth/accounts.ts";
import { hashPassword, needsRehash, verifyPassword } from "../src/auth/passwords.ts";
import { OWASP_ARGON2ID } from "../src/config.ts";
import { auditLedger } from "../src/settlement.ts";
import { INVITE, newAccount, offerWater, openTest, PASSWORD, restart, TestClock, testConfig } from "./helpers.ts";

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof AccountError) return err.code;
    throw err;
  }
  return "ok";
}

describe("account create, authenticate, resume and sign out", () => {
  it("creates a trucker docked at Harbor Prime with no contract and a separate officer career", async () => {
    const p = await openTest(testConfig());
    const s = await newAccount(p, "Ada");
    const r = p.accounts.resume(s.token)!;
    expect(r.accountId).toBe(s.accountId);
    expect(r.careers).toEqual({
      accountId: s.accountId,
      name: "Ada",
      role: "trucker",
      trucker: {
        funds: 250,
        legitReputation: 0,
        underworldReputation: 0,
        station: "harbor",
        vehicles: [{ id: `rig_${s.accountId}_1`, model: "starter" }],
        parkedRig: null,
      },
      officer: { funds: 0, professionalReputation: 0, rank: 0, issuedVehicle: null },
    });
    expect(p.world.contractsFor(s.accountId)).toEqual([]);
    // Opening funds are a ledger entry like every other change of money.
    expect(p.settlement.entriesForAccount(s.accountId)).toMatchObject([{ eventId: `account:${s.accountId}:opening-funds`, amount: 250 }]);
    expect(auditLedger(p.store)).toEqual([]);
  });

  it("needs the world's invite and valid details", async () => {
    const p = await openTest(testConfig());
    expect(await code(p.accounts.register({ invite: "wrong", name: "Ada", password: PASSWORD }))).toBe("invalid-invite");
    expect(await code(p.accounts.register({ invite: INVITE, name: "a", password: PASSWORD }))).toBe("invalid-name");
    expect(await code(p.accounts.register({ invite: INVITE, name: "Ada Lovelace", password: PASSWORD }))).toBe("invalid-name");
    expect(await code(p.accounts.register({ invite: INVITE, name: "Ada", password: "short" }))).toBe("invalid-password");
    expect(await code(p.accounts.register({ invite: INVITE, name: "Ada", password: "x".repeat(257) }))).toBe("invalid-password");
    expect(p.store.get("SELECT COUNT(*) AS n FROM accounts")).toEqual({ n: 0 });
  });

  it("refuses a taken name regardless of case, even when two registrations race", async () => {
    const p = await openTest(testConfig());
    const results = await Promise.all([
      code(p.accounts.register({ invite: INVITE, name: "Ada", password: PASSWORD })),
      code(p.accounts.register({ invite: INVITE, name: "ADA", password: PASSWORD })),
    ]);
    expect(results.sort()).toEqual(["name-taken", "ok"]);
    expect(await code(p.accounts.register({ invite: INVITE, name: "ada", password: PASSWORD }))).toBe("name-taken");
    expect(p.store.get("SELECT COUNT(*) AS n FROM trucker_careers")).toEqual({ n: 1 });
  });

  it("signs in by name and password and resumes the same careers after a restart", async () => {
    const config = testConfig();
    let p = await openTest(config);
    const created = await newAccount(p, "Ada");
    p = await restart(p, config);
    const s = await p.accounts.signIn({ name: "ada", password: PASSWORD });
    expect(s.accountId).toBe(created.accountId);
    expect(s.token).not.toBe(created.token);
    expect(p.accounts.resume(s.token)?.careers.trucker.funds).toBe(250);
    // The first login is still valid too.
    expect(p.accounts.resume(created.token)?.accountId).toBe(created.accountId);
  });

  it("gives the same answer for a wrong password and an unknown name", async () => {
    const p = await openTest(testConfig());
    await newAccount(p, "Ada");
    expect(await code(p.accounts.signIn({ name: "Ada", password: "wrong password" }))).toBe("invalid-credentials");
    expect(await code(p.accounts.signIn({ name: "Nobody", password: PASSWORD }))).toBe("invalid-credentials");
  });

  it("locks a name out after repeated failures until the lockout ends", async () => {
    const clock = new TestClock();
    const p = await openTest(testConfig(undefined, { signInMaxFailures: 3, signInLockoutSeconds: 60 }), { now: clock.now });
    await newAccount(p, "Ada");
    for (let i = 0; i < 3; i++) expect(await code(p.accounts.signIn({ name: "Ada", password: "wrong password" }))).toBe("invalid-credentials");
    expect(await code(p.accounts.signIn({ name: "Ada", password: PASSWORD }))).toBe("locked-out");
    clock.advance(61_000);
    expect(await code(p.accounts.signIn({ name: "Ada", password: PASSWORD }))).toBe("ok");
  });

  it("signs out one login without touching careers or obligations", async () => {
    const p = await openTest(testConfig());
    const a = await newAccount(p, "Ada");
    const other = await p.accounts.signIn({ name: "Ada", password: PASSWORD });
    offerWater(p);
    p.settlement.settle({
      eventId: "contract:c_water_1:accepted",
      worldTimeMs: 0,
      transitions: [{ entity: "contract", id: "c_water_1", from: "offered", to: "accepted", assignTo: a.accountId }],
    });
    p.accounts.signOut(a.token);
    p.accounts.signOut(a.token);
    expect(p.accounts.resume(a.token)).toBeNull();
    expect(p.accounts.resume(other.token)?.accountId).toBe(a.accountId);
    expect(p.world.contract("c_water_1")).toMatchObject({ status: "accepted", accountId: a.accountId });
    expect(p.careers.get(a.accountId)?.trucker.funds).toBe(250);
  });

  it("expires logins after their lifetime", async () => {
    const clock = new TestClock();
    const p = await openTest(testConfig(undefined, { loginSessionTtlSeconds: 60 }), { now: clock.now });
    const a = await newAccount(p, "Ada");
    clock.advance(59_000);
    expect(p.accounts.resume(a.token)).not.toBeNull();
    clock.advance(2_000);
    expect(p.accounts.resume(a.token)).toBeNull();
    expect(p.accounts.pruneSessions(0)).toBe(1);
  });

  it("stores neither the login token nor the password", async () => {
    const p = await openTest(testConfig());
    const a = await newAccount(p, "Ada");
    const dump = JSON.stringify(p.store.all("SELECT * FROM login_sessions")) + JSON.stringify(p.store.all("SELECT * FROM accounts"));
    expect(dump).not.toContain(a.token);
    expect(dump).not.toContain(PASSWORD);
    expect(p.store.get<{ password_hash: string }>("SELECT password_hash FROM accounts")?.password_hash).toMatch(/^\$argon2id\$v=19\$m=64,t=1,p=1\$/);
    expect(p.accounts.resume("not-a-real-token")).toBeNull();
    expect(p.accounts.resume("")).toBeNull();
  });

  it("hashes with OWASP's Argon2id minimum by default and upgrades weaker hashes at sign-in", async () => {
    const strong = await hashPassword(PASSWORD, OWASP_ARGON2ID);
    expect(strong).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword(PASSWORD, strong)).toBe(true);
    expect(await verifyPassword("wrong", strong)).toBe(false);
    expect(await verifyPassword(PASSWORD, "$argon2id$garbage")).toBe(false);
    expect(needsRehash(strong, OWASP_ARGON2ID)).toBe(false);

    const config = testConfig();
    let p = await openTest(config);
    await newAccount(p, "Ada");
    p.close();
    p = await openTest({ ...config, argon2: OWASP_ARGON2ID });
    await p.accounts.signIn({ name: "Ada", password: PASSWORD });
    const stored = p.store.get<{ password_hash: string }>("SELECT password_hash FROM accounts")!.password_hash;
    expect(stored).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await p.accounts.signIn({ name: "Ada", password: PASSWORD })).toHaveProperty("accountId");
  });
});
