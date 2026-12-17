# One persistent world, where a connection is not a life cycle

Status: proposed for [#45](https://github.com/jdwd40/space-truckers-2/issues/45). The defaults are starting values that no build has measured.

Multiplayer is one long-lived world per deployment in place of disposable sessions, because the [Highway Patrol plan](../highway-patrol-plan.md) needs stocks, AI freight, careers and police cases to survive an empty server. Disconnecting therefore never creates, settles or erases anything: the authority keeps every obligation until a game rule settles it. Terms are in [GLOSSARY.md](../../GLOSSARY.md).

## What this replaces

This applies to the expansion only. [#32](https://github.com/jdwd40/space-truckers-2/issues/32), [#37](https://github.com/jdwd40/space-truckers-2/issues/37) and [#39](https://github.com/jdwd40/space-truckers-2/issues/39) keep their history.

| Earlier decision | Now |
| --- | --- |
| Up to 3 private sessions, each a fresh world, discarded after 10 minutes empty and lost on restart (#39) | One persistent world, restored after restart |
| Role picked on joining; officer starts at HQ (#32, #39) | New accounts start as truckers; role changes only at HQ |
| Grace expiry drops the contract; a drop before inspection lapses the stop order (#39) | Obligations survive disconnection |
| A human always carries the illegal haul, so inspection always arrests (#37) | Arrest needs evidence; carrying is a matter of cargo, not identity |
| Stopping a civilian costs a point (#37) | An honest inspection of an innocent driver costs nothing; conduct rules cover repeated or needless stops |
| An ignored stop order lapses (#37) | Kept until pursuit exists ([#69](https://github.com/jdwd40/space-truckers-2/issues/69)), which replaces it with escalation; a successful escape clears the pursuit |
| Score and a bounty equal to the arrest fine; officers buy cars (#32, #37) | Duty pay, criminal bonuses, professional reputation and issued vehicles |

Kept from the earlier work: server authority, accounts with separate careers, offline account-free solo play and its `spacetrucker-v1` save, the `ws`, `node:sqlite` and Argon2id stack ([#34](https://github.com/jdwd40/space-truckers-2/issues/34)), headless simulation ([#35](https://github.com/jdwd40/space-truckers-2/issues/35)), prediction and 20 Hz snapshots ([#36](https://github.com/jdwd40/space-truckers-2/issues/36)), cameras and fines, sightings, stopping places, the protected departure window and delivery-versus-arrest ordering (#37), one connection per account with the newest winning, and no pausing of the shared world (#39).

## Admission and first spawn

- Registering needs the world's unguessable invite link, which the operator can replace. A registered account then joins by logging in. This keeps play among friends without session links.
- A join is refused with "world full" at admission capacity. Players in a grace period count; held vehicles of players past it do not. A player in a grace period who reconnects, or a newer connection replacing the same account's live one, reuses that account's slot and is never refused for capacity. A refused player keeps all obligations.
- A new account spawns once: a trucker, docked at Harbor Prime, with no contract.

## Disconnect and rejoin

A connection is lost when its socket closes or the authority hears nothing for the connection timeout. Leaving on purpose follows the same rules, except that it gives up the grace period.

| State when the connection is lost | Authority does | On rejoin |
| --- | --- | --- |
| Docked or in a facility | Keeps the vehicle there | Same place |
| Driving, no encounter | Takes the vehicle off the road, keeping position, cargo and fuel | Stationary on the shoulder, merges when clear |
| Crashed or broken down | The incident stays and recovery proceeds | Wherever recovery has reached |
| Under a stop order, not yet inspected | Drives the truck to the stopping place and holds it there. An officer may inspect it | The held truck, or the settled outcome |
| Inspection under way | Finishes it and settles both careers once | The settled outcome |
| Officer holding an order | Keeps the order and holds the patrol car. The arrival timeout is suspended. After the grace period the authority attends in the officer's place and inspects once the truck has stopped, until AI police ([#62](https://github.com/jdwd40/space-truckers-2/issues/62)) take that role | The held car, or the settled outcome |
| Pursuit (from #69) | Keeps the wanted level. Escape progress does not advance while disconnected | The open pursuit |

The delivery deadline runs in world time throughout. A connection loss alone never charges a penalty, pays a reward, cancels a contract or counts as escape. Settling a stop that the order already required is not an added penalty.

## Police HQ and live obligations

- Trucker to officer is refused while the player has an accepted contract, cargo aboard, an open encounter or an incident. HQ says which.
- Officer to trucker is refused while the officer holds a stop order, an inspection, a pursuit or a dispatch assignment they have not handed over.
- A truck under a stop order cannot enter HQ, and entering HQ never closes a pursuit.
- The parked rig is kept and restored on return. Reconnecting or reopening a menu never changes role.

## Quiet simulation

The world turns quiet when nobody is connected, every grace period has ended and no inspection is under way. It then advances in one step per quiet interval: production, consumption, AI journeys, incidents and deadlines. It does not replay driving frames. A join wakes it once, applying only the time since the last applied step. Held vehicles stay as state. One long gap and many short intervals must give the same stocks, ledger entries and obligations; traffic positions may differ.

## Downtime and restart

- World time stops during downtime. Nothing is produced, consumed or expired, so an outage costs no player anything.
- Every ledger entry and obligation change is committed as it happens, exactly once ([#47](https://github.com/jdwd40/space-truckers-2/issues/47)). Positions and traffic are checkpointed periodically and may rewind by up to one checkpoint interval. A committed outcome never rewinds.
- Grace periods are counted in world time and saved, with each connection's loss, as they happen. After a restart:
  - a player whose live connection the restart interrupted counts as just disconnected, with a fresh grace period;
  - a player already disconnected keeps only the grace period they had left;
  - a player whose grace period had ended holds no slot.

  The disconnect rules above apply to all three.

## Configuration

Server configuration, not constants. The first build records the measure beside each value.

| Setting | Default | Measure ([#74](https://github.com/jdwd40/space-truckers-2/issues/74)) |
| --- | --- | --- |
| `admissionCapacity` | 8 | p99 tick under 20 ms and resident memory under the service limit with this many drivers |
| `tickHz` | 50 | Late ticks per minute |
| `snapshotHz` | 20 | Bytes per second per player |
| `connectionTimeoutSeconds` | 5 | False disconnects per hour of play |
| `gracePeriodSeconds` | 120 | Share of rejoins that arrive in time |
| `quietIntervalSeconds` | 60 | Idle CPU, target under 1% of one core on average |
| `checkpointIntervalSeconds` | 10 | Rewind after a killed process; checkpoint write time |
| `wakeTargetSeconds` | 5 | Time from first join to first snapshot after an empty period |
| `downtimeCatchUpSeconds` | 0 | World time applied after a restart |

## First end-to-end checks

Run these in order, with two browser clients and a controllable clock.

1. **Water delivery** ([#48](https://github.com/jdwd40/space-truckers-2/issues/48), [#57](https://github.com/jdwd40/space-truckers-2/issues/57)). Client A accepts water from Glacier Outpost for Terra Nova. Client B sees the same truck on the road. On delivery both see Terra Nova's water stock rise by the contract quantity, A is paid the quoted amount once, and B's next comparable offer is no higher.
2. **Quiet period and restart** ([#49](https://github.com/jdwd40/space-truckers-2/issues/49)). Both leave with a second delivery under way. Advance world time, restart the authority and rejoin. Stocks, pay, the contract and the truck reconcile, and nothing is paid twice. Also check, with the world at admission capacity:
   - a player in a grace period rejoins, and a newer connection replaces a live one, without "world full";
   - after a restart, an interrupted live player has a fresh grace period, an already-disconnected player has only what remained, and an expired player holds no slot.
3. **Compliant stop** ([#66](https://github.com/jdwd40/space-truckers-2/issues/66), [#67](https://github.com/jdwd40/space-truckers-2/issues/67), [#68](https://github.com/jdwd40/space-truckers-2/issues/68)). B changes role at HQ and orders A to stop. A stops at the stopping place, is inspected and released, with no penalty to either. Repeat with A disconnecting after the order: the truck is held, and the same outcome is recorded once. Escalation and pursuit come after this passes.

## Where the remaining design lands

- [#38](https://github.com/jdwd40/space-truckers-2/issues/38) Simulation core seam: per-driver state, world time as an input, held vehicles and a quiet-step entry point.
- [#40](https://github.com/jdwd40/space-truckers-2/issues/40) Storage: colony stock, obligations, world time and one-time ledger entries as well as careers.
- [#41](https://github.com/jdwd40/space-truckers-2/issues/41) Officer play: HQ role change, issued vehicles and staged inspection.
- [#42](https://github.com/jdwd40/space-truckers-2/issues/42) Deployment: durable state directory, checkpoint on shutdown, restore and backup.
- [#43](https://github.com/jdwd40/space-truckers-2/issues/43) Driving trial: still to be driven by hand, then repeated on the wider roads.

## Reuse from PR #31

Recorded on 17 December 2026: [PR #31](https://github.com/jdwd40/space-truckers-2/pull/31) is **open, not a draft, not merged**, from `feat/sector-map-corridor` into `main`, head `8664135`, mergeable with a passing check. Review of that head requested two fixes (waypoint arrival and route cancellation). Issues #20–#30 stay open until it merges. Nothing below is on `main` yet, so integrate it by merging the PR; do not rewrite it.

- **Use directly once merged:** legal-time routing and [ADR 0001](https://github.com/jdwd40/space-truckers-2/blob/feat/sector-map-corridor/docs/adr/0001-corridor-speed-by-posted-limit.md), the Harbor–Glacier corridor and Kestrel Link, Fuel & Repair, the Police HQ spur with entry and exit both ways, waypoints, route comparison, sector map geometry and inspection, and their tests.
- **Still to integrate for the expansion:** role change and vehicle issue at HQ ([#60](https://github.com/jdwd40/space-truckers-2/issues/60)); a map that does not pause in multiplayer (the pause belongs at the solo `WorldScene` boundary); per-driver route and waypoint state ([#46](https://github.com/jdwd40/space-truckers-2/issues/46)); replacing the headless tests' Phaser stub with a simulation that needs none (#46).

## Unresolved tuning

- Whether an accepted contract of a long-absent player should ever expire. Any expiry must account for reserved goods and cargo under #57 and must not clear an encounter.
- Arrest evidence, shared officer credit, pay, fines and reputation values (#68, #72).
- Economy rates, colony assignments, AI freight during quiet steps (#56, #59).
- Every default in the configuration table, the protected departure window and the camera and stopping distances.
