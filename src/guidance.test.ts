import { describe, expect, it } from 'vitest';
import { Network, SPACEWAY_LANES, SPACEWAY_SIGN_ADVANCE, type Seg, type Trans } from './network';
import { calculateHandling } from './handling';
import { SPEEDS } from './speeds';
import {
  changesNeeded, exitGuidance, laneRangeText, nextCarriagewayExit, requiredDistance, satNavGuidance, QUICK_LANE_CHANGE_TIME,
  type ExitApproach, type SatNavInput,
} from './guidance';

const empty = calculateHandling(150, 1, 0), loaded = calculateHandling(150, 1, 38);
const allOpen = (n: number) => Array.from({ length: n }, () => true);
const approach = (o: Partial<ExitApproach> = {}): ExitApproach => ({
  lanes: SPACEWAY_LANES, lane: 0, side: 1, d: 20000, auxLen: 1100, speed: SPEEDS[5], exitSpeed: SPEEDS[3], bComf: loaded.bComf,
  open: allOpen(SPACEWAY_LANES), ...o,
});

describe('exit guidance for a rig on a ten-lane road', () => {
  it('counts the lane changes into the exit lane and gives a heavier, faster or further rig more warning', () => {
    expect(changesNeeded(10, 0, 1)).toBe(10);
    expect(changesNeeded(10, 9, 1)).toBe(1);
    expect(changesNeeded(10, 10, 1)).toBe(0);
    expect(changesNeeded(10, 9, -1)).toBe(10);
    const far = exitGuidance(approach()), near = exitGuidance(approach({ lane: 8 }));
    expect(far.warnAt).toBeGreaterThan(near.warnAt);
    const light = exitGuidance(approach({ bComf: empty.bComf, auxLen: 300 })), heavy = exitGuidance(approach({ auxLen: 300 }));
    expect(heavy.warnAt).toBeGreaterThan(light.warnAt);
    expect(exitGuidance(approach({ speed: SPEEDS[2] })).warnAt).toBeLessThan(far.warnAt);
  });

  it('warns a loaded truck nine lane changes away well before it must move, and narrows the usable lanes towards the exit', () => {
    // lane 0 to the edge lane is nine changes, then one into the exit lane
    const g0 = exitGuidance(approach({ d: 30000 }));
    expect(g0.phase).toBe('early');
    expect(g0.changes).toBe(10);
    expect(g0.range).toEqual([0, 9]);
    expect(g0.warnAt).toBeGreaterThan(requiredDistance(approach(), 10) * 1.3);
    let last = 10, d = g0.warnAt - 1;
    const prepare = exitGuidance(approach({ d }));
    expect(prepare.phase).toBe('prepare');
    for (; d > prepare.decideAt; d -= 250) {
      const g = exitGuidance(approach({ d }));
      expect(g.range![1]).toBe(9); // always ends at the lane next to the exit
      const width = g.range![1] - g.range![0] + 1;
      expect(width).toBeLessThanOrEqual(last);
      last = width;
    }
    expect(exitGuidance(approach({ d: prepare.decideAt - 1 })).phase).toBe('now');
    // the same from the other side of the road for an exit on the left
    expect(exitGuidance(approach({ d: 30000, side: -1, lane: 9 })).changes).toBe(10);
    expect(exitGuidance(approach({ d: 2000, side: -1, lane: 9 })).range![0]).toBe(0);
  });

  it('only says "move now" once the rig\'s own lane is no longer a comfortable start, so prompt and lanes agree', () => {
    for (const lane of [0, 3, 7]) for (let d = 20000; d > 500; d -= 100) {
      const g = exitGuidance(approach({ lane, d }));
      if (g.phase === 'prepare') expect(g.lanes[lane]).toBe(true);
      if (g.phase === 'now' && g.changes > 1) expect(g.lanes[lane]).toBe(false);
      if (g.phase === 'now') expect(g.range).not.toBeNull();
    }
  });

  it('calls an exit too late rather than suggest a last-second cut across the lanes', () => {
    const need = requiredDistance(approach(), 10, QUICK_LANE_CHANGE_TIME, 0.4);
    expect(exitGuidance(approach({ d: need - 1 })).phase).toBe('late');
    // the same distance is fine from the lane next to the exit
    expect(exitGuidance(approach({ d: need - 1, lane: 9 })).phase).not.toBe('late');
    // too late keeps every open lane: the driver is told to stay put, not to move
    const late = exitGuidance(approach({ d: 300, lane: 4 }));
    expect(late.phase).toBe('late');
    expect(late.lanes).toEqual(allOpen(10));
  });

  it('never routes through a closed lane: a closure between the rig and the exit blocks it, one behind does not', () => {
    const open = allOpen(10); open[6] = false;
    expect(exitGuidance(approach({ open, lane: 2, d: 9000 })).phase).toBe('blocked');
    const ok = exitGuidance(approach({ open, lane: 8, d: 4000 }));
    expect(ok.phase).not.toBe('blocked');
    expect(ok.lanes[6]).toBe(false);
    const edgeShut = allOpen(10); edgeShut[9] = false;
    expect(exitGuidance(approach({ open: edgeShut, lane: 9 })).phase).toBe('blocked');
    // only running lanes are ever offered: no emergency lane, no shoulder
    expect(exitGuidance(approach({ d: 2000 })).lanes).toHaveLength(SPACEWAY_LANES);
  });

  it('names lane ranges from the left as the sat-nav draws them', () => {
    expect(laneRangeText([7, 9], 10)).toBe('lanes 8–10');
    expect(laneRangeText([9, 9], 10)).toBe('lane 10');
    expect(laneRangeText([0, 9], 10)).toBe('any lane');
    expect(laneRangeText(null, 10)).toBe('no open lane');
  });
});

