# Shared drive: two drivers, one authoritative world

The first multiplayer slice ([#48](https://github.com/jdwd40/space-truckers-2/issues/48)), following [#32](https://github.com/jdwd40/space-truckers-2/issues/32), [#34](https://github.com/jdwd40/space-truckers-2/issues/34), [#36](https://github.com/jdwd40/space-truckers-2/issues/36), [#43](https://github.com/jdwd40/space-truckers-2/issues/43) and [ADR 0002](adr/0002-persistent-world.md). Signed-in drivers share one world run by the server. Solo is unchanged: without `?mp` in the address, the game never contacts a server.

The world outlives its connections and restarts ([#49](https://github.com/jdwd40/space-truckers-2/issues/49)): see [The persistent world](#the-persistent-world-49). Out of scope: the contract economy (stock, freight), police encounters and pursuit; the lifecycle keeps hooks for them.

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

Actions: `speed` (n 1–5), `brake`, `lane` (d ±1), `accept` (a job id on offer to this driver here: a freight contract id, #57; with `illegal: true` for [illegal work](underworld.md), #63), `cancel` (give the contract up, #57; `loaded` may say whether the driver was told the load is aboard, and if that is no longer so it is refused, #104), `quote` (ok), `waypoint` (x, y), `unwaypoint`, `toHQ` (from a job board with no contract), at the Police HQ desk `duty` (`on: true` with `fleet`, a department vehicle id, or `on: false`) and `leaveHQ` (see below), and, for an officer on duty only, `lights` (on), `siren` (on), `move` (m, a patrol manoeuvre; see Patrol controls), `backup` (on, #62; see [patrols](patrols.md)), and `lookup` (ship), `pin` (id, on) and `dismiss` (id) for registrations and sightings (#65; see [intel](intel.md)), `stop` (ship, dir, place), `stopPlaces` (ship) and `stopEnd` for traffic stops (#66; see [stops](stops.md)), and `check` (check), `handOver` (on) and `takeOver` (ship) for [inspections](inspections.md) (#67); `arrest` for [arrests](arrests.md) (#68). The vehicle field is `fleet` because `vehicle` is one of the names a message may never carry.

Server to client:

- `welcome`: protocol version, tick rate, the driver's own id and name, a fingerprint of the road network (a client built from other roads refuses to start), the world seed, roadworks, signal clocks and a full first snapshot. Snapshots then follow at 20 Hz once the client has sent its first message.
- `snap`: `tick`, `ack` (the last input applied or refused), `me` (this driver's private record: career, contract, route, the authority's position, odometer and epoch), `rigs` (other drivers: id, name, position, lane, lights and trailers only), `vehs` (other ships within 4.4 km, at most 220, nearest first), `meta` (looks of ships new to this client), `incs`, lay-by passengers and this driver's own events.
- `refused` (`seq`, `code`: `bad-request`, `forbidden-field`, `duplicate`, `stale`, `early`, `illegal`, `rate`), `pong`, and `bye` before a close (`replaced`, `timeout`, `full`, `protocol`, `signed-out`, `shutdown`; WebSocket close codes 4001–4005, 1001).

Controls run in the order they were sent, so `ack` (cumulative) never passes a control still waiting. A snapshot carries the route only when it changes; the client keeps the newest route even from a snapshot it skipped. A reader too slow for its snapshots (over 1 MB unsent) gets none until it catches up, and nothing they would have carried (events, routes, ship looks) is lost. A newer connection for the same account replaces the older one on the same rig; signing out ends a connection only if it was opened with that login. A world at capacity (8) turns new drivers away. A connection silent for 5 s, sending binary or oversized frames, or refused more than 120 times a minute is closed.

## Police HQ: changing career (#60)

A driver changes career only in person, at the Police HQ off Kestrel Link. A trucker with no contract leaves a job board for it with **Police HQ ▸** (where the solo Rig Garage button is), by the gate towards HQ. Turn in from either carriageway (left northbound, right southbound) and the rig stops at the duty desk on the loop; the desk (`hqDesk` event) lists the department's vehicles and the way out. Desktop: 1–4 takes a vehicle, Enter takes the first open one or ends the shift, A/D (or the arrows) picks the way out, Esc drives on. Touch: the same as buttons on the desk panel (Take, End shift, ◀ Polar Express, Kestrel Station ▶, Drive on). A locked vehicle says why on its row and in a toast when picked (`needs rank Sergeant (you are Patrol Officer)`, `needs professional reputation 35 (you have 20)`).

| Vehicle | Rank | Professional reputation |
| --- | --- | --- |
| Patrol car | any | any |
| Interceptor | Senior Patrol Officer | 15 |
| Inspection unit | Sergeant | 35 |
| Heavy response | Inspector | 60 |

What each rank asks for, how promotion is given at this desk and what each vehicle can do: [officer careers](careers.md) (#73).

The authority decides, from its own state, not the client's:

- **Starting a shift** needs the rig stopped at this HQ's desk (not crashed), no shift already, no incident in hand, no accepted contract or cargo aboard and no passengers (ADR 0002; the desk says which), and a vehicle that exists and that the officer career's rank and professional reputation unlock. The truck stays parked at HQ with its tank while the patrol car is out. The first officer vehicle, the Patrol car, needs nothing and costs nothing.
- **Ending a shift** needs the patrol car stopped at the same desk, no incident in hand and no open case; the truck comes back as it was parked.
- **On duty** the car drives without the truck's rules: no fuel use, pumps, repair bay, job board or passengers; police never stop it for speed or a red light; a crash costs the trucker nothing. At a station dock it turns round and heads back towards HQ.
- Repeating a request, asking away from the desk, or asking for a locked or unknown vehicle is refused (`illegal`, with the reason) and changes nothing. The careers store also refuses a change its record contradicts (another vehicle mid-shift, an officer with none); that is logged and the record kept.

Other drivers see one ship for the driver, in patrol livery while on duty (`rigs[].patrol`). The driver's own record says `duty` (the vehicle, or null). Each change is a `role` outcome (see below), committed in one transaction with the seat that carries the duty (`CareerStore.changeRoleInTransaction`): `accounts.role`, `officer_careers.issued_vehicle` and `trucker_careers.parked_rig` change together with the kept seat, and a repeat is a no-op. Until it is committed the driver gets no snapshot and, reconnecting, no welcome, so no shift is shown started or ended that the database might not keep; if the process dies first, the shift stays as the careers had it. The seat keeps the shift (`duty`: the vehicle, and the truck's tank as it was parked), so a restart brings the driver back on duty where they were (at the desk if they were standing at it) and ending the shift gives back the same tank. On restore the careers decide: a kept seat that disagrees with `accounts.role` follows the careers. Joining a world that kept no seat for the account (a fresh world) puts an officer whose shift the careers record back on duty at the desk with a full tank, since only the seat keeps the tank. There is no other way to change career, so reconnecting or reopening the desk never offers a free one.

## Patrol controls (#61)

An officer on duty drives the patrol car with the ordinary controls, unchanged: `speed`, `brake`, `lane` (within the running lanes, as for everyone), `waypoint`. Three more controls are theirs alone (`src/sim/patrol.ts`):

| Control | What it does | Refused when |
| --- | --- | --- |
| `lights` (`on`) | The emergency lights | the state would not change (`the lights are already on`) |
| `siren` (`on`) | The siren; switching the lights off silences it | the lights are off (`turn the lights on first`), or no change |
| `move` (`m`: `shoulder`, `emergency`, `uturn`, `contraflow`, `rejoin`) | A patrol manoeuvre: onto the hard shoulder, into the emergency lane, a U-turn, travel against traffic, or back into normal running | not driving (at the desk, docked, pulled over, at a pump or bay), crashed, the lights off (except `rejoin`), or the road does not allow it now |

Each is refused to anyone who is not an officer on duty in the department vehicle issued at HQ (`only an officer on duty can use police controls`, `not in a department vehicle`), with `illegal` and the reason, and changes nothing. Fields are exact: anything else in the control is refused by the parser, and naming a car (`vehicle`, `rig`, ...) is `forbidden-field`.

The lights and siren are part of the ship, so every driver sees the same: `flags` carries `beacons` (32) and `siren` (4) for other drivers' rigs, and the officer's own record shows them as the authority set them (the client does not predict them). They go off when the shift ends and when the car is held off the road (a disconnect); they are not kept across a restart.

A manoeuvre is decided in two steps, both on the authority, in the tick the control is due. The authority checks who may ask (above). The gameplay layer's rules, installed as `Sim.patrolMoves` (`PatrolMoveRules`), then `check` whether the road allows it now (occupied space, a junction or barrier, a transition the road does not allow: the refusal's reason) and `apply` it through the ordinary traffic model. The rules are `PatrolRules` (`src/sim/patrol-rules.ts`), described in [patrol-driving.md](patrol-driving.md); in a world without rules every manoeuvre is refused (`patrol manoeuvres are not available yet`). A manoeuvre that moves the car outright rather than along the road shows to its driver as a reset (a new `epoch`), so the rules move it by driving, not by placing it.

**Duty pay (#72):** an officer's own snapshot carries `me.statement` when it changes: what the shift has earned and why ([duty pay](duty-pay.md)).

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

## The persistent world (#49)

Following [ADR 0002](adr/0002-persistent-world.md). The server keeps the world in its database (`server/src/net/keeper.ts`) and runs it in one of two modes (`server/src/net/host.ts`).

### Disconnecting

A driver who disconnects keeps an admission slot for the grace period (`ST_GRACE_PERIOD_SECONDS`, world time); signing out gives it up. Their rig comes off the road where it is, keeping its place, cargo, fuel and contract (`Driver.held`). If it is part of a crash or breakdown, it is taken off once that has been cleared, and the world keeps running at full rate until then. A held rig is not shown to other drivers and meets no incidents. Its contract's clock runs on in world time.

Disconnecting never pays, charges, cancels or moves anything, and the driver's role does not change. On rejoining within or after the grace period, the same rig is put back standing at its place, clear of any ship there, with the same contract. A driver who reconnects within their grace period, or a newer connection replacing a live one, is never refused for capacity.

### Active and quiet

| Mode | When | What runs |
| --- | --- | --- |
| Active | Anyone connected, any grace period running, or a rig still in a crash | 50 Hz ticks and snapshots. Outcomes are committed as they happen; checkpoints every `ST_CHECKPOINT_INTERVAL_SECONDS` of world time |
| Quiet | Nobody connected, every grace period over, every rig held | No ticks; the host's timer runs once a second. One quiet step per `ST_QUIET_INTERVAL_SECONDS`, each followed by a checkpoint |

A quiet step (`Authority.quietStep`) advances the clock, held rigs' contract clocks, signal phases, lay-by passengers and the later systems (`WorldSystem`: colonies, freight, AI hauliers, dispatch), replaying no driving frames. It is taken a six-second beat of world time at a time, so stock is used, delivered and claimed in the order it happens however long the step is. Traffic, and incidents without a driver, stand still and are drawn afresh when the world wakes; their positions may differ. An AI haulier's trip is not ordinary traffic: it runs on through quiet steps and its ship goes back on the road where it has got to ([hauliers.md](hauliers.md)). AI patrol units do the same ([patrols.md](patrols.md)). Waking tears down what was dropped as normal cleanup would: lane closures of dropped incidents and dock departure turns of dropped ships are released, and roadworks stay. World time is kept in whole ticks, with any remainder carried to the next step, so one long gap and many short intervals give the same clock, contracts and outcomes (tested).

The first join wakes the world once. It applies only the time since the last step, redraws the traffic, then runs at full rate. Joins arriving together share that one wake.

### What is kept, and when

- **Outcomes** are committed as they happen, exactly once. An outcome is a contract taken (`contract:<id>:accepted`, with its commodity and units, #57), its delivery and pay (`contract:<id>:delivered`), a contract ended without delivery (`contract:<id>:cancelled` or `:failed`: a status change only), any other change of money (`drive:<seat>:<tick>`: fines, fares, fuel, repairs), or a police shift started or ended at the HQ desk (`role:<seat>:<tick>:<rev>`, #60). Each tick's outcomes commit in one transaction with the driver's seat as it stood at the end of that tick, never a later one.
- **The commit boundary:** the host commits a tick's outcomes before it sends that tick's snapshots. An outcome the database cannot take is retried in order every tick. Until it goes through:
  - its driver gets no snapshots (`heldSnapshots`);
  - their seat is not saved on joining or disconnecting (the save follows once the outcome is committed);
  - if they reconnect, the join itself waits: the engine does not take them back and no welcome is sent until the outcome is committed (`heldJoins`);
  - no checkpoint is written.

  If the process dies meanwhile, the database still holds the contract as accepted together with the seat that carries it, so the job can be finished and paid once.
- **Seats** are saved when a driver joins or disconnects, so the grace period survives a crash, and with every checkpoint. Each copy carries a revision, and the newest wins.
- **The checkpoint** holds the world's clock, the step that led to it (`active`, `quiet`, `catch-up`), signal phases, the world seed and system state. It commits with every seat in one transaction; a failed checkpoint leaves the previous one standing.

Money and contracts are never taken from a checkpoint. On restore, money comes from the ledger and each contract's state from the contracts table, so a delivery committed after the last checkpoint is not undone or paid again. The freight market's books (stock reserved, on the road, claimed) are in the checkpoint; the keeper also hands the engine every contract the books settled since that checkpoint, and the engine reconciles the two ([freight.md](freight.md#after-a-restart)). Positions may rewind by up to one checkpoint interval. World time never runs back behind a committed outcome.

### Restart

World time stops while the server is down. On start, the server resumes the kept world with its own seed, and every seat comes back held:

- a driver the restart interrupted has a fresh grace period;
- a driver already away has only what was left of theirs;
- a driver whose grace period had ended holds no slot.

A rig that was in a facility, an encounter or a crash comes back standing on the road at the same place; anything owed for it was committed when it happened. `ST_DOWNTIME_CATCH_UP_SECONDS` (default 0) applies up to that much world time for the downtime, once per downtime, recorded with its checkpoint.

### Evidence

Automated:

- `src/multiplayer/lifecycle.test.ts` (engine):
  - disconnect and hold;
  - grace expiry and leaving on purpose;
  - a breakdown cleared before holding;
  - one long quiet step against many short and ragged ones;
  - waking and driving on;
  - checkpoint and restore with the three grace cases and `minTick`;
  - outcomes for a contract and its pay.
- `server/test/lifecycle.test.ts` (real sockets and database, manual clocks):
  - full rate → last disconnect → grace → three quiet steps → two drivers joining together wake the world once → full rate;
  - an interrupted checkpoint followed by a killed process, then a clean stop, restoring a consistent world with nothing paid twice;
  - the downtime catch-up applied once;
  - capacity with grace periods, a replacing connection and a restart;
  - disconnects that clear, pay, change or move nothing;
  - the keeper committing each outcome once and reconciling on restore.

Measured with `npm run -s server:engine && node --expose-gc server/bench/lifecycle.ts --active 20 --quiet 20 --drivers 2,8` (Node 26.7). The real host and engine and a temporary database were used, with sockets stood in for. The machine was shared, at load average 11–14 on 4 cores:

| Drivers on the road | Active CPU (one core) | Active RSS | Time to quiet | Quiet CPU | Quiet RSS | Quiet step | Checkpoint | Wake (join to welcome) | of which traffic redraw |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2 | 15.6% | 140 MB | 0.1 s | 0.0% | 139 MB | 0.07 ms | 1.2 ms | 0.76 s | 0.68 s |
| 8 | 24.7% | 186 MB | 54.6 s (a rig in a breakdown was cleared first) | 0.0% | 189 MB | 0.02 ms | 0.4 ms | 0.90 s | 0.72 s |

Quiet CPU is under the ADR's 1% target, and the wake is under its 5 s target. Most of the wake is redrawing the traffic.
