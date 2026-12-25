# Shared traffic: neighbourhoods filled by road class, durable identities, distance-tiered interest

Status: accepted for [#53](https://github.com/jdwd40/space-truckers-2/issues/53). Measurements, tuning values and the
test list are in [docs/traffic-capacity.md](../traffic-capacity.md). Terms are in [GLOSSARY.md](../../GLOSSARY.md).

## Context

The shared world of #48 put every driver's rig into one simulation, but traffic was still populated for one camera: a
fixed number of local ships within 1.9 km of the view, topped up from a pool that grew per player. Two drivers in sight
of each other got two fills on the same stretch; a ten-lane trunk got the same count as a two-lane road and looked
empty; ships appeared just beyond the view and were recycled a few hundred metres further on; and the authority sent
each client every ship within 4.4 km, so bytes grew with density. Nothing kept a ship alive out of view, which the
coming freight and dispatch work needs.

## Decision

- **Neighbourhoods, not a camera.** The simulation populates one circle per driver, merged when two drivers' populated
  circles overlap. Each is filled to what its roads should hold: a ships-per-lane-kilometre density per road class
  (spaceway, motorway, trucky, avenue), times running lanes, times kilometres inside, weighted by the hub factor and
  capped per neighbourhood. Spawns go out of every driver's sight, in running lanes only, mostly upstream of the
  neighbourhood's centre. The strips, slip roads and merge tapers are never spawn points, so through traffic can only
  reach a reserved strip by the existing lane rules, which forbid it.
- **One identity per ship, durable when it matters.** A ship has one id for its life in every client's view. A ship
  marked durable (`'incident'`, `'case'`, `'freight'`, `'mission'`) is never recycled for distance, only simulated
  coarsely when far; incidents' casualties and crews and patrol cases are durable without a mark. `Traffic.pin` and
  `unpin` are the only hooks offered to the freight and dispatch issues; nothing else about those systems is built here.
- **Interest by distance, independent of who else is connected.** Each snapshot carries every ship within an inner
  radius, every third ship in the ring out to the outer radius (by id, so a given ship is sent every third snapshot),
  durable ships anywhere within the outer radius, and never more than the protocol cap. Clients keep a ghost through
  the gaps (six snapshots at the announced snapshot rate: 0.3 s at 20 Hz) instead of dropping it. Two rigs near each other are therefore told about the same ships at the same
  moments, and the choice of what to send depends on positions alone.
- **Capacity bounds are explicit.** `regionMax` per neighbourhood, `maxLocals` and `maxVehicles` overall, the snapshot
  cap per client, and at most four spawn attempts per 0.12 s per neighbourhood bound the simulation and replication work
  whatever the drivers do.

## Consequences

- The ten-lane trunk carries about one ship per lane-kilometre in each direction at the default densities, about three
  times what the old fill gave near a rig, for the same cost per tick and a quarter more bytes per client (deflated:
  about 39 kB/s at a busy hub, 27 kB/s on a quiet road).
- A standing driver at the stack watches four carriageways flow through: the fill churns about ten spawns a second to
  stay near target, which is the price of a flow-through population; the attempts cap keeps it from spiking.
- The scripted driver overtakes, so end-to-end drive tests reach the posted limit through the denser traffic; a player
  in the tenth lane at the lane drop merges as before.
- The per-ship fixed details (type, length, colour) are re-sent when a ship returns after two snapshots away: a small
  cost that keeps the client free of stale state.
- Held drivers (#49) keep their view and their neighbourhood while away; dropping a held driver's view is a one-line
  follow-up once that flag is merged.
