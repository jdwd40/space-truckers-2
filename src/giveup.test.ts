import { describe, expect, it } from 'vitest';
import { giveBarred, giveRow, giveUpBox, giveUpLines } from './giveup';
import { rigArea, TOUCH_MIN, type Rect } from './patrolhud';
import type { Job } from './sim/rules';

const job = (stage: Job['stage'], illegal = false) => ({ stage, ...(illegal && { illegal: { lose: 5, cancel: 1 } }) }) as unknown as Job;
const apart = (a: Rect, b: Rect) => a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;

describe('giving up a job (#104)', () => {
  it('is not offered while wanted or during a stop, and the card says why in its one row', () => {
    expect(giveBarred(false, false)).toBeNull();
    expect(giveBarred(true, false)).toMatch(/^Police stop: job kept$/);
    expect(giveBarred(false, true)).toMatch(/^Police stop: job kept$/);
  });
  it('says what it costs before loading and after', () => {
    expect(giveUpLines(job('pickup'), 0).join(' ')).toMatch(/stay at the depot.*costs no money.*not affected/);
    expect(giveUpLines(job('deliver'), 0).join(' ')).toMatch(/written off/);
  });

  it('says what an illegal job does to underworld standing, never below 0', () => {
    expect(giveUpLines(job('pickup', true), 12).at(-1)).toBe('Underworld standing: 12 → 11.');
    expect(giveUpLines(job('deliver', true), 12).at(-1)).toBe('Underworld standing: 12 → 7.');
    expect(giveUpLines(job('deliver', true), 2).at(-1)).toBe('Underworld standing: 2 → 0.');
  });

  it.each([[1280, 720], [800, 500], [1920, 1080], [390, 844], [320, 568], [360, 640], [844, 390], [568, 320]])('keeps the confirmation on the screen and off the car at %i x %i', (W, H) => {
    const u = Math.max(0.55, Math.min(1.6, Math.min(W / 1280, H / 720)));
    // five lines of words at the smallest size the page uses, more on a narrow screen
    const { panel, keep, give } = giveUpBox(W, H, u, W < 360 ? 126 : 100);
    expect(panel.x).toBeGreaterThanOrEqual(0);
    expect(panel.x + panel.w).toBeLessThanOrEqual(W);
    expect(apart(panel, rigArea(W, H, false))).toBe(true);
    for (const b of [keep, give]) {
      expect(b.h).toBeGreaterThanOrEqual(TOUCH_MIN);
      expect(b.w).toBeGreaterThanOrEqual(TOUCH_MIN);
      expect(b.y + b.h).toBeLessThanOrEqual(panel.y + panel.h);
    }
    expect(apart(keep, give)).toBe(true);
    // a double tap on the job card does not land on Give up
    const card = { x: 14 * u, y: 94 * u, w: 300 * u, h: 104 * u + giveRow(u) };
    expect(apart(give, card)).toBe(true);
  });
});
