/**
 * Queues where a road loses its outer lane (#113). On Frost Line four lanes become three. When the lane beside the
 * ending one is closed just past the join, ships still in the ending lane drive across it and are put into the next
 * lane: they must see who is standing there, and stop before the join, not on top of the queue.
 */
import { describe, expect, it } from 'vitest';
import { emptyRoads, npc, scene } from './sim/patrol-testkit';
import { STEP } from './sim/sim';
import type { Veh, VType } from './traffic';

emptyRoads();
const MIX: VType[] = ['rig', 'van', 'sport', 'rig', 'bus', 'van', 'tanker', 'taxi'];
/** two ships of one road standing or driving into each other: lengths and widths both overlap */
const overlap = (f: Veh, r: Veh) => f.seg === r.seg && r.s <= f.s && r.s - (f.s - f.totLen) > 1 && (f.w + r.w) / 2 - Math.abs(f.lat - r.lat) >= 3;

/** 16 ships in the two outer lanes come up to the join; `level`: in pairs side by side, else staggered. `busy`: the free lane beside is full for a minute */
function drive(closed: [number, number] | null, o: { busy?: boolean; level?: boolean } = {}) {
  const sc = scene({ officer: false }), net = sc.sim.net;
  const road = net.roads.find((r) => r.name === 'Frost Line')!.f, i = road.findIndex((x, n) => x.lanes === 4 && road[n + 1]?.lanes === 3), a = road[i], b = road[i + 1];
  if (closed) b.blocks.push({ seg: b, lane: 2, s0: closed[0], s1: closed[1] } as never);
  const held: Veh[] = [];
  if (o.busy) for (let s = 150; s < 900; s += 90) { const w = npc(sc.sim, b, s, 1, 'rig', 0); w.state = 'held'; held.push(w); }
  const ships: Veh[] = [];
  for (const lane of [2, 3]) MIX.forEach((type, i) => {
    const v = npc(sc.sim, a, a.len - 1100 - i * 130 - (o.level ? 0 : lane * 20), lane, type, 180);
    v.vDes = 230; v.lcCool = 0; ships.push(v);
  });
  const hits = new Map<string, string>(); let clearS = Infinity;
  for (let i = 0; i < 150 / STEP && clearS === Infinity; i++) {
    if (i * STEP >= 60) for (const w of held) if (w.state === 'held') { w.state = 'drive'; w.vDes = 230; }
    sc.sim.step(STEP); sc.sim.events.length = 0;
    const all = [...ships, ...held].filter((v) => !v.dead);
    for (const f of all) for (const r of all) if (f !== r && overlap(f, r) && !hits.has(`${r.id}/${f.id}`)) {
      hits.set(`${r.id}/${f.id}`, `${r.type} into ${f.type} at ${(i * STEP).toFixed(1)} s, ${(r.seg === a ? r.s - a.len : r.s).toFixed(0)} from the join`);
    }
    if (ships.every((v) => v.dead || (v.seg === b && v.s > 1000))) clearS = i * STEP;
  }
  return { hits: [...hits.values()], clearS };
}

describe('a queue where the outer lane ends', () => {
  it.each([
    ['the lane beside closed from 110 past the join', [110, 700], {}, 45],
    ['the same, side by side', [110, 700], { level: true }, 45],
    ['the same, with the last free lane full for a minute', [110, 700], { busy: true }, 95],
    ['full and side by side', [110, 700], { busy: true, level: true }, 95],
    ['closed further on', [500, 900], { busy: true, level: true }, 95],
    ['nothing closed, side by side', null, { level: true }, 45],
  ] as [string, [number, number] | null, { busy?: boolean; level?: boolean }, number][])('%s: nobody drives into anybody, and it clears', (_name, closed, o, within) => {
    const r = drive(closed, o);
    expect(r.hits).toEqual([]);
    expect(r.clearS).toBeLessThan(within);
  }, 60_000);
});
