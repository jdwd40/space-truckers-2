import { describe, expect, it, vi } from 'vitest';

vi.mock('phaser', () => ({ default: { Geom: { Point: class { constructor(public x: number, public y: number) {} } } } }));

import { DEPTH, drawJunction, junctionBox } from './render';
import { Network } from './network';

/** the lines a junction draws, with the colour each was drawn in */
function drawn(net: Network, i: number) {
  const lines: { colour: number; p: { x: number; y: number }; q: { x: number; y: number } }[] = [];
  let colour = 0;
  const g = { fillStyle() {}, fillPoints() {}, strokePoints() {}, lineStyle: (_w: number, c: number) => { colour = c; },
    lineBetween: (x0: number, y0: number, x1: number, y1: number) => lines.push({ colour, p: { x: x0, y: y0 }, q: { x: x1, y: y1 } }) };
  drawJunction(g as never, net.crossings[i]);
  return lines;
}

describe('a level junction reads as one surface, not a bridge (#127)', () => {
  const net = new Network();

  it('carries every carriageway\'s lane lines through and hatches the middle, inside the box', () => {
    expect(net.crossings.length).toBeGreaterThan(0);
    for (const [i, c] of net.crossings.entries()) {
      const { a, b, halfA, halfB } = junctionBox(c), lines = drawn(net, i);
      const local = (p: { x: number; y: number }) => ({ u: (p.x - c.x) * a.x + (p.y - c.y) * a.y, w: (p.x - c.x) * b.x + (p.y - c.y) * b.y });
      for (const l of lines) for (const p of [l.p, l.q]) {
        expect(Math.abs(local(p).u)).toBeLessThanOrEqual(halfA + 4); // the roads curve a little across the box
        expect(Math.abs(local(p).w)).toBeLessThanOrEqual(halfB + 4);
      }
      expect(lines.filter((l) => l.colour === 0xf2c94c).length).toBeGreaterThan(8);
      const dividers = c.lights.reduce((n, l) => n + l.seg.lanes - 1, 0);
      expect(dividers).toBeGreaterThan(0);
      expect(lines.filter((l) => l.colour === 0xffffff).length).toBeGreaterThanOrEqual(dividers * 2);
    }
  });

  it('is level with the roads it joins, while a flyover is drawn over the ground traffic', () => {
    for (const c of net.crossings) for (const l of c.lights) expect(l.seg.level).toBe(0);
    const flyover = net.segs.find((s) => s.name === 'Cinder Road ramp Ember Refinery')!;
    expect(DEPTH.road(flyover.level)).toBeGreaterThan(DEPTH.veh(0) + 0.5);
    expect(DEPTH.road(0) + 0.05).toBeLessThan(DEPTH.veh(0));
  });
});
