# Duty pay, the capture bonus and conduct (#72)

Rules: `src/duty.ts` (`Duty`, a world system kept as `duty`; tuning in `DUTY`). What goes on the wire: `src/sim/duty.ts`. Tests: `src/duty.test.ts` (the sums), `src/multiplayer/duty.test.ts` (in the world), `server/test/arrest.test.ts` (the books). The screens: `src/dutyview.ts` (below).

An officer earns a fixed salary for time on duty, a bonus for catching a criminal, and nothing for a fine. Bumps, crashes and wrongful arrests cost a fixed amount, once each. Nobody is suspended or dismissed: the patrol car is always available.

## Pay

| | Amount | Counted |
| --- | --- | --- |
| Salary | 100 a paid minute | paid every 5 whole paid minutes and at the end of the shift; a part minute left then is not paid |
| Conduct adjustment | -10% of a salary payment with reputation below 0, -20% below -20 | with each payment, as an entry of its own |
| Bump, at fault | -20 | contacts with one ship 10 s apart or less are one, whatever else is touched between them |
| Crash, at fault | -100 | in place of the latest bump in the 10 s before it |
| Wrongful arrest | -150 | once per stop |
| Capture | +300 in all | once per stop |
| Fine, clean inspection, dispatch call | 0 | |

**Paid time** runs on the server while the officer is on shift, connected, and has used a control that did something in the last 3 minutes. A refused control, one that leaves everything as it was, a lookup with no answer, and pinning, dismissing or offering a stop do not count. Moving proves nothing, as a patrol car drives by itself. Time disconnected, in the grace period, in a quiet world or with the server down is never paid. A shift goes on after a reconnection or restart.

**A deduction** takes no more than the officer has, counting whole minutes not yet paid. The rest is written off and the statement says so. It never touches the trucker's money.

**A capture is shared** equally by the arresting officer and everyone who finished a check at that stop; odd credits go to the arresting officer. A human driver counts once in 6 hours of world time, whoever makes the arrest: otherwise two friends could earn from arrest after arrest. The later arrest still stands. The statement says only that a driver counts once in 6 hours.

## Reputation

| | |
| --- | --- |
| Capture, each officer sharing it | +3 |
| Dispatch call finished ([dispatch](dispatch.md)), each credited officer | +2, and a human casualty counts once in 6 hours |
| Bump / crash, at fault | -1 / -3 |
| Wrongful arrest ([arrests](arrests.md)) | -5 |
| Second stop of the same vehicle within 30 minutes, nothing found either time | -2 |
| Third and later, at least two of them real stops (harassment) | -5 |
| Four orders to the same vehicle called off within 30 minutes | -2 |
| Vehicle held with nothing being checked for over 90 s / over 4 minutes | -2 / -5 |

- **Judged once, when the stop ends,** on what finished checks found and on time. A guilty driver whose load was missed counts exactly as an innocent one, so the statement gives nothing away. A clean inspection or release is neutral, and so is a stop where evidence was found.
- **At most one mark per officer per stop:** the worse. An arrest, right or wrong, is counted for itself and leaves no other mark.
- **Repeats** are the officer's who ordered the stop. An order called off and given again within 2 minutes is one encounter with it, since calling off is the only way to change an order. One called off longer before is not a second stop, but counts towards the third. An order called off never costs anything as a repeat itself; only the fourth does, for calling off, and the count then starts again. One that ended by itself (the dock came first, somebody left) does not count.
- **A new reason starts the count afresh:** a camera or witness sighting of that vehicle since the last stop, a driver who refused to stop, or a check by an inspection unit after a scan that read heavy.
- **Time held** is each officer's own. It leaves out checks under way, up to 3 minutes of waiting for backup that was called, a crash, and any time either side is disconnected.
- **Recovery:** below 0, one point comes back for every 30 paid minutes.

## Worked example

This is the first test in `src/duty.test.ts`. A shift of 50:00: disconnected for 4:00; no control for 8:00, the first 3:00 of which are paid. After the payment for minute 40: one bump of eight contacts, one wrongful arrest, one capture shared by two.

- Paid time: 50 - 4 - 5 = 41 minutes. Base pay 4,100.
- Bump -20, wrongful arrest -150, capture +150. Reputation -1 - 5 + 3 = -3.
- The last minute is paid at the end of the shift with reputation below 0: adjustment -10.
- **Total 4,070.**

## The books

Every change is one settlement with an event id, committed with the officer's seat. A repeat, or the same event met again after a restart, changes nothing.

| event id | what | ledger reason |
| --- | --- | --- |
| `duty:<account>:<shift start>:<n>` | salary, adjustment, recovery | `duty pay`, `conduct adjustment`, `recovery` |
| `bump:<account>:<ms>:<ship>`, `crash:<account>:<ms>:<ship>` | a contact | `bump`, `crash` |
| `stop:<id>:<ordered>` | a wrongful arrest, with the arrest itself | `wrongful arrest` |
| `bonus:<stop>:<account>` | a share of a capture; the arresting officer's moves the incident from `recorded` to `paid` | `capture bonus` |
| `conduct:<stop>:<account>` | a mark for conduct | `conduct` |
| `service:<id>:<ms>:<account>` | a dispatch call | `service: collision`, `service: stranded`, `service: traffic` |
| `inspection:<stop>:<account>` | a complete inspection (papers, cargo and a scan) of a vehicle let go: an `incidents` row of kind `inspection` whose subject is the officer | none |

The statement is kept in the officer's seat (`SeatState.book`: the shift under way, the last 10, and recent stops). Its total and reputation equal the sum of the ledger entries of those events. A bonus that comes in after the shift goes on the last statement. There is no database migration.

**For promotion ([careers](careers.md)):** time from `duty pay` entries, reputation from the balance, police work from entries by reason and from `inspection` rows. An inspection is recorded only if it was no repeat, left no mark, and for a human driver once in 6 hours.

## On the wire

- `me.statement`, to the officer alone, when it changes (`DutyRec`): start and end, paid minutes and those not yet paid, base pay, adjustment, total, reputation, lines `{ atMs, text, pay, reputation }`, whether time is counting and why not, wallet and standing. The finished statement has `endedMs`. `NetClient.statement` holds the latest.
- The HQ desk's `statements`: the last 5 shifts.
- Salary is in `base` and `adjustment` and has no line. A statement lists its last 40 lines; `earlier` counts the rest, which stay in the totals.

## The screens

- **On duty**, the card at the top left shows the shift's total and reputation change, and whether time is counting; when it is not, the reason (shortened on a phone). On the narrowest screens it stops short of the MAP button and says only the total and the state. Nothing is drawn over the road or the car.
- **When a shift ends** the truck leaves HQ at once, so the same place says "Shift over" with the total and offers the statement (tap, or U) for a minute. It opens by itself only over the HQ desk, where the truck is parked. Opened on the road it takes only Esc, Enter and U: every driving key still drives.
- **The statement** opens from the card (or U). It shows base pay apart from adjustments, then each adjustment in plain words with its pay and reputation. A long one is paged.
- **Past shifts** at the HQ desk goes through the last 5.
- Close (or Esc) returns to what was there, the HQ desk included. A statement open does not pause the world.

