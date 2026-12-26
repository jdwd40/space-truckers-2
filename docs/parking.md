# Parking off the running lanes (#126)

A ship that stops in a lay-by or on the hard shoulder stands parallel to the road with all of it, trailers included,
clear of the running lanes. One rule serves drivers, AI traffic and police stops, in solo play and on the shared
server: `src/parking.ts` holds the numbers and the berth choice, `src/traffic.ts` the movement.

## What was wrong

The traffic model keeps one position across the road for a whole ship, and that position slid sideways at a fixed
rate whether the ship was rolling or not. A rig that braked as it turned in stopped with its nose on the strip and
its trailers, which are drawn along the path the nose travelled, still across the lane. Other traffic and collisions
looked only at the nose, so ships drove through the trailers. Lay-by berths were 78 apart, shorter than a rig.

| | Before | After |
|---|---|---|
| A driver's road train in a lay-by | ![](images/parking/before-layby-driver.jpg) | ![](images/parking/after-layby-driver.jpg) |
| AI long rig and road train in a lay-by | ![](images/parking/before-layby-ai.jpg) | ![](images/parking/after-layby-ai.jpg) |
| AI road train pulled over on the shoulder | ![](images/parking/before-shoulder-ai.jpg) | ![](images/parking/after-shoulder-ai.jpg) |

## The rule

- **Across only while rolling.** On to or off a lay-by or the shoulder a ship moves sideways by at most `slope` for
  each unit it rolls forward. Slip roads and responders working at a scene are not affected.
- **The body follows the nose.** A ship remembers where its nose crossed until its tail has passed the same place.
  Until then its whole body counts: traffic behind keeps its gap to the trailer still in the lane, a lane change
  beside it is not safe, and a driver who runs into the trailer has hit it. Nothing is switched off to hide an overlap.
- **Parked means straight.** A ship counts as parked, pulled over or at rest for a police stop only when its tail has
  followed its nose in. A driver who brakes on the way in rolls on at `creep` until the rig is straight, then stops.
  Stopped askew for some other reason, a driver under a police stop is told to pull forward and the compliance clock
  waits up to `STOP.askewS`.
- **Berths that fit.** A lay-by has three berths 120 apart. A ship takes one only if all of it fits inside the bay,
  clear of every ship parked or standing there (one held by the police has no berth of its own), with room to turn in
  and get straight before it. AI ships take the furthest berth that fits, a driver the nearest. With no berth, an AI
  ship drives on without slowing and a driver is told "No room for your rig in this lay-by" and steered back out.
  A lay-by is offered as a place for a police stop only when the ship fits it.
- **Coming and going.** An AI ship slows for its berth in the nearside lane, signalling, and traffic behind follows it
  down. Leaving, it waits at rest for a gap, then moves out as it rolls; its berth is free once it is back in a running
  lane. The last `exit` of the bay is kept clear for that.
- **Boxed in.** A ship at rest within `boxed` of another standing ahead of it on the strip cannot roll out. It turns
  its nose out on the spot at `lock` a second and its body follows as it drives away.

## Tuning (`PARKING`)

| Value | Is | Meaning |
|---|---|---|
| `slope` | 0.45 | sideways movement per unit rolled, on to or off a strip |
| `enterV` | 100 | speed an AI ship turns into a lay-by at |
| `slowing` | 70 | how hard it slows for that in the lane before the bay |
| `cross` | 120 | room an AI ship is allowed for moving across into the bay |
| `spare` | 20 | added to a ship's length for the room it needs to get straight |
| `gap` | 10 | kept between parked ships, and at the start of the bay |
| `exit` | 80 | kept clear at the far end of a lay-by for pulling out |
| `clear` | 6 | a body within this of the strip's centre line counts as inside it |
| `creep` | 45 | speed a braking driver rolls on at until the rig is straight |
| `boxed`, `lock` | 30, 20 | when a ship counts as boxed in, and how fast it turns its nose out |

Berths are at 200, 320 and 440 from the start of a 540 bay (`src/network.ts`). `STOP.askewS` is 12 s.

Capacity follows from the lengths: a bay holds three vans or short rigs, two long rigs, or a long rig and a road
train. A road train in the middle berth leaves no room for another long ship; one that arrives then drives on.
Three lay-bys (Ore Road 1 and 2, Slag Highway 2) sit where the nearside lane ends; AI ships merge out there and do
not use them, as before.

## Measured (`src/parking.test.ts`)

Measured on the drawn body, sampled every 4 units from nose to tail. Before the change every case failed, with the
body 12 to 25 into the lane and 10 to 32 off parallel. After, parked ships are clear of the lane edge by 7 to 8 and
parallel within 2 (3 round a bend; the sharpest bay turns 14 degrees). 37 of the map's 40 lay-bys are parked in by an
AI road train, on both carriageways; the other three are the ending-lane bays above.
