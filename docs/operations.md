# Running the shared world: deployment, limits and recovery (#74)

How to build, run, watch, back up and restore the multiplayer server, what it needs, and what was rehearsed. Nothing here has been put on the live host: the deploy workflow still publishes only the static solo game, and going live is a separate decision. Hosts, paths and domains below are examples.

Settings are listed in [server/README.md](../server/README.md), the world's rules for empty spells and restarts in [multiplayer.md](multiplayer.md#the-persistent-world-49) and [ADR 0002](adr/0002-persistent-world.md).

## Build and runtimes

| Part | Runtime | Command | Result |
| --- | --- | --- | --- |
| Game | Node 22 to build, any modern browser to play | `npm ci && npm run build` | `dist/`, static files |
| World engine | Node 26 | `npm run server:engine` | `dist-sim/engine.mjs` |
| Server | Node 26, no build step; one runtime package, `ws` | `node server/src/net/main.ts` | listens on `127.0.0.1:8787` |

- **Deploy the game and the engine from the same commit.** A page whose protocol or road network differs from the server's is refused, and its player is told to reload.
- **Checks:** GitHub runs the game's tests, typecheck and build on Node 22 (`verify`), and the server's typecheck and tests on Node 26 (`server`). Both must pass.
- **Platform:** `node:sqlite` is part of Node, so nothing is compiled. The database must be on a local disk, not a network share.

## First deployment

Example files are in [`server/deploy/`](../server/deploy).

1. Create a system user with no login. Put the release in its own folder, such as `/opt/space-truckers/<commit>`, holding `server/`, `dist/`, `dist-sim/`, `package.json` and `node_modules/` (`npm ci --omit=dev`). Point the link `/opt/space-truckers/current` at it.
2. Write `/etc/space-truckers/server.env`, owned by root and mode 0600:

   ```sh
   ST_INVITE_CODE=<16 or more random characters>
   ST_ORIGINS=https://trucks.example
   ```

   It holds the only secret. Never put it in the repository or on a command line.
3. Install `space-truckers.service` and start it. The world's data is in `/var/lib/space-truckers`, outside the release, so a deployment never touches it.
4. Put a web server with HTTPS in front (`nginx.conf`). It serves `dist/`, and passes on `/api/` and `/ws` only. HTTPS is required: browsers do not keep the login cookie without it.
5. Install the backup service and timer, and check the first backup.

The server listens on the machine itself only. Do not open its port to the network. It limits failed sign-ins per name, not per address: add a per-address limit in the web server before inviting strangers.

## Is it healthy?

`GET http://127.0.0.1:8787/healthz`, from the machine itself, answers 200, or **503 while the world cannot be saved** (a full disk, say). No answer means the server is down or stuck.

| Field | Meaning | Look into it when |
| --- | --- | --- |
| `ok`, `failingMs`, `pending` | whether saving works, how long it has not, and results waiting for the disk | `ok` is false |
| `tick.p50`, `p95`, `p99`, `max` | milliseconds per tick over the last minute | p99 is over the budget below for 5 minutes |
| `tick.overruns`, `lateTicks` | ticks over 20 ms in the last minute, and stalls long enough to skip time since the start | `lateTicks` keeps rising |
| `mode`, `connections`, `slots`, `capacity` | active or quiet, and who is in | `slots` is often at `capacity` |
| `rssBytes`, `cpuMs`, `droppedSnapshots`, `lastWakeMs` | memory, processor time used, updates withheld from slow connections, the last wake | memory climbs from day to day |

**Logs** go to standard output, so `journalctl -u space-truckers` has them: one line at the start, a `status {…}` line every 5 minutes while somebody is playing (`ST_STATUS_INTERVAL_SECONDS`), and a line for every failed save and every result the books refuse. They hold no names, passwords or tokens. A repeating `failed:` or `refused:` line needs a person.

## Updating, and going back

1. Take a backup: `systemctl start space-truckers-backup`.
2. Unpack the new release beside the old one and move the `current` link.
3. `systemctl restart space-truckers`. The server saves the world, tells the players it is restarting and stops. The new one resumes from there, and everyone who was playing has a fresh two minutes to come back.
4. Check `/healthz`, and open pages must be reloaded if the protocol or the roads changed.

**Database changes** (migrations) run when the new server starts, each whole or not at all. If any is due, the database is first copied to `world.db.v<old version>-<time>.bak`.

**Going back:** move the link back and restart.

- **No migration ran:** nothing else is needed.
- **A migration ran:** the old server refuses the newer database, by design. Stop it and restore the `.bak` file with the *old* release's restore command. Everything since the update is lost, so decide early.

## Backups

```sh
node server/src/ops.ts backup /var/lib/space-truckers/backups --recent 24 --daily 14
node server/src/ops.ts check <file>
```

- **While running:** the copy is taken from the live server without stopping it, then checked as a start would check it (file, references, and every balance against the ledger). Only a copy that passes gets its name and lets older ones go. A failure exits with 1 and removes nothing.
- **Kept:** the newest 24 and the last of each of the 14 most recent days. With the hourly timer that is a day by the hour and two weeks by the day.
- **Elsewhere:** copy the folder to another machine too. A backup on the same disk does not survive the disk. The files hold password hashes and login hashes: keep them private.
- **Do not copy `world.db` by hand** while the server runs: recent changes are in a second file beside it.

## Restoring

