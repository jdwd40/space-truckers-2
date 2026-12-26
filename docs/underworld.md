# Illegal work

A trucker can take illegal jobs beside ordinary ones ([#63](https://github.com/jdwd40/space-truckers-2/issues/63)). An illegal job is a freight contract ([freight.md](freight.md)) with a private part. It is taken, loaded, delivered, cancelled and failed by the same calls, and settled by the same one-time events. The offers are in `src/underworld.ts`, a `WorldSystem` named `underworld`.

This page covers the rules, the server, the wire and the screens. The solo game has none.

## Where it is offered

| Source | Where | Goods | Risk | Pay against a legal run | Standing on delivery | If the job fails |
| --- | --- | --- | --- | --- | --- | --- |
| `board` | any colony, 60 % of the time | diverted | 1 | × 1.5 | +2 | −3 |
| `market` | black markets at Harbor Prime, Ember Refinery and Aurum, two offers each | contraband | 2 | × 2.1 | +4 | −5 |
| `contact` | a contact's own dock; the load waits at another | contraband in a compartment | 3 | × 3 | +7 | −8 |

Contacts deal only with a driver of enough standing: Moth at Vesta Colony from 10, Old Sallow at Glacier Outpost from 30, The Ferryman at Terra Nova from 60.

- Offers are redrawn every 20 minutes of world time and stay as drawn, whoever looks and however often. One driver takes an offer; there is no other until the next draw.
- Each offer is drawn from its own secure random number, not from the world's seed: every client is told the seed, and could work out every offer from it.
- One offer at each black market, and Moth's, always fits a small rig. The others may need a higher trucker rank.
- Giving a job up before its load is aboard costs 1 standing.
- The on-time bonus and the timeout at twice the deadline are as for any contract.

**Legal work is untouched.** The legal rows are built first and by the same rule as before; illegal work is a separate list drawn from its own numbers. AI hauliers never see it.

## Standing

Underworld standing is a balance of the trucker career (`underworld_reputation`), never below 0. It is separate from legal reputation. Illegal pay adds money but does not count towards trucker rank. Every change is a ledger entry in the same settlement as the contract's end.

## What a load is, and what its papers say

`Contract.illicit` holds both, fixed when the job is taken:

- `truth`: what is aboard.
- `declared`: what the manifest says. It always names the depot's own export, bound for a colony that uses it.
- `manifest`: `short` (the right goods, but fewer than are aboard: any figure below the true one that a legal load on that trailer could have) or `forged` (another load altogether).
- `compartment`: whether the load is hidden from a look into the trailer.

`declarationOf(contract)` gives an officer's view of the papers. It has the same fields for a legal load and says nothing about which it is. Inspections should read this, and get at the truth only through the authority's own checks.

## Which loads move legal stock

| Goods | Taken | Loaded | Delivered, lost, timed out or confiscated | Given up before loading |
| --- | --- | --- | --- | --- |
| Diverted | reserved at the depot | leaves the colony's books | nothing more: the goods are out of circulation | returned to the shelf |
| Contraband | nothing | nothing | nothing | nothing |

- `Economy.totals().diverted` counts everything taken out. Held − made + used + diverted changes only when a legal load is written off.
- No room is claimed at the destination, because the goods never reach its stores.
- A diverted load can be taken only if the shelf still holds enough afterwards for any one legal load on offer at that depot, and never less than two starter loads. If drivers then took every legal load at once, the last might not be filled, as can happen without illegal work.

## Confiscation

`Authority.confiscate(key)` takes an illegal load off a driver's rig. The contract fails unpaid with reason `confiscated`, standing falls, and the driver carries on empty. It returns what was taken, or null if there is nothing to take: a legal load, one not yet collected, or one already delivered or confiscated. Whichever of delivery and confiscation the server handles first stands. An arrest on evidence calls it, and adds the fine, the loss of legitimate reputation and the return to the depot ([arrests.md](arrests.md)).

## Who is told what

| | Its own driver | Anyone else |
| --- | --- | --- |
| An offer still open: load, papers, risk and terms | yes | drivers docked at the same place who may take it |
| Who took it, and the load they carry | yes | never |
| Standing, and the contacts met | yes | never |
| A contact not yet met | nothing | nothing |

- An offer keeps its id when it becomes a contract. The id has the same form as a legal one, and is sent to nobody else once the job is taken.
- A request for an offer the driver was not shown gets the same answer as an unknown id.
- **Known trace, at the dock:** drivers docked together are offered the same jobs, so a witness sees one go from the list and knows what it was. They are not told who took it.
- **Known trace, in the market:** the public market shows the depot's stock fall by a diverted load, with nothing on its way anywhere. It does not say who took it.

## On the wire

Additions only; the protocol version stays 1. Types are in `src/multiplayer/protocol.ts` and `src/underworld.ts`.

- `board` event: `illegal?: Job[]`, absent when there is none. Each has `Job.illegal`: `source`, `goods`, `risk`, `contact`, `contactName?`, `truth`, `declared`, `manifest`, `compartment`, `gain`, `lose`, `cancel`.
- `{ k: 'accept', job, illegal: true }` takes one. Without `illegal: true` it is refused, so a client cannot take illegal work by mistake.
- `me.st.job.illegal`: the same, for the load being carried.
- `me.underworld`: `{ standing, contacts: [{ id, name, station }] }`, on joining and then only when it changes. The client keeps the last one as `NetClient.underworld`.

## On screen

Words and page sizes are in `src/shadyview.ts`; the pages are drawn in `src/ui.ts`. Every illegal job carries a warning sign and the word ILLEGAL, never colour alone.

- **Job board:** the legal rows are as they were. Under them one marked button says how many illegal jobs there are and the best pay. With no such work it shows the driver's standing, or nothing at standing 0.
- **List** (tap the button, or I): each job's load, source, risk, run and pay, with a Review button, and above them the driver's standing and the contacts they have met. Nothing says that there are others.
- **Review** (tap, or 1 to 4): pay, risk, true load, papers, run, and what delivery and failure do to standing. What giving the job up costs is said when it is asked for, from the job card (#104). Only here can a job be taken, by its button or T. The button waits 0.7 s from when the page was drawn, by the browser's clock, so a second tap meant for the page before takes nothing. The job board waits as long after Back.
- **Driving:** the job card marks the load and says what its papers declare.
- Standing gained, and a contact who will now deal, are told once in a message.
- A refreshed board updates the list. An open review stays while its offer stands on the same terms, and otherwise goes back to the list.

## Keeping it

The seat keeps the standing and the whole job; the checkpoint keeps the offers and what was taken; the contracts table records legality `underworld`. After a restart a carried load is adopted as any contract is, with its private part from the seat, and the place its offer came from stays empty until the next draw. Worlds, seats and contracts from before this feature load as legal, and standing comes from the career. There is no database migration.

## Tests

- `src/underworld.test.ts`: the three sources and their rewards, gating, papers, every ending for each kind of goods, legal loads left alone, restore.
- `src/multiplayer/underworld.test.ts`: every byte sent to a second driver through an illegal run against the same run done legally, what a witness at the dock sees, offers not following from the seed, refusals, the legal market with the feature on and off, standing, confiscation, reconnects, restarts and old saves.
- `src/shadyview.test.ts`: the words, no hint of an unmet contact, every page's fit on ten screen sizes, the wait before a job can be taken, and `illegal: true` on the wire.
- `server/test/underworld.test.ts`: the real database, repeats, a rival outcome that comes late, and the server lost in transit and after delivery.
