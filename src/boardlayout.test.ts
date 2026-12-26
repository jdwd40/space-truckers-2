import { describe, expect, it } from 'vitest';
import { boardLayout, boardUnits, type BoardContent } from './boardlayout';

const hud = (W: number, H: number) => Math.max(0.55, Math.min(1.6, Math.min(W / 1280, H / 720)));
const boards: [string, BoardContent][] = [
  ['plain', { jobs: 3, stock: false, delivered: 0 }],
  ['plain, online', { jobs: 3, stock: true, delivered: 0 }],
  ['delivered', { jobs: 3, stock: false, delivered: 1 }],
  ['delivered, online', { jobs: 3, stock: true, delivered: 2 }],
];

describe('the job board on every screen (#58)', () => {
  it.each([[568, 320], [600, 400], [667, 375], [844, 390], [320, 568], [375, 553], [390, 844], [430, 932], [1280, 720], [1920, 1080]])('at %i by %i the whole board, every Accept included, is on screen', (W, H) => {
    for (const [name, content] of boards) {
      const l = boardLayout(W, H, hud(W, H), content), h = boardUnits(l, content) * l.u;
      expect(h, name).toBeLessThanOrEqual(H - 12 + 0.01);
      expect(l.u, name).toBeGreaterThan(0.5);
    }
  });

  it('uses the tall rows only on a narrow screen held upright', () => {
    const narrow = (W: number, H: number) => boardLayout(W, H, hud(W, H), boards[0][1]).narrow;
    expect([narrow(390, 844), narrow(375, 553), narrow(568, 320), narrow(600, 400), narrow(844, 390), narrow(768, 1024)]).toEqual([true, true, false, false, false, false]);
  });

  it('leaves the desktop board at the HUD scale', () => {
    expect(boardLayout(1280, 720, 1, boards[3][1]).u).toBe(1);
  });
});
