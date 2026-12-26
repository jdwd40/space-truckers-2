/**
 * A police roadblock on the road (#70): red and white boards across the closed lanes, two patrol cars standing across
 * them, POLICE on the road, and the roadworks' own arrows and lane marks to the lane that stays open. Nothing is drawn
 * in the open lane but its green arrow. The flashing is the roadworks' own, one and a half times a second.
 */
import type Phaser from 'phaser';
import { LW, type Seg } from './network';
import type { GlowLayer } from './glow';
import { closureArrows, closureLine, laneMarks } from './roadworks';

const RED = 0xe0332b, WHITE = 0xf4f6fa, NAVY = 0x14224d, BLUE = 0x3f7bff;
export interface Block { seg: Seg; s0: number; s1: number; lanes: number[]; dir: -1 | 1 }

/** where the word POLICE goes, and how wide it may be */
export function blockWord(b: Block): { x: number; y: number; rot: number; w: number } {
  const a = b.seg.laneLat(b.lanes[0]) - LW / 2, z = b.seg.laneLat(b.lanes[b.lanes.length - 1]) + LW / 2, s = b.s0 + 34;
  const p = b.seg.path.at(s, (a + z) / 2), q = b.seg.path.at(s + 10, (a + z) / 2);
  return { x: p.x, y: p.y, rot: Math.atan2(q.y - p.y, q.x - p.x) + Math.PI / 2, w: Math.min(z - a - 6, 110) };
}

export function drawRoadblock(g: Phaser.GameObjects.Graphics, fx: GlowLayer, b: Block, time: number) {
  const { seg, s0, s1, lanes, dir } = b, line = closureLine(g, seg), flash = Math.floor(time * 3) % 2 === 0;
  const a = seg.laneLat(lanes[0]) - LW / 2, z = seg.laneLat(lanes[lanes.length - 1]) + LW / 2, edge = dir < 0 ? a : z, mid = (a + z) / 2;
  line(z - a, NAVY, s0, mid, s1, mid, 0.45);
  for (let s = s0, i = 0; s < s1; s += 20, i++) line(6, i % 2 ? WHITE : RED, s, edge, Math.min(s + 20, s1), edge);
  // the boards: slanted stripes, unlike the straight ones of roadworks
  for (const s of [s0, s1]) {
    line(16, WHITE, s, a, s, z);
    for (let l = a; l < z - 1; l += 16) line(6, RED, s - 7, l + 2, s + 7, Math.min(l + 12, z));
  }
  closureArrows(line, fx, b, flash);
  // two patrol cars across the lanes, well inside the closure
  for (const [i, s] of [s0 + 90, s0 + 140].entries()) {
    const half = Math.min(22, (z - a) / 2 - 3);
    line(18, 0xf4f6fa, s, mid - half, s, mid + half);
    line(18, NAVY, s, mid - half * 0.45, s, mid + half * 0.45);
    const q = seg.path.at(s, mid);
    if (flash === !i) fx.soft(q.x, q.y, 26, i ? RED : BLUE, 0.6);
  }
  laneMarks(line, seg, s0, lanes);
}

/** a roadblock on the sat-nav and the sector map: a barred board on a post, `r` half its width; `up` false while it is on its way, drawn hollow */
export function drawBlockMark(g: Phaser.GameObjects.Graphics, x: number, y: number, r: number, up: boolean) {
  const h = r * 0.55;
  g.fillStyle(0x0a1128, 1); g.fillRect(x - r * 1.25, y - h * 1.6, r * 2.5, h * 3.2);
  g.fillStyle(0xffffff, 1); g.fillRect(x - r, y - h, r * 2, h * 2);
  g.fillStyle(up ? RED : 0x0a1128, 1);
  if (up) for (let i = 0; i < 3; i++) g.fillRect(x - r + (i * 2 + 0.5) * (r / 3), y - h, r / 3, h * 2);
  else g.fillRect(x - r * 0.75, y - h * 0.55, r * 1.5, h * 1.1);
}