describe('sat-nav guidance on the live super-spaceways', () => {
  const net = new Network();
  const M1 = net.roads.find((r) => r.name === 'M1')!;
  /** each direction's ten-lane trunk and its stack exit */
  /** each direction's ten-lane trunk and the last of its stack exits, with other exits on the same side before it */
  const cases = [M1.f[1], M1.r[1]].map((seg) => ({ seg, exit: seg.outs.filter((t) => t.type === 'exit' && t.kind === 'jct').sort((a, b) => b.fromS - a.fromS)[0] }));
  const input = (seg: Seg, s: number, lane: number, route: Trans[], o: Partial<SatNavInput> = {}): SatNavInput => ({
    seg, s, lane, speed: SPEEDS[5], bComf: loaded.bComf, route, destination: 'Jove',
    open: () => true, exitSpeed: (t) => SPEEDS[t.to.limit], instead: (t) => `new route via after-${t.label}`, ...o,
  });

  it.each(cases.map((c, i) => [i === 0 ? 'eastbound' : 'westbound', c] as const))('guides a loaded truck from the far lane to the %s stack exit', (_, { seg, exit }) => {
    expect(seg.lanes).toBe(SPACEWAY_LANES);
    const far = exit.side > 0 ? 0 : seg.lanes - 1;
    /** the rig `d` before the diverge: on the trunk, or back on the approach section across the join */
    const at = (d: number, lane = far) => d <= exit.fromS
      ? input(seg, exit.fromS - d, lane, [exit])
      : input(seg.prev!, seg.prev!.len - (d - exit.fromS), lane, [seg.prev!.endT!, exit]);
    // well before: the destination and exit side, every lane still fine
    const early = satNavGuidance(at(13000))!;
    expect(early.d).toBeCloseTo(13000, 6);
    expect(early.guidance.phase).toBe('early');
    expect(early.lanes.every(Boolean)).toBe(true);
    expect(early.sub).toContain(exit.side > 0 ? 'right' : 'left');
    expect(early.sub).toContain('Jove');
    // the first warning comes before the first advance gantry, the decision point shows the lanes again
    expect(early.guidance.warnAt).toBeGreaterThan(SPACEWAY_SIGN_ADVANCE[0]);
    const prep = satNavGuidance(at(early.guidance.warnAt - 50))!;
    expect(prep.tone).toBe('prepare');
    expect(prep.sub).toContain(`Start moving ${exit.side > 0 ? 'right' : 'left'}`);
    // the exit lane is drawn only once a press there would take this exit, not while still kilometres away
    expect(prep.aux).toBe(0);
    // past the decision point the usable lanes are spelled out, and the far lane is no longer among them
    const mid = satNavGuidance(at(6000))!;
    expect(mid.tone).toBe('urgent');
    expect(mid.sub).toMatch(/lanes \d+–10/);
    expect(mid.lanes[far]).toBe(false);
    const now = satNavGuidance(at(prep.guidance.decideAt - 50))!;
    expect(now.tone).toBe('urgent');
    expect(now.title).toContain(`Move ${exit.side > 0 ? 'right' : 'left'} now`);
    // the exit's name, unless the rig is just then passing an earlier exit lane, which comes first
    expect(now.sub).toMatch(new RegExp(`${exit.label}|^Not this exit`));
    // from the lane next to the exit at the same point there is time: keep right into the exit lane
    const edge = satNavGuidance(at(prep.guidance.decideAt - 50, exit.side > 0 ? seg.lanes - 1 : 0))!;
    expect(edge.guidance.phase).not.toBe('late');
    // too late from the far lane: stay put, and say where the sat-nav goes instead
    const late = satNavGuidance(at(600))!;
    expect(late.guidance.phase).toBe('late');
    expect(late.title).toContain('Too late');
    expect(late.sub).toContain(`after-${exit.label}`);
  });

  it('marks an exit blocked when its approach lanes are closed and keeps guiding past a closure behind the rig', () => {
    const { seg, exit } = cases[0];
    const edge = exit.side > 0 ? seg.lanes - 1 : 0;
    const shut = input(seg, exit.fromS - 6000, 0, [exit], { open: (_s, l) => l !== edge });
    const g = satNavGuidance(shut)!;
    expect(g.guidance.phase).toBe('blocked');
    expect(g.title).toContain('No open way');
    expect(g.lanes[edge]).toBe(false);
  });

  it('counts the exits on the same side first and warns "not this exit" alongside one', () => {
    for (const { seg, exit } of cases) {
      const others = seg.outs.filter((t) => t.type === 'exit' && t.side === exit.side && t.fromS < exit.aux!.s0).sort((a, b) => a.fromS - b.fromS);
      expect(others.length).toBeGreaterThan(0);
      const first = others[0];
      const g = satNavGuidance(input(seg, first.aux!.s0 - 3000, 9, [exit]))!;
      expect(g.sub).toMatch(new RegExp(`${['', '', '2nd', '3rd', '4th'][others.length + 1]} exit right`));
      // in the edge lane beside the earlier exit lane: stay in lane, and no exit-lane arrow for the wrong one
      const by = satNavGuidance(input(seg, first.aux!.s0 + 50, 9, [exit]))!;
      expect(by.sub).toContain(`Not this exit (${first.label})`);
      expect(by.aux === 0 || by.guidance.phase !== 'now').toBe(true);
      // once past it the count drops
      const past = satNavGuidance(input(seg, first.fromS + 10, 9, [exit]))!;
      expect(past.sub).not.toContain(`Not this exit (${first.label})`);
    }
  });

  it('treats the shoulder as rejoining the edge lane, and only the exit lane itself as taken', () => {
    const { seg, exit } = cases[0];
    const edge = exit.side > 0 ? seg.lanes : -1;
    const inAux = satNavGuidance(input(seg, exit.aux!.s0 + 100, edge, [exit]))!;
    expect(inAux.guidance.changes).toBe(0);
    expect(inAux.title).toContain('Exit');
    const onShoulder = satNavGuidance(input(seg, exit.aux!.s0 - 3000, edge, [exit]))!;
    expect(onShoulder.guidance.changes).toBe(1);
  });

  it('only guides exits on the rig\'s own carriageway', () => {
    const { seg, exit } = cases[0];
    expect(nextCarriagewayExit(seg, exit.fromS - 2000, [exit])?.d).toBeCloseTo(2000, 6);
    // from the section before, across the join
    const before = seg.prev!;
    const join = before.endT!;
    const across = nextCarriagewayExit(before, before.len - 500, [join, exit]);
    expect(across?.exit).toBe(exit);
    expect(across?.d).toBeCloseTo(500 + exit.fromS, 6);
    // a route that leaves by some other way first, or a rig on a slip road, gets no lane guidance
    expect(nextCarriagewayExit(exit.to, 10, [exit])).toBeNull();
    expect(nextCarriagewayExit(seg, 0, [])).toBeNull();
  });
});