```sh
systemctl stop space-truckers
node server/src/ops.ts check <file>
# as the service's user, with the service's settings; give the backup's full path
systemd-run --pipe --wait --collect \
  -p User=space-truckers -p WorkingDirectory=/opt/space-truckers/current \
  -p EnvironmentFile=/etc/space-truckers/server.env -p UMask=0077 \
  --setenv=ST_DB_PATH=/var/lib/space-truckers/world.db \
  /usr/local/bin/node server/src/ops.ts restore /var/lib/space-truckers/backups/<file>
systemctl reset-failed space-truckers
systemctl start space-truckers
```

Run these as root. Use the same paths as the unit. Do not run the restore itself as root: it would leave a `world.db` the service cannot open. `reset-failed` is needed after repeated failed starts: the unit allows 5 in 300 s, and `start` is refused until then.

**If the restore fails on the live file** (the live database is itself damaged, so SQLite cannot open it, and the message may say it is still in use): make sure the server is stopped, move `world.db`, `world.db-wal` and `world.db-shm` aside **together** into another folder, and run the restore again. With no live file the backup is installed directly. Keep the moved files; they are the only copy of what came after the backup. This case has not been rehearsed, and the command above has not been run on a real host.

- **Refused** while a server still has the database open, or if the file is damaged, newer than this server, or does not add up. The live database is then left as it was.
- **Kept:** the database it replaces, as `world.db.before-restore-<time>.bak`. Restoring that file undoes the restore.
- **Lost:** everything after the backup: deliveries, pay, arrests, new accounts and logins. The world's clock goes back with it, so the books still agree with each other.

| What happened | Do this | Players lose |
| --- | --- | --- |
| The server was killed or lost power | Start it again; systemd does | At most 10 s of driving. Pay and penalties are never lost or repeated |
| The disk filled up | Free space. The server retries by itself, and `/healthz` returns to 200 | Nothing, unless it is killed meanwhile |
| The database is refused at the start | Restore the newest backup that passes `check` | Up to an hour, with hourly backups |
| The machine is lost | A new machine, the release, the settings and the copy from elsewhere | Since the last copy taken elsewhere |

## Capacity

`npm run server:load` starts the real server in its own process with a throwaway database. Scripted drivers take contracts and drive over real compressed WebSockets, on roads with their full traffic, roadworks, AI hauliers and AI patrols. Options are at the top of `server/bench/load.ts`.

**Figures pending:** they need a quiet machine and the finished pursuits (#69).

### Proposed budgets

These come with the figures. Until then [ADR 0002](adr/0002-persistent-world.md) sets the targets: with 8 drivers, p99 tick under 20 ms and memory under the service's limit; under 1% of a core while quiet; and a wake under 5 s. The `MemoryMax` in the example service is a placeholder, not a measured need.

### When a limit is reached

| Limit | What the server does |
| --- | --- |
| All places taken (`ST_ADMISSION_CAPACITY`, 8) | A new driver is told "The world is full right now" and loses nothing. Anyone connected, or away for less than two minutes, always gets back in |
| A tick takes too long | The next ones catch up, five at most at a time. After a longer stall the missed time is skipped: the world runs slow for a moment, and nothing is settled wrongly |
| A connection cannot keep up (1 MB unsent) | Its updates are skipped until it can; the other players notice nothing |
| A connection is silent for 5 s | It is closed, and the driver has two minutes to come back |
| The disk refuses writes | The world runs on. Results wait, in order, and no player is shown theirs until it is saved |
| Memory passes the service's limit | systemd stops the server and starts it again: at most 10 s of driving is lost |

## Recovery rehearsal

`npm run server:rehearse` repeats it in a few minutes, in a throwaway folder, with the real server process and the commands above. It exits with 1 if anything is wrong.

Result on 26 December 2026 (Node 26.7, world seed 5): **every check passed**, in 269 s.

| Case | What was done | What was found |
| --- | --- | --- |
| Backup | Taken from the running server with a load on the road | Passed its check; a restore beside the running server was refused |
| Killed just after a delivery | `SIGKILL` once the delivery was in the database, then a restart | Paid once; the driver came back docked at the destination with the pay; no world time lost |
| Restore to before the delivery | Server stopped, backup restored, server started | Clock back at the backup's 10.2 s; delivery and pay gone together; the driver carried on with the same load and was paid once |
| Killed with a stop open | `SIGKILL` with an officer holding a truck whose illegal load had been found, then a restart | The stop was still open; both came back; the arrest settled the contract, the fine and the bonus together |
| Killed just after the arrest | `SIGKILL`, then a restart and a second attempt to arrest | The stop did not come back; nothing was fined or paid again |
| Restore to before the arrest | Backup restored | Stop open again, fine and bonus gone; arresting again gave the same fine |

After every kill, stop and restore, the database was opened as a start would open it (file, references, every balance against the ledger), and each colony's reserved, incoming and claimed stock was compared with the open contracts.

What it does not cover:

- The open stop is staged: the script writes the two parked ships and the found cargo into the saved world, because scripted drivers do not play officers. The server, the kills, the arrest and the restore are real.
- The worlds were minutes old, with no AI load under way. The same stock check was run separately on 79 saves of a world aged up to four hours, with up to 8 AI loads open, and found nothing wrong.
- The process was killed, not the machine: a power cut, a full disk and a lost disk were not rehearsed.
- It ran on a development machine, not under systemd.

## Not done, and not to be assumed

- **The driving trial by hand** at 50, 100 and 200 ms ([#43](https://github.com/jdwd40/space-truckers-2/issues/43)) is still open. It is the operator's to do. Scripted drivers cannot say how it feels.
- **The live host:** nothing was run there. The example web server file was not run at all; the service files pass `systemd-analyze verify` only.
