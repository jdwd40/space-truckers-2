# ADR 0006: Authority-owned freight contracts

Status: accepted · Issue [#57](https://github.com/jdwd40/space-truckers-2/issues/57) · Builds on [ADR 0002](0002-persistent-world.md) (outcomes, checkpoints) and the colony economy of #56.

## Context

Online job boards were random flavour text made by each driver's own `makeJobs`, with no stock behind them. The colony economy (#56) now keeps real stock with `reserved`, `incoming` and the primitives to move units. Two drivers (and later AI hauliers) must be able to compete for the same goods without either seeing negative stock, a settled shipment must change stock, demand and money exactly once, and a restart must not lose or duplicate a load.

## Decision

- **The authority owns the market.** `Freight` (`src/freight.ts`) issues every offer and holds every contract; a client only names an offer id it was shown. The solo game keeps its own board.
- **Receiving demand is room below capacity; shortage sets the price.** A colony takes deliveries of what it uses up to its capacity (less what is on the road or claimed), so a fresh world has runs for a new driver; how far it is below its target raises the quote, within a bound (+50 %). The depot sells only what it holds above its own target.
- **One action reserves both ends.** Acceptance reserves goods at the depot and claims room at the destination, or does neither. The claim is a fourth place a unit's room can be (`Economy.claim`), distinct from stock in transit, so two contracts cannot fill the same shortage.
- **Pay and clock are fixed at acceptance**; quotes requote only when an offer expires or is withdrawn.
- **Loads lost after loading leave the world.** A contract cancelled, timed out or failed with its load aboard writes the units off; nothing is ever created to balance a contract, and `Economy.totals()` makes the write-offs visible.
- **Outcomes carry the terms.** The accept outcome names commodity and quantity; a contract ending without delivery is a `contract` outcome (status only). The keeper records them in the contracts table.
- **Restore reconciles the market with the books.** Seats carrying contracts the checkpoint lacks are adopted; contracts the books settled since the checkpoint are landed, released or written off once; the rest are closed conservatively.

## Consequences

- The job board's rows are a real view of stock: a stale row is refused and refreshed, never applied.
- AI hauliers (#59) use the same `accept/load/deliver/cancel/fail` with their own holder ids and no new accounting.
- Restore needs the keeper to pass settled contract statuses (`EngineOptions.restore.settled`); an engine restored without them closes unknown contracts conservatively.
- Returning a load to its depot after loading is not modelled (it is written off); confiscation (#66+) uses `fail(id, 'confiscated')`.
