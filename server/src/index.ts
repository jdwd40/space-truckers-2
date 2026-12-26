// Opens the durable store and wires the account, career and settlement
// services that the authority (#48) will call.
import { existsSync, statSync } from "node:fs";
import type { ServerConfig } from "./config.ts";
import { AccountService } from "./auth/accounts.ts";
import { CareerStore } from "./careers.ts";
import { CommandGateway, type CommandHandler } from "./commands.ts";
import { auditLedger, SettlementService, type SettlementHooks } from "./settlement.ts";
import { currentVersion, latestVersion, migrate, type MigrationReport } from "./storage/migrate.ts";
import { discardStaged, installStaged, stageBackup, Store } from "./storage/sqlite.ts";
import { WorldStore } from "./world.ts";

export interface Persistence {
  readonly store: Store;
  readonly accounts: AccountService;
  readonly careers: CareerStore;
  readonly settlement: SettlementService;
  readonly world: WorldStore;
  readonly commands: CommandGateway;
  readonly migration: MigrationReport;
  /** Path of the copy taken before migrating, if one was taken. */
  readonly preMigrationBackup: string | null;
  backupTo(path: string): Promise<void>;
  close(): void;
}

export class IntegrityError extends Error {
  override name = "IntegrityError";
}

export interface OpenOptions {
  readonly now?: () => number;
  readonly settlementHooks?: SettlementHooks;
  readonly handlers?: Readonly<Record<string, CommandHandler>>;
}

export async function openPersistence(config: ServerConfig, opts: OpenOptions = {}): Promise<Persistence> {
  const existed = existsSync(config.databasePath) && statSync(config.databasePath).size > 0;
  const store = new Store(config.databasePath);
  try {
    let preMigrationBackup: string | null = null;
    const from = currentVersion(store);
    if (existed && config.backupBeforeMigrate && from > 0 && from < latestVersion()) {
      preMigrationBackup = `${config.databasePath}.v${from}-${(opts.now ?? Date.now)()}.bak`;
      await store.backupTo(preMigrationBackup);
    }
    const migration = migrate(store, { now: opts.now });
    checkIntegrity(store);

    const settlement = new SettlementService(store, { hooks: opts.settlementHooks, now: opts.now });
    const careers = new CareerStore(store);
    const world = new WorldStore(store);
    const accounts = new AccountService({ store, config, careers, settlement, world, now: opts.now });
    const commands = new CommandGateway({ accounts, store, careers, settlement, world, handlers: opts.handlers, now: opts.now });
    return {
      store,
      accounts,
      careers,
      settlement,
      world,
      commands,
      migration,
      preMigrationBackup,
      backupTo: (path) => store.backupTo(path),
      close: () => store.close(),
    };
  } catch (err) {
    store.close();
    throw err;
  }
}

export interface Restored extends Persistence {
  /** Full copy of the database the restore replaced, or null if there was none. */
  readonly replacedDatabaseCopy: string | null;
}

/**
 * Replaces the database with a backup and opens it. The caller closes the
 * running persistence first.
 *
 * The backup is copied to a staging file and validated there exactly as an
 * open would: integrity, migration history (migrating it forward if it is
 * older), references and the ledger audit. Only a staged copy that passes
 * is installed, and the replaced database is kept beside it. If anything is
 * rejected, the live database and its WAL are left exactly as they were.
 *
 * Anything settled after the backup was taken is gone, so the authority must
 * replay those events; settlement IDs make that safe because each applies once.
 */
export async function restoreAndOpen(backupPath: string, config: ServerConfig, opts: OpenOptions = {}): Promise<Restored> {
  const target = config.databasePath;
  const staging = stageBackup(backupPath, target);
  let replacedDatabaseCopy: string | null = null;
  try {
    const staged = new Store(staging);
    try {
      if (currentVersion(staged) === 0) throw new IntegrityError("backup has no schema history");
      migrate(staged, { now: opts.now });
      checkIntegrity(staged);
    } finally {
      staged.close();
    }
    if (existsSync(target)) replacedDatabaseCopy = `${target}.before-restore-${(opts.now ?? Date.now)()}.bak`;
    installStaged(staging, target, replacedDatabaseCopy);
  } catch (err) {
    discardStaged(staging);
    throw err;
  }
  const p = await openPersistence({ ...config, backupBeforeMigrate: false }, opts);
  return { ...p, replacedDatabaseCopy };
}

export function checkIntegrity(store: Store): void {
  const integrity = store.integrityCheck();
  if (integrity !== "ok") throw new IntegrityError(`database integrity check failed: ${integrity}`);
  const fk = store.all("PRAGMA foreign_key_check");
  if (fk.length) throw new IntegrityError(`database has ${fk.length} broken references`);
  const books = auditLedger(store);
  if (books.length) throw new IntegrityError(`career balances do not match the ledger: ${books.join("; ")}`);
}

export { loadConfig, type ServerConfig } from "./config.ts";
export { AccountError } from "./auth/accounts.ts";
export { LOGIN_COOKIE, loginCookie, clearedLoginCookie, readLoginCookie, originAllowed } from "./auth/http.ts";
export { CommandRefused, type CommandEnvelope, type CommandResponse, type CommandHandler } from "./commands.ts";
export { SettlementError, auditLedger, type SettlementRequest, type SettlementResult } from "./settlement.ts";
export { stableId } from "./world.ts";
