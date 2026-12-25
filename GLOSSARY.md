# Space Truckers 2

A driving game on a shared network of space highways. Truckers haul contracts between colonies and patrol officers police the same roads. Some terms describe planned features; see `docs/highway-patrol-plan.md`.

## Network

**Road**:
A named highway with two carriageways, such as Polar Express or Frost Line.
_Avoid_: Highway, motorway (as a general term)

**Carriageway**:
One direction of travel on a road, such as M1 East.
_Avoid_: Side, lane

**Station**:
A named landmark with docking gates at the ends of its roads, where contracts are loaded and delivered.
_Avoid_: Base, port, hub, colony (when meaning the dock)

**Colony**:
A trading community that produces and consumes commodities and holds stock. Its station is the dock where its cargo is loaded and delivered. Police HQ, facilities and lay-bys are not colonies.
_Avoid_: Station (when meaning the community and its economy)

**Pass-through**:
Docking at a station that is neither the pickup nor the delivery point, then departing towards the next goal.

**Link road**:
A road that joins another road part-way along at a junction instead of ending at a station.

**Facility**:
An enterable off-road place on a carriageway that a driver uses and then leaves to rejoin the same carriageway. Fuel stops, repair bays and police HQ are facilities.
_Avoid_: Stop, building

**Fuel & Repair**:
A facility where one exit leads to both fuel pumps and a repair bay.
_Avoid_: Garage, service station

**Lay-by**:
A short stopping place beside a carriageway, off the running lanes.
_Avoid_: Shoulder, pull-in

**Super-spaceway**:
A road with ten running lanes on each carriageway, an emergency lane and a hard shoulder on each, and a central separation between them.
_Avoid_: Megaway, superhighway

**Running lane**:
A lane for ordinary traffic. Lane numbers count running lanes only, from lane 1 beside the median.
_Avoid_: Lane (when a reserved strip is meant)

**Emergency lane**:
The single reserved lane along the median edge of a super-spaceway carriageway, for responders on call. Ordinary traffic never enters it, and a closure never turns into one.
_Avoid_: Hard shoulder, bus lane

**Hard shoulder**:
The reserved strip along the outer edge of a carriageway, for breakdowns, directed stops and police access.
_Avoid_: Emergency lane, lay-by

**Stack**:
The central interchange of M1 and M2: a bypass, a left-turn flyover and a right turn leave each approach in that order, all on the outer side, with the flyovers on decks above the right turns.
_Avoid_: Cloverleaf, junction (when the whole interchange is meant)

**Slip road**:
A one-way ramp from an exit lane on one carriageway to a merge lane on another, or back onto the same one.
_Avoid_: Ramp (in text), on-ramp, off-ramp

**Turn-back**:
A U-turn loop from one carriageway of a road onto the other, with its own exit lane and merge lane.
_Avoid_: U-turn, turnaround

**Repair bay**:
A facility where a driver is quoted for and authorises work on their vehicle.
_Avoid_: Garage, workshop

**Police HQ**:
The facility where a player changes role in person, and where a patrol shift starts and ends with a departmental vehicle that is issued, never bought.

**Camera**:
A fixed speed check on one carriageway that records vehicles crossing it above the posted limit.
_Avoid_: Speed trap

**Posted limit**:
The speed limit shown for a stretch of carriageway.

**Legal time**:
How long a route takes when driven at the posted limit throughout, including pass-throughs.
_Avoid_: Free-flow time, ideal time

**Corridor**:
A pair of stations joined by more than one genuinely different route. The first corridor is Harbor Prime to Glacier Outpost.

**Route**:
A sequence of carriageways from where a driver is to a goal.
_Avoid_: Path

## Contracts

**Depot**:
The station where a contract's cargo is loaded. For a remote pickup this is the pickup station, not the station where the contract was accepted.
_Avoid_: Origin, yard

