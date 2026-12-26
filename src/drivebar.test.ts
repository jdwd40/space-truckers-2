/** The driving controls on an upright phone (#97): all on screen, finger sized, below the vehicle and clear of each other. */
import { describe, expect, it } from 'vitest';
import { driveBarLayout, uprightPhone } from './drivebar';
import { patrolPhoneLayout, rigArea, TOUCH_MIN, type Rect } from './patrolhud';

const hit = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** the controls, with the banner, cards and patrol buttons as ui.ts places them */
function hud(W: number, H: number) {
  const u = Math.max(0.55, Math.min(1.6, Math.min(W / 1280, H / 720))), bu = Math.max(u, Math.min(1.1, (W - 16) / 330));
  const banner: Rect = { x: (W - 330 * bu) / 2, y: 232 * u, w: 330 * bu, h: 118 * bu };
  const cards: Rect[] = [banner, { x: 14 * u, y: 14 * u, w: 300 * u, h: 156 * u }, { x: W - 386 * u, y: 14 * u, w: 372 * u, h: 112 * u }];
  const bar = driveBarLayout(W, H), { x, y, R } = bar.nav;
  const nav: Rect = { x: x - R, y: y - R, w: 2 * R, h: 2 * R };
  const patrol = patrolPhoneLayout(W, H, { bottom: bar.patrolBottom, navLeft: nav.x, top: banner.y + banner.h, banner: banner.y });
  return { bar, patrol, nav, cards };
}

describe('the driving controls on an upright phone', () => {
  it.each([[320, 568], [360, 640], [375, 667], [390, 844], [430, 932]] as [number, number][])('at %i by %i', (W, H) => {
    expect(uprightPhone(W, H)).toBe(true);
    const { bar, patrol, nav, cards } = hud(W, H);
    const buttons = [...bar.speeds, bar.brake, ...bar.lanes, patrol.lights, patrol.siren, patrol.more];
    const all = [...buttons, nav, bar.limit, bar.readout];
    expect(bar.speeds.length).toBe(5);
    for (const b of buttons) expect(Math.min(b.w, b.h), JSON.stringify(b)).toBeGreaterThanOrEqual(TOUCH_MIN);
    for (const b of all) {
      expect(b.x >= 0 && b.y >= 0 && b.x + b.w <= W && b.y + b.h <= H, JSON.stringify(b)).toBe(true);
      // the vehicle and trailer, driving and in the accident view
      for (const accident of [false, true]) expect(hit(b, rigArea(W, H, accident)), JSON.stringify(b)).toBe(false);
      for (const o of cards) expect(hit(b, o), JSON.stringify([b, o])).toBe(false);
      for (const c of all) if (c !== b) expect(hit(b, c), JSON.stringify([b, c])).toBe(false);
    }
    for (const m of patrol.moves) for (const b of [...buttons, nav]) expect(hit(m, b), JSON.stringify([m, b])).toBe(false);
  });

  it('keeps the speed row on the bottom edge, with a smaller sat-nav above it', () => {
    for (const [W, H, D] of [[320, 568, 88], [390, 844, 110]]) {
      const { bar } = hud(W, H);
      expect(H - (bar.brake.y + bar.brake.h)).toBeLessThanOrEqual(4);
      expect(2 * bar.nav.R).toBe(D);
    }
  });

  it('leaves landscape phones, tablets and desktop as they were', () => {
    for (const [W, H] of [[568, 320], [844, 390], [932, 430], [768, 1024], [1024, 768], [1280, 720]]) expect(uprightPhone(W, H)).toBe(false);
  });
});
