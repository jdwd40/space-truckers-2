# Game server: accounts, careers and settlement

Durable storage for the persistent world ([#47](https://github.com/jdwd40/space-truckers-2/issues/47)), following the stack in [#34](https://github.com/jdwd40/space-truckers-2/issues/34) and [ADR 0002](../docs/adr/0002-persistent-world.md). [#48](https://github.com/jdwd40/space-truckers-2/issues/48) puts the WebSocket authority in front of it (`src/net/`, see [docs/multiplayer.md](../docs/multiplayer.md)). Terms follow [GLOSSARY.md](../GLOSSARY.md).

## Runtime

| | Server | Game |
| --- | --- | --- |
| Node | **26** (`node:sqlite`, `crypto.argon2` from 24.7, type stripping) | 22 in CI; any modern browser at run time |
| Checks | `npm run typecheck:server`, `npm run test:server` | `npm test`, `npm run typecheck`, `npm run build` |
| CI job | `server` (Node 26) | `verify` (Node 22, unchanged) |

The game's `npm test` excludes `server/`, so the Node 22 job is unaffected. The server is written in erasable TypeScript only (`erasableSyntaxOnly`) with `.ts` import paths, so Node 26 runs it with no build step. Its one runtime dependency is `ws` (the WebSocket transport chosen in #34).

The world the authority runs is the game's own simulation, bundled by `npm run server:engine` into `dist-sim/engine.mjs` and loaded by path (`src/net/engine.ts`): the server imports nothing from the game's sources, and the browser predicts exactly the rules the server applies. `npm run test:server` builds the bundle first.

## Layout

| File | What it owns |
| --- | --- |
| `src/storage/sqlite.ts` | The only `node:sqlite` import. `Store` (transactions, savepoints, online backup) and `restoreBackup`. |
| `src/storage/migrations.ts`, `migrate.ts` | Versioned schema and the runner. |
| `src/auth/accounts.ts`, `passwords.ts`, `http.ts` | Register, sign in, resume, sign out; Argon2id; login cookie and Origin checks. |
| `src/careers.ts` | Read side of the trucker and officer careers. |
| `src/settlement.ts` | One-time settlement and the ledger audit. |
| `src/world.ts` | World time, checkpoint, kept seats, contracts and incidents with stable IDs. |
| `src/commands.ts` | Account-bound commands with stored receipts. |
| `src/index.ts` | `openPersistence(config)` and `restoreAndOpen(backup, config)`. |
| `src/ops.ts` | The operator's commands: `backup`, `check`, `restore` (#74, [docs/operations.md](../docs/operations.md)). |
| `src/net/gateway.ts` | Sign-in endpoints, the `/ws` upgrade (Origin + login cookie), static files for local trials. |
| `src/net/host.ts` | The real-time loop, one connection per account, capacity with grace periods, heartbeat timeout, slow-reader shedding; active and quiet modes (#49). |
| `src/net/keeper.ts` | The persistent world in the database: outcomes committed once, seats, checkpoints, restore, the downtime catch-up (#49). |
| `bench/lifecycle.ts` | CPU, memory, quiet-step, checkpoint and wake measurements (`node --expose-gc server/bench/lifecycle.ts`). |
| `src/net/engine.ts`, `config.ts`, `main.ts` | Loading the bundled engine, network settings, the entry point. |

## What is stored

- **Accounts** with a unique case-insensitive name, an Argon2id hash and a `role` (trucker or officer; new accounts are truckers).
- **Login sessions**: only the SHA-256 of each random 256-bit token, with expiry and sign-out time. Signing out ends that login only; it never touches careers or obligations.
- **Trucker career**: funds, legitimate and underworld reputation, docked station, parked rig, and owned vehicles (`trucker_vehicles`). A new account starts docked at Harbor Prime (`harbor`) with 250 funds, as in solo, and no contract.
- **Officer career**: separate spendable funds, professional reputation, rank and the department vehicle issued for the current shift. There is no owned police car. A shift starts and ends only at the Police HQ desk (#60, `docs/multiplayer.md`): `CareerStore.changeRole` sets the role, the issued vehicle and the parked rig together, and refuses a change the stored career contradicts. The world keeper commits each change as a `role` outcome with the seat that carries the duty (`changeRoleInTransaction`).
- **Contracts** with stable IDs, the recorded departure depot, destination, cargo, quantity, quoted pay, legality, and world-time offer and deadline. **Incidents** with stable IDs, kind, status, subject and contract. Status words belong to the game rules and are not constrained by the schema.
- **World**: world time (only moves forward) and the latest checkpoint of positions and traffic.
- **Settlements and ledger entries**, and **command receipts**.

Offline solo data stays on the player's device: the server never reads `spacetrucker-v1`, imports browser code or stores analytics (`test/boundary.test.ts` checks this).

## Settlement: exactly once

A state change and the ledger entries it causes commit together through `SettlementService.settle`:

1. `BEGIN IMMEDIATE` takes the write lock before anything is read, so two writers cannot both pass a check.
2. The event ID is looked up. If it was settled with the same contents, the stored entries are returned as `already-applied` and nothing changes. The same ID with different contents is a `conflict`.
3. A `settlements` row is inserted; its primary key is the final guard against a double payout.
4. Each transition runs `UPDATE … WHERE id = ? AND status = <from>`; anything other than one changed row is a `stale-transition`.
5. Each entry updates its career balance and inserts a ledger row.
6. `COMMIT`. Any error at any step rolls the whole settlement back. Inside a larger transaction it runs in a savepoint, so a caller that catches the error keeps its own writes and none of the settlement's.

**Event IDs name the game event, not the request or the caller**: `contract:<id>:accepted`, `contract:<id>:delivered`, `incident:<id>:inspection`, `account:<id>:opening-funds`. A repeated request, a client reconnecting mid-settlement, two officers reporting the same inspection, or the authority replaying after a restart all send the same ID and apply once. If two different events race for the same contract or incident, the from-status guard lets only the first through.

Balances are a cache of the ledger: `auditLedger` checks every balance against the sum of its entries, and the server refuses to open a database where they disagree.

Account-bound commands (`CommandGateway.handle(loginToken, envelope)`) always act for the account of the login that sent them; a payload naming an account is refused. A state-changing command stores its response under `(account, requestId)` in the same transaction, so a resend returns the first answer. A refused command keeps nothing and can be retried.

## Migrations

- Numbered from 1 with no gaps, plain SQL, each run in its own transaction with its `schema_migrations` row (version, name, SHA-256 of the SQL) and `PRAGMA user_version`. A crash or a failing statement leaves the previous version.
- The server refuses to start on a database from a newer server or whose applied migrations differ from the shipped ones. Never edit a shipped migration; add the next version.
- Before upgrading an existing database it takes an online backup next to it (`<db>.v<from>-<time>.bak`; turn off with `ST_BACKUP_BEFORE_MIGRATE=0`).
- On every open it runs `PRAGMA integrity_check`, `PRAGMA foreign_key_check` and the ledger audit.

Current versions: 1 accounts and login sessions; 2 world, careers, obligations and the ledger (with a backfill of careers for older accounts); 3 command receipts; 4 persistent world seats and steps.

## Durability, backup and restore

Deploying, watching and recovering a server, step by step: [docs/operations.md](../docs/operations.md) (#74).

- WAL journal with `synchronous=FULL`, so a committed ledger entry survives power loss as well as a killed process.
- `persistence.backupTo(path)` takes a consistent online copy while the server runs.
- To restore: stop the server, then run `node server/src/ops.ts restore <file>` (`restoreAndOpen(backup, config)`); it is refused while a server has the database open. It copies the backup to a staging file and validates the copy as fully as an open would: integrity, migration history (an older backup is migrated forward; a newer or edited history is refused), references and the ledger audit. Only a staged copy that passes is installed. Before installing, the live database's committed WAL is checkpointed and a full copy is kept (`<db>.before-restore-<time>.bak`). The copy is then renamed over the live file in one step. A rejected backup leaves the live database and its WAL as they were.
- Everything settled after the backup was taken is gone, and so are logins made after it. The authority replays the events it still holds, and each applies once.

## Configuration

| Variable | Default | Notes |
| --- | --- | --- |
| `ST_DB_PATH` | required | SQLite file in the durable state directory (#42) |
| `ST_INVITE_CODE` | required, ≥16 chars | The secret in the world's invite link; replace it to stop old links |
| `ST_LOGIN_TTL_SECONDS` | 2592000 (30 days) | Login session lifetime |
| `ST_ARGON2_MEMORY_KIB`, `ST_ARGON2_PASSES`, `ST_ARGON2_PARALLELISM` | 19456, 2, 1 | Cannot go below OWASP's Argon2id minimum. Raising them rehashes each password at its next sign-in |
| `ST_SIGNIN_MAX_FAILURES`, `ST_SIGNIN_LOCKOUT_SECONDS` | 5, 900 | Per-name lockout, in memory |
| `ST_STARTING_TRUCKER_FUNDS`, `ST_START_STATION` | 250, `harbor` | |
| `ST_BACKUP_BEFORE_MIGRATE` | on | `0` turns it off |

## Left for later issues

- Network transport, the login HTTP endpoints, admission capacity and presence and grace periods (#48, #49). `auth/http.ts` has the cookie and Origin helpers they need; per-IP rate limiting belongs there too.
- Freight rules beyond `contract.accept` (#57), colony stock (#56).

### Multiplayer authority (#48)

| Variable | Default | Notes |
| --- | --- | --- |
| `ST_ORIGINS` | required | Exact origins allowed to sign in and connect, comma-separated (`https://trucks.example`) |
| `ST_HOST`, `ST_PORT` | `127.0.0.1`, 8787 | Loopback unless told otherwise |
| `ST_ENGINE` | `dist-sim/engine.mjs` | The bundled authority (`npm run server:engine`) |
| `ST_STATIC_DIR` | none | Serve the built game (`dist/`) too; for local trials |
| `ST_WORLD_SEED` | random | Fix it for repeatable trials. Only for a new world: a kept world keeps its own seed |
| `ST_ADMISSION_CAPACITY` | 8 | Drivers connected or in a grace period at once (ADR 0002) |
| `ST_SNAPSHOT_HZ`, `ST_TICK_HZ` | 20, 50 | The tick is fixed at the simulation's 50 Hz |
| `ST_CONNECTION_TIMEOUT_SECONDS` | 5 | A connection heard from for no longer than this is closed |
| `ST_TRIAL_DELAY_MS` | 0 | Local trials only (loopback): extra one-way delay each way |
| `ST_GRACE_PERIOD_SECONDS` | 120 | World seconds a disconnected driver keeps their admission slot (#49) |
| `ST_QUIET_INTERVAL_SECONDS` | 60 | Real seconds between quiet steps while nobody is in the world |
| `ST_CHECKPOINT_INTERVAL_SECONDS` | 10 | World seconds between checkpoints while active: the most a crash rewinds positions |
| `ST_WAKE_TARGET_SECONDS` | 5 | Target for the first join after a quiet period (recorded; see `server/bench/lifecycle.ts`) |
| `ST_DOWNTIME_CATCH_UP_SECONDS` | 0 | World time applied once after a restart for the downtime; 0 stops world time while down |
| `ST_STATUS_INTERVAL_SECONDS` | 300 | Real seconds between `status` lines in the log while somebody is playing; 0 writes none (#74) |