**Deadline**:
The time by which a contract must be delivered to count as early. Delivering exactly on the deadline counts as early.
_Avoid_: Target, time limit

## Players and the world

**Persistent world**:
The one shared multiplayer world of a deployment. It outlives every connection and server restart.
_Avoid_: Session, room, lobby, match, server

**Connection**:
One authenticated link from a client to the persistent world. Ending a connection ends nothing else.
_Avoid_: Session (a login cookie's lifetime is a login session)

**Account**:
A player's identity on the game server, needed only for multiplayer.
_Avoid_: User, profile, login

**Career**:
An account's lasting progress in one role. Each account has a trucker career (money, legitimate and underworld reputation, owned vehicles) and an officer career (pay, professional reputation, rank).
_Avoid_: Save, progress, character

**Solo save**:
Single-player progress kept on the player's device (and in cloud saves), separate from any career.
_Avoid_: Career, offline career

**Role**:
What a player is doing in the world: trucker or officer. A new account is a trucker; the role changes only at Police HQ.
_Avoid_: Class, side, team

**Authority**:
The single place a world is simulated and its rules are decided. In multiplayer that is the game server; in solo it is the player's own browser.
_Avoid_: Host, master, server (when meaning the rules owner)

**Admission capacity**:
The most players who may be connected or in a grace period at once.
_Avoid_: Session size, player limit

**Grace period**:
The time after a lost connection during which the player's place among the admission capacity is kept.
_Avoid_: Timeout, rejoin window

**Obligation**:
Anything a career still owes or is owed that must be settled: an accepted contract, cargo, a stop order, an inspection, a pursuit or a dispatch assignment.
_Avoid_: Job state, pending action

**Held vehicle**:
A vehicle the authority keeps stationary in the world for an absent driver because of an open encounter.
_Avoid_: Ghost, abandoned truck

**World time**:
The persistent world's own clock. It runs while the authority runs, with or without players, and drives every deadline and timer.
_Avoid_: Real time, wall-clock time

**Quiet simulation**:
The low-cost periodic advance of the world while no player is connected.
_Avoid_: Paused, asleep, offline

**Downtime**:
A period when the authority is not running.
_Avoid_: Quiet period

**Neighbourhood**:
The circle around a driver's view that the authority keeps populated with traffic to its roads' class densities; drivers whose circles overlap share one.
_Avoid_: Bubble, spawn radius, area of interest (that is what a client is told about)

**Durable vehicle**:
A vehicle that keeps its identity however far from every driver it is, because an incident, case, freight job or mission depends on it; it is never recycled for distance.
_Avoid_: Pinned, persistent NPC

**Interest**:
What a client is told about: every vehicle within the inner radius in every snapshot, the ring out to the outer radius by turns, durable vehicles anywhere within the outer radius, up to the snapshot cap.
_Avoid_: AOI, visibility, relevance

## Patrol

**Sighting**:
A record that a camera or officer saw a truck: place, time, speed and look, never who is driving.
_Avoid_: Warrant, alert

**Stop order**:
An officer's instruction to one truck to stop at a stopping place or to follow the patrol car.
_Avoid_: Pull-over (as a noun for the order)

**Stopping place**:
The safe, reachable spot where an ordered truck is to stop.

**Inspection**:
An officer's staged check of a stopped truck's registration, manifest and cargo.
_Avoid_: Search, scan

**Carrier**:
Whoever is driving a truck, revealed to the officer by inspection.

**Arrest**:
The outcome of an inspection, on valid evidence, that confiscates illegal cargo, fails the contract and returns the trucker to the depot.
_Avoid_: Bust, impound

## Navigation

**Sector map**:
The full-screen map players plan on, drawn from the same road geometry as the sat-nav.
_Avoid_: World map, overview

**Sat-nav**:
The local map in the driving HUD.
_Avoid_: Minimap

**Waypoint**:
A point a player sets on the sector map that their route must pass through before continuing to its goal.
