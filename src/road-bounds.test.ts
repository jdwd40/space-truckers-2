import { describe, expect, it, vi } from 'vitest';

vi.mock('phaser', () => ({
  default: {
    Events: { EventEmitter: class { emit() {} } }, Scene: class {}, BlendModes: { ADD: 1 },
    Geom: { Point: class { constructor(public x: number, public y: number) {} } },
  },
}));

import { LW, Network, SPACEWAY_LANES, type Seg } from './network';
import { drawSegPiece, roadChunkBox, roadChunkPad, surfaceOf } from './render';

/**
 * The baker crops each road chunk's drawing to `roadChunkBox`. This records every point the drawing touches, widened by the
 * stroke in use, and checks the box holds all of it: the paved band with both reserved strips, lay-by bays, median aux
 * lanes, the rim. The ten-lane trunk's emergency lane and shoulder were cut off under the old fixed pad (#52 review).
 */
type Pt = { x: number; y: number };
function recorder() {
  const box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  let w = 0;
  const take = (p: Pt, extra = 0) => {
    const r = w / 2 + extra;
    box.x0 = Math.min(box.x0, p.x - r); box.y0 = Math.min(box.y0, p.y - r); box.x1 = Math.max(box.x1, p.x + r); box.y1 = Math.max(box.y1, p.y + r);
  };
  const g = {
    box,
    lineStyle(width: number) { w = width; return g; },
    fillStyle() { return g; },
    strokePoints(pts: Pt[]) { for (const p of pts) take(p); return g; },
    fillPoints(pts: Pt[]) { for (const p of pts) take(p, 0); return g; },
    lineBetween(x0: number, y0: number, x1: number, y1: number) { take({ x: x0, y: y0 }); take({ x: x1, y: y1 }); return g; },
    fillCircle(x: number, y: number, r: number) { take({ x, y }, r); return g; },
    fillRect(x: number, y: number, rw: number, rh: number) { take({ x, y }, 0); take({ x: x + rw, y: y + rh }, 0); return g; },
    fillTriangle(...c: number[]) { for (let i = 0; i + 1 < c.length; i += 2) take({ x: c[i], y: c[i + 1] }, 0); return g; },
    beginPath() { return g; }, moveTo(x: number, y: number) { take({ x, y }); return g; }, lineTo(x: number, y: number) { take({ x, y }); return g; },
    closePath() { return g; }, strokePath() { return g; }, fillPath() { return g; },
  };
  return g;
}

const net = new Network();
const chunks = (seg: Seg) => { const out: [number, number][] = []; for (let s0 = 0; s0 < seg.len; s0 += 900) out.push([s0, Math.min(seg.len, s0 + 902)]); return out; };

describe('road chunk bake boxes', () => {
  it('reach past both reserved strips of a super-spaceway trunk', () => {
    for (const seg of net.segs.filter((s) => s.lanes === SPACEWAY_LANES)) {
      const sf = surfaceOf(seg);
      expect(sf.outerEdge).toBe((SPACEWAY_LANES * LW) / 2 + LW);
      expect(-sf.innerEdge).toBe((SPACEWAY_LANES * LW) / 2 + LW);
      expect(roadChunkPad(seg)).toBeGreaterThan(sf.outerEdge + LW);
    }
  });

  it('hold everything drawSegPiece draws, on every chunk of every road', () => {
    let pieces = 0;
    for (const seg of net.segs) for (const [s0, s1] of chunks(seg)) {
      const g = recorder();
      drawSegPiece(g as never, seg, s0, s1);
      const box = roadChunkBox(seg, s0, s1);
      const why = `${seg.name} ${s0 | 0}-${s1 | 0} (${seg.lanes} lanes, deck ${seg.level})`;
      expect(g.box.x0, why).toBeGreaterThanOrEqual(box.x0);
      expect(g.box.y0, why).toBeGreaterThanOrEqual(box.y0);
      expect(g.box.x1, why).toBeLessThanOrEqual(box.x1);
      expect(g.box.y1, why).toBeLessThanOrEqual(box.y1);
      pieces++;
    }
    expect(pieces).toBeGreaterThan(200);
  });

  it('hold the deck shadow of a raised chunk', () => {
    for (const seg of net.segs.filter((s) => s.level > 0)) for (const [s0, s1] of chunks(seg)) {
      const { bandC, bandW } = surfaceOf(seg), box = roadChunkBox(seg, s0, s1);
      for (const p of seg.path.pts(s0, s1, bandC, 10)) {
        const x = p.x + 10 + 8 * seg.level, y = p.y + 14 + 10 * seg.level, r = bandW / 2 + 6;
        expect(x + r, seg.name).toBeLessThanOrEqual(box.x1); expect(y + r, seg.name).toBeLessThanOrEqual(box.y1);
        expect(x - r, seg.name).toBeGreaterThanOrEqual(box.x0); expect(y - r, seg.name).toBeGreaterThanOrEqual(box.y0);
      }
    }
  });
});
