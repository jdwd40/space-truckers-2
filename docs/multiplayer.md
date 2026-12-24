# Shared drive: two drivers, one authoritative world

The first multiplayer slice ([#48](https://github.com/jdwd40/space-truckers-2/issues/48)), following [#32](https://github.com/jdwd40/space-truckers-2/issues/32), [#34](https://github.com/jdwd40/space-truckers-2/issues/34), [#36](https://github.com/jdwd40/space-truckers-2/issues/36), [#43](https://github.com/jdwd40/space-truckers-2/issues/43) and [ADR 0002](adr/0002-persistent-world.md). Signed-in drivers share one world run by the server. Solo is unchanged: without `?mp` in the address, the game never contacts a server.

Out of scope here: what happens to a rig after its driver leaves (#49 lifecycle: the rig brakes to a stop in its lane and keeps its place), persisting the shared world and its money (#49), and the contract economy.

## Run it locally

Node 26 for the server; build the game once.

```sh
npm run build
ST_DB_PATH=/tmp/st/world.db ST_INVITE_CODE=<16+ characters> \
ST_ORIGINS=http://localhost:8787 ST_STATIC_DIR=dist \
npm run server:mp
```

Open `http://localhost:8787/?mp` in two browsers (or two private windows: each holds its own login), register each driver with the invite code, then press Start. The login cookie is `__Host-`, `Secure` and `HttpOnly`; browsers accept it on `localhost` without HTTPS. Nothing deploys this server, and the deploy workflow is unchanged.

To try a round trip, add `ST_TRIAL_DELAY_MS=<one-way ms>` (loopback only): `25` gives about 50 ms, `100` about 200 ms.

## Who decides what

| | Client (browser) | Authority (server) |
| --- | --- | --- |
| Own rig | Predicts it with the same rules, ahead of the authority by the round trip | Moves it; its result wins |
| Controls | Speed, brake and lane are predicted at once; everything is sent as a request | Checks the sender, the order, the tick and the legality, then applies it at the stamped tick or refuses it |
| Other ships, other drivers, incidents, signals, roadworks | Shown from snapshots: guessed forward to the client's own time and eased | Everything |
| Docking, contracts, fuel, money, police, crashes | Shown | Decided |

There is no pause in a shared world: the pause menu and sector map only cover the screen while the rig drives on, and every other driver keeps playing.

## Protocol (version 1)

JSON text frames on a same-origin WebSocket at `/ws`. The connection belongs to the account of the login cookie, checked at the upgrade along with the Origin. A message can never name a driver, rig or account: any such field is refused (`forbidden-field`).

Client to server, at most 1 KB a frame and 30 a second (burst 45):

```jsonc
{ "t": "in", "seq": 7, "tick": 12345, "a": { "k": "lane", "d": 1 } }   // seq strictly increasing; tick = when to apply it (never before an earlier control's)
{ "t": "ping", "c": 1234.5 }
```

Actions: `speed` (n 1–5), `brake`, `lane` (d ±1), `accept` (a job id on offer to this driver here), `quote` (ok), `waypoint` (x, y), `unwaypoint`.

Server to client:

- `welcome`: protocol version, tick rate, the driver's own id and name, a fingerprint of the road network (a client built from other roads refuses to start), the world seed, roadworks, signal clocks and a full first snapshot. Snapshots then follow at 20 Hz once the client has sent its first message.
- `snap`: `tick`, `ack` (the last input applied or refused), `me` (this driver's private record: career, contract, route, the authority's position, odometer and epoch), `rigs` (other drivers: id, name, position, lane, lights and trailers only), `vehs` (other ships within 4.4 km, at most 220, nearest first), `meta` (looks of ships new to this client), `incs`, lay-by passengers and this driver's own events.
- `refused` (`seq`, `code`: `bad-request`, `forbidden-field`, `duplicate`, `stale`, `early`, `illegal`, `rate`), `pong`, and `bye` before a close (`replaced`, `timeout`, `full`, `protocol`, `signed-out`, `shutdown`; WebSocket close codes 4001–4005, 1001).

Controls run in the order they were sent, so `ack` (cumulative) never passes a control still waiting. A snapshot carries the route only when it changes; the client keeps the newest route even from a snapshot it skipped. A reader too slow for its snapshots (over 1 MB unsent) gets none until it catches up, and nothing they would have carried (events, routes, ship looks) is lost. A newer connection for the same account replaces the older one on the same rig; signing out ends a connection only if it was opened with that login. A world at capacity (8) turns new drivers away. A connection silent for 5 s, sending binary or oversized frames, or refused more than 120 times a minute is closed.

## Prediction and correction (#36)

- The client keeps its clock ahead of the authority's by the round trip plus 40 ms, and stamps each control with the tick it applied it at, so the authority applies it at the same moment of the world. Delays only ever add, so the round trip is the shortest of the last ten pings, and the authority's clock is read from the snapshot of the last three seconds that took least time to arrive and be read. A slow or stalled page therefore keeps time; a frame covers the wall-clock time it took (up to 3 s), and the client steps its world in the simulation's own 20 ms steps.
- Each snapshot gives the authority's odometer for the rig at that tick. The client compares it with its own record for the same tick and works the difference off over a few frames. If the authority's lane disagrees for 0.25 s after it has finished deciding, the rig slides back into the authority's lane (an overrule). A different road for 0.4 s, a move of more than 250 units, or an outright move by the authority (leaving a dock) puts the rig in the authority's place at once (a reset). So does a jump of the client's clock by more than half a second, after a long stall. The client counts resets by reason (`stats.resets`: `road`, `far`, `behind`, `resync`); a move by the authority is not counted.
- Other ships are "ghosts" in the client's traffic (`Veh.ghost`): the predicted rig follows and queues behind them, but only snapshots move them.

## Evidence

`npm run mp:evidence` runs two scripted drivers through one world over an in-memory link that carries every message as JSON text, at 50, 100 and 200 ms round trips. The world is seeded and time is simulated, so runs repeat. Both drivers leave Terra Nova for Vesta on the stack-interchange network (#52): ten-lane M1 East, the exit to the M1 ramp for Vesta Colony, a merge onto M2 South, queues at junctions and a dock. Results at 240 s simulated per round trip (errors in road units; a rig is about 60 long):

| RTT | driver | err p95 | err max | resets | refused | merge | exit | queue | dock | deliver | kB/s raw | kB/s deflated |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 50 ms | ada | 0.07 | 10 | 0 | 0 | 1 | 1 | 1 | 1 | 1 | 100 | 38 |
| 50 ms | bo | 0.08 | 1.5 | 0 | 0 | 1 | 1 | 4 | 1 | 1 | 105 | 40 |
| 100 ms | ada | 0.07 | 10 | 0 | 0 | 1 | 1 | 2 | 1 | 1 | 96 | 37 |
| 100 ms | bo | 0.07 | 6.0 | 0 | 0 | 1 | 1 | 2 | 2 | 2 | 96 | 37 |
| 200 ms | ada | 0.13 | 10 | 0 | 0 | 1 | 1 | 1 | 1 | 1 | 97 | 37 |
| 200 ms | bo | 0.08 | 1.4 | 0 | 0 | 1 | 1 | 2 | 1 | 1 | 97 | 37 |

Bandwidth is about 100 kB/s per driver as JSON, under 40 kB/s with the WebSocket's per-message deflate. Delta snapshots are a follow-up. The tests in `src/multiplayer/multiplayer.test.ts` and `server/test/net.test.ts` cover identities, late joins, a frozen page, privacy, refusals, a refused lane change and the server's connection rules.
