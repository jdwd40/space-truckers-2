// The only module that imports node:sqlite (#34). Everything else talks to
// Store, so better-sqlite3 could replace the driver here alone.
import { DatabaseSync, backup as sqliteBackup, type StatementSync } from "node:sqlite";
import { closeSync, copyFileSync, existsSync, fsyncSync, openSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";

export type SqlParam = null | number | bigint | string | Uint8Array;

export class TransactionError extends Error {
  override name = "TransactionError";
}

export class Store {
  readonly path: string;
  #db: DatabaseSync;
  #statements = new Map<string, StatementSync>();
  #inTransaction = false;
  #savepoints = 0;

  /** `readOnly` looks at a finished copy: nothing is created beside it and nothing is changed. */
  constructor(path: string, opts: { readonly readOnly?: boolean } = {}) {
    this.path = path;
    this.#db = new DatabaseSync(path, { readOnly: opts.readOnly ?? false });
    if (opts.readOnly) return;
    // WAL lets readers run beside the writer. synchronous=FULL makes a
    // committed ledger entry survive power loss, not only a process crash.
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
  }

  get inTransaction(): boolean {
    return this.#inTransaction;
  }

  exec(sql: string): void {
    this.#db.exec(sql);
  }

  run(sql: string, ...params: SqlParam[]): { changes: number; lastInsertRowid: number } {
    const r = this.#prepare(sql).run(...params);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  get<T>(sql: string, ...params: SqlParam[]): T | undefined {
    return this.#prepare(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: SqlParam[]): T[] {
    return this.#prepare(sql).all(...params) as T[];
  }

  /**
   * Runs fn inside one write transaction. BEGIN IMMEDIATE takes the write
   * lock up front, so two writers never interleave a read-check-write. Any
   * throw rolls everything back. fn must be synchronous: an await inside a
   * transaction would let other work join it.
   */
  transaction<T>(fn: () => T): T {
    if (this.#inTransaction) throw new TransactionError("transactions do not nest");
    this.#db.exec("BEGIN IMMEDIATE");
    this.#inTransaction = true;
    try {
      const result = fn();
      if (result instanceof Promise) throw new TransactionError("transaction body must be synchronous");
      this.#db.exec("COMMIT");
      return result;
    } catch (err) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw err;
    } finally {
      this.#inTransaction = false;
    }
  }

  /**
   * Runs fn inside the open transaction as one unit: if fn throws, only its
   * own writes are undone and the caller's transaction carries on intact.
   */
  savepoint<T>(fn: () => T): T {
    if (!this.#inTransaction) throw new TransactionError("savepoint needs an open transaction");
    const name = `sp${++this.#savepoints}`;
    this.#db.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      this.#db.exec(`RELEASE ${name}`);
      return result;
    } catch (err) {
      this.#db.exec(`ROLLBACK TO ${name}`);
      this.#db.exec(`RELEASE ${name}`);
      throw err;
    } finally {
      this.#savepoints--;
    }
  }

  integrityCheck(): string {
    const row = this.get<{ integrity_check: string }>("PRAGMA integrity_check");
    return row?.integrity_check ?? "no result";
  }

  /** Online, consistent copy of the database, safe while the server runs. */
  async backupTo(target: string): Promise<void> {
    if (this.#inTransaction) throw new TransactionError("cannot back up inside a transaction");
    await sqliteBackup(this.#db, target);
  }

  close(): void {
    this.#statements.clear();
    if (this.#db.isOpen) this.#db.close();
  }

  #prepare(sql: string): StatementSync {
    let st = this.#statements.get(sql);
    if (!st) {
      st = this.#db.prepare(sql);
      this.#statements.set(sql, st);
    }
    return st;
  }
}

/**
 * A consistent copy of a database another process may be using (#74), as one
 * self-contained file. It is copied in a single step, so a busy writer cannot
 * keep starting it over.
 */
export async function backupFile(source: string, target: string): Promise<void> {
  if (!existsSync(source)) throw new Error(`database not found: ${source}`);
  const from = new DatabaseSync(source, { readOnly: true });
  try {
    await sqliteBackup(from, target, { rate: 1_000_000 });
  } finally {
    from.close();
  }
  const copy = new DatabaseSync(target);
  try {
    copy.exec("PRAGMA journal_mode = DELETE");
  } finally {
    copy.close();
  }
  fsyncFile(target);
}

/**
 * First step of a restore: copies a backup to a staging file beside target,
 * after checking that it is an intact SQLite database with a migration
 * history. The live database is not touched. The caller validates the
 * staged copy fully (migrations, references, ledger) before installStaged.
 */
export function stageBackup(backupPath: string, target: string): string {
  if (!existsSync(backupPath)) throw new Error(`backup not found: ${backupPath}`);
  const check = new DatabaseSync(backupPath, { readOnly: true });
  try {
    const ok = check.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    if (ok.integrity_check !== "ok") throw new Error(`backup failed integrity check: ${ok.integrity_check}`);
    const migrations = check.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
    if (!migrations) throw new Error("backup is not a Space Truckers server database");
  } finally {
    check.close();
  }
  const staging = `${target}.restoring`;
  discardStaged(staging);
  copyFileSync(backupPath, staging);
  fsyncFile(staging);
  return staging;
}

/** Removes a staged copy and its journal files. */
export function discardStaged(staging: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(staging + suffix, { force: true });
}

const IN_USE = "the live database is still in use; stop the server before restoring";

/**
 * Last step of a restore: makes a validated staged database the live one.
 * The server must have closed target. Committed WAL frames of the live
 * database are checkpointed into it first, and a full copy of it is kept at
 * keepPreviousAs (when given). The staged file is then renamed over target in one step,
 * so a crash leaves either the old database or the restored one.
 */
export function installStaged(staging: string, target: string, keepPreviousAs: string | null): void {
  if (existsSync(target)) {
    const live = new DatabaseSync(target);
    try {
      const r = live.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number } | undefined;
      if (r && r.busy !== 0) throw new Error(IN_USE);
      // the checkpoint succeeds beside an idle server; leaving WAL mode needs every other connection gone
      try {
        live.exec("PRAGMA journal_mode = DELETE");
      } catch (err) {
        throw new Error(IN_USE, { cause: err });
      }
    } finally {
      live.close();
    }
    if (keepPreviousAs) {
      copyFileSync(target, keepPreviousAs);
      fsyncFile(keepPreviousAs);
    }
  }
  // The live WAL is empty after the checkpoint; it must not be replayed onto the restored file.
  for (const side of ["-wal", "-shm"]) rmSync(target + side, { force: true });
  renameSync(staging, target);
  fsyncFile(dirname(target));
}

function fsyncFile(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
