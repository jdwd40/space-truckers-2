# Highway Patrol expansion: release report

> Most acceptance runs were **not** made on the final build. Each line says what was run, on which revision, and what was not.

This report covers the [acceptance runs in the plan](highway-patrol-plan.md#acceptance-runs) for issue #75. The earlier solo guide, [expansion-verification.md](expansion-verification.md), is unchanged.

## Recommendation

**HOLD the release sign-off.** No blocking defect was found, and the build may stay live. The sign-off waits for the checks marked not run, for the driving trial with lag (#43), and for a try on a real phone. The operator has agreed a limit of 6 drivers (8 spread out reached 19.3 ms of the 20 ms allowed).

## Build under test

| Item | Value |
| --- | --- |
| Game build | `9239bfb` (frozen; checks green; the lead reports it live). Solo checks were run on it; the duty shift and the M1 drive on `9d33f7e`, the eastbound drive again on `e064dd0` |
| Merged after it | #128 only, `e064dd0`: server health signal, backup and load tools. No game rules |
| Database schema | 4 migrations |
| Seeds | duty shift 11; load runs 11; recovery rehearsal 5 |
| Devices | Linux, Node 26.7, 4 virtual cores; headless Chromium. No real phone |
| Deployment | the multiplayer world is live on the same site as the solo game (`?mp`), put up by hand by the lead on 26 December 2026 from `7044255`. The deploy workflow publishes only the static page, so the server is updated by hand |
| Live server | shared one-core machine, limit 6, `MemoryMax` 450M; with two test drivers p99 tick 4.8 to 14 ms; six not measured |

## Results

"Earlier" means a run on an older revision during development. Phone sizes are always simulated in a headless browser, never a real phone.

The `playtest:` scripts are in [scripts/playtest](../scripts/playtest/README.md) (#136). Their scenes are staged (ships placed, papers set), so a pass covers the rules, screens and books, not a drive. The solo run loads a save written by the script in the format from before the expansion, not a player's own file. `734e3cb` and `9d33f7e` are older than the build under test; between `9d33f7e` and `9239bfb` only the immobiliser changed (#138). Some lane changes in the drive trials (9 of 53) went straight to the game's handler because software drawing was too slow to see the key or tap. No page errors in the shift or in the drive on `9d33f7e`; in the `e064dd0` rerun desktop had none and the portrait error list was cut off.

### Checks and solo regression

| Check | Final build | Earlier |
| --- | --- | --- |
| `npm ci`, `npm test`, `npm run typecheck`, `npm run build` | **passed** in CI on `9239bfb` | passed in CI on each merged pull request |
| Server typecheck and tests | **passed** in CI on `9239bfb` | passed in CI on each merged pull request |
| Existing solo profile loads and re-saves | **passed** on `9239bfb` (`playtest:solo`, a script-written old-format save) | passed on `734e3cb` |
| Solo legal job | not run | passed (#102) |
| Pause | **passed** on `9239bfb` (`playtest:solo`) | passed on `734e3cb` |
| Upgrades | one bought, charged and kept after a reload: **passed** on `9239bfb` | passed on `734e3cb` |
| Breakdowns and accident recovery | running out of fuel breaks the truck down: **passed** on `9239bfb`. Rescue and accident recovery: not run (the run hit its time limit) | unit tests; accident view checked before the expansion |
| Roadworks | not run | unit tests |
| The rest of the solo guide | not run | no recorded run since the expansion |

### Network and driving

| Check | Final build | Earlier |
| --- | --- | --- |
| Every ordered colony pair has a route | **passed** in CI (automated test) on `9239bfb` | automated test in CI |
| Loaded truck from the far lane to the exit, both sides, desktop | eastbound **passed** on `e064dd0` and `9d33f7e`; westbound **passed** on `9d33f7e`. One run each. M1 has exits on the right only | passed (#83); on 24 December, 2 of 3 eastbound desktop runs left early, not explained |
| The same on portrait touch | eastbound **passed** on `e064dd0` and `9d33f7e`; westbound **passed** on `9d33f7e` (390x844, simulated, one run each) | passed (#83) |
| Missed turn and reroute | **passed** on `9d33f7e` (desktop, eastbound) | passed (#83) |
| Return by a narrow shortcut | not run (script fault) | not tried |
| Blocked exit | not run | passed (#83) |

### Trade and continuity

| Check | Final build | Earlier |
| --- | --- | --- |
| Two clients and AI on one road | not run | passed (#82, #86) |
| Shortage, competition for the last load, delivery, lower demand, new pay | not run | simulated and browser runs (#96, #95) |
| Quantities through cancellation, confiscation and recovery | not run | seeded books balanced (#95) |
| Empty world, restart, two reconnects, reconciliation; lower idle cost | not run | passed in parts (#84, #95) |
| AI criminal share with all features | not run | within tolerance on seeds 11 and 23 (#107) |
| Capacity with 2 and 8 drivers; budgets | not run on `9239bfb`; on `6a71b6d`: all inside the proposed budgets, worst p99 tick 19.3 ms against 20 with 8 drivers spread out (#128) | the operator has agreed a limit of 6; the other budgets are proposed |
| Latency trials | not run | not recorded here |

### Patrol and pursuit

| Check | Final build | Earlier |
| --- | --- | --- |
| Shift from HQ: assistance, clean release | start and clean release **passed** on `9d33f7e`; assistance and end of shift not run (the run hit its time limit) | each tried on its own (#118, #121, #125) |
| Forged paperwork detected | **passed** on `9d33f7e` (`playtest:shift`) | automated tests only |
| Justified and wrongful arrest | justified: **passed** on `9d33f7e`, 300 funds and 3 reputation. Wrongful: not run (script fault: it skips the papers check) | passed (#118) |
| Pay, reputation and promotion match the ledger | 300 funds and 3 reputation **matched** the ledger on `9d33f7e`; promotion not run | passed in parts (#121, #122) |
| Simultaneous claims | not run | automated tests |
| Disconnect during a stop or inspection | not run | passed (#116, #118) |
| Warning, becoming wanted, surrender, escape | not run | passed (#131) |
| Camera reacquisition | not run | not tried in a browser |
| Backup, roadblock, immobiliser | not run | merged (#135) |
| Disconnect during a pursuit; no duplicate pay or stale alert | not run | disconnect passed (#131) |

### Recovery

| Check | Final build | Earlier |
| --- | --- | --- |
| Restore from backup around a delivery and an open stop | not run on `9239bfb`; rehearsal on the #128 branch passed every case (#128) | rehearsal passed, nothing paid or fined twice (#128) |
| Going back to an earlier revision | not run | steps written (#128), not tried |

## Operator's own checks

| Check | State |
| --- | --- |
| Driving feel at 50, 100 and 200 ms (#43) | open |
| Play on a real phone | not run |
| #127: confirm the place where the truck looked drawn over a bridge | confirmed by the operator: it was the redrawn level junction (#132) |

## Known defects and risks

Recorded during development and not known to be fixed. Each needs a check on the final build, and a linked issue if it blocks.

| Item | Severity | Source |
| --- | --- | --- |
| With 8 drivers spread out the tick target is only just met (19.3 and 18.0 ms against 20, one seed, three minutes each); the limit is now 6, which has not been measured, and the load test has not been run on the live machine | risk | #128 |
| The "8 together" load run had 19 hard corrections (a player's ship jumping) and 20 refused requests, against 5 or fewer and at most 1 in the other runs | low | review of #128 |
| After the immobiliser, a driver who keeps steering away can still resist being brought to the edge | low | review of #137 |
| After the immobiliser, where the lane beside is coned off, its message repeats every second | low | review of #137 |
| Police can stop in a closed lane behind a wreck and wait out the 90 s limit | low | review of #101 |
| With every lane shut by wrecks close together, crews can wait out the 90 s | low | review of #108 |
| Choosing a backup unit can take longer than a 20 ms tick | low | review of #101 |
| Choosing a speed then changing lane while parking in a lay-by parks in the running lane | low | browser check of #116 |
| Sat-nav banner covers most of the passengers card on an upright phone | low | browser check of #102 |
| Gantry and sat-nav count exits differently ("2nd" and "3rd") | low | driving trial of #83 |
| Unexplained early exit in 2 of 3 eastbound desktop trials on 24 December; not seen in two runs since | unknown | driving trial of #83 |
| Most live traffic evidence uses seed 11 | risk | reviews |
| Real network, power cut and full disk were not tried | risk | #128, review of #130 |
| No trial on a real phone | risk | all browser runs |

## Restore and rollback

The commands and steps are in [operations.md](operations.md) (#128). The recovery rehearsal (`npm run server:rehearse`) passed: backup, kill after a delivery, restore, kill with a stop open and after an arrest, with nothing paid or fined twice. It was not run again on `9239bfb`. The full `systemd-run` restore command, the move-aside step for a damaged live database, and going back to an earlier revision have not been tried on a real host.
