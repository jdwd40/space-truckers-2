# Colony freight contracts

[#57](https://github.com/jdwd40/space-truckers-2/issues/57) · [Expansion plan, economic rules](highway-patrol-plan.md#economic-rules) · [ADR 0006](adr/0006-authority-owned-freight-contracts.md)

Online, every job board is the authority's freight market (`src/freight.ts`, read through `Authority.freight`). It offers a colony's spare export to another colony with room for it, quotes every term, and turns an accepted offer into a contract that reserves goods and room as one action, loads once, settles once, and gives back or writes off what it held when it ends early. The solo game keeps its flavour-text board (`Driver.soloJobs`); nothing here runs without an authority.

## Quotes

An offer names the depot (the station where the load goes aboard), the destination, the commodity and whole units, the rig class the load needs, the fastest legal route's distance and time, a deadline and pay. The board (`Freight.board`) shows up to three rows: loads from the station the driver is at, and for a driver past their first delivery one pickup at the nearest other depot with loads to spare, timed and priced with the empty leg (as the solo board's remote jobs were).

| Term | Rule |
| --- | --- |
| Units | `lotMin(cls)`..`lotMax(cls)`: 3–6 for a small load, 7–14 box trailer, 15–24 long hauler, 25–38 road train (a class's payload in tonnes, one unit a tonne), never more than the depot has spare or the destination has free |
| Depot stock for sale | what the export holds above its target (`StockView.spare`); the colony's own buffer is never sold |
| Receiving demand | the room a colony has for a commodity it uses, below capacity, less what is on the road or claimed (`StockView.free`). A fresh world has room everywhere, so a new driver always finds a run |
| Deadline | the solo rules unchanged: `(legal time + 7 s per leg) × 1.15 + 40 s` along a corridor, `legal time × 1.25 + 45 s` elsewhere; a remote pickup adds the leg to the depot |
| Base pay | `(80 + km × 15) × class multiplier`, to the nearest 5, as before; a remote pickup pays `× 1.2` |
| Shortage | `pay = base × (1 + 0.5 × urgency)`, `urgency = wanted / target` at the destination (0 at or above its target, 1 when it is going short). Comparable loads to a shorter colony pay more, never beyond 1.5 × base |
| Starter | every depot keeps two small loads to the nearest colony that wants the export, open to a rookie; a first-timer sees them first, each newcomer starting on a different one, so two arriving together need not race for one load. They are kept on top of a full board, and a board never shows only locked rows while the market has a load the viewer's rank can take: the oldest such load from here, or else from the nearest other depot, leads it |
| Open boards | a board left open is checked against the market every 5 world seconds (`BOARD_REFRESH_TICKS`) and sent again when its rows changed, an emptied board included, keeping the delivery summary it opened with. The client never shows a board that crosses with the player's own accept or departure for Police HQ, and re-shows the board after a refusal only while the authority still has the rig at one |
| Ids | `c_` and a UUID, issued by the authority; two loads on the same route are two offers with two ids |
| Expiry | an offer stands 20 world minutes, then is withdrawn and requoted at the stocks of the day; one the depot or destination can no longer fill is withdrawn at the next board |

Accepted pay and deadline are fixed on the contract; later shortages move only new quotes.

## Books

| Step | Depot | Destination | Contract |
| --- | --- | --- | --- |
| Accept | `available → reserved` | `claimed` += qty (room promised) | `accepted`, holder, pay and clock fixed; outcome `contract:<id>:accepted` with commodity and quantity |
| Load (at the depot: on acceptance there, or on docking for a remote pickup) | `reserved` −= qty | `claimed → incoming` | `loaded` |
| Deliver | | `incoming → available` | `delivered`; the driver's pay is the money outcome `contract:<id>:delivered` |
| Cancel before loading | `reserved → available` | `claimed` −= qty | `cancelled`; outcome `contract:<id>:cancelled` |
| Cancel after loading | | `incoming` −= qty (written off) | `failed`, reason `lost`; outcome `contract:<id>:failed` |
| Clock past 2 × deadline | as cancel, by whether the load is aboard | | `failed`, reason `timeout` |

Both halves of the acceptance happen or neither: if the room cannot be claimed the reservation is undone and the offer withdrawn. Two drivers claiming the last units get one contract between them; the loser is refused and sent the board again (`Authority.apply`, `accept`). No step creates units; a load lost after loading leaves the world (`Economy.writeOff`), and `Economy.totals()` (held − made + used) shows exactly what was written off.

Stock, demand and wallet move for a delivery in the tick the rig docks: `Authority.settle` lands the units as it emits the pay outcome. A held rig's contract clock runs in the quiet world; a contract that times out there fails the same way.

## Wire and outcomes

- `{ k: 'accept', job: '<id>' }` takes an offer that is on the board the authority last showed this driver; `{ k: 'cancel' }` gives the contract up (`protocol.ts`).
- Outcomes (`lifecycle.ts`): the accept outcome carries `commodity` and `quantity`; `{ t: 'contract', to: 'cancelled' | 'failed', reason }` is a status change with no ledger entry. The keeper records them in the contracts table (`server/src/net/keeper.ts`).

## What drivers see (#58)

`Snap.market` (`src/market.ts`) is the public market: every colony's stock of each commodity it trades, every open offer as quoted at its own depot, and why a depot has none (`nothing-spare` or `no-room`). It is the same for every driver, names no driver, contract or reservation, and is optional on the wire. A connection gets it on joining and then only after it changed; while anyone is connected the authority checks every 5 world seconds, first applying the board's own withdraw and top-up rule (`Freight.refresh`) to all eight depots. That holds no stock and changes no quote, but offers are issued when someone is online rather than when a board is opened. It does not run in quiet steps. The message is about 9 KB of JSON.

The page only words it (`src/marketview.ts`): the sector map's card for a colony (tap one, or press C to go through them) lists exports, imports, supply (`SHORT`, `low`, `supplied`, `full`), jobs loading there and jobs delivering there; the job board shows the dock's own stock line and says why a board is empty. Pay on the map is what a driver already at the depot is offered; a board elsewhere adds the remote premium above.

A delivery's board result carries `landed` (`station`, `commodity`, `qty`, `before`, `after`, `target`), so the dock can say what the load did to local demand. On a solo drive there is no market: the map names what each colony trades, and the board is as it was.

## After a restart

Seats are saved with every outcome, the market only with checkpoints, so after a crash the two can disagree by one checkpoint interval. `Authority.restore` reconciles (`reconcileFreight`):

- a contract a seat carries that the market does not know is adopted (`Freight.adopt`): its units are reserved and claimed now, or dispatched if the load was aboard; if the depot has none to find the contract is kept unbacked and delivers nothing;
- the keeper hands the engine every contract the books settled since the checkpoint (`WorldStore.contractsSettledSince`, `EngineOptions.restore.settled`): a delivery lands its units once, a cancellation gives them back, a failure writes them off (`Freight.reconcile`);
- a settled id the kept market still shows as an open offer (taken and settled after the checkpoint) is withdrawn, so nobody can take a contract the books have closed; a delivery moves its units from the depot to the destination now. A load lost on the road after the checkpoint stays at the depot: nothing is made up;
- a contract nobody carries and the books say nothing about is closed conservatively (`orphaned`): released before loading, written off after.

The books refusing an outcome (a contract id they hold with other terms included) is reported and never stops the commit queue; only a failed write is retried. The startup catch-up commits a contract whose clock ran out in it before it keeps the world.

`server/test/freight.test.ts` loses the process between a committed delivery and the next checkpoint and restores twice: stock, demand and ledger agree, and the repeat applies nothing.

## Illegal work (#63)

An illegal load is the same contract with a private part, `Contract.illicit`, opened by `Freight.open`. `secure`, `ship`, `giveBack` and `lose` are the only places that treat its goods differently. See [underworld.md](underworld.md).

## AI hauliers (#59)

`Hauliers` (`src/hauliers.ts`) uses the same `accept`, `load`, `deliver` and `fail`, with its own holder ids, so its loads are in the same books as a driver's. `Freight.commission(from, to, qty, nowMs)` issues an offer for a named destination, priced and stock-checked like any other, when the board has none that suits. After a restart a contract is live if a seat carries it or `Hauliers.holds` it. See [hauliers.md](hauliers.md).

## Tuning values

`FREIGHT` in `src/freight.ts`: 4 open offers per depot, 2 of them starter loads, 20 min offer life, shortage premium up to 50 %, remote premium 1.2, timeout at 2 × deadline, 3-unit minimum lot, 64 closed contracts kept. None tuned by play yet; the pay and deadline rules are the solo game's.

## Tests and evidence

- `src/freight.test.ts`: terms, starter loads at all eight colonies, remote pricing, shortage premium and its bound, fixed accepted pay, expiry, the one-action reservation, the last-unit race both ways, load/deliver/cancel/fail accounting, checkpoints, adoption and reconciliation.
- `src/market.test.ts`: the public market against the books, alike for two drivers and sent only on change, nothing reserved and pay unchanged, the same on every run of a seed, and a load taken and landed as the other driver sees it.
- `src/multiplayer/freight.test.ts`: boards across drivers and reconnects, the race through the authority, remote pickup and loading, cancellation before and after loading, timeout while away, a delivery settling once, and restore from an older checkpoint than the seats.
- `server/test/freight.test.ts`: contract rows with commodity and quantity, cancel/fail transitions once, and the post-checkpoint reconciliation against the real database.
- `npm run mp:freight`: scripted drivers through the authority, with every contract's accounting and the world's unit balance printed.

## Giving a job up (#104)

In multiplayer a driver with a job presses the job card, or G, and is told what it costs: before loading the goods stay at the depot; after loading the load is written off. No money or rank is lost either way, and an illegal job costs underworld standing ([underworld.md](underworld.md)). **Give up** (or Y) does it; **Keep job** (or Esc) does not, and a press in the first 0.7 s is ignored. If the load goes aboard while the question is open, it is asked again. Solo play has no such control.
