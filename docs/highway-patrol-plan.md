# Space Truckers 2 — Highway Patrol and the persistent colony economy

**Expansion plan · 14 December 2026** · [Live tracker #44](https://github.com/jdwd40/space-truckers-2/issues/44) · [Delivery sequence](#delivery-sequence) · [Acceptance runs](#acceptance-runs)

A driver opens the map, sees that a food producer needs water and takes a paying job from Glacier Outpost. A second driver brings ore from Vesta to Glacier. The first shipment relieves the shortage, so the next offer pays less. AI hauliers keep these routes working between player visits. A patrol officer on the same road can clear a breakdown, check a suspicious truck or respond to a call for backup.

The expansion succeeds when all three roles in this example share the same road, stocks and consequences. A player should also be able to spend a quiet evening hauling legal freight.

## What changes from the previous plan

Baseline reviewed at [0df714d](https://github.com/jdwd40/space-truckers-2/commit/0df714d66c5b13fdaed0c601dc308d28da73e03d). This is a build plan. The changes below are pending.

| Starting point | Direction for this expansion |
| --- | --- |
| [Corridor spec #20](https://github.com/jdwd40/space-truckers-2/issues/20) and [PR #31](https://github.com/jdwd40/space-truckers-2/pull/31), open at review | Reuse the sector map, travel-time routing, Kestrel Link, HQ spur, repair bays, waypoints and tests. Check the merge state before work. Keep the Harbor–Glacier route choice. |
| [Architecture #32](https://github.com/jdwd40/space-truckers-2/issues/32) and [lifecycle #39](https://github.com/jdwd40/space-truckers-2/issues/39) | A persistent shared world replaces disposable rooms. An empty world continues at low cost. Restart restores it. Players change profession in person at HQ. A reconnect resumes the same career and obligations. |
| [Encounter #37](https://github.com/jdwd40/space-truckers-2/issues/37) | Keep camera sightings, safe stops and server ordering. Replace automatic civilian-stop penalties, expiring refusals and instant identity-based guilt with discretion, escalation and evidence. Successful escape clears pursuit. Arrest has no impound or waiting period. |
| [Storage #40](https://github.com/jdwd40/space-truckers-2/issues/40) and [officer play #41](https://github.com/jdwd40/space-truckers-2/issues/41) | Retain one-time settlement and separate careers. The department provides patrol cars. Officers receive fixed duty pay and bonuses for catching criminals. |
| [Core #38](https://github.com/jdwd40/space-truckers-2/issues/38), [deployment #42](https://github.com/jdwd40/space-truckers-2/issues/42), [driving trial #43](https://github.com/jdwd40/space-truckers-2/issues/43) | Complete these design and playtest inputs alongside the relevant implementation issues. Prototype measurements need repeating with the expanded network. |

These decisions supersede conflicting assumptions for this expansion only. Existing issues and PRs retain their history. Preserve offline, account-free solo play and its existing save data throughout.

## World and careers

- The authority owns time, positions, traffic, contracts, colony stocks, crime, inspections and payments. Maps and menus never pause multiplayer. Players can join and leave without resetting other drivers.
- With players online, simulate driving at full detail. With the last player gone, periodically advance production, consumption, traffic flows, deliveries and incidents in aggregate. Persist enough state to reconcile in-flight journeys, reservations and active encounters once on wake. Avoid replaying every missed driving frame.
- The next join restores a consistent view. Preserve decisions already made across disconnects. Losing the connection alone cannot clear a pursuit, duplicate a reward or reset a failed job. Distinguish deliberate escape from a transport failure.
- Trucker and officer progression are separate. Change profession only by visiting Police HQ. Select an eligible department vehicle at shift start. Park the truck and restore it on return. AI police remain on duty independently of human numbers.

## Colony economy

At least **eight trading colonies** issue jobs. Water, ore, gold and food are the initial commodities. Each has identifiable producers and consumers. The map and job board show output, needs, shortages, routes and pay. The station is the colony's physical dock. HQ, services and lay-bys do not count as colonies.

### Proposed starting map

Retain the seven station IDs in [src/network.ts](../src/network.ts). Add a gold-producing eighth colony with two connections. The table is a design proposal for a first playable economy. Names for new content, exact geography, commodity assignments and rates are adjustable.

| Colony | Station ID | Exports | Needs |
| --- | --- | --- | --- |
| Terra Nova | `terra` | Food | Water, ore |
| Kestrel Station | `kestrel` | Food | Water, gold |
| Jove Gasport | `jove` | Water | Food, gold |
| Vesta Colony | `vesta` | Ore | Water, food |
| Harbor Prime | `harbor` | Food | Ore, gold |
| Glacier Outpost | `glacier` | Water | Food, ore |
| Ember Refinery | `ember` | Ore | Water, food |
| Aurum | `aurum` (proposed) | Gold | Food, water |

A candidate layout uses the M1 and M2 as major trunks, adds Aurum between Vesta and Jove with approaches from each and keeps Ore Road as a direct alternative. Check clearances against Ember Belt and the existing junctions before fixing coordinates. Preserve the northern Polar Express and Kestrel alternatives. Every colony needs a useful way in and out for loaded trucks.

### Economic rules

1. Update each colony's stock from production and actual consumption within storage limits. Record unmet demand. Keep incoming shipments visible separately from goods already in stock.
2. Generate jobs from available exports to unmet demand. Show pickup, destination, commodity, quantity, vehicle requirement, expected travel time, deadline and quoted pay. Greater shortage raises comparable offers within configured bounds. Preserve accessible starter jobs.
3. On acceptance, reserve goods and destination demand atomically. Lock the quoted reward. A remote pickup uses the loading station as its departure depot. Keep reservations, cargo in transit and delivered stock distinct.
4. On loading, move physical units from source to transit. On delivery, credit stock and pay once. Cancellation before loading releases the reservation. Account explicitly for returned, lost or confiscated loads after pickup. Never create stock to resolve a failed contract.
5. AI hauliers use the same jobs and accounting. Background arrivals must have real sources, cargo and travel times. A driver moving out of view cannot delete a load. Ambient traffic can remain cosmetic if it never changes stock.

This is a simple supply and demand system. A financial exchange, planetary politics and player government are outside this update.

## Roads and navigation

- **Each super-spaceway has ten regular lanes in each direction, twenty total.** Each carriageway also has a dedicated single emergency lane and a separate hard shoulder. Neither counts towards the ten. Separate opposing traffic. Keep ordinary traffic off both reserved areas.
- Use emergency lanes for responders and the shoulders for breakdowns, safe stops and police access. Model both separately from ramps, parking bays and lay-bys. Provide marked entries, exits and safe returns. Narrow roads offer meaningful shortcuts with different travel time, traffic, service access and exposure to cameras.
- Size slip roads, warning distances and merges for a loaded truck starting on the far side. Give drivers overhead signs, lane-by-lane guidance and a legible adaptive camera. A missed exit should produce a new route without forcing a last-second cut across traffic.
- Draw the sector map and driving sat-nav from the same geometry. Inspect any colony, compare routes, set waypoints and see closures, incidents, services and the next usable exit. Show when travel time includes congestion or pass-throughs. Keep multiplayer moving while players plan.
- Proposed route choices are fastest, shortest, safest and congestion avoidance. Define safety from observable road conditions. Never leak hidden cargo or undiscovered suspects. Exact secondary road widths, shortcuts, camera placement, traffic budgets and zoom thresholds need driving tests.

## Highway Patrol

### Patrol and investigation

- Police retain lane controls with higher top speed, quicker acceleration and stronger braking. Lights and sirens prompt safe yielding. Officers can use shoulders, emergency lanes, U-turns and controlled travel against traffic. Other vehicles still occupy real space.
- Independent AI officers patrol, respond to incidents and assist when called. Dispatch covers traffic offences, accidents, queue management, stranded motorists and criminal activity. Human patrols can take over and hand back a scene.
- Vary the share of criminal AI traffic across **5–25%** according to sector, time, activity and police presence. Measure the share across an adequate population over time. A tiny visible group need not meet a quota. Driver personalities combine with cargo value, exposure and escape opportunities to shape decisions.
- Offer clearly marked illegal board jobs, black-market work at selected locations and hidden contacts unlocked by underworld reputation. Keep legitimate and criminal reputations separate. Greater risk can earn greater rewards. Forged documents and concealed compartments can mislead routine inspections.
- Officers use partial reports, descriptions, last sightings, suspected destinations, cameras, registration and driving behaviour. A camera offence is evidence of speeding only. Keep confidential cargo and AI intent on the authority.

### Traffic stops and outcomes

1. Get behind any nearby vehicle, activate lights and issue a stop. Offer the nearest safe place, an officer-selected safe place or **Follow Me**. The driver must be able to reach the requested place. Do not treat lack of a safe opportunity as refusal.
2. Allow time to comply. Inspect registration, manifest, physical cargo and possible concealment in stages. Advanced equipment can reveal discrepancies. Explain the evidence and let the officer release or arrest. An honest inspection of an innocent driver carries no penalty.
3. On a valid arrest, confiscate the illegal cargo, fail the contract, withhold its pay, apply the fine and trucker reputation loss, and return the trucker to the loading depot. Allow immediate play. No impoundment. Award the criminal bonus once. Resolve competing delivery, inspection and arrest requests in one server order.
4. A genuine refusal escalates into a pursuit. Duration, dangerous driving, collisions and further offences affect wanted level and coordinated backup. Drivers can surrender, run out of fuel or be intercepted. Support includes AI roadblocks and a fictional engine immobiliser, subject to progression and incident restrictions.
5. To escape, leave the search area without being detected by patrols or roadside cameras during the escape. A fresh confirmed sighting updates the search. Success clears wanted status, active alerts and pursuit assignments. No lingering registration alert or warrant. Previously settled fines remain recorded.

### Pay, reputation and fleet

- Pay a fixed salary for time on duty. Deduct for bumps, collisions and wrongful arrests. Award a bonus for catching a criminal. No commission for fines. Show each item in a duty statement.
- Misconduct, harassment, repeated unnecessary stops and excessive detention harm professional reputation. Reputation affects pay through the published conduct rules and controls promotion and vehicle eligibility. No suspension or dismissal. Count each incident once.
- Promotions require experience, reputation **and** achievements across duties. Departmental fleet access depends on rank and reputation at HQ. Proposed roles for vehicles are general patrol, interception, specialist inspection and heavy response. Vehicles are issued, never bought by officers.
- Provisional ranks run from Probationary Officer through Patrol Officer, Senior Patrol Officer, Sergeant, Inspector, Chief Inspector and Superintendent. Names, thresholds, pay rates, cooldowns, warning windows, protected departure rules and bonus sharing are tuning decisions.

## Implementation approach

Build one playable delivery loop first. Two clients join, one hauls water, one sees the same truck and stock change, both leave, then either returns to a world that has advanced. Extend that route with a patrol shift and a compliant inspection before adding pursuit escalation. Test the ten-lane geometry early in isolation.

| Area | Existing entry points | Engineering direction |
| --- | --- | --- |
| Driving | [world.ts](../src/world.ts), [traffic.ts](../src/traffic.ts), [incidents.ts](../src/incidents.ts), [roadworks.ts](../src/roadworks.ts) | Move rules out of Phaser and global player state. Drive a shared TypeScript simulation through commands, snapshots and events. Retain separate local and server adapters. |
| Roads and HUD | [network.ts](../src/network.ts), [render.ts](../src/render.ts), [ui.ts](../src/ui.ts) | Separate running lanes and reserved surfaces in geometry, routing, collision, signage and rendering. Reuse PR #31 components when integrated. |
| Jobs and saves | [world.ts](../src/world.ts) `makeJobs`, [state.ts](../src/state.ts) | Replace random online offers and route-pair job IDs with durable contract identities, stocks and one-time ledger entries. Keep `spacetrucker-v1` separate. |
| Service | [#34](https://github.com/jdwd40/space-truckers-2/issues/34), [#35](https://github.com/jdwd40/space-truckers-2/issues/35), [#36](https://github.com/jdwd40/space-truckers-2/issues/36) | Start from the existing Node, WebSocket, SQLite and local prediction research. Validate authority decisions, reconnects and performance under the new load. Treat earlier two- and eight-driver scenarios as tests, not population limits. |

### Decisions to record before dependent work

The persistent-world decisions (access, spawn, disconnects, quiet time, restarts and role changes) are recorded in [ADR 0002](adr/0002-persistent-world.md).

- World access, initial role, admission capacity, operating cadence, restart downtime, disconnect grace and any restrictions on switching during live obligations.
- Who wins simultaneous delivery and inspection, how to handle a disconnected suspect, what evidence makes an arrest valid, and which officer receives a shared reward. Start with the compatible parts of #37.
- Which colony produces each commodity, secondary lane widths, emergency access points and economy balancing. Use the proposals above for prototypes. Keep tuning in data and document changes against playtest results.

## Delivery sequence

The ten phases group related work. The linked tracker defines actual dependencies. Independent map and simulation work can proceed in parallel. Each HP number identifies one issue.

### 1. Persistent universe

- [HP-01 · #45](https://github.com/jdwd40/space-truckers-2/issues/45) Reconcile the multiplayer design and corridor branch with the persistent world
- [HP-02 · #46](https://github.com/jdwd40/space-truckers-2/issues/46) Extract a headless driving simulation and keep solo playable
- [HP-03 · #47](https://github.com/jdwd40/space-truckers-2/issues/47) Persist accounts, separate careers and one-time transactions
- [HP-04 · #48](https://github.com/jdwd40/space-truckers-2/issues/48) Connect two drivers to one authoritative world
- [HP-05 · #49](https://github.com/jdwd40/space-truckers-2/issues/49) Keep the world alive through empty periods, reconnects and restarts

### 2. Colony network

- [HP-06 · #50](https://github.com/jdwd40/space-truckers-2/issues/50) Connect eight or more trading colonies and retain the original seven stations

### 3. Super-spaceways

- [HP-07 · #51](https://github.com/jdwd40/space-truckers-2/issues/51) Model ten running lanes each way, single emergency lanes and separate shoulders
- [HP-08 · #52](https://github.com/jdwd40/space-truckers-2/issues/52) Build super-spaceway interchanges and narrower shortcuts
- [HP-09 · #53](https://github.com/jdwd40/space-truckers-2/issues/53) Scale shared traffic across wide roads and multiple players

### 4. Navigation

- [HP-10 · #54](https://github.com/jdwd40/space-truckers-2/issues/54) Guide drivers across ten lanes with readable signs, camera and sat-nav
- [HP-11 · #55](https://github.com/jdwd40/space-truckers-2/issues/55) Plan intercolony trips on a live sector map

### 5. Colony economy

- [HP-12 · #56](https://github.com/jdwd40/space-truckers-2/issues/56) Simulate production, consumption and shortages for four commodities
- [HP-13 · #57](https://github.com/jdwd40/space-truckers-2/issues/57) Reserve, load and settle colony freight contracts exactly once
- [HP-14 · #58](https://github.com/jdwd40/space-truckers-2/issues/58) Expose colony output, shortages and jobs on the map and at the docks

### 6. AI freight

- [HP-15 · #59](https://github.com/jdwd40/space-truckers-2/issues/59) Have AI hauliers deliver real freight in active and quiet periods

### 7. Highway Patrol

- [HP-16 · #60](https://github.com/jdwd40/space-truckers-2/issues/60) Switch careers at Police HQ and check out departmental vehicles
- [HP-17 · #61](https://github.com/jdwd40/space-truckers-2/issues/61) Drive a patrol car with emergency priority and traffic yielding
- [HP-18 · #62](https://github.com/jdwd40/space-truckers-2/issues/62) Run independent AI patrols and callable backup

### 8. Smuggling and inspections

- [HP-19 · #63](https://github.com/jdwd40/space-truckers-2/issues/63) Offer illegal jobs, black markets and reputation-gated contacts
- [HP-20 · #64](https://github.com/jdwd40/space-truckers-2/issues/64) Vary AI crime by sector and give drivers distinct responses
- [HP-21 · #65](https://github.com/jdwd40/space-truckers-2/issues/65) Investigate sightings, registrations and partial intelligence
- [HP-22 · #66](https://github.com/jdwd40/space-truckers-2/issues/66) Order any nearby vehicle to pull over or follow the patrol car
- [HP-23 · #67](https://github.com/jdwd40/space-truckers-2/issues/67) Inspect paperwork, cargo and concealment in stages
- [HP-24 · #68](https://github.com/jdwd40/space-truckers-2/issues/68) Resolve releases, arrests and competing delivery claims

### 9. Pursuits and dispatch

- [HP-25 · #69](https://github.com/jdwd40/space-truckers-2/issues/69) Escalate refusals and let drivers escape the search area
- [HP-26 · #70](https://github.com/jdwd40/space-truckers-2/issues/70) Coordinate pursuit support and gate specialist equipment
- [HP-27 · #71](https://github.com/jdwd40/space-truckers-2/issues/71) Dispatch officers to accidents, stranded motorists and traffic incidents

### 10. Careers and release

- [HP-28 · #72](https://github.com/jdwd40/space-truckers-2/issues/72) Account for duty pay, criminal bonuses and misconduct
- [HP-29 · #73](https://github.com/jdwd40/space-truckers-2/issues/73) Promote officers and unlock specialist fleet access
- [HP-30 · #74](https://github.com/jdwd40/space-truckers-2/issues/74) Measure capacity and rehearse deployment, backup and recovery
- [HP-31 · #75](https://github.com/jdwd40/space-truckers-2/issues/75) Playtest the integrated expansion and record release evidence

## Acceptance runs

| Run | Required evidence |
| --- | --- |
| Solo regression | Load and re-save an existing profile, drive a legal job, test pause, service stops, roadworks and accident recovery. Recheck [the previous verification guide](expansion-verification.md). |
| Network | Route every ordered colony pair, at least 56 for eight. Drive a loaded truck from the far lane to an exit in both directions, miss one, reroute and return via a narrow shortcut. Check desktop and portrait touch. |
| Trade | Create a shortage, compete with AI for the last load, complete a delivery, observe reduced demand and compare new pay. Trace quantities through cancellation, confiscation and recovery. |
| Continuity | Leave the world empty with an AI haul in transit. Advance the clock, restart, reconnect twice and reconcile stock, incidents, careers, pay and active cases. Show reduced idle cost. |
| Patrol | Two clients and AI share the road. Switch at HQ, clear a breakdown, release an innocent truck, detect a forged manifest, resolve an arrest and verify pay. Repeat with a wrongful arrest. |
| Pursuit | Demonstrate warning, escalation, help, surrender, camera reacquisition and clean escape. Disconnect mid-pursuit. Verify no duplicate payments or stale alerts. |
| Release | Run `npm ci`, `npm test`, `npm run typecheck` and `npm run build` plus new server checks. Record revisions, reproducible seeds, latency trials, active and idle resource use, restore results, limitations and rollback steps. |

These are acceptance criteria for future builds. This plan does not claim the expansion has passed them.
