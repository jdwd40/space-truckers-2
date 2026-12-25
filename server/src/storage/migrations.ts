// Versioned schema migrations. Rules:
// - Never edit or reorder a migration that has shipped: its checksum is
//   recorded, and the server refuses a database whose history differs.
// - Add a new version instead. Each one is plain SQL so the checksum covers
//   everything it does, including data backfills.
// - Each runs in its own transaction with its schema_migrations row, so a
//   crash leaves the previous version intact.
// Times: *_world_ms columns are world time (ADR 0002); *_at columns are real
// Unix milliseconds and are used only for logins and audit.

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "accounts and login sessions",
    sql: `
      CREATE TABLE accounts (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        name_key TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;

      -- Only a SHA-256 of each login token is stored, so a copy of the
      -- database cannot be used to sign in.
      CREATE TABLE login_sessions (
        token_hash BLOB PRIMARY KEY,
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER
      ) STRICT;
      CREATE INDEX login_sessions_account ON login_sessions(account_id);
    `,
  },
  {
    version: 2,
    name: "world, careers, obligations and the ledger",
    sql: `
      CREATE TABLE world (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        world_time_ms INTEGER NOT NULL DEFAULT 0 CHECK (world_time_ms >= 0),
        -- Positions and traffic. May rewind by one checkpoint interval;
        -- committed outcomes never live here.
        checkpoint TEXT,
        checkpoint_world_ms INTEGER
      ) STRICT;
      INSERT INTO world (id) VALUES (1);

      ALTER TABLE accounts ADD COLUMN role TEXT NOT NULL DEFAULT 'trucker'
        CHECK (role IN ('trucker', 'officer'));

      -- Balances are only ever changed together with a ledger entry.
      CREATE TABLE trucker_careers (
        account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
        funds INTEGER NOT NULL DEFAULT 0,
        legit_reputation INTEGER NOT NULL DEFAULT 0,
        underworld_reputation INTEGER NOT NULL DEFAULT 0,
        station TEXT,
        parked_rig TEXT
      ) STRICT;

      -- Officer pay is a separate wallet. Officers drive issued department
      -- vehicles; there is no owned police car.
      CREATE TABLE officer_careers (
        account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
        funds INTEGER NOT NULL DEFAULT 0,
        professional_reputation INTEGER NOT NULL DEFAULT 0,
        rank INTEGER NOT NULL DEFAULT 0 CHECK (rank >= 0),
        issued_vehicle TEXT
      ) STRICT;

      CREATE TABLE trucker_vehicles (
        id TEXT PRIMARY KEY,
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        model TEXT NOT NULL,
        acquired_world_ms INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX trucker_vehicles_account ON trucker_vehicles(account_id);

      -- Contracts and incidents carry stable identifiers issued by the
      -- authority. Status vocabularies belong to the game rules, so they are
      -- not constrained here; settlements guard each change by its from-status.
      CREATE TABLE contracts (
        id TEXT PRIMARY KEY,
        account_id INTEGER REFERENCES accounts(id),
        status TEXT NOT NULL,
        depot_station TEXT NOT NULL,
        destination_station TEXT NOT NULL,
        cargo TEXT NOT NULL,
        quantity INTEGER NOT NULL CHECK (quantity > 0),
        quoted_pay INTEGER NOT NULL CHECK (quoted_pay >= 0),
        legality TEXT NOT NULL DEFAULT 'legit' CHECK (legality IN ('legit', 'underworld')),
        offered_world_ms INTEGER NOT NULL,
        deadline_world_ms INTEGER,
        version INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX contracts_account ON contracts(account_id, status);

      CREATE TABLE incidents (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        subject_account_id INTEGER REFERENCES accounts(id),
        contract_id TEXT REFERENCES contracts(id),
        opened_world_ms INTEGER NOT NULL,
        version INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX incidents_subject ON incidents(subject_account_id, status);

      -- One row per one-time event. The primary key is what stops a payout
      -- or deduction being applied twice.
      CREATE TABLE settlements (
        event_id TEXT PRIMARY KEY,
        digest TEXT NOT NULL,
        world_time_ms INTEGER NOT NULL,
        applied_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE ledger_entries (
        id INTEGER PRIMARY KEY,
        event_id TEXT NOT NULL REFERENCES settlements(event_id),
        seq INTEGER NOT NULL,
        account_id INTEGER NOT NULL REFERENCES accounts(id),
        career TEXT NOT NULL,
        balance TEXT NOT NULL,
        amount INTEGER NOT NULL CHECK (amount <> 0),
        reason TEXT NOT NULL,
        ref_kind TEXT CHECK (ref_kind IN ('contract', 'incident', 'account')),
        ref_id TEXT,
        world_time_ms INTEGER NOT NULL,
        UNIQUE (event_id, seq),
        CHECK (
          (career = 'trucker' AND balance IN ('funds', 'legit_reputation', 'underworld_reputation'))
          OR (career = 'officer' AND balance IN ('funds', 'professional_reputation'))
        )
      ) STRICT;
      CREATE INDEX ledger_entries_account ON ledger_entries(account_id, id);

      -- Careers for accounts created before this version: a trucker docked
      -- at Harbor Prime with an empty officer career.
      INSERT INTO trucker_careers (account_id, station) SELECT id, 'harbor' FROM accounts;
      INSERT INTO officer_careers (account_id) SELECT id FROM accounts;
    `,
  },
  {
    version: 3,
    name: "command receipts",
    sql: `
      -- The stored response to each account-bound command, so a repeated
      -- request returns the first answer instead of acting again.
      CREATE TABLE command_receipts (
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        command TEXT NOT NULL,
        digest TEXT NOT NULL,
        response TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, request_id)
      ) STRICT;
    `,
  },
  {
    version: 4,
    name: "persistent world seats and steps",
    sql: `
      -- Each account's seat in the persistent world as last kept (#49): where
      -- its rig is, what it carries and owes, and its grace period. Saved with
      -- every outcome and disconnect as it happens, and with every checkpoint.
      -- rev only grows; the newest copy wins.
      CREATE TABLE world_players (
        account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
        rev INTEGER NOT NULL,
        state TEXT NOT NULL,
        world_ms INTEGER NOT NULL
      ) STRICT;

      -- The last step applied to the world with its checkpoint: 'active'
      -- (full-rate ticks), 'quiet' (one step for an empty period), 'catch-up'
      -- (downtime policy after a restart) or 'restore'. catchup_after_ms is the
      -- checkpoint a downtime catch-up was applied after, so it applies once.
      ALTER TABLE world ADD COLUMN checkpoint_wall_at INTEGER;
      ALTER TABLE world ADD COLUMN last_step TEXT;
      ALTER TABLE world ADD COLUMN last_step_from_ms INTEGER;
      ALTER TABLE world ADD COLUMN last_step_to_ms INTEGER;
      ALTER TABLE world ADD COLUMN catchup_after_ms INTEGER;
    `,
  },
];
