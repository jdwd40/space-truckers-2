// Accounts: create (with the world's invite), sign in, resume, sign out.
// A login session is a random token held by the browser in an HttpOnly
// cookie (#34); the database keeps only its SHA-256.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { ServerConfig } from "../config.ts";
import type { CareerStore, Careers } from "../careers.ts";
import type { SettlementService } from "../settlement.ts";
import type { Store } from "../storage/sqlite.ts";
import type { WorldStore } from "../world.ts";
import { hashPassword, needsRehash, verifyPassword } from "./passwords.ts";

export type AccountErrorCode =
  | "invalid-invite"
  | "invalid-name"
  | "invalid-password"
  | "name-taken"
  | "invalid-credentials"
  | "locked-out";

export class AccountError extends Error {
  override name = "AccountError";
  readonly code: AccountErrorCode;
  constructor(code: AccountErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface SignedIn {
  readonly accountId: number;
  /** Goes into the login cookie only. Never log it or store it. */
  readonly token: string;
  readonly expiresAt: number;
}

export interface Resumed {
  readonly accountId: number;
  readonly careers: Careers;
}

export const NAME_RULE = /^[A-Za-z0-9_-]{3,20}$/;
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 256;

type AccountConfig = Pick<
  ServerConfig,
  | "inviteCode"
  | "loginSessionTtlSeconds"
  | "argon2"
  | "signInMaxFailures"
  | "signInLockoutSeconds"
  | "startingTruckerFunds"
  | "startStation"
>;

export class AccountService {
  readonly #store: Store;
  readonly #config: AccountConfig;
  readonly #careers: CareerStore;
  readonly #settlement: SettlementService;
  readonly #world: WorldStore;
  readonly #now: () => number;
  readonly #failures = new Map<string, { count: number; since: number }>();
  #dummyHash: Promise<string> | null = null;

  constructor(deps: {
    store: Store;
    config: AccountConfig;
    careers: CareerStore;
    settlement: SettlementService;
    world: WorldStore;
    now?: () => number;
  }) {
    this.#store = deps.store;
    this.#config = deps.config;
    this.#careers = deps.careers;
    this.#settlement = deps.settlement;
    this.#world = deps.world;
    this.#now = deps.now ?? Date.now;
  }

  /**
   * Creates an account with the world's invite code and signs it in. The new
   * account is a trucker docked at the start station with no contract, the
   * starting funds as its first ledger entry, and an empty officer career.
   */
  async register(input: { invite: string; name: string; password: string }): Promise<SignedIn> {
    if (!sameSecret(input.invite, this.#config.inviteCode)) throw new AccountError("invalid-invite", "that invite link is not valid");
    const name = input.name.trim();
    if (!NAME_RULE.test(name)) throw new AccountError("invalid-name", "names are 3–20 letters, digits, - or _");
    checkPassword(input.password);
    const key = name.toLowerCase();
    if (this.#store.get("SELECT 1 FROM accounts WHERE name_key = ?", key)) throw nameTaken();

    const passwordHash = await hashPassword(input.password, this.#config.argon2);
    const now = this.#now();
    let accountId: number;
    try {
      accountId = this.#store.transaction(() => {
        const id = this.#store.run(
          "INSERT INTO accounts (name, name_key, password_hash, created_at) VALUES (?, ?, ?, ?)",
          name,
          key,
          passwordHash,
          now,
        ).lastInsertRowid;
        const worldTimeMs = this.#world.worldTimeMs();
        this.#careers.createFor(id, this.#config.startStation, { id: `rig_${id}_1`, model: "starter" }, worldTimeMs);
        if (this.#config.startingTruckerFunds > 0) {
          this.#settlement.settleInTransaction({
            eventId: `account:${id}:opening-funds`,
            worldTimeMs,
            entries: [
              {
                accountId: id,
                career: "trucker",
                balance: "funds",
                amount: this.#config.startingTruckerFunds,
                reason: "opening funds",
                ref: { kind: "account", id: String(id) },
              },
            ],
          });
        }
        return id;
      });
    } catch (err) {
      // Two registrations for one name can both pass the early check; the UNIQUE index decides.
      if (String((err as Error).message).includes("UNIQUE constraint failed: accounts.name_key")) throw nameTaken();
      throw err;
    }
    return this.#startSession(accountId);
  }

  async signIn(input: { name: string; password: string }): Promise<SignedIn> {
    const key = input.name.trim().toLowerCase();
    const now = this.#now();
    const lock = this.#failures.get(key);
    if (lock && now - lock.since >= this.#config.signInLockoutSeconds * 1000) this.#failures.delete(key);
    if ((this.#failures.get(key)?.count ?? 0) >= this.#config.signInMaxFailures) {
      throw new AccountError("locked-out", "too many failed sign-ins; try again later");
    }

    const row = this.#store.get<{ id: number; password_hash: string }>(
      "SELECT id, password_hash FROM accounts WHERE name_key = ?",
      key,
    );
    // An unknown name costs the same Argon2 work as a known one.
    const ok =
      typeof input.password === "string" &&
      input.password.length <= PASSWORD_MAX &&
      (await verifyPassword(input.password, row?.password_hash ?? (await this.#dummy())));
    if (!row || !ok) {
      const f = this.#failures.get(key) ?? { count: 0, since: now };
      this.#failures.set(key, { count: f.count + 1, since: f.since });
      throw new AccountError("invalid-credentials", "name or password is wrong");
    }
    this.#failures.delete(key);

    if (needsRehash(row.password_hash, this.#config.argon2)) {
      const upgraded = await hashPassword(input.password, this.#config.argon2);
      this.#store.run("UPDATE accounts SET password_hash = ? WHERE id = ? AND password_hash = ?", upgraded, row.id, row.password_hash);
    }
    return this.#startSession(row.id);
  }

  /** The account a login token belongs to, or null if it is unknown, expired or signed out. */
  accountForToken(token: string | null | undefined): number | null {
    if (!token) return null;
    const row = this.#store.get<{ account_id: number }>(
      "SELECT account_id FROM login_sessions WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?",
      tokenHash(token),
      this.#now(),
    );
    return row?.account_id ?? null;
  }

  /** Resumes the same careers for a returning login, or null if the token is not valid. */
  resume(token: string | null | undefined): Resumed | null {
    const accountId = this.accountForToken(token);
    if (accountId === null) return null;
    const careers = this.#careers.get(accountId);
    return careers ? { accountId, careers } : null;
  }

  /** Ends this login session. Safe to repeat. Careers and obligations are untouched (ADR 0002). */
  signOut(token: string | null | undefined): void {
    if (!token) return;
    this.#store.run("UPDATE login_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL", this.#now(), tokenHash(token));
  }

  /** Deletes login sessions that expired or were signed out more than `olderThanMs` ago. */
  pruneSessions(olderThanMs = 7 * 24 * 3600 * 1000): number {
    const cutoff = this.#now() - olderThanMs;
    return this.#store.run(
      "DELETE FROM login_sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)",
      cutoff,
      cutoff,
    ).changes;
  }

  #startSession(accountId: number): SignedIn {
    const token = randomBytes(32).toString("base64url");
    const now = this.#now();
    const expiresAt = now + this.#config.loginSessionTtlSeconds * 1000;
    this.#store.run(
      "INSERT INTO login_sessions (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      tokenHash(token),
      accountId,
      now,
      expiresAt,
    );
    return { accountId, token, expiresAt };
  }

  #dummy(): Promise<string> {
    this.#dummyHash ??= hashPassword(randomBytes(16).toString("hex"), this.#config.argon2);
    return this.#dummyHash;
  }
}

function checkPassword(password: unknown): void {
  if (typeof password !== "string" || password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    throw new AccountError("invalid-password", `passwords are ${PASSWORD_MIN}–${PASSWORD_MAX} characters`);
  }
}

function nameTaken(): AccountError {
  return new AccountError("name-taken", "that name is taken");
}

function tokenHash(token: string): Uint8Array {
  return createHash("sha256").update(token).digest();
}

/** Compares secrets in constant time regardless of length. */
function sameSecret(given: unknown, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b) && expected.length > 0;
}
